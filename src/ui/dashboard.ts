// Bảng điều khiển WEB của AI OS — CÓ XÁC THỰC, ĐIỀU KHIỂN ĐƯỢC.
// Trang trạng thái cũ vốn chỉ đọc; nay chủ có thể ra lệnh ngay trên web:
// thêm việc shell mới, huỷ việc đang chờ, chạy lại việc đã lỗi, và bấm
// công tắc STOP. Vì có quyền ghi, dashboard bắt buộc xác thực:
//
// - Không có token thì máy chủ TỪ CHỐI khởi động (nơi lắp ráp — CLI —
//   kiểm tra trước và báo rõ; startDashboardServer cũng ném lỗi nếu
//   token rỗng). Token lấy từ biến môi trường AI_OS_DASHBOARD_TOKEN
//   hoặc trường "dashboardToken" trong file cấu hình của thư mục dữ
//   liệu; token KHÔNG bao giờ được ghi vào nhật ký hay thông báo lỗi.
// - So token bằng so sánh hằng-thời-gian trên bản băm SHA-256 của hai
//   phía (timingSafeEqual) — độ dài token cũng không lộ qua thời gian.
// - Chủ đưa token qua trang đăng nhập (POST /login) hoặc tham số
//   ?token= ở lần mở đầu, hoặc tiêu đề "Authorization: Bearer <token>"
//   cho các lần đọc bằng công cụ. Đăng nhập thành công tạo một PHIÊN:
//   cookie HttpOnly + SameSite=Strict chứa mã phiên ngẫu nhiên; token
//   gốc không nằm trong cookie.
// - Mọi hành động ghi (POST /actions/...) đòi hỏi phiên hợp lệ KÈM mã
//   CSRF riêng của phiên (sinh lúc đăng nhập, nhúng ẩn trong mọi form);
//   thiếu/sai CSRF → 403. Mỗi hành động ghi một sự kiện nhật ký riêng
//   (dashboard.job.add / dashboard.job.cancel / dashboard.job.retry /
//   dashboard.stop) để sổ đen truy lại được ai đã ra lệnh gì qua web.
// - Việc thêm qua web đi qua ĐÚNG cổng của nhân (kernel.enqueue → cổng
//   chính sách soi ở nhịp chạy) như việc thêm bằng CLI: lệnh cấm vẫn bị
//   chặn y hệt, dashboard không có đường tắt nào quanh cổng.
// - Máy chủ vẫn chỉ nghe trên 127.0.0.1. Muốn xem từ máy khác: dùng
//   đường hầm SSH (ssh -L), TUYỆT ĐỐI không mở 0.0.0.0 — dashboard chưa
//   có HTTPS, token đi trong máy qua localhost hoặc hầm SSH đã mã hoá.
//
// Lớp ui chỉ gọi qua domain (nhân + bộ dựng báo cáo + kiểm chứng chuỗi
// băm); các cổng được điểm lắp ráp (main.ts) truyền vào — file này không
// chạm thẳng vào infra.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { Job } from "../domain/job.js";
import { verifyChain, type ChainReport } from "../domain/journalChain.js";
import type { Kernel } from "../domain/kernel.js";
import { formatWeekday } from "../domain/wallclock.js";
import type { Hasher, Journal, TraceSpan } from "../domain/ports.js";
import type { PolicyConfig } from "../domain/policy.js";
import {
  buildStatusReport,
  type JobDurationSummary,
  type JobInjectionSummary,
  type JobVerifySummary,
  type StatusReport,
} from "../domain/report.js";
import { computeRunStats, formatDurationMs } from "../domain/stats.js";
import {
  AI_OS_JOB_ID_ATTRIBUTE,
  spanDurationMs,
} from "../domain/tracing.js";

/**
 * Các cổng dashboard cần. Khác bản chỉ đọc cũ ở hai điểm: `authToken`
 * (bí mật xác thực — bắt buộc, rỗng là không chạy) và `engageStop`
 * (nút STOP trên web dùng đúng công tắc dừng của OS).
 */
export interface DashboardDeps {
  kernel: Kernel;
  journal: Journal;
  hasher: Hasher;
  config: PolicyConfig;
  isStopped(): Promise<boolean>;
  engageStop(): Promise<void>;
  /** Token xác thực dashboard; chuỗi rỗng = cấu hình sai, không được chạy. */
  authToken: string;
}

/** Số việc gần nhất hiển thị trong bảng việc. */
export const DASHBOARD_RECENT_JOBS = 10;
/** Số sự kiện nhật ký gần nhất hiển thị. */
export const DASHBOARD_RECENT_EVENTS = 10;
/** Số lần chạy (vết) gần nhất hiển thị ở mục dòng thời gian tracing. */
export const DASHBOARD_RECENT_TRACES = 5;

/** Tên cookie phiên. Giá trị là mã phiên ngẫu nhiên — không phải token. */
const SESSION_COOKIE = "ai-os-session";
/** Trần kích thước thân của một POST — form điều khiển rất nhỏ, quá là lạ. */
const MAX_POST_BODY_BYTES = 64 * 1024;

/**
 * So hai token theo kiểu hằng-thời-gian: băm SHA-256 cả hai rồi mới
 * timingSafeEqual trên hai bản băm (luôn cùng độ dài) — thời gian so
 * không rò rỉ độ dài hay vị trí ký tự khác nhau của token.
 */
export function tokenMatches(candidate: string, expected: string): boolean {
  const candidateHash = createHash("sha256").update(candidate, "utf8").digest();
  const expectedHash = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(candidateHash, expectedHash);
}

/**
 * Thoát ký tự đặc biệt HTML. Tiêu đề việc và thông điệp nhật ký là dữ
 * liệu do người dùng nạp vào — chúng phải hiện thành CHỮ, không được
 * phép trở thành mã HTML/chạy script trong trang.
 */
