import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJob, type Job } from "../domain/job.js";
import { DockerSandboxBackend, NamespaceSandboxBackend } from "./sandbox.js";
import { UnshareIsolator } from "./isolation.js";
import { ShellWorker } from "./shellWorker.js";
import { jobDirName, SandboxWorkerEnvironment } from "./workerEnvironment.js";

// KIỂM CHỨNG TÍCH HỢP THẬT cho backend Docker — chỉ chạy khi máy
// có Docker daemon đang chạy VÀ ảnh nền đã có sẵn tại chỗ. Thiếu
// một trong hai thì cả nhóm test này SKIP một cách rõ ràng (vitest
// báo skipped, không báo passed): ai-os KHÔNG tự kéo ảnh trong
// test, và không ai được nhận là "đã chạy Docker thật" khi chưa
// chạy. Trên máy phát triển hiện tại (không có lệnh docker) nhóm
// này skip toàn bộ — phần kiểm chứng ở đó là sandbox.test.ts với
// CLI docker giả lập.

const DOCKER_IMAGE = "alpine:latest";

function dockerDaemonAvailable(): boolean {
  try {
    execFileSync("docker", ["info"], { stdio: "pipe", timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

function dockerImageAvailable(image: string): boolean {
  try {
    execFileSync("docker", ["image", "inspect", image], {
      stdio: "pipe",
      timeout: 5000,
    });
    return true;
  } catch {
    return false;
  }
}

const dockerReady =
  dockerDaemonAvailable() && dockerImageAvailable(DOCKER_IMAGE);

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

describe.skipIf(!dockerReady)(
  "tích hợp thật — backend Docker trên máy này",
  () => {
    let sandboxRoot: string;

    beforeEach(async () => {
      sandboxRoot = await mkdtemp(join(tmpdir(), "ai-os-docker-it-"));
    });

    afterEach(async () => {
      await rm(sandboxRoot, { recursive: true, force: true });
    });

    function realWorker(): ShellWorker {
      const backend = new DockerSandboxBackend({
        image: DOCKER_IMAGE,
        cpus: 1,
        fallback: new NamespaceSandboxBackend(
          new UnshareIsolator({ enabled: true }),
        ),
      });
      return new ShellWorker(20_000, {
        environment: new SandboxWorkerEnvironment(sandboxRoot, process.env),
        memoryLimitMb: 512,
        backend,
      });
    }

    it(
      "việc ghi vào /work: file hiện ra ở thư mục việc trên máy chủ, mức cách ly ghi là docker",
      async () => {
        const job = shellJob(
          "job-docker-work",
          "printf 'trong-hop' > ket-qua.txt && cat ket-qua.txt",
        );
        const result = await realWorker().run(job);
        expect(result.ok).toBe(true);
        expect(result.output).toContain("trong-hop");
        expect(result.isolation?.level).toBe("docker");
        const onHost = await readFile(
          join(sandboxRoot, jobDirName(job.id), "ket-qua.txt"),
          "utf8",
        );
        expect(onHost).toBe("trong-hop");
      },
      30_000,
    );

    it(
      "mạng trong hộp TẮT thật: gọi ra địa chỉ ngoài thất bại",
      async () => {
        const job = shellJob(
          "job-docker-net",
          "wget -q -O /dev/null -T 3 http://1.1.1.1 && echo NET-OK || echo NET-BLOCKED",
        );
        const result = await realWorker().run(job);
        expect(result.ok).toBe(true);
        expect(result.output).toContain("NET-BLOCKED");
        expect(result.output).not.toContain("NET-OK");
      },
      30_000,
    );

    it(
      "việc trong hộp KHÔNG chạy bằng root: id -u trong hộp bằng uid của tiến trình OS",
      async () => {
        const uid =
          typeof process.getuid === "function" ? process.getuid() : null;
        if (uid === null || uid === 0) {
          // Không có uid POSIX, hoặc chính OS chạy bằng root — khi
          // đó khẳng định "không phải root" không có nghĩa để kiểm.
          return;
        }
        const job = shellJob("job-docker-user", "id -u");
        const result = await realWorker().run(job);
        expect(result.ok).toBe(true);
        expect(result.output).toContain(String(uid));
        expect(result.isolation?.level).toBe("docker");
      },
      30_000,
    );
  },
);
