// Lịch theo GIỜ TƯỜNG (wall-clock) — tính "lần chạy kế tiếp" cho các
// việc hẹn theo mốc giờ cụ thể trên đồng hồ treo tường, khác với việc
// định kỳ theo KHOẢNG thời gian (mỗi N giây — xem Job.everyMs):
// - Việc MỘT LẦN theo giờ tường mang mốc đích ISO (Job.runAt); nhân chỉ
//   cần so mốc đó với "bây giờ" qua trường nextRunAt như mọi lịch khác.
// - Việc HẰNG NGÀY mang một giờ "HH:MM" (Job.dailyAt); lần chạy kế tiếp
//   là lần mốc HH:MM đó xuất hiện tiếp theo trên đồng hồ địa phương —
//   hôm nay nếu chưa qua, ngày mai nếu đã qua (và sau mỗi lần chạy xong,
//   nhân tính tiếp bằng chế độ "sau tuyệt đối" để không chạy trùng).
// - Việc HẰNG TUẦN mang một thứ trong tuần + giờ "HH:MM" (Job.weeklyDay
//   + Job.weeklyAt); lần chạy kế tiếp là lần thứ đó kèm giờ đó xuất hiện
//   tiếp theo — tuần này nếu chưa tới, tuần sau nếu đã qua.
// - Việc HẰNG THÁNG mang một ngày trong tháng + giờ "HH:MM"
//   (Job.monthlyDay + Job.monthlyAt); tháng nào KHÔNG có ngày đó (ngày
//   31 ở tháng 2 chẳng hạn) thì BỎ QUA tháng đó hẳn — không chạy bù,
//   không kẹp về ngày cuối tháng (hành vi đã chọn, ghi ở README).
//
// QUY TẮC MÚI GIỜ (ghi rõ để không ai phải đoán): giờ tường luôn tính
// theo MÚI GIỜ CỦA TIẾN TRÌNH ai-os — biến môi trường TZ nếu có đặt,
// không thì múi giờ hệ thống của máy (điểm lắp ráp main.ts tự dò và
// truyền vào nhân; nhân luôn truyền cùng một múi giờ xuống đây). Mọi mốc
// lưu trong hồ sơ việc vẫn là ISO/UTC; "HH:MM" chỉ là cách người dùng
// hẹn, được dịch sang mốc ISO ngay khi nạp việc và sau mỗi lần chạy.
//
// Module này thuần domain: chỉ dùng Intl/Date của nền tảng, không chạm
// hạ tầng, và nhận "bây giờ" từ ngoài vào — test điều khiển được hoàn
// toàn bằng đồng hồ giả.

/** Một giờ tường trong ngày: giờ 0–23, phút 0–59. */
export interface DailyTime {
  hour: number;
  minute: number;
}

const DAILY_TIME_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/;

/**
 * Đọc chuỗi "HH:MM" (đúng hai chữ số mỗi phần, 00:00–23:59) thành giờ
 * tường; sai dạng thì trả null — nơi gọi chịu trách nhiệm báo lỗi rõ.
 */
export function parseDailyTime(raw: string): DailyTime | null {
  const match = DAILY_TIME_PATTERN.exec(raw.trim());
  if (!match) {
    return null;
  }
  return { hour: Number(match[1]), minute: Number(match[2]) };
}

/** Viết giờ tường lại thành "HH:MM" chuẩn (đệm 0) để hiển thị/lưu trữ. */
export function formatDailyTime(time: DailyTime): string {
  const hh = String(time.hour).padStart(2, "0");
  const mm = String(time.minute).padStart(2, "0");
  return `${hh}:${mm}`;
}

// --- Thứ trong tuần (cho lịch hằng tuần). ---
// Quy ước số: 0 = Chủ nhật, 1 = Thứ hai, …, 6 = Thứ bảy — đúng quy ước
// của Date.getDay()/getUTCDay() để không phải dịch qua lại ở đâu cả.

/** Tên viết tắt chuẩn của các thứ, theo chỉ số 0 = Chủ nhật … 6 = Thứ bảy. */
export const WEEKDAY_NAMES = [
  "sun",
  "mon",
  "tue",
  "wed",
  "thu",
  "fri",
  "sat",
] as const;

/**
 * Đọc một thứ trong tuần từ dạng chữ ("mon"…"sun", không phân biệt hoa
 * thường) hoặc dạng số ("0"…"6", 0 = Chủ nhật); sai thì trả null — nơi
 * gọi chịu trách nhiệm báo lỗi rõ.
 */