export function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function renderChainSection(chain: ChainReport): string {
  if (chain.total === 0) {
    return "<p>Nhật ký trống — chưa có mục nào để kiểm chứng.</p>";
  }
  if (!chain.ok) {
    return (
      `<p class="bad">GÃY CHUỖI tại mục thứ ${chain.brokenAt}/${chain.total}. ` +
      `Lý do: ${escapeHtml(chain.reason ?? "")}</p>`
    );
  }
  const unprotected =
    chain.unprotectedCount > 0
      ? `; ${chain.unprotectedCount} mục đầu chưa có băm (nhật ký cũ, đoạn chưa được bảo vệ)`
      : "";
  return (
    `<p class="ok">NGUYÊN VẸN — ${chain.protectedCount}/${chain.total} mục ` +
    `có băm đều khớp chuỗi${unprotected}.</p>`
  );
}

/**
 * Ngữ cảnh điều khiển của một phiên đã đăng nhập: có nó thì trang mới
 * hiện form/nút bấm (kèm mã CSRF của phiên); không có thì trang thuần
 * hiển thị như bản chỉ đọc.
 */
export interface DashboardControls {
  csrfToken: string;
}

function renderControlsSection(controls: DashboardControls): string {
  const csrf = escapeHtml(controls.csrfToken);
  return `<h2>Điều khiển</h2>
<form method="post" action="/actions/add">
  <input type="hidden" name="csrf" value="${csrf}">
  <p><label>Tên việc <input type="text" name="title" required size="30"></label>
  <label>Lệnh shell <input type="text" name="cmd" required size="40"></label>
  <label>Lịch cron (tuỳ chọn) <input type="text" name="cron" size="24" placeholder="*/15 9-17 * * 1-5"></label>
  <label>Hàng đợi (tuỳ chọn) <input type="text" name="queue" size="14" placeholder="default"></label>
  <button type="submit">Thêm việc</button></p>
  <p>Lịch cron để trống = việc một lần. Biểu thức cron 5 trường chuẩn theo giờ của máy chủ; sai dạng sẽ bị từ chối kèm lý do. Chú ý quy tắc OR kinh điển: cả ngày-trong-tháng và ngày-trong-tuần cùng bị giới hạn thì khớp một trong hai là chạy.</p>
  <p>Hàng đợi để trống = hàng đợi mặc định "default". Hàng đợi có tên phải đã được khai báo trong cấu hình (khoá "queues") — chưa khai báo sẽ bị từ chối kèm lý do.</p>
</form>
<form method="post" action="/actions/stop">
  <input type="hidden" name="csrf" value="${csrf}">
  <p><button type="submit">Bật công tắc STOP (dừng nhận việc)</button>
  — việc thêm qua web vẫn qua cổng chính sách như qua CLI; lệnh cấm vẫn bị chặn.</p>
</form>
`;
}

/**
 * Mục THỐNG KÊ THEO HÀNG ĐỢI trên bảng điều khiển (cải tiến 47):
 * số việc theo trạng thái của TỪNG hàng đợi kèm trần mỗi chu kỳ
 * hiệu lực của nó — cùng số liệu với mục "Thống kê theo hàng
 * đợi" của lệnh `status`. Chỉ hiện khi có từ hai hàng đợi trở
 * lên: trang một-hàng-đợi (mọi cấu hình trước cải tiến này) giữ
 * nguyên như trước.
 */
function renderQueueStatsSection(report: StatusReport): string {
  if (report.queues.length <= 1) {
    return "";
  }
  const rows = report.queues
    .map(
      (queue) =>
        `<tr><td>${escapeHtml(queue.name)}</td><td>${queue.counts.queued}</td><td>${queue.counts.running}</td><td>${queue.counts.done}</td><td>${queue.counts.failed}</td><td>${queue.counts.blocked}</td><td>${queue.total}</td><td>tối đa ${queue.maxJobsPerCycle} việc, ngân sách ${queue.budgetPerCycle}</td></tr>`,
    )
    .join("\n      ");
  return `<h2>Số việc theo hàng đợi</h2>
<table>
  <tr><th>Hàng đợi</th><th>queued</th><th>running</th><th>done</th><th>failed</th><th>blocked</th><th>Tổng</th><th>Trần mỗi chu kỳ</th></tr>
      ${rows}
</table>
`;
}

function renderJobActionCell(
  job: StatusReport["jobs"][number],
  controls: DashboardControls,
): string {
  const csrf = escapeHtml(controls.csrfToken);
  const id = escapeHtml(job.id);
  if (job.status === "queued") {
    return (
      `<td><form method="post" action="/actions/cancel">` +
      `<input type="hidden" name="csrf" value="${csrf}">` +
      `<input type="hidden" name="jobId" value="${id}">` +
      `<button type="submit">Huỷ</button></form></td>`
    );
  }
  if (job.status === "failed") {
    return (
      `<td><form method="post" action="/actions/retry">` +
      `<input type="hidden" name="csrf" value="${csrf}">` +
      `<input type="hidden" name="jobId" value="${id}">` +
      `<button type="submit">Chạy lại</button></form></td>`
    );
  }
  return "<td></td>";
}

/**
 * Nhãn lịch của một việc trên bảng điều khiển — cùng cách viết với lệnh
 * `list` của CLI: việc không lịch là "—"; việc có lịch kèm mốc chạy tiếp
 * (nextRunAt) để chủ thấy ngay lần hẹn sắp tới mà không phải mở hồ sơ.
 */
