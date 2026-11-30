// Tổng hợp SỔ CÔNG SỨC — biến các sự kiện kết thúc lần chạy trong nhật
// ký (job.done / job.failed / job.timeout, mỗi sự kiện mang một
// JobRunRecord) thành số liệu theo từng việc và toàn hệ thống: việc nào
// đã chạy bao nhiêu lần, tốn tổng cộng bao lâu, lần gần nhất bao lâu,
// tỉ lệ lỗi/timeout ra sao. Thuần dữ liệu, đọc từ nhật ký — không cần
// việc còn sống trong hàng đợi, nên việc đã chạy xong từ lâu (kể cả
// việc định kỳ đã xếp lịch lại nhiều vòng) vẫn có đủ lịch sử công sức.
// Lệnh CLI `stats` và cột Thời lượng trên bảng điều khiển web dùng
// chung bộ tổng hợp này.
//
// Quy tắc trung thực của số liệu:
// - Lần chạy nào nhật ký KHÔNG mang số đo (nhật ký ghi trước khi có
//   tính năng sổ công sức) vẫn được ĐẾM vào số lần chạy, nhưng không
//   đóng góp vào tổng/trung bình thời lượng — và được đếm riêng ở
//   `unmeasuredRuns` để người đọc biết độ phủ của số liệu.
// - CPU/bộ nhớ: chỉ cộng/đỉnh trên các lần chạy ĐO ĐƯỢC (số đo null là
//   "không đo được", không phải 0) — tổng CPU là null khi không lần
//   chạy nào đo được CPU, thay vì nói dối là 0ms.
// - Thời lượng KIỂM CHỨNG (cải tiến 34) theo đúng kỷ luật đó: lần
//   chạy có trường verifyDurationMs trong sổ là lần bước kiểm chứng
//   đã chạy (verifiedRuns); giá trị null là "có chạy, không đo
//   được" — đếm số lần nhưng không vào tổng, và tổng là null khi
//   không lần kiểm chứng nào đo được.
import type { Job } from "./job.js";
import type { JournalEntry } from "./ports.js";

/** Các sự kiện nhật ký kết thúc MỘT lần chạy — chỉ chúng mới mang sổ công sức. */
export const RUN_END_EVENTS = ["job.done", "job.failed", "job.timeout"] as const;

export interface JobRunStats {
  jobId: string;
  /** Tên việc lấy từ hàng đợi hiện tại; việc không còn trong hàng đợi thì dùng chính jobId. */
  title: string;
  /** Tổng số lần chạy đã kết thúc (đếm mọi sự kiện kết thúc, có hay không có số đo). */
  runs: number;
  done: number;
  failed: number;
  timeouts: number;
  /** Số lần chạy CÓ số đo thời lượng — mẫu số của tổng/trung bình thời lượng. */
  measuredRuns: number;
  /** Tổng thời lượng các lần chạy đo được (mili-giây). */
  totalDurationMs: number;
  /** Thời lượng trung bình trên các lần đo được; null khi chưa lần nào đo được. */
  avgDurationMs: number | null;
  /** Thời lượng lần chạy GẦN NHẤT có số đo; null khi chưa lần nào đo được. */
  lastDurationMs: number | null;
  /** Thời điểm (ISO) của lần chạy gần nhất, đo được hay không. */
  lastRunAt: string | null;
  /** Tổng CPU các lần đo được (mili-giây); null khi không lần nào đo được CPU. */
  totalCpuMs: number | null;
  /** Đỉnh bộ nhớ lớn nhất trong các lần đo được (byte); null khi không lần nào đo được. */
  peakMemoryBytes: number | null;
  /**
   * Số byte NGỮ CẢNH PHỤ THUỘC đã tiêm ở lần chạy GẦN NHẤT (cải
   * tiến 31 — nguồn là trường injectedContextBytes trong sổ của
   * sự kiện kết thúc lần chạy đó): null khi lần chạy gần nhất
   * không tiêm (việc không phải agent, không có phụ thuộc có đầu
   * ra, hoặc nhật ký cũ không mang trường này). Đây là số của
   * LẦN CHẠY GẦN NHẤT, không phải tổng — một lần chạy sau không
   * tiêm sẽ ghi đè về null, để bề mặt hiển thị (status/dashboard)
   * nói đúng về lần chạy mà hồ sơ việc đang phản ánh.
   */
  lastInjectedContextBytes: number | null;
  /**
   * Số byte BỘ NHỚ DỰ ÁN đã tiêm ở lần chạy GẦN NHẤT (cải tiến
   * 31 — nguồn injectedMemoryBytes): cùng kỷ luật "lần gần nhất,
   * vắng = null" như lastInjectedContextBytes ở trên.
   */
  lastInjectedMemoryBytes: number | null;
  /**
   * Số lần chạy mà BƯỚC KIỂM CHỨNG thật sự đã chạy (cải tiến 34 —
   * nguồn là trường verifyDurationMs CÓ MẶT trong sổ của sự kiện
   * kết thúc lần chạy: việc có lệnh kiểm chứng và lần chạy chính
   * thành công, đạt hay trượt đều tính). Lần chạy không qua kiểm
   * chứng — không đặt lệnh, việc chính hỏng trước, hoặc nhật ký
   * cũ — không đóng góp.
   */
  verifiedRuns: number;
  /**
   * Số lần chạy kiểm chứng CÓ số đo thời lượng — mẫu số của
   * totalVerifyDurationMs, để người đọc biết độ phủ của tổng.
   */
  measuredVerifiedRuns: number;
  /**
   * Tổng thời lượng KIỂM CHỨNG (mili-giây) trên các lần chạy đo
   * được; null khi không lần chạy kiểm chứng nào đo được — cùng
   * kỷ luật như totalCpuMs: "không đo được" không nói dối là 0.
   * Thời lượng này KHÔNG nằm trong totalDurationMs (sổ của lần
   * chạy việc) — hai con số cộng lại mới là toàn bộ thời gian
   * máy của lần chạy có kiểm chứng.
   */
  totalVerifyDurationMs: number | null;
}

