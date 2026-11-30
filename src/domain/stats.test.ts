import { createJob, type Job } from "./job.js";
import type { JournalEntry, JobRunRecord } from "./ports.js";
import {
  computeRunStats,
  formatBytes,
  formatDurationMs,
} from "./stats.js";

function job(id: string, title: string): Job {
  return createJob({
    id,
    title,
    kind: "shell",
    commandLine: "echo x",
    cost: 1,
    createdAt: "2026-11-28T00:00:00.000Z",
  });
}

function record(partial: Partial<JobRunRecord>): JobRunRecord {
  return {
    durationMs: null,
    exitCode: 0,
    signal: null,
    cpuMs: null,
    peakMemoryBytes: null,
    ...partial,
  };
}

function endEvent(
  at: string,
  event: string,
  jobId: string,
  metrics?: JobRunRecord,
): JournalEntry {
  return {
    at,
    event,
    jobId,
    message: `sự kiện ${event}`,
    ...(metrics !== undefined ? { metrics } : {}),
  };
}

describe("computeRunStats — tổng hợp sổ công sức từ nhật ký", () => {
  it("cộng đúng trên nhật ký mẫu nhiều lần chạy, nhiều việc, đủ ba loại kết thúc", () => {
    const jobs = [job("job-a", "Việc A"), job("job-b", "Việc B")];
    const entries: JournalEntry[] = [
      endEvent("2026-11-28T01:00:00.000Z", "job.enqueued", "job-a"),
      endEvent(
        "2026-11-28T01:00:01.000Z",
        "job.done",
        "job-a",
        record({ durationMs: 1000, cpuMs: 300, peakMemoryBytes: 10_000 }),
      ),
      endEvent(
        "2026-11-28T01:00:03.000Z",
        "job.failed",
        "job-a",
        record({ durationMs: 2000, exitCode: 1, cpuMs: 500, peakMemoryBytes: 30_000 }),
      ),
      endEvent(
        "2026-11-28T01:00:06.000Z",
        "job.done",
        "job-a",
        record({ durationMs: 3000, cpuMs: null, peakMemoryBytes: null }),
      ),
      endEvent(
        "2026-11-28T01:00:07.000Z",
        "job.timeout",
        "job-b",
        record({ durationMs: 500, exitCode: null, signal: "SIGTERM", cpuMs: 100, peakMemoryBytes: 5_000 }),
      ),
      // Sự kiện không kết thúc lần chạy — phải bị bỏ qua:
      endEvent("2026-11-28T01:00:08.000Z", "job.started", "job-b"),
      endEvent("2026-11-28T01:00:09.000Z", "cycle.end", "job-a"),
    ];
    const report = computeRunStats(entries, jobs);

    const a = report.jobs.find((s) => s.jobId === "job-a");
    expect(a).toBeDefined();
    expect(a?.title).toBe("Việc A");
    expect(a?.runs).toBe(3);
    expect(a?.done).toBe(2);
    expect(a?.failed).toBe(1);
    expect(a?.timeouts).toBe(0);
    expect(a?.measuredRuns).toBe(3);
    expect(a?.totalDurationMs).toBe(6000);
    expect(a?.avgDurationMs).toBe(2000);
    expect(a?.lastDurationMs).toBe(3000);
    expect(a?.lastRunAt).toBe("2026-11-28T01:00:06.000Z");
    // CPU: lần chạy thứ ba không đo được (null) — không đóng góp, không kéo tổng về 0:
    expect(a?.totalCpuMs).toBe(800);
    // Đỉnh bộ nhớ: giá trị LỚN NHẤT trong các lần đo được, không phải tổng:
    expect(a?.peakMemoryBytes).toBe(30_000);

    const b = report.jobs.find((s) => s.jobId === "job-b");
    expect(b?.runs).toBe(1);
    expect(b?.timeouts).toBe(1);
    expect(b?.totalDurationMs).toBe(500);

    // Sắp xếp: tổng thời lượng lớn hơn đứng trước.
    expect(report.jobs[0]?.jobId).toBe("job-a");

    const t = report.totals;
    expect(t.runs).toBe(4);
    expect(t.done).toBe(2);
    expect(t.failed).toBe(1);
    expect(t.timeouts).toBe(1);
    expect(t.measuredRuns).toBe(4);
    expect(t.unmeasuredRuns).toBe(0);
    expect(t.totalDurationMs).toBe(6500);
    expect(t.avgDurationMs).toBe(1625);
    expect(t.failureRate).toBeCloseTo(0.5);
    expect(t.totalCpuMs).toBe(900);
    expect(t.peakMemoryBytes).toBe(30_000);
  });

  it("lần chạy thuộc nhật ký cũ (không có số đo) vẫn được đếm số lần nhưng không vào thời lượng", () => {
    const jobs = [job("job-a", "Việc A")];
    const entries: JournalEntry[] = [
      // Nhật ký cũ: sự kiện kết thúc KHÔNG mang trường metrics.
      endEvent("2026-11-20T01:00:01.000Z", "job.done", "job-a"),
      endEvent(
        "2026-11-28T01:00:01.000Z",
        "job.done",
        "job-a",
        record({ durationMs: 400, cpuMs: 50, peakMemoryBytes: 2048 }),
      ),
    ];
    const report = computeRunStats(entries, jobs);
    const a = report.jobs[0];
    expect(a?.runs).toBe(2);
    expect(a?.measuredRuns).toBe(1);
    expect(a?.totalDurationMs).toBe(400);
    expect(a?.avgDurationMs).toBe(400);
    expect(a?.lastDurationMs).toBe(400);
    expect(report.totals.unmeasuredRuns).toBe(1);
  });

  it("số đo có durationMs null (worker không đo nổi thời lượng) cũng tính là chưa đo", () => {
    const entries: JournalEntry[] = [
      endEvent(
        "2026-11-28T01:00:01.000Z",
        "job.failed",
        "job-x",
        record({ durationMs: null, exitCode: 1 }),
      ),
    ];
    const report = computeRunStats(entries, []);
    const x = report.jobs[0];
    expect(x?.runs).toBe(1);
    expect(x?.measuredRuns).toBe(0);
    expect(x?.avgDurationMs).toBeNull();
    expect(x?.lastDurationMs).toBeNull();
    // Việc không còn trong hàng đợi: tên lùi về chính jobId.
    expect(x?.title).toBe("job-x");
    // Không lần nào đo được CPU/bộ nhớ: tổng là null (không đo được), không phải 0.
    expect(x?.totalCpuMs).toBeNull();
    expect(x?.peakMemoryBytes).toBeNull();
    expect(report.totals.totalCpuMs).toBeNull();
  });

  it("số byte tiêm của lần chạy GẦN NHẤT (cải tiến 31): lấy từ sổ của sự kiện kết thúc cuối; lần sau không tiêm thì về null", () => {
    const jobs = [job("job-a", "Việc A")];
    const entries: JournalEntry[] = [
      endEvent(
        "2026-11-28T01:00:01.000Z",
        "job.done",
        "job-a",
        record({
          durationMs: 100,
          injectedContextBytes: 3_000,
          injectedMemoryBytes: 500,
        }),
      ),
      endEvent(
        "2026-11-28T01:00:02.000Z",
        "job.done",
        "job-a",
        record({
          durationMs: 100,
          injectedContextBytes: 1_200,
          injectedMemoryBytes: 300,
        }),
      ),
    ];
    const report = computeRunStats(entries, jobs);
    // Số của lần chạy cuối (1.200/300), KHÔNG phải tổng hai lần.
    expect(report.jobs[0]?.lastInjectedContextBytes).toBe(1_200);
    expect(report.jobs[0]?.lastInjectedMemoryBytes).toBe(300);

    // Thêm một lần chạy KHÔNG tiêm: hai số về null — hiển thị nói
    // về lần chạy gần nhất, không phải lần tiêm gần nhất.
    const later = computeRunStats(
      [
        ...entries,
        endEvent(
          "2026-11-28T01:00:03.000Z",
          "job.done",
          "job-a",
          record({ durationMs: 100 }),
        ),
      ],
      jobs,
    );
    expect(later.jobs[0]?.lastInjectedContextBytes).toBeNull();
    expect(later.jobs[0]?.lastInjectedMemoryBytes).toBeNull();
  });

  it("thời lượng kiểm chứng (cải tiến 34): đếm lần bước kiểm chứng đã chạy, cộng tổng chỉ trên lần đo được, null = có chạy không đo được", () => {
    const jobs = [job("job-a", "Việc A"), job("job-b", "Việc B")];
    const entries: JournalEntry[] = [
      // Việc A: 4 lần chạy — kiểm chứng đo được 100, kiểm chứng
      // trượt đo được 250, kiểm chứng chạy nhưng không đo được
      // (null), và một lần không qua kiểm chứng (trường vắng).
      endEvent(
        "2026-11-30T01:00:01.000Z",
        "job.done",
        "job-a",
        record({ durationMs: 1000, verifyDurationMs: 100 }),
      ),
      endEvent(
        "2026-11-30T01:00:02.000Z",
        "job.failed",
        "job-a",
        record({ durationMs: 1000, exitCode: 1, verifyDurationMs: 250 }),
      ),
      endEvent(
        "2026-11-30T01:00:03.000Z",
        "job.done",
        "job-a",
        record({ durationMs: 1000, verifyDurationMs: null }),
      ),
      endEvent(
        "2026-11-30T01:00:04.000Z",
        "job.done",
        "job-a",
        record({ durationMs: 1000 }),
      ),
      // Việc B: một lần kiểm chứng đo được 50.
      endEvent(
        "2026-11-30T01:00:05.000Z",
        "job.done",
        "job-b",
        record({ durationMs: 500, verifyDurationMs: 50 }),
      ),
    ];
    const report = computeRunStats(entries, jobs);
    const a = report.jobs.find((s) => s.jobId === "job-a");
    // Trường CÓ MẶT (kể cả null) mới tính là bước đã chạy: 3 lần.
    expect(a?.verifiedRuns).toBe(3);
    // Chỉ 2 lần có số đo; tổng = 100 + 250, lần null không kéo về 0.
    expect(a?.measuredVerifiedRuns).toBe(2);
    expect(a?.totalVerifyDurationMs).toBe(350);
    // Thời lượng kiểm chứng KHÔNG gộp vào tổng thời lượng lần chạy:
    expect(a?.totalDurationMs).toBe(4000);

    const b = report.jobs.find((s) => s.jobId === "job-b");
    expect(b?.verifiedRuns).toBe(1);
    expect(b?.measuredVerifiedRuns).toBe(1);
    expect(b?.totalVerifyDurationMs).toBe(50);

    const t = report.totals;
    expect(t.verifiedRuns).toBe(4);
    expect(t.measuredVerifiedRuns).toBe(3);
    expect(t.totalVerifyDurationMs).toBe(400);
  });

  it("không lần chạy nào qua kiểm chứng (cải tiến 34): verifiedRuns = 0 và tổng thời lượng kiểm chứng là null, không phải 0", () => {
    const jobs = [job("job-a", "Việc A")];
    const entries: JournalEntry[] = [
      endEvent(
        "2026-11-30T01:00:01.000Z",
        "job.done",
        "job-a",
        record({ durationMs: 400 }),
      ),
      // Nhật ký cũ: không có cả trường metrics.
      endEvent("2026-11-20T01:00:01.000Z", "job.done", "job-a"),
    ];
    const report = computeRunStats(entries, jobs);
    expect(report.jobs[0]?.verifiedRuns).toBe(0);
    expect(report.jobs[0]?.measuredVerifiedRuns).toBe(0);
    expect(report.jobs[0]?.totalVerifyDurationMs).toBeNull();
    expect(report.totals.verifiedRuns).toBe(0);
    expect(report.totals.totalVerifyDurationMs).toBeNull();
  });

  it("nhật ký trống: báo cáo rỗng, tỉ lệ lỗi 0, không chia cho 0", () => {
    const report = computeRunStats([], []);
    expect(report.jobs).toEqual([]);
    expect(report.totals.runs).toBe(0);
    expect(report.totals.failureRate).toBe(0);
    expect(report.totals.avgDurationMs).toBeNull();
  });
});

describe("formatDurationMs / formatBytes — nhãn hiển thị dùng chung", () => {
  it("định dạng thời lượng theo các ngưỡng ms/giây/phút/giờ", () => {
    expect(formatDurationMs(null)).toBe("—");
    expect(formatDurationMs(0)).toBe("0ms");
    expect(formatDurationMs(150)).toBe("150ms");
    expect(formatDurationMs(1000)).toBe("1s");
    expect(formatDurationMs(1500)).toBe("1.5s");
    expect(formatDurationMs(65_000)).toBe("1m05s");
    expect(formatDurationMs(3_660_000)).toBe("1h01m");
  });

  it("định dạng dung lượng theo các ngưỡng B/KB/MB/GB", () => {
    expect(formatBytes(null)).toBe("—");
    expect(formatBytes(512)).toBe("512B");
    expect(formatBytes(2048)).toBe("2.0KB");
    expect(formatBytes(5 * 1024 * 1024)).toBe("5.0MB");
    expect(formatBytes(2 * 1024 * 1024 * 1024)).toBe("2.00GB");
  });
});