export function scheduleLabel(job: Job): string {
  const next = job.nextRunAt ?? "—";
  if (job.runAt !== null) {
    return `một lần: ${job.runAt}`;
  }
  if (job.dailyAt !== null) {
    return `hằng ngày ${job.dailyAt}, chạy tiếp: ${next}`;
  }
  if (job.weeklyDay !== null && job.weeklyAt !== null) {
    return `hằng tuần ${formatWeekday(job.weeklyDay)} ${job.weeklyAt}, chạy tiếp: ${next}`;
  }
  if (job.monthlyDay !== null && job.monthlyAt !== null) {
    return `hằng tháng ngày ${job.monthlyDay} ${job.monthlyAt}, chạy tiếp: ${next}`;
  }
  if (job.cronExpr !== null) {
    return `lịch cron "${job.cronExpr}", chạy tiếp: ${next}`;
  }
  if (job.everyMs !== null) {
    return `lặp mỗi ${job.everyMs}ms, chạy tiếp: ${next}`;
  }
  return "—";
}

/**
 * Nhãn THỜI LƯỢNG của một việc trên bảng điều khiển — cùng mẫu hiển thị
 * với nhãn Lịch: "gần nhất <x> · tổng <y> (N lần chạy)" lấy từ sổ công
 * sức tổng hợp trong nhật ký. Chưa có sổ (báo cáo dựng không kèm thống
 * kê) thì lùi về hiệu finishedAt − startedAt của lần chạy đang ghi
 * trên hồ sơ việc; việc chưa chạy xong lần nào thì "—".
 *
 * Tham số `verifications` (cải tiến 41, mở rộng ở cải tiến 45):
 * bản đồ thời lượng KIỂM CHỨNG theo việc
 * (StatusReport.verifications, số liệu của cải tiến 34). Việc
 * có mục trong bản đồ — tức bước kiểm chứng đã chạy ít nhất
 * một lần — thì nhãn nối thêm đoạn kiểm chứng theo đúng tình
 * trạng đo: có ít nhất một lần ĐO ĐƯỢC thì " · kiểm chứng:
 * tổng <z> (M lần đo được)", trong đó tổng chỉ cộng các lần
 * đo được và M là đúng số lần đó; chưa lần nào đo được thì
 * " · kiểm chứng: N lần (chưa đo được thời lượng)" với N là
 * số lần kiểm chứng đã chạy — phân biệt rõ với việc chưa từng
 * kiểm chứng (không có mục, giữ nguyên nhãn như trước) mà vẫn
 * không hiện số giả cho bước không đo được. Bản đồ chỉ có ý
 * nghĩa trên nhánh "có sổ" (mọi khoá của nó đều là khoá của
 * `durations`, xem buildStatusReport).
 */
export function durationLabel(
  job: Job,
  durations?: Record<string, JobDurationSummary>,
  verifications?: Record<string, JobVerifySummary>,
): string {
  const summary = durations?.[job.id];
  if (summary !== undefined) {
    let label =
      `gần nhất ${formatDurationMs(summary.lastDurationMs)} · ` +
      `tổng ${formatDurationMs(summary.totalDurationMs)} (${summary.runs} lần chạy)`;
    const verify = verifications?.[job.id];
    if (verify !== undefined && verify.totalVerifyDurationMs !== null) {
      label +=
        ` · kiểm chứng: tổng ${formatDurationMs(verify.totalVerifyDurationMs)}` +
        ` (${verify.measuredVerifiedRuns} lần đo được)`;
    } else if (
      verify !== undefined &&
      verify.verifiedRuns > 0 &&
      verify.measuredVerifiedRuns === 0
    ) {
      // Kiểm chứng có chạy nhưng chưa lần nào đo được (cải tiến
      // 45): hiện số lần kèm ghi chú, KHÔNG hiện tổng — tránh
      // đọc nhầm thành "đã kiểm chứng 0ms".
      label += ` · kiểm chứng: ${verify.verifiedRuns} lần (chưa đo được thời lượng)`;
    }
    return label;
  }
  if (job.startedAt !== null && job.finishedAt !== null) {
    const ms = Date.parse(job.finishedAt) - Date.parse(job.startedAt);
    if (Number.isFinite(ms) && ms >= 0) {
      return `gần nhất ${formatDurationMs(ms)}`;
    }
  }
  return "—";
}

/**
 * Mục ĐẦU RA của các việc gần nhất trên bảng điều khiển: mỗi việc
 * đã chạy (có đầu ra) hiện bản THÔ trong một khối <pre>; khi bản
 * dành cho agent (`agentOutput`, bộ lọc đầu ra của cải tiến 24 —
 * bản việc agent ở khâu sau thật sự đọc làm ngữ cảnh, cải tiến 25)
 * KHÁC bản thô, trang hiện thêm khối bản đã lọc ngay bên dưới kèm
 * số byte tiết kiệm được tính trên hai bản đang lưu trong hồ sơ.
 * Hai bản bằng nhau (lọc tắt, hoặc đầu ra không nén được) thì chỉ
 * hiện bản thô — hiện hai khối giống hệt nhau là thừa. Không việc
 * nào có đầu ra thì cả mục vắng mặt. Mọi nội dung đều qua
 * escapeHtml như mọi dữ liệu người dùng khác trên trang.
 *
 * Tham số `injections` (cải tiến 31): bản đồ số byte ngữ cảnh đã
 * tiêm ở lần chạy gần nhất theo việc (StatusReport.injections).
 * Việc có mục trong bản đồ thì khối của nó thêm MỘT dòng "Ngữ
 * cảnh đã tiêm ở lần chạy gần nhất: …" — mỗi phía (phụ thuộc /
 * bộ nhớ) chỉ hiện khi phía đó thật sự được tiêm; việc không có
 * mục thì khối giữ nguyên như trước. Vắng tham số = như cũ.
 */
