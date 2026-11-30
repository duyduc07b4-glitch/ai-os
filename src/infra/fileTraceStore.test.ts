// Test kho FILE VẾT trên file thật (cải tiến 29): ghi/đọc JSONL
// chỉ-ghi-thêm, chịu dòng cụt cuối do ghi dở, và hỏng giữa file
// là lỗi nghiêm trọng — cùng kỷ luật FileJournal/FileMemoryStore.
// Dữ liệu đều là dữ liệu GIẢ rõ ràng.
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TraceSpan } from "../domain/ports.js";
import { FileTraceStore, TraceCorruptionError } from "./fileTraceStore.js";

async function tempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "ai-os-traces-test-"));
}

const span1: TraceSpan = {
  traceId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  spanId: "1111111111111111",
  name: "execute_tool",
  kind: "internal",
  startTimeUnixNano: "1764540000000000000",
  endTimeUnixNano: "1764540002500000000",
  attributes: {
    "gen_ai.operation.name": "execute_tool",
    "ai_os.job.id": "job-gia-1",
    "ai_os.job.kind": "shell",
    "ai_os.exit_code": 0,
  },
  status: { code: "STATUS_CODE_OK" },
};
const span2: TraceSpan = {
  traceId: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  spanId: "2222222222222222",
  parentSpanId: "3333333333333333",
  name: "execute_tool",
  kind: "internal",
  startTimeUnixNano: "1764540100000000000",
  endTimeUnixNano: "1764540100500000000",
  attributes: {
    "gen_ai.operation.name": "execute_tool",
    "ai_os.job.id": "job-gia-1",
    "ai_os.verify": true,
  },
  status: { code: "STATUS_CODE_ERROR" },
};

describe("FileTraceStore — file vết bằng JSONL", () => {
  it("ghi rồi đọc lại nguyên trạng, kể cả qua store mới (mô phỏng OS mở lại); mỗi span đúng một dòng", async () => {
    const dir = await tempDir();
    const path = join(dir, "traces.jsonl");
    const store = new FileTraceStore(path);
    await store.append(span1);
    await store.append(span2);
    expect(await store.list()).toEqual([span1, span2]);
    expect(await new FileTraceStore(path).list()).toEqual([span1, span2]);
    const raw = await readFile(path, "utf8");
    expect(raw.trim().split("\n")).toHaveLength(2);
    expect(store.readWarning()).toBeNull();
  });

  it("(c) chưa có file → danh sách rỗng, không cảnh báo (trạng thái thường khi tracing chưa từng bật)", async () => {
    const dir = await tempDir();
    const store = new FileTraceStore(join(dir, "traces.jsonl"));
    expect(await store.list()).toEqual([]);
    expect(store.readWarning()).toBeNull();
  });

  it("dòng cuối bị CỤT do ghi dở: đọc bỏ qua + cảnh báo; lần ghi kế tiếp cắt đoạn cụt rồi ghi tiếp sạch", async () => {
    const dir = await tempDir();
    const path = join(dir, "traces.jsonl");
    await writeFile(
      path,
      `${JSON.stringify(span1)}\n{"traceId":"dở dang","spanId":"chưa k`,
      "utf8",
    );
    const store = new FileTraceStore(path);
    expect(await store.list()).toEqual([span1]);
    expect(store.readWarning()).toContain("CỤT do ghi dở");
    await store.append(span2);
    expect(await new FileTraceStore(path).list()).toEqual([span1, span2]);
  });

  it("dòng hỏng Ở GIỮA file → TraceCorruptionError nêu số dòng, không nuốt thành rỗng", async () => {
    const dir = await tempDir();
    const path = join(dir, "traces.jsonl");
    await writeFile(
      path,
      `${JSON.stringify(span1)}\n{"không phải span"\n${JSON.stringify(span2)}\n`,
      "utf8",
    );
    const store = new FileTraceStore(path);
    await expect(store.list()).rejects.toThrow(TraceCorruptionError);
    await expect(store.list()).rejects.toThrow(/Dòng 2/);
  });

  it("dòng parse được JSON nhưng SAI HÌNH DẠNG span ở giữa file → TraceCorruptionError", async () => {
    const dir = await tempDir();
    const path = join(dir, "traces.jsonl");
    await writeFile(
      path,
      `${JSON.stringify(span1)}\n${JSON.stringify({ topic: "đây là mục nhớ, không phải span" })}\n${JSON.stringify(span2)}\n`,
      "utf8",
    );
    const store = new FileTraceStore(path);
    await expect(store.list()).rejects.toThrow(TraceCorruptionError);
    await expect(store.list()).rejects.toThrow(/không phải một span hợp lệ/);
  });
});
