import { existsSync, lstatSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import {
  buildIsolatedArgvLaunch,
  buildIsolatedLaunch,
  buildJailArgvLaunch,
  buildJailSetupScript,
  detectIsolationCapability,
  filesystemNoteSuffix,
  isolationNote,
  jailRootDirFor,
  levelForCapability,
  NETWORK_ALLOWED_NOTE_PREFIX,
  networkAllowedNote,
  pidNoteSuffix,
  planJail,
  procNoteSuffix,
  UnshareIsolator,
  unshareJailArgs,
  UNSHARE_FULL_ARGS,
  UNSHARE_NETWORK_ARGS,
  UNSHARE_PID_ARGS,
  type CommandProbe,
  type HostPathInfo,
  type JailPlan,
} from "./isolation.js";

// Mọi test ở đây dùng bộ DÒ GIẢ (CommandProbe tiêm vào) — không phụ
// thuộc máy chạy test có unshare hay kernel có cho user namespace hay
// không. Bộ dò giả ghi lại mọi lần được gọi để test kiểm chứng cả CẤU
// TRÚC lệnh dò lẫn số lần dò (kết quả dò phải được nhớ, không dò lại).

/** Bộ dò giả theo kịch bản: quyết định theo dãy cờ unshare được hỏi. */
function scriptedProbe(script: (args: string[]) => boolean) {
  const calls: { file: string; args: string[] }[] = [];
  const probe: CommandProbe = async (file, args) => {
    calls.push({ file, args: [...args] });
    return script(args);
  };
  return { probe, calls };
}

const FULL_OK = (args: string[]): boolean => args.includes("--mount");
const NONE_OK = (): boolean => false;

describe("detectIsolationCapability — dò khả năng cách ly bằng lệnh vô hại", () => {
  it("mức đầy đủ chạy được: kết luận mạng + mount, chỉ dò đúng một lần bằng `unshare ... true`", async () => {
    const { probe, calls } = scriptedProbe(FULL_OK);
    const capability = await detectIsolationCapability(probe);
    expect(capability).toEqual({ network: true, mount: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.file).toBe("unshare");
    // Lệnh dò là các cờ đầy đủ + `true` vô hại ở cuối:
    expect(calls[0]?.args).toEqual([...UNSHARE_FULL_ARGS, "true"]);
  });

  it("mức đầy đủ không được nhưng mức chỉ-mạng được: lùi xuống mạng, không mount", async () => {
    const { probe, calls } = scriptedProbe(
      (args) => !args.includes("--mount"),
    );
    const capability = await detectIsolationCapability(probe);
    expect(capability).toEqual({ network: true, mount: false });
    expect(calls).toHaveLength(2);
    expect(calls[1]?.args).toEqual([...UNSHARE_NETWORK_ARGS, "true"]);
    expect(calls[1]?.args).toContain("--net");
    expect(calls[1]?.args).not.toContain("--mount");
  });

  it("cả hai mức đều không được: kết luận không khả năng, không ném lỗi", async () => {
    const { probe, calls } = scriptedProbe(NONE_OK);
    const capability = await detectIsolationCapability(probe);
    expect(capability).toEqual({ network: false, mount: false });
    expect(calls).toHaveLength(2);
  });
});

describe("levelForCapability + isolationNote — mức và câu ghi chú", () => {
  it("ánh xạ khả năng sang mức đúng từng trường hợp", () => {
    expect(levelForCapability({ network: true, mount: true })).toBe(
      "namespaces",
    );
    expect(levelForCapability({ network: true, mount: false })).toBe(
      "network",
    );
    expect(levelForCapability({ network: false, mount: false })).toBe("none");
    expect(levelForCapability({ network: false, mount: true })).toBe("none");
  });

  it("câu ghi chú nói đúng sự thật từng mức — mức lùi/tắt phải nói rõ chỉ có cổng môi trường", () => {
    expect(isolationNote("namespaces")).toContain("mạng tắt + mount riêng");
    expect(isolationNote("network")).toContain("mạng tắt");
    expect(isolationNote("none")).toContain("không khả dụng trên máy này");
    expect(isolationNote("none")).toContain("chỉ cổng môi trường");
    expect(isolationNote("off")).toContain("đã tắt theo cấu hình");
    expect(isolationNote("off")).toContain("chỉ cổng môi trường");
  });
});

describe("buildIsolatedLaunch — cấu trúc lệnh khởi chạy đã bọc", () => {
  const CMD = "echo xin-chao";

  it("đủ khả năng: unshare với cờ đầy đủ (user + map-root + net + mount + kill-child), lệnh gốc nguyên vẹn ở cuối", () => {
    const launch = buildIsolatedLaunch(CMD, { network: true, mount: true });
    expect(launch.level).toBe("namespaces");
    expect(launch.file).toBe("unshare");
    expect(launch.args.slice(0, -3)).toEqual([...UNSHARE_FULL_ARGS]);
    expect(launch.args).toContain("--user");
    expect(launch.args).toContain("--map-root-user");
    expect(launch.args).toContain("--net");
    expect(launch.args).toContain("--mount");
    expect(launch.args).toContain("--kill-child");
    expect(launch.args.slice(-3)).toEqual(["sh", "-c", CMD]);
    expect(launch.note).toBe(isolationNote("namespaces"));
  });

  it("chỉ mạng: unshare có --net nhưng KHÔNG có --mount", () => {
    const launch = buildIsolatedLaunch(CMD, { network: true, mount: false });
    expect(launch.level).toBe("network");
    expect(launch.file).toBe("unshare");
    expect(launch.args).toContain("--net");
    expect(launch.args).not.toContain("--mount");
    expect(launch.args.slice(-3)).toEqual(["sh", "-c", CMD]);
  });

  it("không khả năng: lùi về sh -c nguyên trạng như luồng cũ", () => {
    const launch = buildIsolatedLaunch(CMD, { network: false, mount: false });
    expect(launch.level).toBe("none");
    expect(launch.file).toBe("sh");
    expect(launch.args).toEqual(["-c", CMD]);
    expect(launch.note).toBe(isolationNote("none"));
  });
});

describe("UnshareIsolator — công tắc cấu hình, nhớ kết quả dò, hành vi lùi", () => {
  it("tắt theo cấu hình (enabled=false): trả ngay mức off + lệnh thường, KHÔNG dò máy", async () => {
    const { probe, calls } = scriptedProbe(() => {
      throw new Error("không được dò khi đã tắt");
    });
    const isolator = new UnshareIsolator({ enabled: false, probe });
    const launch = await isolator.wrap("echo hi");
    expect(launch.level).toBe("off");
    expect(launch.file).toBe("sh");
    expect(launch.args).toEqual(["-c", "echo hi"]);
    expect(launch.note).toBe(isolationNote("off"));
    expect(calls).toHaveLength(0);
  });

  it("bật + máy đủ khả năng: bọc unshare đầy đủ, và kết quả dò được NHỚ — bọc lần hai không dò lại", async () => {
    const { probe, calls } = scriptedProbe(FULL_OK);
    // Tiêm bộ dò jail giả (không khả thi) để test kín, không phụ thuộc
    // máy thật: khả năng dừng ở mạng + mount, mức namespaces.
    const isolator = new UnshareIsolator({
      enabled: true,
      probe,
      jailProbe: async () => false,
    });
    const first = await isolator.wrap("echo mot");
    const second = await isolator.wrap("echo hai");
    expect(first.level).toBe("namespaces");
    expect(second.level).toBe("namespaces");
    expect(second.args.slice(-3)).toEqual(["sh", "-c", "echo hai"]);
    // Dò đúng một lần cho cả hai lần bọc:
    expect(calls).toHaveLength(1);
  });

  it("bật + máy không khả năng: wrap vẫn trả lệnh chạy được (sh thường) kèm mức none — luồng cũ không hỏng", async () => {
    const { probe } = scriptedProbe(NONE_OK);
    const isolator = new UnshareIsolator({ enabled: true, probe });
    const launch = await isolator.wrap("echo van-chay");
    expect(launch.level).toBe("none");
    expect(launch.file).toBe("sh");
    expect(launch.args).toEqual(["-c", "echo van-chay"]);
  });

  it("bật + máy chỉ tách được mạng: mức network, không có --mount", async () => {
    const { probe } = scriptedProbe((args) => !args.includes("--mount"));
    const isolator = new UnshareIsolator({ enabled: true, probe });
    const launch = await isolator.wrap("echo mang");
    expect(launch.level).toBe("network");
    expect(launch.args).toContain("--net");
    expect(launch.args).not.toContain("--mount");
  });
});

describe("buildIsolatedArgvLaunch — cấu trúc bọc theo mảng tham số (worker agent)", () => {
  // argv đóng vai lệnh agent: phần tử chứa khoảng trắng + ký tự đặc
  // biệt của shell — nếu tầng bọc nối argv thành chuỗi rồi để shell
  // diễn giải lại, phần tử này sẽ vỡ; test khoá việc nó phải ở nguyên
  // vẹn là MỘT phần tử ở cuối dãy.
  const ARGV = ["node", "-e", "console.log('a b; $(rm -rf) `x`')"];

  it("đủ khả năng: unshare cờ đầy đủ đặt NGOÀI CÙNG, argv gốc nguyên vẹn từng phần tử ở cuối", () => {
    const launch = buildIsolatedArgvLaunch(ARGV, {
      network: true,
      mount: true,
    });
    expect(launch.level).toBe("namespaces");
    expect(launch.file).toBe("unshare");
    expect(launch.args.slice(0, UNSHARE_FULL_ARGS.length)).toEqual([
      ...UNSHARE_FULL_ARGS,
    ]);
    expect(launch.args.slice(UNSHARE_FULL_ARGS.length)).toEqual(ARGV);
    expect(launch.args[launch.args.length - 1]).toBe(
      "console.log('a b; $(rm -rf) `x`')",
    );
    expect(launch.note).toBe(isolationNote("namespaces"));
  });

  it("chỉ mạng: unshare có --net nhưng KHÔNG có --mount, argv vẫn nguyên vẹn ở cuối", () => {
    const launch = buildIsolatedArgvLaunch(ARGV, {
      network: true,
      mount: false,
    });
    expect(launch.level).toBe("network");
    expect(launch.file).toBe("unshare");
    expect(launch.args).toContain("--net");
    expect(launch.args).not.toContain("--mount");
    expect(launch.args.slice(UNSHARE_NETWORK_ARGS.length)).toEqual(ARGV);
  });

  it("không khả năng: trả đúng chương trình gốc + phần tham số còn lại — spawn như khi chưa có tầng cách ly", () => {
    const launch = buildIsolatedArgvLaunch(ARGV, {
      network: false,
      mount: false,
    });
    expect(launch.level).toBe("none");
    expect(launch.file).toBe("node");
    expect(launch.args).toEqual(["-e", "console.log('a b; $(rm -rf) `x`')"]);
    expect(launch.note).toBe(isolationNote("none"));
  });

  it("kết hợp vỏ ulimit của worker agent: argv đã bọc ulimit nằm NGUYÊN BÊN TRONG unshare (thứ tự unshare → sh ulimit → exec → agent)", () => {
    // Đây là argv mà AgentWorker dựng khi có trần bộ nhớ 128MB cho
    // agent `cat`: vỏ sh đặt ulimit rồi exec qua "$@". Tầng cách ly
    // phải bọc quanh cả argv này, không được xé ra hay sắp lại.
    const wrappedArgv = [
      "sh",
      "-c",
      'ulimit -v 131072; exec "$@"',
      "ai-os-agent",
      "cat",
    ];
    const launch = buildIsolatedArgvLaunch(wrappedArgv, {
      network: true,
      mount: true,
    });
    expect(launch.file).toBe("unshare");
    expect(launch.args).toEqual([...UNSHARE_FULL_ARGS, ...wrappedArgv]);
    // Vỏ ulimit nằm sau toàn bộ cờ unshare, nguyên văn:
    const shIndex = launch.args.indexOf("sh");
    expect(shIndex).toBe(UNSHARE_FULL_ARGS.length);
    expect(launch.args[shIndex + 2]).toBe('ulimit -v 131072; exec "$@"');
    expect(launch.args.slice(-2)).toEqual(["ai-os-agent", "cat"]);
  });

  it("argv rỗng là lỗi rõ ràng, không sinh lệnh khởi chạy vô nghĩa", () => {
    expect(() =>
      buildIsolatedArgvLaunch([], { network: false, mount: false }),
    ).toThrow("argv rỗng");
  });
});

describe("UnshareIsolator.wrapArgv — công tắc, nhớ kết quả dò dùng chung, hành vi lùi", () => {
  it("tắt theo cấu hình: trả argv nguyên trạng kèm mức off, KHÔNG dò máy", async () => {
    const { probe, calls } = scriptedProbe(() => {
      throw new Error("không được dò khi đã tắt");
    });
    const isolator = new UnshareIsolator({ enabled: false, probe });
    const launch = await isolator.wrapArgv(["cat", "-"]);
    expect(launch.level).toBe("off");
    expect(launch.file).toBe("cat");
    expect(launch.args).toEqual(["-"]);
    expect(launch.note).toBe(isolationNote("off"));
    expect(calls).toHaveLength(0);
  });

  it("bật + máy đủ khả năng: bọc unshare đầy đủ quanh argv", async () => {
    const { probe } = scriptedProbe(FULL_OK);
    const isolator = new UnshareIsolator({ enabled: true, probe });
    const launch = await isolator.wrapArgv(["echo", "xin chao"]);
    expect(launch.level).toBe("namespaces");
    expect(launch.file).toBe("unshare");
    expect(launch.args.slice(-2)).toEqual(["echo", "xin chao"]);
  });

  it("bật + máy không khả năng: trả chương trình gốc nguyên trạng kèm mức none — luồng cũ không hỏng", async () => {
    const { probe } = scriptedProbe(NONE_OK);
    const isolator = new UnshareIsolator({ enabled: true, probe });
    const launch = await isolator.wrapArgv(["echo", "van-chay"]);
    expect(launch.level).toBe("none");
    expect(launch.file).toBe("echo");
    expect(launch.args).toEqual(["van-chay"]);
  });

  it("kết quả dò dùng CHUNG cho cả hai đường bọc: wrap() rồi wrapArgv() chỉ dò đúng một lần", async () => {
    const { probe, calls } = scriptedProbe(FULL_OK);
    const isolator = new UnshareIsolator({
      enabled: true,
      probe,
      jailProbe: async () => false,
    });
    const shellLaunch = await isolator.wrap("echo mot");
    const agentLaunch = await isolator.wrapArgv(["echo", "hai"]);
    expect(shellLaunch.level).toBe("namespaces");
    expect(agentLaunch.level).toBe("namespaces");
    expect(calls).toHaveLength(1);
  });
});

// ---------- Mức JAIL: kế hoạch gốc file riêng ----------

/** Bố cục máy chủ merged-usr điển hình (như máy đang chạy ai-os): /usr + /etc là thư mục thật, còn lại là liên kết mềm vào /usr. */
const MERGED_USR_LAYOUT: HostPathInfo[] = [
  { path: "/usr", kind: "dir" },
  { path: "/etc", kind: "dir" },
  { path: "/bin", kind: "symlink", linkTarget: "usr/bin" },
  { path: "/sbin", kind: "symlink", linkTarget: "usr/sbin" },
  { path: "/lib", kind: "symlink", linkTarget: "usr/lib" },
  { path: "/lib32", kind: "symlink", linkTarget: "usr/lib32" },
  { path: "/lib64", kind: "symlink", linkTarget: "usr/lib64" },
  { path: "/libx32", kind: "symlink", linkTarget: "usr/libx32" },
];

const TEST_ROOT = "/data/sandbox/.jail/job-1/root";
const TEST_WORK = "/data/sandbox/job-1";

function testPlan(): JailPlan {
  return planJail(TEST_ROOT, TEST_WORK, MERGED_USR_LAYOUT, ["null", "zero"]);
}

describe("planJail — dựng kế hoạch gốc file riêng từ bố cục máy chủ", () => {
  it("merged-usr: thư mục thật thành bind chỉ-đọc, liên kết mềm thành liên kết tạo lại, đúng tên điểm gắn", () => {
    const plan = testPlan();
    expect(plan.systemBinds).toEqual([
      { source: "/usr", name: "usr" },
      { source: "/etc", name: "etc" },
    ]);
    expect(plan.symlinks).toEqual([
      { name: "bin", target: "usr/bin" },
      { name: "sbin", target: "usr/sbin" },
      { name: "lib", target: "usr/lib" },
      { name: "lib32", target: "usr/lib32" },
      { name: "lib64", target: "usr/lib64" },
      { name: "libx32", target: "usr/libx32" },
    ]);
    expect(plan.devices).toEqual(["null", "zero"]);
    expect(plan.rootDir).toBe(TEST_ROOT);
    expect(plan.workDir).toBe(TEST_WORK);
    // Mọi điểm gắn + /work + /tmp + /dev đều nằm trong danh sách phải tạo:
    for (const dir of [
      TEST_ROOT,
      join(TEST_ROOT, "usr"),
      join(TEST_ROOT, "etc"),
      join(TEST_ROOT, "work"),
      join(TEST_ROOT, "tmp"),
      join(TEST_ROOT, "dev"),
    ]) {
      expect(plan.dirsToCreate).toContain(dir);
    }
  });

  it("bố cục cổ điển (mọi đường là thư mục thật): tất cả thành bind, không có liên kết nào", () => {
    const classic: HostPathInfo[] = [
      { path: "/usr", kind: "dir" },
      { path: "/etc", kind: "dir" },
      { path: "/bin", kind: "dir" },
      { path: "/lib", kind: "dir" },
      { path: "/lib64", kind: "dir" },
    ];
    const plan = planJail(TEST_ROOT, TEST_WORK, classic, []);
    expect(plan.systemBinds.map((bind) => bind.name)).toEqual([
      "usr",
      "etc",
      "bin",
      "lib",
      "lib64",
    ]);
    expect(plan.symlinks).toEqual([]);
  });

  it("đường dẫn missing/other bị bỏ qua sạch sẽ — jail thiếu một thư mục còn hơn hỏng cả kế hoạch", () => {
    const sparse: HostPathInfo[] = [
      { path: "/usr", kind: "dir" },
      { path: "/etc", kind: "missing" },
      { path: "/bin", kind: "other" },
      { path: "/lib", kind: "symlink" }, // symlink nhưng thiếu đích — bỏ
    ];
    const plan = planJail(TEST_ROOT, TEST_WORK, sparse, []);
    expect(plan.systemBinds).toEqual([{ source: "/usr", name: "usr" }]);
    expect(plan.symlinks).toEqual([]);
  });
});

describe("jailRootDirFor — vị trí cây gốc jail", () => {
  it("gốc jail nằm ở <gốc hộp cát>/.jail/<tên thư mục việc>/root — NGOÀI thư mục việc", () => {
    expect(jailRootDirFor("/data/sandbox/job-1")).toBe(
      join("/data/sandbox", ".jail", "job-1", "root"),
    );
  });
});

describe("buildJailSetupScript — script dựng gốc chạy trong namespace", () => {
  const script = buildJailSetupScript(testPlan());

  it("tự bind gốc lên chính nó trước, rồi bind hệ thống kèm đường lùi rbind và remount CHỈ-ĐỌC", () => {
    expect(script).toContain('mount --bind "$ROOT" "$ROOT" || exit 31');
    expect(script).toContain(
      'mount --bind /usr "$ROOT/usr" 2>/dev/null || mount --rbind /usr "$ROOT/usr"',
    );
    expect(script).toContain('mount -o remount,ro,bind "$ROOT/usr"');
    expect(script).toContain('mount -o remount,ro,bind "$ROOT/etc"');
  });

  it("gắn từng nút thiết bị, gắn thư mục việc SAU các remount chỉ-đọc (giữ quyền ghi), cuối là chroot + trampoline cd /work", () => {
    expect(script).toContain('mount --bind "/dev/null" "$ROOT/dev/null"');
    expect(script).toContain('mount --bind "/dev/zero" "$ROOT/dev/zero"');
    const workBindAt = script.indexOf('mount --bind "$WORK" "$ROOT/work"');
    const lastRoAt = script.lastIndexOf("remount,ro,bind");
    expect(workBindAt).toBeGreaterThan(lastRoAt);
    expect(script).toContain("export HOME=/work");
    expect(script).toContain(
      `exec chroot "$ROOT" /bin/sh -c 'cd /work || exit 99; exec "$@"' ai-os-job "$@"`,
    );
  });

  it("mọi bước mount đều có mã thoát RIÊNG — tra được bước nào hỏng từ đầu ra của việc", () => {
    const codes = [...script.matchAll(/exit (\d+)/g)].map((m) => m[1]);
    expect(codes.length).toBeGreaterThanOrEqual(8);
    expect(new Set(codes).size).toBe(codes.length);
  });
});

describe("mức jail — ánh xạ mức, ghi chú, cấu trúc lệnh khởi chạy", () => {
  it("levelForCapability: cần cả ba khả năng mới là jail; thiếu file thì namespaces như cũ", () => {
    expect(
      levelForCapability({ network: true, mount: true, filesystem: true }),
    ).toBe("jail");
    expect(
      levelForCapability({ network: true, mount: true, filesystem: false }),
    ).toBe("namespaces");
    expect(levelForCapability({ network: true, mount: true })).toBe(
      "namespaces",
    );
    expect(isolationNote("jail")).toContain("gốc file riêng");
    expect(isolationNote("jail")).toContain("chỉ-đọc");
  });

  it("đường dòng lệnh: unshare cờ đầy đủ → sh -c <script dựng gốc> → ai-os-jail <root> <work> → sh -c <lệnh gốc>", () => {
    const plan = testPlan();
    const launch = buildIsolatedLaunch(
      "echo trong-jail",
      { network: true, mount: true, filesystem: true },
      { jailPlan: plan, filesystemIntent: "enabled" },
    );
    expect(launch.level).toBe("jail");
    expect(launch.file).toBe("unshare");
    expect(launch.args.slice(0, UNSHARE_FULL_ARGS.length)).toEqual([
      ...UNSHARE_FULL_ARGS,
    ]);
    const rest = launch.args.slice(UNSHARE_FULL_ARGS.length);
    expect(rest[0]).toBe("sh");
    expect(rest[1]).toBe("-c");
    expect(rest[2]).toBe(buildJailSetupScript(plan));
    expect(rest[3]).toBe("ai-os-jail");
    expect(rest[4]).toBe(TEST_ROOT);
    expect(rest[5]).toBe(TEST_WORK);
    expect(rest.slice(6)).toEqual(["sh", "-c", "echo trong-jail"]);
    expect(launch.note).toBe(isolationNote("jail"));
  });

  it("đường mảng tham số: argv đích nguyên vẹn ở cuối, sau (root, work)", () => {
    const plan = testPlan();
    const argv = ["node", "-e", "console.log('a b; $(x)')"];
    const launch = buildIsolatedArgvLaunch(
      argv,
      { network: true, mount: true, filesystem: true },
      { jailPlan: plan, filesystemIntent: "enabled" },
    );
    expect(launch.level).toBe("jail");
    expect(launch.file).toBe("unshare");
    expect(launch.args.slice(-argv.length)).toEqual(argv);
    expect(launch.args).toContain(TEST_ROOT);
    expect(launch.args).toContain(TEST_WORK);
  });
});

describe("ghi chú mức file khi dừng ở namespaces — sổ sách nói rõ lý do chưa jail", () => {
  const CAP_NO_FS = { network: true, mount: true };

  it("chủ tắt riêng mức file: ghi chú nêu workerFilesystemIsolation=false và file chưa tách", () => {
    const launch = buildIsolatedLaunch("echo x", CAP_NO_FS, {
      filesystemIntent: "disabled",
    });
    expect(launch.level).toBe("namespaces");
    expect(launch.note).toContain(
      filesystemNoteSuffix("disabled"),
    );
    expect(launch.note).toContain("workerFilesystemIsolation=false");
    expect(launch.note).toContain("đường dẫn tuyệt đối");
  });

  it("máy không dựng được gốc riêng: ghi chú nêu không khả thi trên máy này", () => {
    const launch = buildIsolatedLaunch("echo x", CAP_NO_FS, {
      filesystemIntent: "enabled",
    });
    expect(launch.level).toBe("namespaces");
    expect(launch.note).toContain(filesystemNoteSuffix("infeasible"));
  });

  it("máy đủ khả năng nhưng lần bọc thiếu thư mục việc: ghi chú nêu thiếu thư mục việc", () => {
    const launch = buildIsolatedLaunch(
      "echo x",
      { network: true, mount: true, filesystem: true },
      { filesystemIntent: "enabled" },
    );
    expect(launch.level).toBe("namespaces");
    expect(launch.note).toContain(filesystemNoteSuffix("no-workdir"));
    // Vẫn là lệnh unshare namespaces chạy được — không hỏng luồng:
    expect(launch.file).toBe("unshare");
    expect(launch.args.slice(-3)).toEqual(["sh", "-c", "echo x"]);
  });

  it("đường gọi cũ (không tuỳ chọn): ghi chú giữ nguyên như trước — không thêm hậu tố", () => {
    const launch = buildIsolatedLaunch("echo x", CAP_NO_FS);
    expect(launch.note).toBe(isolationNote("namespaces"));
  });
});

describe("UnshareIsolator — mức jail qua bộ dò jail giả", () => {
  let base: string;
  let workDir: string;

  beforeEach(async () => {
    base = await mkdtemp(join(tmpdir(), "ai-os-jail-isolator-"));
    workDir = join(base, "sandbox", "job-1");
    await mkdir(workDir, { recursive: true });
  });

  afterEach(async () => {
    await rm(base, { recursive: true, force: true });
  });

  function jailIsolator(
    overrides: Partial<{
      filesystemEnabled: boolean;
      pidEnabled: boolean;
      jailProbe: () => Promise<boolean>;
      pidProbe: () => Promise<{ pid: boolean; proc: boolean }>;
      probeScript: (args: string[]) => boolean;
    }> = {},
  ) {
    const jailCalls = { count: 0 };
    const pidCalls = { count: 0 };
    const isolator = new UnshareIsolator({
      enabled: true,
      filesystemEnabled: overrides.filesystemEnabled,
      pidEnabled: overrides.pidEnabled,
      probe: scriptedProbe(overrides.probeScript ?? FULL_OK).probe,
      jailProbe: async () => {
        jailCalls.count += 1;
        return overrides.jailProbe ? overrides.jailProbe() : true;
      },
      // Bộ dò PID giả MẶC ĐỊNH nói "không khả thi": các test jail cũ
      // phải kín và không phụ thuộc máy thật (máy thật tạo được PID
      // namespace sẽ đổi mức thành jail+pid). Test phần PID truyền
      // bộ dò riêng qua overrides.
      pidProbe: async () => {
        pidCalls.count += 1;
        return overrides.pidProbe
          ? overrides.pidProbe()
          : { pid: false, proc: false };
      },
      hostLayout: MERGED_USR_LAYOUT,
      devices: ["null", "zero"],
    });
    return { isolator, jailCalls, pidCalls };
  }

  it("đủ khả năng + có thư mục việc: mức jail, cây gốc được chuẩn bị THẬT trên đĩa, kết quả dò jail được nhớ", async () => {
    const { isolator, jailCalls } = jailIsolator();
    const first = await isolator.wrap("echo mot", { workDir });
    const second = await isolator.wrap("echo hai", { workDir });
    expect(first.level).toBe("jail");
    expect(second.level).toBe("jail");
    expect(jailCalls.count).toBe(1);
    const rootDir = jailRootDirFor(workDir);
    expect(first.args).toContain(rootDir);
    // Cây gốc đã chuẩn bị: thư mục điểm gắn + liên kết merged-usr + file điểm gắn thiết bị:
    expect(existsSync(join(rootDir, "usr"))).toBe(true);
    expect(existsSync(join(rootDir, "work"))).toBe(true);
    expect(lstatSync(join(rootDir, "bin")).isSymbolicLink()).toBe(true);
    expect(existsSync(join(rootDir, "dev", "null"))).toBe(true);
  });

  it("thư mục việc TƯƠNG ĐỐI (kiểu --data ./data): kế hoạch jail vẫn dùng đường dẫn TUYỆT ĐỐI", async () => {
    const { isolator } = jailIsolator();
    const relativeWorkDir = relative(process.cwd(), workDir);
    expect(isAbsolute(relativeWorkDir)).toBe(false);
    const launch = await isolator.wrap("echo x", { workDir: relativeWorkDir });
    expect(launch.level).toBe("jail");
    // Script dựng gốc chạy bằng tiến trình worker có cwd là chính thư
    // mục việc — đường tương đối trong kế hoạch sẽ bị diễn giải lại
    // theo gốc sai (lỗi thật bắt được khi kiểm chứng bản cài v0.2.0:
    // mount báo "mount point does not exist", việc echo thường failed):
    expect(launch.args).toContain(workDir);
    expect(launch.args).toContain(jailRootDirFor(workDir));
    expect(launch.args).not.toContain(relativeWorkDir);
    expect(existsSync(join(jailRootDirFor(workDir), "work"))).toBe(true);
  });

  it("đường argv cũng jail được: argv nguyên vẹn ở cuối dãy", async () => {
    const { isolator } = jailIsolator();
    const launch = await isolator.wrapArgv(["echo", "xin chao"], { workDir });
    expect(launch.level).toBe("jail");
    expect(launch.args.slice(-2)).toEqual(["echo", "xin chao"]);
  });

  it("bộ dò jail nói không: lùi xuống namespaces kèm ghi chú không khả thi — việc vẫn chạy được", async () => {
    const { isolator } = jailIsolator({ jailProbe: async () => false });
    const launch = await isolator.wrap("echo x", { workDir });
    expect(launch.level).toBe("namespaces");
    expect(launch.file).toBe("unshare");
    expect(launch.note).toContain(filesystemNoteSuffix("infeasible"));
  });

  it("tắt riêng mức file theo cấu hình: KHÔNG dò jail, dừng ở namespaces, ghi chú nêu đã tắt", async () => {
    const { isolator, jailCalls } = jailIsolator({
      filesystemEnabled: false,
      jailProbe: async () => {
        throw new Error("không được dò jail khi đã tắt mức file");
      },
    });
    const launch = await isolator.wrap("echo x", { workDir });
    expect(launch.level).toBe("namespaces");
    expect(launch.note).toContain(filesystemNoteSuffix("disabled"));
    expect(jailCalls.count).toBe(0);
  });

  it("thiếu thư mục việc trong bối cảnh: lùi xuống namespaces kèm ghi chú thiếu thư mục việc", async () => {
    const { isolator } = jailIsolator();
    const launch = await isolator.wrap("echo x");
    expect(launch.level).toBe("namespaces");
    expect(launch.note).toContain(filesystemNoteSuffix("no-workdir"));
  });

  it("máy chỉ tách được mạng: KHÔNG dò jail (không mount thì không dựng được gốc), mức network", async () => {
    const { isolator, jailCalls } = jailIsolator({
      probeScript: (args) => !args.includes("--mount"),
      jailProbe: async () => {
        throw new Error("không được dò jail khi thiếu mount namespace");
      },
    });
    const launch = await isolator.wrap("echo x", { workDir });
    expect(launch.level).toBe("network");
    expect(jailCalls.count).toBe(0);
  });
});

// ---------- Mức JAIL+PID: PID namespace trong jail ----------

function testPidPlan(mountProc: boolean): JailPlan {
  return planJail(TEST_ROOT, TEST_WORK, MERGED_USR_LAYOUT, ["null", "zero"], {
    pidNamespace: true,
    mountProc,
  });
}

describe("planJail — tuỳ chọn PID namespace và /proc mới", () => {
  it("có PID + gắn proc: kế hoạch ghi pidNamespace/mountProc và cây gốc có thêm thư mục /proc", () => {
    const plan = testPidPlan(true);
    expect(plan.pidNamespace).toBe(true);
    expect(plan.mountProc).toBe(true);
    expect(plan.dirsToCreate).toContain(join(TEST_ROOT, "proc"));
  });

  it("có PID nhưng không gắn proc: không có thư mục /proc trong cây gốc", () => {
    const plan = testPidPlan(false);
    expect(plan.pidNamespace).toBe(true);
    expect(plan.mountProc).toBe(false);
    expect(plan.dirsToCreate).not.toContain(join(TEST_ROOT, "proc"));
  });

  it("mountProc bị ép về false khi pidNamespace tắt — kế hoạch luôn nhất quán (không namespace riêng thì không có proc mới)", () => {
    const plan = planJail(
      TEST_ROOT,
      TEST_WORK,
      MERGED_USR_LAYOUT,
      [],
      { pidNamespace: false, mountProc: true },
    );
    expect(plan.pidNamespace).toBe(false);
    expect(plan.mountProc).toBe(false);
  });

  it("không truyền tuỳ chọn (đường gọi cũ): cả hai đều false — kế hoạch jail thường nguyên vẹn", () => {
    const plan = testPlan();
    expect(plan.pidNamespace).toBe(false);
    expect(plan.mountProc).toBe(false);
  });
});

describe("buildJailSetupScript — bước gắn /proc mới", () => {
  it("kế hoạch có mountProc: script gắn proc SAU bước bind thư mục việc, bằng mã thoát riêng", () => {
    const script = buildJailSetupScript(testPidPlan(true));
    expect(script).toContain('mount -t proc proc "$ROOT/proc"');
    const workBindAt = script.indexOf('mount --bind "$WORK" "$ROOT/work"');
    const procAt = script.indexOf('mount -t proc proc "$ROOT/proc"');
    expect(procAt).toBeGreaterThan(workBindAt);
    const codes = [...script.matchAll(/exit (\d+)/g)].map((m) => m[1]);
    expect(new Set(codes).size).toBe(codes.length);
  });

  it("kế hoạch không mountProc: script KHÔNG có bước gắn proc — jail không có /proc như trước", () => {
    const script = buildJailSetupScript(testPidPlan(false));
    expect(script).not.toContain("mount -t proc");
    expect(buildJailSetupScript(testPlan())).not.toContain("mount -t proc");
  });
});

describe("mức jail+pid — ánh xạ mức, cờ unshare, ghi chú", () => {
  it("levelForCapability: đủ bốn khả năng mới là jail+pid; thiếu pid thì jail; pidProc không đổi mức", () => {
    expect(
      levelForCapability({
        network: true,
        mount: true,
        filesystem: true,
        pid: true,
        pidProc: true,
      }),
    ).toBe("jail+pid");
    expect(
      levelForCapability({
        network: true,
        mount: true,
        filesystem: true,
        pid: true,
        pidProc: false,
      }),
    ).toBe("jail+pid");
    expect(
      levelForCapability({
        network: true,
        mount: true,
        filesystem: true,
        pid: false,
      }),
    ).toBe("jail");
    expect(isolationNote("jail+pid")).toContain("namespace tiến trình riêng");
    expect(isolationNote("jail+pid")).toContain("không gửi tín hiệu được");
  });

  it("unshareJailArgs: có PID thì --pid --fork nằm ngay sau dãy cờ đầy đủ; không thì đúng dãy cũ", () => {
    expect(unshareJailArgs(true)).toEqual([
      ...UNSHARE_FULL_ARGS,
      ...UNSHARE_PID_ARGS,
    ]);
    expect(unshareJailArgs(false)).toEqual([...UNSHARE_FULL_ARGS]);
  });

  it("đường dòng lệnh: unshare <cờ đầy đủ> --pid --fork → sh -c <script> → ... → sh -c <lệnh gốc>, mức jail+pid", () => {
    const plan = testPidPlan(true);
    const launch = buildIsolatedLaunch(
      "echo trong-jail-pid",
      { network: true, mount: true, filesystem: true, pid: true, pidProc: true },
      { jailPlan: plan, filesystemIntent: "enabled", pidIntent: "enabled" },
    );
    expect(launch.level).toBe("jail+pid");
    expect(launch.file).toBe("unshare");
    expect(launch.args.slice(0, UNSHARE_FULL_ARGS.length)).toEqual([
      ...UNSHARE_FULL_ARGS,
    ]);
    expect(
      launch.args.slice(
        UNSHARE_FULL_ARGS.length,
        UNSHARE_FULL_ARGS.length + UNSHARE_PID_ARGS.length,
      ),
    ).toEqual([...UNSHARE_PID_ARGS]);
    expect(launch.args.slice(-3)).toEqual(["sh", "-c", "echo trong-jail-pid"]);
    expect(launch.note).toContain("namespace tiến trình riêng");
    expect(launch.note).toContain(procNoteSuffix("mounted"));
  });

  it("đường mảng tham số: argv nguyên vẹn ở cuối, cờ PID ở đúng chỗ, mức jail+pid", () => {
    const plan = testPidPlan(true);
    const argv = ["node", "-e", "console.log('a b')"];
    const launch = buildIsolatedArgvLaunch(
      argv,
      { network: true, mount: true, filesystem: true, pid: true, pidProc: true },
      { jailPlan: plan, filesystemIntent: "enabled", pidIntent: "enabled" },
    );
    expect(launch.level).toBe("jail+pid");
    expect(launch.args.slice(-argv.length)).toEqual(argv);
    expect(launch.args).toContain("--pid");
    expect(launch.args).toContain("--fork");
  });

  it("có PID namespace nhưng nền tảng chặn mount proc: mức vẫn jail+pid, ghi chú nói rõ /proc không gắn được — không khai khống", () => {
    const plan = testPidPlan(false);
    const launch = buildIsolatedLaunch(
      "echo x",
      { network: true, mount: true, filesystem: true, pid: true, pidProc: false },
      { jailPlan: plan, filesystemIntent: "enabled", pidIntent: "enabled" },
    );
    expect(launch.level).toBe("jail+pid");
    expect(launch.note).toContain(procNoteSuffix("infeasible"));
    expect(launch.note).not.toContain(procNoteSuffix("mounted"));
  });
});

describe("ghi chú phần PID khi dừng ở jail — sổ sách nói rõ vì sao chưa tách namespace tiến trình", () => {
  const CAP_JAIL_NO_PID = {
    network: true,
    mount: true,
    filesystem: true,
    pid: false,
  };

  it("máy không tạo được PID namespace (ý định bật): ghi chú nêu không khả thi + dùng chung namespace tiến trình", () => {
    const launch = buildIsolatedLaunch("echo x", CAP_JAIL_NO_PID, {
      jailPlan: testPlan(),
      filesystemIntent: "enabled",
      pidIntent: "enabled",
    });
    expect(launch.level).toBe("jail");
    expect(launch.note).toContain(pidNoteSuffix("infeasible"));
    expect(launch.note).toContain("dùng chung namespace tiến trình");
    // Không có cờ PID trong lệnh khởi chạy:
    expect(launch.args).not.toContain("--pid");
  });

  it("chủ tắt riêng phần PID: ghi chú nêu workerPidIsolation=false", () => {
    const launch = buildIsolatedLaunch("echo x", CAP_JAIL_NO_PID, {
      jailPlan: testPlan(),
      filesystemIntent: "enabled",
      pidIntent: "disabled",
    });
    expect(launch.level).toBe("jail");
    expect(launch.note).toContain(pidNoteSuffix("disabled"));
    expect(launch.note).toContain("workerPidIsolation=false");
  });

  it("đường gọi cũ (không pidIntent): ghi chú jail giữ nguyên — không thêm hậu tố", () => {
    const launch = buildIsolatedLaunch("echo x", CAP_JAIL_NO_PID, {
      jailPlan: testPlan(),
      filesystemIntent: "enabled",
    });
    expect(launch.note).toBe(isolationNote("jail"));
  });
});

describe("UnshareIsolator — phần PID qua bộ dò PID giả", () => {
  let base: string;
  let workDir: string;

  // Helper cục bộ (helper jailIsolator của describe jail ở trên nằm
  // trong phạm vi của describe đó): bộ dò gốc + bộ dò jail giả đều
  // "được hết", bộ dò PID giả do từng test quyết định.
  function pidIsolator(
    overrides: Partial<{
      pidEnabled: boolean;
      jailProbe: () => Promise<boolean>;
      pidProbe: () => Promise<{ pid: boolean; proc: boolean }>;
    }> = {},
  ) {
    const pidCalls = { count: 0 };
    const isolator = new UnshareIsolator({
      enabled: true,
      pidEnabled: overrides.pidEnabled,
      probe: scriptedProbe(FULL_OK).probe,
      jailProbe: async () =>
        overrides.jailProbe ? overrides.jailProbe() : true,
      pidProbe: async () => {
        pidCalls.count += 1;
        return overrides.pidProbe
          ? overrides.pidProbe()
          : { pid: false, proc: false };
      },
      hostLayout: MERGED_USR_LAYOUT,
      devices: ["null", "zero"],
    });
    return { isolator, pidCalls };
  }

  beforeEach(async () => {
    base = await mkdtemp(join(tmpdir(), "ai-os-jail-pid-isolator-"));
    workDir = join(base, "sandbox", "job-1");
    await mkdir(workDir, { recursive: true });
  });

  afterEach(async () => {
    await rm(base, { recursive: true, force: true });
  });

  it("dò PID đủ cả proc: mức jail+pid, cờ --pid --fork trong lệnh, cây gốc có /proc, kết quả dò PID được NHỚ", async () => {
    const { isolator, pidCalls } = pidIsolator({
      pidProbe: async () => ({ pid: true, proc: true }),
    });
    const first = await isolator.wrap("echo mot", { workDir });
    const second = await isolator.wrap("echo hai", { workDir });
    expect(first.level).toBe("jail+pid");
    expect(second.level).toBe("jail+pid");
    expect(pidCalls.count).toBe(1);
    expect(first.args).toContain("--pid");
    expect(first.args).toContain("--fork");
    expect(first.note).toContain(procNoteSuffix("mounted"));
    const rootDir = jailRootDirFor(workDir);
    expect(existsSync(join(rootDir, "proc"))).toBe(true);
  });

  it("dò PID có namespace nhưng không gắn được proc: mức jail+pid, script KHÔNG có bước mount proc, ghi chú nói rõ", async () => {
    const { isolator } = pidIsolator({
      pidProbe: async () => ({ pid: true, proc: false }),
    });
    const launch = await isolator.wrap("echo x", { workDir });
    expect(launch.level).toBe("jail+pid");
    expect(launch.args).toContain("--pid");
    const scriptArg = launch.args.find((arg) => arg.includes("chroot"));
    expect(scriptArg).toBeDefined();
    expect(scriptArg).not.toContain("mount -t proc");
    expect(launch.note).toContain(procNoteSuffix("infeasible"));
  });

  it("đường argv cũng lên jail+pid được: argv nguyên vẹn ở cuối dãy", async () => {
    const { isolator } = pidIsolator({
      pidProbe: async () => ({ pid: true, proc: true }),
    });
    const launch = await isolator.wrapArgv(["echo", "xin chao"], { workDir });
    expect(launch.level).toBe("jail+pid");
    expect(launch.args.slice(-2)).toEqual(["echo", "xin chao"]);
    expect(launch.args).toContain("--pid");
  });

  it("dò PID nói không: lùi xuống jail thường kèm ghi chú không khả thi — việc vẫn chạy được, không có cờ --pid", async () => {
    const { isolator } = pidIsolator({
      pidProbe: async () => ({ pid: false, proc: false }),
    });
    const launch = await isolator.wrap("echo x", { workDir });
    expect(launch.level).toBe("jail");
    expect(launch.args).not.toContain("--pid");
    expect(launch.note).toContain(pidNoteSuffix("infeasible"));
  });

  it("tắt riêng phần PID theo cấu hình: KHÔNG dò PID, dừng ở jail, ghi chú nêu đã tắt", async () => {
    const { isolator, pidCalls } = pidIsolator({
      pidEnabled: false,
      pidProbe: async () => {
        throw new Error("không được dò PID khi đã tắt phần PID");
      },
    });
    const launch = await isolator.wrap("echo x", { workDir });
    expect(launch.level).toBe("jail");
    expect(launch.note).toContain(pidNoteSuffix("disabled"));
    expect(pidCalls.count).toBe(0);
  });

  it("mức jail không khả thi (dò jail nói không): KHÔNG dò PID — không jail thì không có PID trong jail", async () => {
    const { isolator, pidCalls } = pidIsolator({
      jailProbe: async () => false,
      pidProbe: async () => {
        throw new Error("không được dò PID khi jail không khả thi");
      },
    });
    const launch = await isolator.wrap("echo x", { workDir });
    expect(launch.level).toBe("namespaces");
    expect(pidCalls.count).toBe(0);
  });
});

describe("mở mạng theo cấu hình chủ (agentAllowNetwork) — cải tiến 22", () => {
  it("networkAllowedNote: tiền tố nổi bật + thay khẳng định mạng tắt thành mạng bật", () => {
    const noted = networkAllowedNote(isolationNote("namespaces"));
    expect(noted.startsWith(NETWORK_ALLOWED_NOTE_PREFIX)).toBe(true);
    expect(noted).toContain("mạng bật");
    expect(noted).not.toContain("mạng tắt");
    // Mức không khẳng định gì về mạng (none): chỉ thêm tiền tố.
    const noneNoted = networkAllowedNote(isolationNote("none"));
    expect(noneNoted.startsWith(NETWORK_ALLOWED_NOTE_PREFIX)).toBe(true);
  });

  it("argv mức namespaces + mở mạng: dãy unshare KHÔNG còn --net, các cờ khác nguyên, ghi chú nói mạng BẬT", () => {
    const launch = buildIsolatedArgvLaunch(["my-agent", "run"], {
      network: true,
      mount: true,
      filesystem: false,
    }, { networkAllowed: true });
    expect(launch.level).toBe("namespaces");
    expect(launch.file).toBe("unshare");
    expect(launch.args).not.toContain("--net");
    expect(launch.args).toContain("--mount");
    expect(launch.args).toContain("--kill-child");
    expect(launch.args.slice(-2)).toEqual(["my-agent", "run"]);
    expect(launch.note.startsWith(NETWORK_ALLOWED_NOTE_PREFIX)).toBe(true);
    expect(launch.note).not.toContain("mạng tắt");
  });

  it("dòng lệnh mức namespaces + mở mạng: cũng bỏ --net", () => {
    const launch = buildIsolatedLaunch("echo hi", {
      network: true,
      mount: true,
      filesystem: false,
    }, { networkAllowed: true });
    expect(launch.level).toBe("namespaces");
    expect(launch.args).not.toContain("--net");
    expect(launch.args.slice(-3)).toEqual(["sh", "-c", "echo hi"]);
  });

  it("máy chỉ tách được mạng + mở mạng: mức thật lùi về none, chạy trực tiếp, ghi chú nói rõ", () => {
    const launch = buildIsolatedArgvLaunch(["my-agent"], {
      network: true,
      mount: false,
      filesystem: false,
    }, { networkAllowed: true });
    expect(launch.level).toBe("none");
    expect(launch.file).toBe("my-agent");
    expect(launch.args).toEqual([]);
    expect(launch.note.startsWith(NETWORK_ALLOWED_NOTE_PREFIX)).toBe(true);
  });

  it("mức jail + mở mạng: giữ jail và --pid/--fork, bỏ --net, ghi chú mạng BẬT", () => {
    const plan = planJail(TEST_ROOT, TEST_WORK, MERGED_USR_LAYOUT, ["null"], {
      pidNamespace: true,
      mountProc: false,
    });
    const launch = buildJailArgvLaunch(["my-agent"], plan, {
      networkAllowed: true,
    });
    expect(launch.level).toBe("jail+pid");
    expect(launch.args).not.toContain("--net");
    expect(launch.args).toContain("--pid");
    expect(launch.args).toContain("--fork");
    expect(launch.note.startsWith(NETWORK_ALLOWED_NOTE_PREFIX)).toBe(true);
    expect(launch.note).not.toContain("mạng tắt");
  });

  it("không mở mạng (mặc định): hành vi cũ nguyên vẹn — --net còn đó, ghi chú mạng tắt", () => {
    const launch = buildIsolatedArgvLaunch(["my-agent"], {
      network: true,
      mount: true,
      filesystem: false,
    });
    expect(launch.args).toContain("--net");
    expect(launch.note).toContain("mạng tắt");
    expect(launch.note.startsWith("⚠")).toBe(false);
  });

  it("UnshareIsolator.wrapArgv truyền networkAllowed từ bối cảnh xuống lệnh khởi chạy", async () => {
    const { probe } = scriptedProbe(FULL_OK);
    const isolator = new UnshareIsolator({
      enabled: true,
      filesystemEnabled: false,
      probe,
      jailProbe: async () => false,
    });
    const launch = await isolator.wrapArgv(["my-agent", "run"], {
      workDir: "/data/sandbox/job-1",
      networkAllowed: true,
    });
    expect(launch.level).toBe("namespaces");
    expect(launch.args).not.toContain("--net");
    expect(launch.note.startsWith(NETWORK_ALLOWED_NOTE_PREFIX)).toBe(true);
  });
});