export function renderJobOutputsSection(
  jobs: Job[],
  injections?: Record<string, JobInjectionSummary>,
): string {
  const withOutput = jobs.filter((job) => job.output !== "");
  if (withOutput.length === 0) {
    return "";
  }
  const byteLength = (text: string) =>
    new TextEncoder().encode(text).length;
  const blocks = withOutput
    .map((job) => {
      const rawBytes = byteLength(job.output);
      let html =
        `<div class="job-output"><h3>${escapeHtml(job.title)} ` +
        `<small>(${job.status})</small></h3>` +
        `<p>Đầu ra thô (${rawBytes} byte):</p>` +
        `<pre>${escapeHtml(job.output)}</pre>`;
      if (job.agentOutput !== "" && job.agentOutput !== job.output) {
        const agentBytes = byteLength(job.agentOutput);
        html +=
          `<p>Đầu ra cho agent (đã lọc, ${agentBytes} byte — ` +
          `tiết kiệm ${rawBytes - agentBytes} byte):</p>` +
          `<pre>${escapeHtml(job.agentOutput)}</pre>`;
      }
      const injection = injections?.[job.id];
      if (injection !== undefined) {
        const parts: string[] = [];
        if (injection.contextBytes !== null && injection.contextBytes > 0) {
          parts.push(`${injection.contextBytes} byte (phụ thuộc)`);
        }
        if (injection.memoryBytes !== null && injection.memoryBytes > 0) {
          parts.push(`${injection.memoryBytes} byte (bộ nhớ)`);
        }
        if (parts.length > 0) {
          html +=
            `<p>Ngữ cảnh đã tiêm ở lần chạy gần nhất: ` +
            `${parts.join(" + ")}</p>`;
        }
      }
      return html + "</div>";
    })
    .join("\n");
  return `\n<h2>Đầu ra của việc gần nhất</h2>\n${blocks}\n`;
}

/** Mốc của span theo mili-giây epoch, đọc từ trường nano dạng chuỗi; null khi không đọc được. */
function spanStartMs(span: TraceSpan): number | null {
  try {
    return Number(BigInt(span.startTimeUnixNano) / 1_000_000n);
  } catch {
    return null;
  }
}

function spanEndMs(span: TraceSpan): number | null {
  try {
    return Number(BigInt(span.endTimeUnixNano) / 1_000_000n);
  } catch {
    return null;
  }
}

/** Phần trăm làm tròn 2 số lẻ cho style của thanh dòng thời gian. */
function timelinePct(part: number, whole: number): string {
  if (whole <= 0) {
    return "0";
  }
  return String(Math.round((part / whole) * 10000) / 100);
}

/**
 * Mục DÒNG THỜI GIAN (waterfall) của tracing trên bảng điều
 * khiển (cải tiến 33): đưa các span của file vết (cải tiến 29 —
 * trước nay chỉ đọc được bằng lệnh `trace` ở CLI) lên web. Tối
 * đa DASHBOARD_RECENT_TRACES lần chạy gần nhất có span, lần mới
 * nhất hiện trước; mỗi lần chạy là một khối: tiêu đề (tên việc
 * tra từ danh sách việc, mốc bắt đầu, đầu traceId) rồi mỗi span
 * một hàng — nhãn (tên span theo quy ước GenAI, trạng thái
 * ĐẠT/LỖI như lệnh `trace`, thời lượng tính từ chính hai mốc
 * nano của span, model/số token/mã thoát CHỈ khi span mang các
 * thuộc tính đó) và một thanh ngang đặt theo tỉ lệ thời gian
 * trong cửa sổ của cả lần chạy. Span con (bước kiểm chứng) thụt
 * vào 2rem và mang nhãn "(kiểm chứng)". Màu thanh theo trạng
 * thái: xanh = OK, đỏ = ERROR (đúng hai màu .ok/.bad của trang).
 *
 * Thuần HTML/CSS do máy chủ dựng, style để NGAY trong thuộc
 * tính của từng thanh (không thêm luật CSS nào vào khối <style>
 * chung) — nên khi không có span nào, hàm trả "" và trang giữ
 * nguyên từng byte như trước. Mọi dữ liệu lấy từ span (tên
 * span, model) đều qua escapeHtml như mọi dữ liệu khác trên
 * trang: span là dữ liệu quan trắc, không phải HTML.
 */
