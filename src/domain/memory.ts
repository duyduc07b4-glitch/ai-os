// BỘ NHỚ DỰ ÁN (cải tiến 28) — logic thuần của kho ghi nhớ chung
// cho việc agent: chọn mục liên quan để tiêm vào prompt, trích
// dòng đánh dấu AIOS-MEMORY: từ đầu ra, và lập kế hoạch ghi qua
// các trần. Module này KHÔNG chạm file hay tiến trình: nhân
// (domain/kernel.ts) giữ vai trò điều phối (đọc kho qua cổng
// MemoryStore, tiêm vào bản sao việc, ghi sự kiện nhật ký), còn
// mọi quyết định "mục nào liên quan / dòng nào được ghi / trần
// nào cắt" nằm ở đây để kiểm thử độc lập được.
//
// Kỷ luật thừa hưởng từ cải tiến 25 (ngữ cảnh phụ thuộc):
// - Tiêm chỉ vào việc AGENT (prompt là dữ liệu đầu vào của nó);
//   việc shell không bao giờ bị tiêm — tiêm vào dòng lệnh là phá lệnh.
// - Bản được tiêm chỉ sống trong lần chạy; hồ sơ việc giữ nguyên
//   prompt gốc.
// - Mọi chỗ cắt đều có dòng ghi chú ngay trong prompt + số byte
//   tiêm thật đi vào sổ công sức và sự kiện nhật ký riêng.
// Và kỷ luật GHI riêng của bộ nhớ:
// - Việc agent KHÔNG ghi thẳng vào kho: nó chỉ đề xuất bằng dòng
//   `AIOS-MEMORY: <chủ đề> | <nội dung>` trong đầu ra; nhân trích
//   xuất, áp trần, đóng dấu nguồn (id việc + thời gian) rồi ghi
//   thay qua cổng — kho nằm ngoài hộp cát nên một lần chạy hỏng
//   không phá được định dạng kho.
// - Ghi trượt trần KHÔNG BAO GIỜ làm hỏng việc: mục bị bỏ qua,
//   sự kiện nhật ký job.memory.skipped ghi rõ lý do từng mục.
import type { Job } from "./job.js";
import type { MemoryEntry } from "./ports.js";

/** Tiền tố dòng đánh dấu "đề xuất ghi nhớ" trong đầu ra của việc agent. */
export const MEMORY_MARKER_PREFIX = "AIOS-MEMORY:";

/** Trần độ dài CHỦ ĐỀ của một mục nhớ (ký tự) — dài hơn thì chủ đề bị cắt ở chừng này khi ghi. */
export const MEMORY_TOPIC_MAX_CHARS = 120;

/**
 * Trần độ dài NỘI DUNG của một mục nhớ (ký tự) — dài hơn thì mục bị BỎ QUA khi ghi (cắt giữa câu là hỏng một sự thật).
 * Từ cải tiến 44 đây là GIÁ TRỊ MẶC ĐỊNH của khoá cấu hình
 * PolicyConfig.memoryWriteMaxEntryChars — nhân truyền giá trị
 * cấu hình vào planMemoryWrites, và defaultPolicyConfig mang
 * đúng hằng số này.
 */
export const MEMORY_ENTRY_MAX_CHARS = 1_000;

/**
 * Trần số mục một lần chạy agent được ghi vào kho — chống một lần chạy xả rác cả kho.
 * Từ cải tiến 44 đây là GIÁ TRỊ MẶC ĐỊNH của khoá cấu hình
 * PolicyConfig.memoryWriteMaxEntriesPerRun (như
 * MEMORY_ENTRY_MAX_CHARS ở trên).
 */
export const MEMORY_MAX_WRITES_PER_RUN = 5;

