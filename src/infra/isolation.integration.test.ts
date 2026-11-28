import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJob, type Job } from "../domain/job.js";
import { AgentWorker } from "./agentWorker.js";
import {
  detectIsolationCapability,
  systemJailProbe,
  systemPidProbe,
  systemProbe,
  UnshareIsolator,
} from "./isolation.js";
import { ShellWorker } from "./shellWorker.js";
import { SandboxWorkerEnvironment } from "./workerEnvironment.js";

// TEST TÍCH HỢP THẬT cho mức jail+pid — khác hẳn các test bộ dò giả:
// các test này chạy unshare THẬT trên máy đang chạy test. Vì khả
// năng cách ly là chuyện của máy (kernel có cho user namespace
// không, nền tảng có chặn mount proc không...), cả khối được CỔNG
// bằng chính các bộ dò sản xuất: máy không tạo được PID namespace
// trong jail thì khối tự bỏ qua (skip) thay vì đỏ oan — đúng triết
// lý "được thì dùng" của tầng cách ly. Trên máy chạy ai-os hiện
// tại: jail khả thi, PID namespace khả thi, mount proc bị nền tảng
// chặn (pidProc=false) — các khẳng định về /proc vì thế viết theo
// cả hai trường hợp, khẳng định cốt lõi (việc là PID 1, tiến trình
// mồi bị giấu khỏi tầm tín hiệu) không phụ thuộc chuyện proc.

const baseCapability = await detectIsolationCapability(systemProbe);
const jailFeasible =
  baseCapability.network && baseCapability.mount
    ? await systemJailProbe()
    : false;
const pidCapability = jailFeasible
  ? await systemPidProbe()
  : { pid: false, proc: false };

function shellJob(
  id: string,
  commandLine: string,
  timeoutMs?: number,
): Job {
  return createJob({
    id,
    title: "Việc tích hợp jail+pid",
    kind: "shell",
    commandLine,
    cost: 1,
    createdAt: "2026-11-28T00:00:00.000Z",
    timeoutMs,
  });
}

