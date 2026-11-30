// Test logic thuần của BỘ NHỚ DỰ ÁN (cải tiến 28): khớp từ khoá,
// trần tiêm, trích dòng AIOS-MEMORY:, và các trần ghi. Mọi dữ liệu
// đều là dữ liệu GIẢ rõ ràng (dự án "demo-app", email example.invalid).
import { createJob, type Job } from "./job.js";
import {
  AGENT_MEMORY_PER_ENTRY_CHARS,
  AGENT_MEMORY_TOTAL_CHARS,
  DEFAULT_MEMORY_WRITE_CAPS,
  MEMORY_ENTRY_MAX_CHARS,
  MEMORY_MAX_WRITES_PER_RUN,
  MEMORY_STORE_MAX_CHARS,
  MEMORY_TOPIC_MAX_CHARS,
  buildMemoryContext,
  describeMemorySkipReason,
  extractMemoryWrites,
  memoryEntryId,
  planMemoryWrites,
  scoreMemoryEntry,
  tokenizeForMatch,
  type MemoryWriteCaps,
} from "./memory.js";
import type { MemoryEntry } from "./ports.js";

function agentJob(commandLine: string): Job {
  return createJob({
    id: "job-agent-1",
    title: "Việc agent giả",
    kind: "agent",
    commandLine,
    cost: 1,
    createdAt: "2026-11-30T00:00:00.000Z",
  });
}

function entry(partial: Partial<MemoryEntry>): MemoryEntry {
  return {
    topic: "demo",
    content: "nội dung giả",
    source: "job-cu",
    at: "2026-11-29T00:00:00.000Z",
    ...partial,
  };
}

describe("memory — tokenizeForMatch + scoreMemoryEntry", () => {
  it("viết thường, bỏ từ ngắn hơn 3 ký tự, giữ dấu tiếng Việt, không trùng", () => {
    const tokens = tokenizeForMatch("Deploy DEMO-App lên án, đi!");
    expect(tokens.has("deploy")).toBe(true);
    expect(tokens.has("demo")).toBe(true);
    expect(tokens.has("app")).toBe(true);
    expect(tokens.has("án")).toBe(false);
    expect(tokens.has("đi")).toBe(false);
    expect(tokenizeForMatch("demo demo demo")).toEqual(new Set(["demo"]));
  });

  it("điểm = số từ khoá khác nhau của prompt có trong chủ đề + nội dung của mục", () => {
    const promptTokens = tokenizeForMatch("deploy demo-app pipeline");
    const hit = entry({
      topic: "deploy demo-app",
      content: "pipeline chạy qua bước kiểm chứng",
    });
    // "demo-app" tách thành hai token (demo, app) — cả 4 từ khoá đều khớp.
    expect(scoreMemoryEntry(hit, promptTokens)).toBe(4);
    const miss = entry({
      topic: "nấu ăn",
      content: "công thức canh chua cá demo",
    });
    // Chỉ "demo" khớp (trong "cá demo") — "deploy"/"pipeline" không có.
    expect(scoreMemoryEntry(miss, promptTokens)).toBe(1);
    const zero = entry({ topic: "thời tiết", content: "ngày mai mưa to" });
    expect(scoreMemoryEntry(zero, promptTokens)).toBe(0);
    expect(scoreMemoryEntry(hit, new Set())).toBe(0);
  });
});

