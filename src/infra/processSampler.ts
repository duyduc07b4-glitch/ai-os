// Bộ lấy mẫu TÀI NGUYÊN của cây tiến trình — nguyên liệu cho sổ công
// sức (xem JobRunRecord ở domain/ports.ts). Worker khởi động bộ lấy mẫu
// này trên tiến trình con trực tiếp ngay khi spawn, và dừng nó khi tiến
// trình kết thúc: số đo trả về là thời gian CPU (user + system) cộng dồn
// của CẢ CÂY tiến trình con và đỉnh tổng bộ nhớ thường trú (RSS) quan
// sát được trong suốt lần chạy.
//
// Cách đo (Linux, không cần quyền đặc biệt nào — /proc của tiến trình
// con do chính OS sở hữu luôn đọc được):
// - Mỗi nhịp lấy mẫu (mặc định 25ms): duyệt /proc, dựng cây hậu duệ của
//   tiến trình gốc từ quan hệ cha–con (trường ppid trong /proc/<pid>/stat),
//   cộng dồn utime+stime của từng tiến trình trong cây và tổng VmRSS
//   hiện tại của chúng.
// - CPU: mỗi tiến trình được NHỚ số tick cuối cùng nhìn thấy — tiến
//   trình chết giữa chừng (mục /proc biến mất) vẫn đóng góp phần tick
//   cuối của nó vào tổng, thay vì mất trắng.
// - Bộ nhớ: đỉnh là giá trị lớn nhất của TỔNG VmRSS toàn cây qua các
//   nhịp — đỉnh quan sát được, không phải tổng các đỉnh riêng lẻ (các
//   đỉnh riêng lẻ xảy ra ở các thời điểm khác nhau, cộng vào là bịa số).
//
// GIỚI HẠN TRUNG THỰC (ghi rõ để không ai hiểu lầm số đo là tuyệt đối):
// - Đây là lấy mẫu định kỳ, không phải số liệu hạch toán của nhân Linux
//   (wait4/getrusage — Node không phơi ra cho tiến trình con). Tiến
//   trình cháu sinh ra và chết gọn TRONG một nhịp lấy mẫu có thể bị bỏ
//   sót hoàn toàn; tiến trình chết giữa hai nhịp chỉ đóng góp tới nhịp
//   cuối nhìn thấy nó. Việc chạy dài hơn vài nhịp (hầu hết việc thật)
//   thì sai số không đáng kể.
// - Nền tảng không có /proc (không phải Linux) hoặc /proc không đọc
//   được: bộ lấy mẫu không cho ra số nào — stop() trả null và worker
//   ghi cpuMs/peakMemoryBytes = null vào sổ, KHÔNG bịa số thay thế.
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";

/** Số đo tài nguyên một lần chạy, do bộ lấy mẫu tổng kết khi dừng. */
export interface ProcessSample {
  /** Thời gian CPU (user + system) của cả cây tiến trình, mili-giây. */
  cpuMs: number;
  /** Đỉnh tổng RSS quan sát được của cả cây tiến trình, byte. */
  peakMemoryBytes: number;
}

export interface ProcessSampler {
  /**
   * Dừng lấy mẫu và trả số đo tổng kết; null khi chưa từng lấy được mẫu
   * nào (không phải Linux, /proc không đọc được, hoặc tiến trình kết
   * thúc trước nhịp mẫu đầu tiên).
   */
  stop(): ProcessSample | null;
}

export interface ProcStatLite {
  ppid: number;
  /** utime + stime của CHÍNH tiến trình này (đơn vị: tick đồng hồ). */
  ticks: number;
}

/**
 * Đọc rút gọn /proc/<pid>/stat: chỉ lấy ppid và utime+stime.
 * Tên tiến trình (trường comm, trong ngoặc đơn) có thể chứa cả khoảng
 * trắng lẫn ngoặc, nên mọi trường sau nó được đếm từ ngoặc đóng CUỐI
 * cùng: sau comm, token[0] là state (trường 3), token[1] là ppid
 * (trường 4), token[11] là utime (trường 14), token[12] là stime
 * (trường 15). Trả null khi nội dung không đọc nổi theo dạng này.
 */
export function parseProcStat(content: string): ProcStatLite | null {
  const closeParen = content.lastIndexOf(")");
  if (closeParen < 0) {
    return null;
  }
  const tokens = content
    .slice(closeParen + 1)
    .trim()
    .split(/\s+/);
  const ppid = Number(tokens[1]);
  const utime = Number(tokens[11]);
  const stime = Number(tokens[12]);
  if (
    !Number.isFinite(ppid) ||
    !Number.isFinite(utime) ||
    !Number.isFinite(stime)
  ) {
    return null;
  }
  return { ppid, ticks: utime + stime };
}

/** Đọc VmRSS (bộ nhớ thường trú hiện tại, KB) từ /proc/<pid>/status. */
export function parseVmRssKb(statusContent: string): number | null {
  const match = /^VmRSS:\s+(\d+)\s*kB/m.exec(statusContent);
  if (!match) {
    return null;
  }
  const kb = Number(match[1]);
  return Number.isFinite(kb) ? kb : null;
}

