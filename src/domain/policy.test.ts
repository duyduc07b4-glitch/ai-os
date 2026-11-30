import { createJob, type Job } from "./job.js";
import { defaultPolicyConfig, evaluateJob, planCycle } from "./policy.js";

function job(commandLine: string, cost = 1): Job {
  return createJob({
    id: `job-${commandLine}`,
    title: commandLine,
    kind: "shell",
    commandLine,
    cost,
    createdAt: "2026-11-28T00:00:00.000Z",
  });
}

describe("evaluateJob — cổng chính sách soi hành động bị cấm", () => {
  it("chặn việc chứa lệnh phá huỷ rm -rf", () => {
    const decision = evaluateJob(job("rm -rf /tmp/x"), defaultPolicyConfig);
    expect(decision.allowed).toBe(false);
    if (!decision.allowed) {
      expect(decision.reason).toContain("rm -rf");
    }
  });

  it("chặn việc leo quyền sudo và việc tải mạng bằng curl", () => {
    expect(evaluateJob(job("sudo ls"), defaultPolicyConfig).allowed).toBe(
      false,
    );
    expect(
      evaluateJob(job("curl https://example.com"), defaultPolicyConfig)
        .allowed,
    ).toBe(false);
  });

  it("cho qua việc an toàn: xem giờ và dung lượng đĩa", () => {
    expect(evaluateJob(job("date"), defaultPolicyConfig).allowed).toBe(true);
    expect(evaluateJob(job("df -h ."), defaultPolicyConfig).allowed).toBe(
      true,
    );
  });

  it("so khớp không phân biệt hoa thường", () => {
    expect(evaluateJob(job("RM -RF /"), defaultPolicyConfig).allowed).toBe(
      false,
    );
  });

  it("(d, cải tiến 27) lệnh kiểm chứng trúng danh sách cấm bị chặn y như lệnh chính — lý do nói rõ là lệnh kiểm chứng", () => {
    // Lệnh chính sạch nhưng lệnh KIỂM CHỨNG nguy hiểm: cổng vẫn chặn,
    // vì kiểm chứng chạy bằng cùng quyền như lệnh chính.
    const verifyJob = createJob({
      id: "job-verify-cam",
      title: "Việc kiểm chứng nguy hiểm",
      kind: "shell",
      commandLine: "date",
      cost: 1,
      createdAt: "2026-11-28T00:00:00.000Z",
      verifyCommand: "rm -rf /tmp/x",
    });
    const decision = evaluateJob(verifyJob, defaultPolicyConfig);
    expect(decision.allowed).toBe(false);
    if (!decision.allowed) {
      expect(decision.reason).toContain("Lệnh kiểm chứng");
      expect(decision.reason).toContain("rm -rf");
    }
  });

  it("(d, cải tiến 27) lệnh kiểm chứng sạch thì qua cổng bình thường", () => {
    const verifyJob = createJob({
      id: "job-verify-sach",
      title: "Việc kiểm chứng sạch",
      kind: "shell",
      commandLine: "date",
      cost: 1,
      createdAt: "2026-11-28T00:00:00.000Z",
      verifyCommand: "grep -q ok",
    });
    expect(evaluateJob(verifyJob, defaultPolicyConfig).allowed).toBe(true);
  });
});

describe("planCycle — trần số việc và ngân sách mỗi chu kỳ", () => {
  it("không nhận quá maxJobsPerCycle việc, phần còn lại bị hoãn", () => {
    const config = { ...defaultPolicyConfig, maxJobsPerCycle: 2 };
    const plan = planCycle([job("a"), job("b"), job("c")], config);
    expect(plan.selected.map((j) => j.commandLine)).toEqual(["a", "b"]);
    expect(plan.deferred.map((j) => j.commandLine)).toEqual(["c"]);
  });

  it("dừng nhận khi chạm trần ngân sách, kể cả còn slot việc", () => {
    const config = {
      ...defaultPolicyConfig,
      maxJobsPerCycle: 10,
      budgetPerCycle: 3,
    };
    const plan = planCycle([job("a", 2), job("b", 2), job("c", 1)], config);
    expect(plan.selected.map((j) => j.commandLine)).toEqual(["a", "c"]);
    expect(plan.spentBudget).toBe(3);
    expect(plan.deferred.map((j) => j.commandLine)).toEqual(["b"]);
  });

  it("bỏ qua việc không còn ở trạng thái queued", () => {
    const done = { ...job("a"), status: "done" as const };
    const plan = planCycle([done, job("b")], defaultPolicyConfig);
    expect(plan.selected.map((j) => j.commandLine)).toEqual(["b"]);
  });
});

function pjob(commandLine: string, priority: number, createdAt: string): Job {
  return createJob({
    id: `job-${commandLine}`,
    title: commandLine,
    kind: "shell",
    commandLine,
    cost: 1,
    createdAt,
    priority,
  });
}

describe("planCycle — độ ưu tiên việc", () => {
  it("việc không khai báo ưu tiên thì mặc định priority 0, maxRetries 0, attempts 0", () => {
    const plain = job("plain");
    expect(plain.priority).toBe(0);
    expect(plain.maxRetries).toBe(0);
    expect(plain.attempts).toBe(0);
  });

  it("nhận việc ưu tiên cao trước, dù việc đó được nạp sau", () => {
    const plan = planCycle(
      [
        pjob("low", 0, "2026-11-28T00:00:01.000Z"),
        pjob("high", 5, "2026-11-28T00:00:02.000Z"),
        pjob("mid", 3, "2026-11-28T00:00:03.000Z"),
      ],
      defaultPolicyConfig,
    );
    expect(plan.selected.map((j) => j.commandLine)).toEqual([
      "high",
      "mid",
      "low",
    ]);
  });

  it("cùng mức ưu tiên: việc tạo trước (cũ hơn) chạy trước", () => {
    const plan = planCycle(
      [
        pjob("b", 2, "2026-11-28T00:00:02.000Z"),
        pjob("a", 2, "2026-11-28T00:00:01.000Z"),
        pjob("c", 2, "2026-11-28T00:00:03.000Z"),
      ],
      defaultPolicyConfig,
    );
    expect(plan.selected.map((j) => j.commandLine)).toEqual(["a", "b", "c"]);
  });

  it("ưu tiên quyết định cả khi chạm trần số việc: việc ưu tiên cao chiếm slot", () => {
    const config = { ...defaultPolicyConfig, maxJobsPerCycle: 1 };
    const plan = planCycle(
      [
        pjob("low", 0, "2026-11-28T00:00:01.000Z"),
        pjob("high", 9, "2026-11-28T00:00:02.000Z"),
      ],
      config,
    );
    expect(plan.selected.map((j) => j.commandLine)).toEqual(["high"]);
    expect(plan.deferred.map((j) => j.commandLine)).toEqual(["low"]);
  });
});
