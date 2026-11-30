import { createJob, type Job } from "./job.js";
import {
  defaultPolicyConfig,
  effectiveQueueCaps,
  evaluateJob,
  findInvalidInjectionCap,
  findInvalidMemoryWriteCap,
  findInvalidQueues,
  findInvalidTracingExport,
  INJECTION_CAP_RANGES,
  isKnownQueue,
  knownQueueNames,
  MEMORY_WRITE_CAP_RANGES,
  normalizeQueues,
  normalizeTracingExport,
  planCycle,
  QUEUE_CAP_RANGES,
  TRACING_EXPORT_DEFAULT_TIMEOUT_MS,
  TRACING_EXPORT_TIMEOUT_RANGE,
  type PolicyConfig,
} from "./policy.js";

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

describe("trần tiêm vào prompt agent (cải tiến 31) — mặc định + kiểm hợp lệ", () => {
  it("(a) mặc định trong defaultPolicyConfig đúng bằng các hằng số cũ: 3.000 / 8.000 / 1.000 / 4.000", () => {
    expect(defaultPolicyConfig.agentContextPerDependencyChars).toBe(3_000);
    expect(defaultPolicyConfig.agentContextTotalChars).toBe(8_000);
    expect(defaultPolicyConfig.memoryPerEntryChars).toBe(1_000);
    expect(defaultPolicyConfig.memoryTotalChars).toBe(4_000);
  });

  it("(a) cấu hình mặc định và cấu hình đặt trần hợp lệ đều qua kiểm", () => {
    expect(findInvalidInjectionCap(defaultPolicyConfig)).toBeNull();
    const custom: PolicyConfig = {
      ...defaultPolicyConfig,
      agentContextPerDependencyChars: 100,
      agentContextTotalChars: 250,
      memoryPerEntryChars: 50,
      memoryTotalChars: 120,
    };
    expect(findInvalidInjectionCap(custom)).toBeNull();
    // Hai đầu khoảng đều hợp lệ:
    const edges: PolicyConfig = {
      ...defaultPolicyConfig,
      agentContextPerDependencyChars:
        INJECTION_CAP_RANGES.agentContextPerDependencyChars.max,
      agentContextTotalChars: INJECTION_CAP_RANGES.agentContextTotalChars.min,
    };
    expect(findInvalidInjectionCap(edges)).toBeNull();
  });

  it("(c) sai kiểu (chuỗi), số lẻ, 0, âm, quá khoảng đều bị bắt kèm đúng trường + khoảng", () => {
    const cases: {
      patch: Partial<PolicyConfig>;
      field: keyof typeof INJECTION_CAP_RANGES;
    }[] = [
      {
        patch: {
          agentContextPerDependencyChars: "3000" as unknown as number,
        },
        field: "agentContextPerDependencyChars",
      },
      {
        patch: { agentContextTotalChars: 8000.5 },
        field: "agentContextTotalChars",
      },
      { patch: { memoryPerEntryChars: 0 }, field: "memoryPerEntryChars" },
      { patch: { memoryTotalChars: -5 }, field: "memoryTotalChars" },
      {
        patch: { agentContextPerDependencyChars: 100_001 },
        field: "agentContextPerDependencyChars",
      },
      {
        patch: { agentContextTotalChars: 1_000_001 },
        field: "agentContextTotalChars",
      },
      {
        patch: { memoryTotalChars: Number.NaN },
        field: "memoryTotalChars",
      },
    ];
    for (const { patch, field } of cases) {
      const invalid = findInvalidInjectionCap({
        ...defaultPolicyConfig,
        ...patch,
      });
      expect(invalid?.field).toBe(field);
      expect(invalid?.min).toBe(INJECTION_CAP_RANGES[field].min);
      expect(invalid?.max).toBe(INJECTION_CAP_RANGES[field].max);
    }
  });
});

