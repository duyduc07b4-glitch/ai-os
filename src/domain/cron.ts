// Lịch CRON đầy đủ — biểu thức 5 trường chuẩn (phút giờ ngày-trong-tháng
// tháng ngày-trong-tuần) cho việc định kỳ, bên cạnh các lịch tường rút
// gọn --daily/--weekly/--monthly của domain/wallclock.ts. Ngữ nghĩa
// khớp cron 5 trường chuẩn — và khớp bản cài của cron-forge, công cụ
// cron riêng của cùng nhà máy — ở các điểm sau:
// - Mỗi trường là danh sách (dấu phẩy) các mục: "*" (mọi giá trị),
//   một giá trị "a", một khoảng "a-b"; mỗi mục có thể kèm bước "/n"
//   ("*/15", "9-17/2"); dạng "a/n" hiểu là "a-<max>/n" như cron chuẩn.
// - Tháng và thứ nhận TÊN viết tắt tiếng Anh (jan…dec, sun…sat, không
//   phân biệt hoa thường; khớp cả tiền tố như cron-forge: "sept" đọc
//   là sep). Thứ 0 và 7 đều là Chủ nhật (7 được chuẩn hoá về 0).
// - QUY TẮC OR KINH ĐIỂN: khi CẢ ngày-trong-tháng VÀ ngày-trong-tuần
//   đều BỊ GIỚI HẠN (không phải "*"), một ngày khớp khi MỘT TRONG HAI
//   khớp — không phải cả hai. Đây là hành vi cron gốc hay gây bất ngờ
//   nhất nên ghi rõ ở đây và ở README: "0 0 15 * 1" chạy vào ngày 15
//   VÀ vào mọi Thứ hai. Một trường được coi là "không giới hạn" khi
//   nó chứa mục "*" trần và không dùng bước ở đâu trong trường —
//   "*/2" vì thế là BỊ GIỚI HẠN (đúng như cron-forge), dù nó bắt đầu
//   bằng dấu sao.
// - KHÔNG hỗ trợ: trường giây (6 trường bị từ chối rõ ràng), macro
//   "@daily"/"@hourly"… (từ chối rõ ràng — ai-os đã có --daily và các
//   lịch rút gọn cho các nhu cầu đó), ký tự đặc biệt L/W/#/? của các
//   bản cron mở rộng (Quartz…) — gặp là lỗi đọc rõ ràng.
//
// GIỜ TƯỜNG: như mọi lịch tường của ai-os, biểu thức được hiểu theo
// MÚI GIỜ CỦA TIẾN TRÌNH (xem domain/wallclock.ts): các trường khớp
// với giờ ĐỊA PHƯƠNG, mốc lưu trong hồ sơ việc vẫn là ISO/UTC. Giờ địa
// phương rơi vào KHOẢNG TRỐNG đổi giờ mùa (giờ không tồn tại) được
// dịch qua cùng phép đổi giờ-tường→UTC của wallclock.ts — thực tế là
// xê dịch sang giờ hợp lệ gần đó; giờ bị TRÙNG (mùa thu quay lại) chỉ
// chạy ở lần xuất hiện mà phép đổi chọn. Không có giây trong biểu
// thức: ứng viên luôn ở giây 0 của phút khớp.
//
// Module này thuần domain: chỉ dùng Intl/Date qua các hàm dùng chung
// của wallclock.ts, nhận "bây giờ" từ ngoài vào — test điều khiển
// được hoàn toàn bằng đồng hồ giả.

import {
  shiftDate,
  wallTimeToUtcMs,
  weekdayOfDate,
  zonedParts,
} from "./wallclock.js";