/**
 * Trần TỔNG dung lượng kho (ký tự — tổng độ dài chủ đề + nội dung
 * của mọi mục): kho đầy thì mục mới bị bỏ qua. Kho là bộ nhớ làm
 * việc, không phải kho lưu trữ vô hạn; 200.000 ký tự ≈ 200 mục ở
 * trần nội dung — đủ cho một dự án. Chủ dọn kho bằng lệnh
 * `memory remove <id>` (cải tiến 32): việc GHI vẫn chỉ-ghi-thêm,
 * còn xoá là hành động tường minh của chủ qua CLI, có ghi nhật
 * ký memory.removed để truy vết. Từ cải tiến 44 đây là GIÁ TRỊ
 * MẶC ĐỊNH của khoá cấu hình PolicyConfig.memoryWriteMaxStoreChars
 * (như hai hằng số ghi ở trên).
 */
export const MEMORY_STORE_MAX_CHARS = 200_000;

/**
 * Bộ ba trần GHI bộ nhớ — nhân lấy từ PolicyConfig (cải tiến
 * 44); planMemoryWrites / describeMemorySkipReason vắng tham
 * số này thì dùng DEFAULT_MEMORY_WRITE_CAPS (đúng ba hằng số
 * cũ), nên đường gọi không truyền trần thì hành vi không đổi
 * một byte.
 */
export interface MemoryWriteCaps {
  /** Số mục tối đa ghi trong một lần chạy (MEMORY_MAX_WRITES_PER_RUN). */
  maxEntriesPerRun: number;
  /** Độ dài nội dung tối đa của một mục khi ghi (MEMORY_ENTRY_MAX_CHARS). */
  maxEntryChars: number;
  /** Tổng dung lượng kho tối đa, tính bằng ký tự chủ đề + nội dung (MEMORY_STORE_MAX_CHARS). */
  maxStoreChars: number;
}

/** Bộ ba trần ghi MẶC ĐỊNH — đúng ba hằng số gốc của cải tiến 28. */
export const DEFAULT_MEMORY_WRITE_CAPS: MemoryWriteCaps = {
  maxEntriesPerRun: MEMORY_MAX_WRITES_PER_RUN,
  maxEntryChars: MEMORY_ENTRY_MAX_CHARS,
  maxStoreChars: MEMORY_STORE_MAX_CHARS,
};

/**
 * ĐỊNH DANH ỔN ĐỊNH của một mục nhớ (cải tiến 32): 16 ký tự hex
 * thường, suy THUẦN từ bốn trường của mục (at + source + topic +
 * content) bằng FNV-1a 64-bit — cùng họ bộ sinh id với vết/span
 * của tracing (domain/tracing.ts), nhưng cài riêng ở đây để hai
 * module domain không lệ thuộc nhau. Id KHÔNG được lưu trong
 * file kho: nó là hàm của chính mục, nên mục ghi từ bản #28
 * (chưa từng có khái niệm id) tự có id ngay khi đọc, định dạng
 * entries.jsonl không đổi một byte, và id của một mục không đổi
 * khi các mục KHÁC bị xoá hay kho được ghi lại. Hai mục trùng
 * hệt cả bốn trường vốn đã bị trần "duplicate" của
 * planMemoryWrites từ chối khi ghi, nên trong kho thực tế mỗi
 * id chỉ đúng một mục. Đây là định danh để CHỈ ĐỊCH DANH (lệnh
 * `memory list` hiện kèm, `memory remove` nhận), không phải
 * băm mật mã và không phải bí mật.
 */
