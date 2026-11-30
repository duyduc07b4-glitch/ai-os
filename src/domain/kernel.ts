// Nhân điều phối (kernel) — "bộ não" của AI OS.
// Nó giữ nhịp heartbeat, nhận việc từ hàng đợi, cho qua cổng chính sách,
// giao cho quản lý worker chạy, và ghi mọi sự kiện vào nhật ký.
// Nhân không biết việc được lưu ở đâu hay worker chạy bằng cách nào —
// tất cả qua cổng (port), nên thay hạ tầng không đổi được hành vi nhân.
import { evaluateDependencies, indexById } from "./dependencies.js";
import { nextCronOccurrence } from "./cron.js";
import {
  createJob,
  DEFAULT_QUEUE_NAME,
  formatTimeoutSeconds,
  summarize,
  summarizeByQueue,
  transition,
  type Job,
  type JobKind,
  type JobStatus,
  type WorktreeChange,
} from "./job.js";
import type {
  ArtifactInventory,
  Clock,
  DataLock,
  IdGen,
  JobRunRecord,
  Journal,
  JobStore,
  MemoryEntry,
  MemoryStore,
  Sleeper,
  StopSignal,
  TraceSpan,
  TraceStore,
  TraceExporter,
  WorkerResult,
  WorkerRunner,
  WorktreeApplier,
  WorktreeApplyEntry,
  WorktreeInventory,
} from "./ports.js";
import {
  buildMemoryContext,
  describeMemorySkipReason,
  extractMemoryWrites,
  planMemoryWrites,
  type MemoryContext,
  type MemoryWriteCaps,
} from "./memory.js";
import { filterCommandOutput } from "./outputFilter.js";
import {
  evaluateJob,
  isKnownQueue,
  knownQueueNames,
  planCycle,
  type PolicyConfig,
} from "./policy.js";
import {
  AI_OS_JOB_ID_ATTRIBUTE,
  buildRunSpans,
  type RunSpanInput,
} from "./tracing.js";
import {
  formatWeekday,
  nextDailyOccurrence,
  nextMonthlyOccurrence,
  nextWeeklyOccurrence,
} from "./wallclock.js";

export interface KernelDeps {
  store: JobStore;
  journal: Journal;
  stopSignal: StopSignal;
  /** Mỗi loại việc một bộ chạy; thiếu loại nào thì việc loại đó bị "failed". */
  workers: Partial<Record<JobKind, WorkerRunner>>;
  /**
   * Bộ kiểm kê sản phẩm đầu ra (tuỳ chọn): khi được lắp, nhân kiểm kê thư
   * mục riêng của mỗi việc NGAY khi nó chuyển sang "done" và lưu danh
   * sách vào hồ sơ việc (sự kiện job.artifacts). Không lắp thì việc "done"
   * vẫn giữ danh sách rỗng như trước — hành vi cũ không đổi.
   */
  artifactInventory?: ArtifactInventory;
  /**
   * Bộ sổ sách WORKTREE (tuỳ chọn): khi được lắp, nhân tính BẢNG KÊ
   * THAY ĐỔI của bản sao worktree ngay khi một lần chạy của việc
   * worktree kết thúc (cả "done" lẫn "failed"), lưu vào hồ sơ việc
   * (sự kiện job.worktree.diff), rồi dọn bản sao. Không lắp thì việc
   * worktree vẫn chạy (bản sao do cổng môi trường tạo) nhưng không
   * có bảng kê và bản sao không được dọn — điểm lắp ráp thật luôn
   * lắp bộ này cùng gốc hộp cát với cổng môi trường.
   */
  worktreeInventory?: WorktreeInventory;
  /**
   * Bộ GỘP WORKTREE VỀ NGUỒN (tuỳ chọn): khi được lắp, chủ gọi được
   * lệnh gộp (Kernel.applyWorktree — qua CLI là `apply-worktree`) để
   * đưa bảng kê của lần chạy gần nhất về thư mục nguồn, sau kiểm
   * chứng xung đột all-or-nothing. Nhân KHÔNG BAO GIỜ tự gọi bộ này
   * trong chu kỳ chạy — gộp là quyết định của chủ, không phải của
   * nhịp heartbeat. Không lắp thì lệnh gộp từ chối rõ ràng.
   */
  worktreeApplier?: WorktreeApplier;
  /**
   * Bộ chạy LỆNH KIỂM CHỨNG (tuỳ chọn — cải tiến 27): khi được lắp,
   * mỗi lần chạy THÀNH CÔNG của một việc có lệnh kiểm chứng
   * (Job.verifyCommand) được bộ này chạy thêm lệnh đó trước khi
   * lần chạy được tính là "done" — xem bước kiểm chứng trong
   * runCycle. Ở điểm lắp ráp thật, đây là CHÍNH worker shell (bộ
   * chạy dòng lệnh của OS): lệnh kiểm chứng là một dòng lệnh shell,
   * và chạy qua cùng worker đó nghĩa là nó hưởng đúng thư mục riêng
   * của việc, cổng môi trường, tầng cách ly và trần thời gian hiệu
   * lực của việc. KHÔNG lắp mà việc có lệnh kiểm chứng thì bước
   * kiểm chứng tính là TRƯỢT với lý do rõ ràng trong nhật ký (sự
   * kiện job.verify_failed) — không bao giờ lặng lẽ cho qua một
   * kiểm chứng không chạy được, theo đúng tiền lệ "thiếu bộ chạy
   * cho loại việc" của nhân.
   */
  verifyWorker?: WorkerRunner;
  /**
   * Kho BỘ NHỚ DỰ ÁN (tuỳ chọn — cải tiến 28): khi được lắp VÀ
   * công tắc PolicyConfig.agentMemory đang bật, nhân (a) tiêm
   * các mục nhớ liên quan vào prompt của việc AGENT trước khi
   * chạy (xem buildMemoryContext ở domain/memory.ts), và (b)
   * trích các dòng `AIOS-MEMORY:` trong đầu ra của việc agent
   * vào kho sau khi nó chạy xong, qua các trần ghi. Kho do nhân
   * quản lý và nằm ngoài hộp cát của việc — việc không bao giờ
   * chạm thẳng vào nó. Không lắp kho, hoặc công tắc tắt, thì
   * hành vi y hệt trước cải tiến 28. Lỗi đọc/ghi kho trong chu
   * kỳ KHÔNG làm hỏng chu kỳ (tiền lệ sổ sách worktree): ghi
   * sự kiện job.memory.error rồi đi tiếp — bộ nhớ là lớp làm
   * giàu, không phải cổng an toàn.
   */
  memoryStore?: MemoryStore;
  /**
   * Kho FILE VẾT (tuỳ chọn — cải tiến 29): khi được lắp VÀ công
   * tắc PolicyConfig.tracing đang bật, mỗi lần chạy việc kết
   * thúc được nhân biến thành các span theo quy ước GenAI của
   * OpenTelemetry (domain/tracing.ts) và ghi vào kho này (file
   * <data>/traces.jsonl ở điểm lắp ráp). Không lắp kho, hoặc
   * công tắc tắt, thì không span nào được ghi — hành vi y hệt
   * trước cải tiến 29. GHI VẾT LỖI KHÔNG BAO GIỜ làm hỏng lần
   * chạy hay chu kỳ: lỗi được nuốt thành sự kiện
   * job.trace.error trong nhật ký (tiền lệ job.memory.error
   * của cải tiến 28) — vết là lớp quan trắc, không phải cổng
   * an toàn. Việc ĐỌC vết (lệnh CLI `trace`, mục token của
   * `stats`) đi qua listTraces/tracesForJob của nhân và KHÔNG
   * lệ thuộc công tắc — như lệnh `memory` với agentMemory.
   */
  traceStore?: TraceStore;
  /**
   * Bộ XUẤT VẾT OTLP (tuỳ chọn — cải tiến 38, gom lô ở cải
   * tiến 42): khi được lắp VÀ PolicyConfig.tracingExport khác
   * null, các span của mỗi lần chạy SAU KHI đã ghi an toàn vào
   * kho vết được nhân đẩy thêm qua cổng này tới collector bên
   * ngoài — một lần gọi cho cả lô của lần chạy. Điểm lắp ráp
   * chỉ dựng bộ xuất khi cấu hình bật, và nhân còn kiểm lại
   * cấu hình ở đây: thiếu một trong hai điều kiện thì không
   * lần xuất nào xảy ra và không kết nối mạng nào mở — hành vi
   * y hệt trước cải tiến 38.
   * Lỗi xuất KHÔNG BAO GIỜ làm hỏng lần chạy hay chu kỳ: nhân
   * nuốt thành sự kiện job.trace.export_failed (tiền lệ
   * job.trace.error của chính kho vết) — xuất là lớp quan trắc
   * phụ thứ hai, sau cả file vết tại chỗ.
   */
  traceExporter?: TraceExporter;
  /**
   * KHOÁ thư mục dữ liệu (tuỳ chọn): khi được lắp, mọi thao tác SỬA
   * trạng thái của nhân (nạp việc, huỷ việc, chạy lại việc, gộp
   * worktree, và từng chu kỳ chạy) đều chạy TRONG khoá — một tiến
   * trình ai-os thứ hai trên cùng thư mục dữ liệu sẽ nhận lỗi rõ
   * ràng "đang bị khoá" thay vì ghi đè lẫn nhau làm mất việc. Khoá
   * được giữ theo TỪNG thao tác/chu kỳ rồi nhả ngay (chế độ serve
   * nhả khoá giữa các chu kỳ, nên lệnh khác vẫn chen vào được giữa
   * hai chu kỳ); các lần ghi nhật ký bên trong dùng CÙNG thể hiện
   * khoá qua tính lồng nhau của nó. Không lắp thì nhân chạy không
   * khoá như trước (test trong bộ nhớ, hoặc chạy một mình một tiến
   * trình và chủ tự chịu trách nhiệm không mở tiến trình thứ hai).
   */
  dataLock?: DataLock;
  clock: Clock;
  idGen: IdGen;
  sleeper: Sleeper;
  config: PolicyConfig;
  /**
   * Múi giờ của TIẾN TRÌNH, dùng để dịch lịch giờ tường (--daily
   * "HH:MM", --weekly, --monthly) và lịch cron (--cron) sang mốc
   * ISO — quy tắc chọn múi giờ ghi ở domain/wallclock.ts (điểm
   * lắp ráp truyền biến TZ nếu có, không thì múi giờ hệ thống).
   * Thiếu thì nhân dùng "UTC".
   */
  timeZone?: string;
}

export interface EnqueueInput {
  title: string;
  kind: JobKind;
  commandLine: string;
  cost?: number;
  /**
   * Tên HÀNG ĐỢI việc thuộc về (cải tiến 47): vắng = hàng đợi mặc
   * định "default". Hàng đợi có tên phải ĐƯỢC KHAI BÁO trong cấu
   * hình (khoá "queues" của PolicyConfig) — nhân từ chối nạp vào
   * hàng đợi chưa khai báo ngay tại cổng nạp kèm danh sách hàng
   * đợi đang có, để không việc nào rơi vào hàng đợi không tồn
   * tại và treo không bao giờ chạy. Dạng tên do createJob kiểm.
   */
  queue?: string;
  /** Độ ưu tiên: càng lớn càng được nhận trước (mặc định 0). */
  priority?: number;
  /** Số lần tối đa thử lại khi thất bại (mặc định 0 = không thử lại). */
  maxRetries?: number;
  /**
   * Trần thời gian riêng của việc (mili-giây, > 0): worker bị giết đúng
   * ở trần này thay cho trần mặc định của OS. Không có thì việc dùng
   * trần mặc định (PolicyConfig.workerTimeoutMs).
   */
  timeoutMs?: number;
  /**
   * Id các việc phụ thuộc: việc mới chỉ chạy khi mọi việc này đã "done".
   * Mỗi id phải là của một việc ĐÃ có trong hàng đợi (nên vòng phụ thuộc
   * không thể hình thành — phụ thuộc luôn trỏ về việc nạp trước).
   */
  dependsOn?: string[];
  /**
   * Khoảng lặp (mili-giây, > 0): có thì việc là việc ĐỊNH KỲ — chạy xong
   * sẽ tự xếp lại vào hàng đợi với thời điểm chạy kế tiếp = lúc hoàn
   * thành + khoảng này. Không có thì là việc một lần như thường.
   */
  everyMs?: number;
  /**
   * Mốc giờ tường MỘT LẦN (ISO): có thì việc hẹn chạy đúng một lần vào
   * mốc đó (mốc ở quá khứ = tới hẹn ngay, chạy ở chu kỳ đầu tiên).
   * Không kết hợp được với everyMs/dailyAt — createJob từ chối xung đột.
   */
  runAt?: string;
  /**
   * Giờ tường HẰNG NGÀY ("HH:MM", theo múi giờ của tiến trình): có thì
   * việc hẹn chạy mỗi ngày vào giờ đó; chạy xong tự xếp lịch sang ngày
   * mai cùng giờ. Không kết hợp được với everyMs/runAt.
   */
  dailyAt?: string;
  /**
   * Thứ trong tuần (0–6, 0 = Chủ nhật) của lịch HẰNG TUẦN — đi cặp với
   * weeklyAt: có cả hai thì việc hẹn chạy mỗi tuần vào thứ + giờ đó;
   * chạy xong tự xếp lịch sang tuần sau. Không kết hợp với các lịch khác.
   */
  weeklyDay?: number;
  /** Giờ tường "HH:MM" của lịch hằng tuần — đi cặp với weeklyDay. */
  weeklyAt?: string;
  /**
   * Ngày trong tháng (1–31) của lịch HẰNG THÁNG — đi cặp với monthlyAt:
   * có cả hai thì việc hẹn chạy mỗi tháng vào ngày + giờ đó; tháng thiếu
   * ngày hẹn thì BỎ QUA tháng đó (không chạy bù, không kẹp cuối tháng).
   * Không kết hợp với các lịch khác.
   */
  monthlyDay?: number;
  /** Giờ tường "HH:MM" của lịch hằng tháng — đi cặp với monthlyDay. */
  monthlyAt?: string;
  /**
   * Biểu thức CRON 5 trường (ví dụ lịch mỗi 15 phút trong giờ
   * hành chính, Thứ hai–Thứ sáu) của lịch CRON: có thì việc hẹn
   * chạy theo biểu thức đó (theo múi giờ của tiến trình — xem
   * domain/cron.ts, gồm quy tắc OR kinh điển khi cả
   * ngày-trong-tháng và ngày-trong-tuần cùng bị giới hạn); chạy
   * xong tự xếp lịch sang lần khớp kế tiếp. Biểu thức sai bị
   * createJob từ chối ngay tại cổng nạp. Không kết hợp với các
   * lịch khác.
   */
  cronExpr?: string;
  /**
   * Thư mục NGUỒN worktree (đường dẫn tuyệt đối): có thì việc là
   * việc worktree — mỗi lần chạy làm trong một bản sao riêng của
   * thư mục này (nguồn không bao giờ bị ghi; thay đổi nằm ở bản
   * sao và được tính thành bảng kê khi lần chạy kết thúc). Dạng
   * đường dẫn + gốc cấm do createJob kiểm (domain/job.ts).
   */
  worktreeSource?: string;
  /**
   * Lệnh KIỂM CHỨNG tuỳ chọn (một dòng lệnh shell): có thì mỗi lần
   * chạy thành công của việc được chạy thêm lệnh này (trong thư
   * mục riêng của việc, đầu ra của việc đưa qua stdin) và chỉ được
   * tính là "done" khi lệnh kiểm chứng cũng thoát 0 — xem trường
   * Job.verifyCommand. Cổng chính sách soi lệnh này như dòng lệnh
   * chính trước khi việc chạy.
   */
  verifyCommand?: string;
}

