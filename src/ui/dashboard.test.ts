// Test bảng điều khiển web (có xác thực, điều khiển được).
// Kho giả định nghĩa ngay trong test (lớp ui không được import infra —
// cổng dependency-cruiser áp dụng cả cho file test). Kịch bản dựng một
// nhân thật chạy trên kho giả: có việc done, việc bị cổng chặn, việc
// failed hết lượt thử lại và việc còn queued — rồi kiểm chứng trang
// HTML chứa đúng các số đó; trang hiển thị thuần (không phiên) không
// chứa form/nút ghi nào; và qua HTTP thật: chưa xác thực → 401 ở mọi
// đường, POST thiếu CSRF → 403, các hành động điều khiển (thêm/huỷ/
// chạy lại/STOP) đi qua đúng cổng của nhân và ghi nhật ký dashboard.*.
import { request, type IncomingHttpHeaders } from "node:http";
import { createJob, type Job } from "../domain/job.js";
import {
  computeEntryHash,
  GENESIS_PREV_HASH,
} from "../domain/journalChain.js";
import { Kernel } from "../domain/kernel.js";
import type {
  Clock,
  Hasher,
  IdGen,
  Journal,
  JournalEntry,
  JobStore,
  Sleeper,
  StopSignal,
  TraceSpan,
  TraceStore,
  WorkerResult,
  WorkerRunner,
} from "../domain/ports.js";
import { defaultPolicyConfig } from "../domain/policy.js";
import { buildStatusReport } from "../domain/report.js";
import { computeRunStats } from "../domain/stats.js";
import { buildRunSpans } from "../domain/tracing.js";
import {
  durationLabel,
  fetchDashboardPage,
  renderDashboardPage,
  renderJobOutputsSection,
  renderTraceTimelineSection,
  startDashboardServer,
  type DashboardDeps,
} from "./dashboard.js";

// --- Bản giả hạ tầng, cài ngay trong test. ---

/** Băm giả xác định: đủ để chuỗi băm tự nhất quán khi kiểm chứng. */
class StubHasher implements Hasher {
  sha256(text: string): string {
    let h1 = 0x811c9dc5;
    let h2 = 0x01000193;
    for (let i = 0; i < text.length; i += 1) {
      const c = text.charCodeAt(i);
      h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
      h2 = Math.imul(h2 + c, 0x85ebca6b) >>> 0;
    }
    return (
      h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0")
    );
  }
}

class FakeJobStore implements JobStore {
  private jobs: Job[] = [];
  async load(): Promise<Job[]> {
    return [...this.jobs];
  }
  async save(jobs: Job[]): Promise<void> {
    this.jobs = [...jobs];
  }
}

/** Nhật ký giả nối chuỗi băm khi ghi, đúng như FileJournal ở infra. */
class FakeJournal implements Journal {
  private entries: JournalEntry[] = [];
  private lastHash = GENESIS_PREV_HASH;
  constructor(private readonly hasher: Hasher) {}
  async append(entry: JournalEntry): Promise<void> {
    const hash = computeEntryHash(this.hasher, this.lastHash, entry);
    this.entries.push({ ...entry, hash });
    this.lastHash = hash;
  }
  async recent(limit: number): Promise<JournalEntry[]> {
    return this.entries.slice(-limit);
  }
  async all(): Promise<JournalEntry[]> {
    return [...this.entries];
  }
  /** Sửa nội dung một mục mà không sửa băm — để thử phát hiện gãy chuỗi. */
  tamper(index: number, message: string): void {
    const entry = this.entries[index];
    if (entry) {
      this.entries[index] = { ...entry, message };
    }
  }
}

class FakeWorker implements WorkerRunner {
  async run(job: Job): Promise<WorkerResult> {
    if (job.commandLine.includes("fake-fail")) {
      return { ok: false, exitCode: 1, output: "fake: lỗi theo kịch bản." };
    }
    return { ok: true, exitCode: 0, output: "fake: chạy xong." };
  }
}

class FakeClock implements Clock {
  private tick = 0;
  nowIso(): string {
    this.tick += 1;
    return new Date(Date.UTC(2026, 10, 28, 0, 0, this.tick)).toISOString();
  }
}

class SeqIdGen implements IdGen {
  private n = 0;
  next(): string {
    this.n += 1;
    return `job-test-${this.n}`;
  }
}

class FakeStopSignal implements StopSignal {
  stopped = false;
  async isStopped(): Promise<boolean> {
    return this.stopped;
  }
}

interface Fixture {
  deps: DashboardDeps;
  kernel: Kernel;
  journal: FakeJournal;
  stop: FakeStopSignal;
}

function makeFixture(): Fixture {
  const hasher = new StubHasher();
  const store = new FakeJobStore();
  const journal = new FakeJournal(hasher);
  const stop = new FakeStopSignal();
  const kernel = new Kernel({
    store,
    journal,
    stopSignal: stop,
    // Cả worker shell (bản giả): việc thêm QUA WEB luôn là việc shell,
    // nên hàng giả phải có bộ chạy shell thì việc web mới chạy được qua nhân.
    workers: { mock: new FakeWorker(), shell: new FakeWorker() },
    clock: new FakeClock(),
    idGen: new SeqIdGen(),
    sleeper: { sleep: () => Promise.resolve() } satisfies Sleeper,
    config: defaultPolicyConfig,
  });
  const deps: DashboardDeps = {
    kernel,
    journal,
    hasher,
    config: defaultPolicyConfig,
    isStopped: () => stop.isStopped(),
    engageStop: () => {
      stop.stopped = true;
      return Promise.resolve();
    },
    authToken: TEST_TOKEN,
  };
  return { deps, kernel, journal, stop };
}

/** Token xác thực dùng trong mọi test HTTP — cố ý dễ nhận diện để rà soát rò rỉ. */
const TEST_TOKEN = "token-test-bi-mat-123";

/**
 * Kịch bản chung: 1 việc done (ưu tiên 5), 1 việc bị cổng chặn,
 * 1 việc failed sau 2 lần thử lại, 1 việc còn queued (nạp sau khi chạy).
 */
async function seedScenario(fx: Fixture): Promise<void> {
  await fx.kernel.enqueue({
    title: "Việc xong xuôi",
    kind: "mock",
    commandLine: "echo ok",
    priority: 5,
  });
  await fx.kernel.enqueue({
    title: "Việc bị cấm",
    kind: "mock",
    commandLine: "rm -rf /tmp/ai-os-test",
  });
  await fx.kernel.enqueue({
    title: "Việc hay lỗi",
    kind: "mock",
    commandLine: "fake-fail",
    maxRetries: 2,
  });
  await fx.kernel.runHeartbeat(3);
  await fx.kernel.enqueue({
    title: "Việc còn chờ",
    kind: "mock",
    commandLine: "echo later",
    priority: 1,
  });
}