describe("memory — buildMemoryContext (tiêm vào prompt)", () => {
  it("(a) chọn đúng mục liên quan, bỏ mục không liên quan; hồ sơ việc không bị đụng", () => {
    const job = agentJob("Deploy demo-app lên staging giúp tôi");
    const relevant = entry({
      topic: "deploy demo-app",
      content: "Deploy demo-app phải chạy lệnh kiểm chứng trước khi phát hành.",
      source: "job-7",
      at: "2026-11-29T01:00:00.000Z",
    });
    const irrelevant = entry({
      topic: "thời tiết Okinawa",
      content: "Mùa mưa kéo dài tới giữa tháng bảy.",
    });
    const context = buildMemoryContext(job, [irrelevant, relevant]);
    expect(context).not.toBeNull();
    expect(context?.parts).toHaveLength(1);
    expect(context?.parts[0]?.topic).toBe("deploy demo-app");
    expect(context?.block).toContain("phải chạy lệnh kiểm chứng");
    expect(context?.block).not.toContain("Mùa mưa");
    expect(context?.block).toContain("Bộ nhớ dự án");
    expect(context?.injectedBytes).toBe(
      new TextEncoder().encode(relevant.content).length,
    );
    // Việc gốc giữ nguyên prompt — khối tiêm chỉ sống ở lần chạy.
    expect(job.commandLine).toBe("Deploy demo-app lên staging giúp tôi");
  });

  it("không mục nào liên quan (hoặc kho trống, hoặc prompt không có từ khoá) → null", () => {
    const job = agentJob("Deploy demo-app lên staging");
    expect(buildMemoryContext(job, [])).toBeNull();
    expect(
      buildMemoryContext(job, [entry({ topic: "x", content: "y z" })]),
    ).toBeNull();
    expect(buildMemoryContext(agentJob("đi ăn cơm"), [entry({})])).toBeNull();
  });

  it("xếp mục điểm cao trước; điểm bằng nhau thì mục MỚI hơn trước", () => {
    const job = agentJob("deploy demo-app pipeline staging");
    const older = entry({
      topic: "deploy",
      content: "deploy thủ công",
      at: "2026-11-28T00:00:00.000Z",
    });
    const newer = entry({
      topic: "deploy",
      content: "deploy tự động",
      at: "2026-11-29T00:00:00.000Z",
    });
    const best = entry({
      topic: "deploy demo-app pipeline",
      content: "trọn bộ ba từ khoá",
      at: "2026-11-27T00:00:00.000Z",
    });
    const context = buildMemoryContext(job, [older, best, newer]);
    expect(context?.parts.map((part) => part.topic)).toEqual([
      "deploy demo-app pipeline",
      "deploy",
      "deploy",
    ]);
    // Hai mục "deploy" bằng điểm: mục mới (nội dung "tự động") đứng trước.
    expect(context?.block.indexOf("tự động")).toBeLessThan(
      context?.block.indexOf("thủ công") ?? 0,
    );
  });

  it("(b) nội dung dài hơn trần mỗi mục: bị cắt ở trần kèm dòng ghi chú, byte tiêm đúng phần đã cắt", () => {
    const longContent = `deploy ${"x".repeat(2_000)}`;
    const job = agentJob("deploy demo-app");
    const context = buildMemoryContext(job, [
      entry({ topic: "deploy", content: longContent }),
    ]);
    expect(context?.parts[0]?.truncated).toBe(true);
    expect(context?.injectedBytes).toBe(
      new TextEncoder().encode(longContent.slice(0, AGENT_MEMORY_PER_ENTRY_CHARS))
        .length,
    );
    expect(context?.block).toContain("đã bị cắt bớt cho vừa trần");
  });

  it("(b) trần đặt qua tham số caps (cải tiến 31): cắt đúng trần mới và ghi chú nêu đúng trần tổng mới", () => {
    const job = agentJob("deploy demo-app");
    const entries = [1, 2, 3].map((n) =>
      entry({
        topic: `deploy đợt ${n}`,
        content: `deploy ${"z".repeat(93)}`,
        at: `2026-11-29T0${n}:00:00.000Z`,
      }),
    );
    const context = buildMemoryContext(job, entries, {
      perEntryChars: 50,
      totalChars: 120,
    });
    // 50 + 50 + 20 = 120 ký tự (toàn ASCII nên byte = ký tự), mục
    // thứ ba bị cắt ở phần trần còn lại, không mục nào bị bỏ qua.
    expect(context?.injectedBytes).toBe(120);
    expect(context?.parts.map((part) => part.bytes)).toEqual([50, 50, 20]);
    expect(context?.omitted).toBe(0);
    // Trần tổng nhỏ hơn nữa → mục cuối bị bỏ qua, ghi chú nêu ĐÚNG
    // trần hiệu lực 100 (không phải hằng số mặc định 4.000).
    const tighter = buildMemoryContext(job, entries, {
      perEntryChars: 50,
      totalChars: 100,
    });
    expect(tighter?.injectedBytes).toBe(100);
    expect(tighter?.omitted).toBe(1);
    expect(tighter?.block).toContain(
      "đã chạm trần tổng bộ nhớ 100 ký tự",
    );
    expect(tighter?.block).not.toContain("4.000 ký tự");
  });

  it("(b) tổng các mục chạm trần tổng: mục sau bị bỏ qua (omitted) kèm ghi chú cuối khối", () => {
    const job = agentJob("deploy");
    const entries = Array.from({ length: 6 }, (_, i) =>
      entry({
        topic: `deploy đợt ${i}`,
        content: `deploy ${"y".repeat(900)}`,
        at: `2026-11-29T0${i}:00:00.000Z`,
      }),
    );
    const context = buildMemoryContext(job, entries);
    expect(context).not.toBeNull();
    // 4 mục × ~907 ký tự ≈ 3.628 < 4.000; mục thứ 5 chỉ còn ~372 ký tự
    // trần nên vẫn vào được một phần; mục thứ 6 bị bỏ qua.
    const totalInjectedChars = context?.parts.reduce(
      (sum, part) => sum + part.bytes,
      0,
    );
    expect(totalInjectedChars).toBeLessThanOrEqual(AGENT_MEMORY_TOTAL_CHARS + 100);
    expect(context?.omitted).toBeGreaterThanOrEqual(1);
    expect(context?.block).toContain("không được đính kèm");
  });
});