export interface RunStatsTotals {
  runs: number;
  done: number;
  failed: number;
  timeouts: number;
  measuredRuns: number;
  /** Số lần chạy không mang số đo (nhật ký cũ) — độ phủ của thống kê. */
  unmeasuredRuns: number;
  totalDurationMs: number;
  avgDurationMs: number | null;
  /** Tỉ lệ lần chạy kết thúc lỗi (failed + timeout) trên tổng số lần chạy; 0 khi chưa chạy lần nào. */
  failureRate: number;
  totalCpuMs: number | null;
  peakMemoryBytes: number | null;
  /** Tổng số lần chạy mà bước kiểm chứng thật sự đã chạy (cải tiến 34). */
  verifiedRuns: number;
  /** Số lần chạy kiểm chứng có số đo thời lượng (cải tiến 34). */
  measuredVerifiedRuns: number;
  /** Tổng thời lượng kiểm chứng đo được (mili-giây); null khi không lần nào đo được (cải tiến 34). */
  totalVerifyDurationMs: number | null;
}

export interface RunStatsReport {
  /** Theo từng việc, sắp xếp: nhiều thời lượng nhất trước, hoà thì theo jobId. */
  jobs: JobRunStats[];
  totals: RunStatsTotals;
}

/**
 * Viết một thời lượng (mili-giây) thành nhãn gọn cho người đọc:
 * 150 → "150ms", 1500 → "1.5s", 65_000 → "1m05s", 3_600_000 → "1h00m".
 * Dùng chung cho CLI `stats`, lệnh `list` và bảng điều khiển web để
 * cùng một con số luôn viết một kiểu. null → "—" (không có số đo).
 */
export function formatDurationMs(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) {
    return "—";
  }
  const rounded = Math.round(ms);
  if (rounded < 1000) {
    return `${rounded}ms`;
  }
  if (rounded < 60_000) {
    const seconds = rounded / 1000;
    return `${Number.isInteger(seconds) ? seconds : seconds.toFixed(1)}s`;
  }
  if (rounded < 3_600_000) {
    const minutes = Math.floor(rounded / 60_000);
    const seconds = Math.floor((rounded % 60_000) / 1000);
    return `${minutes}m${String(seconds).padStart(2, "0")}s`;
  }
  const hours = Math.floor(rounded / 3_600_000);
  const minutes = Math.floor((rounded % 3_600_000) / 60_000);
  return `${hours}h${String(minutes).padStart(2, "0")}m`;
}