/** Một lịch cron đã đọc xong: các tập giá trị khớp của 5 trường. */
export interface CronSchedule {
  /** Biểu thức ĐÃ CHUẨN HOÁ (cắt khoảng trắng, gộp khoảng trắng thừa thành một dấu cách) — dạng được lưu vào hồ sơ việc. */
  expression: string;
  /** Các phút khớp (0–59), tăng dần. */
  minutes: number[];
  /** Các giờ khớp (0–23), tăng dần. */
  hours: number[];
  /** Các ngày-trong-tháng khớp (1–31), tăng dần. */
  daysOfMonth: number[];
  /** Các tháng khớp (1–12), tăng dần. */
  months: number[];
  /** Các thứ khớp (0–6, 0 = Chủ nhật — số 7 đã chuẩn hoá về 0), tăng dần. */
  daysOfWeek: number[];
  /**
   * true = trường ngày-trong-tháng BỊ GIỚI HẠN (không phải "*" trần
   * không bước) — nửa dữ kiện của quy tắc OR kinh điển (xem đầu file).
   */
  domRestricted: boolean;
  /** true = trường ngày-trong-tuần BỊ GIỚI HẠN — nửa còn lại của quy tắc OR. */
  dowRestricted: boolean;
}

interface CronFieldSpec {
  /** Tên trường trong thông báo lỗi (tiếng Việt). */
  label: string;
  min: number;
  max: number;
  /** Tên viết tắt (chỉ số 0 ứng với giá trị min) — tháng và thứ; null = chỉ số. */
  names: readonly string[] | null;
}

const MONTH_NAMES = [
  "jan",
  "feb",
  "mar",
  "apr",
  "may",
  "jun",
  "jul",
  "aug",
  "sep",
  "oct",
  "nov",
  "dec",
] as const;

const DOW_NAMES = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;

const CRON_FIELDS: readonly CronFieldSpec[] = [
  { label: "phút", min: 0, max: 59, names: null },
  { label: "giờ", min: 0, max: 23, names: null },
  { label: "ngày-trong-tháng", min: 1, max: 31, names: null },
  { label: "tháng", min: 1, max: 12, names: MONTH_NAMES },
  { label: "ngày-trong-tuần", min: 0, max: 7, names: DOW_NAMES },
];

/** Tiền tố chung của mọi lỗi đọc biểu thức — nơi gọi dựa vào đây là đủ, chi tiết nằm sau dấu hai chấm. */
function cronError(detail: string): Error {
  return new Error(`Biểu thức cron không hợp lệ: ${detail}.`);
}

/**
 * Đọc MỘT giá trị trong một trường: số nguyên trong khoảng, hoặc tên
 * viết tắt (tháng/thứ — khớp tên đầy đủ hoặc tiền tố, không phân biệt
 * hoa thường, như cron-forge). Sai thì ném lỗi nêu rõ trường + giá trị.
 */
function parseCronValue(
  token: string,
  spec: CronFieldSpec,
  fieldIndex: number,
): number {
  const where = `trường ${spec.label} (trường ${fieldIndex + 1})`;
  if (spec.names !== null) {
    const lower = token.toLowerCase();
    const byName = spec.names.findIndex(
      (name) => name === lower || name.startsWith(lower),
    );
    if (byName >= 0) {
      return byName + spec.min;
    }
  }
  if (!/^\d+$/.test(token)) {
    throw cronError(
      `${where} — giá trị "${token}" không đọc được (cần số nguyên ${spec.min}–${spec.max}${
        spec.names !== null
          ? ` hoặc tên viết tắt ${spec.names.join("/")}`
          : ""
      })`,
    );
  }
  const value = Number(token);
  if (value < spec.min || value > spec.max) {
    throw cronError(
      `${where} — giá trị ${value} nằm ngoài khoảng cho phép ${spec.min}–${spec.max}`,
    );
  }
  return value;
}

interface ParsedCronField {
  values: number[];
  /** true = trường "không giới hạn" theo định nghĩa ở đầu file ("*" trần, không bước ở đâu cả). */
  isStar: boolean;
}

/**
 * Đọc MỘT trường của biểu thức: danh sách các mục cách nhau dấu phẩy,
 * mỗi mục là "*", "a" hoặc "a-b", có thể kèm "/n". Trả tập giá trị đã
 * sắp xếp + cờ "không giới hạn". Sai ở mục nào thì lỗi nêu đúng mục đó.
 */