export function renderTraceTimelineSection(
  spans: TraceSpan[],
  jobs: Job[],
): string {
  if (spans.length === 0) {
    return "";
  }
  // Nhóm span theo vết (một lần chạy = một traceId), giữ thứ tự
  // xuất hiện trong file vết (lần chạy cũ → mới).
  const traces = new Map<string, TraceSpan[]>();
  for (const span of spans) {
    const group = traces.get(span.traceId) ?? [];
    group.push(span);
    traces.set(span.traceId, group);
  }
  const recent = [...traces.entries()].slice(-DASHBOARD_RECENT_TRACES).reverse();
  const titleById = new Map(jobs.map((job) => [job.id, job.title]));

  const blocks = recent.map(([traceId, group]) => {
    // Span gốc trước, span con sau — như lệnh `trace`.
    const ordered = [...group].sort((a, b) => {
      if (a.parentSpanId === undefined && b.parentSpanId !== undefined) {
        return -1;
      }
      if (a.parentSpanId !== undefined && b.parentSpanId === undefined) {
        return 1;
      }
      return 0;
    });
    const root = ordered.find((span) => span.parentSpanId === undefined);
    const starts = ordered
      .map(spanStartMs)
      .filter((ms): ms is number => ms !== null);
    const ends = ordered
      .map(spanEndMs)
      .filter((ms): ms is number => ms !== null);
    const windowStart = starts.length > 0 ? Math.min(...starts) : 0;
    const windowEnd = ends.length > 0 ? Math.max(...ends) : windowStart;
    const windowMs = windowEnd - windowStart;

    const rootJobId = root?.attributes[AI_OS_JOB_ID_ATTRIBUTE];
    const jobLabel =
      typeof rootJobId === "string"
        ? (titleById.get(rootJobId) ?? rootJobId)
        : "(không rõ việc)";
    const rootStart = root ? spanStartMs(root) : null;
    let html =
      `<div class="trace-run"><h3>${escapeHtml(jobLabel)} ` +
      `<small>(trace ${escapeHtml(traceId.slice(0, 8))}…` +
      (rootStart !== null
        ? `, bắt đầu ${escapeHtml(new Date(rootStart).toISOString())}`
        : "") +
      `)</small></h3>`;

    for (const span of ordered) {
      const isChild = span.parentSpanId !== undefined;
      const ok = span.status.code === "STATUS_CODE_OK";
      const extras: string[] = [];
      if (span.attributes["ai_os.verify"] === true) {
        extras.push("kiểm chứng");
      }
      const model = span.attributes["gen_ai.request.model"];
      if (typeof model === "string") {
        extras.push(`model ${model}`);
      }
      const inputTokens = span.attributes["gen_ai.usage.input_tokens"];
      const outputTokens = span.attributes["gen_ai.usage.output_tokens"];
      if (typeof inputTokens === "number" || typeof outputTokens === "number") {
        extras.push(
          `token vào ${typeof inputTokens === "number" ? inputTokens : "—"}, ra ${typeof outputTokens === "number" ? outputTokens : "—"}`,
        );
      }
      const exitCode = span.attributes["ai_os.exit_code"];
      if (typeof exitCode === "number") {
        extras.push(`mã thoát ${exitCode}`);
      }
      const start = spanStartMs(span);
      const duration = spanDurationMs(span);
      const left =
        windowMs > 0 && start !== null
          ? timelinePct(start - windowStart, windowMs)
          : "0";
      const width =
        windowMs > 0
          ? timelinePct(duration ?? 0, windowMs)
          : "100";
      html +=
        `<div${isChild ? ' style="margin-left:2rem;"' : ""}>` +
        `<div>${isChild ? "↳ " : ""}${escapeHtml(span.name)} ` +
        `<span class="${ok ? "ok" : "bad"}">[${ok ? "ĐẠT" : "LỖI"}]</span> ` +
        `${formatDurationMs(duration)}` +
        (extras.length > 0 ? ` — ${escapeHtml(extras.join(", "))}` : "") +
        `</div>` +
        `<div style="position:relative;height:14px;background:#eee;border:1px solid #ccc;margin:0.15rem 0 0.5rem;">` +
        `<div style="position:absolute;top:2px;height:10px;left:${left}%;width:${width}%;min-width:2px;background:${ok ? "#0a6c03" : "#b00020"};"></div>` +
        `</div></div>`;
    }
    return html + "</div>";
  });

  return `\n<h2>Dòng thời gian lần chạy gần nhất</h2>\n${blocks.join("\n")}\n`;
}

/**
 * Dựng trang HTML của bảng điều khiển từ báo cáo + kết quả kiểm chứng
 * chuỗi băm. Hàm thuần (không I/O) để test kiểm chứng nội dung trực tiếp.
 * Có `controls` (phiên đã đăng nhập) thì trang kèm form điều khiển và
 * nút hành động từng việc; không có thì trang thuần hiển thị.
 */