/** Kết quả một lần gọi gộp worktree (Kernel.applyWorktree) — nguyên liệu để CLI in kế hoạch/kết quả. */
export interface WorktreeApplyOutcome {
  /** Hồ sơ việc sau khi gộp (đã có worktreeAppliedAt khi applied = true); khi chưa gộp là hồ sơ như lúc gọi. */
  job: Job;
  /** true = lần gọi này chỉ xem kế hoạch (--dry-run), không đụng vào nguồn. */
  dryRun: boolean;
  /** Kế hoạch kiểm chứng từng dòng bảng kê (sẵn sàng / xung đột / không gộp được + lý do). */
  entries: WorktreeApplyEntry[];
  /** true = đã thật sự ghi về nguồn. */
  applied: boolean;
  /** Số tệp thường đã ghi về nguồn (0 khi chưa gộp). */
  written: number;
  /** Số liên kết mềm đã tạo ở nguồn (0 khi chưa gộp). */
  symlinks: number;
  /** Số mục đã xoá khỏi nguồn (0 khi chưa gộp). */
  deleted: number;
  /**
   * Các đường thuộc danh sách đích khi gộp theo danh sách (gộp
   * chọn lọc --files, hoặc gộp nốt phần còn lại của bảng kê đã
   * gộp dở), theo thứ tự bảng kê; null chỉ khi đi đúng đường gộp
   * toàn bộ của cải tiến 19 (không --files và bảng kê chưa từng
   * được gộp chọn lọc).
   */
  selectedFiles: string[] | null;
  /** Số dòng bảng kê bị bỏ qua vì không được chọn (0 khi gộp toàn bộ). */
  skippedChanges: number;
}

/**
 * Kiểm dạng + đối chiếu DANH SÁCH CHỌN của gộp chọn lọc (--files,
 * cải tiến 35) với bảng kê của việc: mỗi mục chủ gõ phải là đường
 * dẫn TƯƠNG ĐỐI trong cây thư mục của việc (cấm đường tuyệt đối,
 * cấm đoạn ".." thoát cây, cấm ký tự phân cách "\") và phải có
 * mặt trong bảng kê — đường lạ là lỗi rõ ràng, vì chọn một đường
 * không có thay đổi nào để gộp là thao tác vô nghĩa. Trả các
 * đường đã chuẩn hoá (bỏ đoạn "."/rỗng, khử trùng) theo THỨ TỰ
 * BẢNG KÊ để thông báo + nhật ký ổn định. Ném lỗi ở mục sai đầu
 * tiên — việc kiểm diễn ra TRƯỚC mọi kế hoạch/ghi, nên một danh
 * sách lẫn mục sai là không gộp gì cả (nguyên tử ở mức quyết
 * định).
 */
export function selectWorktreeFiles(
  rawFiles: readonly string[],
  changes: readonly WorktreeChange[],
): string[] {
  const knownPaths = new Set(changes.map((change) => change.path));
  const wanted = new Set<string>();
  for (const raw of rawFiles) {
    const shown = raw.trim();
    if (shown.length === 0) {
      throw new Error(
        "Không gộp được: danh sách --files có mục rỗng — mỗi mục phải là một đường dẫn tương đối trong cây thư mục của việc, cách nhau bằng dấu phẩy.",
      );
    }
    if (
      shown.startsWith("/") ||
      shown.includes("\\") ||
      /^[A-Za-z]:/.test(shown)
    ) {
      throw new Error(
        `Không gộp được: đường "${shown}" trong --files là đường dẫn TUYỆT ĐỐI (hoặc chứa ký tự phân cách lạ) — --files chỉ nhận đường dẫn tương đối trong cây thư mục của việc.`,
      );
    }
    const parts = shown
      .split("/")
      .filter((part) => part !== "" && part !== ".");
    if (parts.some((part) => part === "..")) {
      throw new Error(
        `Không gộp được: đường "${shown}" trong --files chứa đoạn ".." thoát khỏi cây thư mục của việc — bị từ chối.`,
      );
    }
    const normalized = parts.join("/");
    if (normalized.length === 0) {
      throw new Error(
        `Không gộp được: đường "${shown}" trong --files không trỏ vào tệp nào trong cây thư mục của việc.`,
      );
    }
    if (!knownPaths.has(normalized)) {
      throw new Error(
        `Không gộp được: đường "${normalized}" không có trong bảng kê thay đổi của việc — không có thay đổi nào để gộp cho đường này. Các đường có trong bảng kê: ${[...knownPaths].join(", ")}.`,
      );
    }
    wanted.add(normalized);
  }
  const selected: string[] = [];
  for (const change of changes) {
    if (wanted.has(change.path) && !selected.includes(change.path)) {
      selected.push(change.path);
    }
  }
  return selected;
}

export interface CycleSummary {
  cycle: number;
  halted: boolean;
  ran: number;
  blocked: number;
  failed: number;
  deferred: number;
}

export interface KernelStatus {
  stopped: boolean;
  counts: Record<JobStatus, number>;
  total: number;
  /**
   * Số việc theo trạng thái PHÂN THEO HÀNG ĐỢI (cải tiến 47):
   * có mục cho MỌI hàng đợi đã khai báo trong cấu hình (kể cả
   * hàng đợi chưa có việc nào — toàn 0) cộng mọi hàng đợi đang
   * có việc. Nguyên liệu cho thống kê theo hàng đợi ở các bề
   * mặt hiển thị.
   */
  queues: Record<string, Record<JobStatus, number>>;
}

export interface ServeOptions {
  /** Nghỉ giữa hai chu kỳ khi chạy nền (mili-giây); 0 = chạy liền không nghỉ. */
  intervalMs: number;
  /** Trần số chu kỳ; 0 hoặc âm = không giới hạn (chạy tới khi STOP bật). */
  maxCycles: number;
  /** Móc báo cáo tuỳ chọn: được gọi sau mỗi chu kỳ (CLI dùng để in tiến độ). */
  onCycle?: (summary: CycleSummary) => void;
}

/** Lý do vòng lặp chạy nền kết thúc: chạm trần số chu kỳ, hoặc công tắc STOP. */
export type ServeEndReason = "stop" | "maxcycles";

export interface ServeSummary {
  /** Số chu kỳ đã chạy (gồm cả chu kỳ bị STOP chặn ở nhịp đầu, nếu có). */
  cyclesRun: number;
  endReason: ServeEndReason;
  ran: number;
  blocked: number;
  failed: number;
  deferred: number;
}

/**
 * Trần ký tự cho NGỮ CẢNH PHỤ THUỘC tiêm vào prompt của việc agent
 * (cải tiến 25): đầu ra của MỖI việc phụ thuộc đóng góp tối đa chừng
 * này ký tự, và TỔNG các phần đóng góp không vượt trần tổng — prompt
 * được tiêm không phình vô hạn theo số việc phụ thuộc. Con số đủ
 * cho một việc agent nhận trọn ngữ cảnh của 2–3 việc phụ thuộc sau
 * khi bản đã lọc của cải tiến 24 đã nén phần thừa. Trần áp lên PHẦN
 * ĐẦU RA của việc phụ thuộc (khung phân mục và dòng ghi chú cắt
 * không tính vào trần); mọi chỗ cắt đều có dòng ghi chú ngay trong
 * prompt, không cắt lặng lẽ.
 *
 * Từ cải tiến 31, hai con số này là GIÁ TRỊ MẶC ĐỊNH của hai khoá
 * cấu hình PolicyConfig.agentContextPerDependencyChars /
 * agentContextTotalChars: nhân truyền giá trị cấu hình vào
 * buildDependencyContext, và defaultPolicyConfig mang đúng hai
 * hằng số này — không đặt khoá trong config.json thì hành vi
 * không đổi một byte so với khi chúng còn là hằng số cứng.
 */
export const AGENT_CONTEXT_PER_DEPENDENCY_CHARS = 3_000;
export const AGENT_CONTEXT_TOTAL_CHARS = 8_000;

/**
 * Cặp trần tiêm ngữ cảnh phụ thuộc (ký tự) — nhân lấy từ
 * PolicyConfig (cải tiến 31); buildDependencyContext vắng tham
 * số này thì dùng hai hằng số mặc định ở trên.
 */
export interface DependencyContextCaps {
  perDependencyChars: number;
  totalChars: number;
}

/** Một phần ngữ cảnh đã tiêm: việc phụ thuộc nào đóng góp, bao nhiêu byte. */
export interface DependencyContextPart {
  jobId: string;
  title: string;
  /** Số byte UTF-8 của phần đầu ra đã tiêm (sau khi cắt) của việc phụ thuộc này. */
  bytes: number;
  /** true = đầu ra của việc phụ thuộc dài hơn trần nên đã bị cắt (prompt có dòng ghi chú ở phần đó). */
  truncated: boolean;
}

/** Kết quả dựng ngữ cảnh phụ thuộc cho một việc agent sắp chạy. */
export interface DependencyContext {
  /**
   * Prompt HIỆU LỰC truyền cho worker: prompt gốc + khối ngữ cảnh
   * phụ thuộc. Hồ sơ việc trong hàng đợi VẪN giữ prompt gốc — bản
   * này chỉ sống trong lần chạy.
   */
  prompt: string;
  /** Tổng số byte đầu ra phụ thuộc đã tiêm (sau cắt) — con số ghi vào sự kiện job.context và sổ công sức. */
  injectedBytes: number;
  /** Chi tiết từng việc phụ thuộc đã đóng góp (theo đúng thứ tự dependsOn). */
  parts: DependencyContextPart[];
  /** Số việc phụ thuộc CÓ đầu ra nhưng bị bỏ qua vì tổng các phần trước đã chạm trần tổng. */
  omitted: number;
}

/** Độ dài theo BYTE UTF-8 — cùng đơn vị với thống kê byte của bộ lọc đầu ra. */
function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

/**
 * Dựng NGỮ CẢNH PHỤ THUỘC cho một việc agent sắp chạy (cải tiến 25
 * — nối tiếp cải tiến 24): đầu ra của từng việc phụ thuộc đã "done"
 * được đính kèm vào prompt, để việc agent ở khâu sau THẬT SỰ đọc
 * được kết quả của khâu trước thay vì chỉ biết chúng đã chạy xong.
 * Nguồn của mỗi phần là bản ĐÃ LỌC (`agentOutput`) khi việc phụ
 * thuộc có bản đó; không có (hồ sơ cũ được chuẩn hoá về chuỗi rỗng)
 * thì lùi về đầu ra THÔ (`output`) — khi công tắc lọc tắt, hai bản
 * vốn bằng nhau nên đường lùi này cũng là đường thường. Mỗi phần bị
 * cắt ở trần mỗi-phụ-thuộc, tổng các phần ở trần tổng — hai trần
 * lấy từ tham số `caps` (nhân truyền từ PolicyConfig, cải tiến
 * 31), vắng tham số thì là hai hằng số mặc định
 * AGENT_CONTEXT_PER_DEPENDENCY_CHARS / AGENT_CONTEXT_TOTAL_CHARS;
 * phần bị cắt mang dòng ghi chú ngay trong prompt, và việc phụ
 * thuộc bị bỏ qua vì chạm trần tổng cũng được ghi chú ở cuối khối
 * (ghi chú nêu đúng trần tổng HIỆU LỰC đã áp).
 *
 * Trả null khi KHÔNG có phần nào để tiêm (mọi việc phụ thuộc đều
 * không có đầu ra, hoặc không tìm thấy hồ sơ "done" của chúng —
 * không nên xảy ra vì nhân chỉ chọn việc đã đủ phụ thuộc) → nơi gọi
 * giữ nguyên prompt gốc, hành vi y như trước cải tiến này.
 *
 * Kỷ luật an toàn: cổng chính sách vẫn soi PROMPT GỐC của việc như
 * trước và quyết định của cổng không đổi. Phần tiêm thêm là DỮ LIỆU
 * đầu ra của các việc đã chạy xong — những việc đó đã qua cổng khi
 * chúng chạy — chứ không phải một dòng lệnh mới, nên không soi lại;
 * và việc nhận ngữ cảnh là việc agent (prompt là dữ liệu đầu vào
 * của nó), không phải việc shell (dòng lệnh của việc shell không
 * bao giờ bị tiêm — tiêm vào lệnh là phá lệnh).
 */