/** Viết một dung lượng (byte) thành nhãn gọn: 512 → "512B", 1.5MB → "1.5MB". */
export function formatBytes(bytes: number | null): string {
  if (bytes === null || !Number.isFinite(bytes)) {
    return "—";
  }
  if (bytes < 1024) {
    return `${Math.round(bytes)}B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)}KB`;
  }
  if (bytes < 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
  }
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)}GB`;
}

function emptyJobStats(jobId: string, title: string): JobRunStats {
  return {
    jobId,
    title,
    runs: 0,
    done: 0,
    failed: 0,
    timeouts: 0,
    measuredRuns: 0,
    totalDurationMs: 0,
    avgDurationMs: null,
    lastDurationMs: null,
    lastRunAt: null,
    totalCpuMs: null,
    peakMemoryBytes: null,
    lastInjectedContextBytes: null,
    lastInjectedMemoryBytes: null,
    verifiedRuns: 0,
    measuredVerifiedRuns: 0,
    totalVerifyDurationMs: null,
  };
}

/**
 * Tổng hợp sổ công sức từ TOÀN BỘ nhật ký + hàng đợi hiện tại (chỉ để
 * lấy tên việc). Nhật ký theo thứ tự ghi = thứ tự thời gian, nên lần
 * chạy "gần nhất" của một việc là sự kiện kết thúc cuối cùng của nó
 * trong nhật ký.
 */
export function computeRunStats(
  entries: JournalEntry[],
  jobs: Job[],
): RunStatsReport {
  const titles = new Map(jobs.map((job) => [job.id, job.title]));
  const byJob = new Map<string, JobRunStats>();

  for (const entry of entries) {
    if (
      entry.jobId === null ||
      !(RUN_END_EVENTS as readonly string[]).includes(entry.event)
    ) {
      continue;
    }
    let stats = byJob.get(entry.jobId);
    if (!stats) {
      stats = emptyJobStats(entry.jobId, titles.get(entry.jobId) ?? entry.jobId);
      byJob.set(entry.jobId, stats);
    }
    stats.runs += 1;
    if (entry.event === "job.done") {
      stats.done += 1;
    } else if (entry.event === "job.timeout") {
      stats.timeouts += 1;
    } else {
      stats.failed += 1;
    }
    stats.lastRunAt = entry.at;
    const metrics = entry.metrics;
    if (metrics?.durationMs !== null && metrics?.durationMs !== undefined) {
      stats.measuredRuns += 1;
      stats.totalDurationMs += metrics.durationMs;
      stats.lastDurationMs = metrics.durationMs;
    }
    if (metrics?.cpuMs !== null && metrics?.cpuMs !== undefined) {
      stats.totalCpuMs = (stats.totalCpuMs ?? 0) + metrics.cpuMs;
    }
    if (
      metrics?.peakMemoryBytes !== null &&
      metrics?.peakMemoryBytes !== undefined
    ) {
      stats.peakMemoryBytes = Math.max(
        stats.peakMemoryBytes ?? 0,
        metrics.peakMemoryBytes,
      );
    }
    // Số byte tiêm của lần chạy này GHI ĐÈ hai trường "gần nhất"
    // (cải tiến 31): sự kiện kết thúc không mang trường tiêm (lần
    // chạy không tiêm) thì hai số về null — hiển thị phải nói về
    // lần chạy gần nhất, không phải lần tiêm gần nhất.
    stats.lastInjectedContextBytes = metrics?.injectedContextBytes ?? null;
    stats.lastInjectedMemoryBytes = metrics?.injectedMemoryBytes ?? null;
    // Thời lượng KIỂM CHỨNG (cải tiến 34): trường verifyDurationMs
    // CÓ MẶT trong sổ = bước kiểm chứng đã chạy ở lần chạy này
    // (đạt hay trượt). Giá trị null = có chạy nhưng không đo được
    // — đếm vào verifiedRuns nhưng không đóng góp vào tổng, đúng
    // kỷ luật "không đo được ≠ 0" của CPU ở trên.
    if (metrics?.verifyDurationMs !== undefined) {
      stats.verifiedRuns += 1;
      if (metrics.verifyDurationMs !== null) {
        stats.measuredVerifiedRuns += 1;
        stats.totalVerifyDurationMs =
          (stats.totalVerifyDurationMs ?? 0) + metrics.verifyDurationMs;
      }
    }
  }

  const jobList = [...byJob.values()];
  for (const stats of jobList) {
    stats.avgDurationMs =
      stats.measuredRuns > 0
        ? Math.round(stats.totalDurationMs / stats.measuredRuns)
        : null;
  }
  jobList.sort((a, b) => {
    if (b.totalDurationMs !== a.totalDurationMs) {
      return b.totalDurationMs - a.totalDurationMs;
    }
    return a.jobId < b.jobId ? -1 : a.jobId > b.jobId ? 1 : 0;
  });

  const totals: RunStatsTotals = {
    runs: 0,
    done: 0,
    failed: 0,
    timeouts: 0,
    measuredRuns: 0,
    unmeasuredRuns: 0,
    totalDurationMs: 0,
    avgDurationMs: null,
    failureRate: 0,
    totalCpuMs: null,
    peakMemoryBytes: null,
    verifiedRuns: 0,
    measuredVerifiedRuns: 0,
    totalVerifyDurationMs: null,
  };
  for (const stats of jobList) {
    totals.runs += stats.runs;
    totals.done += stats.done;
    totals.failed += stats.failed;
    totals.timeouts += stats.timeouts;
    totals.measuredRuns += stats.measuredRuns;
    totals.totalDurationMs += stats.totalDurationMs;
    totals.verifiedRuns += stats.verifiedRuns;
    totals.measuredVerifiedRuns += stats.measuredVerifiedRuns;
    if (stats.totalVerifyDurationMs !== null) {
      totals.totalVerifyDurationMs =
        (totals.totalVerifyDurationMs ?? 0) + stats.totalVerifyDurationMs;
    }
    if (stats.totalCpuMs !== null) {
      totals.totalCpuMs = (totals.totalCpuMs ?? 0) + stats.totalCpuMs;
    }
    if (stats.peakMemoryBytes !== null) {
      totals.peakMemoryBytes = Math.max(
        totals.peakMemoryBytes ?? 0,
        stats.peakMemoryBytes,
      );
    }
  }
  totals.unmeasuredRuns = totals.runs - totals.measuredRuns;
  totals.avgDurationMs =
    totals.measuredRuns > 0
      ? Math.round(totals.totalDurationMs / totals.measuredRuns)
      : null;
  totals.failureRate =
    totals.runs > 0 ? (totals.failed + totals.timeouts) / totals.runs : 0;

  return { jobs: jobList, totals };
}
