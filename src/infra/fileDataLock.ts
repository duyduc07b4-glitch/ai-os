// KHOÁ FILE liên tiến trình cho thư mục dữ liệu (cài đặt cổng
// DataLock ở domain/ports.ts). Mục đích: hai tiến trình ai-os trên
// CÙNG thư mục dữ liệu không bao giờ ghi đè lẫn nhau — tại một thời
// điểm chỉ một tiến trình ở trong vùng tới hạn (đọc–sửa–ghi hàng
// đợi, vòng chạy nhân, ghi thêm nhật ký).
//
// Cơ chế: file khoá `LOCK` trong thư mục dữ liệu, tạo ĐỘC QUYỀN bằng
// open(O_CREAT | O_EXCL) — hệ điều hành bảo đảm chỉ một tiến trình
// tạo được. Nội dung file là một dòng JSON: { pid, token, acquiredAt,
// host } — token ngẫu nhiên theo từng lần giữ để lúc nhả khoá chỉ xoá
// đúng khoá của mình. Người giữ khoá fsync nội dung ngay sau khi tạo.
//
// Tiến trình thứ hai gặp file khoá:
// - PID trong khoá còn SỐNG trên máy này → khoá đang sống: ném
//   DataDirLockedError nói rõ PID nào giữ, từ khi nào. KHÔNG chờ,
//   KHÔNG ghi đè — người chạy tự quyết định chạy lại sau.
// - PID đã CHẾT (process.kill(pid, 0) báo ESRCH) → khoá CŨ HỒI: thu
//   hồi an toàn — đọc lại nội dung, chỉ xoá khi nội dung không đổi
//   so với lúc xét (tránh xoá nhầm khoá mới của tiến trình khác vừa
//   giành được), rồi tạo lại khoá cho mình.
// - Nội dung khoá không đọc được (tiến trình giữ bị giết đúng giữa
//   khoảnh khắc tạo file–ghi nội dung, hoặc file bị sửa tay): chỉ coi
//   là cũ hồi khi file đã GIÀ hơn thời gian ân hạn (5 giây) — người
//   giữ thật ghi nội dung ngay sau khi tạo, quá 5 giây mà vẫn không
//   đọc được thì không ai đang giữ cả. Trong ân hạn thì coi như đang
//   sống và báo lỗi như trên (thà báo nhầm còn hơn hai tiến trình
//   cùng ghi).
//
// TRONG CÙNG MỘT TIẾN TRÌNH, một thể hiện khoá phục vụ nhiều nơi
// dùng (nhân + nhật ký ở điểm lắp ráp): lời gọi LỒNG trong cùng một
// chuỗi async (nhân đang giữ khoá gọi nhật ký ghi thêm) được nhận
// diện bằng AsyncLocalStorage và chạy thẳng — đó là một vùng tới hạn
// duy nhất. Lời gọi ĐỘC LẬP thứ hai trên cùng thể hiện (hai thao tác
// bất đồng bộ không lồng nhau) thì XẾP HÀNG chờ thao tác trước xong
// (mutex trong bộ nhớ) thay vì chui qua khoá — xếp hàng chỉ áp dụng
// trong nội bộ một thể hiện/một tiến trình; giữa các tiến trình vẫn
// là từ chối ngay như trên. Hệ quả cần biết: đoạn mã chạy lồng phải
// nằm trong chuỗi async của vùng tới hạn — một nhánh async "thả
// trôi" tách ra khỏi chuỗi đó mà gọi khoá sau khi vùng tới hạn đã
// đóng thì nằm ngoài bảo vệ, như mọi mutex theo ngữ cảnh khác.
//
// GIỚI HẠN nói thẳng: xét PID chỉ có nghĩa trên CÙNG MỘT MÁY — thư
// mục dữ liệu phải nằm trên đĩa của máy chạy ai-os, không dùng qua
// thư mục mạng (NFS/SSHFS...), ở đó PID của máy khác vô nghĩa. Và
// đây là khoá tư vấn: nó phối hợp các tiến trình ai-os với nhau,
// không chặn được chương trình lạ cố tình ghi vào thư mục dữ liệu.
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import {
  mkdir,
  open,
  readFile,
  stat,
  unlink,
  type FileHandle,
} from "node:fs/promises";
import { hostname } from "node:os";
import { dirname } from "node:path";
import type { DataLock } from "../domain/ports.js";