export function buildDependencyContext(
  job: Job,
  jobsById: Map<string, Job>,
  caps: DependencyContextCaps = {
    perDependencyChars: AGENT_CONTEXT_PER_DEPENDENCY_CHARS,
    totalChars: AGENT_CONTEXT_TOTAL_CHARS,
  },
): DependencyContext | null {
  const sections: string[] = [];
  const parts: DependencyContextPart[] = [];
  let omitted = 0;
  let usedChars = 0;
  for (const depId of job.dependsOn) {
    const dep = jobsById.get(depId);
    if (!dep || dep.status !== "done") {
      continue;
    }
    const source = dep.agentOutput !== "" ? dep.agentOutput : dep.output;
    if (source === "") {
      continue;
    }
    const remaining = caps.totalChars - usedChars;
    if (remaining <= 0) {
      omitted += 1;
      continue;
    }
    const cap = Math.min(caps.perDependencyChars, remaining);
    const truncated = source.length > cap;
    const text = truncated ? source.slice(0, cap) : source;
    usedChars += text.length;
    parts.push({
      jobId: dep.id,
      title: dep.title,
      bytes: utf8ByteLength(text),
      truncated,
    });
    sections.push(
      `[Việc phụ thuộc "${dep.title}" (${dep.id})]\n${text}` +
        (truncated
          ? "\n[ai-os: đầu ra của việc phụ thuộc này đã bị cắt bớt cho vừa trần ngữ cảnh — bản đầy đủ nằm trong hồ sơ việc.]"
          : ""),
    );
  }
  if (parts.length === 0) {
    return null;
  }
  if (omitted > 0) {
    sections.push(
      `[ai-os: còn ${omitted} việc phụ thuộc nữa có đầu ra nhưng không được đính kèm — đã chạm trần tổng ngữ cảnh ${caps.totalChars} ký tự.]`,
    );
  }
  return {
    prompt:
      `${job.commandLine}\n\n` +
      "--- Ngữ cảnh: đầu ra của các việc phụ thuộc (ai-os tự đính kèm) ---\n" +
      sections.join("\n\n") +
      "\n--- Hết ngữ cảnh phụ thuộc ---",
    injectedBytes: parts.reduce((sum, part) => sum + part.bytes, 0),
    parts,
    omitted,
  };
}

export class Kernel {
  constructor(private readonly deps: KernelDeps) {}

  /** Múi giờ hiệu lực cho lịch giờ tường (xem KernelDeps.timeZone). */
  private get timeZone(): string {
    return this.deps.timeZone ?? "UTC";
  }

  /**
   * Chạy một thao tác sửa trạng thái TRONG khoá thư mục dữ liệu khi
   * khoá được lắp (xem KernelDeps.dataLock); không lắp thì chạy thẳng.
   */
  private withDataLock<T>(fn: () => Promise<T>): Promise<T> {
    return this.deps.dataLock ? this.deps.dataLock.withLock(fn) : fn();
  }

  private log(
    event: string,
    jobId: string | null,
    message: string,
    metrics?: JobRunRecord,
  ) {
    return this.deps.journal.append({
      at: this.deps.clock.nowIso(),
      event,
      jobId,
      message,
      ...(metrics !== undefined ? { metrics } : {}),
    });
  }

  /**
   * Dựng SỔ CÔNG SỨC (JobRunRecord) cho một lần chạy vừa kết thúc, để
   * gắn vào sự kiện kết thúc trong nhật ký. Nguồn số đo theo thứ tự ưu
   * tiên: (1) số worker tự đo — thời lượng bằng đồng hồ đơn điệu quanh
   * vòng đời tiến trình + CPU/bộ nhớ lấy mẫu từ /proc; (2) thời lượng
   * lùi về hiệu finishedAt − startedAt theo đồng hồ của OS khi worker
   * không đo (worker giả, hoặc kết quả "chưa có bộ chạy"); (3) CPU/bộ
   * nhớ không có nguồn nào thì null — sổ công sức không bịa số.
   */
  private runRecord(
    startedAt: string | null,
    finishedAt: string | null,
    result: WorkerResult,
    outputStats?: { rawBytes: number; filteredBytes: number },
    injectedContextBytes?: number,
    injectedMemoryBytes?: number,
    verifyDurationMs?: number | null,
  ): JobRunRecord {
    const startMs = startedAt !== null ? Date.parse(startedAt) : Number.NaN;
    const endMs = finishedAt !== null ? Date.parse(finishedAt) : Number.NaN;
    const clockDurationMs =
      Number.isFinite(startMs) && Number.isFinite(endMs)
        ? Math.max(0, endMs - startMs)
        : null;
    return {
      durationMs: result.metrics?.durationMs ?? clockDurationMs,
      exitCode: result.exitCode,
      signal: result.signal ?? null,
      cpuMs: result.metrics?.cpuMs ?? null,
      peakMemoryBytes: result.metrics?.peakMemoryBytes ?? null,
      // Thống kê byte của BỘ LỌC ĐẦU RA (cải tiến 24): chỉ ghi khi
      // công tắc outputFilter đang bật (điểm gọi truyền số đo vào);
      // tắt thì hai trường vắng hẳn — sổ giữ nguyên dạng cũ.
      ...(outputStats !== undefined
        ? {
            outputBytes: outputStats.rawBytes,
            filteredOutputBytes: outputStats.filteredBytes,
          }
        : {}),
      // Số byte NGỮ CẢNH PHỤ THUỘC đã tiêm vào prompt (cải tiến 25):
      // chỉ ghi khi lần chạy này là việc agent và ngữ cảnh thật sự
      // được đính kèm; không tiêm thì trường vắng hẳn như trên.
      ...(injectedContextBytes !== undefined ? { injectedContextBytes } : {}),
      // Số byte BỘ NHỚ DỰ ÁN đã tiêm vào prompt (cải tiến 28):
      // cùng kỷ luật vắng-khi-không-tiệm như injectedContextBytes.
      ...(injectedMemoryBytes !== undefined ? { injectedMemoryBytes } : {}),
      // Thời lượng của riêng BƯỚC KIỂM CHỨNG (cải tiến 34): chỉ
      // ghi khi bước kiểm chứng thật sự đã chạy ở lần chạy này
      // (điểm gọi truyền số đo vào); không chạy thì trường vắng
      // hẳn. durationMs ở trên vẫn là số đo của lần chạy VIỆC.
      ...(verifyDurationMs !== undefined ? { verifyDurationMs } : {}),
    };
  }

  /** Thêm một việc mới vào hàng đợi (trạng thái "queued") và ghi nhật ký. */
  async enqueue(input: EnqueueInput): Promise<Job> {
    return this.withDataLock(() => this.enqueueLocked(input));
  }

  private async enqueueLocked(input: EnqueueInput): Promise<Job> {
    const jobs = await this.deps.store.load();
    const job = createJob({
      id: this.deps.idGen.next(),
      title: input.title,
      kind: input.kind,
      commandLine: input.commandLine,
      queue: input.queue,
      cost: input.cost ?? 1,
      createdAt: this.deps.clock.nowIso(),
      priority: input.priority,
      maxRetries: input.maxRetries,
      timeoutMs: input.timeoutMs,
      dependsOn: input.dependsOn,
      everyMs: input.everyMs,
      runAt: input.runAt,
      dailyAt: input.dailyAt,
      weeklyDay: input.weeklyDay,
      weeklyAt: input.weeklyAt,
      monthlyDay: input.monthlyDay,
      monthlyAt: input.monthlyAt,
      cronExpr: input.cronExpr,
      worktreeSource: input.worktreeSource,
      verifyCommand: input.verifyCommand,
      timeZone: this.timeZone,
    });
    // Phụ thuộc chỉ được trỏ tới việc đã có trong hàng đợi: id lạ bị từ
    // chối ngay tại cổng nạp, thay vì để việc con treo vô hạn chờ một việc
    // không bao giờ xuất hiện.
    for (const depId of job.dependsOn) {
      if (!jobs.some((existing) => existing.id === depId)) {
        throw new Error(
          `Không thể thêm việc "${job.title}": việc phụ thuộc ${depId} không tồn tại trong hàng đợi.`,
        );
      }
    }
    // Hàng đợi có tên phải ĐƯỢC KHAI BÁO trong cấu hình (cải tiến
    // 47): nạp vào hàng đợi chưa khai báo là tạo việc mồ côi không
    // bao giờ được nhận chạy (planCycle chỉ xét hàng đợi đã khai
    // báo) — từ chối ngay tại cổng nạp kèm danh sách hàng đợi
    // đang có, như cách phụ thuộc lạ bị từ chối ở trên.
    if (!isKnownQueue(this.deps.config, job.queue)) {
      throw new Error(
        `Không thể thêm việc "${job.title}": hàng đợi "${job.queue}" chưa được khai báo trong cấu hình. Các hàng đợi đang có: ${knownQueueNames(this.deps.config).join(", ")}. Khai báo hàng đợi "${job.queue}" trong config.json (khoá "queues") trước, hoặc bỏ --queue để dùng hàng đợi mặc định.`,
      );
    }
    jobs.push(job);
    await this.deps.store.save(jobs);
    const notes: string[] = [];
    if (job.queue !== DEFAULT_QUEUE_NAME) {
      notes.push(`hàng đợi: ${job.queue}`);
    }
    if (job.dependsOn.length > 0) {
      notes.push(`phụ thuộc: ${job.dependsOn.join(", ")}`);
    }
    if (job.timeoutMs !== null) {
      notes.push(`trần thời gian riêng ${formatTimeoutSeconds(job.timeoutMs)}`);
    }
    if (job.everyMs !== null) {
      notes.push(`định kỳ mỗi ${job.everyMs}ms`);
    }
    if (job.runAt !== null) {
      notes.push(`lịch tường một lần lúc ${job.runAt}`);
    }
    if (job.dailyAt !== null) {
      notes.push(
        `lịch tường hằng ngày ${job.dailyAt} (${this.timeZone}), chạy đầu lúc ${job.nextRunAt ?? "—"}`,
      );
    }
    if (job.weeklyDay !== null && job.weeklyAt !== null) {
      notes.push(
        `lịch tường hằng tuần ${formatWeekday(job.weeklyDay)} ${job.weeklyAt} (${this.timeZone}), chạy đầu lúc ${job.nextRunAt ?? "—"}`,
      );
    }
    if (job.monthlyDay !== null && job.monthlyAt !== null) {
      notes.push(
        `lịch tường hằng tháng ngày ${job.monthlyDay} ${job.monthlyAt} (${this.timeZone}), chạy đầu lúc ${job.nextRunAt ?? "—"}`,
      );
    }
    if (job.cronExpr !== null) {
      notes.push(
        `lịch cron "${job.cronExpr}" (${this.timeZone}), chạy đầu lúc ${job.nextRunAt ?? "—"}`,
      );
    }
    if (job.worktreeSource !== null) {
      notes.push(
        `worktree: chạy trong bản sao riêng của ${job.worktreeSource} (nguồn không bị ghi)`,
      );
    }
    if (job.verifyCommand !== null) {
      notes.push(
        `kèm lệnh kiểm chứng "${job.verifyCommand}" (chạy sau mỗi lần chạy thành công; trượt là lần chạy tính thất bại)`,
      );
    }
    await this.log(
      "job.enqueued",
      job.id,
      notes.length > 0
        ? `Thêm việc: ${job.title} (${notes.join("; ")})`
        : `Thêm việc: ${job.title}`,
    );
    return job;
  }

  async listJobs(): Promise<Job[]> {
    return this.deps.store.load();
  }

  /**
   * Bộ ba TRẦN GHI bộ nhớ hiệu lực, lấy từ CẤU HÌNH (cải tiến
   * 44 — như cách các trần tiêm lấy từ PolicyConfig ở cải tiến
   * 31): mặc định của PolicyConfig đúng bằng ba hằng số cũ của
   * domain/memory.ts nên không đặt khoá thì kế hoạch ghi và câu
   * lý do bỏ qua không đổi một byte. Cả hai đường ghi (thu
   * hoạch từ việc agent và lệnh `memory add` của chủ) dùng
   * chung bộ ba này.
   */
  private memoryWriteCaps(): MemoryWriteCaps {
    const config = this.deps.config;
    return {
      maxEntriesPerRun: config.memoryWriteMaxEntriesPerRun,
      maxEntryChars: config.memoryWriteMaxEntryChars,
      maxStoreChars: config.memoryWriteMaxStoreChars,
    };
  }

  /**
   * THU HOẠCH BỘ NHỚ từ đầu ra của một lần chạy agent (cải tiến
   * 28): trích các dòng AIOS-MEMORY: (domain/memory.ts), lập kế
   * hoạch ghi qua các trần so với kho hiện tại, ghi các mục đạt
   * vào kho với nguồn = id việc này và thời gian = đồng hồ của
   * OS, rồi ghi sự kiện job.memory.written (mục đã ghi) và/hoặc
   * job.memory.skipped (mục bị bỏ qua kèm lý do từng mục). Không
   * có dòng đánh dấu nào → không làm gì cả, không sự kiện. Mọi
   * lỗi đọc/ghi kho đều bị nuốt thành sự kiện job.memory.error:
   * thu hoạch là sổ sách phụ, KHÔNG BAO GIỜ được đổi kết cục
   * của lần chạy hay làm hỏng chu kỳ (tiền lệ sổ sách worktree).
   */
  private async harvestMemory(job: Job, output: string): Promise<void> {
    const store = this.deps.memoryStore;
    if (!store) {
      return;
    }
    const candidates = extractMemoryWrites(output);
    if (candidates.length === 0) {
      return;
    }
    try {
      const existing = await store.list();
      const caps = this.memoryWriteCaps();
      const plan = planMemoryWrites(
        existing,
        candidates,
        job.id,
        this.deps.clock.nowIso(),
        caps,
      );
      for (const entry of plan.toWrite) {
        await store.append(entry);
      }
      if (plan.toWrite.length > 0) {
        await this.log(
          "job.memory.written",
          job.id,
          `Việc agent "${job.title}" để lại ${plan.toWrite.length} mục nhớ mới trong kho bộ nhớ dự án: ${plan.toWrite
            .map((entry) => `"${entry.topic}"`)
            .join(", ")}.`,
        );
      }
      if (plan.skipped.length > 0) {
        await this.log(
          "job.memory.skipped",
          job.id,
          `Bỏ qua ${plan.skipped.length} đề xuất ghi nhớ của việc "${job.title}": ${plan.skipped
            .map(
              (skip) =>
                `"${skip.candidate.topic}" (${describeMemorySkipReason(skip.reason, caps)})`,
            )
            .join("; ")} — việc vẫn tính kết quả như thường, ghi nhớ trượt trần không phải lỗi của việc.`,
        );
      }
    } catch (err) {
      await this.log(
        "job.memory.error",
        job.id,
        `Không thu hoạch được bộ nhớ từ đầu ra của việc "${job.title}": ${err instanceof Error ? err.message : String(err)} — việc vẫn tính kết quả như thường.`,
      );
    }
  }

  /**
   * Toàn bộ kho BỘ NHỚ DỰ ÁN theo thứ tự ghi (cũ → mới) — phục
   * vụ lệnh CLI `memory list`. Kho chưa được lắp ở điểm lắp ráp
   * thì ném lỗi rõ ràng để CLI báo lại (không lặng lẽ hiện kho
   * trống giả). Việc ĐỌC kho của chủ KHÔNG lệ thuộc công tắc
   * agentMemory — công tắc chỉ cai việc agent tự đọc/ghi.
   */
  async listMemory(): Promise<MemoryEntry[]> {
    if (!this.deps.memoryStore) {
      throw new Error(
        "Kho bộ nhớ dự án chưa được lắp ở điểm lắp ráp — lệnh memory không khả dụng trong cấu hình chạy này.",
      );
    }
    return this.deps.memoryStore.list();
  }