describe("Bảng trạng thái web — nội dung từ kho giả", () => {
  it("hiện đúng số việc theo từng trạng thái và tổng số", async () => {
    const fx = makeFixture();
    await seedScenario(fx);
    const html = await fetchDashboardPage(fx.deps);
    expect(html).toContain("<td>queued</td><td>1</td>");
    expect(html).toContain("<td>running</td><td>0</td>");
    expect(html).toContain("<td>done</td><td>1</td>");
    expect(html).toContain("<td>failed</td><td>1</td>");
    expect(html).toContain("<td>blocked</td><td>1</td>");
    expect(html).toContain("Tổng số việc: <strong>4</strong>");
  });

  it("liệt kê việc gần nhất: mới trước, kèm trạng thái, ưu tiên và số lần thử lại", async () => {
    const fx = makeFixture();
    await seedScenario(fx);
    const html = await fetchDashboardPage(fx.deps);
    expect(html).toContain(
      "<td>Việc xong xuôi</td><td>done</td><td>5</td><td>0/0</td>",
    );
    expect(html).toContain(
      "<td>Việc bị cấm</td><td>blocked</td><td>0</td><td>0/0</td>",
    );
    expect(html).toContain(
      "<td>Việc hay lỗi</td><td>failed</td><td>0</td><td>2/2</td>",
    );
    expect(html).toContain(
      "<td>Việc còn chờ</td><td>queued</td><td>1</td><td>0/0</td>",
    );
    // Việc nạp sau cùng (tạo muộn nhất) phải đứng đầu danh sách.
    expect(html.indexOf("Việc còn chờ")).toBeLessThan(
      html.indexOf("Việc xong xuôi"),
    );
  });

  it("hiện lịch tuần/tháng của việc trong cột Lịch, cùng cách viết với CLI list", async () => {
    const fx = makeFixture();
    await fx.kernel.enqueue({
      title: "Việc hằng tuần",
      kind: "mock",
      commandLine: "echo weekly",
      weeklyDay: 1,
      weeklyAt: "09:00",
    });
    await fx.kernel.enqueue({
      title: "Việc hằng tháng",
      kind: "mock",
      commandLine: "echo monthly",
      monthlyDay: 15,
      monthlyAt: "09:00",
    });
    const html = await fetchDashboardPage(fx.deps);
    expect(html).toContain("<th>Lịch</th>");
    // Đồng hồ giả của fixture bắt đầu 28/11/2026 (Thứ bảy) giờ UTC:
    // thứ hai kế tiếp là 30/11, ngày 15 kế tiếp là 15/12.
    expect(html).toContain(
      "hằng tuần mon 09:00, chạy tiếp: 2026-11-30T09:00:00.000Z",
    );
    expect(html).toContain(
      "hằng tháng ngày 15 09:00, chạy tiếp: 2026-12-15T09:00:00.000Z",
    );
    // Chuỗi băm nhật ký vẫn nguyên vẹn sau khi ghi các sự kiện của hai
    // loại lịch mới (job.enqueued kèm ghi chú lịch tuần/tháng).
    expect(html).toContain("NGUYÊN VẸN");
    expect(html).not.toContain("GÃY CHUỖI");
  });

  it("hiện lịch cron của việc trong cột Lịch, cùng cách viết với CLI list (cải tiến 46)", async () => {
    const fx = makeFixture();
    await fx.kernel.enqueue({
      title: "Việc theo cron",
      kind: "mock",
      commandLine: "echo cron",
      cronExpr: "0 9 * * 1",
    });
    const html = await fetchDashboardPage(fx.deps);
    // Đồng hồ giả của fixture bắt đầu Thứ bảy 28/11/2026 giờ UTC:
    // Thứ hai kế tiếp theo biểu thức là 30/11 lúc 09:00Z. Dấu ngoặc
    // kép quanh biểu thức bị escapeHtml đổi thành &quot; trên trang.
    expect(html).toContain(
      "lịch cron &quot;0 9 * * 1&quot;, chạy tiếp: 2026-11-30T09:00:00.000Z",
    );
    expect(html).toContain("NGUYÊN VẸN");
    expect(html).not.toContain("GÃY CHUỖI");
  });

  it("hiện sự kiện nhật ký gần nhất và trạng thái cổng đang chạy kèm trần mỗi chu kỳ", async () => {
    const fx = makeFixture();
    await seedScenario(fx);
    const html = await fetchDashboardPage(fx.deps);
    expect(html).toContain("job.enqueued");
    expect(html).toContain("Thêm việc: Việc còn chờ");
    expect(html).toContain("ĐANG CHẠY");
    expect(html).toContain("tối đa <strong>4</strong> việc");
    expect(html).toContain("ngân sách <strong>10</strong>/chu kỳ");
  });

  it("báo ĐANG DỪNG khi công tắc STOP bật", async () => {
    const fx = makeFixture();
    await seedScenario(fx);
    fx.stop.stopped = true;
    const html = await fetchDashboardPage(fx.deps);
    expect(html).toContain("ĐANG DỪNG");
    expect(html).not.toContain("ĐANG CHẠY");
  });

  it("báo nhật ký NGUYÊN VẸN khi chuỗi băm khớp", async () => {
    const fx = makeFixture();
    await seedScenario(fx);
    const html = await fetchDashboardPage(fx.deps);
    expect(html).toContain("NGUYÊN VẸN");
    expect(html).not.toContain("GÃY CHUỖI");
  });

  it("chỉ rõ mục đầu tiên bị sửa khi chuỗi băm gãy", async () => {
    const fx = makeFixture();
    await seedScenario(fx);
    fx.journal.tamper(0, "Nội dung đã bị sửa tay");
    const html = await fetchDashboardPage(fx.deps);
    expect(html).toContain("GÃY CHUỖI tại mục thứ 1/");
  });
});

describe("Bảng trạng thái web — hiển thị thuần khi không có phiên", () => {
  it("tự làm mới 10 giây và không chứa form, nút bấm hay hành động ghi nào", async () => {
    const fx = makeFixture();
    await seedScenario(fx);
    const html = await fetchDashboardPage(fx.deps);
    expect(html).toContain('<meta http-equiv="refresh" content="10">');
    const lower = html.toLowerCase();
    expect(lower).not.toContain("<form");
    expect(lower).not.toContain("<button");
    expect(lower).not.toContain("<input");
    expect(lower).not.toContain("<script");
    expect(lower).not.toContain('method="post"');
  });

  it("thoát HTML trong tiêu đề việc — dữ liệu người dùng không thành mã trang", async () => {
    const fx = makeFixture();
    await fx.kernel.enqueue({
      title: "Việc <script>alert(1)</script>",
      kind: "mock",
      commandLine: "echo x",
    });
    const html = await fetchDashboardPage(fx.deps);
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).not.toContain("<script>alert(1)</script>");
  });
});

// --- Kiểm chứng qua HTTP thật trên cổng tạm. ---

interface HttpResult {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}

interface HttpOptions {
  headers?: Record<string, string>;
  body?: string;
}