/** Ân hạn cho file khoá chưa có nội dung đọc được (xem đầu file). */
const STALE_GRACE_MS = 5_000;
/** Số lần thử giành khoá tối đa khi liên tục gặp khoá cũ hồi bị tranh. */
const MAX_ACQUIRE_ATTEMPTS = 8;

interface LockContent {
  pid: number;
  token: string;
  acquiredAt: string;
  host: string;
}

/**
 * Lỗi "thư mục dữ liệu đang bị khoá": mang theo PID người giữ và mốc
 * giữ (khi đọc được) để nơi gọi in ra cho người chạy thấy rõ.
 */
export class DataDirLockedError extends Error {
  constructor(
    message: string,
    readonly holderPid: number | null,
    readonly holderSince: string | null,
    readonly lockPath: string,
  ) {
    super(message);
    this.name = "DataDirLockedError";
  }
}

type ExistingVerdict =
  | { kind: "live"; pid: number | null; acquiredAt: string | null }
  | { kind: "stale"; raw: string | null };

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM = tiến trình tồn tại nhưng thuộc người dùng khác — vẫn sống.
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

export class FileDataLock implements DataLock {
  /** Ngữ cảnh "đang ở trong vùng tới hạn của thể hiện này" — theo chuỗi async. */
  private readonly context = new AsyncLocalStorage<{ token: string }>();
  /** Chuỗi mutex trong bộ nhớ: các lời gọi độc lập trên cùng thể hiện xếp hàng tại đây. */
  private chain: Promise<void> = Promise.resolve();
  /** Token của lần giữ file khoá hiện tại của thể hiện này; null khi không giữ. */
  private acquiredToken: string | null = null;

  constructor(private readonly lockPath: string) {}