describe("memory — extractMemoryWrites (trích dòng AIOS-MEMORY:)", () => {
  it("trích đúng các dòng hợp lệ, kể cả khoảng trắng dẫn đầu và dấu | trong nội dung", () => {
    const output = [
      "Đang xử lý...",
      "AIOS-MEMORY: deploy demo-app | Phải chạy kiểm chứng trước khi phát hành.",
      "  AIOS-MEMORY: staging | Địa chỉ staging là https://staging.example.invalid | ghi chú thêm",
      "Xong.",
    ].join("\n");
    expect(extractMemoryWrites(output)).toEqual([
      {
        topic: "deploy demo-app",
        content: "Phải chạy kiểm chứng trước khi phát hành.",
      },
      {
        topic: "staging",
        content:
          "Địa chỉ staging là https://staging.example.invalid | ghi chú thêm",
      },
    ]);
  });

  it("dòng sai dạng bị bỏ qua lặng lẽ: thiếu dấu tách, chủ đề rỗng, nội dung rỗng", () => {
    const output = [
      "AIOS-MEMORY: không có dấu tách nào",
      "AIOS-MEMORY:  | nội dung không chủ đề",
      "AIOS-MEMORY: chủ đề không nội dung | ",
      "AIOS-MEMORY:",
      "Dòng thường nhắc tới AIOS-MEMORY: ở giữa câu | không tính",
    ].join("\n");
    expect(extractMemoryWrites(output)).toEqual([]);
  });

  it("đầu ra không có dòng đánh dấu → mảng rỗng (không ghi gì)", () => {
    expect(extractMemoryWrites("kết quả bình thường\nkhông có gì đặc biệt")).toEqual(
      [],
    );
    expect(extractMemoryWrites("")).toEqual([]);
  });
});