describe("trần ghi bộ nhớ dự án (cải tiến 44) — mặc định + kiểm hợp lệ", () => {
  it("(a) mặc định trong defaultPolicyConfig đúng bằng các hằng số ghi cũ: 5 / 1.000 / 200.000", () => {
    expect(defaultPolicyConfig.memoryWriteMaxEntriesPerRun).toBe(5);
    expect(defaultPolicyConfig.memoryWriteMaxEntryChars).toBe(1_000);
    expect(defaultPolicyConfig.memoryWriteMaxStoreChars).toBe(200_000);
  });

  it("(a) cấu hình mặc định và cấu hình đặt trần ghi hợp lệ đều qua kiểm", () => {
    expect(findInvalidMemoryWriteCap(defaultPolicyConfig)).toBeNull();
    const custom: PolicyConfig = {
      ...defaultPolicyConfig,
      memoryWriteMaxEntriesPerRun: 12,
      memoryWriteMaxEntryChars: 2_500,
      memoryWriteMaxStoreChars: 500_000,
    };
    expect(findInvalidMemoryWriteCap(custom)).toBeNull();
    // Hai đầu khoảng đều hợp lệ:
    const edges: PolicyConfig = {
      ...defaultPolicyConfig,
      memoryWriteMaxEntriesPerRun:
        MEMORY_WRITE_CAP_RANGES.memoryWriteMaxEntriesPerRun.max,
      memoryWriteMaxEntryChars:
        MEMORY_WRITE_CAP_RANGES.memoryWriteMaxEntryChars.min,
      memoryWriteMaxStoreChars:
        MEMORY_WRITE_CAP_RANGES.memoryWriteMaxStoreChars.max,
    };
    expect(findInvalidMemoryWriteCap(edges)).toBeNull();
  });

  it("(c) sai kiểu (chuỗi), số lẻ, 0, âm, quá khoảng đều bị bắt kèm đúng trường + khoảng", () => {
    const cases: {
      patch: Partial<PolicyConfig>;
      field: keyof typeof MEMORY_WRITE_CAP_RANGES;
    }[] = [
      {
        patch: {
          memoryWriteMaxEntriesPerRun: "5" as unknown as number,
        },
        field: "memoryWriteMaxEntriesPerRun",
      },
      {
        patch: { memoryWriteMaxEntryChars: 1000.5 },
        field: "memoryWriteMaxEntryChars",
      },
      { patch: { memoryWriteMaxStoreChars: 0 }, field: "memoryWriteMaxStoreChars" },
      {
        patch: { memoryWriteMaxEntriesPerRun: -1 },
        field: "memoryWriteMaxEntriesPerRun",
      },
      {
        patch: { memoryWriteMaxEntriesPerRun: 1_001 },
        field: "memoryWriteMaxEntriesPerRun",
      },
      {
        patch: { memoryWriteMaxEntryChars: 100_001 },
        field: "memoryWriteMaxEntryChars",
      },
      {
        patch: { memoryWriteMaxStoreChars: 10_000_001 },
        field: "memoryWriteMaxStoreChars",
      },
      {
        patch: { memoryWriteMaxStoreChars: Number.NaN },
        field: "memoryWriteMaxStoreChars",
      },
    ];
    for (const { patch, field } of cases) {
      const invalid = findInvalidMemoryWriteCap({
        ...defaultPolicyConfig,
        ...patch,
      });
      expect(invalid?.field).toBe(field);
      expect(invalid?.min).toBe(MEMORY_WRITE_CAP_RANGES[field].min);
      expect(invalid?.max).toBe(MEMORY_WRITE_CAP_RANGES[field].max);
    }
  });
});

