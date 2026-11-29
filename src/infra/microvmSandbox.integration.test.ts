import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJob, type Job } from "../domain/job.js";
import { MicroVmSandboxBackend } from "./microvmSandbox.js";
import { NamespaceSandboxBackend } from "./sandbox.js";
import { UnshareIsolator } from "./isolation.js";
import { ShellWorker } from "./shellWorker.js";
import { jobDirName, SandboxWorkerEnvironment } from "./workerEnvironment.js";

// KIỂM CHỨNG TÍCH HỢP THẬT cho backend microVM — chỉ chạy khi
// máy có đủ BỐN thứ: thiết bị KVM (/dev/kvm), một lệnh RUNNER
// microVM thật theo hợp đồng của backend, một ảnh nhân và một
// ảnh gốc file chứa `sh`. Cả bốn được chỉ qua biến môi trường
// AI_OS_MICROVM_RUNNER / AI_OS_MICROVM_KERNEL /
// AI_OS_MICROVM_ROOTFS (KVM tự dò). Thiếu một thứ thì cả nhóm
// test này SKIP một cách rõ ràng (vitest báo skipped, không báo
// passed): không ai được nhận là "đã chạy microVM thật" khi
// chưa chạy. Trên máy phát triển hiện tại (không có KVM, không
// có runner thật) nhóm này skip toàn bộ — phần kiểm chứng ở đó
// là microvmSandbox.test.ts với runner giả lập.

const RUNNER = process.env.AI_OS_MICROVM_RUNNER ?? "";
const KERNEL = process.env.AI_OS_MICROVM_KERNEL ?? "";
const ROOTFS = process.env.AI_OS_MICROVM_ROOTFS ?? "";

const microVmReady =
  existsSync("/dev/kvm") &&
  RUNNER.length > 0 &&
  existsSync(RUNNER) &&
  KERNEL.length > 0 &&
  existsSync(KERNEL) &&
  ROOTFS.length > 0 &&
  existsSync(ROOTFS);

function shellJob(id: string, commandLine: string): Job {
  return createJob({
    id,
    title: "Việc shell",
    kind: "shell",
    commandLine,
    cost: 1,
    createdAt: "2026-11-28T00:00:00.000Z",
  });
}

describe.skipIf(!microVmReady)(
  "tích hợp thật — backend microVM trên máy này",
  () => {
    let sandboxRoot: string;
    let specDir: string;

    beforeEach(async () => {
      sandboxRoot = await mkdtemp(join(tmpdir(), "ai-os-microvm-it-"));
      specDir = join(sandboxRoot, "vm-specs");
    });

    afterEach(async () => {
      await rm(sandboxRoot, { recursive: true, force: true });
    });

    function realWorker(timeoutMs = 60_000): ShellWorker {
      const backend = new MicroVmSandboxBackend({
        runner: RUNNER,
        kernelImagePath: KERNEL,
        rootfsPath: ROOTFS,
        cpus: 1,
        specDir,
        fallback: new NamespaceSandboxBackend(
          new UnshareIsolator({ enabled: true }),
        ),
      });
      return new ShellWorker(timeoutMs, {
        environment: new SandboxWorkerEnvironment(sandboxRoot, process.env),
        memoryLimitMb: 512,
        backend,
      });
    }

    it(
      "việc ghi vào /work: file hiện ra ở thư mục việc trên máy chủ, mức cách ly ghi là microvm",
      async () => {
        const job = shellJob(
          "job-vm-work",
          "printf 'trong-may' > ket-qua.txt && cat ket-qua.txt",
        );
        const result = await realWorker().run(job);
        expect(result.ok).toBe(true);
        expect(result.output).toContain("trong-may");
        expect(result.isolation?.level).toBe("microvm");
        const onHost = await readFile(
          join(sandboxRoot, jobDirName(job.id), "ket-qua.txt"),
          "utf8",
        );
        expect(onHost).toBe("trong-may");
      },
      90_000,
    );

    it(
      "quá trần thời gian: máy bị diệt theo tên, lần chạy kết thúc nhanh và ghi timedOut",
      async () => {
        const job = shellJob("job-vm-sleep", "sleep 60");
        const started = Date.now();
        const result = await realWorker(2000).run(job);
        expect(Date.now() - started).toBeLessThan(30_000);
        expect(result.ok).toBe(false);
        expect(result.timedOut).toBe(true);
        expect(result.isolation?.level).toBe("microvm");
      },
      90_000,
    );
  },
);