function parseCronField(
  raw: string,
  spec: CronFieldSpec,
  fieldIndex: number,
): ParsedCronField {
  const where = `trường ${spec.label} (trường ${fieldIndex + 1})`;
  const values = new Set<number>();
  let sawStar = false;
  let sawStep = false;
  for (const part of raw.split(",")) {
    if (part === "") {
      throw cronError(`${where} — có mục rỗng trong danh sách "${raw}"`);
    }
    let base = part;
    let step = 1;
    const slash = part.indexOf("/");
    if (slash >= 0) {
      base = part.slice(0, slash);
      const stepRaw = part.slice(slash + 1);
      if (base === "") {
        throw cronError(
          `${where} — mục "${part}" thiếu phần trước dấu "/"`,
        );
      }
      if (!/^\d+$/.test(stepRaw) || Number(stepRaw) < 1) {
        throw cronError(
          `${where} — bước "${stepRaw}" trong mục "${part}" không hợp lệ (cần số nguyên ≥ 1)`,
        );
      }
      step = Number(stepRaw);
      sawStep = true;
    }
    let start: number;
    let end: number;
    if (base === "*") {
      sawStar = true;
      start = spec.min;
      end = spec.max;
    } else if (base.includes("-")) {
      const sides = base.split("-");
      if (sides.length !== 2 || sides[0] === "" || sides[1] === "") {
        throw cronError(
          `${where} — khoảng "${base}" không hợp lệ (cần dạng a-b, ví dụ 9-17)`,
        );
      }
      start = parseCronValue(sides[0] as string, spec, fieldIndex);
      end = parseCronValue(sides[1] as string, spec, fieldIndex);
      if (start > end) {
        throw cronError(
          `${where} — khoảng "${base}" bị ngược (đầu lớn hơn cuối)`,
        );
      }
    } else {
      start = parseCronValue(base, spec, fieldIndex);
      // "a/n" trong cron chuẩn = "a-<max>/n"; không có bước thì chỉ mình a.
      end = slash >= 0 ? spec.max : start;
    }
    for (let value = start; value <= end; value += step) {
      values.add(value);
    }
  }
  // Thứ 7 = Chủ nhật, cùng một thứ với 0 — chuẩn hoá về 0.
  if (spec.label === "ngày-trong-tuần" && values.has(7)) {
    values.delete(7);
    values.add(0);
  }
  return {
    values: [...values].sort((a, b) => a - b),
    isStar: sawStar && !sawStep,
  };
}

/**
 * Đọc một biểu thức cron 5 trường thành CronSchedule (đã chuẩn hoá
 * khoảng trắng). Biểu thức sai BỊ TỪ CHỐI NGAY tại đây với lỗi nêu rõ
 * trường nào, mục nào, vì sao — nơi gọi (createJob, CLI) dựa vào đó
 * để chặn ngay lúc tạo việc, không để tới lúc chạy mới vỡ.
 */
export function parseCronExpression(raw: string): CronSchedule {
  const text = raw.trim().replace(/\s+/g, " ");
  if (text === "") {
    throw cronError(
      "biểu thức rỗng (cần đúng 5 trường: phút giờ ngày-trong-tháng tháng ngày-trong-tuần, ví dụ \"*/15 9-17 * * 1-5\")",
    );
  }
  if (text.startsWith("@")) {
    throw cronError(
      `macro "${text}" không được hỗ trợ — hãy viết dạng 5 trường tương đương (ví dụ @daily = "0 0 * * *"), hoặc dùng các lịch rút gọn --daily/--weekly/--monthly`,
    );
  }
  const parts = text.split(" ");
  if (parts.length !== 5) {
    throw cronError(
      parts.length === 6
        ? `đang có 6 trường — cron của ai-os không có trường giây; bỏ trường đầu tiên đi (đang nhận "${text}")`
        : `cần đúng 5 trường (phút giờ ngày-trong-tháng tháng ngày-trong-tuần), đang có ${parts.length} trường trong "${text}"`,
    );
  }
  const parsed = CRON_FIELDS.map((spec, index) =>
    parseCronField(parts[index] as string, spec, index),
  );
  const field = (index: number): ParsedCronField => {
    const parsedField = parsed[index];
    if (!parsedField) {
      // Không tới được: parts.length đã chốt là 5 = số trường.
      throw cronError("thiếu trường sau khi đọc");
    }
    return parsedField;
  };
  return {
    expression: text,
    minutes: field(0).values,
    hours: field(1).values,
    daysOfMonth: field(2).values,
    months: field(3).values,
    daysOfWeek: field(4).values,
    domRestricted: !field(2).isStar,
    dowRestricted: !field(4).isStar,
  };
}