export function memoryEntryId(entry: MemoryEntry): string {
  const seed = `${entry.at}\n${entry.source}\n${entry.topic}\n${entry.content}`;
  let hash = 0xcbf29ce484222325n;
  for (let i = 0; i < seed.length; i += 1) {
    hash ^= BigInt(seed.charCodeAt(i));
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return hash.toString(16).padStart(16, "0");
}

/**
 * Trần ký tự nội dung MỖI mục khi tiêm vào prompt (mục dài hơn bị
 * cắt kèm ghi chú trong prompt). Từ cải tiến 31 đây là GIÁ TRỊ
 * MẶC ĐỊNH của khoá cấu hình PolicyConfig.memoryPerEntryChars —
 * nhân truyền giá trị cấu hình vào buildMemoryContext, và
 * defaultPolicyConfig mang đúng hằng số này.
 */
export const AGENT_MEMORY_PER_ENTRY_CHARS = 1_000;

/**
 * Trần ký tự TỔNG các nội dung được tiêm vào một prompt — prompt
 * không phình vô hạn theo kích thước kho. Từ cải tiến 31 đây là
 * GIÁ TRỊ MẶC ĐỊNH của khoá cấu hình PolicyConfig.memoryTotalChars
 * (như AGENT_MEMORY_PER_ENTRY_CHARS ở trên).
 */
export const AGENT_MEMORY_TOTAL_CHARS = 4_000;

/**
 * Cặp trần TIÊM bộ nhớ (ký tự) — nhân lấy từ PolicyConfig (cải
 * tiến 31); buildMemoryContext vắng tham số này thì dùng hai
 * hằng số mặc định ở trên. Các trần GHI có bộ ba riêng
 * (MemoryWriteCaps, cải tiến 44), không nằm trong cặp này.
 */
export interface MemoryContextCaps {
  perEntryChars: number;
  totalChars: number;
}

/** Độ dài theo BYTE UTF-8 — cùng đơn vị với thống kê byte của bộ lọc đầu ra và ngữ cảnh phụ thuộc. */
function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

/**
 * Tách văn bản thành tập TỪ KHOÁ để khớp liên quan: viết thường,
 * tách tại mọi ký tự không phải chữ/số (theo Unicode — tiếng Việt
 * giữ nguyên dấu), chỉ giữ từ có từ 3 ký tự trở lên (từ ngắn hơn
 * phần lớn là từ nối/từ đệm ở cả tiếng Anh lẫn tiếng Việt, khớp
 * chúng chỉ gây nhiễu). Đây là khớp từ khoá ĐƠN GIẢN có chủ đích
 * — không nhúng vector, không chấm điểm ngữ nghĩa; giới hạn này
 * ghi rõ ở README.
 */
export function tokenizeForMatch(text: string): Set<string> {
  const tokens = new Set<string>();
  for (const raw of text.toLowerCase().split(/[^\p{L}\p{N}]+/u)) {
    if (raw.length >= 3) {
      tokens.add(raw);
    }
  }
  return tokens;
}

/**
 * Điểm liên quan của một mục nhớ với prompt: số TỪ KHOÁ KHÁC NHAU
 * của prompt xuất hiện trong (chủ đề + nội dung) của mục. 0 = không
 * liên quan — mục không được tiêm.
 */
export function scoreMemoryEntry(
  entry: MemoryEntry,
  promptTokens: ReadonlySet<string>,
): number {
  if (promptTokens.size === 0) {
    return 0;
  }
  const entryTokens = tokenizeForMatch(`${entry.topic} ${entry.content}`);
  let score = 0;
  for (const token of promptTokens) {
    if (entryTokens.has(token)) {
      score += 1;
    }
  }
  return score;
}

/** Một mục nhớ đã được chọn để tiêm: mục nào, bao nhiêu byte nội dung đã tiêm, có bị cắt không. */
export interface MemoryContextPart {
  topic: string;
  /** Nguồn của mục (id việc đã ghi, hoặc "cli") — ghi vào sự kiện nhật ký để truy vết. */
  source: string;
  /** Số byte UTF-8 của phần nội dung đã tiêm (sau khi cắt). */
  bytes: number;
  /** true = nội dung dài hơn trần mỗi mục nên đã bị cắt (prompt có dòng ghi chú ở mục đó). */
  truncated: boolean;
}

/** Kết quả dựng khối bộ nhớ tiêm vào prompt của một việc agent. */
export interface MemoryContext {
  /**
   * KHỐI văn bản đính kèm (chưa gồm prompt gốc): nhân nối khối
   * này vào SAU prompt hiệu lực của lần chạy (sau khối ngữ cảnh
   * phụ thuộc nếu có). Hồ sơ việc vẫn giữ prompt gốc.
   */
  block: string;
  /** Tổng số byte nội dung đã tiêm (sau cắt) — con số ghi vào sự kiện job.memory.injected và sổ công sức. */
  injectedBytes: number;
  /** Chi tiết từng mục đã tiêm (theo thứ tự đã chọn: liên quan nhất trước). */
  parts: MemoryContextPart[];
  /** Số mục CÓ liên quan nhưng bị bỏ qua vì tổng các mục trước đã chạm trần tổng. */
  omitted: number;
}

/**
 * Dựng KHỐI BỘ NHỚ cho một việc agent sắp chạy: chọn các mục nhớ
 * liên quan với PROMPT GỐC của việc (khớp từ khoá — xem
 * scoreMemoryEntry), xếp mục liên quan nhất trước (điểm bằng nhau
 * thì mục MỚI hơn trước — tri thức mới thắng tri thức cũ), rồi áp
 * trần mỗi mục và trần tổng lên phần NỘI DUNG được tiêm (khung
 * phân mục và dòng ghi chú không tính vào trần — cùng kỷ luật
 * cải tiến 25). Hai trần lấy từ tham số `caps` (nhân truyền từ
 * PolicyConfig, cải tiến 31), vắng tham số thì là hai hằng số
 * mặc định AGENT_MEMORY_PER_ENTRY_CHARS / AGENT_MEMORY_TOTAL_CHARS;
 * ghi chú bỏ qua ở cuối khối nêu đúng trần tổng HIỆU LỰC đã áp.
 * Trả null khi không mục nào liên quan → nơi gọi giữ nguyên
 * prompt, hành vi y như khi kho trống.
 */
export function buildMemoryContext(
  job: Job,
  entries: readonly MemoryEntry[],
  caps: MemoryContextCaps = {
    perEntryChars: AGENT_MEMORY_PER_ENTRY_CHARS,
    totalChars: AGENT_MEMORY_TOTAL_CHARS,
  },
): MemoryContext | null {
  const promptTokens = tokenizeForMatch(job.commandLine);
  if (promptTokens.size === 0) {
    return null;
  }
  const scored = entries
    .map((entry) => ({ entry, score: scoreMemoryEntry(entry, promptTokens) }))
    .filter((candidate) => candidate.score > 0)
    .sort((a, b) => {
      if (a.score !== b.score) {
        return b.score - a.score;
      }
      // Mốc ISO so sánh từ điển = so sánh thời gian: mục mới hơn trước.
      return a.entry.at < b.entry.at ? 1 : a.entry.at > b.entry.at ? -1 : 0;
    });
  if (scored.length === 0) {
    return null;
  }
  const sections: string[] = [];
  const parts: MemoryContextPart[] = [];
  let omitted = 0;
  let usedChars = 0;
  for (const { entry } of scored) {
    const remaining = caps.totalChars - usedChars;
    if (remaining <= 0) {
      omitted += 1;
      continue;
    }
    const cap = Math.min(caps.perEntryChars, remaining);
    const truncated = entry.content.length > cap;
    const text = truncated ? entry.content.slice(0, cap) : entry.content;
    usedChars += text.length;
    parts.push({
      topic: entry.topic,
      source: entry.source,
      bytes: utf8ByteLength(text),
      truncated,
    });
    sections.push(
      `[Chủ đề "${entry.topic}" — ghi bởi ${entry.source}, lúc ${entry.at}]\n${text}` +
        (truncated
          ? "\n[ai-os: mục nhớ này đã bị cắt bớt cho vừa trần ngữ cảnh — bản đầy đủ nằm trong kho nhớ (lệnh memory list).]"
          : ""),
    );
  }
  if (parts.length === 0) {
    return null;
  }
  if (omitted > 0) {
    sections.push(
      `[ai-os: còn ${omitted} mục nhớ nữa có liên quan nhưng không được đính kèm — đã chạm trần tổng bộ nhớ ${caps.totalChars} ký tự.]`,
    );
  }
  return {
    block:
      "--- Bộ nhớ dự án: tri thức các lần chạy trước để lại (ai-os tự đính kèm) ---\n" +
      sections.join("\n\n") +
      "\n--- Hết bộ nhớ dự án ---",
    injectedBytes: parts.reduce((sum, part) => sum + part.bytes, 0),
    parts,
    omitted,
  };
}

/** Một dòng AIOS-MEMORY: đã trích từ đầu ra — CHƯA qua trần ghi, CHƯA có nguồn/thời gian. */
export interface MemoryWriteCandidate {
  topic: string;
  content: string;
}

/**
 * Trích các ĐỀ XUẤT GHI NHỚ từ đầu ra THÔ của một lần chạy agent:
 * mỗi dòng (cho phép khoảng trắng dẫn đầu) bắt đầu bằng tiền tố
 * `AIOS-MEMORY:` và có dạng `<chủ đề> | <nội dung>` (tách ở dấu
 * " | " ĐẦU TIÊN — nội dung được chứa thêm dấu | về sau) với cả
 * hai phía đều khác rỗng sau khi cắt khoảng trắng. Dòng mang tiền
 * tố mà sai dạng (thiếu dấu tách, một phía rỗng) bị BỎ QUA lặng
 * lẽ: đầu ra của agent là văn bản tự do, một dòng dở dang không
 * phải lỗi của hệ thống; và không có dòng đánh dấu nào thì kết
 * quả là mảng rỗng — không ghi gì cả.
 */
export function extractMemoryWrites(output: string): MemoryWriteCandidate[] {
  const candidates: MemoryWriteCandidate[] = [];
  for (const rawLine of output.split("\n")) {
    const line = rawLine.trimStart();
    if (!line.startsWith(MEMORY_MARKER_PREFIX)) {
      continue;
    }
    const rest = line.slice(MEMORY_MARKER_PREFIX.length);
    const separator = rest.indexOf(" | ");
    if (separator < 0) {
      continue;
    }
    const topic = rest.slice(0, separator).trim();
    const content = rest.slice(separator + 3).trim();
    if (topic === "" || content === "") {
      continue;
    }
    candidates.push({ topic, content });
  }
  return candidates;
}

/** Lý do một đề xuất ghi nhớ bị bỏ qua khi lập kế hoạch ghi. */
export type MemoryWriteSkipReason =
  /** Nội dung dài hơn trần ghi mỗi mục hiệu lực (mặc định MEMORY_ENTRY_MAX_CHARS). */
  | "content-too-long"
  /** Lần chạy này đã ghi đủ trần số mục mỗi lần chạy hiệu lực (mặc định MEMORY_MAX_WRITES_PER_RUN). */
  | "per-run-limit"
  /** Kho đã có đúng mục này (cùng chủ đề + cùng nội dung) — ghi lại là nhân đôi rác. */
  | "duplicate"
  /** Kho đã chạm trần tổng dung lượng hiệu lực (mặc định MEMORY_STORE_MAX_CHARS). */
  | "store-full";

/** Một đề xuất bị bỏ qua, kèm lý do — nguyên liệu cho sự kiện nhật ký job.memory.skipped. */
export interface MemoryWriteSkip {
  candidate: MemoryWriteCandidate;
  reason: MemoryWriteSkipReason;
}

/** Kết quả lập kế hoạch ghi: các mục SẼ ghi (đã đóng dấu nguồn + thời gian) và các mục bị bỏ qua. */
export interface MemoryWritePlan {
  toWrite: MemoryEntry[];
  skipped: MemoryWriteSkip[];
}

/** Dung lượng một mục tính vào trần tổng kho: chủ đề + nội dung (ký tự). */
function entrySizeChars(entry: MemoryEntry): number {
  return entry.topic.length + entry.content.length;
}

/**
 * Lập KẾ HOẠCH GHI cho một mẻ đề xuất (từ một lần chạy agent,
 * hoặc một lần chủ gọi `memory add` với đúng một đề xuất): áp
 * lần lượt các trần — nội dung quá dài → bỏ; trùng hệt một mục
 * đã có (hoặc một mục đã nhận ghi trong cùng mẻ) → bỏ; quá số
 * mục mỗi lần chạy → bỏ; kho đầy → bỏ. Chủ đề dài hơn trần chủ
 * đề bị CẮT về trần (chủ đề là nhãn — cắt nhãn không hỏng sự
 * thật, khác nội dung). Các dòng được xét theo đúng thứ tự xuất
 * hiện; dòng bị bỏ qua (bất kỳ lý do nào) KHÔNG tính vào suất
 * mỗi-lần-chạy — chỉ mục THẬT SỰ ghi mới tính, nên một dòng rác
 * ở đầu mẻ không ăn mất suất của các dòng tốt phía sau. Ba trần
 * ghi lấy từ tham số `caps` (nhân truyền từ PolicyConfig, cải
 * tiến 44), vắng tham số thì là DEFAULT_MEMORY_WRITE_CAPS —
 * đúng ba hằng số gốc của cải tiến 28.
 */
export function planMemoryWrites(
  existing: readonly MemoryEntry[],
  candidates: readonly MemoryWriteCandidate[],
  source: string,
  at: string,
  caps: MemoryWriteCaps = DEFAULT_MEMORY_WRITE_CAPS,
): MemoryWritePlan {
  const toWrite: MemoryEntry[] = [];
  const skipped: MemoryWriteSkip[] = [];
  const seen = new Set(
    existing.map((entry) => `${entry.topic}\n${entry.content}`),
  );
  let storeChars = existing.reduce(
    (sum, entry) => sum + entrySizeChars(entry),
    0,
  );
  for (const candidate of candidates) {
    const topic =
      candidate.topic.length > MEMORY_TOPIC_MAX_CHARS
        ? candidate.topic.slice(0, MEMORY_TOPIC_MAX_CHARS)
        : candidate.topic;
    if (candidate.content.length > caps.maxEntryChars) {
      skipped.push({ candidate, reason: "content-too-long" });
      continue;
    }
    const key = `${topic}\n${candidate.content}`;
    if (seen.has(key)) {
      skipped.push({ candidate, reason: "duplicate" });
      continue;
    }
    if (toWrite.length >= caps.maxEntriesPerRun) {
      skipped.push({ candidate, reason: "per-run-limit" });
      continue;
    }
    const entry: MemoryEntry = {
      topic,
      content: candidate.content,
      source,
      at,
    };
    if (storeChars + entrySizeChars(entry) > caps.maxStoreChars) {
      skipped.push({ candidate, reason: "store-full" });
      continue;
    }
    seen.add(key);
    storeChars += entrySizeChars(entry);
    toWrite.push(entry);
  }
  return { toWrite, skipped };
}

/**
 * Câu mô tả ngắn một lý do bỏ qua — dùng chung cho nhật ký nhân
 * và thông báo CLI. Các con số trong câu là TRẦN HIỆU LỰC đã
 * áp (tham số `caps`, nhân truyền từ PolicyConfig — cải tiến
 * 44): vắng tham số thì là ba hằng số mặc định, câu chữ y hệt
 * trước cải tiến 44.
 */
export function describeMemorySkipReason(
  reason: MemoryWriteSkipReason,
  caps: MemoryWriteCaps = DEFAULT_MEMORY_WRITE_CAPS,
): string {
  switch (reason) {
    case "content-too-long":
      return `nội dung dài hơn trần ${caps.maxEntryChars} ký tự`;
    case "per-run-limit":
      return `quá trần ${caps.maxEntriesPerRun} mục mỗi lần chạy`;
    case "duplicate":
      return "trùng hệt một mục đã có trong kho";
    case "store-full":
      return `kho đã chạm trần ${caps.maxStoreChars} ký tự`;
  }
}
