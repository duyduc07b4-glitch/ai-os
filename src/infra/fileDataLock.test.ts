// Test KHOÁ FILE thư mục dữ liệu (FileDataLock) — cải tiến lõi 20.
// Bao phủ: giữ/nhả khoá, lồng nhau cùng thể hiện, tiến trình thứ hai
// bị từ chối RÕ RÀNG (PID + mốc giữ), khoá cũ hồi (PID đã chết, nội
// dung hỏng đã già) được thu hồi, nội dung hỏng còn tươi thì coi như
// đang sống, nhả khoá không xoá nhầm khoá của người khác, và kiểm
// chứng bằng HAI TIẾN TRÌNH THẬT (một tiến trình node lạ giữ khoá
// theo đúng giao thức file — tiến trình này phải bị từ chối nêu đúng
// PID của nó, và sau khi nó chết khoá phải được thu hồi).
import { spawn, type ChildProcess } from "node:child_process";
import {
  access,
  mkdtemp,
  readFile,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJob } from "../domain/job.js";
import { DataDirLockedError, FileDataLock } from "./fileDataLock.js";
import { FileJobStore } from "./fileJobStore.js";
import { sleep } from "./scheduler.js";

async function tempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "ai-os-lock-test-"));
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/** Chạy một tiến trình node ngắn ngủi và lấy PID của nó sau khi nó đã chết hẳn. */
async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  const pid = child.pid;
  if (!pid) {
    throw new Error("không spawn được tiến trình thử");
  }
  await new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
  });
  return pid;
}