  /**
   * Tìm trong kho bộ nhớ theo MỘT từ khoá (không phân biệt hoa
   * thường, khớp chuỗi con trong chủ đề + nội dung) — phục vụ
   * lệnh CLI `memory search`. Từ khoá rỗng = toàn bộ kho.
   */
  async searchMemory(keyword: string): Promise<MemoryEntry[]> {
    const entries = await this.listMemory();
    const needle = keyword.trim().toLowerCase();
    if (needle === "") {
      return entries;
    }
    return entries.filter((entry) =>
      `${entry.topic}\n${entry.content}`.toLowerCase().includes(needle),
    );
  }

  /**
   * Chủ THÊM một mục nhớ bằng tay (lệnh CLI `memory add`): nguồn
   * ghi là "cli". Đi qua ĐÚNG các trần ghi như đề xuất của agent
   * (planMemoryWrites) — nhưng khác agent ở chỗ bị trần chặn là
   * LỖI ném ra rõ lý do để người gõ lệnh biết ngay, thay vì bỏ
   * qua lặng lẽ: đây là hành động tường minh của chủ, không phải
   * sổ sách phụ của một lần chạy. Ghi thành công được ghi vào
   * nhật ký bằng sự kiện memory.added.
   */
  async addMemory(topic: string, content: string): Promise<MemoryEntry> {
    return this.withDataLock(() => this.addMemoryLocked(topic, content));
  }

  private async addMemoryLocked(
    topic: string,
    content: string,
  ): Promise<MemoryEntry> {
    const store = this.deps.memoryStore;
    if (!store) {
      throw new Error(
        "Kho bộ nhớ dự án chưa được lắp ở điểm lắp ráp — lệnh memory không khả dụng trong cấu hình chạy này.",
      );
    }
    const cleanTopic = topic.trim();
    const cleanContent = content.trim();
    if (cleanTopic === "" || cleanContent === "") {
      throw new Error(
        "Không thêm được mục nhớ: chủ đề và nội dung đều phải khác rỗng.",
      );
    }
    const existing = await store.list();
    const plan = planMemoryWrites(
      existing,
      [{ topic: cleanTopic, content: cleanContent }],
      "cli",
      this.deps.clock.nowIso(),
      this.memoryWriteCaps(),
    );
    const entry = plan.toWrite[0];
    if (!entry) {
      const skip = plan.skipped[0];
      throw new Error(
        `Không thêm được mục nhớ "${cleanTopic}": ${skip ? describeMemorySkipReason(skip.reason, this.memoryWriteCaps()) : "đề xuất bị từ chối không rõ lý do"}.`,
      );
    }
    await store.append(entry);
    await this.log(
      "memory.added",
      null,
      `Chủ thêm mục nhớ vào kho bộ nhớ dự án: chủ đề "${entry.topic}" (nguồn: cli).`,
    );
    return entry;
  }

  /**
   * Chủ XOÁ một mục nhớ khỏi kho (lệnh CLI `memory remove`,
   * cải tiến 32): chỉ đích danh bằng ĐỊNH DANH ổn định của mục
   * (memoryEntryId ở domain/memory.ts — `memory list` hiện kèm
   * để chủ lấy). Khác hẳn đường ghi của agent (chỉ-ghi-thêm,
   * lỗi là bỏ qua lặng lẽ): đây là hành động tường minh của chủ
   * nên id không tồn tại là LỖI ném ra rõ ràng và kho không đổi.
   * Xoá thành công được ghi vào nhật ký bằng sự kiện
   * memory.removed kèm id + chủ đề + đoạn đầu nội dung (cắt ở
   * 80 ký tự — nhật ký là sổ truy vết, không phải bản sao của
   * kho) + nguồn gốc của mục, để việc xoá truy được từ sổ có
   * chuỗi băm dù file kho không còn mục đó nữa. Như addMemory,
   * đường xoá của chủ KHÔNG lệ thuộc công tắc agentMemory.
   */
  async removeMemory(id: string): Promise<MemoryEntry> {
    return this.withDataLock(() => this.removeMemoryLocked(id));
  }

  private async removeMemoryLocked(id: string): Promise<MemoryEntry> {
    const store = this.deps.memoryStore;
    if (!store) {
      throw new Error(
        "Kho bộ nhớ dự án chưa được lắp ở điểm lắp ráp — lệnh memory không khả dụng trong cấu hình chạy này.",
      );
    }
    const cleanId = id.trim().toLowerCase();
    if (cleanId === "") {
      throw new Error(
        'Không xoá được mục nhớ: thiếu định danh (id). Xem "ai-os memory list" để lấy id của mục cần xoá.',
      );
    }
    const removed = await store.remove(cleanId);
    if (!removed) {
      throw new Error(
        `Không xoá được mục nhớ: không có mục nào mang id "${cleanId}" trong kho. Xem "ai-os memory list" để lấy id đúng.`,
      );
    }
    const preview =
      removed.content.length > 80
        ? `${removed.content.slice(0, 80)}…`
        : removed.content;
    await this.log(
      "memory.removed",
      null,
      `Chủ xoá mục nhớ khỏi kho bộ nhớ dự án: id ${cleanId}, chủ đề "${removed.topic}", nội dung bắt đầu "${preview}" (nguồn gốc: ${removed.source}, ghi lúc ${removed.at}).`,
    );
    return removed;
  }

  /**
   * Toàn bộ FILE VẾT theo thứ tự ghi (lần chạy cũ → mới) — phục
   * vụ lệnh CLI `trace` và mục token của lệnh `stats` (cải tiến
   * 29). Kho chưa được lắp ở điểm lắp ráp thì ném lỗi rõ ràng
   * như listMemory (không lặng lẽ hiện "không có vết" giả).
   * Việc ĐỌC vết KHÔNG lệ thuộc công tắc PolicyConfig.tracing —
   * công tắc chỉ cai việc ghi span mới.
   */
  async listTraces(): Promise<TraceSpan[]> {
    if (!this.deps.traceStore) {
      throw new Error(
        "Kho file vết chưa được lắp ở điểm lắp ráp — lệnh trace không khả dụng trong cấu hình chạy này.",
      );
    }
    return this.deps.traceStore.list();
  }

  /**
   * Các span của MỘT việc (mọi lần chạy của nó), sắp theo mốc
   * bắt đầu tăng dần — nguyên liệu cho dòng thời gian của lệnh
   * CLI `trace <jobId>`. Lọc theo thuộc tính ai_os.job.id mà bộ
   * dựng span (domain/tracing.ts) đóng vào mọi span.
   */
  async tracesForJob(jobId: string): Promise<TraceSpan[]> {
    const spans = await this.listTraces();
    return spans
      .filter((span) => span.attributes[AI_OS_JOB_ID_ATTRIBUTE] === jobId)
      .sort((a, b) => {
        const startA = BigInt(a.startTimeUnixNano);
        const startB = BigInt(b.startTimeUnixNano);
        if (startA !== startB) {
          return startA < startB ? -1 : 1;
        }
        // Span gốc đứng trước span con khi cùng mốc bắt đầu.
        if (a.parentSpanId === undefined && b.parentSpanId !== undefined) {
          return -1;
        }
        if (a.parentSpanId !== undefined && b.parentSpanId === undefined) {
          return 1;
        }
        return 0;
      });
  }

  /**
   * Cảnh báo dòng cụt của kho file vết ở lần đọc gần nhất (lệnh
   * `trace` in riêng như lệnh `verify` với nhật ký); kho không
   * có khái niệm này hoặc chưa lắp thì null.
   */
  traceReadWarning(): string | null {
    return this.deps.traceStore?.readWarning?.() ?? null;
  }

  /**
   * GHI VẾT cho một lần chạy vừa kết thúc (cải tiến 29): dựng
   * các span của lần chạy (domain/tracing.ts — span gốc + span
   * con kiểm chứng khi có) và ghi qua cổng TraceStore. Chỉ chạy
   * khi kho được lắp VÀ công tắc tracing bật; ngoài ra là
   * không-làm-gì. MỌI lỗi ghi đều bị nuốt thành sự kiện
   * job.trace.error (và ngay cả việc ghi sự kiện đó lỗi cũng bị
   * nuốt nốt): ghi vết là lớp quan trắc phụ — nó KHÔNG BAO GIỜ
   * được đổi kết cục của lần chạy hay làm hỏng chu kỳ, theo
   * đúng tiền lệ thu hoạch bộ nhớ (job.memory.error).
   *
   * XUẤT VẾT (cải tiến 38, gom lô ở cải tiến 42): khi bộ xuất
   * được lắp VÀ cấu hình tracingExport khác null, các span của
   * lần chạy — sau khi MỌI span đã ghi an toàn vào kho — được
   * đẩy tới collector trong ĐÚNG MỘT lần gọi cổng TraceExporter
   * (một lô = một lần chạy = một POST ở cài đặt HTTP), tối đa
   * một lần thử cho cả lô. Điểm gom là phạm vi lần chạy, đồng
   * bộ ngay trong quá trình ghi vết: không hàng đợi nền theo
   * thời gian, nên lệnh chạy-một-lần không mất span khi tiến
   * trình thoát. Lỗi xuất bị nuốt thành ĐÚNG MỘT sự kiện
   * job.trace.export_failed cho cả lô, thông điệp ghi rõ số
   * span trong lô (không trộn với job.trace.error của kho tại
   * chỗ: file vết đã an toàn, chỉ đường ra ngoài hỏng).
   */
  private async recordTrace(input: RunSpanInput): Promise<void> {
    const store = this.deps.traceStore;
    if (!store || !this.deps.config.tracing) {
      return;
    }
    const exporter =
      this.deps.traceExporter && this.deps.config.tracingExport !== null
        ? this.deps.traceExporter
        : null;
    const spans = buildRunSpans(input);
    for (const span of spans) {
      try {
        await store.append(span);
      } catch (err) {
        await this.log(
          "job.trace.error",
          input.job.id,
          `Không ghi được vết (tracing) cho lần chạy của việc "${input.job.id}": ${err instanceof Error ? err.message : String(err)} — việc vẫn tính kết quả như thường.`,
        ).catch(() => undefined);
        return;
      }
    }
    if (exporter) {
      try {
        await exporter.exportSpans(spans);
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        const shortened =
          reason.length > 200 ? `${reason.slice(0, 200)}…` : reason;
        await this.log(
          "job.trace.export_failed",
          input.job.id,
          `Không xuất được lô ${spans.length} span của việc "${input.job.id}" tới collector OTLP (${this.deps.config.tracingExport?.url}): ${shortened} — các span vẫn nằm trong file vết tại chỗ, việc vẫn tính kết quả như thường.`,
        ).catch(() => undefined);
      }
    }
  }

  /**
   * Huỷ một việc đang "queued" theo lệnh của chủ (qua bảng điều khiển
   * web): việc chuyển sang "blocked" — trạng thái cuối dành cho việc
   * không chạy được — kèm lý do huỷ rõ ràng, và sự kiện "job.cancelled".
   * Việc ở trạng thái khác (đang chạy/đã xong/đã lỗi/đã chặn) KHÔNG huỷ
   * được: ném lỗi rõ lý do để nơi gọi báo lại cho chủ, không âm thầm
   * bỏ qua. Việc bị huỷ không còn được nhân nhận nữa (nó không còn
   * "queued"), nhưng hồ sơ vẫn nằm trong hàng đợi để tra cứu.
   */
  async cancelJob(id: string): Promise<Job> {
    return this.withDataLock(() => this.cancelJobLocked(id));
  }

  private async cancelJobLocked(id: string): Promise<Job> {
    const jobs = await this.deps.store.load();
    const job = jobs.find((candidate) => candidate.id === id);
    if (!job) {
      throw new Error(`Không huỷ được: việc ${id} không tồn tại trong hàng đợi.`);
    }
    if (job.status !== "queued") {
      throw new Error(
        `Không huỷ được việc "${job.title}": chỉ huỷ được việc đang chờ (queued), việc này đang ở trạng thái ${job.status}.`,
      );
    }
    const cancelled = transition(job, "blocked", {
      blockedReason: "Đã huỷ bởi chủ qua bảng điều khiển web.",
      finishedAt: this.deps.clock.nowIso(),
    });
    await this.deps.store.save(replace(jobs, cancelled));
    await this.log(
      "job.cancelled",
      job.id,
      `Chủ đã huỷ việc đang chờ: ${job.title}`,
    );
    return cancelled;
  }

  /**
   * Chạy lại một việc "failed" theo lệnh của chủ (qua bảng điều khiển
   * web): việc quay về "queued" để chu kỳ kế tiếp nhận chạy lại, sự kiện
   * "job.requeued". QUY TẮC SỐ LẦN THỬ ĐƯỢC GIỮ NGUYÊN: số lần đã thử
   * (attempts) không bị đặt lại — lần chạy lại này là một lượt chạy thêm
   * do chủ quyết, và nếu nó lại thất bại, cơ chế thử lại tự động của
   * nhân vẫn xét trên attempts/maxRetries như thường (việc đã hết lượt
   * thử tự động thì lần chạy tay này là cơ hội cuối, fail nữa là nằm
   * yên "failed"). Việc không ở trạng thái "failed" thì ném lỗi rõ.
   */
  async requeueJob(id: string): Promise<Job> {
    return this.withDataLock(() => this.requeueJobLocked(id));
  }

  private async requeueJobLocked(id: string): Promise<Job> {
    const jobs = await this.deps.store.load();
    const job = jobs.find((candidate) => candidate.id === id);
    if (!job) {
      throw new Error(
        `Không chạy lại được: việc ${id} không tồn tại trong hàng đợi.`,
      );
    }
    if (job.status !== "failed") {
      throw new Error(
        `Không chạy lại được việc "${job.title}": chỉ chạy lại được việc đã thất bại (failed), việc này đang ở trạng thái ${job.status}.`,
      );
    }
    const requeued = transition(job, "queued", {
      startedAt: null,
      finishedAt: null,
      exitCode: null,
      verified: null,
    });
    await this.deps.store.save(replace(jobs, requeued));
    await this.log(
      "job.requeued",
      job.id,
      `Chủ xếp lại việc đã thất bại vào hàng đợi để chạy lại: ${job.title} (giữ nguyên số lần đã thử ${job.attempts}/${job.maxRetries}).`,
    );
    return requeued;
  }

