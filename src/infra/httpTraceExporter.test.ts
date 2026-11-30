// Test bộ XUẤT VẾT qua HTTP (cải tiến 38; gom lô ở cải tiến
// 42) bằng SERVER GIẢ CỤC BỘ thật (node:http trên 127.0.0.1,
// cổng 0 = hệ điều hành chọn cổng trống): không một request
// nào rời khỏi máy. Kiểm: payload OTLP/JSON server nhận đúng
// cấu trúc + đúng span; cả lô span của một lần chạy đi trong
// ĐÚNG MỘT request; collector trả 500 / chết / treo đều thành
// lỗi ném ra (nhân sẽ nuốt thành job.trace.export_failed ở
// tầng trên); và đúng MỘT lần thử mỗi lô — không thử lại âm
// thầm.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { buildRunSpans } from "../domain/tracing.js";
import type { TraceSpan } from "../domain/ports.js";
import { HttpTraceExporter } from "./httpTraceExporter.js";

interface CapturedRequest {
  method: string | undefined;
  url: string | undefined;
  contentType: string | undefined;
  body: string;
}

interface FakeCollector {
  server: Server;
  url: string;
  requests: CapturedRequest[];
  close: () => Promise<void>;
}

/**
 * Dựng collector giả: statusCode cố định cho mọi request, hoặc
 * "hang" = nhận request mà không bao giờ trả lời (để kiểm
 * timeout). Mọi request được ghi lại (method/url/content-type/
 * body) trước khi xử lý.
 */
