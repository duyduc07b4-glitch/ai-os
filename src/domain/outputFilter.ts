// Bộ lọc ĐẦU RA của việc (cải tiến 24 — nhúng từ tok-forge, công cụ của
// chính nhà máy, viết lại sang TypeScript tại đây; xem CHANGELOG).
//
// Vấn đề nó giải quyết: đầu ra của một việc (git log dài trăm dòng, kết
// quả test nghìn dòng...) khi được đưa tiếp cho một VIỆC AGENT làm ngữ
// cảnh thì đốt token của agent ở đúng những phần thừa — dòng ngữ cảnh
// của diff, danh sách test đã qua, thân commit... Bộ lọc nén đầu ra
// TRƯỚC khi nó tới tay agent, theo từng loại lệnh quen thuộc.
//
// Kỷ luật của bộ lọc — hai luật cứng, giữ nguyên từ tok-forge:
//   1. FAIL-OPEN: bất kỳ lỗi nào trong lúc lọc → dùng NGUYÊN đầu ra thô,
//      không bao giờ để bộ lọc làm hỏng việc.
//   2. NEVER-LONGER: bản đã lọc không ngắn hơn bản thô (theo byte) thì
//      bản thô thắng — lọc mà dài hơn là lọc ngược.
// Mỗi bộ lọc con trả null khi đầu vào không thuộc "miền" của nó (không
// nhận diện được định dạng) — tầng trên khi đó lùi về bộ lọc sau, cuối
// cùng là giữ nguyên bản thô. Mọi chỗ CẮT đều có dòng ghi chú nói rõ đã
// cắt bao nhiêu, không cắt lặng lẽ.
//
// Điểm gắn: nhân (domain/kernel.ts) tính bản đã lọc của MỖI lần chạy
// ngay khi nó kết thúc và lưu vào hồ sơ việc ở trường `agentOutput`,
// khi công tắc PolicyConfig.outputFilter bật (mặc định bật). Trường
// `output` của hồ sơ LUÔN giữ bản thô như trước — không mất dữ liệu;
// số byte trước/sau lọc đi vào sổ công sức của sự kiện kết thúc trong
// nhật ký (JobRunRecord.outputBytes / filteredOutputBytes).

/** Tên các bộ lọc con — cũng là giá trị ghi trong kết quả lọc. */
export type OutputFilterName =
  | "git-status"
  | "git-log"
  | "git-diff"
  | "test"
  | "ls"
  | "grep"
  | "generic";

/** Một bộ lọc con: nhận đầu ra thô, trả bản nén hoặc null (không thuộc miền). */
type FilterFn = (text: string) => string | null;

/** Độ dài theo BYTE UTF-8 — đơn vị so "ngắn hơn" của luật never-longer. */
function byteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

const MAX_LISTED_PER_GROUP = 20;
const LONG_LINE = 160;

function truncateLine(line: string, max: number = LONG_LINE): string {
  if (line.length <= max) return line;
  return line.slice(0, max - 1) + "…";
}