  /**
   * GỘP bảng kê worktree của lần chạy gần nhất về thư mục nguồn —
   * lệnh của CHỦ (qua CLI `apply-worktree`), nhân không bao giờ tự
   * gọi trong chu kỳ chạy. Trình tự: kiểm các điều kiện ở hồ sơ
   * việc (việc tồn tại, là việc worktree, không đang chạy, đã có
   * bảng kê, bảng kê chưa từng được gộp) → nhờ bộ gộp lập KẾ HOẠCH
   * kiểm chứng (mỗi dòng: sẵn sàng / xung đột / không gộp được) →
   * dry-run thì trả kế hoạch nguyên vẹn, không đụng nguồn; có bất
   * kỳ dòng nào bị chặn thì KHÔNG gộp gì cả (all-or-nothing), ghi
   * sự kiện job.worktree.apply.refused và trả kết quả chưa gộp;
   * mọi dòng đều sẵn sàng thì bộ gộp tự kiểm chứng lại rồi ghi,
   * nhân đánh dấu hồ sơ (worktreeAppliedAt) + ghi sự kiện
   * job.worktree.applied kèm số tệp đã gộp. Điều kiện hồ sơ không
   * đạt thì ném lỗi rõ lý do như cancelJob/requeueJob.
   *
   * GỘP CHỌN LỌC (cải tiến 35): options.files là danh sách đường
   * chủ chọn (từ --files của CLI) — được selectWorktreeFiles kiểm
   * dạng + đối chiếu bảng kê TRƯỚC khi lập kế hoạch (một mục sai
   * là lỗi ngay, không gộp gì cả). Khi danh sách còn thiếu dòng
   * của bảng kê: chỉ các dòng được chọn mới được kiểm chứng xung
   * đột + ghi (xung đột ở dòng không chọn KHÔNG chặn), các đường
   * đã gộp được ghi vào hồ sơ (worktreeAppliedFiles) thay vì
   * đánh dấu đã gộp, và sự kiện job.worktree.applied ghi rõ các
   * file đã gộp + số thay đổi bị bỏ qua. Lần gộp phủ nốt phần
   * còn lại (có hoặc không có --files) hoàn tất bảng kê và lúc
   * đó mới đặt worktreeAppliedAt.
   */
  async applyWorktree(
    id: string,
    options: { dryRun: boolean; files?: readonly string[] },
  ): Promise<WorktreeApplyOutcome> {
    return this.withDataLock(() => this.applyWorktreeLocked(id, options));
  }

  private async applyWorktreeLocked(
    id: string,
    options: { dryRun: boolean; files?: readonly string[] },
  ): Promise<WorktreeApplyOutcome> {
    const jobs = await this.deps.store.load();
    const job = jobs.find((candidate) => candidate.id === id);
    if (!job) {
      throw new Error(
        `Không gộp được: việc ${id} không tồn tại trong hàng đợi.`,
      );
    }
    if (job.worktreeSource === null) {
      throw new Error(
        `Không gộp được việc "${job.title}": đây không phải việc worktree (không có thư mục nguồn) — chỉ việc --worktree mới có bảng kê để gộp.`,
      );
    }
    if (job.status === "running") {
      throw new Error(
        `Không gộp được việc "${job.title}": việc đang chạy — bảng kê hiện tại thuộc về lần chạy trước, chờ lần chạy này xong rồi gộp bảng kê mới.`,
      );
    }
    if (job.worktreeChanges.length === 0) {
      throw new Error(
        `Không gộp được việc "${job.title}": chưa có bảng kê thay đổi nào (việc chưa chạy, hoặc lần chạy gần nhất không đổi gì so với nguồn) — không có gì để gộp.`,
      );
    }
    if (job.worktreeAppliedAt !== null) {
      throw new Error(
        `Không gộp được việc "${job.title}": bảng kê của lần chạy gần nhất ĐÃ được gộp về nguồn lúc ${job.worktreeAppliedAt} — không gộp lần hai. Muốn gộp tiếp thì chạy lại việc để có bảng kê mới.`,
      );
    }
    const applier = this.deps.worktreeApplier;
    if (!applier) {
      throw new Error(
        "Không gộp được: bộ gộp worktree chưa được lắp ở điểm lắp ráp — lệnh apply-worktree không khả dụng trong cấu hình chạy này.",
      );
    }
    // GỘP CHỌN LỌC (cải tiến 35): hồ sơ có thể đã mang các đường
    // được gộp chọn lọc từ lần trước (worktreeAppliedFiles) —
    // phần còn hiệu lực của bảng kê là các dòng CHƯA được gộp.
    // Có --files: kiểm dạng + đối chiếu bảng kê trước mọi việc
    // khác (một mục sai là lỗi ngay, không gộp gì cả); chọn lại
    // đường đã gộp là lỗi rõ ràng. Không --files mà bảng kê đã
    // gộp dở: gộp nốt phần còn lại. Chỉ khi không có --files VÀ
    // chưa từng gộp chọn lọc mới đi đúng đường gộp toàn bộ của
    // cải tiến 19 (targetPaths null → bộ gộp nhận undefined,
    // thông báo + sự kiện nguyên văn như cũ).
    const appliedBefore = job.worktreeAppliedFiles;
    const appliedBeforeSet = new Set(appliedBefore);
    const remainingChanges = job.worktreeChanges.filter(
      (change) => !appliedBeforeSet.has(change.path),
    );
    let targetPaths: string[] | null = null;
    let skippedChanges = 0;
    if (options.files !== undefined) {
      const picked = selectWorktreeFiles(options.files, job.worktreeChanges);
      const alreadyApplied = picked.filter((path) =>
        appliedBeforeSet.has(path),
      );
      if (alreadyApplied.length > 0) {
        throw new Error(
          `Không gộp được: các đường sau ĐÃ được gộp về nguồn ở lần gộp chọn lọc trước: ${alreadyApplied.join(", ")} — hãy chọn các đường còn lại của bảng kê.`,
        );
      }
      const pickedSet = new Set(picked);
      const pickedRows = remainingChanges.filter((change) =>
        pickedSet.has(change.path),
      ).length;
      skippedChanges = remainingChanges.length - pickedRows;
      targetPaths = picked;
    } else if (appliedBefore.length > 0) {
      const seen = new Set<string>();
      targetPaths = [];
      for (const change of job.worktreeChanges) {
        if (!appliedBeforeSet.has(change.path) && !seen.has(change.path)) {
          seen.add(change.path);
          targetPaths.push(change.path);
        }
      }
    }
    const selectedFiles = targetPaths;
    const entries = await applier.plan(job, targetPaths ?? undefined);
    const blockers = entries.filter((entry) => entry.status !== "ready");
    if (options.dryRun) {
      return {
        job,
        dryRun: true,
        entries,
        applied: false,
        written: 0,
        symlinks: 0,
        deleted: 0,
        selectedFiles,
        skippedChanges,
      };
    }
    if (blockers.length > 0) {
      await this.log(
        "job.worktree.apply.refused",
        job.id,
        selectedFiles === null
          ? `Chủ gọi gộp worktree cho việc "${job.title}" nhưng ${blockers.length}/${entries.length} dòng bị chặn — KHÔNG gộp gì cả (all-or-nothing): ${blockers
              .map(
                (entry) =>
                  `${entry.change.path} (${entry.reason ?? entry.status})`,
              )
              .join("; ")}`
          : `Chủ gọi gộp worktree CHỌN LỌC cho việc "${job.title}" (chỉ các file: ${selectedFiles.join(", ")}) nhưng ${blockers.length}/${entries.length} dòng được chọn bị chặn — KHÔNG gộp gì cả (all-or-nothing trong phần đã chọn; ${skippedChanges} thay đổi không được chọn không hề được kiểm chứng hay đụng vào): ${blockers
              .map(
                (entry) =>
                  `${entry.change.path} (${entry.reason ?? entry.status})`,
              )
              .join("; ")}`,
      );
      return {
        job,
        dryRun: false,
        entries,
        applied: false,
        written: 0,
        symlinks: 0,
        deleted: 0,
        selectedFiles,
        skippedChanges,
      };
    }
    const result = await applier.apply(job, targetPaths ?? undefined);
    if (targetPaths !== null) {
      // Gộp theo danh sách đích (chọn lọc, hoặc gộp nốt phần còn
      // lại của một bảng kê đã gộp dở): cập nhật danh sách đường
      // đã gộp trên hồ sơ; chỉ khi danh sách phủ MỌI đường của
      // bảng kê mới đặt worktreeAppliedAt — trước đó bảng kê vẫn
      // "chưa gộp đủ" và chủ gộp tiếp phần còn lại được.
      const manifestPaths = [
        ...new Set(job.worktreeChanges.map((change) => change.path)),
      ];
      const mergedSet = new Set([...appliedBefore, ...targetPaths]);
      const allAppliedFiles = manifestPaths.filter((path) =>
        mergedSet.has(path),
      );
      const completes = allAppliedFiles.length === manifestPaths.length;
      const updated: Job = completes
        ? {
            ...job,
            worktreeAppliedFiles: allAppliedFiles,
            worktreeAppliedAt: this.deps.clock.nowIso(),
          }
        : { ...job, worktreeAppliedFiles: allAppliedFiles };
      await this.deps.store.save(replace(jobs, updated));
      await this.log(
        "job.worktree.applied",
        job.id,
        completes
          ? `Đã gộp CHỌN LỌC bảng kê worktree của việc "${job.title}" về nguồn ${job.worktreeSource}: ${result.written} tệp ghi, ${result.symlinks} liên kết mềm, ${result.deleted} mục xoá — các file đã gộp lần này: ${targetPaths.join(", ")}; bảng kê nay đã gộp đủ mọi đường (kể cả các lần gộp chọn lọc trước) và được đánh dấu đã gộp.`
          : `Đã gộp CHỌN LỌC bảng kê worktree của việc "${job.title}" về nguồn ${job.worktreeSource}: ${result.written} tệp ghi, ${result.symlinks} liên kết mềm, ${result.deleted} mục xoá — các file đã gộp: ${targetPaths.join(", ")}; bỏ qua ${skippedChanges} thay đổi còn lại trong bảng kê (giữ nguyên ở nguồn; bảng kê CHƯA được đánh dấu đã gộp — gộp tiếp phần còn lại bằng --files).`,
      );
      return {
        job: updated,
        dryRun: false,
        entries,
        applied: true,
        written: result.written,
        symlinks: result.symlinks,
        deleted: result.deleted,
        selectedFiles: targetPaths,
        skippedChanges,
      };
    }
    const appliedAt = this.deps.clock.nowIso();
    const updated: Job = { ...job, worktreeAppliedAt: appliedAt };
    await this.deps.store.save(replace(jobs, updated));
    await this.log(
      "job.worktree.applied",
      job.id,
      `Đã gộp bảng kê worktree của việc "${job.title}" về nguồn ${job.worktreeSource}: ${result.written} tệp ghi, ${result.symlinks} liên kết mềm, ${result.deleted} mục xoá (tổng ${entries.length} dòng bảng kê, nguồn đã kiểm chứng nguyên trạng trước khi ghi).`,
    );
    return {
      job: updated,
      dryRun: false,
      entries,
      applied: true,
      written: result.written,
      symlinks: result.symlinks,
      deleted: result.deleted,
      selectedFiles: null,
      skippedChanges: 0,
    };
  }

  async status(): Promise<KernelStatus> {
    const jobs = await this.deps.store.load();
    // Thống kê theo hàng đợi (cải tiến 47): đếm việc đang có, rồi
    // bổ sung mục toàn-0 cho mọi hàng đợi đã khai báo trong cấu
    // hình mà chưa có việc nào — báo cáo nói đủ các hàng đợi
    // đang có, không chỉ các hàng đợi đang bận.
    const queues = summarizeByQueue(jobs);
    for (const name of knownQueueNames(this.deps.config)) {
      queues[name] ??= { queued: 0, running: 0, done: 0, failed: 0, blocked: 0 };
    }
    return {
      stopped: await this.deps.stopSignal.isStopped(),
      counts: summarize(jobs),
      total: jobs.length,
      queues,
    };
  }

