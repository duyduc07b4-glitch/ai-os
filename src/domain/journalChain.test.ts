import {
  computeEntryHash,
  GENESIS_PREV_HASH,
  verifyChain,
} from "./journalChain.js";
import type { Hasher, JournalEntry, JobRunRecord } from "./ports.js";

// Bộ băm giả xác định cho test tầng domain (domain không chạm node:crypto):
// băm = hàm của toàn bộ chuỗi đầu vào nên sửa nội dung là băm đổi ngay.
const fakeHasher: Hasher = {
  sha256: (text: string) => {
    let h = 0;
    for (let i = 0; i < text.length; i += 1) {
      h = (h * 31 + text.charCodeAt(i)) >>> 0;
    }
    return `fake-${h.toString(16)}-${text.length}`;
  },
};

function entry(n: number): JournalEntry {
  return {
    at: `2026-11-28T00:00:0${n}.000Z`,
    event: `event-${n}`,
    jobId: null,
    message: `Nội dung ${n}`,
  };
}

/** Dựng một chuỗi băm đúng như FileJournal sẽ ghi: nối từ GENESIS. */
function chained(entries: JournalEntry[]): JournalEntry[] {
  let prev = GENESIS_PREV_HASH;
  return entries.map((e) => {
    const hash = computeEntryHash(fakeHasher, prev, e);
    prev = hash;
    return { ...e, hash };
  });
}