describe("FileDataLock — khoá độc quyền thư mục dữ liệu", () => {
  it("giữ khoá thì chạy được việc bên trong và trả đúng kết quả; nhả xong file khoá biến mất", async () => {
    const dir = await tempDir();
    const lockPath = join(dir, "LOCK");
    const lock = new FileDataLock(lockPath);
    const result = await lock.withLock(async () => {
      expect(await exists(lockPath)).toBe(true);
      const content = JSON.parse(await readFile(lockPath, "utf8")) as {
        pid: number;
      };
      expect(content.pid).toBe(process.pid);
      return 42;
    });
    expect(result).toBe(42);
    expect(await exists(lockPath)).toBe(false);
  });

  it("lồng nhau trên CÙNG một thể hiện thì không tự khoá mình", async () => {
    const dir = await tempDir();
    const lock = new FileDataLock(join(dir, "LOCK"));
    const result = await lock.withLock(() =>
      lock.withLock(async () => "trong",
      ),
    );
    expect(result).toBe("trong");
    expect(await exists(join(dir, "LOCK"))).toBe(false);
  });

  it("thể hiện thứ hai bị TỪ CHỐI rõ ràng trong lúc thể hiện đầu đang giữ — nêu PID và mốc giữ", async () => {
    const dir = await tempDir();
    const lockPath = join(dir, "LOCK");
    const first = new FileDataLock(lockPath);
    const second = new FileDataLock(lockPath);
    let entered!: () => void;
    const enteredPromise = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const holding = first.withLock(async () => {
      entered();
      await gate;
    });
    await enteredPromise;
    const err = await second
      .withLock(async () => "không bao giờ tới đây")
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DataDirLockedError);
    const locked = err as DataDirLockedError;
    expect(locked.holderPid).toBe(process.pid);
    expect(locked.message).toContain(`PID ${process.pid}`);
    expect(locked.message).toContain("KHOÁ");
    release();
    await holding;
    // Nhả xong thì thể hiện thứ hai vào được bình thường.
    await expect(second.withLock(async () => "vào")).resolves.toBe("vào");
  });

  it("hai lời gọi ĐỘC LẬP đồng thời trên CÙNG một thể hiện: xếp hàng nối tiếp, không chạy xen nhau", async () => {
    const dir = await tempDir();
    const lock = new FileDataLock(join(dir, "LOCK"));
    const order: string[] = [];
    let releaseFirst!: () => void;
    const gateFirst = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const first = lock.withLock(async () => {
      order.push("first-start");
      await gateFirst;
      order.push("first-end");
    });
    const second = lock.withLock(async () => {
      order.push("second");
    });
    // Cho cả hai cùng "chạy" — second phải đứng chờ sau first.
    await sleep(50);
    expect(order).toEqual(["first-start"]);
    releaseFirst();
    await Promise.all([first, second]);
    expect(order).toEqual(["first-start", "first-end", "second"]);
  });

  it("hai phía đọc–sửa–ghi xen nhau: phía sau bị từ chối khi phía trước đang giữ, thử lại sau thì KHÔNG mất việc, JSON không hỏng", async () => {
    const dir = await tempDir();
    const queuePath = join(dir, "queue.json");
    const lockPath = join(dir, "LOCK");
    const lockA = new FileDataLock(lockPath);
    const lockB = new FileDataLock(lockPath);
    const storeA = new FileJobStore(queuePath);
    const storeB = new FileJobStore(queuePath);
    const jobA = createJob({
      id: "job-a",
      title: "Việc của A",
      kind: "shell",
      commandLine: "date",
      cost: 1,
      createdAt: "2026-11-28T00:00:00.000Z",
    });
    const jobB = createJob({
      id: "job-b",
      title: "Việc của B",
      kind: "shell",
      commandLine: "date",
      cost: 1,
      createdAt: "2026-11-28T00:00:00.000Z",
    });
    let enteredA!: () => void;
    const enteredPromise = new Promise<void>((resolve) => {
      enteredA = resolve;
    });
    let releaseA!: () => void;
    const gateA = new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    const rmwA = lockA.withLock(async () => {
      const jobs = await storeA.load();
      enteredA();
      await gateA; // giữ khoá trong lúc B thử chen vào
      jobs.push(jobA);
      await storeA.save(jobs);
    });
    await enteredPromise;
    await expect(
      lockB.withLock(async () => {
        const jobs = await storeB.load();
        jobs.push(jobB);
        await storeB.save(jobs);
      }),
    ).rejects.toBeInstanceOf(DataDirLockedError);
    releaseA();
    await rmwA;
    // B thử lại sau khi A xong: vào được, và kết quả cuối có CẢ HAI việc.
    await lockB.withLock(async () => {
      const jobs = await storeB.load();
      jobs.push(jobB);
      await storeB.save(jobs);
    });
    const final = await new FileJobStore(queuePath).load();
    expect(final.map((j) => j.id)).toEqual(["job-a", "job-b"]);
    const raw = JSON.parse(await readFile(queuePath, "utf8")) as unknown[];
    expect(raw).toHaveLength(2);
  });

  it("khoá cũ hồi — PID người giữ đã chết: được thu hồi an toàn và giành lại được", async () => {
    const dir = await tempDir();
    const lockPath = join(dir, "LOCK");
    const pid = await deadPid();
    await writeFile(
      lockPath,
      `${JSON.stringify({
        pid,
        token: "token-cua-tien-trinh-da-chet",
        acquiredAt: "2026-11-28T00:00:00.000Z",
        host: "may-test",
      })}\n`,
      "utf8",
    );
    const lock = new FileDataLock(lockPath);
    await expect(lock.withLock(async () => "giành được")).resolves.toBe(
      "giành được",
    );
    expect(await exists(lockPath)).toBe(false);
  });

  it("khoá cũ hồi — nội dung hỏng và file đã già quá ân hạn: thu hồi được", async () => {
    const dir = await tempDir();
    const lockPath = join(dir, "LOCK");
    await writeFile(lockPath, "{hong-giua-chung", "utf8");
    const longAgo = new Date(Date.now() - 60_000);
    await utimes(lockPath, longAgo, longAgo);
    const lock = new FileDataLock(lockPath);
    await expect(lock.withLock(async () => "ok")).resolves.toBe("ok");
  });

  it("nội dung khoá không đọc được nhưng file còn TƯƠI (trong ân hạn): coi như đang sống, từ chối rõ ràng", async () => {
    const dir = await tempDir();
    const lockPath = join(dir, "LOCK");
    await writeFile(lockPath, "{vua-tao-chua-ghi-xong", "utf8");
    const lock = new FileDataLock(lockPath);
    await expect(lock.withLock(async () => "x")).rejects.toBeInstanceOf(
      DataDirLockedError,
    );
  });

  it("nhả khoá KHÔNG xoá file khoá đã bị thay bằng khoá của người khác", async () => {
    const dir = await tempDir();
    const lockPath = join(dir, "LOCK");
    const lock = new FileDataLock(lockPath);
    await lock.withLock(async () => {
      // Giả lập: khoá của mình bị thu hồi giữa chừng và một tiến
      // trình khác đã giành được khoá mới (token khác).
      await writeFile(
        lockPath,
        `${JSON.stringify({
          pid: 999_999,
          token: "token-cua-nguoi-khac",
          acquiredAt: new Date().toISOString(),
          host: "may-test",
        })}\n`,
        "utf8",
      );
    });
    // Sau khi nhả, file khoá của người khác vẫn còn nguyên.
    expect(await exists(lockPath)).toBe(true);
    const content = JSON.parse(await readFile(lockPath, "utf8")) as {
      token: string;
    };
    expect(content.token).toBe("token-cua-nguoi-khac");
  });

  it("HAI TIẾN TRÌNH THẬT: tiến trình lạ đang giữ khoá → bị từ chối nêu đúng PID của nó; nó chết → thu hồi được", async () => {
    const dir = await tempDir();
    const lockPath = join(dir, "LOCK");
    const script = `
      const fs = require("node:fs");
      const fd = fs.openSync(process.env.LOCK_PATH, "wx");
      fs.writeFileSync(fd, JSON.stringify({
        pid: process.pid,
        token: "foreign-token",
        acquiredAt: new Date().toISOString(),
        host: "foreign",
      }) + "\\n");
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      console.log("holding");
      setTimeout(() => {}, 30000);
    `;
    const child: ChildProcess = spawn(process.execPath, ["-e", script], {
      env: { ...process.env, LOCK_PATH: lockPath },
      stdio: ["ignore", "pipe", "pipe"],
    });
    try {
      await new Promise<void>((resolve, reject) => {
        child.stdout?.on("data", (chunk: Buffer) => {
          if (chunk.toString().includes("holding")) {
            resolve();
          }
        });
        child.once("error", reject);
        void sleep(10_000).then(() =>
          reject(new Error("tiến trình lạ không giữ khoá kịp")),
        );
      });
      const lock = new FileDataLock(lockPath);
      const err = await lock
        .withLock(async () => "không bao giờ tới đây")
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(DataDirLockedError);
      expect((err as DataDirLockedError).holderPid).toBe(child.pid);
      expect((err as Error).message).toContain(`PID ${child.pid}`);
    } finally {
      child.kill("SIGKILL");
      await new Promise<void>((resolve) => {
        child.once("exit", () => resolve());
      });
    }
    // Tiến trình lạ đã chết hẳn: khoá của nó là cũ hồi, giành lại được.
    const lock = new FileDataLock(lockPath);
    await expect(lock.withLock(async () => "thu hồi")).resolves.toBe(
      "thu hồi",
    );
    expect(await exists(lockPath)).toBe(false);
  }, 20_000);
});