export function parseWeekday(raw: string): number | null {
  const text = raw.trim().toLowerCase();
  const byName = (WEEKDAY_NAMES as readonly string[]).indexOf(text);
  if (byName >= 0) {
    return byName;
  }
  if (/^[0-6]$/.test(text)) {
    return Number(text);
  }
  return null;
}

/** Viết chỉ số thứ (0–6) lại thành tên chuẩn "mon"…"sun" để hiển thị/lưu trữ. */
export function formatWeekday(weekday: number): string {
  return WEEKDAY_NAMES[weekday] ?? "?";
}

// --- Dịch qua lại giữa "giờ treo tường trong một múi giờ" và mốc UTC. ---
// Intl chỉ cho đọc "mốc UTC này là mấy giờ ở múi X"; muốn biết "9 giờ
// sáng ở múi X là mốc UTC nào" phải đoán rồi hiệu chỉnh theo độ lệch
// của múi tại chính mốc đó (lặp vài vòng cho tới khi đứng yên — qua các
// biên đổi giờ mùa cũng hội tụ vì độ lệch chỉ nhảy tối đa một lần).

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let formatter = formatterCache.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    formatterCache.set(timeZone, formatter);
  }
  return formatter;
}

interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

/**
 * Mốc UTC này đang là ngày/giờ nào trên đồng hồ của `timeZone`.
 * Xuất ra cho domain/cron.ts dùng chung — bộ tính lịch cron cũng quét
 * theo ngày/giờ ĐỊA PHƯƠNG như các lịch tường ở đây.
 */
export function zonedParts(utcMs: number, timeZone: string): ZonedParts {
  const parts = formatterFor(timeZone).formatToParts(new Date(utcMs));
  const byType = new Map(parts.map((part) => [part.type, part.value]));
  return {
    year: Number(byType.get("year")),
    month: Number(byType.get("month")),
    day: Number(byType.get("day")),
    // hourCycle "h23" cho giờ 0–23; phòng xa trường hợp nền tảng trả "24".
    hour: Number(byType.get("hour")) % 24,
    minute: Number(byType.get("minute")),
    second: Number(byType.get("second")),
  };
}

/** Độ lệch (giờ địa phương − UTC, mili-giây) của `timeZone` tại một mốc UTC. */
function zoneOffsetMs(utcMs: number, timeZone: string): number {
  const parts = zonedParts(utcMs, timeZone);
  const wallAsUtc = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second,
  );
  return wallAsUtc - Math.floor(utcMs / 1000) * 1000;
}

/**
 * Mốc UTC tương ứng với một giờ treo tường (năm/tháng/ngày/giờ/phút,
 * giây = 0) trong `timeZone`. Ngày tháng truyền vào là ngày ĐỊA PHƯƠNG
 * (cho phép tràn — Date.UTC tự chuẩn hoá, ví dụ ngày 32 của tháng 12
 * thành ngày 1 của tháng 1 năm sau). Xuất ra cho domain/cron.ts dùng
 * chung (mọi ứng viên giờ-phút của lịch cron đều dịch qua đây).
 */
export function wallTimeToUtcMs(
  year: number,
  month: number,
  day: number,
  time: DailyTime,
  timeZone: string,
): number {
  const wallAsUtc = Date.UTC(year, month - 1, day, time.hour, time.minute, 0);
  let utcMs = wallAsUtc;
  for (let i = 0; i < 3; i += 1) {
    const corrected = wallAsUtc - zoneOffsetMs(utcMs, timeZone);
    if (corrected === utcMs) {
      break;
    }
    utcMs = corrected;
  }
  return utcMs;
}

/**
 * Lần xuất hiện kế tiếp của giờ tường `dailyTime` ("HH:MM") tính từ mốc
 * `nowIso`, theo `timeZone` — trả về mốc ISO (UTC).
 *
 * Mặc định (atOrAfter): mốc hôm nay nếu nó chưa qua (>= now) — việc nạp
 * đúng phút hẹn là tới hẹn ngay. Với `strictlyAfter: true`: mốc phải
 * nằm SAU tuyệt đối mốc tính (mốc hôm nay đúng bằng now cũng bị bỏ qua,
 * sang ngày mai) — nhân dùng chế độ này khi xếp lịch lại sau một lần
 * chạy xong, để việc không tự kích hoạt lại chính nó trong cùng phút hẹn.
 */
