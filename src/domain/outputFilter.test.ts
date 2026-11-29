import { describe, expect, it } from "vitest";
import {
  applyOutputFilter,
  chooseFilterName,
  filterCommandOutput,
  genericFilter,
  gitDiffFilter,
  gitLogFilter,
  gitStatusFilter,
  grepFilter,
  lsFilter,
  testRunnerFilter,
} from "./outputFilter.js";

// Mọi dữ liệu mẫu dưới đây đều GIẢ RÕ RÀNG (repo "demo-app", tác giả
// dev@example.invalid, hash commit bịa) — chỉ để kiểm tra bộ lọc.

const GIT_LOG_SAMPLE = [
  "commit 0123456789abcdef0123456789abcdef01234567",
  "Author: Demo Dev <dev@example.invalid>",
  "Date:   Sat Nov 28 10:00:00 2026 +0900",
  "",
  "    feat: add demo widget",
  "",
  "    A longer body line explaining the demo widget in detail.",
  "    Another body line that an agent does not need to read.",
  "",
  "commit 89abcdef0123456789abcdef0123456789abcdef",
  "Author: Demo Dev <dev@example.invalid>",
  "Date:   Fri Nov 27 09:00:00 2026 +0900",
  "",
  "    fix: demo bug in the sample parser",
  "",
  "    Body text for the second fake commit.",
  "",
].join("\n");

const GIT_STATUS_SAMPLE = [
  "On branch main",
  "Changes to be committed:",
  '  (use "git restore --staged <file>..." to unstage)',
  "\tmodified:   src/widget.ts",
  "\tnew file:   src/gadget.ts",
  "",
  "Changes not staged for commit:",
  '  (use "git add <file>..." to update what will be committed)',
  "\tmodified:   README.md",
  "",
  "Untracked files:",
  '  (use "git add <file>..." to include in what will be committed)',
  "\tnotes.txt",
  "\tscratch/",
  "",
].join("\n");

const GIT_DIFF_WIDE_CONTEXT = [
  "diff --git a/src/widget.ts b/src/widget.ts",
  "index 1111111..2222222 100644",
  "--- a/src/widget.ts",
  "+++ b/src/widget.ts",
  "@@ -1,12 +1,12 @@",
  ...Array.from({ length: 5 }, (_, i) => ` context line ${i + 1}`),
  "-old demo line",
  "+new demo line",
  ...Array.from({ length: 5 }, (_, i) => ` context line ${i + 6}`),
  "",
].join("\n");

const TEST_OUTPUT_SAMPLE = [
  ...Array.from({ length: 8 }, (_, i) => `ok ${i + 1} - demo test number ${i + 1}`),
  "not ok 9 - demo broken test",
  "  error: expected 1 to equal 2 (fake failure)",
  "# tests 9",
  "# pass 8",
  "# fail 1",
  "",
].join("\n");

describe("outputFilter — chọn bộ lọc theo lệnh", () => {
  it("nhận diện các lệnh git quen thuộc, kể cả khi có -C ở giữa", () => {
    expect(chooseFilterName(["git", "status"])).toBe("git-status");
    expect(chooseFilterName(["git", "log", "--oneline"])).toBe("git-log");
    expect(chooseFilterName(["git", "-C", "/tmp/demo-app", "diff"])).toBe(
      "git-diff",
    );
    expect(chooseFilterName(["git", "push"])).toBe("generic");
  });

  it("nhận diện ls/grep và các lệnh chạy test", () => {
    expect(chooseFilterName(["ls", "-R"])).toBe("ls");
    expect(chooseFilterName(["rg", "pattern"])).toBe("grep");
    expect(chooseFilterName(["npm", "test"])).toBe("test");
    expect(chooseFilterName(["node", "--test", "x.test.mjs"])).toBe("test");
    expect(chooseFilterName(["pytest", "-q"])).toBe("test");
  });

  it("lệnh lạ hoặc rỗng rơi về generic", () => {
    expect(chooseFilterName(["echo", "hello"])).toBe("generic");
    expect(chooseFilterName([])).toBe("generic");
  });
});

