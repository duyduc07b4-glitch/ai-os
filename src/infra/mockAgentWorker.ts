// Bộ chạy worker AGENT GIẢ — dùng cho test tự động.
// Khác MockWorker (giả cho lệnh shell), bản giả này GHI LẠI mọi prompt
// đã nhận vào `receivedPrompts` để test kiểm chứng được rằng nhân đã
// truyền đúng prompt cho worker agent, nguyên văn, không sửa đổi.
// Quy ước: prompt chứa "mock-fail" thì trả thất bại, còn lại thành công
// và đầu ra nhắc lại prompt đã nhận.
import type { Job } from "../domain/job.js";
import type { WorkerResult, WorkerRunner } from "../domain/ports.js";

export class MockAgentWorker implements WorkerRunner {
  /** Mọi prompt đã nhận, theo đúng thứ tự và nguyên văn. */
  readonly receivedPrompts: string[] = [];

  async run(job: Job): Promise<WorkerResult> {
    this.receivedPrompts.push(job.commandLine);
    if (job.commandLine.includes("mock-fail")) {
      return {
        ok: false,
        exitCode: 1,
        output: `mock-agent: prompt "${job.commandLine}" thất bại theo kịch bản giả.`,
      };
    }
    return {
      ok: true,
      exitCode: 0,
      output: `mock-agent: đã nhận prompt "${job.commandLine}" cho việc "${job.title}".`,
    };
  }
}