export function nextDailyOccurrence(
  nowIso: string,
  dailyTime: string,
  timeZone: string,
  options: { strictlyAfter?: boolean } = {},
): string {
  const time = parseDailyTime(dailyTime);
  if (time === null) {
    throw new Error(
      `Giờ tường hằng ngày không hợp lệ: "${dailyTime}" (cần dạng HH:MM, 00:00–23:59).`,
    );
  }
  const nowMs = Date.parse(nowIso);
  if (!Number.isFinite(nowMs)) {
    throw new Error(`Mốc thời gian không hợp lệ: "${nowIso}".`);
  }
  const today = zonedParts(nowMs, timeZone);
  let candidate = wallTimeToUtcMs(
    today.year,
    today.month,
    today.day,
    time,
    timeZone,
  );
  const passed = options.strictlyAfter
    ? candidate <= nowMs
    : candidate < nowMs;
  if (passed) {
    // Sang ngày mai ĐỊA PHƯƠNG: cộng một ngày trên lịch địa phương
    // (Date.UTC chuẩn hoá tràn tháng/năm), rồi dịch lại sang UTC bằng
    // độ lệch của chính ngày mai — qua biên đổi giờ mùa, giờ tường giữ
    // nguyên, chỉ mốc UTC xê dịch theo độ lệch mới.
    const tomorrow = new Date(
      Date.UTC(today.year, today.month - 1, today.day + 1),
    );
    candidate = wallTimeToUtcMs(
      tomorrow.getUTCFullYear(),
      tomorrow.getUTCMonth() + 1,
      tomorrow.getUTCDate(),
      time,
      timeZone,
    );
  }
  return new Date(candidate).toISOString();
}

/**
 * Thứ trong tuần (0 = Chủ nhật … 6 = Thứ bảy) của một ngày trên LỊCH —
 * thuần lịch, không dính múi giờ. Xuất ra cho domain/cron.ts dùng chung.
 */
export function weekdayOfDate(year: number, month: number, day: number): number {
  return new Date(Date.UTC(year, month - 1, day)).getUTCDay();
}

/**
 * Cộng `deltaDays` ngày vào một ngày lịch (Date.UTC tự chuẩn hoá tràn
 * tháng/năm). Xuất ra cho domain/cron.ts dùng chung (quét ngày địa
 * phương khi tìm lần chạy kế tiếp).
 */
export function shiftDate(
  year: number,
  month: number,
  day: number,
  deltaDays: number,
): { year: number; month: number; day: number } {
  const shifted = new Date(Date.UTC(year, month - 1, day + deltaDays));
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
  };
}

/**
 * Lần xuất hiện kế tiếp của lịch HẰNG TUẦN (`weekday` 0–6, 0 = Chủ nhật,
 * kèm giờ tường `time` dạng "HH:MM") tính từ mốc `nowIso`, theo
 * `timeZone` — trả về mốc ISO (UTC). Ý nghĩa atOrAfter / strictlyAfter
 * giống hệt nextDailyOccurrence: mặc định lấy mốc hôm nay nếu đúng thứ
 * và chưa qua; "sau tuyệt đối" (nhân dùng khi xếp lịch lại sau một lần
 * chạy) thì mốc đúng bằng now cũng bị bỏ qua, sang tuần sau.
 */
export function nextWeeklyOccurrence(
  nowIso: string,
  weekday: number,
  time: string,
  timeZone: string,
  options: { strictlyAfter?: boolean } = {},
): string {
  if (!Number.isInteger(weekday) || weekday < 0 || weekday > 6) {
    throw new Error(
      `Thứ trong tuần không hợp lệ: ${weekday} (cần số nguyên 0–6, 0 = Chủ nhật).`,
    );
  }
  const parsedTime = parseDailyTime(time);
  if (parsedTime === null) {
    throw new Error(
      `Giờ tường hằng tuần không hợp lệ: "${time}" (cần dạng HH:MM, 00:00–23:59).`,
    );
  }
  const nowMs = Date.parse(nowIso);
  if (!Number.isFinite(nowMs)) {
    throw new Error(`Mốc thời gian không hợp lệ: "${nowIso}".`);
  }
  const today = zonedParts(nowMs, timeZone);
  const todayWeekday = weekdayOfDate(today.year, today.month, today.day);
  // Số ngày lịch từ hôm nay tới lần thứ hẹn gần nhất (0 = chính hôm nay).
  const deltaDays = (weekday - todayWeekday + 7) % 7;
  let target = shiftDate(today.year, today.month, today.day, deltaDays);
  let candidate = wallTimeToUtcMs(
    target.year,
    target.month,
    target.day,
    parsedTime,
    timeZone,
  );
  const passed = options.strictlyAfter
    ? candidate <= nowMs
    : candidate < nowMs;
  if (passed) {
    // Đã qua lần hẹn của tuần này: nhảy thẳng +7 ngày lịch — giờ tường
    // giữ nguyên, mốc UTC được dịch lại bằng độ lệch của chính ngày
    // đích (qua biên đổi giờ mùa nằm trong tuần thì tự xê dịch đúng).
    target = shiftDate(target.year, target.month, target.day, 7);
    candidate = wallTimeToUtcMs(
      target.year,
      target.month,
      target.day,
      parsedTime,
      timeZone,
    );
  }
  return new Date(candidate).toISOString();
}