  /**
   * Chạy một chu kỳ heartbeat:
   * 1) Nếu công tắc STOP đang bật → ghi nhật ký và dừng ngay, không nhận việc.
   * 2) Quét phụ thuộc: việc nào có phụ thuộc đã kết thúc "failed"/"blocked"
   *    thì bị "blocked" kèm lý do (xếp tầng: chặn một việc có thể làm lộ
   *    thêm việc cháu cũng phải chặn trong cùng bước quét). Việc còn chờ
   *    phụ thuộc chưa xong thì ở yên "queued" — không phải lỗi.
   * 3) Lập kế hoạch theo trần của cổng chính sách (số việc + ngân sách),
   *    chỉ chọn việc đã đủ phụ thuộc ("ready") và đã tới hẹn (việc định
   *    kỳ chưa tới hẹn ở yên "queued", tính là hoãn). Việc được chia
   *    theo HÀNG ĐỢI của chúng (cải tiến 47): mỗi hàng đợi có trần
   *    số việc + ngân sách riêng nằm dưới trần toàn cục, và kế
   *    hoạch chọn việc theo VÒNG TRÒN giữa các hàng đợi còn chỗ
   *    (mỗi vòng mỗi hàng đợi tối đa một việc) để một hàng đợi
   *    đông việc không chết đói các hàng đợi khác — xem planCycle
   *    ở domain/policy.ts.
   * 4) Từng việc: qua cổng → bị cấm thì "blocked"; qua được thì worker chạy
   *    dưới sự giám sát của nhân → "done" hoặc "failed". Việc bị worker
   *    giết vì quá trần thời gian hiệu lực (trần riêng của việc nếu có —
   *    xem Job.timeoutMs — không thì trần mặc định của OS) vẫn kết thúc
   *    "failed" và vẫn được thử lại như thường, nhưng sự kiện nhật ký là
   *    "job.timeout" để phân biệt với thất bại thường. Việc có LỆNH
   *    KIỂM CHỨNG (Job.verifyCommand — đã qua cùng cổng chính sách ở
   *    bước này) mà chạy thành công thì được chạy thêm lệnh kiểm
   *    chứng trong thư mục riêng của việc, đầu ra đưa qua stdin:
   *    kiểm chứng đạt (sự kiện job.verified) mới thật là "done";
   *    kiểm chứng trượt (sự kiện RIÊNG job.verify_failed kèm mã
   *    thoát) thì lần chạy tính là "failed" và đi vào đúng cơ chế
   *    thử lại/xếp lịch của một thất bại thường. Mọi sự kiện kết
   *    thúc một lần chạy đều mang SỔ CÔNG SỨC (trường metrics: thời
   *    lượng thực, mã thoát, tín hiệu, CPU/bộ nhớ do worker đo — xem
   *    runRecord) để lệnh `stats` và dashboard tổng hợp được việc nào
   *    tốn bao nhiêu. Nếu worker báo
   *    mức cách ly mức hệ điều hành qua kết quả (WorkerResult.isolation
   *    — worker shell và worker agent đều có tầng namespace), nhân ghi
   *    thêm sự kiện "job.isolation" với mức thực tế của lần chạy đó.
   *    Việc "done" được
   *    kiểm kê SẢN PHẨM ĐẦU RA ngay (nếu bộ kiểm kê được lắp): các file
   *    trong thư mục riêng của việc được lưu vào hồ sơ việc kèm đường
   *    dẫn đầy đủ + mã băm (sự kiện job.artifacts); việc không "done"
   *    không bao giờ được kiểm kê. Việc WORKTREE (có thư mục nguồn)
   *    được tính BẢNG KÊ THAY ĐỔI của bản sao so với nguồn ngay khi
   *    lần chạy kết thúc — cả "done" lẫn "failed" — nếu bộ sổ sách
   *    worktree được lắp: bảng kê lưu vào hồ sơ việc (sự kiện
   *    job.worktree.diff), nội dung các tệp thêm/sửa được chụp vào
   *    khu bản chụp của việc, bản sao bị dọn ngay sau đó, và OS
   *    KHÔNG bao giờ tự ghi đè về thư mục nguồn — gộp chỉ xảy ra
   *    khi chủ gọi applyWorktree (lệnh apply-worktree). Việc ĐỊNH KỲ
   *    "done" được xếp lịch lại (sự kiện job.rescheduled, hẹn kế tiếp =
   *    lúc hoàn thành + khoảng lặp); việc định kỳ "failed" hết lượt thử
   *    lại thì dừng hẳn ở "failed" (sự kiện job.reschedule.skipped).
   *    Việc có LỊCH GIỜ TƯỜNG cũng đi qua cùng cơ chế tới-hẹn này: việc
   *    --at chưa tới mốc thì hoãn như việc định kỳ chưa tới hẹn, tới
   *    mốc thì chạy đúng một lần rồi "done" hẳn; việc --daily "done"
   *    được xếp lịch lại sang ngày mai cùng giờ tường (sự kiện RIÊNG
   *    job.rescheduled.wallclock); việc --weekly/--monthly "done" cũng
   *    xếp lịch lại bằng chính sự kiện đó (sang tuần/tháng kế tiếp —
   *    tháng thiếu ngày hẹn thì bỏ qua tháng đó); việc --cron "done"
   *    cũng xếp lịch lại bằng chính sự kiện đó (sang lần khớp kế
   *    tiếp của biểu thức — xem domain/cron.ts); việc có lịch giờ
   *    tường "failed" hết lượt thử lại cũng dừng hẳn (cùng sự kiện
   *    job.reschedule.skipped).
   * 5) GHI VẾT (cải tiến 29): khi công tắc tracing bật và kho vết
   *    được lắp, mỗi lần chạy kết thúc còn sinh các span theo quy
   *    ước GenAI của OpenTelemetry ghi vào file vết (span gốc cho
   *    lần chạy + span con cho bước kiểm chứng khi nó chạy) —
   *    chỉ siêu dữ liệu, không nội dung; ghi lỗi không bao giờ
   *    làm hỏng chu kỳ (sự kiện job.trace.error). Xem
   *    recordTrace + domain/tracing.ts.
   */
  async runCycle(cycle: number): Promise<CycleSummary> {
    return this.withDataLock(() => this.runCycleLocked(cycle));
  }

