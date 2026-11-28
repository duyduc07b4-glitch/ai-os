// Kho hàng đợi việc lưu bền bằng file JSON.
// Ghi theo kiểu "ghi file tạm rồi đổi tên" để OS có bị tắt giữa chừng
// thì file chính cũng không bao giờ dở dang — mở lại là thấy đúng trạng thái.
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { Job } from "../domain/job.js";
import type { JobStore } from "../domain/ports.js";

export class FileJobStore implements JobStore {
  constructor(private readonly filePath: string) {}

  async load(): Promise<Job[]> {
    try {
      const raw = await readFile(this.filePath, "utf8");
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) {
        return [];
      }
      // File ghi bởi bản cũ (trước khi có phụ thuộc việc / việc định kỳ /
      // sản phẩm đầu ra / trần thời gian riêng / lịch giờ tường) thiếu
      // các trường mới — chuẩn hoá về giá trị mặc định "không có" để
      // domain luôn thấy đủ trường.
      return (parsed as Job[]).map((job) => ({
        ...job,
        dependsOn: Array.isArray(job.dependsOn) ? job.dependsOn : [],
        everyMs: typeof job.everyMs === "number" ? job.everyMs : null,
        runAt: typeof job.runAt === "string" ? job.runAt : null,
        dailyAt: typeof job.dailyAt === "string" ? job.dailyAt : null,
        weeklyDay: typeof job.weeklyDay === "number" ? job.weeklyDay : null,
        weeklyAt: typeof job.weeklyAt === "string" ? job.weeklyAt : null,
        monthlyDay:
          typeof job.monthlyDay === "number" ? job.monthlyDay : null,
        monthlyAt: typeof job.monthlyAt === "string" ? job.monthlyAt : null,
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
                typeof change.linkTarget === "string"
                  ? change.linkTarget
                  : null,
              sourceLinkTarget:
                typeof change.sourceLinkTarget === "string"
                  ? change.sourceLinkTarget
                  : null,
            }))
          : [],
        worktreeAppliedAt:
          typeof job.worktreeAppliedAt === "string"
            ? job.worktreeAppliedAt
            : null,
        artifacts: Array.isArray(job.artifacts) ? job.artifacts : [],
        timeoutMs: typeof job.timeoutMs === "number" ? job.timeoutMs : null,
      }));
    } catch {
      return [];
    }
  }

  async save(jobs: Job[]): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true });
    const tmpPath = `${this.filePath}.tmp`;
    await writeFile(tmpPath, `${JSON.stringify(jobs, null, 2)}\n`, "utf8");
    await rename(tmpPath, this.filePath);
  }
}