describe("memory — planMemoryWrites (các trần ghi)", () => {
  const at = "2026-11-30T00:00:00.000Z";

  it("mục đạt: đóng dấu nguồn + thời gian; chủ đề quá dài bị cắt về trần chủ đề", () => {
    const plan = planMemoryWrites(
      [],
      [{ topic: "t".repeat(200), content: "nội dung giả ngắn" }],
      "job-9",
      at,
    );
    expect(plan.skipped).toEqual([]);
    expect(plan.toWrite).toHaveLength(1);
    expect(plan.toWrite[0]?.topic).toHaveLength(MEMORY_TOPIC_MAX_CHARS);
    expect(plan.toWrite[0]?.source).toBe("job-9");
    expect(plan.toWrite[0]?.at).toBe(at);
  });

  it("(d) nội dung dài hơn trần → bỏ qua với lý do content-too-long", () => {
    const plan = planMemoryWrites(
      [],
      [{ topic: "dài", content: "z".repeat(MEMORY_ENTRY_MAX_CHARS + 1) }],
      "job-9",
      at,
    );
    expect(plan.toWrite).toEqual([]);
    expect(plan.skipped).toHaveLength(1);
    expect(plan.skipped[0]?.reason).toBe("content-too-long");
  });

  it("(d) quá số mục mỗi lần chạy → các mục thừa bị bỏ với lý do per-run-limit; dòng rác đầu mẻ không ăn suất", () => {
    const candidates = [
      { topic: "rác", content: "z".repeat(MEMORY_ENTRY_MAX_CHARS + 1) },
      ...Array.from({ length: 7 }, (_, i) => ({
        topic: `mục ${i}`,
        content: `nội dung giả ${i}`,
      })),
    ];
    const plan = planMemoryWrites([], candidates, "job-9", at);
    expect(plan.toWrite).toHaveLength(MEMORY_MAX_WRITES_PER_RUN);
    const reasons = plan.skipped.map((skip) => skip.reason);
    expect(reasons).toEqual([
      "content-too-long",
      "per-run-limit",
      "per-run-limit",
    ]);
  });

  it("trùng hệt mục đã có (hoặc trùng trong cùng mẻ) → bỏ với lý do duplicate", () => {
    const existing = [entry({ topic: "deploy", content: "bản cũ" })];
    const plan = planMemoryWrites(
      existing,
      [
        { topic: "deploy", content: "bản cũ" },
        { topic: "mới", content: "nội dung mới" },
        { topic: "mới", content: "nội dung mới" },
      ],
      "job-9",
      at,
    );
    expect(plan.toWrite).toHaveLength(1);
    expect(plan.skipped.map((skip) => skip.reason)).toEqual([
      "duplicate",
      "duplicate",
    ]);
  });

  it("(d) kho đã chạm trần tổng → bỏ với lý do store-full", () => {
    const filler = entry({
      topic: "filler",
      content: "f".repeat(MEMORY_STORE_MAX_CHARS),
    });
    const plan = planMemoryWrites(
      [filler],
      [{ topic: "mới", content: "nội dung mới" }],
      "job-9",
      at,
    );
    expect(plan.toWrite).toEqual([]);
    expect(plan.skipped[0]?.reason).toBe("store-full");
  });
});

describe("memory — trần ghi từ cấu hình (cải tiến 44)", () => {
  const at = "2026-11-30T00:00:00.000Z";

  it("DEFAULT_MEMORY_WRITE_CAPS đúng bằng ba hằng số gốc của cải tiến 28", () => {
    expect(DEFAULT_MEMORY_WRITE_CAPS).toEqual({
      maxEntriesPerRun: MEMORY_MAX_WRITES_PER_RUN,
      maxEntryChars: MEMORY_ENTRY_MAX_CHARS,
      maxStoreChars: MEMORY_STORE_MAX_CHARS,
    });
  });

  it("(b) nâng trần mỗi lần chạy qua caps → ghi được nhiều hơn mặc định 5 mục", () => {
    const caps: MemoryWriteCaps = {
      ...DEFAULT_MEMORY_WRITE_CAPS,
      maxEntriesPerRun: 10,
    };
    const candidates = Array.from({ length: 7 }, (_, i) => ({
      topic: `mục giả ${i}`,
      content: `nội dung giả số ${i}`,
    }));
    const plan = planMemoryWrites([], candidates, "job-9", at, caps);
    expect(plan.toWrite).toHaveLength(7);
    expect(plan.skipped).toEqual([]);
  });

  it("(b) nâng trần độ dài nội dung → mục dài hơn 1.000 ký tự được ghi; ở mặc định thì bị bỏ", () => {
    const longContent = "z".repeat(MEMORY_ENTRY_MAX_CHARS + 500);
    const atDefault = planMemoryWrites(
      [],
      [{ topic: "dài", content: longContent }],
      "job-9",
      at,
    );
    expect(atDefault.toWrite).toEqual([]);
    expect(atDefault.skipped[0]?.reason).toBe("content-too-long");

    const caps: MemoryWriteCaps = {
      ...DEFAULT_MEMORY_WRITE_CAPS,
      maxEntryChars: 2_000,
    };
    const raised = planMemoryWrites(
      [],
      [{ topic: "dài", content: longContent }],
      "job-9",
      at,
      caps,
    );
    expect(raised.skipped).toEqual([]);
    expect(raised.toWrite).toHaveLength(1);
    expect(raised.toWrite[0]?.content).toBe(longContent);
  });

  it("(b) nâng trần tổng kho → ghi được vào kho mà mặc định coi là đã đầy", () => {
    const filler = entry({
      topic: "filler",
      content: "f".repeat(MEMORY_STORE_MAX_CHARS),
    });
    const caps: MemoryWriteCaps = {
      ...DEFAULT_MEMORY_WRITE_CAPS,
      maxStoreChars: MEMORY_STORE_MAX_CHARS * 2,
    };
    const plan = planMemoryWrites(
      [filler],
      [{ topic: "mới", content: "nội dung mới" }],
      "job-9",
      at,
      caps,
    );
    expect(plan.skipped).toEqual([]);
    expect(plan.toWrite).toHaveLength(1);
  });

  it("(b) hạ trần qua caps cũng có hiệu lực: trần mỗi lần chạy 2 → mục thứ ba bị bỏ per-run-limit", () => {
    const caps: MemoryWriteCaps = {
      ...DEFAULT_MEMORY_WRITE_CAPS,
      maxEntriesPerRun: 2,
    };
    const candidates = Array.from({ length: 3 }, (_, i) => ({
      topic: `mục giả ${i}`,
      content: `nội dung giả số ${i}`,
    }));
    const plan = planMemoryWrites([], candidates, "job-9", at, caps);
    expect(plan.toWrite).toHaveLength(2);
    expect(plan.skipped.map((skip) => skip.reason)).toEqual(["per-run-limit"]);
  });

  it("describeMemorySkipReason: mặc định nêu đúng ba hằng số cũ; caps tuỳ chỉnh nêu đúng số hiệu lực", () => {
    expect(describeMemorySkipReason("content-too-long")).toBe(
      `nội dung dài hơn trần ${MEMORY_ENTRY_MAX_CHARS} ký tự`,
    );
    expect(describeMemorySkipReason("per-run-limit")).toBe(
      `quá trần ${MEMORY_MAX_WRITES_PER_RUN} mục mỗi lần chạy`,
    );
    expect(describeMemorySkipReason("store-full")).toBe(
      `kho đã chạm trần ${MEMORY_STORE_MAX_CHARS} ký tự`,
    );
    const caps: MemoryWriteCaps = {
      maxEntriesPerRun: 12,
      maxEntryChars: 2_500,
      maxStoreChars: 500_000,
    };
    expect(describeMemorySkipReason("content-too-long", caps)).toBe(
      "nội dung dài hơn trần 2500 ký tự",
    );
    expect(describeMemorySkipReason("per-run-limit", caps)).toBe(
      "quá trần 12 mục mỗi lần chạy",
    );
    expect(describeMemorySkipReason("store-full", caps)).toBe(
      "kho đã chạm trần 500000 ký tự",
    );
    expect(describeMemorySkipReason("duplicate", caps)).toBe(
      "trùng hệt một mục đã có trong kho",
    );
  });
});