let cachedTicksPerSecond: number | null = null;

/**
 * Số tick đồng hồ trong một giây (CLK_TCK) — hỏi hệ thống bằng getconf
 * một lần rồi nhớ lại; getconf không dùng được thì lùi về 100 (giá trị
 * của gần như mọi bản Linux x86_64/arm64 hiện nay).
 */
export function clockTicksPerSecond(): number {
  if (cachedTicksPerSecond !== null) {
    return cachedTicksPerSecond;
  }
  let ticks = 100;
  try {
    const raw = execFileSync("getconf", ["CLK_TCK"], {
      encoding: "utf8",
      timeout: 2000,
    }).trim();
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) {
      ticks = parsed;
    }
  } catch {
    // Không có getconf — giữ giá trị lùi 100 như đã ghi ở trên.
  }
  cachedTicksPerSecond = ticks;
  return ticks;
}

function readFileOrNull(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

/**
 * Khởi động lấy mẫu cho cây tiến trình gốc `rootPid`. Lấy mẫu NGAY một
 * nhịp khi khởi động rồi lặp mỗi `intervalMs`. Mọi lỗi đọc /proc đều
 * được nuốt ở mức nhịp (tiến trình chết giữa chừng là chuyện thường) —
 * bộ lấy mẫu chỉ đơn giản không có thêm số liệu mới ở nhịp đó.
 */
export function startProcessSampler(
  rootPid: number,
  intervalMs = 25,
): ProcessSampler {
  /** Số tick CPU cuối cùng nhìn thấy của từng tiến trình trong cây. */
  const lastTicksByPid = new Map<number, number>();
  let peakRssBytes = 0;
  let sampled = false;
  let stopped = false;

  const sample = (): void => {
    let dirEntries: string[];
    try {
      dirEntries = readdirSync("/proc");
    } catch {
      return;
    }
    // Lượt 1: đọc stat của mọi tiến trình để có quan hệ cha–con + tick.
    const stats = new Map<number, ProcStatLite>();
    for (const entry of dirEntries) {
      if (!/^\d+$/.test(entry)) {
        continue;
      }
      const content = readFileOrNull(`/proc/${entry}/stat`);
      if (content === null) {
        continue;
      }
      const parsed = parseProcStat(content);
      if (parsed !== null) {
        stats.set(Number(entry), parsed);
      }
    }
    if (!stats.has(rootPid) && lastTicksByPid.size === 0) {
      // Tiến trình gốc đã biến mất trước nhịp mẫu đầu tiên — không có
      // gì để đo nữa; các nhịp sau cũng vậy (cây không còn gốc để bám).
      return;
    }
    // Dựng tập cây: hậu duệ của gốc theo quan hệ cha–con HIỆN TẠI, cộng
    // mọi tiến trình đã từng thuộc cây mà còn sống (phòng khi cha trung
    // gian chết và tiến trình cháu bị gán lại cha khác trong /proc).
    const childrenByParent = new Map<number, number[]>();
    for (const [pid, stat] of stats) {
      const siblings = childrenByParent.get(stat.ppid);
      if (siblings) {
        siblings.push(pid);
      } else {
        childrenByParent.set(stat.ppid, [pid]);
      }
    }
    const tree = new Set<number>();
    const stack = [rootPid];
    while (stack.length > 0) {
      const pid = stack.pop() as number;
      if (tree.has(pid) || !stats.has(pid)) {
        continue;
      }
      tree.add(pid);
      for (const child of childrenByParent.get(pid) ?? []) {
        stack.push(child);
      }
    }
    for (const pid of lastTicksByPid.keys()) {
      if (stats.has(pid)) {
        tree.add(pid);
      }
    }
    if (tree.size === 0) {
      return;
    }
    // Lượt 2: cập nhật tick đã nhớ cho cây + tổng RSS hiện tại của cây.
    let rssSumKb = 0;
    for (const pid of tree) {
      const stat = stats.get(pid);
      if (!stat) {
        continue;
      }
      lastTicksByPid.set(pid, stat.ticks);
      const status = readFileOrNull(`/proc/${pid}/status`);
      const rssKb = status === null ? null : parseVmRssKb(status);
      if (rssKb !== null) {
        rssSumKb += rssKb;
      }
    }
    peakRssBytes = Math.max(peakRssBytes, rssSumKb * 1024);
    sampled = true;
  };

  sample();
  const timer = setInterval(sample, intervalMs);
  timer.unref?.();

  return {
    stop(): ProcessSample | null {
      if (!stopped) {
        stopped = true;
        clearInterval(timer);
        // Một nhịp cuối cố gắng: tiến trình có thể chưa bị thu hồi hẳn
        // trong /proc tại đúng thời điểm kết thúc — lấy được thêm thì
        // số đo sát thực tế hơn, không được thì giữ các nhịp đã có.
        sample();
      }
      if (!sampled) {
        return null;
      }
      let totalTicks = 0;
      for (const ticks of lastTicksByPid.values()) {
        totalTicks += ticks;
      }
      return {
        cpuMs: Math.round((totalTicks / clockTicksPerSecond()) * 1000),
        peakMemoryBytes: peakRssBytes,
      };
    },
  };
}