/** Một ngày ĐỊA PHƯƠNG có khớp phần ngày của lịch không (tháng + quy tắc OR ngày/thứ). */
function cronDayMatches(
  schedule: CronSchedule,
  year: number,
  month: number,
  day: number,
): boolean {
  if (!schedule.months.includes(month)) {
    return false;
  }
  const domMatch = schedule.daysOfMonth.includes(day);
  const dowMatch = schedule.daysOfWeek.includes(
    weekdayOfDate(year, month, day),
  );
  if (schedule.domRestricted && schedule.dowRestricted) {
    // Quy tắc OR kinh điển: cả hai cùng bị giới hạn thì khớp MỘT
    // TRONG HAI là đủ (xem đầu file).
    return domMatch || dowMatch;
  }
  if (schedule.domRestricted) {
    return domMatch;
  }
  if (schedule.dowRestricted) {
    return dowMatch;
  }
  return true;
}

/**
 * Trần quét ngày khi tìm lần chạy kế tiếp: 10 năm (kèm năm nhuận).
 * Trường hợp xa nhất còn có thật là "29/2" quanh năm thế kỷ không
 * nhuận (sau 29/2/2096 phải đợi tới 29/2/2104 — gần 8 năm); quét hết
 * 10 năm mà không gặp thì biểu thức không bao giờ khớp (ví dụ ngày
 * 31 tháng 2) và hàm ném lỗi rõ ràng thay vì treo.
 */
const MAX_SCAN_DAYS = 3662;

/**
 * Lần chạy kế tiếp của lịch CRON `expression` tính từ mốc `nowIso`,
 * theo `timeZone` — trả về mốc ISO (UTC). Ý nghĩa atOrAfter /
 * strictlyAfter giống hệt các hàm next*Occurrence của wallclock.ts:
 * mặc định lấy ứng viên đúng bằng now; "sau tuyệt đối" (nhân dùng khi
 * xếp lịch lại sau một lần chạy xong) thì ứng viên đúng bằng now cũng
 * bị bỏ qua, để việc không tự kích hoạt lại chính nó trong cùng phút.
 *
 * Thuật toán: quét từng NGÀY ĐỊA PHƯƠNG từ hôm nay (theo múi giờ của
 * tiến trình) — ngày nào khớp phần ngày thì thử các cặp giờ/phút khớp
 * theo thứ tự tăng dần, dịch sang UTC bằng phép đổi của wallclock.ts;
 * ứng viên đầu tiên thoả mốc so sánh là đáp án. Ngày 31 ở tháng 2 đơn
 * giản là không bao giờ xuất hiện trong vòng quét ngày thật, nên các
 * tháng thiếu ngày hẹn tự bị bỏ qua như lịch --monthly.
 */
export function nextCronOccurrence(
  nowIso: string,
  expression: string,
  timeZone: string,
  options: { strictlyAfter?: boolean } = {},
): string {
  const schedule = parseCronExpression(expression);
  const nowMs = Date.parse(nowIso);
  if (!Number.isFinite(nowMs)) {
    throw new Error(`Mốc thời gian không hợp lệ: "${nowIso}".`);
  }
  const start = zonedParts(nowMs, timeZone);
  for (let offset = 0; offset <= MAX_SCAN_DAYS; offset += 1) {
    const date = shiftDate(start.year, start.month, start.day, offset);
    if (!cronDayMatches(schedule, date.year, date.month, date.day)) {
      continue;
    }
    for (const hour of schedule.hours) {
      for (const minute of schedule.minutes) {
        const candidate = wallTimeToUtcMs(
          date.year,
          date.month,
          date.day,
          { hour, minute },
          timeZone,
        );
        const passed = options.strictlyAfter
          ? candidate <= nowMs
          : candidate < nowMs;
        if (!passed) {
          return new Date(candidate).toISOString();
        }
      }
    }
  }
  throw new Error(
    `Không tìm được lần chạy kế tiếp cho biểu thức cron "${schedule.expression}" trong 10 năm tới — biểu thức có thể không bao giờ khớp (ví dụ ngày 31 của tháng 2).`,
  );
}
