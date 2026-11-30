// Kho hàng đợi việc lưu bền bằng file JSON.
//
// GHI: qua bộ ghi nguyên tử (infra/atomicWrite.ts) — file tạm cùng
// thư mục + fsync + đổi tên + fsync thư mục — nên OS bị tắt/mất điện
// giữa chừng cũng không bao giờ để lại file viết dở ở đường dẫn chính.
//
// ĐỌC — CHỊU FILE HỎNG: file tồn tại mà không đọc được (JSON hỏng,
// không phải mảng việc, có mục không phải hồ sơ việc) thì TUYỆT ĐỐI
// không nuốt lỗi thành "hàng đợi trống": hành vi là CÁCH LY file hỏng
// (đổi tên kèm dấu thời gian, giữ nguyên từng byte để còn cứu được)
// rồi ném CorruptQueueError nói rõ file nào, bản cách ly ở đâu, cách
// khôi phục. Mọi lệnh chạm vào hàng đợi đều dừng an toàn tại đó cho
// tới khi chủ xử lý — thà dừng còn hơn âm thầm ghi đè mất toàn bộ
// hàng đợi ở lần lưu kế tiếp. File không tồn tại mới là "hàng đợi
// trống" hợp lệ (lần chạy đầu tiên).
import { readFile, rename } from "node:fs/promises";
import { basename } from "node:path";
import { DEFAULT_QUEUE_NAME, type Job } from "../domain/job.js";
import type { JobStore } from "../domain/ports.js";
import { writeFileAtomic } from "./atomicWrite.js";

/** Lỗi file hàng đợi bị hỏng — mang đường dẫn bản cách ly (null khi không di chuyển được). */
export class CorruptQueueError extends Error {
  constructor(
    message: string,
    readonly quarantinePath: string | null,
  ) {
    super(message);
    this.name = "CorruptQueueError";
  }
}

export class FileJobStore implements JobStore {
  constructor(private readonly filePath: string) {}