describe("đường xuất vết OTLP (cải tiến 38) — mặc định tắt + kiểm hợp lệ", () => {
  it("mặc định trong defaultPolicyConfig là null (không xuất)", () => {
    expect(defaultPolicyConfig.tracingExport).toBeNull();
  });

  it("(e) vắng hẳn và null tường minh đều hợp lệ (dạng tắt); chuẩn hoá → null", () => {
    expect(findInvalidTracingExport(undefined)).toBeNull();
    expect(findInvalidTracingExport(null)).toBeNull();
    expect(normalizeTracingExport(undefined)).toBeNull();
    expect(normalizeTracingExport(null)).toBeNull();
  });

  it("object hợp lệ qua kiểm; chuẩn hoá điền timeout mặc định khi vắng, giữ nguyên khi có", () => {
    expect(
      findInvalidTracingExport({ url: "http://localhost:4318/v1/traces" }),
    ).toBeNull();
    expect(
      normalizeTracingExport({ url: "http://localhost:4318/v1/traces" }),
    ).toEqual({
      url: "http://localhost:4318/v1/traces",
      timeoutMs: TRACING_EXPORT_DEFAULT_TIMEOUT_MS,
    });
    expect(
      normalizeTracingExport({
        url: "https://collector.example.com:4318/v1/traces",
        timeoutMs: 2500,
      }),
    ).toEqual({
      url: "https://collector.example.com:4318/v1/traces",
      timeoutMs: 2500,
    });
    // Hai đầu khoảng timeout đều hợp lệ:
    expect(
      findInvalidTracingExport({
        url: "http://localhost:4318/v1/traces",
        timeoutMs: TRACING_EXPORT_TIMEOUT_RANGE.min,
      }),
    ).toBeNull();
    expect(
      findInvalidTracingExport({
        url: "http://localhost:4318/v1/traces",
        timeoutMs: TRACING_EXPORT_TIMEOUT_RANGE.max,
      }),
    ).toBeNull();
  });

  it("(e) URL sai bị bắt: không phải chuỗi, rỗng, không parse được, giao thức lạ, thiếu url", () => {
    const badUrls: unknown[] = [
      { url: 4318 },
      { url: "" },
      { url: "khong-phai-url" },
      { url: "ftp://localhost:4318/v1/traces" },
      { timeoutMs: 1000 },
      "http://localhost:4318/v1/traces",
      ["http://localhost:4318/v1/traces"],
    ];
    for (const bad of badUrls) {
      const problem = findInvalidTracingExport(bad);
      expect(problem).not.toBeNull();
      expect(typeof problem).toBe("string");
    }
    expect(findInvalidTracingExport({ url: "khong-phai-url" })).toContain(
      '"url"',
    );
  });

  it("(e) timeoutMs sai bị bắt: 0, dưới min, trên max, số lẻ, chuỗi", () => {
    const badTimeouts: unknown[] = [
      { url: "http://localhost:4318/v1/traces", timeoutMs: 0 },
      {
        url: "http://localhost:4318/v1/traces",
        timeoutMs: TRACING_EXPORT_TIMEOUT_RANGE.min - 1,
      },
      {
        url: "http://localhost:4318/v1/traces",
        timeoutMs: TRACING_EXPORT_TIMEOUT_RANGE.max + 1,
      },
      { url: "http://localhost:4318/v1/traces", timeoutMs: 1500.5 },
      { url: "http://localhost:4318/v1/traces", timeoutMs: "5000" },
    ];
    for (const bad of badTimeouts) {
      const problem = findInvalidTracingExport(bad);
      expect(problem).toContain('"timeoutMs"');
    }
  });
});

function qjob(
  commandLine: string,
  queue: string,
  cost = 1,
  priority = 0,
  createdAt = "2026-11-28T00:00:00.000Z",
): Job {
  return createJob({
    id: `job-${commandLine}`,
    title: commandLine,
    kind: "shell",
    commandLine,
    cost,
    createdAt,
    priority,
    queue,
  });
}

describe("createJob — hàng đợi của việc (cải tiến 47)", () => {
  it("không nêu hàng đợi thì thuộc hàng đợi mặc định \"default\"", () => {
    expect(job("plain").queue).toBe("default");
  });

  it("tên hàng đợi được cắt khoảng trắng hai đầu khi lưu vào hồ sơ", () => {
    expect(qjob("a", "  batch  ").queue).toBe("batch");
  });

  it("tên rỗng / toàn khoảng trắng bị từ chối", () => {
    expect(() => qjob("a", "")).toThrow("Tên hàng đợi không hợp lệ");
    expect(() => qjob("a", "   ")).toThrow("Tên hàng đợi không hợp lệ");
  });

  it("tên chứa ký tự ngoài dạng cho phép (khoảng trắng giữa, ký tự lạ) bị từ chối", () => {
    expect(() => qjob("a", "hàng đợi")).toThrow("Tên hàng đợi không hợp lệ");
    expect(() => qjob("a", "batch!")).toThrow("Tên hàng đợi không hợp lệ");
    expect(() => qjob("a", "-batch")).toThrow("Tên hàng đợi không hợp lệ");
  });

  it("tên quá 64 ký tự bị từ chối; đúng 64 ký tự thì qua", () => {
    expect(() => qjob("a", "q".repeat(65))).toThrow("quá dài");
    expect(qjob("a", "q".repeat(64)).queue).toHaveLength(64);
  });
});