async function startCollector(
  behavior: { status: number } | "hang",
): Promise<FakeCollector> {
  const requests: CapturedRequest[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      requests.push({
        method: req.method,
        url: req.url,
        contentType: req.headers["content-type"],
        body: Buffer.concat(chunks).toString("utf8"),
      });
      if (behavior === "hang") {
        return; // Treo: không trả lời — client phải tự cắt bằng timeout.
      }
      res.writeHead(behavior.status, { "content-type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address() as AddressInfo;
  return {
    server,
    url: `http://127.0.0.1:${address.port}/v1/traces`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** Một span gốc giả dựng bằng chính bộ dựng span của domain. */
function fakeSpan(): TraceSpan {
  return fakeRunSpans(false)[0] as TraceSpan;
}

/**
 * Các span của MỘT lần chạy giả (có bước kiểm chứng hay không)
 * — đúng các object nhân ghi vào traces.jsonl rồi trao cho bộ
 * xuất, nên đối chiếu id ở đây là đối chiếu với file vết.
 */
function fakeRunSpans(withVerify: boolean): TraceSpan[] {
  const spans = buildRunSpans({
    job: { id: "job-gia-1", kind: "agent" },
    startedAt: "2026-11-30T01:00:00.000Z",
    finishedAt: "2026-11-30T01:00:01.500Z",
    ok: true,
    timedOut: false,
    verifyFailed: false,
    exitCode: 0,
    usage: { model: "model-gia-1", inputTokens: 120, outputTokens: 45 },
    promptChars: 12,
    outputChars: 34,
    verify: withVerify
      ? {
          startedAt: "2026-11-30T01:00:01.000Z",
          finishedAt: "2026-11-30T01:00:01.400Z",
          ok: true,
          exitCode: 0,
        }
      : null,
    seed: "job-gia-1|2026-11-30T01:00:00.000Z|0",
  });
  if (spans.length === 0) {
    throw new Error("Bộ dựng span phải cho ít nhất span gốc.");
  }
  return spans;
}

describe("HttpTraceExporter — xuất vết OTLP qua HTTP (cải tiến 38, gom lô 42)", () => {
  it("(a) collector 200: nhận đúng MỘT POST OTLP/JSON — resourceSpans/scopeSpans/spans đủ traceId/spanId/name", async () => {
    const collector = await startCollector({ status: 200 });
    try {
      const span = fakeSpan();
      const exporter = new HttpTraceExporter(collector.url, 5_000);
      await exporter.exportSpans([span]);

      expect(collector.requests).toHaveLength(1);
      const request = collector.requests[0];
      expect(request?.method).toBe("POST");
      expect(request?.url).toBe("/v1/traces");
      expect(request?.contentType).toContain("application/json");
      const payload = JSON.parse(request?.body ?? "{}") as {
        resourceSpans: {
          resource: { attributes: { key: string; value: unknown }[] };
          scopeSpans: {
            scope: { name: string };
            spans: Record<string, unknown>[];
          }[];
        }[];
      };
      expect(payload.resourceSpans).toHaveLength(1);
      expect(payload.resourceSpans[0]?.resource.attributes).toEqual([
        { key: "service.name", value: { stringValue: "ai-os" } },
      ]);
      const scopeSpans = payload.resourceSpans[0]?.scopeSpans ?? [];
      expect(scopeSpans).toHaveLength(1);
      expect(scopeSpans[0]?.scope.name).toBe("ai-os");
      const spans = scopeSpans[0]?.spans ?? [];
      expect(spans).toHaveLength(1);
      expect(spans[0]?.traceId).toBe(span.traceId);
      expect(spans[0]?.spanId).toBe(span.spanId);
      expect(spans[0]?.name).toBe("invoke_agent");
      expect(spans[0]?.kind).toBe(1);
      expect(spans[0]?.status).toEqual({ code: 1 });
      expect(spans[0]).not.toHaveProperty("parentSpanId");
    } finally {
      await collector.close();
    }
  });

  it("(a-gom-lô) lần chạy có span gốc + span kiểm chứng: collector nhận ĐÚNG MỘT request chứa CẢ HAI span, id khớp các span đã ghi vào file vết", async () => {
    const collector = await startCollector({ status: 200 });
    try {
      const spans = fakeRunSpans(true);
      expect(spans).toHaveLength(2);
      const exporter = new HttpTraceExporter(collector.url, 5_000);
      await exporter.exportSpans(spans);

      // Gom lô: hai span, một request duy nhất.
      expect(collector.requests).toHaveLength(1);
      const payload = JSON.parse(collector.requests[0]?.body ?? "{}") as {
        resourceSpans: {
          scopeSpans: { spans: Record<string, unknown>[] }[];
        }[];
      };
      expect(payload.resourceSpans).toHaveLength(1);
      const otlpSpans =
        payload.resourceSpans[0]?.scopeSpans[0]?.spans ?? [];
      expect(otlpSpans).toHaveLength(2);
      // Id trong payload khớp từng span nguồn (chính là các span
      // trong traces.jsonl), đúng thứ tự gốc → con.
      expect(otlpSpans[0]?.traceId).toBe(spans[0]?.traceId);
      expect(otlpSpans[0]?.spanId).toBe(spans[0]?.spanId);
      expect(otlpSpans[0]).not.toHaveProperty("parentSpanId");
      expect(otlpSpans[1]?.traceId).toBe(spans[1]?.traceId);
      expect(otlpSpans[1]?.spanId).toBe(spans[1]?.spanId);
      expect(otlpSpans[1]?.parentSpanId).toBe(spans[0]?.spanId);
    } finally {
      await collector.close();
    }
  });

  it("(a-rỗng) lô rỗng: không request nào được mở, gọi xong êm", async () => {
    const collector = await startCollector({ status: 200 });
    try {
      const exporter = new HttpTraceExporter(collector.url, 5_000);
      await exporter.exportSpans([]);
      expect(collector.requests).toHaveLength(0);
    } finally {
      await collector.close();
    }
  });

  it("(c) collector trả 500: exportSpans ném lỗi mang mã 500, và server chỉ nhận ĐÚNG 1 request (không thử lại)", async () => {
    const collector = await startCollector({ status: 500 });
    try {
      const exporter = new HttpTraceExporter(collector.url, 5_000);
      await expect(exporter.exportSpans([fakeSpan()])).rejects.toThrow("500");
      expect(collector.requests).toHaveLength(1);
    } finally {
      await collector.close();
    }
  });

  it("(c) collector CHẾT (đóng cổng): exportSpans ném lỗi kết nối thay vì nuốt lặng", async () => {
    const collector = await startCollector({ status: 200 });
    const deadUrl = collector.url;
    await collector.close();
    const exporter = new HttpTraceExporter(deadUrl, 5_000);
    await expect(exporter.exportSpans([fakeSpan()])).rejects.toThrow();
  });

  it("(c) collector TREO: quá timeoutMs thì exportSpans cắt và ném lỗi 'quá thời gian chờ'", async () => {
    const collector = await startCollector("hang");
    try {
      const exporter = new HttpTraceExporter(collector.url, 150);
      await expect(exporter.exportSpans([fakeSpan()])).rejects.toThrow(
        "quá thời gian chờ 150ms",
      );
      expect(collector.requests).toHaveLength(1);
    } finally {
      await collector.close();
    }
  });
});