function httpRequest(
  port: number,
  method: string,
  path: string,
  options: HttpOptions = {},
): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { ...(options.headers ?? {}) };
    if (options.body !== undefined) {
      headers["content-type"] = "application/x-www-form-urlencoded";
      headers["content-length"] = String(
        Buffer.byteLength(options.body, "utf8"),
      );
    }
    const req = request(
      { host: "127.0.0.1", port, path, method, headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => {
          chunks.push(chunk);
        });
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

function bearerHeaders(): Record<string, string> {
  return { authorization: `Bearer ${TEST_TOKEN}` };
}

/** Đăng nhập thật qua POST /login, trả về cặp tiêu đề cookie + mã CSRF của phiên. */
async function login(
  port: number,
): Promise<{ cookie: string; csrf: string }> {
  const res = await httpRequest(port, "POST", "/login", {
    body: new URLSearchParams({ token: TEST_TOKEN }).toString(),
  });
  expect(res.status).toBe(303);
  const setCookie = res.headers["set-cookie"];
  const cookieHeader = Array.isArray(setCookie) ? setCookie[0] : setCookie;
  expect(cookieHeader).toContain("HttpOnly");
  expect(cookieHeader).toContain("SameSite=Strict");
  const cookie = (cookieHeader ?? "").split(";")[0] ?? "";
  const page = await httpRequest(port, "GET", "/", {
    headers: { cookie },
  });
  expect(page.status).toBe(200);
  const csrf = /name="csrf" value="([0-9a-f]+)"/.exec(page.body)?.[1];
  expect(csrf).toBeTruthy();
  return { cookie, csrf: csrf ?? "" };
}

describe("Máy chủ dashboard — HTTP thật (đọc bằng Bearer)", () => {
  it("GET / bằng Bearer trả 200 HTML đúng số liệu; đường lạ 404; PUT 405", async () => {
    const fx = makeFixture();
    await seedScenario(fx);
    const handle = await startDashboardServer(fx.deps, 0);
    try {
      const page = await httpRequest(handle.port, "GET", "/", {
        headers: bearerHeaders(),
      });
      expect(page.status).toBe(200);
      expect(page.headers["content-type"]).toContain("text/html");
      expect(page.body).toContain("Tổng số việc: <strong>4</strong>");
      expect(page.body).toContain("<td>done</td><td>1</td>");
      expect(page.body).toContain("Việc còn chờ");
      // Bearer không có phiên → trang thuần hiển thị, không form điều khiển.
      expect(page.body).not.toContain('name="csrf"');

      const missing = await httpRequest(handle.port, "GET", "/khong-co", {
        headers: bearerHeaders(),
      });
      expect(missing.status).toBe(404);

      const put = await httpRequest(handle.port, "PUT", "/", {
        headers: bearerHeaders(),
      });
      expect(put.status).toBe(405);
    } finally {
      await handle.close();
    }
  });

  it("thiếu token xác thực thì máy chủ từ chối khởi động", async () => {
    const fx = makeFixture();
    await expect(
      startDashboardServer({ ...fx.deps, authToken: "" }, 0),
    ).rejects.toThrow("cần token xác thực");
  });
});

describe("Máy chủ dashboard — xác thực", () => {
  it("chưa có token/phiên thì 401 ở mọi đường, kể cả đường lạ và POST", async () => {
    const fx = makeFixture();
    await seedScenario(fx);
    const handle = await startDashboardServer(fx.deps, 0);
    try {
      expect((await httpRequest(handle.port, "GET", "/")).status).toBe(401);
      expect(
        (await httpRequest(handle.port, "GET", "/khong-co")).status,
      ).toBe(401);
      expect(
        (
          await httpRequest(handle.port, "POST", "/actions/add", {
            body: "title=x&cmd=echo",
          })
        ).status,
      ).toBe(401);
      expect(
        (
          await httpRequest(handle.port, "POST", "/actions/stop", {
            body: "",
          })
        ).status,
      ).toBe(401);
    } finally {
      await handle.close();
    }
  });

  it("token sai — qua Bearer, qua ?token= và qua form đăng nhập — đều 401", async () => {
    const fx = makeFixture();
    const handle = await startDashboardServer(fx.deps, 0);
    try {
      const bearer = await httpRequest(handle.port, "GET", "/", {
        headers: { authorization: "Bearer token-sai" },
      });
      expect(bearer.status).toBe(401);

      const query = await httpRequest(handle.port, "GET", "/?token=token-sai");
      expect(query.status).toBe(401);

      const form = await httpRequest(handle.port, "POST", "/login", {
        body: new URLSearchParams({ token: "token-sai" }).toString(),
      });
      expect(form.status).toBe(401);
    } finally {
      await handle.close();
    }
  });

  it("trang đăng nhập mở được không cần phiên và chứa form nhập token", async () => {
    const fx = makeFixture();
    const handle = await startDashboardServer(fx.deps, 0);
    try {
      const page = await httpRequest(handle.port, "GET", "/login");
      expect(page.status).toBe(200);
      expect(page.body).toContain('action="/login"');
      expect(page.body).toContain('name="token"');
    } finally {
      await handle.close();
    }
  });

  it("mở đầu bằng ?token= đúng thì tạo phiên (cookie HttpOnly + SameSite=Strict) và chuyển về /", async () => {
    const fx = makeFixture();
    await seedScenario(fx);
    const handle = await startDashboardServer(fx.deps, 0);
    try {
      const res = await httpRequest(
        handle.port,
        "GET",
        `/?token=${TEST_TOKEN}`,
      );
      expect(res.status).toBe(303);
      expect(res.headers.location).toBe("/");
      const setCookie = res.headers["set-cookie"];
      const cookieHeader = Array.isArray(setCookie)
        ? setCookie[0]
        : setCookie;
      expect(cookieHeader).toContain("HttpOnly");
      expect(cookieHeader).toContain("SameSite=Strict");
      // Cookie chứa mã PHIÊN ngẫu nhiên — không phải chính token.
      expect(cookieHeader).not.toContain(TEST_TOKEN);
      const cookie = (cookieHeader ?? "").split(";")[0] ?? "";
      const page = await httpRequest(handle.port, "GET", "/", {
        headers: { cookie },
      });
      expect(page.status).toBe(200);
      expect(page.body).toContain("Tổng số việc: <strong>4</strong>");
    } finally {
      await handle.close();
    }
  });
});

describe("Máy chủ dashboard — điều khiển qua POST", () => {
  it("POST thiếu hoặc sai CSRF thì 403; Bearer một mình cũng không ghi được", async () => {
    const fx = makeFixture();
    await seedScenario(fx);
    const handle = await startDashboardServer(fx.deps, 0);
    try {
      const { cookie } = await login(handle.port);
      const noCsrf = await httpRequest(handle.port, "POST", "/actions/add", {
        headers: { cookie },
        body: new URLSearchParams({
          title: "Việc lạ",
          cmd: "echo hi",
        }).toString(),
      });
      expect(noCsrf.status).toBe(403);

      const badCsrf = await httpRequest(
        handle.port,
        "POST",
        "/actions/add",
        {
          headers: { cookie },
          body: new URLSearchParams({
            csrf: "0".repeat(64),
            title: "Việc lạ",
            cmd: "echo hi",
          }).toString(),
        },
      );
      expect(badCsrf.status).toBe(403);

      const bearerOnly = await httpRequest(
        handle.port,
        "POST",
        "/actions/stop",
        { headers: bearerHeaders(), body: "" },
      );
      expect(bearerOnly.status).toBe(403);

      // Không hành động nào lọt qua: hàng đợi giữ nguyên 4 việc, STOP chưa bật.
      expect((await fx.kernel.listJobs()).length).toBe(4);
      expect(fx.stop.stopped).toBe(false);
    } finally {
      await handle.close();
    }
  });

  it("thêm việc qua POST: vào hàng đợi, chạy được qua nhân, lệnh cấm bị chặn như qua CLI", async () => {
    const fx = makeFixture();
    const handle = await startDashboardServer(fx.deps, 0);
    try {
      const { cookie, csrf } = await login(handle.port);
      const add = await httpRequest(handle.port, "POST", "/actions/add", {
        headers: { cookie },
        body: new URLSearchParams({
          csrf,
          title: "Việc thêm qua web",
          cmd: "echo xin chao",
        }).toString(),
      });
      expect(add.status).toBe(303);

      const addBanned = await httpRequest(
        handle.port,
        "POST",
        "/actions/add",
        {
          headers: { cookie },
          body: new URLSearchParams({
            csrf,
            title: "Việc cấm qua web",
            cmd: "rm -rf /tmp/ai-os-test",
          }).toString(),
        },
      );
      expect(addBanned.status).toBe(303);

      await fx.kernel.runHeartbeat(2);
      const jobs = await fx.kernel.listJobs();
      const added = jobs.find((j) => j.title === "Việc thêm qua web");
      expect(added?.status).toBe("done");
      const banned = jobs.find((j) => j.title === "Việc cấm qua web");
      expect(banned?.status).toBe("blocked");

      const events = (await fx.journal.all()).map((e) => e.event);
      expect(events).toContain("dashboard.job.add");
    } finally {
      await handle.close();
    }
  });

  it("thêm việc qua POST kèm lịch cron: biểu thức đúng thì vào hàng đợi với lịch đó; sai thì 400 kèm lý do, không lọt việc (cải tiến 46)", async () => {
    const fx = makeFixture();
    const handle = await startDashboardServer(fx.deps, 0);
    try {
      const { cookie, csrf } = await login(handle.port);
      const add = await httpRequest(handle.port, "POST", "/actions/add", {
        headers: { cookie },
        body: new URLSearchParams({
          csrf,
          title: "Việc cron qua web",
          cmd: "echo cron-web",
          cron: "0 9 * * 1",
        }).toString(),
      });
      expect(add.status).toBe(303);
      const jobs = await fx.kernel.listJobs();
      const added = jobs.find((j) => j.title === "Việc cron qua web");
      expect(added?.cronExpr).toBe("0 9 * * 1");
      expect(added?.nextRunAt).toBe("2026-11-30T09:00:00.000Z");

      const addBad = await httpRequest(handle.port, "POST", "/actions/add", {
        headers: { cookie },
        body: new URLSearchParams({
          csrf,
          title: "Việc cron sai qua web",
          cmd: "echo cron-sai",
          cron: "61 * * * *",
        }).toString(),
      });
      expect(addBad.status).toBe(400);
      expect(addBad.body).toContain("trường phút (trường 1)");
      expect(
        (await fx.kernel.listJobs()).find(
          (j) => j.title === "Việc cron sai qua web",
        ),
      ).toBeUndefined();
    } finally {
      await handle.close();
    }
  });

  it("huỷ việc queued qua POST: việc thành blocked kèm lý do, ghi dashboard.job.cancel; huỷ việc done thì 400", async () => {
    const fx = makeFixture();
    await seedScenario(fx);
    const handle = await startDashboardServer(fx.deps, 0);
    try {
      const { cookie, csrf } = await login(handle.port);
      const jobs = await fx.kernel.listJobs();
      const queued = jobs.find((j) => j.title === "Việc còn chờ");
      const done = jobs.find((j) => j.title === "Việc xong xuôi");
      expect(queued).toBeTruthy();
      expect(done).toBeTruthy();

      const cancel = await httpRequest(
        handle.port,
        "POST",
        "/actions/cancel",
        {
          headers: { cookie },
          body: new URLSearchParams({
            csrf,
            jobId: queued?.id ?? "",
          }).toString(),
        },
      );
      expect(cancel.status).toBe(303);
      const after = (await fx.kernel.listJobs()).find(
        (j) => j.id === queued?.id,
      );
      expect(after?.status).toBe("blocked");
      expect(after?.blockedReason).toContain("Đã huỷ");

      const cancelDone = await httpRequest(
        handle.port,
        "POST",
        "/actions/cancel",
        {
          headers: { cookie },
          body: new URLSearchParams({
            csrf,
            jobId: done?.id ?? "",
          }).toString(),
        },
      );
      expect(cancelDone.status).toBe(400);

      const events = (await fx.journal.all()).map((e) => e.event);
      expect(events).toContain("dashboard.job.cancel");
      expect(events).toContain("job.cancelled");
    } finally {
      await handle.close();
    }
  });

  it("chạy lại việc failed qua POST: việc về queued giữ nguyên số lần đã thử, ghi dashboard.job.retry", async () => {
    const fx = makeFixture();
    await seedScenario(fx);
    const handle = await startDashboardServer(fx.deps, 0);
    try {
      const { cookie, csrf } = await login(handle.port);
      const failed = (await fx.kernel.listJobs()).find(
        (j) => j.title === "Việc hay lỗi",
      );
      expect(failed?.status).toBe("failed");
      // Số lần đã thử giữ nguyên sau khi xếp lại (quy tắc thử lại không bị đặt lại).
      expect(failed?.attempts).toBe(2);

      const retry = await httpRequest(handle.port, "POST", "/actions/retry", {
        headers: { cookie },
        body: new URLSearchParams({
          csrf,
          jobId: failed?.id ?? "",
        }).toString(),
      });
      expect(retry.status).toBe(303);
      const requeued = (await fx.kernel.listJobs()).find(
        (j) => j.id === failed?.id,
      );
      expect(requeued?.status).toBe("queued");
      expect(requeued?.attempts).toBe(2);

      // Chạy lại mà vẫn lỗi (worker giả vẫn fail theo kịch bản): việc
      // nằm yên ở failed — attempts đã bằng maxRetries nên cơ chế thử
      // lại tự động KHÔNG hồi sinh nó thêm lần nào nữa. Đây chính là
      // "giữ quy tắc số lần thử" của lần chạy tay.
      await fx.kernel.runHeartbeat(1);
      const afterRun = (await fx.kernel.listJobs()).find(
        (j) => j.id === failed?.id,
      );
      expect(afterRun?.status).toBe("failed");
      expect(afterRun?.attempts).toBe(2);

      const events = (await fx.journal.all()).map((e) => e.event);
      expect(events).toContain("dashboard.job.retry");
      expect(events).toContain("job.requeued");
    } finally {
      await handle.close();
    }
  });

  it("bấm STOP qua POST: công tắc bật, ghi dashboard.stop", async () => {
    const fx = makeFixture();
    await seedScenario(fx);
    const handle = await startDashboardServer(fx.deps, 0);
    try {
      const { cookie, csrf } = await login(handle.port);
      const stopRes = await httpRequest(
        handle.port,
        "POST",
        "/actions/stop",
        {
          headers: { cookie },
          body: new URLSearchParams({ csrf }).toString(),
        },
      );
      expect(stopRes.status).toBe(303);
      expect(fx.stop.stopped).toBe(true);
      const page = await httpRequest(handle.port, "GET", "/", {
        headers: { cookie },
      });
      expect(page.body).toContain("ĐANG DỪNG");
      const events = (await fx.journal.all()).map((e) => e.event);
      expect(events).toContain("dashboard.stop");
    } finally {
      await handle.close();
    }
  });

  it("token xác thực không xuất hiện trong nhật ký hay trong trang sau cả buổi điều khiển", async () => {
    const fx = makeFixture();
    await seedScenario(fx);
    const handle = await startDashboardServer(fx.deps, 0);
    try {
      const { cookie, csrf } = await login(handle.port);
      await httpRequest(handle.port, "POST", "/actions/add", {
        headers: { cookie },
        body: new URLSearchParams({
          csrf,
          title: "Việc rà rò rỉ",
          cmd: "echo hi",
        }).toString(),
      });
      await httpRequest(handle.port, "POST", "/actions/stop", {
        headers: { cookie },
        body: new URLSearchParams({ csrf }).toString(),
      });
      const journalText = JSON.stringify(await fx.journal.all());
      expect(journalText).not.toContain(TEST_TOKEN);
      const page = await httpRequest(handle.port, "GET", "/", {
        headers: { cookie },
      });
      expect(page.body).not.toContain(TEST_TOKEN);
    } finally {
      await handle.close();
    }
  });
});

describe("Nhân — huỷ và chạy lại việc (đường domain của bảng điều khiển)", () => {
  it("cancelJob ném lỗi rõ khi việc không tồn tại hoặc không ở queued", async () => {
    const fx = makeFixture();
    await seedScenario(fx);
    await expect(fx.kernel.cancelJob("job-khong-co")).rejects.toThrow(
      "không tồn tại",
    );
    const done = (await fx.kernel.listJobs()).find(
      (j) => j.title === "Việc xong xuôi",
    );
    await expect(fx.kernel.cancelJob(done?.id ?? "")).rejects.toThrow(
      "chỉ huỷ được việc đang chờ",
    );
  });

  it("requeueJob ném lỗi rõ khi việc không ở failed", async () => {
    const fx = makeFixture();
    await seedScenario(fx);
    const queued = (await fx.kernel.listJobs()).find(
      (j) => j.title === "Việc còn chờ",
    );
    await expect(fx.kernel.requeueJob(queued?.id ?? "")).rejects.toThrow(
      "chỉ chạy lại được việc đã thất bại",
    );
    await expect(fx.kernel.requeueJob("job-khong-co")).rejects.toThrow(
      "không tồn tại",
    );
  });
});

describe("Bảng điều khiển — cột Thời lượng (sổ công sức)", () => {
  it("trang có cột Thời lượng: việc done hiện số lần chạy, việc chưa chạy hiện —", async () => {
    const fx = makeFixture();
    await seedScenario(fx);
    const html = await fetchDashboardPage(fx.deps);
    expect(html).toContain("<th>Thời lượng</th>");
    // Việc done chạy đúng 1 lần; việc hay lỗi chạy 1 + 2 lần thử lại = 3 lần.
    expect(html).toContain("(1 lần chạy)");
    expect(html).toContain("(3 lần chạy)");
    // Việc còn chờ chưa chạy lần nào: nhãn thời lượng là "—".
    expect(html).toContain("<td>—</td>");
    // Chuỗi băm vẫn nguyên vẹn dù các sự kiện kết thúc nay mang số đo:
    expect(html).toContain("NGUYÊN VẸN");
    expect(html).not.toContain("GÃY CHUỖI");
  });

  it("durationLabel: ưu tiên sổ công sức trong nhật ký, lùi về startedAt/finishedAt, cuối cùng là —", () => {
    const base = createJob({
      id: "job-dur-1",
      title: "Việc đo thời lượng",
      kind: "shell",
      commandLine: "echo x",
      cost: 1,
      createdAt: "2026-11-28T00:00:00.000Z",
    });
    // Có sổ tổng hợp: hiện gần nhất + tổng + số lần.
    expect(
      durationLabel(base, {
        "job-dur-1": { runs: 3, lastDurationMs: 1500, totalDurationMs: 4000 },
      }),
    ).toBe("gần nhất 1.5s · tổng 4s (3 lần chạy)");
    // Không có sổ: lùi về hai mốc trên hồ sơ việc.
    const ran = {
      ...base,
      startedAt: "2026-11-28T00:00:00.000Z",
      finishedAt: "2026-11-28T00:00:02.000Z",
    };
    expect(durationLabel(ran)).toBe("gần nhất 2s");
    // Chưa chạy lần nào:
    expect(durationLabel(base)).toBe("—");
    expect(durationLabel(base, {})).toBe("—");
  });
});

describe("Bảng điều khiển — thời lượng kiểm chứng ở cột Thời lượng (cải tiến 41, mở rộng 45)", () => {
  const durJob = createJob({
    id: "job-ver-1",
    title: "Việc có kiểm chứng",
    kind: "shell",
    commandLine: "echo x",
    cost: 1,
    createdAt: "2026-11-28T00:00:00.000Z",
  });
  const durSummary = {
    "job-ver-1": { runs: 3, lastDurationMs: 1500, totalDurationMs: 4000 },
  };

  it("durationLabel: có số kiểm chứng đo được thì nối đoạn kiểm chứng vào nhãn", () => {
    expect(
      durationLabel(durJob, durSummary, {
        "job-ver-1": {
          verifiedRuns: 2,
          measuredVerifiedRuns: 2,
          totalVerifyDurationMs: 2500,
        },
      }),
    ).toBe(
      "gần nhất 1.5s · tổng 4s (3 lần chạy) · kiểm chứng: tổng 2.5s (2 lần đo được)",
    );
    // Một phần lần kiểm chứng không đo được: tổng và số lần CHỈ tính
    // các lần đo được — nhãn nói đúng phạm vi của con số.
    expect(
      durationLabel(durJob, durSummary, {
        "job-ver-1": {
          verifiedRuns: 3,
          measuredVerifiedRuns: 1,
          totalVerifyDurationMs: 700,
        },
      }),
    ).toBe(
      "gần nhất 1.5s · tổng 4s (3 lần chạy) · kiểm chứng: tổng 700ms (1 lần đo được)",
    );
  });

  it("durationLabel: không có mục kiểm chứng thì nhãn giữ nguyên như trước", () => {
    const plain = "gần nhất 1.5s · tổng 4s (3 lần chạy)";
    expect(durationLabel(durJob, durSummary)).toBe(plain);
    expect(durationLabel(durJob, durSummary, {})).toBe(plain);
    expect(
      durationLabel(durJob, durSummary, {
        "job-khac": {
          verifiedRuns: 1,
          measuredVerifiedRuns: 1,
          totalVerifyDurationMs: 100,
        },
      }),
    ).toBe(plain);
  });

  it("durationLabel: kiểm chứng có chạy nhưng chưa lần nào đo được thì hiện đoạn phân biệt, không hiện tổng (cải tiến 45)", () => {
    expect(
      durationLabel(durJob, durSummary, {
        "job-ver-1": {
          verifiedRuns: 1,
          measuredVerifiedRuns: 0,
          totalVerifyDurationMs: null,
        },
      }),
    ).toBe(
      "gần nhất 1.5s · tổng 4s (3 lần chạy) · kiểm chứng: 1 lần (chưa đo được thời lượng)",
    );
    // Nhiều lần chạy, vẫn không lần nào đo được: số lần là số
    // lần kiểm chứng ĐÃ CHẠY, không phải số lần đo được.
    expect(
      durationLabel(durJob, durSummary, {
        "job-ver-1": {
          verifiedRuns: 3,
          measuredVerifiedRuns: 0,
          totalVerifyDurationMs: null,
        },
      }),
    ).toBe(
      "gần nhất 1.5s · tổng 4s (3 lần chạy) · kiểm chứng: 3 lần (chưa đo được thời lượng)",
    );
    // Mục phòng thủ bất nhất (0 lần chạy mà có trong bản đồ):
    // không hiện đoạn nào — buildStatusReport vốn không tạo mục
    // như vậy, đây là khoá phòng thủ ở chính hàm nhãn.
    expect(
      durationLabel(durJob, durSummary, {
        "job-ver-1": {
          verifiedRuns: 0,
          measuredVerifiedRuns: 0,
          totalVerifyDurationMs: null,
        },
      }),
    ).toBe("gần nhất 1.5s · tổng 4s (3 lần chạy)");
  });

  it("buildStatusReport: bản đồ verifications chứa mọi việc có kiểm chứng đã chạy, kể cả chưa đo được (cải tiến 45)", () => {
    const jobs = [
      durJob,
      createJob({
        id: "job-ver-2",
        title: "Việc kiểm chứng không đo được",
        kind: "shell",
        commandLine: "echo y",
        cost: 1,
        createdAt: "2026-11-28T00:00:00.000Z",
      }),
      createJob({
        id: "job-ver-3",
        title: "Việc không kiểm chứng",
        kind: "shell",
        commandLine: "echo z",
        cost: 1,
        createdAt: "2026-11-28T00:00:00.000Z",
      }),
    ];
    const entry = (
      jobId: string,
      verifyDurationMs?: number | null,
    ): JournalEntry => ({
      at: "2026-11-28T01:00:00.000Z",
      event: "job.done",
      jobId,
      message: "fake: hoàn thành.",
      metrics: {
        durationMs: 1000,
        exitCode: 0,
        signal: null,
        cpuMs: null,
        peakMemoryBytes: null,
        ...(verifyDurationMs !== undefined ? { verifyDurationMs } : {}),
      },
    });
    const runStats = computeRunStats(
      [
        entry("job-ver-1", 300),
        entry("job-ver-1", 200),
        entry("job-ver-2", null),
        entry("job-ver-3"),
      ],
      jobs,
    );
    const report = buildStatusReport(
      jobs,
      [],
      false,
      defaultPolicyConfig,
      runStats,
    );
    expect(report.verifications).toEqual({
      "job-ver-1": {
        verifiedRuns: 2,
        measuredVerifiedRuns: 2,
        totalVerifyDurationMs: 500,
      },
      // Kiểm chứng có chạy 1 lần nhưng không đo được: VẪN có
      // mục (cải tiến 45) với measuredVerifiedRuns = 0 và tổng
      // null — việc "job-ver-3" chưa từng kiểm chứng mới là
      // việc vắng mặt khỏi bản đồ.
      "job-ver-2": {
        verifiedRuns: 1,
        measuredVerifiedRuns: 0,
        totalVerifyDurationMs: null,
      },
    });
    // Không truyền sổ công sức: trường verifications vắng hẳn như
    // durations/injections.
    const bare = buildStatusReport(jobs, [], false, defaultPolicyConfig);
    expect(bare).not.toHaveProperty("verifications");
  });

  it("trang không có việc nào đo được kiểm chứng thì giống hệt trang không truyền verifications", () => {
    const jobs = [durJob];
    const runStats = computeRunStats(
      [
        {
          at: "2026-11-28T01:00:00.000Z",
          event: "job.done",
          jobId: "job-ver-1",
          message: "fake: hoàn thành.",
          metrics: {
            durationMs: 1000,
            exitCode: 0,
            signal: null,
            cpuMs: null,
            peakMemoryBytes: null,
          },
        },
      ],
      jobs,
    );
    const withEmpty = buildStatusReport(
      jobs,
      [],
      false,
      defaultPolicyConfig,
      runStats,
    );
    expect(withEmpty.verifications).toEqual({});
    const without: typeof withEmpty = { ...withEmpty };
    delete without.verifications;
    const chain = {
      ok: true,
      total: 0,
      protectedCount: 0,
      unprotectedCount: 0,
      brokenAt: null,
      reason: null,
    };
    const pageA = renderDashboardPage(
      withEmpty,
      chain,
      "2026-11-30T03:00:00.000Z",
    );
    const pageB = renderDashboardPage(
      without,
      chain,
      "2026-11-30T03:00:00.000Z",
    );
    expect(pageA).toBe(pageB);
    expect(pageA).not.toContain("kiểm chứng: tổng");
    expect(pageA).not.toContain("chưa đo được thời lượng");
  });

  it("trang: việc kiểm chứng có chạy nhưng chưa đo được hiện đoạn phân biệt; việc chưa từng kiểm chứng thì không (cải tiến 45)", () => {
    const jobs = [
      durJob,
      createJob({
        id: "job-ver-9",
        title: "Việc chưa từng kiểm chứng",
        kind: "shell",
        commandLine: "echo z",
        cost: 1,
        createdAt: "2026-11-28T00:00:00.000Z",
      }),
    ];
    const entry = (
      jobId: string,
      verifyDurationMs?: number | null,
    ): JournalEntry => ({
      at: "2026-11-28T01:00:00.000Z",
      event: "job.done",
      jobId,
      message: "fake: hoàn thành.",
      metrics: {
        durationMs: 1000,
        exitCode: 0,
        signal: null,
        cpuMs: null,
        peakMemoryBytes: null,
        ...(verifyDurationMs !== undefined ? { verifyDurationMs } : {}),
      },
    });
    const runStats = computeRunStats(
      [entry("job-ver-1", null), entry("job-ver-9")],
      jobs,
    );
    const report = buildStatusReport(
      jobs,
      [],
      false,
      defaultPolicyConfig,
      runStats,
    );
    expect(report.verifications).toEqual({
      "job-ver-1": {
        verifiedRuns: 1,
        measuredVerifiedRuns: 0,
        totalVerifyDurationMs: null,
      },
    });
    const chain = {
      ok: true,
      total: 0,
      protectedCount: 0,
      unprotectedCount: 0,
      brokenAt: null,
      reason: null,
    };
    const page = renderDashboardPage(report, chain, "2026-11-30T03:00:00.000Z");
    // Đoạn phân biệt hiện đúng 1 lần (chỉ hàng của việc đã kiểm
    // chứng), và không có tổng thời lượng nào bị bịa ra.
    expect(page.split("chưa đo được thời lượng").length - 1).toBe(1);
    expect(page).toContain("kiểm chứng: 1 lần (chưa đo được thời lượng)");
    expect(page).not.toContain("kiểm chứng: tổng");
  });

  it("đầu-cuối: việc chạy qua nhân có lệnh kiểm chứng hiện đoạn kiểm chứng trên trang; việc thường thì không", async () => {
    const hasher = new StubHasher();
    const stop = new FakeStopSignal();
    const journal = new FakeJournal(hasher);
    const kernel = new Kernel({
      store: new FakeJobStore(),
      journal,
      stopSignal: stop,
      workers: { mock: new FakeWorker(), shell: new FakeWorker() },
      verifyWorker: new FakeWorker(),
      clock: new FakeClock(),
      idGen: new SeqIdGen(),
      sleeper: { sleep: () => Promise.resolve() } satisfies Sleeper,
      config: defaultPolicyConfig,
    });
    const deps: DashboardDeps = {
      kernel,
      journal,
      hasher,
      config: defaultPolicyConfig,
      isStopped: () => stop.isStopped(),
      engageStop: () => {
        stop.stopped = true;
        return Promise.resolve();
      },
      authToken: TEST_TOKEN,
    };
    await kernel.enqueue({
      title: "Việc có kiểm chứng",
      kind: "mock",
      commandLine: "echo ok",
      verifyCommand: "echo verify-ok",
    });
    await kernel.enqueue({
      title: "Việc không kiểm chứng",
      kind: "mock",
      commandLine: "echo plain",
    });
    await kernel.runHeartbeat(4);
    const html = await fetchDashboardPage(deps);
    // Đồng hồ giả nhích đúng 1 giây giữa hai mốc quanh bước kiểm
    // chứng → thời lượng kiểm chứng đo được là 1s, hiện đúng 1 lần
    // (chỉ hàng của việc có kiểm chứng).
    expect(html.split("kiểm chứng: tổng").length - 1).toBe(1);
    expect(html).toContain("kiểm chứng: tổng 1s (1 lần đo được)");
  });
});

describe("Bảng điều khiển — mục đầu ra cho agent (cải tiến 25)", () => {
  function doneJob(output: string, agentOutput: string): Job {
    const base = createJob({
      id: "job-out-1",
      title: "Việc có đầu ra",
      kind: "shell",
      commandLine: "git log",
      cost: 1,
      createdAt: "2026-11-28T00:00:00.000Z",
    });
    return { ...base, status: "done", output, agentOutput };
  }

  it("bản đã lọc khác bản thô: hiện CẢ HAI khối cạnh nhau kèm số byte tiết kiệm", () => {
    const raw = "commit abcdef0\nAuthor: Demo Dev <dev@example.invalid>\n\n    demo commit\n";
    const filtered = "abcdef0 demo commit\n";
    const html = renderJobOutputsSection([doneJob(raw, filtered)]);
    expect(html).toContain("Đầu ra của việc gần nhất");
    expect(html).toContain("Đầu ra thô");
    expect(html).toContain("Author: Demo Dev");
    expect(html).toContain("Đầu ra cho agent (đã lọc");
    expect(html).toContain("abcdef0 demo commit");
    const rawBytes = new TextEncoder().encode(raw).length;
    const agentBytes = new TextEncoder().encode(filtered).length;
    expect(html).toContain(`tiết kiệm ${rawBytes - agentBytes} byte`);
  });

  it("hai bản bằng nhau: chỉ hiện bản thô, không hiện khối đã lọc", () => {
    const html = renderJobOutputsSection([
      doneJob("fake: chạy xong.", "fake: chạy xong."),
    ]);
    expect(html).toContain("Đầu ra thô");
    expect(html).not.toContain("Đầu ra cho agent");
  });

  it("không việc nào có đầu ra: cả mục vắng mặt", () => {
    expect(renderJobOutputsSection([doneJob("", "")])).toBe("");
    expect(renderJobOutputsSection([])).toBe("");
  });

  it("trang đầy đủ (qua fetchDashboardPage): việc đã chạy hiện mục đầu ra với bản thô", async () => {
    const fx = makeFixture();
    await seedScenario(fx);
    const html = await fetchDashboardPage(fx.deps);
    expect(html).toContain("Đầu ra của việc gần nhất");
    expect(html).toContain("fake: chạy xong.");
    // Worker giả cho đầu ra ngắn không nén được → không có khối đã lọc.
    expect(html).not.toContain("Đầu ra cho agent (đã lọc");
  });
});

describe("Bảng điều khiển — dòng ngữ cảnh đã tiêm ở mục đầu ra (cải tiến 31)", () => {
  function doneJob(output: string): Job {
    const base = createJob({
      id: "job-inj-1",
      title: "Việc agent có tiêm",
      kind: "agent",
      commandLine: "Làm việc đi",
      cost: 1,
      createdAt: "2026-11-28T00:00:00.000Z",
    });
    return { ...base, status: "done", output, agentOutput: output };
  }

  it("có số liệu tiêm cả hai phía: khối đầu ra thêm dòng 'Ngữ cảnh đã tiêm ở lần chạy gần nhất: X byte (phụ thuộc) + Y byte (bộ nhớ)'", () => {
    const html = renderJobOutputsSection([doneJob("agent: xong.")], {
      "job-inj-1": { contextBytes: 3_000, memoryBytes: 500 },
    });
    expect(html).toContain(
      "Ngữ cảnh đã tiêm ở lần chạy gần nhất: 3000 byte (phụ thuộc) + 500 byte (bộ nhớ)",
    );
  });

  it("chỉ tiêm một phía: dòng chỉ nêu phía đó", () => {
    const html = renderJobOutputsSection([doneJob("agent: xong.")], {
      "job-inj-1": { contextBytes: null, memoryBytes: 42 },
    });
    expect(html).toContain(
      "Ngữ cảnh đã tiêm ở lần chạy gần nhất: 42 byte (bộ nhớ)",
    );
    expect(html).not.toContain("(phụ thuộc)");
  });

  it("không truyền bản đồ tiêm (hoặc việc không có mục): khối đầu ra giữ nguyên, không có dòng tiêm", () => {
    const withoutMap = renderJobOutputsSection([doneJob("agent: xong.")]);
    expect(withoutMap).toContain("Đầu ra thô");
    expect(withoutMap).not.toContain("Ngữ cảnh đã tiêm");
    const emptyMap = renderJobOutputsSection([doneJob("agent: xong.")], {});
    expect(emptyMap).not.toContain("Ngữ cảnh đã tiêm");
  });
});

describe("Bảng điều khiển — dòng thời gian tracing (cải tiến 33)", () => {
  function traceJob(): Job {
    return createJob({
      id: "job-trace-1",
      title: "Việc agent giả",
      kind: "agent",
      commandLine: "prompt giả",
      cost: 1,
      createdAt: "2026-11-30T00:00:00.000Z",
    });
  }

  /**
   * Một lần chạy agent 4 giây (01:00:00 → 01:00:04) kèm bước
   * kiểm chứng 1 giây ở cuối (01:00:03 → 01:00:04), có usage —
   * span dựng bằng đúng bộ dựng của domain (cải tiến 29).
   */
  function fakeRunSpans(): TraceSpan[] {
    return buildRunSpans({
      job: { id: "job-trace-1", kind: "agent" },
      startedAt: "2026-11-30T01:00:00.000Z",
      finishedAt: "2026-11-30T01:00:04.000Z",
      ok: true,
      timedOut: false,
      verifyFailed: false,
      exitCode: 0,
      usage: { model: "model-gia-1", inputTokens: 120, outputTokens: 45 },
      promptChars: 42,
      outputChars: 100,
      verify: {
        startedAt: "2026-11-30T01:00:03.000Z",
        finishedAt: "2026-11-30T01:00:04.000Z",
        ok: true,
        exitCode: 0,
      },
      seed: "job-trace-1|2026-11-30T01:00:00.000Z|0",
    });
  }

  it("(a) có span: mục hiện tên span gốc, trạng thái ĐẠT, thời lượng, model + token, và thanh chiếm toàn cửa sổ", () => {
    const html = renderTraceTimelineSection(fakeRunSpans(), [traceJob()]);
    expect(html).toContain("Dòng thời gian lần chạy gần nhất");
    expect(html).toContain("Việc agent giả");
    expect(html).toContain("invoke_agent");
    expect(html).toContain("[ĐẠT]");
    expect(html).toContain("4s");
    expect(html).toContain("model model-gia-1");
    expect(html).toContain("token vào 120, ra 45");
    // Span gốc phủ toàn bộ cửa sổ của lần chạy: trái 0%, rộng 100%.
    expect(html).toContain("left:0%;width:100%");
    expect(html).toContain("background:#0a6c03");
  });

  it("(b) span con kiểm chứng: thụt vào, có ký hiệu ↳ + nhãn kiểm chứng, thanh đặt đúng tỉ lệ trong cửa sổ", () => {
    const html = renderTraceTimelineSection(fakeRunSpans(), [traceJob()]);
    expect(html).toContain('style="margin-left:2rem;"');
    expect(html).toContain("↳ execute_tool");
    expect(html).toContain("kiểm chứng");
    // Kiểm chứng chạy ở giây thứ 3–4 trong cửa sổ 4 giây: trái 75%, rộng 25%.
    expect(html).toContain("left:75%;width:25%");
  });

  it("(a') lần chạy lỗi: nhãn LỖI và thanh màu đỏ", () => {
    const spans = buildRunSpans({
      job: { id: "job-trace-1", kind: "shell" },
      startedAt: "2026-11-30T02:00:00.000Z",
      finishedAt: "2026-11-30T02:00:02.000Z",
      ok: false,
      timedOut: false,
      verifyFailed: false,
      exitCode: 1,
      promptChars: 10,
      outputChars: 20,
      seed: "job-trace-1|2026-11-30T02:00:00.000Z|1",
    });
    const html = renderTraceTimelineSection(spans, [traceJob()]);
    expect(html).toContain("execute_tool");
    expect(html).toContain("[LỖI]");
    expect(html).toContain("background:#b00020");
    expect(html).toContain("mã thoát 1");
  });

  it("(c) không có span: mục vắng hẳn — cả ở hàm dựng mục lẫn trang đầy đủ không truyền traces", () => {
    expect(renderTraceTimelineSection([], [traceJob()])).toBe("");
    const report = buildStatusReport([], [], false, defaultPolicyConfig);
    const chain = {
      ok: true,
      total: 0,
      protectedCount: 0,
      unprotectedCount: 0,
      brokenAt: null,
      reason: null,
    };
    const page = renderDashboardPage(report, chain, "2026-11-30T03:00:00.000Z");
    expect(page).not.toContain("Dòng thời gian lần chạy gần nhất");
    // Trang có truyền traces thì mục xuất hiện đúng vị trí sau mục đầu ra.
    const withTraces = renderDashboardPage(
      report,
      chain,
      "2026-11-30T03:00:00.000Z",
      undefined,
      fakeRunSpans(),
    );
    expect(withTraces).toContain("Dòng thời gian lần chạy gần nhất");
  });

  it("(d) ký tự đặc biệt trong tên model được escape — không phá HTML", () => {
    const spans = buildRunSpans({
      job: { id: "job-trace-1", kind: "agent" },
      startedAt: "2026-11-30T01:00:00.000Z",
      finishedAt: "2026-11-30T01:00:01.000Z",
      ok: true,
      timedOut: false,
      verifyFailed: false,
      exitCode: 0,
      usage: { model: '<script>alert("gia")</script>', inputTokens: 1, outputTokens: 2 },
      promptChars: 1,
      outputChars: 1,
      seed: "job-trace-1|escape|0",
    });
    const html = renderTraceTimelineSection(spans, [traceJob()]);
    expect(html).not.toContain("<script>alert");
    expect(html).toContain("&lt;script&gt;alert(&quot;gia&quot;)&lt;/script&gt;");
  });

  it("trần hiển thị: 7 lần chạy có span chỉ hiện 5 lần gần nhất", () => {
    const spans: TraceSpan[] = [];
    for (let i = 0; i < 7; i += 1) {
      spans.push(
        ...buildRunSpans({
          job: { id: "job-trace-1", kind: "shell" },
          startedAt: `2026-11-30T0${i}:00:00.000Z`,
          finishedAt: `2026-11-30T0${i}:00:01.000Z`,
          ok: true,
          timedOut: false,
          verifyFailed: false,
          exitCode: 0,
          promptChars: 1,
          outputChars: 1,
          seed: `job-trace-1|run-${i}`,
        }),
      );
    }
    const html = renderTraceTimelineSection(spans, [traceJob()]);
    expect(html.split('class="trace-run"')).toHaveLength(6); // 5 khối + phần đầu
  });

  /** Kho vết giả trong bộ nhớ cho test tích hợp qua fetchDashboardPage. */
  class MemTraceStore implements TraceStore {
    spans: TraceSpan[] = [];
    async list(): Promise<TraceSpan[]> {
      return [...this.spans];
    }
    async append(span: TraceSpan): Promise<void> {
      this.spans.push(span);
    }
  }

  it("tích hợp: nhân có kho vết + tracing bật → trang qua fetchDashboardPage hiện mục dòng thời gian; nhân không lắp kho vết → mục vắng", async () => {
    const hasher = new StubHasher();
    const journal = new FakeJournal(hasher);
    const stop = new FakeStopSignal();
    const traceStore = new MemTraceStore();
    const kernel = new Kernel({
      store: new FakeJobStore(),
      journal,
      stopSignal: stop,
      workers: { mock: new FakeWorker(), shell: new FakeWorker() },
      clock: new FakeClock(),
      idGen: new SeqIdGen(),
      sleeper: { sleep: () => Promise.resolve() } satisfies Sleeper,
      config: { ...defaultPolicyConfig, tracing: true },
      traceStore,
    });
    await kernel.enqueue({
      title: "Việc có vết",
      kind: "mock",
      commandLine: "echo ok",
    });
    await kernel.runHeartbeat(1);
    expect(traceStore.spans.length).toBeGreaterThan(0);
    const deps: DashboardDeps = {
      kernel,
      journal,
      hasher,
      config: defaultPolicyConfig,
      isStopped: () => stop.isStopped(),
      engageStop: () => {
        stop.stopped = true;
        return Promise.resolve();
      },
      authToken: TEST_TOKEN,
    };
    const html = await fetchDashboardPage(deps);
    expect(html).toContain("Dòng thời gian lần chạy gần nhất");
    expect(html).toContain("execute_tool");
    expect(html).toContain("Việc có vết");

    // Fixture chuẩn (nhân không lắp kho vết): trang giữ nguyên, mục vắng.
    const fx = makeFixture();
    await seedScenario(fx);
    const plain = await fetchDashboardPage(fx.deps);
    expect(plain).not.toContain("Dòng thời gian lần chạy gần nhất");
  });
});

describe("Bảng điều khiển — nhiều hàng đợi (cải tiến 47)", () => {
  const config47 = {
    ...defaultPolicyConfig,
    queues: {
      batch: { maxJobsPerCycle: 1, budgetPerCycle: 100 },
      urgent: { maxJobsPerCycle: 5, budgetPerCycle: 5 },
    },
  };

  function makeQueueFixture(): Fixture {
    const hasher = new StubHasher();
    const store = new FakeJobStore();
    const journal = new FakeJournal(hasher);
    const stop = new FakeStopSignal();
    const kernel = new Kernel({
      store,
      journal,
      stopSignal: stop,
      workers: { mock: new FakeWorker(), shell: new FakeWorker() },
      clock: new FakeClock(),
      idGen: new SeqIdGen(),
      sleeper: { sleep: () => Promise.resolve() } satisfies Sleeper,
      config: config47,
    });
    const deps: DashboardDeps = {
      kernel,
      journal,
      hasher,
      config: config47,
      isStopped: () => stop.isStopped(),
      engageStop: () => {
        stop.stopped = true;
        return Promise.resolve();
      },
      authToken: TEST_TOKEN,
    };
    return { deps, kernel, journal, stop };
  }

  it("buildStatusReport: mục queues liệt kê mọi hàng đợi đã biết theo thứ tự chuẩn, kèm số đếm + trần hiệu lực", () => {
    const jobs = [
      createJob({
        id: "job-q-1",
        title: "Việc lô",
        kind: "shell",
        commandLine: "echo lo",
        cost: 1,
        createdAt: "2026-11-28T00:00:00.000Z",
        queue: "batch",
      }),
      createJob({
        id: "job-q-2",
        title: "Việc thường",
        kind: "shell",
        commandLine: "echo thuong",
        cost: 1,
        createdAt: "2026-11-28T00:01:00.000Z",
      }),
    ];
    const report = buildStatusReport(jobs, [], false, config47);
    expect(report.queues.map((q) => q.name)).toEqual([
      "default",
      "batch",
      "urgent",
    ]);
    const batch = report.queues.find((q) => q.name === "batch");
    expect(batch?.total).toBe(1);
    expect(batch?.counts.queued).toBe(1);
    expect(batch?.maxJobsPerCycle).toBe(1);
    expect(batch?.budgetPerCycle).toBe(100);
    const urgent = report.queues.find((q) => q.name === "urgent");
    expect(urgent?.total).toBe(0);
    // "default" chưa đặt trần riêng → trần hiệu lực là trần toàn cục:
    const dflt = report.queues.find((q) => q.name === "default");
    expect(dflt?.maxJobsPerCycle).toBe(config47.maxJobsPerCycle);
    expect(dflt?.budgetPerCycle).toBe(config47.budgetPerCycle);
  });

  it("buildStatusReport không cấu hình hàng đợi: queues chỉ có \"default\" — tương thích ngược", () => {
    const report = buildStatusReport([], [], false, defaultPolicyConfig);
    expect(report.queues).toHaveLength(1);
    expect(report.queues[0]?.name).toBe("default");
    expect(report.queues[0]?.total).toBe(0);
  });

  it("trang (đầu-cuối qua nhân): cột Hàng đợi hiện tên hàng đợi của việc; mục thống kê theo hàng đợi hiện số + trần", async () => {
    const fx = makeQueueFixture();
    await fx.kernel.enqueue({
      title: "Việc lô web",
      kind: "mock",
      commandLine: "echo lo",
      queue: "batch",
    });
    await fx.kernel.enqueue({
      title: "Việc thường web",
      kind: "mock",
      commandLine: "echo thuong",
    });
    const html = await fetchDashboardPage(fx.deps);
    expect(html).toContain("<th>Hàng đợi</th>");
    expect(html).toContain(
      "<td>Việc lô web</td><td>queued</td><td>0</td><td>0/0</td><td>batch</td>",
    );
    expect(html).toContain(
      "<td>Việc thường web</td><td>queued</td><td>0</td><td>0/0</td><td>default</td>",
    );
    expect(html).toContain("Số việc theo hàng đợi");
    expect(html).toContain(
      "<td>batch</td><td>1</td><td>0</td><td>0</td><td>0</td><td>0</td><td>1</td><td>tối đa 1 việc, ngân sách 100</td>",
    );
    expect(html).toContain(
      "<td>urgent</td><td>0</td><td>0</td><td>0</td><td>0</td><td>0</td><td>0</td><td>tối đa 5 việc, ngân sách 5</td>",
    );
  });

  it("trang một hàng đợi (cấu hình mặc định): cột Hàng đợi vẫn có nhưng KHÔNG có mục thống kê theo hàng đợi", async () => {
    const fx = makeFixture();
    await seedScenario(fx);
    const html = await fetchDashboardPage(fx.deps);
    expect(html).toContain("<th>Hàng đợi</th>");
    expect(html).toContain(
      "<td>Việc xong xuôi</td><td>done</td><td>5</td><td>0/0</td><td>default</td>",
    );
    expect(html).not.toContain("Số việc theo hàng đợi");
  });

  it("form thêm việc có ô hàng đợi; POST kèm queue vào đúng hàng đợi; queue chưa khai báo → 400 kèm lý do, không lọt việc", async () => {
    const fx = makeQueueFixture();
    const handle = await startDashboardServer(fx.deps, 0);
    try {
      const { cookie, csrf } = await login(handle.port);
      const page = await httpRequest(handle.port, "GET", "/", {
        headers: { cookie },
      });
      expect(page.body).toContain('name="queue"');

      const add = await httpRequest(handle.port, "POST", "/actions/add", {
        headers: { cookie },
        body: new URLSearchParams({
          csrf,
          title: "Việc lô qua web",
          cmd: "echo lo-web",
          queue: "batch",
        }).toString(),
      });
      expect(add.status).toBe(303);
      const jobs = await fx.kernel.listJobs();
      const added = jobs.find((j) => j.title === "Việc lô qua web");
      expect(added?.queue).toBe("batch");

      const addBad = await httpRequest(handle.port, "POST", "/actions/add", {
        headers: { cookie },
        body: new URLSearchParams({
          csrf,
          title: "Việc mồ côi qua web",
          cmd: "echo mo-coi",
          queue: "ghost",
        }).toString(),
      });
      expect(addBad.status).toBe(400);
      expect(addBad.body).toContain('hàng đợi "ghost" chưa được khai báo');
      expect(
        (await fx.kernel.listJobs()).some(
          (j) => j.title === "Việc mồ côi qua web",
        ),
      ).toBe(false);
    } finally {
      await handle.close();
    }
  });
});