export function renderDashboardPage(
  report: StatusReport,
  chain: ChainReport,
  generatedAtIso: string,
  controls?: DashboardControls,
  traces?: TraceSpan[],
): string {
  const counts = report.counts;
  const countRows = (
    ["queued", "running", "done", "failed", "blocked"] as const
  )
    .map((status) => `<tr><td>${status}</td><td>${counts[status]}</td></tr>`)
    .join("\n      ");

  // Việc gần nhất: tạo sau hiện trước (sắp xếp ổn định giữ thứ tự hàng
  // đợi khi hai việc trùng thời điểm tạo).
  const recentJobs = [...report.jobs]
    .sort((a, b) => {
      if (a.createdAt === b.createdAt) {
        return 0;
      }
      return a.createdAt < b.createdAt ? 1 : -1;
    })
    .slice(0, DASHBOARD_RECENT_JOBS);
  const jobRows =
    recentJobs.length === 0
      ? `<tr><td colspan="${controls ? 8 : 7}">(hàng đợi trống)</td></tr>`
      : recentJobs
          .map((job) => {
            // Dấu KIỂM CHỨNG (cải tiến 27): chỉ gắn khi lần chạy gần
            // nhất thật sự qua bước kiểm chứng (verified khác null) —
            // việc không đặt lệnh kiểm chứng hiện nguyên như trước.
            const verifyMark =
              job.verified === null
                ? ""
                : job.verified
                  ? ' <span title="Lệnh kiểm chứng của lần chạy gần nhất đạt (thoát 0)">✓ kiểm chứng</span>'
                  : ' <span title="Lệnh kiểm chứng của lần chạy gần nhất trượt — lần chạy tính là thất bại">✗ kiểm chứng</span>';
            const base =
              `<tr><td>${escapeHtml(job.title)}</td><td>${job.status}${verifyMark}</td>` +
              `<td>${job.priority}</td><td>${job.attempts}/${job.maxRetries}</td>` +
              `<td>${escapeHtml(job.queue)}</td>` +
              `<td>${escapeHtml(scheduleLabel(job))}</td>` +
              `<td>${escapeHtml(durationLabel(job, report.durations, report.verifications))}</td>`;
            return controls
              ? base + renderJobActionCell(job, controls) + "</tr>"
              : base + "</tr>";
          })
          .join("\n      ");

  const journalItems =
    report.recentJournal.length === 0
      ? "<li>(chưa có sự kiện nào)</li>"
      : report.recentJournal
          .slice(-DASHBOARD_RECENT_EVENTS)
          .map(
            (entry) =>
              `<li><code>${escapeHtml(entry.at)}</code> ` +
              `<strong>${escapeHtml(entry.event)}</strong> — ${escapeHtml(entry.message)}</li>`,
          )
          .join("\n      ");

  const gateLine = report.stopped
    ? '<p class="bad">Công tắc STOP: ĐANG DỪNG — OS không nhận việc.</p>'
    : '<p class="ok">Công tắc STOP: ĐANG CHẠY — OS sẵn sàng nhận việc.</p>';

  const modeLine = controls
    ? "Trang điều khiển (đã đăng nhập), tự làm mới mỗi 10 giây."
    : "Trang chỉ hiển thị, tự làm mới mỗi 10 giây.";

  return `<!doctype html>
<html lang="vi">
<head>
<meta charset="utf-8">
<meta http-equiv="refresh" content="10">
<title>AI OS — Bảng điều khiển</title>
<style>
  body { font-family: system-ui, sans-serif; margin: 2rem; line-height: 1.45; }
  table { border-collapse: collapse; margin: 0.5rem 0 1rem; }
  th, td { border: 1px solid #999; padding: 0.25rem 0.6rem; text-align: left; }
  .ok { color: #0a6c03; }
  .bad { color: #b00020; font-weight: 600; }
  code { font-size: 0.85em; }
  form { display: inline; }
  .job-output pre { background: #f4f4f4; border: 1px solid #ccc; padding: 0.5rem; overflow-x: auto; white-space: pre-wrap; margin: 0.25rem 0 0.75rem; }
  .job-output h3 { margin: 1rem 0 0.25rem; }
  .job-output p { margin: 0.25rem 0; }
</style>
</head>
<body>
<h1>AI OS — Bảng điều khiển</h1>
<p>${modeLine} Cập nhật lúc: ${escapeHtml(generatedAtIso)}</p>
${controls ? renderControlsSection(controls) : ""}
<h2>Cổng an toàn</h2>
${gateLine}
<p>Trần mỗi chu kỳ: tối đa <strong>${report.policy.maxJobsPerCycle}</strong> việc, ngân sách <strong>${report.policy.budgetPerCycle}</strong>/chu kỳ, worker tối đa ${report.policy.workerTimeoutMs}ms, ${report.policy.forbiddenCount} mẫu lệnh cấm.</p>

<h2>Hàng đợi — số việc theo trạng thái</h2>
<table>
  <tr><th>Trạng thái</th><th>Số việc</th></tr>
      ${countRows}
</table>
<p>Tổng số việc: <strong>${report.total}</strong></p>
${renderQueueStatsSection(report)}
<h2>Việc gần nhất</h2>
<table>
  <tr><th>Tên việc</th><th>Trạng thái</th><th>Ưu tiên</th><th>Đã thử lại</th><th>Hàng đợi</th><th>Lịch</th><th>Thời lượng</th>${controls ? "<th>Hành động</th>" : ""}</tr>
      ${jobRows}
</table>
${renderJobOutputsSection(recentJobs, report.injections)}
${renderTraceTimelineSection(traces ?? [], report.jobs)}<h2>Nhật ký gần nhất (${report.recentJournal.length} sự kiện)</h2>
<ul>
      ${journalItems}
</ul>

<h2>Toàn vẹn nhật ký (chuỗi băm)</h2>
${renderChainSection(chain)}
</body>
</html>
`;
}

/** Trang đăng nhập tối thiểu: một ô nhập token, không gì khác. */
export function renderLoginPage(): string {
  return `<!doctype html>
<html lang="vi">
<head>
<meta charset="utf-8">
<title>AI OS — Đăng nhập bảng điều khiển</title>
<style>
  body { font-family: system-ui, sans-serif; margin: 2rem; line-height: 1.45; }
</style>
</head>
<body>
<h1>AI OS — Đăng nhập</h1>
<p>Bảng điều khiển cần token xác thực (biến môi trường AI_OS_DASHBOARD_TOKEN hoặc trường dashboardToken trong file cấu hình).</p>
<form method="post" action="/login">
  <p><label>Token <input type="password" name="token" required size="40"></label>
  <button type="submit">Đăng nhập</button></p>
</form>
</body>
</html>
`;
}

/** Gom dữ liệu tươi từ các cổng rồi dựng trang — mỗi lần gọi là một lần đọc mới. */
export async function fetchDashboardPage(
  deps: DashboardDeps,
  controls?: DashboardControls,
): Promise<string> {
  const jobs = await deps.kernel.listJobs();
  const recentJournal = await deps.journal.recent(DASHBOARD_RECENT_EVENTS);
  const allEntries = await deps.journal.all();
  const chain = verifyChain(allEntries, deps.hasher);
  // Cột Thời lượng lấy từ SỔ CÔNG SỨC tổng hợp trên cùng toàn bộ nhật
  // ký vừa đọc cho kiểm chứng chuỗi băm — không thêm lượt đọc nào.
  const runStats = computeRunStats(allEntries, jobs);
  const report = buildStatusReport(
    jobs,
    recentJournal,
    await deps.isStopped(),
    deps.config,
    runStats,
  );
  // Mục DÒNG THỜI GIAN lấy span từ cùng cổng TraceStore mà lệnh
  // `trace` dùng (Kernel.listTraces) — chỉ đọc, KHÔNG lệ thuộc
  // công tắc tracing (công tắc chỉ cai việc ghi span mới). Đọc
  // lỗi (kho vết chưa lắp ở cấu hình chạy này, file vết hỏng
  // giữa) thì mục vắng hẳn — tiền lệ mục token của lệnh `stats`:
  // lớp quan trắc phụ không làm hỏng trang chính, và lỗi đọc
  // vết có bề mặt báo riêng ở lệnh `trace`.
  let spans: TraceSpan[] = [];
  try {
    spans = await deps.kernel.listTraces();
  } catch {
    spans = [];
  }
  return renderDashboardPage(
    report,
    chain,
    new Date().toISOString(),
    controls,
    spans,
  );
}

