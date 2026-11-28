// Test tầng domain cho việc WORKTREE: kiểm tra dạng thư mục nguồn ở
// cổng tạo việc (thuần chuỗi — domain không chạm đĩa) và hồ sơ việc
// mang đúng nguồn + bảng kê rỗng ban đầu. Phần đĩa thật (nguồn tồn
// tại, sao chép, bảng kê) nằm ở src/infra/worktree.test.ts.
import { createJob, validateWorktreeSource, type NewJobInput } from "./job.js";

function baseInput(overrides: Partial<NewJobInput> = {}): NewJobInput {
  return {
    id: "job-wt",
    title: "Việc worktree",
    kind: "shell",
    commandLine: "echo hi",
    cost: 1,
    createdAt: "2026-11-28T00:00:00.000Z",
    ...overrides,
  };
}

describe("validateWorktreeSource — kiểm dạng nguồn worktree (thuần chuỗi)", () => {
  it("đường dẫn tuyệt đối thường: qua, và được chuẩn hoá (gộp . và ..)", () => {
    expect(validateWorktreeSource("/home/ban/du-an")).toBe("/home/ban/du-an");
    expect(validateWorktreeSource("/home/ban/x/../du-an/")).toBe(
      "/home/ban/du-an",
    );
    expect(validateWorktreeSource("  /home/ban/du-an  ")).toBe(
      "/home/ban/du-an",
    );
  });

  it("đường dẫn TƯƠNG ĐỐI: từ chối rõ ràng", () => {
    expect(() => validateWorktreeSource("du-an")).toThrow(/TUYỆT ĐỐI/);
    expect(() => validateWorktreeSource("./du-an")).toThrow(/TUYỆT ĐỐI/);
    expect(() => validateWorktreeSource("")).toThrow(/TUYỆT ĐỐI/);
  });

  it("gốc \"/\" và thư mục cha /home: bị cấm", () => {
    expect(() => validateWorktreeSource("/")).toThrow(/bị cấm/);
    expect(() => validateWorktreeSource("/home")).toThrow(/bị cấm/);
    // /home/<người dùng> thì được — đó là nhà của chính người dùng,
    // dự án nằm trong đó là trường hợp thường.
    expect(validateWorktreeSource("/home/ban")).toBe("/home/ban");
  });

  it("các gốc hệ thống: bằng hoặc nằm trong đều bị cấm", () => {
    for (const bad of [
      "/etc",
      "/etc/nginx",
      "/usr",
      "/usr/lib/node",
      "/bin",
      "/sbin",
      "/lib",
      "/lib64",
      "/proc",
      "/sys",
      "/dev",
      "/boot",
      "/root",
      "/root/du-an",
    ]) {
      expect(() => validateWorktreeSource(bad)).toThrow(/bị cấm/);
    }
    // Tên giống tiền tố nhưng KHÔNG nằm trong gốc cấm thì qua:
    // /et cetera không tồn tại, dùng /home/ban/etc làm ví dụ cùng dạng.
    expect(validateWorktreeSource("/home/ban/etc")).toBe("/home/ban/etc");
  });
});

describe("createJob — hồ sơ việc worktree", () => {
  it("có nguồn: lưu đường dẫn đã chuẩn hoá, bảng kê khởi đầu rỗng", () => {
    const job = createJob(
      baseInput({ worktreeSource: "/home/ban/x/../du-an" }),
    );
    expect(job.worktreeSource).toBe("/home/ban/du-an");
    expect(job.worktreeChanges).toEqual([]);
  });

  it("không nguồn: worktreeSource null, bảng kê rỗng — việc thường như trước", () => {
    const job = createJob(baseInput());
    expect(job.worktreeSource).toBeNull();
    expect(job.worktreeChanges).toEqual([]);
  });

  it("nguồn bị cấm: tạo việc ném lỗi ngay tại cổng nạp", () => {
    expect(() =>
      createJob(baseInput({ worktreeSource: "/etc" })),
    ).toThrow(/bị cấm/);
    expect(() =>
      createJob(baseInput({ worktreeSource: "tuong-doi" })),
    ).toThrow(/TUYỆT ĐỐI/);
  });
});