  private async runCycleLocked(cycle: number): Promise<CycleSummary> {
    const { config } = this.deps;
    if (await this.deps.stopSignal.isStopped()) {
      await this.log(
        "kernel.halted",
        null,
        `Chu kỳ ${cycle}: công tắc STOP đang bật — không nhận việc.`,
      );
      return { cycle, halted: true, ran: 0, blocked: 0, failed: 0, deferred: 0 };
    }

    let jobs = await this.deps.store.load();

    // Bước 2 — quét phụ thuộc: chặn xếp tầng mọi việc mà phụ thuộc của nó
    // đã kết thúc xấu. Lặp cho tới khi một lượt quét trọn không chặn thêm
    // việc nào: chặn B (phụ thuộc A đã failed) có thể khiến C (phụ thuộc B)
    // cũng thành "broken" trong cùng chu kỳ, dù C nằm trước B trong hàng.
    let depBlocked = 0;
    let swept = true;
    while (swept) {
      swept = false;
      const byId = indexById(jobs);
      for (const job of jobs) {
        if (job.status !== "queued") {
          continue;
        }
        const verdict = evaluateDependencies(job, byId);
        if (verdict.kind !== "broken") {
          continue;
        }
        const blockedJob = transition(job, "blocked", {
          blockedReason: verdict.reason,
          finishedAt: this.deps.clock.nowIso(),
        });
        jobs = replace(jobs, blockedJob);
        byId.set(job.id, blockedJob);
        await this.deps.store.save(jobs);
        await this.log("job.blocked", job.id, verdict.reason);
        depBlocked += 1;
        swept = true;
      }
    }

    // Truyền mốc "bây giờ" để việc định kỳ chưa tới hẹn không bị nhận:
    // chúng ở yên "queued" và tính là hoãn, không phải lỗi.
    const plan = planCycle(jobs, config, this.deps.clock.nowIso());
    await this.log(
      "cycle.start",
      null,
      `Chu kỳ ${cycle}: nhận ${plan.selected.length} việc (ngân sách ${plan.spentBudget}/${config.budgetPerCycle}), hoãn ${plan.deferred.length} việc.`,
    );

    let ran = 0;
    let blocked = depBlocked;
    let failed = 0;

    for (const planned of plan.selected) {
      const decision = evaluateJob(planned, config);
      if (!decision.allowed) {
        jobs = replace(
          jobs,
          transition(planned, "blocked", {
            blockedReason: decision.reason,
            finishedAt: this.deps.clock.nowIso(),
          }),
        );
        await this.deps.store.save(jobs);
        await this.log("job.blocked", planned.id, decision.reason);
        blocked += 1;
        continue;
      }

      const running = transition(planned, "running", {
        startedAt: this.deps.clock.nowIso(),
      });
      jobs = replace(jobs, running);
      await this.deps.store.save(jobs);
      await this.log("job.started", planned.id, `Worker bắt đầu: ${planned.title}`);

      const worker = this.deps.workers[planned.kind];
      // TIÊM NGỮ CẢNH PHỤ THUỘC (cải tiến 25): việc AGENT có phụ
      // thuộc được giao cho worker bằng một BẢN SAO của hồ sơ đang
      // chạy, với prompt đã đính kèm đầu ra (đã lọc) của các việc
      // phụ thuộc — xem buildDependencyContext. Hồ sơ lưu trong
      // hàng đợi VẪN giữ prompt gốc (mọi chuyển trạng thái phía sau
      // đều dựng từ `running`, không từ bản sao), và việc không
      // phải agent / không có phụ thuộc / phụ thuộc không có đầu
      // ra chạy bằng đúng hồ sơ như trước — không khác một ly.
      // Việc tiêm được ghi bằng sự kiện RIÊNG "job.context" kèm số
      // byte từng phần, và tổng số byte đi vào sổ công sức của sự
      // kiện kết thúc lần chạy (trường injectedContextBytes).
      let runJob = running;
      let dependencyContext: DependencyContext | null = null;
      if (planned.kind === "agent" && planned.dependsOn.length > 0) {
        // Trần tiêm lấy từ CẤU HÌNH (cải tiến 31): mặc định của
        // PolicyConfig đúng bằng hai hằng số cũ nên không đặt
        // khoá thì prompt tiêm ra y hệt trước.
        dependencyContext = buildDependencyContext(running, indexById(jobs), {
          perDependencyChars: config.agentContextPerDependencyChars,
          totalChars: config.agentContextTotalChars,
        });
        if (dependencyContext !== null) {
          runJob = { ...running, commandLine: dependencyContext.prompt };
          await this.log(
            "job.context",
            planned.id,
            `Đã đính kèm đầu ra của ${dependencyContext.parts.length} việc phụ thuộc vào prompt của việc agent "${planned.title}" (tổng ${dependencyContext.injectedBytes} byte): ${dependencyContext.parts
              .map(
                (part) =>
                  `"${part.title}" ${part.bytes} byte${part.truncated ? " (đã cắt cho vừa trần)" : ""}`,
              )
              .join(", ")}${dependencyContext.omitted > 0 ? `; ${dependencyContext.omitted} việc phụ thuộc có đầu ra nhưng không đính kèm vì đã chạm trần ngữ cảnh` : ""}.`,
          );
        }
      }
      // TIÊM BỘ NHỚ DỰ ÁN (cải tiến 28): việc AGENT, khi công tắc
      // agentMemory bật và kho nhớ được lắp, nhận thêm KHỐI BỘ NHỚ
      // gồm các mục kho liên quan tới prompt của nó (khớp từ khoá —
      // xem buildMemoryContext ở domain/memory.ts) nối vào SAU
      // prompt hiệu lực (sau khối ngữ cảnh phụ thuộc nếu có). Khớp
      // luôn tính trên PROMPT GỐC (running.commandLine), không
      // tính trên bản đã tiêm ngữ cảnh — liên quan là chuyện của
      // việc này với kho, không phải của đầu ra phụ thuộc. Kỷ luật
      // như cải tiến 25: hồ sơ lưu giữ prompt gốc, việc tiêm ghi
      // bằng sự kiện RIÊNG "job.memory.injected" kèm số byte từng
      // mục, tổng số byte đi vào sổ công sức (injectedMemoryBytes).
      // Việc không phải agent / công tắc tắt / kho trống hoặc
      // không mục nào liên quan → chạy đúng như trước. Lỗi ĐỌC
      // kho không chặn việc: ghi job.memory.error và chạy không
      // tiêm (bộ nhớ là lớp làm giàu, không phải cổng an toàn —
      // cùng tiền lệ lỗi sổ sách worktree không làm hỏng chu kỳ).
      let memoryContext: MemoryContext | null = null;
      if (
        planned.kind === "agent" &&
        config.agentMemory &&
        this.deps.memoryStore
      ) {
        try {
          const entries = await this.deps.memoryStore.list();
          // Trần tiêm bộ nhớ cũng lấy từ CẤU HÌNH (cải tiến 31)
          // như trần ngữ cảnh phụ thuộc ở trên.
          memoryContext = buildMemoryContext(running, entries, {
            perEntryChars: config.memoryPerEntryChars,
            totalChars: config.memoryTotalChars,
          });
        } catch (err) {
          await this.log(
            "job.memory.error",
            planned.id,
            `Không đọc được kho bộ nhớ dự án cho việc "${planned.title}": ${err instanceof Error ? err.message : String(err)} — việc chạy KHÔNG có bộ nhớ tiêm.`,
          );
        }
        if (memoryContext !== null) {
          runJob = {
            ...runJob,
            commandLine: `${runJob.commandLine}\n\n${memoryContext.block}`,
          };
          await this.log(
            "job.memory.injected",
            planned.id,
            `Đã đính kèm ${memoryContext.parts.length} mục bộ nhớ dự án vào prompt của việc agent "${planned.title}" (tổng ${memoryContext.injectedBytes} byte): ${memoryContext.parts
              .map(
                (part) =>
                  `"${part.topic}" ${part.bytes} byte${part.truncated ? " (đã cắt cho vừa trần)" : ""}`,
              )
              .join(", ")}${memoryContext.omitted > 0 ? `; ${memoryContext.omitted} mục liên quan có nhưng không đính kèm vì đã chạm trần tổng bộ nhớ` : ""}.`,
          );
        }
      }
      const result = worker
        ? await worker.run(runJob)
        : {
            ok: false,
            exitCode: null,
            output: `Chưa có bộ chạy cho loại việc "${planned.kind}"`,
          };

      // BƯỚC KIỂM CHỨNG (cải tiến 27): việc chạy THÀNH CÔNG mà có
      // lệnh kiểm chứng (Job.verifyCommand) thì chưa được tính là
      // xong — nhân chạy thêm lệnh kiểm chứng qua bộ chạy kiểm
      // chứng (ở điểm lắp ráp là chính worker shell), bằng một BẢN
      // SAO của hồ sơ đang chạy với dòng lệnh thay bằng lệnh kiểm
      // chứng:
      // - Cùng ID việc → cổng môi trường cho cùng THƯ MỤC RIÊNG của
      //   việc: lệnh kiểm chứng đứng đúng nơi sản phẩm đầu ra của
      //   lần chạy nằm, đọc/ghi file theo đường tương đối như việc
      //   chính.
      // - worktreeSource bị GỠ ở bản sao: thư mục làm việc của lệnh
      //   kiểm chứng là thư mục riêng của việc, KHÔNG phải bản sao
      //   worktree — bản sao thuộc về lần chạy vừa xong (chuẩn bị
      //   lại nó là xoá sạch thành quả của lần chạy) và sắp được
      //   tính bảng kê + dọn ở bước sổ sách phía dưới.
      // - Đầu ra THÔ TOÀN BỘ của lần chạy (trước cắt ngắn của hồ
      //   sơ) được đưa cho lệnh kiểm chứng qua STDIN (cổng
      //   WorkerRunInput) — nó phán quyết trên đúng thứ việc vừa
      //   làm ra, không qua file trung gian.
      // - Trần thời gian hiệu lực giữ nguyên (bản sao mang cùng
      //   timeoutMs của việc): lệnh kiểm chứng bị giết vì quá trần
      //   là kiểm chứng TRƯỢT như thoát khác 0.
      // Kết quả kiểm chứng được ghi bằng sự kiện RIÊNG ngay tại đây
      // — job.verified khi đạt, job.verify_failed kèm mã thoát khi
      // trượt — TRƯỚC sự kiện kết thúc lần chạy, để nhật ký đọc theo
      // thứ tự nguyên nhân → kết cục. Kiểm chứng trượt thì KẾT CỤC
      // HIỆU LỰC của lần chạy là THẤT BẠI (effectiveOk = false):
      // trạng thái cuối, kiểm kê sản phẩm đầu ra, xếp lịch và thử
      // lại đều xét trên kết cục hiệu lực này — lần thử lại chạy
      // lại CẢ việc lẫn lệnh kiểm chứng. Sổ công sức của sự kiện
      // kết thúc: durationMs vẫn là số đo của lần chạy VIỆC;
      // thời lượng của riêng bước kiểm chứng được đo và ghi RIÊNG
      // ở trường verifyDurationMs của cùng sổ đó (cải tiến 34 —
      // xem ngay dưới), không gộp vào durationMs.
      // Bộ chạy kiểm chứng chưa được lắp thì kiểm chứng tính là
      // TRƯỢT với lý do rõ ràng — không lặng lẽ cho qua.
      let verified: boolean | null = null;
      // Thời lượng của riêng BƯỚC KIỂM CHỨNG (cải tiến 34), chỉ
      // được gán khi bước kiểm chứng thật sự chạy ở lần chạy này;
      // ở ngoài khối kiểm chứng nó ở yên undefined = "không có
      // bước kiểm chứng" và sổ công sức không mang trường này.
      let verifyDurationMs: number | null | undefined;
      // Mốc thời gian của BƯỚC KIỂM CHỨNG đo quanh lời gọi bộ
      // chạy kiểm chứng — nguyên liệu cho span con của file vết
      // (cải tiến 29); chỉ có khi bước kiểm chứng thật sự chạy.
      let verifySpanTiming: RunSpanInput["verify"] = null;
      if (result.ok && planned.verifyCommand !== null) {
        const verifyJob: Job = {
          ...running,
          commandLine: planned.verifyCommand,
          worktreeSource: null,
        };
        const verifyStartedAt = this.deps.clock.nowIso();
        const verifyResult = this.deps.verifyWorker
          ? await this.deps.verifyWorker.run(verifyJob, {
              stdinText: result.output,
            })
          : {
              ok: false,
              exitCode: null,
              output:
                "Chưa lắp bộ chạy kiểm chứng (verifyWorker) ở điểm lắp ráp — lệnh kiểm chứng không chạy được.",
            };
        verifySpanTiming = {
          startedAt: verifyStartedAt,
          finishedAt: this.deps.clock.nowIso(),
          ok: verifyResult.ok,
          exitCode: verifyResult.exitCode,
        };
        // Số đo thời lượng kiểm chứng (cải tiến 34) theo đúng thứ
        // tự ưu tiên của sổ công sức lần chạy chính: (1) số bộ
        // chạy kiểm chứng tự đo (đồng hồ đơn điệu quanh vòng đời
        // tiến trình kiểm chứng); (2) hiệu hai mốc đồng hồ OS đã
        // ghi cho span con ở trên; (3) cả hai đều không có thì
        // null — bước có chạy nhưng không đo được, không bịa 0.
        // Trường hợp chưa lắp bộ chạy kiểm chứng: kết quả là bản
        // tổng hợp tức thời của nhân, không mang số đo — số lùi
        // về của đường (2) là thời gian nhân tự xử lý, xấp xỉ 0
        // một cách trung thực.
        const verifyStartMs = Date.parse(verifySpanTiming.startedAt);
        const verifyEndMs = Date.parse(verifySpanTiming.finishedAt);
        const verifyClockDurationMs =
          Number.isFinite(verifyStartMs) && Number.isFinite(verifyEndMs)
            ? Math.max(0, verifyEndMs - verifyStartMs)
            : null;
        verifyDurationMs =
          verifyResult.metrics?.durationMs ?? verifyClockDurationMs;
        verified = verifyResult.ok;
        if (verifyResult.ok) {
          await this.log(
            "job.verified",
            planned.id,
            `Lệnh kiểm chứng "${planned.verifyCommand}" của việc "${planned.title}" ĐẠT (mã thoát 0) — lần chạy được tính là hoàn thành.`,
          );
        } else {
          const verifyTimedOut = verifyResult.timedOut === true;
          const excerpt = verifyResult.output.trim().slice(0, 500);
          await this.log(
            "job.verify_failed",
            planned.id,
            `Lệnh kiểm chứng "${planned.verifyCommand}" của việc "${planned.title}" TRƯỢT (${
              verifyTimedOut
                ? `quá thời gian cho phép ${formatTimeoutSeconds(planned.timeoutMs ?? config.workerTimeoutMs)} — bộ chạy kiểm chứng bị giết`
                : `mã thoát ${verifyResult.exitCode ?? "không có"}`
            }) — lần chạy tính là THẤT BẠI và hưởng cơ chế thử lại như thất bại thường.${excerpt ? ` Đầu ra kiểm chứng: ${excerpt}` : ""}`,
          );
        }
      }
      const effectiveOk = result.ok && verified !== false;
      const verifyFailed = result.ok && verified === false;

      // BỘ LỌC ĐẦU RA (cải tiến 24): bản dành cho agent được tính từ
      // đầu ra THÔ TOÀN BỘ (trước cắt ngắn) để bộ lọc thấy đủ ngữ cảnh
      // nhận diện định dạng; bản thô lưu vào hồ sơ vẫn là
      // slice(0, 4000) như trước, không mất dữ liệu. Công tắc tắt thì
      // agentOutput = chính bản thô đã cắt — hành vi y như cũ, và sổ
      // công sức không mang thống kê byte.
      const filteredOutput = config.outputFilter
        ? filterCommandOutput(planned.commandLine, result.output)
        : null;
      let finished = transition(
        running,
        effectiveOk ? "done" : "failed",
        {
          exitCode: result.exitCode,
          output: result.output.slice(0, 4000),
          agentOutput: (filteredOutput !== null
            ? filteredOutput.text
            : result.output
          ).slice(0, 4000),
          verified,
          finishedAt: this.deps.clock.nowIso(),
        },
      );
      jobs = replace(jobs, finished);
      await this.deps.store.save(jobs);
      // Thất bại vì bị giết do QUÁ TRẦN thời gian (worker đánh dấu
      // timedOut) được ghi bằng sự kiện RIÊNG "job.timeout" để phân biệt
      // với "job.failed" thường khi tra nhật ký — trạng thái cuối vẫn là
      // "failed" và khối thử lại bên dưới áp dụng y như thất bại thường.
      const timedOut = !result.ok && result.timedOut === true;
      // SỔ CÔNG SỨC của lần chạy này đi kèm sự kiện kết thúc (cả ba
      // loại: done/failed/timeout) — việc timeout ghi thời lượng THỰC
      // tới lúc bị giết qua chính sự kiện job.timeout này, ngữ nghĩa
      // của sự kiện không đổi. Lệnh `stats` và dashboard tổng hợp từ
      // các sổ này; sửa số đo trong file là gãy chuỗi băm.
      await this.log(
        effectiveOk ? "job.done" : timedOut ? "job.timeout" : "job.failed",
        planned.id,
        effectiveOk
          ? `Hoàn thành (mã thoát ${result.exitCode}).`
          : verifyFailed
            ? `Việc chạy thành công (mã thoát ${result.exitCode}) nhưng KIỂM CHỨNG TRƯỢT — lần chạy tính là thất bại (chi tiết ở sự kiện job.verify_failed ngay trên).`
            : timedOut
              ? `Quá thời gian cho phép ${formatTimeoutSeconds(planned.timeoutMs ?? config.workerTimeoutMs)} — worker bị giết, việc tính là thất bại (mã thoát ${result.exitCode ?? "không có"}).`
              : `Thất bại (mã thoát ${result.exitCode ?? "không có"}).`,
        this.runRecord(
          running.startedAt,
          finished.finishedAt,
          result,
          filteredOutput !== null
            ? {
                rawBytes: filteredOutput.rawBytes,
                filteredBytes: filteredOutput.filteredBytes,
              }
            : undefined,
          dependencyContext?.injectedBytes,
          memoryContext?.injectedBytes,
          verifyDurationMs,
        ),
      );
      // GHI VẾT (cải tiến 29): lần chạy vừa kết thúc được ghi
      // thành span vào file vết khi công tắc tracing bật — span
      // gốc mang đúng mốc bắt đầu/kết thúc + kết cục HIỆU LỰC
      // của lần chạy (kiểm chứng trượt = ERROR), span con mang
      // bước kiểm chứng khi nó đã chạy. Chỉ siêu dữ liệu: độ
      // dài prompt hiệu lực (runJob.commandLine — bản đã tiêm
      // ngữ cảnh/bộ nhớ nếu có, vì đó là thứ worker thật sự
      // nhận) và độ dài đầu ra thô; số token/model chỉ từ báo
      // cáo cấu trúc của worker (result.usage) — worker hiện
      // tại không báo thì thuộc tính vắng. Ghi lỗi không đổi
      // kết cục (recordTrace tự nuốt thành job.trace.error).
      await this.recordTrace({
        job: planned,
        startedAt: running.startedAt ?? finished.finishedAt ?? "",
        finishedAt: finished.finishedAt ?? "",
        ok: effectiveOk,
        timedOut,
        verifyFailed,
        exitCode: result.exitCode,
        usage: result.usage ?? null,
        promptChars: runJob.commandLine.length,
        outputChars: result.output.length,
        verify: verifySpanTiming,
        seed: `${planned.id}|${running.startedAt ?? ""}|${planned.attempts}`,
      });
      // Mức CÁCH LY mức hệ điều hành của lần chạy (worker báo qua kết
      // quả — xem WorkerResult.isolation) được ghi bằng sự kiện RIÊNG
      // "job.isolation": cả khi namespace đã tắt mạng của việc lẫn khi
      // cách ly không khả dụng/đã tắt theo cấu hình, để tra sổ là biết
      // mỗi việc đã chạy trong hàng rào nào, không việc nào "được cách
      // ly" trong im lặng hay trên giấy. Worker không có tầng cách ly
      // (worker giả, hoặc worker thật không lắp bộ bọc) không trả
      // trường này — không ghi sự kiện.
      if (result.isolation) {
        await this.log(
          "job.isolation",
          planned.id,
          `Mức cách ly khi chạy việc "${planned.title}": ${result.isolation.note}.`,
        );
      }
      // LỆNH AGENT đã chạy (worker agent báo qua kết quả, đã che
      // giấu giá trị giống bí mật ở phía worker) được ghi bằng sự
      // kiện RIÊNG "job.agent": chốt tin cậy của việc agent là sổ
      // phải nói rõ lệnh bên thứ ba nào — do CHỦ cấu hình trong
      // config.json — đã thực sự chạy trong hộp cho việc này, kèm
      // tham số hiệu lực (prompt đã thay vào mẫu "{prompt}" nếu
      // có). Worker không phải agent không trả trường này.
      if (result.agentCommand) {
        await this.log(
          "job.agent",
          planned.id,
          `Lệnh agent đã chạy cho việc "${planned.title}": ${result.agentCommand} (đã che giấu giá trị giống bí mật; lệnh này do chủ cấu hình — chỉ chạy lệnh agent đáng tin).`,
        );
      }
      // THU HOẠCH BỘ NHỚ (cải tiến 28): đầu ra THÔ TOÀN BỘ của
      // lần chạy việc AGENT (trước cắt ngắn của hồ sơ) được quét
      // tìm dòng đánh dấu AIOS-MEMORY: — việc agent ĐỀ XUẤT mục
      // nhớ bằng các dòng đó, nhân trích xuất + áp trần + đóng
      // dấu nguồn rồi ghi thay vào kho (xem harvestMemory). Áp
      // cho MỌI lần chạy agent đã thật sự chạy (xong hay lỗi —
      // bài học của một lần chạy lỗi vẫn là tri thức, và dòng
      // đánh dấu là hành động tường minh của agent, không phải
      // thứ nhân tự suy ra từ đầu ra). Thu hoạch lỗi KHÔNG đổi
      // kết cục của việc (harvestMemory tự nuốt lỗi thành sự
      // kiện job.memory.error).
      if (
        planned.kind === "agent" &&
        config.agentMemory &&
        this.deps.memoryStore
      ) {
        await this.harvestMemory(planned, result.output);
      }
      ran += 1;
      if (effectiveOk && this.deps.artifactInventory) {
        // Kiểm kê SẢN PHẨM ĐẦU RA: chỉ việc "done" mới được kiểm kê —
        // việc failed/blocked giữ danh sách rỗng. Danh sách (tên file,
        // đường dẫn đầy đủ, kích thước, mã băm) được lưu vào hồ sơ việc
        // để việc phụ thuộc hoặc chủ tra bằng lệnh `artifacts <jobId>`.
        const artifacts = await this.deps.artifactInventory.inventory(
          planned.id,
        );
        finished = { ...finished, artifacts };
        jobs = replace(jobs, finished);
        await this.deps.store.save(jobs);
        await this.log(
          "job.artifacts",
          planned.id,
          artifacts.length > 0
            ? `Việc "${planned.title}" để lại ${artifacts.length} sản phẩm đầu ra: ${artifacts.map((a) => a.name).join(", ")}.`
            : `Việc "${planned.title}" không để lại sản phẩm đầu ra nào.`,
        );
      }
      if (planned.worktreeSource !== null && this.deps.worktreeInventory) {
        // Sổ sách WORKTREE: lần chạy vừa kết thúc — "done" hay
        // "failed" đều tính BẢNG KÊ THAY ĐỔI của bản sao so với
        // nguồn (việc hỏng vẫn phải cho xem nó đã đổi những gì),
        // lưu vào hồ sơ việc + sự kiện RIÊNG job.worktree.diff, rồi
        // DỌN bản sao (giữ bảng kê, không giữ cả cây thư mục). Số
        // lần thử của lần chạy này là attempts của việc lúc được
        // nhận (planned) — bản sao đặt tên theo số đó. Lỗi sổ sách
        // (đĩa hỏng giữa chừng...) KHÔNG được làm hỏng chu kỳ: ghi
        // sự kiện job.worktree.error và đi tiếp; việc dọn bản sao
        // vẫn được thử trong mọi trường hợp.
        const inventory = this.deps.worktreeInventory;
        try {
          const changes = await inventory.diff(planned, planned.attempts);
          // Chụp NỘI DUNG các tệp thêm/sửa vào khu bản chụp của
          // việc NGAY khi bảng kê vừa tính — bản sao bị dọn ở
          // finally ngay sau đây, mà lệnh gộp (apply-worktree, chủ
          // gọi lúc khác) vẫn cần nội dung để ghi về nguồn. Dấu
          // "đã gộp" của bảng kê cũ bị đặt lại null: bảng kê mới
          // là một kết quả chưa gộp.
          await inventory.capture(planned, planned.attempts, changes);
          finished = {
            ...finished,
            worktreeChanges: changes,
            worktreeAppliedAt: null,
            worktreeAppliedFiles: [],
          };
          jobs = replace(jobs, finished);
          await this.deps.store.save(jobs);
          const added = changes.filter((c) => c.kind === "added").length;
          const modified = changes.filter(
            (c) => c.kind === "modified",
          ).length;
          const deleted = changes.filter((c) => c.kind === "deleted").length;
          const preview = changes
            .slice(0, 5)
            .map((c) => c.path)
            .join(", ");
          await this.log(
            "job.worktree.diff",
            planned.id,
            changes.length > 0
              ? `Bảng kê worktree của việc "${planned.title}" so với nguồn ${planned.worktreeSource}: ${added} tệp thêm, ${modified} tệp sửa, ${deleted} tệp xoá${preview ? ` (${preview}${changes.length > 5 ? ", …" : ""})` : ""}. OS không tự gộp về nguồn — chủ xem bằng lệnh artifacts, gộp bằng lệnh apply-worktree khi quyết.`
              : `Bảng kê worktree của việc "${planned.title}": không có thay đổi nào so với nguồn ${planned.worktreeSource} được ghi nhận — không có gì để gộp.`,
          );
        } catch (err) {
          await this.log(
            "job.worktree.error",
            planned.id,
            `Không tính được bảng kê worktree cho việc "${planned.title}": ${err instanceof Error ? err.message : String(err)}`,
          );
        } finally {
          await inventory
            .cleanup(planned, planned.attempts)
            .catch(() => undefined);
        }
      }
      if (
        effectiveOk &&
        finished.everyMs !== null &&
        finished.finishedAt !== null
      ) {
        // Việc ĐỊNH KỲ chạy xong: tự xếp lại vào hàng đợi cho lần chạy kế
        // tiếp — thời điểm hẹn = lúc hoàn thành + khoảng lặp. Số lần đã
        // thử lại được đặt lại từ đầu: mỗi lần chạy theo lịch là một lượt
        // mới, hưởng trọn ngân sách thử lại của riêng nó.
        const nextRunAt = new Date(
          Date.parse(finished.finishedAt) + finished.everyMs,
        ).toISOString();
        const rescheduled = transition(finished, "queued", {
          attempts: 0,
          startedAt: null,
          finishedAt: null,
          exitCode: null,
          verified: null,
          nextRunAt,
        });
        jobs = replace(jobs, rescheduled);
        await this.deps.store.save(jobs);
        await this.log(
          "job.rescheduled",
          planned.id,
          `Việc định kỳ "${planned.title}" đã chạy xong — xếp lịch lại: lần chạy kế tiếp lúc ${nextRunAt} (lặp mỗi ${finished.everyMs}ms).`,
        );
      }
      if (
        effectiveOk &&
        finished.dailyAt !== null &&
        finished.finishedAt !== null
      ) {
        // Việc HẰNG NGÀY theo giờ tường chạy xong: xếp lịch lại sang
        // lần xuất hiện kế tiếp của giờ hẹn — tính từ lúc hoàn thành
        // theo chế độ "sau tuyệt đối", nên lần chạy vừa xong (thường
        // kết thúc ngay trong chính phút hẹn) không tự kích hoạt lại
        // mình: hẹn kế tiếp luôn là ngày mai cùng giờ tường. Số lần đã
        // thử lại đặt lại từ đầu như việc định kỳ.
        const nextRunAt = nextDailyOccurrence(
          finished.finishedAt,
          finished.dailyAt,
          this.timeZone,
          { strictlyAfter: true },
        );
        const rescheduled = transition(finished, "queued", {
          attempts: 0,
          startedAt: null,
          finishedAt: null,
          exitCode: null,
          verified: null,
          nextRunAt,
        });
        jobs = replace(jobs, rescheduled);
        await this.deps.store.save(jobs);
        await this.log(
          "job.rescheduled.wallclock",
          planned.id,
          `Việc lịch tường "${planned.title}" đã chạy xong — xếp lịch lại: lần chạy kế tiếp lúc ${nextRunAt} (hằng ngày ${finished.dailyAt} theo giờ ${this.timeZone}).`,
        );
      }
      if (
        effectiveOk &&
        finished.weeklyDay !== null &&
        finished.weeklyAt !== null &&
        finished.finishedAt !== null
      ) {
        // Việc HẰNG TUẦN theo giờ tường chạy xong: cùng cơ chế như
        // --daily — xếp lịch sang lần xuất hiện kế tiếp của thứ + giờ
        // hẹn, tính từ lúc hoàn thành theo chế độ "sau tuyệt đối" (lần
        // chạy vừa xong không tự kích hoạt lại mình), cùng sự kiện
        // job.rescheduled.wallclock.
        const nextRunAt = nextWeeklyOccurrence(
          finished.finishedAt,
          finished.weeklyDay,
          finished.weeklyAt,
          this.timeZone,
          { strictlyAfter: true },
        );
        const rescheduled = transition(finished, "queued", {
          attempts: 0,
          startedAt: null,
          finishedAt: null,
          exitCode: null,
          verified: null,
          nextRunAt,
        });
        jobs = replace(jobs, rescheduled);
        await this.deps.store.save(jobs);
        await this.log(
          "job.rescheduled.wallclock",
          planned.id,
          `Việc lịch tường "${planned.title}" đã chạy xong — xếp lịch lại: lần chạy kế tiếp lúc ${nextRunAt} (hằng tuần ${formatWeekday(finished.weeklyDay)} ${finished.weeklyAt} theo giờ ${this.timeZone}).`,
        );
      }
      if (
        effectiveOk &&
        finished.monthlyDay !== null &&
        finished.monthlyAt !== null &&
        finished.finishedAt !== null
      ) {
        // Việc HẰNG THÁNG theo giờ tường chạy xong: cùng cơ chế như
        // --daily — xếp lịch sang lần xuất hiện kế tiếp của ngày + giờ
        // hẹn; tháng thiếu ngày hẹn thì nextMonthlyOccurrence tự bỏ
        // qua tháng đó (không chạy bù, không kẹp cuối tháng).
        const nextRunAt = nextMonthlyOccurrence(
          finished.finishedAt,
          finished.monthlyDay,
          finished.monthlyAt,
          this.timeZone,
          { strictlyAfter: true },
        );
        const rescheduled = transition(finished, "queued", {
          attempts: 0,
          startedAt: null,
          finishedAt: null,
          exitCode: null,
          verified: null,
          nextRunAt,
        });
        jobs = replace(jobs, rescheduled);
        await this.deps.store.save(jobs);
        await this.log(
          "job.rescheduled.wallclock",
          planned.id,
          `Việc lịch tường "${planned.title}" đã chạy xong — xếp lịch lại: lần chạy kế tiếp lúc ${nextRunAt} (hằng tháng ngày ${finished.monthlyDay} ${finished.monthlyAt} theo giờ ${this.timeZone}).`,
        );
      }
      if (
        effectiveOk &&
        finished.cronExpr !== null &&
        finished.finishedAt !== null
      ) {
        // Việc CRON chạy xong: cùng cơ chế như các lịch tường khác —
        // xếp lịch sang lần khớp kế tiếp của biểu thức, tính từ lúc
        // hoàn thành theo chế độ "sau tuyệt đối" (lần chạy vừa xong
        // không tự kích hoạt lại mình trong cùng phút khớp), cùng
        // sự kiện job.rescheduled.wallclock.
        const nextRunAt = nextCronOccurrence(
          finished.finishedAt,
          finished.cronExpr,
          this.timeZone,
          { strictlyAfter: true },
        );
        const rescheduled = transition(finished, "queued", {
          attempts: 0,
          startedAt: null,
          finishedAt: null,
          exitCode: null,
          verified: null,
          nextRunAt,
        });
        jobs = replace(jobs, rescheduled);
        await this.deps.store.save(jobs);
        await this.log(
          "job.rescheduled.wallclock",
          planned.id,
          `Việc lịch tường "${planned.title}" đã chạy xong — xếp lịch lại: lần chạy kế tiếp lúc ${nextRunAt} (lịch cron "${finished.cronExpr}" theo giờ ${this.timeZone}).`,
        );
      }
      if (!effectiveOk) {
        failed += 1;
        // Thử lại: còn lượt (attempts < maxRetries) thì xếp việc lại vào
        // hàng đợi, tăng số lần đã thử; chu kỳ sau nhân sẽ nhận lại theo
        // thứ tự ưu tiên như mọi việc queued khác. Hết lượt thì giữ failed.
        if (finished.attempts < finished.maxRetries) {
          const requeued = transition(finished, "queued", {
            attempts: finished.attempts + 1,
            startedAt: null,
            finishedAt: null,
            exitCode: null,
            verified: null,
          });
          jobs = replace(jobs, requeued);
          await this.deps.store.save(jobs);
          await this.log(
            "job.retry",
            planned.id,
            `Xếp lại hàng đợi: thử lần ${requeued.attempts + 1}/${requeued.maxRetries + 1} cho việc: ${planned.title}`,
          );
        } else if (
          finished.everyMs !== null ||
          finished.dailyAt !== null ||
          finished.weeklyAt !== null ||
          finished.monthlyAt !== null ||
          finished.cronExpr !== null
        ) {
          // Việc có lịch chạy lại (định kỳ theo khoảng hoặc lịch giờ
          // tường hằng ngày/tuần/tháng, hoặc lịch cron) đã hết lượt
          // thử lại: dừng hẳn ở "failed", KHÔNG xếp lịch lại — ghi
          // rõ vào nhật ký để không ai tưởng nó sẽ tự sống lại ở
          // chu kỳ sau.
          await this.log(
            "job.reschedule.skipped",
            planned.id,
            `Việc có lịch chạy lại "${planned.title}" đã hết lượt thử lại — dừng hẳn ở trạng thái failed, KHÔNG xếp lịch lại.`,
          );
        }
      }
    }

    await this.log(
      "cycle.end",
      null,
      `Chu kỳ ${cycle} xong: chạy ${ran}, chặn ${blocked}, lỗi ${failed}.`,
    );
    return {
      cycle,
      halted: false,
      ran,
      blocked,
      failed,
      deferred: plan.deferred.length,
    };
  }

