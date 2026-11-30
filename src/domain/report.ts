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

/**
 * Tóm tắt TIÊM NGỮ CẢNH của MỘT việc ở lần chạy gần nhất (cải
 * tiến 31): bao nhiêu byte ngữ cảnh phụ thuộc và bao nhiêu byte
 * bộ nhớ dự án đã vào prompt — rút từ sổ công sức tổng hợp
 * (domain/stats.ts). Mỗi phía null = lần chạy gần nhất không
 * tiêm phía đó. Việc không có phía nào được tiêm thì KHÔNG có
 * mục trong bản đồ `injections` của StatusReport — bề mặt hiển
 * thị nhờ vậy giữ nguyên như cũ cho việc thường.
 */
export interface JobInjectionSummary {
  contextBytes: number | null;
  memoryBytes: number | null;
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
  /**
   * Số byte tiêm theo việc (jobId → tóm tắt) cho dòng "ngữ cảnh
   * đã tiêm" ở lệnh status và mục đầu ra trên dashboard (cải
   * tiến 31); chỉ có khi nơi gọi truyền sổ công sức vào như
   * durations, và chỉ chứa việc mà lần chạy gần nhất thật sự có
   * tiêm ít nhất một phía.
   */
  injections?: Record<string, JobInjectionSummary>;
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
  const injections: Record<string, JobInjectionSummary> | undefined =
    runStats === undefined
      ? undefined
      : Object.fromEntries(
          runStats.jobs
            .filter(
              (stats) =>
                stats.lastInjectedContextBytes !== null ||
                stats.lastInjectedMemoryBytes !== null,
            )
            .map((stats) => [
              stats.jobId,
              {
                contextBytes: stats.lastInjectedContextBytes,
                memoryBytes: stats.lastInjectedMemoryBytes,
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
    ...(injections !== undefined ? { injections } : {}),
    policy: {
      maxJobsPerCycle: config.maxJobsPerCycle,
      budgetPerCycle: config.budgetPerCycle,
      workerTimeoutMs: config.workerTimeoutMs,
      forbiddenCount: config.forbiddenPatterns.length,
    },
  };
}
