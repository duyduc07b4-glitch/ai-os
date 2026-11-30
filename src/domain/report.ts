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

/**
 * Tóm tắt THỜI LƯỢNG KIỂM CHỨNG của MỘT việc (cải tiến 41, mở
 * rộng ở cải tiến 45): số lần bước kiểm chứng đã chạy, số lần
 * đo được và tổng thời lượng kiểm chứng đo được — rút từ sổ
 * công sức tổng hợp (domain/stats.ts, số liệu của cải tiến 34).
 * Việc có mục trong bản đồ `verifications` của StatusReport
 * khi bước kiểm chứng đã CHẠY ít nhất một lần
 * (verifiedRuns > 0) — kể cả khi không lần nào đo được (khi đó
 * measuredVerifiedRuns = 0 và tổng là null): trang quản trị
 * nhờ vậy phân biệt được "đã kiểm chứng nhưng chưa đo được
 * thời lượng" với "chưa từng kiểm chứng" (việc chưa từng kiểm
 * chứng thì KHÔNG có mục), đúng như lệnh `stats` đã phân biệt
 * từ cải tiến 34. Tổng vẫn chỉ cộng các lần đo được — không
 * hiện số giả cho bước không đo được (đúng kỷ luật "không đo
 * được ≠ 0" của cải tiến 34).
 */
export interface JobVerifySummary {
  verifiedRuns: number;
  measuredVerifiedRuns: number;
  totalVerifyDurationMs: number | null;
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
  /**
   * Thời lượng kiểm chứng theo việc (jobId → tóm tắt) cho đoạn
   * "kiểm chứng" nối vào cột Thời lượng trên dashboard (cải tiến
   * 41, mở rộng ở cải tiến 45); chỉ có khi nơi gọi truyền sổ
   * công sức vào như durations, và chứa mọi việc có bước kiểm
   * chứng đã chạy ít nhất một lần — việc có lần đo được hiện
   * tổng thời lượng, việc chưa lần nào đo được hiện số lần kèm
   * ghi chú chưa đo được (xem JobVerifySummary). Mọi khoá của
   * bản đồ này đều là khoá của `durations` — việc có kiểm
   * chứng thì chắc chắn có sổ lần chạy.
   */
  verifications?: Record<string, JobVerifySummary>;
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
  const verifications: Record<string, JobVerifySummary> | undefined =
    runStats === undefined
      ? undefined
      : Object.fromEntries(
          runStats.jobs
            .filter((stats) => stats.verifiedRuns > 0)
            .map((stats) => [
              stats.jobId,
              {
                verifiedRuns: stats.verifiedRuns,
                measuredVerifiedRuns: stats.measuredVerifiedRuns,
                totalVerifyDurationMs: stats.totalVerifyDurationMs,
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
    ...(verifications !== undefined ? { verifications } : {}),
    policy: {
      maxJobsPerCycle: config.maxJobsPerCycle,
      budgetPerCycle: config.budgetPerCycle,
      workerTimeoutMs: config.workerTimeoutMs,
      forbiddenCount: config.forbiddenPatterns.length,
    },
  };
}