describe("memory — memoryEntryId (định danh ổn định, cải tiến 32)", () => {
  it("cùng một mục luôn cho cùng một id; dạng 16 ký tự hex thường", () => {
    const e = entry({ topic: "deploy", content: "nội dung giả" });
    expect(memoryEntryId(e)).toMatch(/^[0-9a-f]{16}$/);
    expect(memoryEntryId({ ...e })).toBe(memoryEntryId(e));
    expect(memoryEntryId(e)).toBe(memoryEntryId(e));
  });

  it("đổi BẤT KỲ trường nào trong bốn trường (at/source/topic/content) cũng đổi id, và các biến thể phân biệt nhau", () => {
    const base = entry({});
    const variants = [
      entry({ topic: "chủ đề khác" }),
      entry({ content: "nội dung khác" }),
      entry({ source: "nguồn khác" }),
      entry({ at: "2026-11-29T01:00:00.000Z" }),
    ];
    for (const variant of variants) {
      expect(memoryEntryId(variant)).not.toBe(memoryEntryId(base));
    }
    expect(new Set(variants.map(memoryEntryId)).size).toBe(variants.length);
  });

  it("id của mục còn lại KHÔNG đổi khi mục khác bị xoá khỏi kho (id không lệ thuộc vị trí)", () => {
    const a = entry({ topic: "mục một" });
    const b = entry({
      topic: "mục hai",
      content: "nội dung hai",
      at: "2026-11-29T02:00:00.000Z",
    });
    const idBBefore = memoryEntryId(b);
    // Mô phỏng xoá: lọc bỏ a khỏi mảng kho — id của b phải nguyên vẹn.
    const remaining = [a, b].filter(
      (candidate) => memoryEntryId(candidate) !== memoryEntryId(a),
    );
    expect(remaining).toEqual([b]);
    expect(memoryEntryId(remaining[0] as MemoryEntry)).toBe(idBBefore);
  });
});
