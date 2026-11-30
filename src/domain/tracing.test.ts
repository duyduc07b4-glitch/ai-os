// Test bộ dựng span vết (cải tiến 29) — logic thuần ở domain:
// hình dạng span theo quy ước GenAI của OpenTelemetry, kỷ luật
// "token chỉ từ báo cáo của worker", và content capture TẮT
// (span không bao giờ chứa nội dung prompt/đầu ra).
import type { TraceSpan } from "./ports.js";
import {
  buildOtlpTracePayload,
  buildOtlpTracePayloadForSpans,
  buildRunSpans,
  deriveSpanId,
  deriveTraceId,
  isoToUnixNano,
  spanDurationMs,
  summarizeTraceUsage,
  type RunSpanInput,
} from "./tracing.js";

/** Lấy span đầu tiên, ném lỗi rõ ràng nếu mảng rỗng (test khỏi cần dấu ?.). */
function firstSpan(spans: TraceSpan[]): TraceSpan {
  const span = spans[0];
  if (!span) {
    throw new Error("Mảng span rỗng — bộ dựng span phải cho ít nhất span gốc.");
  }
  return span;
}

function baseInput(overrides: Partial<RunSpanInput> = {}): RunSpanInput {
  return {
    job: { id: "job-1", kind: "shell" },
    startedAt: "2026-11-30T01:00:00.000Z",
    finishedAt: "2026-11-30T01:00:02.500Z",
    ok: true,
    timedOut: false,
    verifyFailed: false,
    exitCode: 0,
    usage: null,
    promptChars: 12,
    outputChars: 34,
    verify: null,
    seed: "job-1|2026-11-30T01:00:00.000Z|0",
    ...overrides,
  };
}