  async load(): Promise<Job[]> {
    let raw: string;
    try {
      raw = await readFile(this.filePath, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return [];
      }
      throw err;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw await this.quarantine(
        `JSON không đọc được (${err instanceof Error ? err.message : String(err)})`,
      );
    }
    if (!Array.isArray(parsed)) {
      throw await this.quarantine(
        "nội dung không phải một mảng các hồ sơ việc",
      );
    }
    if (
      parsed.some((entry) => typeof entry !== "object" || entry === null)
    ) {
      throw await this.quarantine(
        "có mục trong mảng không phải hồ sơ việc (object)",
      );
    }
    // File ghi bởi bản cũ (trước khi có phụ thuộc việc / việc định kỳ /
    // sản phẩm đầu ra / trần thời gian riêng / lịch giờ tường / lịch
    // cron / hàng đợi có tên) thiếu các trường mới — chuẩn hoá về giá
    // trị mặc định "không có" để domain luôn thấy đủ trường.
    return (parsed as Job[]).map((job) => ({
      ...job,
      // Hồ sơ của bản cũ (trước cải tiến 47) không có hàng đợi —
      // chuẩn hoá về hàng đợi mặc định "default" (mọi việc cũ đều
      // thuộc hàng đợi duy nhất đó, hành vi không đổi).
      queue:
        typeof job.queue === "string" && job.queue.length > 0
          ? job.queue
          : DEFAULT_QUEUE_NAME,
      dependsOn: Array.isArray(job.dependsOn) ? job.dependsOn : [],
      everyMs: typeof job.everyMs === "number" ? job.everyMs : null,
      runAt: typeof job.runAt === "string" ? job.runAt : null,
      dailyAt: typeof job.dailyAt === "string" ? job.dailyAt : null,
      weeklyDay: typeof job.weeklyDay === "number" ? job.weeklyDay : null,
      weeklyAt: typeof job.weeklyAt === "string" ? job.weeklyAt : null,
      monthlyDay: typeof job.monthlyDay === "number" ? job.monthlyDay : null,
      monthlyAt: typeof job.monthlyAt === "string" ? job.monthlyAt : null,
      // Hồ sơ của bản cũ (trước cải tiến 46) không có biểu thức cron —
      // chuẩn hoá về null (không hẹn lịch cron).
      cronExpr: typeof job.cronExpr === "string" ? job.cronExpr : null,
      nextRunAt: typeof job.nextRunAt === "string" ? job.nextRunAt : null,
      worktreeSource:
        typeof job.worktreeSource === "string" ? job.worktreeSource : null,
      worktreeChanges: Array.isArray(job.worktreeChanges)
        ? job.worktreeChanges.map((change) => ({
            ...change,
            // Bảng kê của bản cũ (trước cải tiến 19) thiếu các
            // trường căn cứ phía nguồn/đích liên kết — chuẩn hoá
            // về null để lệnh gộp nhận diện đúng là "không kiểm
            // chứng được" và từ chối gộp mặc định.
            sourceSha256:
              typeof change.sourceSha256 === "string"
                ? change.sourceSha256
                : null,
            linkTarget:
              typeof change.linkTarget === "string" ? change.linkTarget : null,
            sourceLinkTarget:
              typeof change.sourceLinkTarget === "string"
                ? change.sourceLinkTarget
                : null,
          }))
        : [],
      worktreeAppliedAt:
        typeof job.worktreeAppliedAt === "string" ? job.worktreeAppliedAt : null,
      // Hồ sơ của bản cũ (trước cải tiến 35) không có danh sách
      // đường đã gộp chọn lọc — chuẩn hoá về [] (bảng kê chưa
      // được gộp chọn lọc đường nào).
      worktreeAppliedFiles: Array.isArray(job.worktreeAppliedFiles)
        ? job.worktreeAppliedFiles.filter(
            (path): path is string => typeof path === "string",
          )
        : [],
      artifacts: Array.isArray(job.artifacts) ? job.artifacts : [],
      timeoutMs: typeof job.timeoutMs === "number" ? job.timeoutMs : null,
      // Hồ sơ của bản cũ (trước cải tiến 24) không có bản đầu ra đã
      // lọc cho agent — chuẩn hoá về "" (chưa có bản lọc) như lúc việc
      // chưa từng chạy.
      agentOutput:
        typeof job.agentOutput === "string" ? job.agentOutput : "",
      // Hồ sơ của bản cũ (trước cải tiến 27) không có lệnh kiểm chứng
      // lẫn dấu kết quả kiểm chứng — chuẩn hoá về null (không có lệnh
      // kiểm chứng / lần chạy gần nhất không qua kiểm chứng).
      verifyCommand:
        typeof job.verifyCommand === "string" ? job.verifyCommand : null,
      verified: typeof job.verified === "boolean" ? job.verified : null,
    }));
  }

  async save(jobs: Job[]): Promise<void> {
    await writeFileAtomic(
      this.filePath,
      `${JSON.stringify(jobs, null, 2)}\n`,
    );
  }

  /**
   * Cách ly file hàng đợi hỏng: đổi tên thành
   * `<file>.corrupt-<dấu thời gian>` (giữ nguyên từng byte), rồi dựng
   * lỗi rõ ràng để nơi gọi dừng an toàn và in cho người chạy. Sau khi
   * cách ly, đường dẫn chính không còn file — lần nạp kế tiếp bắt đầu
   * từ hàng đợi trống, nhưng điều đó chỉ xảy ra SAU khi lỗi này đã
   * được ném ra nổi bật ở lần phát hiện đầu tiên, và dữ liệu gốc vẫn
   * nằm nguyên trong bản cách ly để khôi phục.
   */
  private async quarantine(reason: string): Promise<CorruptQueueError> {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const quarantinePath = `${this.filePath}.corrupt-${stamp}`;
    let moved = true;
    try {
      await rename(this.filePath, quarantinePath);
    } catch {
      moved = false;
    }
    return new CorruptQueueError(
      `File hàng đợi ${this.filePath} BỊ HỎNG — ${reason}. OS DỪNG an toàn tại đây, ` +
        "không ghi đè dữ liệu. " +
        (moved
          ? `File hỏng đã được cách ly nguyên vẹn tại: ${quarantinePath}. `
          : `Không di chuyển được file hỏng — nó vẫn nằm tại ${this.filePath}. `) +
        `Cách khôi phục: mở bản cách ly, sửa lại thành JSON hợp lệ (một mảng các hồ sơ việc) ` +
        `rồi đổi tên lại thành ${basename(this.filePath)}; hoặc xoá bản cách ly để bắt đầu với hàng đợi trống.`,
      moved ? quarantinePath : null,
    );
  }
}