// ---------------------------------------------------------------- git status
// Đọc dạng dài của `git status` thành bản tóm tắt gọn:
//   branch: main
//   staged: 2 [a.txt (modified), b.txt (new)]
//   untracked: 3 [x.txt, y.txt, z.txt]
//   clean
export function gitStatusFilter(text: string): string | null {
  const lines = text.split("\n");
  let branch: string | null = null;
  let section: "staged" | "unstaged" | "untracked" | null = null;
  const groups: {
    staged: { kind: string; file: string }[];
    unstaged: { kind: string; file: string }[];
    untracked: string[];
  } = { staged: [], unstaged: [], untracked: [] };
  let clean = false;
  let sawAnything = false;

  for (const line of lines) {
    const branchMatch = line.match(/^On branch (.+)$/);
    if (branchMatch) {
      branch = (branchMatch[1] ?? "").trim();
      sawAnything = true;
      continue;
    }
    const detached = line.match(/^HEAD detached (?:at|from) (.+)$/);
    if (detached) {
      branch = "detached@" + (detached[1] ?? "").trim();
      sawAnything = true;
      continue;
    }
    if (/^Changes to be committed:/.test(line)) {
      section = "staged";
      continue;
    }
    if (/^Changes not staged for commit:/.test(line)) {
      section = "unstaged";
      continue;
    }
    if (/^Untracked files:/.test(line)) {
      section = "untracked";
      continue;
    }
    if (/^nothing to commit, working tree clean/.test(line)) {
      clean = true;
      sawAnything = true;
      continue;
    }
    if (section && /^\s+\S/.test(line)) {
      const entry = line.trim();
      if (/^\(use /.test(entry)) continue; // dòng gợi ý của git
      if (section === "untracked") {
        groups.untracked.push(entry.replace(/\/$/, "/"));
      } else {
        const m = entry.match(/^([^:]+):\s+(.+)$/);
        if (m) {
          groups[section].push({
            kind: (m[1] ?? "").trim(),
            file: (m[2] ?? "").trim(),
          });
        } else {
          groups[section].push({ kind: "changed", file: entry });
        }
      }
    }
  }

  if (
    !sawAnything &&
    groups.staged.length + groups.unstaged.length + groups.untracked.length ===
      0
  ) {
    return null; // không giống đầu ra `git status`
  }

  const out: string[] = [];
  if (branch) out.push("branch: " + branch);
  for (const key of ["staged", "unstaged"] as const) {
    const items = groups[key];
    if (!items.length) continue;
    const shown = items
      .slice(0, MAX_LISTED_PER_GROUP)
      .map((i) => `${i.file} (${i.kind})`)
      .join(", ");
    const extra =
      items.length > MAX_LISTED_PER_GROUP
        ? `, +${items.length - MAX_LISTED_PER_GROUP} more`
        : "";
    out.push(`${key}: ${items.length} [${shown}${extra}]`);
  }
  if (groups.untracked.length) {
    const shown = groups.untracked.slice(0, MAX_LISTED_PER_GROUP).join(", ");
    const extra =
      groups.untracked.length > MAX_LISTED_PER_GROUP
        ? `, +${groups.untracked.length - MAX_LISTED_PER_GROUP} more`
        : "";
    out.push(`untracked: ${groups.untracked.length} [${shown}${extra}]`);
  }
  if (
    clean &&
    !groups.staged.length &&
    !groups.unstaged.length &&
    !groups.untracked.length
  ) {
    out.push("clean");
  }
  return out.join("\n") + "\n";
}

// ------------------------------------------------------------------- git log
// Khối `git log` mặc định thành một dòng ngắn mỗi commit: "<hash7> <tiêu đề>".
export function gitLogFilter(text: string): string | null {
  if (!/^commit [0-9a-f]{7,40}$/m.test(text)) return null;
  const lines = text.split("\n");
  const out: string[] = [];
  let current: string | null = null;
  const flush = () => {
    if (current) {
      out.push(current);
      current = null;
    }
  };
  for (const line of lines) {
    const commitMatch = line.match(/^commit ([0-9a-f]{7,40})$/);
    if (commitMatch) {
      flush();
      current = (commitMatch[1] ?? "").slice(0, 7);
      continue;
    }
    if (current !== null && /^ {4}\S/.test(line) && !current.includes(" ")) {
      // dòng thụt đầu tiên sau khối đầu = tiêu đề commit
      current = current + " " + line.trim();
      continue;
    }
    if (/^ {4}/.test(line)) continue; // dòng thân: bỏ
    // Author:/Date:/dòng trống: bỏ
  }
  flush();
  if (!out.length) return null;
  return out.map((l) => truncateLine(l, 120)).join("\n") + "\n";
}

// ------------------------------------------------------------------ git diff
// Giữ mọi dòng thêm/bớt và mọi tiêu đề diff, nhưng rút các đoạn dòng NGỮ
// CẢNH (không đổi) trong mỗi hunk còn tối đa 1 dòng ở mỗi mép, thay phần
// giữa bằng một dòng ghi chú bỏ qua.
export function gitDiffFilter(text: string): string | null {
  if (!/^diff --git /m.test(text) && !/^@@ /m.test(text)) return null;
  const lines = text.split("\n");
  const out: string[] = [];
  let contextRun: string[] = [];
  const flushContext = (atHunkEnd = false) => {
    if (!contextRun.length) return;
    // Đoạn <= 3 dòng vốn đã tối thiểu (ngữ cảnh mép của `git diff` mặc
    // định); thay bằng ghi chú không tiết kiệm được gì.
    if (contextRun.length <= 3) {
      out.push(...contextRun);
    } else if (atHunkEnd) {
      out.push(contextRun[0] ?? "");
      out.push(`  … (${contextRun.length - 1} context lines omitted)`);
    } else {
      out.push(contextRun[0] ?? "");
      out.push(`  … (${contextRun.length - 2} context lines omitted)`);
      out.push(contextRun[contextRun.length - 1] ?? "");
    }
    contextRun = [];
  };
  let sawHunk = false;
  for (const line of lines) {
    if (line.startsWith(" ")) {
      contextRun.push(line);
      continue;
    }
    flushContext(line.startsWith("@@"));
    if (line.startsWith("@@")) sawHunk = true;
    out.push(truncateLine(line, 300));
  }
  flushContext(true);
  if (!sawHunk) return null;
  return out.join("\n");
}

// --------------------------------------------------------------- test runner
// Giữ các test THẤT BẠI (kèm vài dòng chi tiết lỗi) và dòng tổng kết cuối;
// các test đã qua được gộp thành một con số đếm.
const FAIL_LINE = /(✖|✕|✗|×|\bnot ok\b|\bFAIL(?:ED)?\b|✘)/;
const PASS_LINE = /(✔|✓|√|\bok \d+ -|::\S+ PASSED\b|\bPASSED\b$)/;
const SUMMARY_LINE =
  /(# (tests|pass|fail|cancelled|skipped|todo)\b|Tests:\s|Test Suites:\s|tests? (passed|failed)|\b\d+ (passed|failed|skipped)\b|passing|failing|^\s*ℹ (tests|pass|fail))/i;

export function testRunnerFilter(text: string): string | null {
  const lines = text.split("\n");
  let passCount = 0;
  let failCount = 0;
  const kept: string[] = [];
  let detailBudget = 0; // số dòng chi tiết lỗi còn được giữ sau một thất bại

  for (const line of lines) {
    if (FAIL_LINE.test(line) && !SUMMARY_LINE.test(line)) {
      failCount++;
      kept.push(truncateLine(line));
      detailBudget = 6;
      continue;
    }
    if (PASS_LINE.test(line) && !FAIL_LINE.test(line)) {
      passCount++;
      detailBudget = 0;
      continue;
    }
    if (SUMMARY_LINE.test(line)) {
      kept.push(truncateLine(line));
      detailBudget = 0;
      continue;
    }
    if (detailBudget > 0 && line.trim() !== "") {
      kept.push(truncateLine(line));
      detailBudget--;
      continue;
    }
    // Phần còn lại (banner, tiếng ồn tiến độ) bị bỏ — nhưng chỉ khi đã
    // nhận diện được ít nhất vài dòng test, kiểm tra ở dưới.
  }

  if (passCount + failCount === 0) return null; // không phải đầu ra test
  const header = `ai-os: ${passCount} passing test(s) collapsed, ${failCount} failing kept`;
  return header + "\n" + kept.join("\n") + "\n";
}

/** Ngửi đầu ra kiểu test-runner bất kể lệnh nào đã sinh ra nó. */
export function looksLikeTestOutput(text: string): boolean {
  return (
    /(^|\n)# (tests|pass|fail) \d+/.test(text) ||
    /\bTests:\s+\d+/.test(text) ||
    /(^|\n)(not )?ok \d+ -/.test(text) ||
    /===+ .* (passed|failed) .* ===+/.test(text)
  );
}

// ------------------------------------------------------------------ ls / tree
// Chặn danh sách dài: danh sách đệ quy giữ các mục đầu của mỗi thư mục,
// danh sách phẳng giữ các mục đầu; một dòng tổng kết nói đã giấu bao nhiêu.
const LS_MAX_PER_SECTION = 10;
const LS_MAX_FLAT = 25;

export function lsFilter(text: string): string | null {
  const lines = text.split("\n");
  // Bỏ dòng rỗng cuối do dấu xuống dòng cuối sinh ra khi đếm.
  const body =
    lines.length && lines[lines.length - 1] === "" ? lines.slice(0, -1) : lines;
  if (body.length <= LS_MAX_FLAT) return null; // đã đủ ngắn

  const isHeader = (l: string) => /:\s*$/.test(l) && !/^\s/.test(l);
  const hasHeaders = body.some(isHeader);
  const out: string[] = [];
  let hidden = 0;

  if (hasHeaders) {
    let inSection = 0;
    for (const line of body) {
      if (isHeader(line)) {
        out.push(line);
        inSection = 0;
        continue;
      }
      if (line.trim() === "") {
        out.push(line);
        continue;
      }
      inSection++;
      if (inSection <= LS_MAX_PER_SECTION) out.push(truncateLine(line));
      else hidden++;
    }
  } else {
    body.forEach((line, i) => {
      if (i < LS_MAX_FLAT) out.push(truncateLine(line));
      else hidden++;
    });
  }
  if (hidden === 0) return null;
  out.push(
    `… ai-os: ${hidden} entr${hidden === 1 ? "y" : "ies"} hidden (${body.length} total)`,
  );
  return out.join("\n") + "\n";
}

// ---------------------------------------------------------------------- grep
// Gom các dòng khớp theo file, chặn số khớp mỗi file, cắt dòng quá dài.
const GREP_MAX_PER_FILE = 10;

export function grepFilter(text: string): string | null {
  const lines = text.split("\n").filter((l) => l !== "");
  if (!lines.length) return null;
  const matchRe = /^([^:\n]+):(\d+)[:-](.*)$/;
  const groups = new Map<string, { n: string; content: string }[]>();
  const order: string[] = [];
  let matched = 0;
  for (const line of lines) {
    const m = line.match(matchRe);
    if (!m) continue;
    matched++;
    const file = m[1] ?? "";
    if (!groups.has(file)) {
      groups.set(file, []);
      order.push(file);
    }
    groups.get(file)?.push({ n: m[2] ?? "", content: m[3] ?? "" });
  }
  if (matched === 0 || groups.size === 0) return null;
  // Chỉ đáng nén khi thật sự có khối lượng.
  if (lines.length < 12) return null;

  const out: string[] = [];
  let hidden = 0;
  for (const file of order) {
    const items = groups.get(file) ?? [];
    out.push(file);
    items.slice(0, GREP_MAX_PER_FILE).forEach((it) => {
      out.push("  " + it.n + ": " + truncateLine(it.content.trim(), 120));
    });
    if (items.length > GREP_MAX_PER_FILE) {
      hidden += items.length - GREP_MAX_PER_FILE;
    }
  }
  if (hidden > 0) out.push(`… ai-os: ${hidden} more match(es) hidden`);
  return out.join("\n") + "\n";
}

// ------------------------------------------------------------------- generic
// Cho mọi thứ còn lại: gộp các dòng GIỐNG HỆT liên tiếp thành "dòng (×N)",
// và khi đầu ra rất dài thì giữ đầu + đuôi kèm ghi chú bỏ qua rõ ràng.
const GENERIC_MAX_LINES = 200;
const GENERIC_HEAD = 60;
const GENERIC_TAIL = 40;

export function genericFilter(text: string): string | null {
  const lines = text.split("\n");
  const body =
    lines.length && lines[lines.length - 1] === "" ? lines.slice(0, -1) : lines;

  // Gộp các đoạn 4+ dòng giống hệt liên tiếp thành "dòng (×N)".
  const collapsed: string[] = [];
  let i = 0;
  let changed = false;
  while (i < body.length) {
    let j = i + 1;
    while (j < body.length && body[j] === body[i]) j++;
    const run = j - i;
    if (run >= 4) {
      collapsed.push(`${body[i] ?? ""} (×${run})`);
      changed = true;
    } else {
      for (let k = i; k < j; k++) collapsed.push(body[k] ?? "");
    }
    i = j;
  }

  if (collapsed.length > GENERIC_MAX_LINES) {
    const omitted = collapsed.length - GENERIC_HEAD - GENERIC_TAIL;
    const out = [
      ...collapsed.slice(0, GENERIC_HEAD),
      `... [ai-os: ${omitted} lines omitted] ...`,
      ...collapsed.slice(collapsed.length - GENERIC_TAIL),
    ];
    return out.join("\n") + "\n";
  }
  if (changed) return collapsed.join("\n") + "\n";
  return null; // không có gì đáng làm
}

// ------------------------------------------------------------- filter engine
// Chọn bộ lọc theo LỆNH đã sinh ra đầu ra. argv là dạng đã tách từ của
// dòng lệnh; lệnh con của git được tìm sau khi bỏ qua các tuỳ chọn toàn
// cục như -C <dir> / -c k=v.
export function chooseFilterName(argv: string[]): OutputFilterName {
  if (!argv.length) return "generic";
  const cmd = (argv[0] ?? "").split("/").pop() ?? "";
  const args = argv.slice(1);
  if (cmd === "git") {
    let sub: string | null = null;
    for (let i = 0; i < args.length; i++) {
      if (args[i] === "-C" || args[i] === "-c") {
        i++;
        continue;
      }
      if ((args[i] ?? "").startsWith("-")) continue;
      sub = args[i] ?? null;
      break;
    }
    if (sub === "status") return "git-status";
    if (sub === "log") return "git-log";
    if (sub === "diff") return "git-diff";
    return "generic";
  }
  if (cmd === "ls" || cmd === "tree") return "ls";
  if (cmd === "grep" || cmd === "rg" || cmd === "egrep" || cmd === "fgrep") {
    return "grep";
  }
  if (
    cmd === "jest" ||
    cmd === "vitest" ||
    cmd === "mocha" ||
    cmd === "pytest" ||
    cmd === "py.test"
  ) {
    return "test";
  }
  if (cmd === "node" && args.includes("--test")) return "test";
  if (
    (cmd === "npm" || cmd === "npx" || cmd === "pnpm" || cmd === "yarn") &&
    (args[0] === "test" || args.includes("jest") || args.includes("vitest"))
  ) {
    return "test";
  }
  if (cmd === "python" || cmd === "python3") {
    if (
      args.includes("pytest") ||
      (args.includes("-m") && args[args.indexOf("-m") + 1] === "pytest")
    ) {
      return "test";
    }
  }
  return "generic";
}

const FILTERS: Record<OutputFilterName, FilterFn> = {
  "git-status": gitStatusFilter,
  "git-log": gitLogFilter,
  "git-diff": gitDiffFilter,
  test: testRunnerFilter,
  ls: lsFilter,
  grep: grepFilter,
  generic: genericFilter,
};

/** Kết quả một lần áp bộ lọc: bản dùng được + tên bộ lọc THẬT đã dùng. */
export interface AppliedOutputFilter {
  /** Văn bản nên dùng: bản đã lọc khi lọc thắng, nguyên bản thô khi không. */
  text: string;
  /** Tên bộ lọc đã sinh ra `text`; "none" = giữ nguyên bản thô. */
  filter: OutputFilterName | "none";
}

/**
 * Áp một bộ lọc theo tên, giữ hai luật cứng (fail-open + never-longer).
 * Bộ lọc theo lệnh không nhận diện được đầu vào thì bộ lọc test được thử
 * trên đầu ra "trông giống test", rồi tới bộ lọc generic; vẫn không được
 * thì trả nguyên bản thô với filter "none".
 */
export function applyOutputFilter(
  name: OutputFilterName,
  text: string,
): AppliedOutputFilter {
  const rawBytes = byteLength(text);
  try {
    let used: OutputFilterName = name;
    let result = FILTERS[name](text);
    if (result === null && name !== "test" && looksLikeTestOutput(text)) {
      result = testRunnerFilter(text);
      if (result !== null) used = "test";
    }
    if (result === null && used !== "generic") {
      result = genericFilter(text);
      if (result !== null) used = "generic";
    }
    if (result === null) return { text, filter: "none" };
    if (byteLength(result) >= rawBytes) return { text, filter: "none" };
    return { text: result, filter: used };
  } catch {
    return { text, filter: "none" }; // fail-open: nguyên bản thô
  }
}

/** Kết quả lọc đầu ra của một lần chạy việc, kèm số byte trước/sau. */
export interface FilteredCommandOutput extends AppliedOutputFilter {
  /** Số byte của đầu ra THÔ (toàn bộ, trước mọi cắt ngắn của hồ sơ). */
  rawBytes: number;
  /** Số byte của bản sẽ đưa cho agent (đã lọc khi lọc thắng, thô khi không). */
  filteredBytes: number;
}

/**
 * Điểm vào duy nhất của nhân: cho DÒNG LỆNH của việc và ĐẦU RA THÔ của
 * lần chạy, trả bản dành cho agent kèm thống kê byte. Dòng lệnh được
 * tách từ đơn giản (việc shell chạy qua shell nên đây chỉ là gợi ý chọn
 * bộ lọc — chọn sai thì các bộ lọc tự trả null và bản thô thắng, đúng
 * kỷ luật fail-open); các gán biến môi trường đứng đầu (FOO=bar git …)
 * được bỏ qua khi chọn bộ lọc. Việc agent có dòng lệnh là PROMPT: chọn
 * bộ lọc gần như luôn rơi về "generic", và bộ lọc test vẫn ngửi được
 * đầu ra test nếu agent in ra dạng đó.
 */
export function filterCommandOutput(
  commandLine: string,
  text: string,
): FilteredCommandOutput {
  const rawBytes = byteLength(text);
  try {
    const tokens = commandLine
      .trim()
      .split(/\s+/)
      .filter((t) => t.length > 0)
      .map((t) => t.replace(/^["']|["']$/g, ""));
    let start = 0;
    while (
      start < tokens.length &&
      /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[start] ?? "")
    ) {
      start++;
    }
    const name = chooseFilterName(tokens.slice(start));
    const applied = applyOutputFilter(name, text);
    return {
      ...applied,
      rawBytes,
      filteredBytes: byteLength(applied.text),
    };
  } catch {
    // Fail-open ở cả tầng chọn bộ lọc: đầu ra thô, thống kê trung thực.
    return { text, filter: "none", rawBytes, filteredBytes: rawBytes };
  }
}