export interface DashboardHandle {
  /** Cổng thật đang nghe (khác cổng yêu cầu khi mở bằng cổng 0 trong test). */
  port: number;
  close(): Promise<void>;
}

/** Một phiên đăng nhập: mã CSRF riêng, sinh lúc đăng nhập, chết khi máy chủ tắt. */
interface Session {
  csrfToken: string;
}

function newSession(sessions: Map<string, Session>): {
  id: string;
  session: Session;
} {
  const id = randomBytes(32).toString("hex");
  const session: Session = {
    csrfToken: randomBytes(32).toString("hex"),
  };
  sessions.set(id, session);
  return { id, session };
}

function sessionCookieHeader(sessionId: string): string {
  return `${SESSION_COOKIE}=${sessionId}; HttpOnly; SameSite=Strict; Path=/`;
}

function readSession(
  req: IncomingMessage,
  sessions: Map<string, Session>,
): Session | null {
  const header = req.headers.cookie;
  if (!header) {
    return null;
  }
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) {
      continue;
    }
    if (part.slice(0, eq).trim() === SESSION_COOKIE) {
      return sessions.get(part.slice(eq + 1).trim()) ?? null;
    }
  }
  return null;
}

/** Token mang theo tiêu đề Authorization: Bearer — dùng cho lần đọc bằng công cụ. */
function bearerToken(req: IncomingMessage): string | null {
  const header = req.headers.authorization;
  if (!header || !header.startsWith("Bearer ")) {
    return null;
  }
  return header.slice("Bearer ".length);
}

function sendText(
  res: ServerResponse,
  status: number,
  text: string,
  extraHeaders: Record<string, string> = {},
): void {
  res.writeHead(status, {
    "content-type": "text/plain; charset=utf-8",
    ...extraHeaders,
  });
  res.end(text);
}

function redirectHome(res: ServerResponse, sessionId?: string): void {
  const headers: Record<string, string> = { location: "/" };
  if (sessionId) {
    headers["set-cookie"] = sessionCookieHeader(sessionId);
  }
  res.writeHead(303, headers);
  res.end();
}

/** Đọc thân POST dạng form (application/x-www-form-urlencoded) có trần kích thước. */
function readFormBody(
  req: IncomingMessage,
): Promise<URLSearchParams | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_POST_BODY_BYTES) {
        resolve(null);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      resolve(
        new URLSearchParams(Buffer.concat(chunks).toString("utf8")),
      );
    });
    req.on("error", () => {
      resolve(null);
    });
  });
}

/**
 * Ghi sự kiện hành động web vào nhật ký. Thông điệp chỉ chứa tên/id của
 * việc — TUYỆT ĐỐI không chứa token hay mã phiên/CSRF.
 */
async function logDashboardAction(
  deps: DashboardDeps,
  event: string,
  jobId: string | null,
  message: string,
): Promise<void> {
  await deps.journal.append({
    at: new Date().toISOString(),
    event,
    jobId,
    message,
  });
}