describe("outputFilter — các bộ lọc con", () => {
  it("git log: mỗi commit thành một dòng hash ngắn + tiêu đề, bỏ thân", () => {
    const out = gitLogFilter(GIT_LOG_SAMPLE);
    expect(out).not.toBeNull();
    expect(out).toContain("0123456 feat: add demo widget");
    expect(out).toContain("89abcde fix: demo bug in the sample parser");
    expect(out).not.toContain("Author:");
    expect(out).not.toContain("longer body line");
  });

  it("git status: tóm tắt theo nhóm staged/unstaged/untracked", () => {
    const out = gitStatusFilter(GIT_STATUS_SAMPLE);
    expect(out).not.toBeNull();
    expect(out).toContain("branch: main");
    expect(out).toContain("staged: 2");
    expect(out).toContain("src/widget.ts (modified)");
    expect(out).toContain("unstaged: 1");
    expect(out).toContain("untracked: 2");
    expect(out).not.toContain("(use ");
  });

  it("git diff: giữ dòng +/-, rút đoạn ngữ cảnh dài kèm ghi chú", () => {
    const out = gitDiffFilter(GIT_DIFF_WIDE_CONTEXT);
    expect(out).not.toBeNull();
    expect(out).toContain("-old demo line");
    expect(out).toContain("+new demo line");
    expect(out).toContain("context lines omitted");
  });

  it("test runner: gộp test đã qua thành số đếm, giữ test hỏng + tổng kết", () => {
    const out = testRunnerFilter(TEST_OUTPUT_SAMPLE);
    expect(out).not.toBeNull();
    expect(out).toContain("8 passing test(s) collapsed, 1 failing kept");
    expect(out).toContain("not ok 9 - demo broken test");
    expect(out).toContain("# tests 9");
    expect(out).not.toContain("ok 1 - demo test number 1");
  });

  it("ls: danh sách phẳng dài bị chặn ở 25 mục kèm dòng tổng kết", () => {
    const listing = Array.from(
      { length: 40 },
      (_, i) => `file-${String(i + 1).padStart(2, "0")}.txt`,
    ).join("\n");
    const out = lsFilter(listing);
    expect(out).not.toBeNull();
    expect(out).toContain("15 entries hidden (40 total)");
    expect(out).toContain("file-25.txt");
    expect(out).not.toContain("file-26.txt");
  });

  it("ls: danh sách ngắn trả null (không thuộc miền nén)", () => {
    expect(lsFilter("a.txt\nb.txt\n")).toBeNull();
  });

  it("grep: gom theo file và cắt đuôi khi quá nhiều khớp mỗi file", () => {
    const matches = [
      ...Array.from(
        { length: 12 },
        (_, i) => `src/widget.ts:${i + 1}:demo match ${i + 1}`,
      ),
      ...Array.from(
        { length: 3 },
        (_, i) => `src/gadget.ts:${i + 1}:demo match ${i + 1}`,
      ),
    ].join("\n");
    const out = grepFilter(matches);
    expect(out).not.toBeNull();
    expect(out).toContain("src/widget.ts");
    expect(out).toContain("src/gadget.ts");
    expect(out).toContain("2 more match(es) hidden");
  });

  it("generic: gộp dòng lặp liên tiếp và cắt đầu/đuôi khi quá dài", () => {
    const repeated = Array.from({ length: 10 }, () => "demo noise line").join(
      "\n",
    );
    expect(genericFilter(repeated)).toContain("demo noise line (×10)");

    const long = Array.from({ length: 300 }, (_, i) => `line ${i + 1}`).join(
      "\n",
    );
    const out = genericFilter(long);
    expect(out).toContain("200 lines omitted");
    expect(out).toContain("line 1");
    expect(out).toContain("line 300");
  });

  it("bộ lọc con trả null khi đầu vào không thuộc miền của nó", () => {
    expect(gitLogFilter("just some prose\nwith no commits\n")).toBeNull();
    expect(gitStatusFilter("just some prose\n")).toBeNull();
    expect(testRunnerFilter("just some prose\n")).toBeNull();
    expect(grepFilter("just some prose\n")).toBeNull();
  });
});

describe("outputFilter — hai luật cứng fail-open + never-longer", () => {
  it("đầu ra ngắn/không nén được: giữ nguyên bản thô, filter 'none'", () => {
    const raw = "hello demo world\n";
    const applied = applyOutputFilter("generic", raw);
    expect(applied.filter).toBe("none");
    expect(applied.text).toBe(raw);
  });

  it("đầu ra git log qua engine: bản lọc ngắn hơn bản thô theo byte", () => {
    const result = filterCommandOutput("git log", GIT_LOG_SAMPLE);
    expect(result.filter).toBe("git-log");
    expect(result.filteredBytes).toBeLessThan(result.rawBytes);
    expect(result.text).toContain("feat: add demo widget");
  });

  it("bỏ qua gán biến môi trường đứng đầu khi chọn bộ lọc", () => {
    const result = filterCommandOutput(
      "GIT_PAGER=cat git log",
      GIT_LOG_SAMPLE,
    );
    expect(result.filter).toBe("git-log");
  });

  it("đầu ra trông giống test được bộ lọc test nhặt dù lệnh không phải lệnh test", () => {
    const result = filterCommandOutput("make check", TEST_OUTPUT_SAMPLE);
    expect(result.filter).toBe("test");
    expect(result.filteredBytes).toBeLessThan(result.rawBytes);
  });

  it("lệnh lạ + đầu ra lạ: fail-open giữ nguyên từng ký tự", () => {
    const raw = "báo cáo demo: mọi thứ bình thường.\n";
    const result = filterCommandOutput("some-unknown-tool --run", raw);
    expect(result.filter).toBe("none");
    expect(result.text).toBe(raw);
    expect(result.filteredBytes).toBe(result.rawBytes);
  });
});