  async withLock<T>(fn: () => Promise<T>): Promise<T> {
    if (this.context.getStore()) {
      // Gọi lồng trong cùng chuỗi async của vùng tới hạn hiện tại:
      // chạy thẳng, không giành lại, không xếp hàng.
      return fn();
    }
    // Lời gọi độc lập: xếp hàng sau lời gọi đang chạy trên cùng thể
    // hiện (nếu có), rồi mới giành file khoá liên tiến trình.
    let releaseChain!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseChain = resolve;
    });
    const previous = this.chain;
    this.chain = gate;
    await previous;
    let acquired = false;
    try {
      await this.acquireFile();
      acquired = true;
      return await this.context.run(
        { token: this.acquiredToken as string },
        fn,
      );
    } finally {
      if (acquired) {
        await this.releaseFile();
      }
      releaseChain();
    }
  }

  private async acquireFile(): Promise<void> {
    await mkdir(dirname(this.lockPath), { recursive: true });
    const token = randomUUID();
    for (let attempt = 1; attempt <= MAX_ACQUIRE_ATTEMPTS; attempt += 1) {
      let handle: FileHandle | undefined;
      try {
        handle = await open(this.lockPath, "wx");
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
          throw err;
        }
        const verdict = await this.inspectExisting();
        if (verdict.kind === "live") {
          throw this.lockedError(verdict.pid, verdict.acquiredAt);
        }
        // Khoá cũ hồi: xoá (chỉ khi nội dung chưa đổi) rồi thử lại.
        await this.removeIfUnchanged(verdict.raw);
        continue;
      }
      try {
        const content: LockContent = {
          pid: process.pid,
          token,
          acquiredAt: new Date().toISOString(),
          host: hostname(),
        };
        await handle.writeFile(`${JSON.stringify(content)}\n`, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      this.acquiredToken = token;
      return;
    }
    throw new DataDirLockedError(
      `Không giành được khoá của thư mục dữ liệu sau ${MAX_ACQUIRE_ATTEMPTS} lần thử — ` +
        "có tiến trình khác đang liên tục tranh khoá. Chạy lại sau ít giây.",
      null,
      null,
      this.lockPath,
    );
  }

  private async releaseFile(): Promise<void> {
    const token = this.acquiredToken;
    this.acquiredToken = null;
    if (token === null) {
      return;
    }
    try {
      const raw = await readFile(this.lockPath, "utf8");
      const parsed = JSON.parse(raw) as Partial<LockContent>;
      // Chỉ xoá khi file khoá vẫn là của mình: nếu khoá của mình từng
      // bị coi là cũ hồi và bị thu hồi trong lúc mình còn chạy (tiến
      // trình bị treo rất lâu chẳng hạn), file hiện tại thuộc về
      // người khác — xoá nó là phá khoá của họ.
      if (parsed.token === token) {
        await unlink(this.lockPath);
      }
    } catch {
      // File khoá đã biến mất hoặc không đọc được: không còn gì để
      // nhả. Nếu khoá thật sự còn sót, cơ chế cũ hồi (PID đã chết)
      // sẽ thu hồi ở lần giành khoá sau.
    }
  }

  /** Xét file khoá đang tồn tại: đang sống (ai giữ) hay cũ hồi. */
  private async inspectExisting(): Promise<ExistingVerdict> {
    let raw: string;
    try {
      raw = await readFile(this.lockPath, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        // Người giữ vừa nhả khoá giữa chừng — coi như cũ hồi, thử lại.
        return { kind: "stale", raw: null };
      }
      throw err;
    }
    let parsed: Partial<LockContent> | null = null;
    try {
      parsed = JSON.parse(raw) as Partial<LockContent>;
    } catch {
      parsed = null;
    }
    if (parsed && typeof parsed.pid === "number") {
      if (isPidAlive(parsed.pid)) {
        return {
          kind: "live",
          pid: parsed.pid,
          acquiredAt:
            typeof parsed.acquiredAt === "string" ? parsed.acquiredAt : null,
        };
      }
      return { kind: "stale", raw };
    }
    // Nội dung không đọc được: ân hạn theo tuổi file (xem đầu file).
    try {
      const info = await stat(this.lockPath);
      if (Date.now() - info.mtimeMs > STALE_GRACE_MS) {
        return { kind: "stale", raw };
      }
    } catch {
      return { kind: "stale", raw: null };
    }
    return { kind: "live", pid: null, acquiredAt: null };
  }

  /**
   * Xoá file khoá cũ hồi — nhưng chỉ khi nội dung VẪN đúng như lúc
   * xét: nếu đã khác, một tiến trình khác vừa giành khoá mới, để yên
   * cho vòng thử lại xét tiếp. Trả true khi file đã biến mất/đã xoá.
   */
  private async removeIfUnchanged(raw: string | null): Promise<boolean> {
    if (raw === null) {
      return true;
    }
    let current: string;
    try {
      current = await readFile(this.lockPath, "utf8");
    } catch {
      return true;
    }
    if (current !== raw) {
      return false;
    }
    await unlink(this.lockPath).catch(() => undefined);
    return true;
  }

  private lockedError(
    pid: number | null,
    acquiredAt: string | null,
  ): DataDirLockedError {
    const who =
      pid !== null
        ? `tiến trình ai-os PID ${pid}${acquiredAt ? `, giữ khoá từ ${acquiredAt}` : ""}`
        : "một tiến trình ai-os khác (chưa đọc được thông tin người giữ — file khoá vừa được tạo)";
    return new DataDirLockedError(
      `Thư mục dữ liệu đang bị KHOÁ bởi ${who} — hai tiến trình ai-os không được ghi cùng lúc, ` +
        "lệnh này dừng tại đây thay vì ghi đè dữ liệu. Chờ tiến trình kia xong rồi chạy lại. " +
        "Nếu chắc chắn tiến trình giữ khoá đã chết, khoá cũ sẽ tự được thu hồi ở lần chạy sau " +
        `(hoặc xoá file khoá ${this.lockPath} bằng tay).`,
      pid,
      acquiredAt,
      this.lockPath,
    );
  }
}