describe("hàng đợi trong cấu hình (cải tiến 47) — khai báo, trần hiệu lực, kiểm hợp lệ", () => {
  const withQueues: PolicyConfig = {
    ...defaultPolicyConfig,
    queues: {
      urgent: { maxJobsPerCycle: 2, budgetPerCycle: 5 },
      batch: { maxJobsPerCycle: 1, budgetPerCycle: 100 },
    },
  };

  it("mặc định trong defaultPolicyConfig là bản đồ rỗng — chỉ có hàng đợi \"default\"", () => {
    expect(defaultPolicyConfig.queues).toEqual({});
    expect(knownQueueNames(defaultPolicyConfig)).toEqual(["default"]);
  });

  it("knownQueueNames: \"default\" đứng đầu, các hàng đợi đã khai xếp sau theo bảng chữ cái", () => {
    expect(knownQueueNames(withQueues)).toEqual([
      "default",
      "batch",
      "urgent",
    ]);
  });

  it("isKnownQueue: \"default\" luôn có; tên khác chỉ có khi đã khai báo", () => {
    expect(isKnownQueue(defaultPolicyConfig, "default")).toBe(true);
    expect(isKnownQueue(defaultPolicyConfig, "batch")).toBe(false);
    expect(isKnownQueue(withQueues, "batch")).toBe(true);
    expect(isKnownQueue(withQueues, "ghost")).toBe(false);
  });

  it("effectiveQueueCaps: hàng đợi đã khai dùng trần riêng; chưa khai (gồm \"default\" chưa đặt riêng) dùng trần toàn cục", () => {
    expect(effectiveQueueCaps(withQueues, "batch")).toEqual({
      maxJobsPerCycle: 1,
      budgetPerCycle: 100,
    });
    expect(effectiveQueueCaps(withQueues, "default")).toEqual({
      maxJobsPerCycle: withQueues.maxJobsPerCycle,
      budgetPerCycle: withQueues.budgetPerCycle,
    });
    // Khai trần riêng cho chính "default" thì trần đó thắng trần toàn cục:
    const customDefault: PolicyConfig = {
      ...defaultPolicyConfig,
      queues: { default: { maxJobsPerCycle: 7, budgetPerCycle: 70 } },
    };
    expect(effectiveQueueCaps(customDefault, "default")).toEqual({
      maxJobsPerCycle: 7,
      budgetPerCycle: 70,
    });
  });

  it("findInvalidQueues: vắng hẳn và bản đồ rỗng đều hợp lệ; bản đồ hợp lệ qua kiểm", () => {
    expect(findInvalidQueues(undefined)).toBeNull();
    expect(findInvalidQueues({})).toBeNull();
    expect(
      findInvalidQueues({
        batch: { maxJobsPerCycle: 2, budgetPerCycle: 50 },
        default: {
          maxJobsPerCycle: QUEUE_CAP_RANGES.maxJobsPerCycle.max,
          budgetPerCycle: QUEUE_CAP_RANGES.budgetPerCycle.min,
        },
      }),
    ).toBeNull();
  });

  it("findInvalidQueues: không phải object (chuỗi, mảng, null, số) bị bắt", () => {
    for (const bad of ["batch", [], null, 42]) {
      expect(findInvalidQueues(bad)).not.toBeNull();
    }
  });

  it("findInvalidQueues: tên hàng đợi sai dạng bị bắt kèm đúng tên", () => {
    const problem = findInvalidQueues({
      "hàng đợi!": { maxJobsPerCycle: 1, budgetPerCycle: 1 },
    });
    expect(problem).toContain('"hàng đợi!"');
  });

  it("findInvalidQueues: mục không phải object, thiếu trường, trần sai đều bị bắt kèm hàng đợi + trường", () => {
    expect(findInvalidQueues({ batch: 5 })).toContain('"batch"');
    expect(
      findInvalidQueues({ batch: { maxJobsPerCycle: 2 } }),
    ).toContain('"budgetPerCycle"');
    const badCaps: unknown[] = [
      { batch: { maxJobsPerCycle: 0, budgetPerCycle: 10 } },
      { batch: { maxJobsPerCycle: 1.5, budgetPerCycle: 10 } },
      {
        batch: {
          maxJobsPerCycle: QUEUE_CAP_RANGES.maxJobsPerCycle.max + 1,
          budgetPerCycle: 10,
        },
      },
      { batch: { maxJobsPerCycle: 2, budgetPerCycle: -1 } },
      { batch: { maxJobsPerCycle: 2, budgetPerCycle: "10" } },
    ];
    for (const bad of badCaps) {
      const problem = findInvalidQueues(bad);
      expect(problem).toContain('"batch"');
    }
    expect(
      findInvalidQueues({ batch: { maxJobsPerCycle: 0, budgetPerCycle: 10 } }),
    ).toContain('"maxJobsPerCycle"');
  });

  it("findInvalidQueues: quá 64 hàng đợi bị bắt", () => {
    const many: Record<string, { maxJobsPerCycle: number; budgetPerCycle: number }> = {};
    for (let i = 0; i < 65; i += 1) {
      many[`q${i}`] = { maxJobsPerCycle: 1, budgetPerCycle: 1 };
    }
    expect(findInvalidQueues(many)).toContain("64");
  });

  it("normalizeQueues: vắng → bản đồ rỗng; mỗi mục chỉ giữ hai trường trần, bỏ khoá lạ", () => {
    expect(normalizeQueues(undefined)).toEqual({});
    expect(
      normalizeQueues({
        batch: { maxJobsPerCycle: 2, budgetPerCycle: 50, lạ: true },
      }),
    ).toEqual({ batch: { maxJobsPerCycle: 2, budgetPerCycle: 50 } });
  });
});

