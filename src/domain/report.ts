// Bộ dựng báo cáo trạng thái — biến hàng đợi + nhật ký + trạng thái cổng
// thành một cấu trúc gọn cho lớp ui in ra. Thuần dữ liệu, không in ấn ở đây.
import { summarize, type Job } from "./job.js";
import type { JournalEntry } from "./ports.js";
import type { PolicyConfig } from "./policy.js";
import type { RunStatsReport } from "./stats.js";

/**
 * Tóm tắt thời lượng của MỘT việc cho bảng điều khiển: lần chạy gần
 * nhất + tổng thời lượng + số lần chạy — rút từ sổ công sức tổng hợp
 * (domain/stats.ts). Việc chưa từng chạy xong lần nào thì không có mục.
 */
export interface JobDurationSummary {
  runs: number;
  lastDurationMs: number | null;
  totalDurationMs: number;
}

export interface StatusReport {
  stopped: boolean;
  total: number;
  counts: ReturnType<typeof summarize>;
  jobs: Job[];
  recentJournal: JournalEntry[];
  /**
   * Thời lượng theo việc (jobId → tóm tắt) cho cột Thời lượng trên
   * dashboard; chỉ có khi nơi gọi truyền sổ công sức vào
   * buildStatusReport — báo cáo không có nhật ký đầy đủ (lệnh status)
   * thì trường này vắng và dashboard lùi về startedAt/finishedAt.
   */
  durations?: Record<string, JobDurationSummary>;
  policy: {
    maxJobsPerCycle: number;
    budgetPerCycle: number;
    workerTimeoutMs: number;
    forbiddenCount: number;
  };
}

export function buildStatusReport(
  jobs: Job[],
  recentJournal: JournalEntry[],
  stopped: boolean,
  config: PolicyConfig,
  runStats?: RunStatsReport,
): StatusReport {
  const durations: Record<string, JobDurationSummary> | undefined =
    runStats === undefined
      ? undefined
      : Object.fromEntries(
          runStats.jobs.map((stats) => [
            stats.jobId,
            {
              runs: stats.runs,
              lastDurationMs: stats.lastDurationMs,
              totalDurationMs: stats.totalDurationMs,
            },
          ]),
        );
  return {
    stopped,
    total: jobs.length,
    counts: summarize(jobs),
    jobs,
    recentJournal,
    ...(durations !== undefined ? { durations } : {}),
    policy: {
      maxJobsPerCycle: config.maxJobsPerCycle,
      budgetPerCycle: config.budgetPerCycle,
      workerTimeoutMs: config.workerTimeoutMs,
      forbiddenCount: config.forbiddenPatterns.length,
    },
  };
}