async function handleRequest(
  deps: DashboardDeps,
  sessions: Map<string, Session>,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  try {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const path = url.pathname;
    const method = req.method ?? "GET";

    // Trang đăng nhập + xử lý đăng nhập: hai đường duy nhất không cần
    // phiên. Token sai ở đây vẫn là 401 như mọi đường khác.
    if (path === "/login") {
      if (method === "GET") {
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
        });
        res.end(renderLoginPage());
        return;
      }
      if (method === "POST") {
        const form = await readFormBody(req);
        const candidate = form?.get("token") ?? "";
        if (!tokenMatches(candidate, deps.authToken)) {
          sendText(res, 401, "Token không đúng — không đăng nhập được.\n");
          return;
        }
        const { id } = newSession(sessions);
        redirectHome(res, id);
        return;
      }
      sendText(res, 405, "Chỉ hỗ trợ GET/POST.\n", { allow: "GET, POST" });
      return;
    }

    // Mở đầu bằng ?token= (tiện cho lần mở trình duyệt đầu tiên): đúng
    // token thì tạo phiên + chuyển về "/" để token không nằm lại trên
    // thanh địa chỉ; sai thì 401.
    if (method === "GET" && path === "/" && url.searchParams.has("token")) {
      const candidate = url.searchParams.get("token") ?? "";
      if (!tokenMatches(candidate, deps.authToken)) {
        sendText(res, 401, "Token không đúng.\n");
        return;
      }
      const { id } = newSession(sessions);
      redirectHome(res, id);
      return;
    }

    // Từ đây mọi đường đều cần xác thực: phiên (cookie) hoặc Bearer.
    const session = readSession(req, sessions);
    const bearer = bearerToken(req);
    const bearerOk =
      bearer !== null && tokenMatches(bearer, deps.authToken);
    if (!session && !bearerOk) {
      sendText(
        res,
        401,
        "Chưa xác thực — đăng nhập tại /login hoặc gửi tiêu đề Authorization: Bearer <token>.\n",
        { "www-authenticate": "Bearer" },
      );
      return;
    }

    if (method === "GET") {
      if (path !== "/") {
        sendText(res, 404, "Không tìm thấy trang.\n");
        return;
      }
      // Bearer đọc được trang hiển thị (không có ngữ cảnh phiên → không
      // hiện form điều khiển); phiên thì kèm điều khiển + mã CSRF.
      const html = await fetchDashboardPage(
        deps,
        session ? { csrfToken: session.csrfToken } : undefined,
      );
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
      });
      res.end(html);
      return;
    }

    if (method === "POST") {
      // Mọi POST ghi đều là hành động điều khiển: bắt buộc có PHIÊN và
      // mã CSRF của phiên. Bearer một mình không ghi được — CSRF chỉ
      // tồn tại trong phiên, đúng thiết kế chống giả mạo yêu cầu.
      if (!session) {
        sendText(
          res,
          403,
          "Hành động ghi cần đăng nhập bằng phiên (trang /login) — Bearer chỉ để đọc.\n",
        );
        return;
      }
      const form = await readFormBody(req);
      if (!form) {
        sendText(res, 400, "Thân yêu cầu không hợp lệ hoặc quá lớn.\n");
        return;
      }
      const csrf = form.get("csrf") ?? "";
      if (!tokenMatches(csrf, session.csrfToken)) {
        sendText(res, 403, "Thiếu hoặc sai mã CSRF của phiên.\n");
        return;
      }

      if (path === "/actions/add") {
        const title = (form.get("title") ?? "").trim();
        const cmd = (form.get("cmd") ?? "").trim();
        if (!title || !cmd) {
          sendText(res, 400, "Cần cả tên việc và lệnh shell.\n");
          return;
        }
        // Ô lịch cron tuỳ chọn: để trống = việc một lần như trước.
        // Biểu thức sai bị nhân (createJob) từ chối — bắt lỗi ở đây
        // để trả 400 kèm lý do rõ ràng thay vì lỗi 500 chung chung.
        const cronRaw = (form.get("cron") ?? "").trim();
        // Ô hàng đợi tuỳ chọn (cải tiến 47): để trống = hàng đợi
        // mặc định "default". Hàng đợi chưa khai báo trong cấu
        // hình bị nhân từ chối ở cổng nạp — cùng đường bắt lỗi
        // 400 kèm lý do như lịch cron ở trên.
        const queueRaw = (form.get("queue") ?? "").trim();
        try {
          const job = await deps.kernel.enqueue({
            title,
            kind: "shell",
            commandLine: cmd,
            cronExpr: cronRaw !== "" ? cronRaw : undefined,
            queue: queueRaw !== "" ? queueRaw : undefined,
          });
          await logDashboardAction(
            deps,
            "dashboard.job.add",
            job.id,
            `Thêm việc qua bảng điều khiển: ${job.title}`,
          );
        } catch (err) {
          sendText(
            res,
            400,
            `${err instanceof Error ? err.message : String(err)}\n`,
          );
          return;
        }
        redirectHome(res);
        return;
      }

      if (path === "/actions/cancel" || path === "/actions/retry") {
        const jobId = (form.get("jobId") ?? "").trim();
        if (!jobId) {
          sendText(res, 400, "Thiếu mã việc (jobId).\n");
          return;
        }
        try {
          const job =
            path === "/actions/cancel"
              ? await deps.kernel.cancelJob(jobId)
              : await deps.kernel.requeueJob(jobId);
          await logDashboardAction(
            deps,
            path === "/actions/cancel"
              ? "dashboard.job.cancel"
              : "dashboard.job.retry",
            job.id,
            path === "/actions/cancel"
              ? `Huỷ việc qua bảng điều khiển: ${job.title}`
              : `Chạy lại việc qua bảng điều khiển: ${job.title}`,
          );
        } catch (err) {
          sendText(
            res,
            400,
            `${err instanceof Error ? err.message : String(err)}\n`,
          );
          return;
        }
        redirectHome(res);
        return;
      }

      if (path === "/actions/stop") {
        await deps.engageStop();
        await logDashboardAction(
          deps,
          "dashboard.stop",
          null,
          "Bật công tắc STOP qua bảng điều khiển.",
        );
        redirectHome(res);
        return;
      }

      sendText(res, 404, "Không tìm thấy hành động.\n");
      return;
    }

    sendText(res, 405, "Chỉ hỗ trợ GET/POST.\n", { allow: "GET, POST" });
  } catch {
    sendText(res, 500, "Lỗi khi xử lý yêu cầu bảng điều khiển.\n");
  }
}

/**
 * Mở máy chủ dashboard trên 127.0.0.1 (chỉ máy này xem được; từ xa thì
 * dùng đường hầm SSH). Thiếu token xác thực thì TỪ CHỐI khởi động —
 * dashboard có quyền ghi, chạy mở là không chấp nhận được.
 * Hứa (promise) chỉ hoàn thành khi máy chủ đã nghe; lỗi chiếm cổng
 * sẽ làm hứa bị từ chối để CLI báo rõ và thoát mã 1.
 */
export function startDashboardServer(
  deps: DashboardDeps,
  port: number,
): Promise<DashboardHandle> {
  if (!deps.authToken) {
    return Promise.reject(
      new Error(
        "Dashboard cần token xác thực: đặt biến môi trường AI_OS_DASHBOARD_TOKEN hoặc trường \"dashboardToken\" trong file cấu hình — không chạy mở.",
      ),
    );
  }
  const sessions = new Map<string, Session>();
  const server: Server = createServer((req, res) => {
    void handleRequest(deps, sessions, req, res);
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      const address = server.address();
      const actualPort =
        typeof address === "object" && address !== null
          ? address.port
          : port;
      resolve({
        port: actualPort,
        close: () =>
          new Promise<void>((resolveClose, rejectClose) => {
            server.close((err) =>
              err ? rejectClose(err) : resolveClose(),
            );
          }),
      });
    });
  });
}
