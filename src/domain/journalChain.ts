// Toàn vẹn nhật ký bằng CHUỖI BĂM (hash chain).
// Mỗi mục nhật ký mang một trường `hash` = SHA-256 của (băm của mục ngay
// trước + nội dung của mục này). Nhờ vậy, sửa bất kỳ mục nào ở giữa sẽ làm
// băm của chính mục đó không còn khớp — và mọi mục sau cũng gãy theo —
// nên chỉ cần duyệt lại chuỗi là phát hiện được vị trí bị sửa đầu tiên.
//
// Nhật ký cũ (ghi trước khi có tính năng này) không có trường `hash`:
// các mục đó tạo thành "đoạn chưa được bảo vệ" ở đầu nhật ký. Verify báo
// cáo minh bạch đoạn này (đếm riêng) chứ không coi là lỗi — chuỗi băm bắt
// đầu từ mục có băm đầu tiên, với "băm trước" là hằng số khởi nguyên.
// Nhưng một khi chuỗi đã bắt đầu, mục nào thiếu băm là chuỗi đã gãy.
import type { Hasher, JournalEntry } from "./ports.js";

/** "Băm của mục trước" dùng cho mục có băm đầu tiên trong nhật ký. */
export const GENESIS_PREV_HASH = "ai-os:genesis";

/**
 * Nội dung chuẩn hoá của một mục để đưa vào băm — thứ tự trường cố định.
 *
 * TƯƠNG THÍCH NGƯỢC là bất biến ở đây: mục KHÔNG có sổ công sức
 * (`metrics`) phải cho ra ĐÚNG chuỗi dạng cũ [at, event, jobId, message]
 * — nhật ký đã ghi trước khi có tính năng sổ công sức được kiểm chứng
 * lại bằng đúng chuỗi đó, đổi dạng là verify báo gãy oan cả sổ cũ. Mục
 * CÓ `metrics` (chỉ các sự kiện kết thúc lần chạy) nối thêm một mảng
 * con [durationMs, exitCode, signal, cpuMs, peakMemoryBytes] theo đúng
 * thứ tự này: số đo cũng nằm dưới bảo vệ của chuỗi băm — sửa số đo trong
 * file nhật ký là gãy chuỗi như sửa thông điệp.
 */
export function canonicalEntryContent(entry: JournalEntry): string {
  const base = [entry.at, entry.event, entry.jobId, entry.message];
  if (entry.metrics === undefined) {
    return JSON.stringify(base);
  }
  const m = entry.metrics;
  return JSON.stringify([
    ...base,
    [m.durationMs, m.exitCode, m.signal, m.cpuMs, m.peakMemoryBytes],
  ]);
}

/** Băm của một mục: SHA-256 của (băm mục trước + nội dung mục này). */
export function computeEntryHash(
  hasher: Hasher,
  prevHash: string,
  entry: JournalEntry,
): string {
  return hasher.sha256(`${prevHash}\n${canonicalEntryContent(entry)}`);
}

export interface ChainReport {
  /** Chuỗi băm còn nguyên vẹn (đoạn cũ chưa có băm không tính là lỗi). */
  ok: boolean;
  /** Tổng số mục trong nhật ký. */
  total: number;
  /** Số mục có băm và đã kiểm chứng khớp. */
  protectedCount: number;
  /** Số mục đầu nhật ký chưa có băm (nhật ký cũ, chưa được bảo vệ). */
  unprotectedCount: number;
  /** Vị trí (đếm từ 1) của mục đầu tiên bị sửa/gãy chuỗi; null nếu nguyên vẹn. */
  brokenAt: number | null;
  /** Lý do gãy chuỗi tại brokenAt; null nếu nguyên vẹn. */
  reason: string | null;
}

/**
 * Duyệt toàn bộ nhật ký và kiểm chứng chuỗi băm.
 * Trả báo cáo chỉ rõ vị trí mục đầu tiên bị sửa (nếu có).
 */
export function verifyChain(
  entries: JournalEntry[],
  hasher: Hasher,
): ChainReport {
  let prevHash = GENESIS_PREV_HASH;
  let chainStarted = false;
  let protectedCount = 0;
  let unprotectedCount = 0;

  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (!entry) {
      continue;
    }
    const position = i + 1;
    if (entry.hash === undefined) {
      if (chainStarted) {
        return {
          ok: false,
          total: entries.length,
          protectedCount,
          unprotectedCount,
          brokenAt: position,
          reason:
            "Mục thiếu trường băm dù chuỗi băm đã bắt đầu — băm bị xoá hoặc mục bị chèn thêm.",
        };
      }
      unprotectedCount += 1;
      continue;
    }
    const expected = computeEntryHash(hasher, prevHash, entry);
    if (expected !== entry.hash) {
      return {
        ok: false,
        total: entries.length,
        protectedCount,
        unprotectedCount,
        brokenAt: position,
        reason:
          "Băm lưu trong mục không khớp với băm tính lại từ nội dung và băm của mục trước — nội dung mục này (hoặc mục trước) đã bị sửa.",
      };
    }
    prevHash = entry.hash;
    chainStarted = true;
    protectedCount += 1;
  }

  return {
    ok: true,
    total: entries.length,
    protectedCount,
    unprotectedCount,
    brokenAt: null,
    reason: null,
  };
}