describe("tracing — bộ dựng span (cải tiến 29)", () => {
  it("việc shell: một span gốc execute_tool đúng hình dạng OTel (id hex, mốc nano dạng chuỗi, trạng thái OK)", () => {
    const spans = buildRunSpans(baseInput());
    expect(spans).toHaveLength(1);
    const root = spans[0];
    expect(root?.name).toBe("execute_tool");
    expect(root?.kind).toBe("internal");
    expect(root?.parentSpanId).toBeUndefined();
    expect(root?.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(root?.spanId).toMatch(/^[0-9a-f]{16}$/);
    expect(root?.startTimeUnixNano).toBe(
      String(Date.parse("2026-11-30T01:00:00.000Z") * 1_000_000),
    );
    expect(root?.endTimeUnixNano).toBe(
      String(Date.parse("2026-11-30T01:00:02.500Z") * 1_000_000),
    );
    expect(root?.status.code).toBe("STATUS_CODE_OK");
    expect(root?.attributes["gen_ai.operation.name"]).toBe("execute_tool");
    expect(root?.attributes["ai_os.job.id"]).toBe("job-1");
    expect(root?.attributes["ai_os.job.kind"]).toBe("shell");
    expect(root?.attributes["ai_os.exit_code"]).toBe(0);
    expect(root?.attributes["ai_os.prompt.chars"]).toBe(12);
    expect(root?.attributes["ai_os.output.chars"]).toBe(34);
    expect(spanDurationMs(firstSpan(spans))).toBe(2500);
  });

  it("(a) việc agent CÓ usage từ worker: span invoke_agent mang model + token theo khoá gen_ai.*", () => {
    const spans = buildRunSpans(
      baseInput({
        job: { id: "job-9", kind: "agent" },
        usage: { model: "model-gia-1", inputTokens: 120, outputTokens: 45 },
      }),
    );
    const root = spans[0];
    expect(root?.name).toBe("invoke_agent");
    expect(root?.attributes["gen_ai.operation.name"]).toBe("invoke_agent");
    expect(root?.attributes["gen_ai.request.model"]).toBe("model-gia-1");
    expect(root?.attributes["gen_ai.usage.input_tokens"]).toBe(120);
    expect(root?.attributes["gen_ai.usage.output_tokens"]).toBe(45);
  });

  it("(a) việc agent KHÔNG có usage: thuộc tính model/token VẮNG hẳn — không ước lượng từ độ dài", () => {
    const spans = buildRunSpans(
      baseInput({
        job: { id: "job-9", kind: "agent" },
        usage: null,
        promptChars: 4000,
        outputChars: 9000,
      }),
    );
    const root = spans[0];
    expect(root?.attributes).not.toHaveProperty("gen_ai.request.model");
    expect(root?.attributes).not.toHaveProperty("gen_ai.usage.input_tokens");
    expect(root?.attributes).not.toHaveProperty("gen_ai.usage.output_tokens");
    // Số token không hợp lệ (âm, NaN) cũng bị coi là không đo được.
    const bad = buildRunSpans(
      baseInput({
        job: { id: "job-9", kind: "agent" },
        usage: { model: "", inputTokens: -3, outputTokens: Number.NaN },
      }),
    );
    expect(bad[0]?.attributes).not.toHaveProperty("gen_ai.request.model");
    expect(bad[0]?.attributes).not.toHaveProperty(
      "gen_ai.usage.input_tokens",
    );
    expect(bad[0]?.attributes).not.toHaveProperty(
      "gen_ai.usage.output_tokens",
    );
  });

  it("thất bại thường → ERROR; quá trần → ERROR + ai_os.timed_out; kiểm chứng trượt → ERROR + ai_os.verify_failed", () => {
    const failed = buildRunSpans(baseInput({ ok: false, exitCode: 1 }));
    expect(failed[0]?.status.code).toBe("STATUS_CODE_ERROR");
    expect(failed[0]?.attributes).not.toHaveProperty("ai_os.timed_out");

    const timedOut = buildRunSpans(
      baseInput({ ok: false, timedOut: true, exitCode: null }),
    );
    expect(timedOut[0]?.status.code).toBe("STATUS_CODE_ERROR");
    expect(timedOut[0]?.attributes["ai_os.timed_out"]).toBe(true);
    expect(timedOut[0]?.attributes).not.toHaveProperty("ai_os.exit_code");

    const verifyFailed = buildRunSpans(
      baseInput({ ok: false, verifyFailed: true }),
    );
    expect(verifyFailed[0]?.status.code).toBe("STATUS_CODE_ERROR");
    expect(verifyFailed[0]?.attributes["ai_os.verify_failed"]).toBe(true);
  });

  it("bước kiểm chứng: span con execute_tool trỏ parentSpanId về span gốc, cùng traceId, trạng thái theo kết cục kiểm chứng", () => {
    const spans = buildRunSpans(
      baseInput({
        verify: {
          startedAt: "2026-11-30T01:00:02.000Z",
          finishedAt: "2026-11-30T01:00:02.500Z",
          ok: false,
          exitCode: 3,
        },
      }),
    );
    expect(spans).toHaveLength(2);
    const [root, child] = spans;
    expect(child?.parentSpanId).toBe(root?.spanId);
    expect(child?.traceId).toBe(root?.traceId);
    expect(child?.spanId).not.toBe(root?.spanId);
    expect(child?.name).toBe("execute_tool");
    expect(child?.attributes["ai_os.verify"]).toBe(true);
    expect(child?.attributes["ai_os.exit_code"]).toBe(3);
    expect(child?.status.code).toBe("STATUS_CODE_ERROR");
    expect(spanDurationMs(child as TraceSpan)).toBe(500);
  });

  it("(b) content capture TẮT: span không chứa bất kỳ trường nội dung nào — chỉ siêu dữ liệu + độ dài", () => {
    const spans = buildRunSpans(
      baseInput({
        job: { id: "job-9", kind: "agent" },
        usage: { model: "model-gia-1", inputTokens: 1, outputTokens: 2 },
        verify: {
          startedAt: "2026-11-30T01:00:02.000Z",
          finishedAt: "2026-11-30T01:00:02.500Z",
          ok: true,
          exitCode: 0,
        },
      }),
    );
    const serialized = JSON.stringify(spans);
    // Không khoá thuộc tính nội dung nào của quy ước GenAI xuất hiện.
    expect(serialized).not.toContain("gen_ai.input.messages");
    expect(serialized).not.toContain("gen_ai.output.messages");
    expect(serialized).not.toContain("gen_ai.system_instructions");
    for (const span of spans) {
      expect(Object.keys(span.attributes)).not.toContain("ai_os.prompt");
      expect(Object.keys(span.attributes)).not.toContain("ai_os.output");
      expect(Object.keys(span.attributes)).not.toContain("ai_os.command");
    }
  });

  it("id suy từ hạt giống: đúng định dạng, tất định theo hạt giống, khác hạt giống khác id", () => {
    expect(deriveTraceId("seed-a")).toMatch(/^[0-9a-f]{32}$/);
    expect(deriveSpanId("seed-a")).toMatch(/^[0-9a-f]{16}$/);
    expect(deriveTraceId("seed-a")).toBe(deriveTraceId("seed-a"));
    expect(deriveTraceId("seed-a")).not.toBe(deriveTraceId("seed-b"));
    expect(deriveSpanId("seed-a|root")).not.toBe(deriveSpanId("seed-a|verify"));
    // Hai lần chạy của cùng một việc (hạt giống khác nhau ở mốc
    // bắt đầu/số lần thử) cho hai vết khác nhau.
    const run1 = buildRunSpans(baseInput({ seed: "job-1|t1|0" }));
    const run2 = buildRunSpans(baseInput({ seed: "job-1|t2|1" }));
    expect(run1[0]?.traceId).not.toBe(run2[0]?.traceId);
  });

  it("isoToUnixNano: mốc không đọc được → \"0\"; spanDurationMs chịu mốc lệch", () => {
    expect(isoToUnixNano("không-phải-ngày")).toBe("0");
    const spans = buildRunSpans(
      baseInput({
        startedAt: "2026-11-30T01:00:02.500Z",
        finishedAt: "2026-11-30T01:00:00.000Z",
      }),
    );
    expect(spanDurationMs(firstSpan(spans))).toBeNull();
  });
});

describe("tracing — tổng hợp token theo việc (summarizeTraceUsage)", () => {
  it("chỉ tính span gốc có báo số; lần không báo được đếm riêng ở runsWithUsage; span con bị bỏ qua", () => {
    const withUsage = buildRunSpans(
      baseInput({
        job: { id: "job-9", kind: "agent" },
        usage: { model: "m", inputTokens: 100, outputTokens: 40 },
        seed: "s1",
        verify: {
          startedAt: "2026-11-30T01:00:02.000Z",
          finishedAt: "2026-11-30T01:00:02.500Z",
          ok: true,
          exitCode: 0,
        },
      }),
    );
    const withoutUsage = buildRunSpans(
      baseInput({ job: { id: "job-9", kind: "agent" }, seed: "s2" }),
    );
    const shellRun = buildRunSpans(baseInput({ seed: "s3" }));
    const summary = summarizeTraceUsage([
      ...withUsage,
      ...withoutUsage,
      ...shellRun,
    ]);
    expect(summary.jobs).toHaveLength(2);
    const agent = summary.jobs.find((job) => job.jobId === "job-9");
    expect(agent?.runs).toBe(2);
    expect(agent?.runsWithUsage).toBe(1);
    expect(agent?.inputTokens).toBe(100);
    expect(agent?.outputTokens).toBe(40);
    const shell = summary.jobs.find((job) => job.jobId === "job-1");
    expect(shell?.runs).toBe(1);
    expect(shell?.runsWithUsage).toBe(0);
    expect(summary.totals).toEqual({
      runs: 3,
      runsWithUsage: 1,
      inputTokens: 100,
      outputTokens: 40,
    });
  });

  it("file vết trống → tổng hợp rỗng, không số bịa", () => {
    const summary = summarizeTraceUsage([]);
    expect(summary.jobs).toEqual([]);
    expect(summary.totals).toEqual({
      runs: 0,
      runsWithUsage: 0,
      inputTokens: 0,
      outputTokens: 0,
    });
  });
});

describe("tracing — dựng payload OTLP/JSON để xuất (cải tiến 38)", () => {
  it("cấu trúc tối thiểu resourceSpans → scopeSpans → spans; span giữ traceId/spanId/name/mốc nano", () => {
    const span = firstSpan(
      buildRunSpans(
        baseInput({
          usage: { model: "model-gia-1", inputTokens: 120, outputTokens: 45 },
        }),
      ),
    );
    const payload = buildOtlpTracePayload(span);
    expect(payload.resourceSpans).toHaveLength(1);
    const resource = payload.resourceSpans[0];
    expect(resource?.resource.attributes).toEqual([
      { key: "service.name", value: { stringValue: "ai-os" } },
    ]);
    expect(resource?.scopeSpans).toHaveLength(1);
    expect(resource?.scopeSpans[0]?.scope.name).toBe("ai-os");
    const spans = resource?.scopeSpans[0]?.spans ?? [];
    expect(spans).toHaveLength(1);
    const otlpSpan = spans[0];
    expect(otlpSpan?.traceId).toBe(span.traceId);
    expect(otlpSpan?.spanId).toBe(span.spanId);
    expect(otlpSpan?.name).toBe("execute_tool");
    expect(otlpSpan?.kind).toBe(1);
    expect(otlpSpan?.startTimeUnixNano).toBe(span.startTimeUnixNano);
    expect(otlpSpan?.endTimeUnixNano).toBe(span.endTimeUnixNano);
    // Span gốc: parentSpanId vắng hẳn (không null, không chuỗi rỗng).
    expect(otlpSpan).not.toHaveProperty("parentSpanId");
    // Trạng thái OK → mã enum số 1.
    expect(otlpSpan?.status).toEqual({ code: 1 });
  });

  it("thuộc tính dịch đúng kiểu: chuỗi → stringValue, số nguyên → intValue dạng chuỗi, boolean → boolValue", () => {
    const span = firstSpan(
      buildRunSpans(
        baseInput({
          usage: { model: "model-gia-1", inputTokens: 120, outputTokens: 45 },
        }),
      ),
    );
    const otlpSpan =
      buildOtlpTracePayload(span).resourceSpans[0]?.scopeSpans[0]?.spans[0];
    const byKey = new Map(
      (otlpSpan?.attributes ?? []).map((attr) => [attr.key, attr.value]),
    );
    expect(byKey.get("gen_ai.operation.name")).toEqual({
      stringValue: "execute_tool",
    });
    expect(byKey.get("gen_ai.request.model")).toEqual({
      stringValue: "model-gia-1",
    });
    expect(byKey.get("gen_ai.usage.input_tokens")).toEqual({
      intValue: "120",
    });
    expect(byKey.get("gen_ai.usage.output_tokens")).toEqual({
      intValue: "45",
    });
    expect(byKey.get("ai_os.exit_code")).toEqual({ intValue: "0" });
    expect(byKey.get("ai_os.prompt.chars")).toEqual({ intValue: "12" });
  });

  it("span con kiểm chứng mang parentSpanId trỏ về span gốc + ai_os.verify boolValue; span lỗi → status code 2", () => {
    const spans = buildRunSpans(
      baseInput({
        ok: false,
        verifyFailed: true,
        verify: {
          startedAt: "2026-11-30T01:00:01.000Z",
          finishedAt: "2026-11-30T01:00:02.000Z",
          ok: false,
          exitCode: 1,
        },
      }),
    );
    expect(spans).toHaveLength(2);
    const root = firstSpan(spans);
    const child = spans[1];
    if (!child) {
      throw new Error("Phải có span con kiểm chứng.");
    }
    const rootPayload =
      buildOtlpTracePayload(root).resourceSpans[0]?.scopeSpans[0]?.spans[0];
    expect(rootPayload?.status).toEqual({ code: 2 });
    const childPayload =
      buildOtlpTracePayload(child).resourceSpans[0]?.scopeSpans[0]?.spans[0];
    expect(childPayload?.parentSpanId).toBe(root.spanId);
    expect(childPayload?.traceId).toBe(root.traceId);
    const childAttrs = new Map(
      (childPayload?.attributes ?? []).map((attr) => [attr.key, attr.value]),
    );
    expect(childAttrs.get("ai_os.verify")).toEqual({ boolValue: true });
    expect(childPayload?.status).toEqual({ code: 2 });
  });
});

describe("tracing — gom lô span vào MỘT payload OTLP (cải tiến 42)", () => {
  /** Hai span của một lần chạy có bước kiểm chứng (gốc + con). */
  function twoSpans(): TraceSpan[] {
    return buildRunSpans(
      baseInput({
        verify: {
          startedAt: "2026-11-30T01:00:01.000Z",
          finishedAt: "2026-11-30T01:00:02.000Z",
          ok: true,
          exitCode: 0,
        },
      }),
    );
  }

  it("cả lô vào ĐÚNG một resourceSpans → một scopeSpans, mọi span theo đúng thứ tự, quan hệ cha–con nguyên vẹn", () => {
    const spans = twoSpans();
    expect(spans).toHaveLength(2);
    const payload = buildOtlpTracePayloadForSpans(spans);
    expect(payload.resourceSpans).toHaveLength(1);
    const resource = payload.resourceSpans[0];
    expect(resource?.resource.attributes).toEqual([
      { key: "service.name", value: { stringValue: "ai-os" } },
    ]);
    expect(resource?.scopeSpans).toHaveLength(1);
    expect(resource?.scopeSpans[0]?.scope.name).toBe("ai-os");
    const otlpSpans = resource?.scopeSpans[0]?.spans ?? [];
    expect(otlpSpans).toHaveLength(2);
    // Thứ tự như file vết: gốc trước, con kiểm chứng sau.
    expect(otlpSpans[0]?.traceId).toBe(spans[0]?.traceId);
    expect(otlpSpans[0]?.spanId).toBe(spans[0]?.spanId);
    expect(otlpSpans[0]).not.toHaveProperty("parentSpanId");
    expect(otlpSpans[1]?.traceId).toBe(spans[1]?.traceId);
    expect(otlpSpans[1]?.spanId).toBe(spans[1]?.spanId);
    expect(otlpSpans[1]?.parentSpanId).toBe(spans[0]?.spanId);
  });

  it("lô đúng một span cho payload BẰNG HỆT bản dựng một span của cải tiến 38", () => {
    const span = firstSpan(twoSpans());
    expect(buildOtlpTracePayloadForSpans([span])).toEqual(
      buildOtlpTracePayload(span),
    );
  });

  it("lô rỗng → payload vẫn đúng khung, mảng spans rỗng (tầng gọi không bao giờ POST lô này)", () => {
    const payload = buildOtlpTracePayloadForSpans([]);
    expect(payload.resourceSpans).toHaveLength(1);
    expect(payload.resourceSpans[0]?.scopeSpans[0]?.spans).toEqual([]);
  });
});