  /** Nhịp heartbeat: chạy N chu kỳ liên tiếp; gặp STOP thì dừng sớm. */
  async runHeartbeat(cycles: number): Promise<CycleSummary[]> {
    const summaries: CycleSummary[] = [];
    for (let cycle = 1; cycle <= cycles; cycle += 1) {
      const summary = await this.runCycle(cycle);
      summaries.push(summary);
      if (summary.halted) {
        break;
      }
      if (cycle < cycles && this.deps.config.cycleDelayMs > 0) {
        await this.deps.sleeper.sleep(this.deps.config.cycleDelayMs);
      }
    }
    return summaries;
  }

  /**
   * Chế độ chạy nền (serve): heartbeat lặp liên tục cho tới khi chạm trần
   * số chu kỳ (maxCycles) hoặc công tắc STOP bật. Khác với runHeartbeat:
   * - Mỗi chu kỳ nạp lại hàng đợi từ kho lưu (runCycle tự load), nên việc
   *   được thêm vào TRONG lúc đang chạy — kể cả từ một tiến trình khác ghi
   *   vào cùng kho — vẫn được nhận ở chu kỳ kế tiếp.
   * - Trần ngân sách + trần số việc mỗi chu kỳ của cổng chính sách giữ
   *   nguyên (runCycle thi hành); serve chỉ lặp lại chu kỳ.
   * - STOP được tôn trọng tuyệt đối: STOP bật giữa chu kỳ thì chu kỳ hiện
   *   tại chạy xong gọn gàng rồi vòng lặp dừng, không bắt đầu chu kỳ mới;
   *   STOP bật lúc nghỉ thì chu kỳ kế tiếp bị chặn ngay ở nhịp đầu.
   * - Kết thúc vì lý do nào cũng ghi một sự kiện RIÊNG vào nhật ký
   *   (serve.ended.stop / serve.ended.maxcycles) kèm tổng số liệu.
   */
  async serve(options: ServeOptions): Promise<ServeSummary> {
    const unlimited = options.maxCycles <= 0;
    await this.log(
      "serve.started",
      null,
      `Bắt đầu chạy nền: nghỉ ${options.intervalMs}ms giữa các chu kỳ, ` +
        (unlimited
          ? "không giới hạn số chu kỳ (dừng bằng công tắc STOP)."
          : `tối đa ${options.maxCycles} chu kỳ.`),
    );

    let cyclesRun = 0;
    let ran = 0;
    let blocked = 0;
    let failed = 0;
    let deferred = 0;
    let endReason: ServeEndReason = "maxcycles";

    for (;;) {
      cyclesRun += 1;
      const summary = await this.runCycle(cyclesRun);
      options.onCycle?.(summary);
      ran += summary.ran;
      blocked += summary.blocked;
      failed += summary.failed;
      deferred += summary.deferred;

      if (summary.halted) {
        endReason = "stop";
        break;
      }
      // STOP bật giữa chu kỳ: chu kỳ hiện tại đã kết thúc gọn gàng ở trên,
      // vòng lặp dừng tại đây thay vì bắt đầu chu kỳ mới.
      if (await this.deps.stopSignal.isStopped()) {
        endReason = "stop";
        break;
      }
      if (!unlimited && cyclesRun >= options.maxCycles) {
        endReason = "maxcycles";
        break;
      }
      if (options.intervalMs > 0) {
        await this.deps.sleeper.sleep(options.intervalMs);
      }
    }

    const totals = `tổng chạy ${ran}, chặn ${blocked}, lỗi ${failed}, hoãn ${deferred}`;
    if (endReason === "stop") {
      await this.log(
        "serve.ended.stop",
        null,
        `Kết thúc chạy nền vì công tắc STOP sau ${cyclesRun} chu kỳ — ${totals}.`,
      );
    } else {
      await this.log(
        "serve.ended.maxcycles",
        null,
        `Kết thúc chạy nền vì đủ ${cyclesRun} chu kỳ (trần max-cycles) — ${totals}.`,
      );
    }
    return { cyclesRun, endReason, ran, blocked, failed, deferred };
  }
}

function replace(jobs: Job[], updated: Job): Job[] {
  return jobs.map((job) => (job.id === updated.id ? updated : job));
}
