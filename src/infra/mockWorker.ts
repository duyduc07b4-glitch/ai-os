// Bộ chạy worker GIẢ — dùng cho test tự động và chạy thử không tác dụng phụ.
// Quy ước: dòng lệnh chứa "mock-fail" thì trả thất bại, còn lại thành công.
// Nhờ cổng WorkerRunner, test thay worker thật bằng bản giả này mà
// nhân điều phối không hề biết — hành vi nhân được kiểm chứng độc lập.
import type { Job } from "../domain/job.js";
import type { WorkerResult, WorkerRunner } from "../domain/ports.js";

export class MockWorker implements WorkerRunner {
  async run(job: Job): Promise<WorkerResult> {
    if (job.commandLine.includes("mock-fail")) {
      return {
        ok: false,
        exitCode: 1,
        output: `mock: việc "${job.title}" thất bại theo kịch bản giả.`,
      };
    }
    return {
      ok: true,
      exitCode: 0,
      output: `mock: đã chạy "${job.commandLine}" cho việc "${job.title}".`,
    };
  }
}