describe("planCycle — nhiều hàng đợi (cải tiến 47)", () => {
  const config: PolicyConfig = {
    ...defaultPolicyConfig,
    maxJobsPerCycle: 10,
    budgetPerCycle: 100,
    queues: {
      batch: { maxJobsPerCycle: 1, budgetPerCycle: 100 },
      urgent: { maxJobsPerCycle: 3, budgetPerCycle: 4 },
    },
  };

  it("trần số việc RIÊNG của hàng đợi được tôn trọng: batch chỉ nhận 1 việc dù trần toàn cục còn rộng", () => {
    const plan = planCycle(
      [qjob("d1", "default"), qjob("b1", "batch"), qjob("b2", "batch")],
      config,
    );
    expect(plan.selected.map((j) => j.commandLine)).toEqual(["d1", "b1"]);
    expect(plan.deferred.map((j) => j.commandLine)).toEqual(["b2"]);
    expect(plan.spentByQueue).toEqual({ default: 1, batch: 1 });
    expect(plan.spentBudget).toBe(2);
  });

  it("trần ngân sách RIÊNG của hàng đợi được tôn trọng: urgent ngân sách 4 chỉ nhận việc vừa 4", () => {
    const plan = planCycle(
      [qjob("u1", "urgent", 3), qjob("u2", "urgent", 3), qjob("u3", "urgent", 1)],
      config,
    );
    // u1 (3) vào; u2 (3) vượt ngân sách riêng còn lại (1) nên bị bỏ
    // qua; u3 (1) rẻ hơn vẫn vào được — như kỷ luật ngân sách cũ.
    expect(plan.selected.map((j) => j.commandLine)).toEqual(["u1", "u3"]);
    expect(plan.deferred.map((j) => j.commandLine)).toEqual(["u2"]);
    expect(plan.spentByQueue).toEqual({ urgent: 4 });
  });

  it("trần TOÀN CỤC vẫn chặn tổng: trần riêng khai lớn hơn cũng không vượt được trần toàn cục", () => {
    const wide: PolicyConfig = {
      ...defaultPolicyConfig,
      maxJobsPerCycle: 3,
      budgetPerCycle: 100,
      queues: { batch: { maxJobsPerCycle: 100, budgetPerCycle: 100 } },
    };
    const plan = planCycle(
      [
        qjob("d1", "default"),
        qjob("d2", "default"),
        qjob("b1", "batch"),
        qjob("b2", "batch"),
      ],
      wide,
    );
    expect(plan.selected).toHaveLength(3);
    expect(plan.deferred).toHaveLength(1);
  });

  it("ngân sách TOÀN CỤC vẫn chặn tổng chi phí mọi hàng đợi cộng lại", () => {
    const tight: PolicyConfig = {
      ...defaultPolicyConfig,
      maxJobsPerCycle: 10,
      budgetPerCycle: 3,
      queues: { batch: { maxJobsPerCycle: 10, budgetPerCycle: 1_000 } },
    };
    const plan = planCycle(
      [qjob("d1", "default", 2), qjob("b1", "batch", 2)],
      tight,
    );
    expect(plan.selected.map((j) => j.commandLine)).toEqual(["d1"]);
    expect(plan.spentBudget).toBe(2);
  });

  it("công bằng vòng tròn: hàng đợi đông việc ưu tiên cao KHÔNG chết đói hàng đợi khác khi trần toàn cục còn chỗ", () => {
    const two: PolicyConfig = {
      ...defaultPolicyConfig,
      maxJobsPerCycle: 2,
      budgetPerCycle: 100,
      queues: { batch: { maxJobsPerCycle: 10, budgetPerCycle: 100 } },
    };
    const plan = planCycle(
      [
        qjob("hot1", "default", 1, 99, "2026-11-28T00:00:01.000Z"),
        qjob("hot2", "default", 1, 99, "2026-11-28T00:00:02.000Z"),
        qjob("hot3", "default", 1, 99, "2026-11-28T00:00:03.000Z"),
        qjob("calm", "batch", 1, 0, "2026-11-28T00:00:04.000Z"),
      ],
      two,
    );
    // Vòng 1: default nhận hot1, batch nhận calm — việc ưu tiên
    // thấp của batch vẫn được chạy trong chu kỳ này thay vì chờ
    // cả ba việc ưu tiên 99 của default.
    expect(plan.selected.map((j) => j.commandLine)).toEqual([
      "hot1",
      "calm",
    ]);
    expect(plan.deferred.map((j) => j.commandLine)).toEqual([
      "hot2",
      "hot3",
    ]);
  });

  it("thứ tự chọn là vòng tròn giữa các hàng đợi: d1, b1, d2, b2", () => {
    const plan = planCycle(
      [
        qjob("d1", "default", 1, 0, "2026-11-28T00:00:01.000Z"),
        qjob("d2", "default", 1, 0, "2026-11-28T00:00:02.000Z"),
        qjob("b1", "batch", 1, 0, "2026-11-28T00:00:03.000Z"),
        qjob("b2", "batch", 1, 0, "2026-11-28T00:00:04.000Z"),
      ],
      { ...config, queues: { batch: { maxJobsPerCycle: 10, budgetPerCycle: 100 } } },
    );
    expect(plan.selected.map((j) => j.commandLine)).toEqual([
      "d1",
      "b1",
      "d2",
      "b2",
    ]);
  });

  it("trong TỪNG hàng đợi, ưu tiên vẫn quyết định thứ tự nhận việc", () => {
    const plan = planCycle(
      [
        qjob("low", "batch", 1, 0, "2026-11-28T00:00:01.000Z"),
        qjob("high", "batch", 1, 9, "2026-11-28T00:00:02.000Z"),
      ],
      { ...config, queues: { batch: { maxJobsPerCycle: 1, budgetPerCycle: 100 } } },
    );
    expect(plan.selected.map((j) => j.commandLine)).toEqual(["high"]);
    expect(plan.deferred.map((j) => j.commandLine)).toEqual(["low"]);
  });

  it("việc thuộc hàng đợi CHƯA khai báo trong cấu hình không bao giờ được chọn (hàng rào phòng thủ cho dữ liệu lạ)", () => {
    const plan = planCycle(
      [qjob("g1", "ghost"), qjob("d1", "default")],
      defaultPolicyConfig,
    );
    expect(plan.selected.map((j) => j.commandLine)).toEqual(["d1"]);
    expect(plan.deferred.map((j) => j.commandLine)).toEqual(["g1"]);
  });

  it("không khai hàng đợi nào: kế hoạch y hệt hàng đợi duy nhất như trước, spentByQueue chỉ có \"default\"", () => {
    const plan = planCycle(
      [job("a", 2), job("b", 2), job("c", 1)],
      { ...defaultPolicyConfig, maxJobsPerCycle: 10, budgetPerCycle: 3 },
    );
    expect(plan.selected.map((j) => j.commandLine)).toEqual(["a", "c"]);
    expect(plan.spentByQueue).toEqual({ default: 3 });
  });
});