describe("journalChain — chuỗi băm toàn vẹn nhật ký", () => {
  it("chuỗi đúng: verify đạt, mọi mục đều được bảo vệ", () => {
    const entries = chained([entry(1), entry(2), entry(3)]);
    const report = verifyChain(entries, fakeHasher);
    expect(report).toEqual({
      ok: true,
      total: 3,
      protectedCount: 3,
      unprotectedCount: 0,
      brokenAt: null,
      reason: null,
    });
  });

  it("sửa nội dung một mục giữa chuỗi: verify chỉ đúng vị trí mục đó", () => {
    const entries = chained([entry(1), entry(2), entry(3), entry(4)]);
    const tampered = entries.map((e, i) =>
      i === 1 ? { ...e, message: "Nội dung đã bị sửa lén" } : e,
    );
    const report = verifyChain(tampered, fakeHasher);
    expect(report.ok).toBe(false);
    expect(report.brokenAt).toBe(2);
    expect(report.protectedCount).toBe(1);
  });

  it("sửa trường hash của một mục: verify gãy đúng tại mục đó", () => {
    const entries = chained([entry(1), entry(2), entry(3)]);
    const tampered = entries.map((e, i) =>
      i === 2 ? { ...e, hash: "fake-0000-0" } : e,
    );
    const report = verifyChain(tampered, fakeHasher);
    expect(report.ok).toBe(false);
    expect(report.brokenAt).toBe(3);
  });

  it("nhật ký cũ toàn bộ không có băm: vẫn nạp và verify không báo lỗi giả", () => {
    const legacy = [entry(1), entry(2)];
    const report = verifyChain(legacy, fakeHasher);
    expect(report.ok).toBe(true);
    expect(report.protectedCount).toBe(0);
    expect(report.unprotectedCount).toBe(2);
    expect(report.brokenAt).toBeNull();
  });

  it("đoạn đầu cũ không băm + đoạn sau có băm: verify đạt và đếm riêng hai đoạn", () => {
    const legacy = [entry(1), entry(2)];
    const chainedTail = chained([entry(3), entry(4)]);
    const report = verifyChain([...legacy, ...chainedTail], fakeHasher);
    expect(report.ok).toBe(true);
    expect(report.unprotectedCount).toBe(2);
    expect(report.protectedCount).toBe(2);
  });

  it("mục thiếu băm sau khi chuỗi đã bắt đầu: gãy đúng tại mục đó", () => {
    const entries = chained([entry(1), entry(2)]);
    const withHole: JournalEntry[] = [
      ...entries,
      entry(3),
      ...chained([entry(4)]),
    ];
    const report = verifyChain(withHole, fakeHasher);
    expect(report.ok).toBe(false);
    expect(report.brokenAt).toBe(3);
  });

  it("nhật ký rỗng: verify đạt với mọi số đếm bằng 0", () => {
    const report = verifyChain([], fakeHasher);
    expect(report).toEqual({
      ok: true,
      total: 0,
      protectedCount: 0,
      unprotectedCount: 0,
      brokenAt: null,
      reason: null,
    });
  });

  it("computeEntryHash đổi khi nội dung đổi hoặc khi băm-trước đổi", () => {
    const base = computeEntryHash(fakeHasher, GENESIS_PREV_HASH, entry(1));
    const otherContent = computeEntryHash(fakeHasher, GENESIS_PREV_HASH, {
      ...entry(1),
      message: "khác",
    });
    const otherPrev = computeEntryHash(fakeHasher, "prev-khac", entry(1));
    expect(otherContent).not.toBe(base);
    expect(otherPrev).not.toBe(base);
    expect(
      computeEntryHash(fakeHasher, GENESIS_PREV_HASH, entry(1)),
    ).toBe(base);
  });

  it("mục có sổ công sức (metrics): verify đạt khi nguyên vẹn, và mục cũ không số đo vẫn giữ dạng băm cũ", () => {
    const withMetrics: JournalEntry = {
      ...entry(2),
      event: "job.done",
      jobId: "job-1",
      metrics: {
        durationMs: 1500,
        exitCode: 0,
        signal: null,
        cpuMs: 320,
        peakMemoryBytes: 12_582_912,
      },
    };
    const entries = chained([entry(1), withMetrics, entry(3)]);
    const report = verifyChain(entries, fakeHasher);
    expect(report.ok).toBe(true);
    expect(report.protectedCount).toBe(3);
    // Mục không có metrics vẫn băm theo dạng cũ [at, event, jobId, message]:
    // computeEntryHash của mục thường không đổi vì tính năng số đo.
    expect(computeEntryHash(fakeHasher, GENESIS_PREV_HASH, entry(1))).toBe(
      fakeHasher.sha256(
        `${GENESIS_PREV_HASH}\n${JSON.stringify([
          entry(1).at,
          entry(1).event,
          entry(1).jobId,
          entry(1).message,
        ])}`,
      ),
    );
  });

  it("sửa SỐ ĐO trong một mục có metrics: verify gãy đúng tại mục đó", () => {
    const withMetrics: JournalEntry = {
      ...entry(2),
      event: "job.done",
      jobId: "job-1",
      metrics: {
        durationMs: 1500,
        exitCode: 0,
        signal: null,
        cpuMs: 320,
        peakMemoryBytes: 12_582_912,
      },
    };
    const entries = chained([entry(1), withMetrics, entry(3)]);
    const tampered = entries.map((e, i) =>
      i === 1 && e.metrics
        ? { ...e, metrics: { ...e.metrics, durationMs: 1 } }
        : e,
    );
    const report = verifyChain(tampered, fakeHasher);
    expect(report.ok).toBe(false);
    expect(report.brokenAt).toBe(2);
  });

  it("verifyDurationMs (cải tiến 34) nằm NGOÀI dạng canonical: nhật ký cũ không có trường và nhật ký mới có trường đều verify nguyên vẹn, lẫn nhau trong một chuỗi cũng vậy", () => {
    const baseMetrics = {
      durationMs: 1500,
      exitCode: 0,
      signal: null,
      cpuMs: 320,
      peakMemoryBytes: 12_582_912,
    };
    // Mục kiểu CŨ (trước cải tiến 34): metrics không có
    // verifyDurationMs. Mục kiểu MỚI: có trường, kèm cả các trường
    // byte của cải tiến 24/25/28 (cùng kỷ luật ngoài-canonical).
    const oldStyle: JournalEntry = {
      ...entry(2),
      event: "job.done",
      jobId: "job-1",
      metrics: { ...baseMetrics },
    };
    const newMetrics: JobRunRecord = {
      ...baseMetrics,
      outputBytes: 4000,
      filteredOutputBytes: 900,
      injectedContextBytes: 1200,
      verifyDurationMs: 250,
    };
    const newStyle: JournalEntry = {
      ...entry(3),
      event: "job.done",
      jobId: "job-1",
      metrics: newMetrics,
    };
    const entries = chained([entry(1), oldStyle, newStyle, entry(4)]);
    const report = verifyChain(entries, fakeHasher);
    expect(report.ok).toBe(true);
    expect(report.protectedCount).toBe(4);
    // Đổi GIÁ TRỊ verifyDurationMs không đổi băm: trường này không
    // nằm trong nội dung canonical (chỉ 5 số đo lõi mới được bảo
    // vệ) — nên sổ cũ ghi trước cải tiến 34 không thể gãy oan.
    const changedValue: JournalEntry = {
      ...newStyle,
      metrics: { ...newMetrics, verifyDurationMs: 999 },
    };
    expect(
      computeEntryHash(fakeHasher, GENESIS_PREV_HASH, changedValue),
    ).toBe(computeEntryHash(fakeHasher, GENESIS_PREV_HASH, newStyle));
    const absentField: JournalEntry = {
      ...newStyle,
      metrics: { ...baseMetrics },
    };
    expect(
      computeEntryHash(fakeHasher, GENESIS_PREV_HASH, absentField),
    ).toBe(computeEntryHash(fakeHasher, GENESIS_PREV_HASH, newStyle));
  });
});