describe.skipIf(!pidCapability.pid)(
  "tích hợp thật — mức jail+pid trên máy này",
  () => {
    let sandboxRoot: string;
    let bait: ChildProcess;
    let baitPid: number;

    beforeAll(async () => {
      sandboxRoot = await mkdtemp(join(tmpdir(), "ai-os-pid-integ-"));
      // Tiến trình MỒI trên máy chủ: ngủ dài, có PID thật để việc
      // trong jail thử "nhìn" bằng kill -0 và (nếu có) /proc.
      bait = spawn("sleep", ["120"], { stdio: "ignore" });
      if (bait.pid === undefined) {
        throw new Error("không spawn được tiến trình mồi");
      }
      baitPid = bait.pid;
    });

    afterAll(async () => {
      bait.kill("SIGKILL");
      await rm(sandboxRoot, { recursive: true, force: true });
    });

    function shellWorkerWith(pidEnabled: boolean): ShellWorker {
      return new ShellWorker(15000, {
        environment: new SandboxWorkerEnvironment(sandboxRoot),
        memoryLimitMb: 0,
        isolator: new UnshareIsolator({ enabled: true, pidEnabled }),
      });
    }

    it(
      "việc shell trong jail+pid: là PID 1 trong namespace riêng, tiến trình mồi của máy chủ ngoài tầm tín hiệu",
      async () => {
        const command = [
          "echo PID=$$",
          `if kill -0 ${baitPid} 2>/dev/null; then echo BAIT-VISIBLE; else echo BAIT-HIDDEN; fi`,
          "if [ -d /proc ]; then echo PROC-ENTRIES=$(ls /proc | grep -E '^[0-9]+$' | tr '\\n' ' '); else echo NO-PROC; fi",
        ].join("; ");
        const result = await shellWorkerWith(true).run(
          shellJob("job-pid-look", command),
        );
        expect(result.ok).toBe(true);
        expect(result.isolation?.level).toBe("jail+pid");
        // Việc là tiến trình gốc của namespace riêng:
        expect(result.output).toContain("PID=1");
        // Mồi không tồn tại trong namespace của việc — kill -0 cũng
        // không thấy, khác hẳn mức jail thường (xem test đối chứng):
        expect(result.output).toContain("BAIT-HIDDEN");
        if (pidCapability.proc) {
          // /proc mới gắn được: chỉ thấy tiến trình của việc (PID 1
          // và đồng bọn), tuyệt đối không có PID của mồi.
          expect(result.output).toContain("PROC-ENTRIES=");
          const entries =
            /PROC-ENTRIES=([0-9 ]*)/.exec(result.output)?.[1] ?? "";
          expect(entries.split(" ")).toContain("1");
          expect(entries.split(" ")).not.toContain(String(baitPid));
          expect(result.isolation?.note).toContain("proc MỚI");
        } else {
          // Nền tảng chặn mount proc (trường hợp của máy hiện tại):
          // jail không có /proc, và ghi chú phải nói đúng điều đó.
          expect(result.output).toContain("NO-PROC");
          expect(result.isolation?.note).toContain(
            "/proc mới không gắn được",
          );
        }
      },
      30000,
    );

    it(
      "đối chứng tắt phần PID (workerPidIsolation=false): cùng jail đó NHÌN THẤY mồi qua kill -0 — chính PID namespace là thứ giấu nó",
      async () => {
        const command = [
          "echo PID=$$",
          `if kill -0 ${baitPid} 2>/dev/null; then echo BAIT-VISIBLE; else echo BAIT-HIDDEN; fi`,
        ].join("; ");
        const result = await shellWorkerWith(false).run(
          shellJob("job-pid-control", command),
        );
        expect(result.ok).toBe(true);
        expect(result.isolation?.level).toBe("jail");
        // Dùng chung namespace tiến trình với máy chủ: mồi hiện rõ
        // trong tầm tín hiệu, và việc mang PID thật của máy chủ
        // (không phải 1):
        expect(result.output).toContain("BAIT-VISIBLE");
        const pidMatch = /PID=(\d+)/.exec(result.output);
        expect(Number(pidMatch?.[1] ?? "0")).toBeGreaterThan(1);
        expect(result.isolation?.note).toContain("workerPidIsolation=false");
      },
      30000,
    );

    it(
      "việc shell ngủ 30 giây sau unshare + --pid --fork vẫn bị cắt đúng trần 1 giây (hồi quy kỷ luật SIGKILL)",
      async () => {
        const started = Date.now();
        const result = await shellWorkerWith(true).run(
          shellJob("job-pid-timeout-shell", "sleep 30", 1000),
        );
        const elapsed = Date.now() - started;
        expect(result.ok).toBe(false);
        expect(result.timedOut).toBe(true);
        expect(result.isolation?.level).toBe("jail+pid");
        // Cắt quanh 1 giây, không trượt tới 30 giây:
        expect(elapsed).toBeLessThan(5000);
      },
      30000,
    );

    it(
      "việc agent ngủ 30 giây sau unshare + --pid --fork vẫn bị cắt đúng trần 1 giây (hồi quy kỷ luật SIGKILL)",
      async () => {
        const worker = new AgentWorker(
          { command: "sleep", args: ["30"] },
          15000,
          {
            environment: new SandboxWorkerEnvironment(sandboxRoot),
            memoryLimitMb: 0,
            isolator: new UnshareIsolator({ enabled: true }),
          },
        );
        const job = createJob({
          id: "job-pid-timeout-agent",
          title: "Việc agent tích hợp jail+pid",
          kind: "agent",
          commandLine: "Hãy ngủ thật lâu",
          cost: 1,
          createdAt: "2026-11-28T00:00:00.000Z",
          timeoutMs: 1000,
        });
        const started = Date.now();
        const result = await worker.run(job);
        const elapsed = Date.now() - started;
        expect(result.ok).toBe(false);
        expect(result.timedOut).toBe(true);
        expect(result.isolation?.level).toBe("jail+pid");
        expect(elapsed).toBeLessThan(5000);
      },
      30000,
    );
  },
);