/** Số ngày của một tháng lịch (28–31); tháng 12 + 1 tràn năm được Date.UTC chuẩn hoá. */
function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/**
 * Lần xuất hiện kế tiếp của lịch HẰNG THÁNG (ngày `dayOfMonth` 1–31 kèm
 * giờ tường `time` dạng "HH:MM") tính từ mốc `nowIso`, theo `timeZone`
 * — trả về mốc ISO (UTC).
 *
 * HÀNH VI ĐÃ CHỌN với tháng thiếu ngày: tháng nào không có ngày hẹn
 * (ví dụ ngày 31 ở tháng 2, ngày 30 ở tháng 2) thì BỎ QUA tháng đó hẳn —
 * không chạy bù, không kẹp về ngày cuối tháng; lần chạy kế tiếp là ngày
 * hẹn ở tháng tiếp theo có ngày đó. Ý nghĩa atOrAfter / strictlyAfter
 * giống nextDailyOccurrence.
 */
export function nextMonthlyOccurrence(
  nowIso: string,
  dayOfMonth: number,
  time: string,
  timeZone: string,
  options: { strictlyAfter?: boolean } = {},
): string {
  if (!Number.isInteger(dayOfMonth) || dayOfMonth < 1 || dayOfMonth > 31) {
    throw new Error(
      `Ngày trong tháng không hợp lệ: ${dayOfMonth} (cần số nguyên 1–31).`,
    );
  }
  const parsedTime = parseDailyTime(time);
  if (parsedTime === null) {
    throw new Error(
      `Giờ tường hằng tháng không hợp lệ: "${time}" (cần dạng HH:MM, 00:00–23:59).`,
    );
  }
  const nowMs = Date.parse(nowIso);
  if (!Number.isFinite(nowMs)) {
    throw new Error(`Mốc thời gian không hợp lệ: "${nowIso}".`);
  }
  const start = zonedParts(nowMs, timeZone);
  // Quét tối đa 14 tháng: tháng hiện tại + 13 tháng sau — thừa sức vì
  // tháng dài nhất thiếu ngày hẹn cũng chỉ làm nhảy 1 tháng (tháng 2),
  // và mốc tháng hiện tại đã qua thì tháng kế tiếp luôn là ứng viên.
  for (let offset = 0; offset < 14; offset += 1) {
    const probe = new Date(
      Date.UTC(start.year, start.month - 1 + offset, 1),
    );
    const year = probe.getUTCFullYear();
    const month = probe.getUTCMonth() + 1;
    if (dayOfMonth > daysInMonth(year, month)) {
      // Tháng thiếu ngày hẹn: bỏ qua hẳn (không kẹp, không chạy bù).
      continue;
    }
    const candidate = wallTimeToUtcMs(
      year,
      month,
      dayOfMonth,
      parsedTime,
      timeZone,
    );
    const passed = options.strictlyAfter
      ? candidate <= nowMs
      : candidate < nowMs;
    if (!passed) {
      return new Date(candidate).toISOString();
    }
  }
  // Không tới được trong thực tế (mọi ngày 1–31 đều xuất hiện trong
  // vòng 14 tháng) — ném lỗi thay vì trả mốc bừa nếu giả thiết vỡ.
  throw new Error(
    `Không tìm được lần chạy hằng tháng kế tiếp cho ngày ${dayOfMonth} trong 14 tháng tới.`,
  );
}
