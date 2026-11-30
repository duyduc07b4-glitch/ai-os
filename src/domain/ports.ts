// "Cổng" (port): domain chỉ định nghĩa nó cần gì từ thế giới bên ngoài.
// Lớp infra cài đặt các cổng này (file JSON, tiến trình con, đồng hồ hệ thống).
// Nhờ vậy nhân điều phối chạy được cả với kho lưu thật lẫn bản giả trong test.
import type { Job, JobArtifact, WorktreeChange } from "./job.js";

/**
 * SỔ CÔNG SỨC của MỘT lần chạy việc — số đo máy ghi lại khi lần chạy kết
 * thúc, gắn vào sự kiện kết thúc trong nhật ký (job.done / job.failed /
 * job.timeout). Đây là "theo dõi thời gian theo việc" kiểu phần mềm quản
 * lý dự án, nhưng ở mức máy: việc nào tốn bao nhiêu thời gian/CPU/bộ nhớ
 * đều tra được từ nhật ký (lệnh `stats`, cột Thời lượng trên dashboard).
 */
export interface JobRunRecord {
  /**
   * Thời gian tường THỰC của lần chạy (mili-giây) — worker đo bằng đồng
   * hồ đơn điệu từ lúc khởi động tiến trình tới lúc nó kết thúc (việc bị
   * timeout: thời lượng thực tới lúc bị giết). Worker không đo được thì
   * nhân lùi về hiệu finishedAt − startedAt theo đồng hồ của OS; cả hai
   * đường đều không có số thì null.
   */
  durationMs: number | null;
  /** Mã thoát của tiến trình; null khi tiến trình chết vì tín hiệu/chưa chạy. */
  exitCode: number | null;
  /** Tín hiệu đã kết liễu tiến trình (ví dụ "SIGKILL"); null khi thoát bình thường. */
  signal: string | null;
  /**
   * Thời gian CPU (user + system, mili-giây) của CÂY tiến trình của việc,
   * lấy mẫu từ /proc trên Linux — xem infra/processSampler.ts về cách đo
   * và giới hạn trung thực của nó. Không đo được (không phải Linux, /proc
   * không đọc được, worker giả...) thì null — KHÔNG bao giờ bịa số.
   */
  cpuMs: number | null;
  /**
   * Đỉnh tổng bộ nhớ thường trú (RSS, byte) của cây tiến trình, lấy mẫu
   * từ /proc như cpuMs. Cùng quy tắc null-khi-không-đo-được như trên.
   */
  peakMemoryBytes: number | null;
  /**
   * Số byte của ĐẦU RA THÔ của lần chạy (toàn bộ đầu ra worker thu
   * được, trước mọi cắt ngắn của hồ sơ việc) — thống kê của BỘ LỌC
   * ĐẦU RA (cải tiến 24, xem domain/outputFilter.ts). CHỈ có khi công
   * tắc PolicyConfig.outputFilter đang bật; tắt thì cả hai trường
   * byte đều vắng (sổ của các lần chạy trước cải tiến 24 cũng vắng —
   * trường này là tuỳ chọn vì lý do đó).
   */
  outputBytes?: number | null;
  /**
   * Số byte của bản đầu ra DÀNH CHO AGENT sau bộ lọc (bằng
   * outputBytes khi bộ lọc giữ nguyên bản thô — fail-open hoặc
   * never-longer). Chênh lệch outputBytes − filteredOutputBytes là
   * phần token đã tiết kiệm được cho việc agent ở khâu sau.
   */
  filteredOutputBytes?: number | null;
  /**
   * Số byte ĐẦU RA CỦA CÁC VIỆC PHỤ THUỘC đã được nhân đính kèm
   * vào prompt của lần chạy này (cải tiến 25 — xem
   * buildDependencyContext ở domain/kernel.ts). CHỈ có trên sự
   * kiện kết thúc của một lần chạy việc AGENT mà ngữ cảnh phụ
   * thuộc thật sự được tiêm (việc có phụ thuộc "done" có đầu ra);
   * mọi lần chạy khác vắng trường này — trường tuỳ chọn vì lý do
   * tương thích ngược như hai trường byte ở trên.
   */
  injectedContextBytes?: number;
  /**
   * Số byte BỘ NHỚ DỰ ÁN đã được nhân đính kèm vào prompt của lần
   * chạy này (cải tiến 28 — xem buildMemoryContext ở
   * domain/memory.ts). Cùng kỷ luật tuỳ chọn như
   * injectedContextBytes: CHỈ có trên sự kiện kết thúc của một lần
   * chạy việc AGENT mà bộ nhớ thật sự được tiêm (công tắc
   * PolicyConfig.agentMemory bật và có mục nhớ khớp prompt); mọi
   * lần chạy khác vắng trường này.
   */
  injectedMemoryBytes?: number;
  /**
   * Thời lượng của riêng BƯỚC KIỂM CHỨNG (cải tiến 34 — bước của
   * cải tiến 27, xem Job.verifyCommand) của lần chạy này, mili-giây.
   * Kỷ luật tuỳ chọn như các trường byte ở trên: CHỈ có trên sự
   * kiện kết thúc của lần chạy mà bước kiểm chứng THẬT SỰ đã chạy
   * (việc có lệnh kiểm chứng và lần chạy chính thành công — đạt
   * hay trượt đều có); lần chạy không qua kiểm chứng (không đặt
   * lệnh, hoặc việc chính đã hỏng trước) thì trường VẮNG hẳn.
   * Giá trị là số worker kiểm chứng tự đo (đồng hồ đơn điệu của
   * bộ chạy — ở điểm lắp ráp là chính worker shell), nhân lùi về
   * hiệu mốc đồng hồ OS quanh lời gọi khi worker không đo; cả
   * hai nguồn đều không có thì null — bước có chạy nhưng không
   * đo được, KHÔNG bịa 0. durationMs của lần chạy vẫn chỉ là số
   * đo của lần chạy VIỆC, không gộp thời lượng kiểm chứng.
   * Như các trường byte, trường này KHÔNG nằm trong dạng
   * canonical của chuỗi băm nhật ký (xem
   * domain/journalChain.ts) nên nhật ký cũ vẫn kiểm chứng
   * nguyên vẹn.
   */
  verifyDurationMs?: number | null;
}

export interface JournalEntry {
  at: string;
  event: string;
  jobId: string | null;
  message: string;
  /**
   * Sổ công sức của lần chạy — CHỈ có trên các sự kiện kết thúc một lần
   * chạy (job.done / job.failed / job.timeout); mọi sự kiện khác không
   * có trường này. Khi có, nó là MỘT PHẦN của nội dung được băm trong
   * chuỗi băm (xem domain/journalChain.ts) — sửa số đo là gãy chuỗi.
   */
  metrics?: JobRunRecord;
  /**
   * Băm chuỗi (hash chain) của mục này: SHA-256 của (băm mục trước + nội
   * dung mục này) — xem domain/journalChain.ts. Mục ghi trước khi có tính
   * năng chuỗi băm thì không có trường này (đoạn nhật ký cũ chưa bảo vệ).
   */
  hash?: string;
}

/** Kho hàng đợi việc — phải lưu bền: OS tắt mở lại không mất việc. */
export interface JobStore {
  load(): Promise<Job[]>;
  save(jobs: Job[]): Promise<void>;
}

/**
 * Một MỤC NHỚ trong kho BỘ NHỚ DỰ ÁN (cải tiến 28): một mẩu tri
 * thức ngắn mà một lần chạy agent (hoặc chủ, qua CLI) để lại cho
 * các lần chạy sau — chủ đề, nội dung, và NGUỒN GỐC (provenance):
 * id của việc đã viết ra nó, hoặc "cli" khi chủ thêm bằng lệnh
 * `memory add`; `at` là mốc thời gian ghi (ISO, do nơi ghi đóng
 * dấu bằng đồng hồ của OS).
 */
export interface MemoryEntry {
  topic: string;
  content: string;
  source: string;
  at: string;
}

/**
 * Kho BỘ NHỚ DỰ ÁN (cải tiến 28): kho ghi nhớ CHUNG theo dự án,
 * do NHÂN quản lý và nằm NGOÀI hộp cát của mọi việc — việc agent
 * không bao giờ chạm thẳng vào kho; nó chỉ (a) NHẬN các mục liên
 * quan được nhân tiêm vào prompt lúc bắt đầu chạy, và (b) ĐỀ XUẤT
 * mục mới bằng dòng đánh dấu `AIOS-MEMORY:` trong đầu ra, nhân
 * trích xuất + áp trần + ghi thay. Nhờ vậy kho không thể bị một
 * lần chạy hỏng ghi đè hay phá định dạng. Việc GHI là chỉ-ghi-
 * thêm như nhật ký (không sửa mục đã ghi); riêng việc XOÁ là
 * hành động tường minh của CHỦ qua lệnh `memory remove`
 * (cải tiến 32) — nhân uỷ quyền xuống cổng remove() dưới đây và
 * ghi sự kiện memory.removed vào nhật ký. Kho KHÔNG mang chuỗi
 * băm: đây là kho làm việc, không phải sổ kiểm toán; việc ghi/
 * bỏ/xoá mục nào đều đã được ghi vào nhật ký có chuỗi băm (sự
 * kiện job.memory.* / memory.added / memory.removed) nên truy
 * vết được từ sổ đó.
 */
export interface MemoryStore {
  /** Mọi mục nhớ theo thứ tự ghi (cũ → mới). Kho chưa có mục nào thì mảng rỗng. */
  list(): Promise<MemoryEntry[]>;
  /** Ghi thêm một mục vào cuối kho. */
  append(entry: MemoryEntry): Promise<void>;
  /**
   * Xoá (các) mục mang ĐỊNH DANH cho trước (memoryEntryId ở
   * domain/memory.ts) khỏi kho và trả về mục đã xoá đầu tiên;
   * không mục nào mang định danh đó thì trả null và kho không
   * đổi. Trên thực tế mỗi định danh chỉ ứng với tối đa một mục
   * (mục trùng hệt bị từ chối ngay khi ghi). Cổng này chỉ phục
   * vụ lệnh `memory remove` của chủ qua nhân — việc agent không
   * bao giờ chạm tới nó.
   */
  remove(id: string): Promise<MemoryEntry | null>;
  /**
   * Cảnh báo của lần đọc gần nhất (tuỳ chọn — như cổng Journal):
   * khác null khi lần đọc vừa rồi gặp DÒNG CUỐI BỊ CỤT do ghi dở
   * và đã bỏ qua đoạn cụt đó. Dòng hỏng ở GIỮA kho là lỗi nghiêm
   * trọng — bộ đọc ném lỗi thay vì đi qua đường cảnh báo này.
   */
  readWarning?(): string | null;
}

/**
 * Một giá trị THUỘC TÍNH của span vết: chỉ nhận kiểu nguyên thuỷ
 * (chuỗi/số/boolean) — đúng tập kiểu thuộc tính của OpenTelemetry.
 */
export type TraceAttributeValue = string | number | boolean;

/**
 * Một SPAN trong FILE VẾT (cải tiến 29 — xem domain/tracing.ts):
 * một dòng JSON của <data>/traces.jsonl, mang hình dạng của một
 * span OpenTelemetry ở dạng JSON phẳng (gần với OTLP/JSON: id hex,
 * thời gian unix-nano dạng CHUỖI như OTLP mã hoá int64, mã trạng
 * thái "STATUS_CODE_*"; đơn giản hoá có chủ đích: thuộc tính là
 * một object phẳng key→value thay cho mảng {key, value} của OTLP).
 *
 * NỘI DUNG KHÔNG BAO GIỜ NẰM TRONG SPAN (content capture TẮT —
 * đúng khuyến nghị riêng tư của quy ước GenAI): không prompt,
 * không đầu ra, không dòng lệnh — chỉ siêu dữ liệu: loại việc,
 * thời lượng (qua start/end), kết cục, mã thoát, ĐỘ DÀI ký tự của
 * prompt/đầu ra, và số token/model CHỈ KHI worker tự báo về qua
 * WorkerResult.usage.
 */
export interface TraceSpan {
  /** Id của VẾT (một lần chạy việc = một vết): 32 ký tự hex thường. */
  traceId: string;
  /** Id của chính span này: 16 ký tự hex thường. */
  spanId: string;
  /** Id của span cha; CHỈ span con (bước kiểm chứng) mới có trường này — span gốc vắng hẳn. */
  parentSpanId?: string;
  /** Tên span theo quy ước GenAI: "invoke_agent" (việc agent) / "execute_tool" (việc shell/mock + bước kiểm chứng). */
  name: string;
  /** Loại span OTel; ai-os luôn dùng "internal" (việc chạy như tiến trình con cục bộ trong hộp của OS). */
  kind: "internal";
  /** Mốc bắt đầu, nano-giây từ epoch, dạng chuỗi (như OTLP/JSON). */
  startTimeUnixNano: string;
  /** Mốc kết thúc, cùng định dạng — hiệu end − start là thời lượng của span. */
  endTimeUnixNano: string;
  /** Thuộc tính phẳng của span (gen_ai.* + ai_os.*) — xem buildRunSpans ở domain/tracing.ts. */
  attributes: Record<string, TraceAttributeValue>;
  /** Trạng thái kết cục kiểu OTel: "STATUS_CODE_OK" khi lần chạy tính là xong, "STATUS_CODE_ERROR" khi tính là thất bại. */
  status: { code: "STATUS_CODE_OK" | "STATUS_CODE_ERROR" };
}

/**
 * Kho FILE VẾT (cải tiến 29): file JSONL chỉ-ghi-thêm
 * <data>/traces.jsonl — mỗi span một dòng. Cùng kỷ luật chịu hỏng
 * như nhật ký và kho bộ nhớ: dòng cuối cụt do ghi dở được bỏ qua
 * kèm cảnh báo qua readWarning(); dòng hỏng ở giữa file là lỗi
 * nghiêm trọng ném ra, không nuốt thành "không có vết". KHÔNG
 * mang chuỗi băm: file vết là dữ liệu quan trắc (observability)
 * để người vận hành + công cụ OTel đọc, không phải sổ kiểm toán
 * — sổ kiểm toán là nhật ký, và việc ghi vết hỏng chỉ sinh sự
 * kiện job.trace.error trong chính nhật ký đó.
 */
export interface TraceStore {
  /** Mọi span theo thứ tự ghi (lần chạy cũ → mới). Chưa có vết nào thì mảng rỗng. */
  list(): Promise<TraceSpan[]>;
  /** Ghi thêm một span vào cuối file vết. */
  append(span: TraceSpan): Promise<void>;
  /**
   * Cảnh báo của lần đọc gần nhất (như cổng Journal/MemoryStore):
   * khác null khi lần đọc vừa rồi gặp DÒNG CUỐI BỊ CỤT do ghi dở
   * và đã bỏ qua đoạn cụt đó.
   */
  readWarning?(): string | null;
}

/**
 * Cổng XUẤT VẾT ra hệ quan trắc bên ngoài (cải tiến 38, gom lô
 * ở cải tiến 42): đẩy các span đã ghi vào kho vết của MỘT lần
 * chạy việc tới một collector OTLP qua HTTP (cài đặt HTTP ở
 * infra — xem infra/httpTraceExporter.ts; bộ dựng payload
 * OTLP/JSON thuần ở domain/tracing.ts). Nhân gọi cổng này MỘT
 * LẦN cho mỗi lần chạy, SAU khi MỌI span của lần chạy đã nằm
 * an toàn trong kho vết, và chỉ khi cấu hình
 * PolicyConfig.tracingExport khác null (điểm lắp ráp cũng chỉ
 * dựng bộ xuất khi cấu hình bật — vắng cấu hình thì cổng này
 * không được gọi và không kết nối mạng nào mở). Gom theo lần
 * chạy là điểm gom DUY NHẤT: không hàng đợi nền theo thời
 * gian — ai-os chủ yếu chạy dạng lệnh một lần, span phải rời
 * máy đồng bộ trong quá trình chạy việc, trước khi việc kết
 * thúc, để tiến trình thoát không làm mất span. Hợp đồng lỗi:
 * cài đặt NÉM lỗi khi lần xuất của cả lô hỏng (mạng, collector
 * từ chối, quá timeout) — nhân bắt lỗi đó và nuốt thành ĐÚNG
 * MỘT sự kiện nhật ký job.trace.export_failed cho cả lô; xuất
 * hỏng KHÔNG BAO GIỜ đổi kết cục lần chạy. Mỗi lô tối đa MỘT
 * lần thử: cài đặt không được thử lại âm thầm bên trong. Lô
 * rỗng là không-làm-gì thành công (không request nào) — nhân
 * không gọi với lô rỗng, hợp đồng này chỉ để cài đặt an toàn
 * khi bị gọi trực tiếp.
 */
export interface TraceExporter {
  /** Đẩy cả lô span của một lần chạy việc tới collector; ném lỗi khi lần đẩy này hỏng. */
  exportSpans(spans: TraceSpan[]): Promise<void>;
}

/** Trí nhớ của OS: nhật ký chỉ-ghi-thêm (append-only), không sửa không xoá. */
export interface Journal {
  append(entry: JournalEntry): Promise<void>;
  recent(limit: number): Promise<JournalEntry[]>;
  /** Toàn bộ nhật ký theo thứ tự ghi — phục vụ kiểm chứng chuỗi băm. */
  all(): Promise<JournalEntry[]>;
  /**
   * Cảnh báo của lần đọc gần nhất (tuỳ chọn — cài đặt nào không có
   * khái niệm này thì khỏi cài): khác null khi lần đọc vừa rồi gặp
   * DÒNG CUỐI BỊ CỤT do ghi dở (tiến trình bị tắt giữa lúc ghi thêm)
   * và đã bỏ qua đoạn cụt đó. Đây là cảnh báo RIÊNG, phân biệt rõ với
   * "gãy chuỗi băm": các mục còn lại vẫn nguyên vẹn và kiểm chứng
   * được bình thường. Dòng hỏng ở GIỮA nhật ký không đi qua đường
   * này — đó là lỗi nghiêm trọng, bộ đọc ném lỗi thay vì cảnh báo.
   */
  readWarning?(): string | null;
}

/**
 * KHOÁ ĐỘC QUYỀN của thư mục dữ liệu: tại một thời điểm chỉ MỘT tiến
 * trình ai-os được ở trong vùng tới hạn (đọc–sửa–ghi hàng đợi, vòng
 * chạy nhân, ghi thêm nhật ký). Tiến trình thứ hai trên CÙNG thư mục
 * dữ liệu gặp khoá đang sống thì nhận LỖI RÕ RÀNG (ai đang giữ khoá,
 * từ khi nào) thay vì ghi đè lẫn nhau làm mất việc/hỏng dữ liệu.
 * Khoá là khoá tư vấn (advisory) ở tầng hạ tầng: tiến trình giữ khoá
 * chết đi thì khoá được nhận diện là cũ hồi và thu hồi an toàn.
 * Nhân dùng cổng này quanh các thao tác sửa trạng thái; không lắp
 * (test với kho giả trong bộ nhớ) thì các thao tác chạy không khoá
 * như trước.
 */
export interface DataLock {
  withLock<T>(fn: () => Promise<T>): Promise<T>;
}

/** Bộ băm một chiều (SHA-256) — domain chỉ khai nhu cầu, infra cài bằng node:crypto. */
export interface Hasher {
  sha256(text: string): string;
}

/** Công tắc dừng khẩn cấp: khi "dừng" thì nhân không nhận thêm việc nào. */
export interface StopSignal {
  isStopped(): Promise<boolean>;
}

/**
 * Mức CÁCH LY mức hệ điều hành mà worker đã áp cho một lần chạy (xem
 * infra/isolation.ts — tầng cách ly namespace bằng `unshare`):
 * - "jail+pid": như "jail", cộng thêm PID NAMESPACE RIÊNG: việc là
 *   tiến trình gốc (PID 1) trong namespace của nó — không thấy tiến
 *   trình của máy chủ và không gửi tín hiệu được tới chúng. Ghi chú
 *   kèm theo nói rõ /proc MỚI của namespace đó có gắn được vào gốc
 *   jail hay không (gắn được thì ps//proc trong jail chỉ thấy tiến
 *   trình của việc; nền tảng chặn mount proc thì jail không có /proc
 *   như mức jail thường — namespace tiến trình vẫn tách riêng).
 * - "jail": như "namespaces", cộng thêm GỐC FILE RIÊNG
 *   dựng bằng bind mount + chroot trong mount namespace: thư mục riêng
 *   của việc là vùng ghi duy nhất (gắn tại /work), các thư mục hệ thống
 *   cần cho lệnh chạy gắn CHỈ-ĐỌC, đường dẫn ngoài vùng (nhà thật của
 *   người dùng, thư mục dữ liệu của OS...) không tồn tại trong gốc mới.
 *   Việc vẫn dùng CHUNG namespace tiến trình với máy chủ.
 * - "namespaces": lệnh chạy trong user namespace riêng với mạng TẮT
 *   (network namespace rỗng) + mount namespace riêng — nhưng hệ thống
 *   file vẫn là của máy chủ (việc vẫn chạm được đường dẫn tuyệt đối).
 * - "network": chỉ tách được mạng (network namespace rỗng), không tách
 *   được mount namespace trên máy này.
 * - "none": máy không dùng được namespace không cần root — việc chạy
 *   chỉ với cổng môi trường (thư mục riêng + gột biến + trần bộ nhớ).
 * - "off": chủ đã TẮT tầng cách ly trong cấu hình (workerIsolation) —
 *   việc chạy chỉ với cổng môi trường, theo lựa chọn của chủ.
 * - "docker": việc chạy trong một HỘP DOCKER dùng-một-lần (backend
 *   sandbox Docker — xem cổng SandboxBackend bên dưới): mạng tắt ở
 *   mức container (--network none) — trừ việc agent khi chủ bật
 *   agentAllowNetwork, khi đó hộp dùng mạng mặc định và ghi chú nói
 *   rõ (xem SandboxLaunchContext.allowNetwork), thư mục việc gắn tại /work là
 *   vùng ghi duy nhất được chia sẻ với máy chủ, trần bộ nhớ/CPU là
 *   trần CGROUP thật của Docker (không phải ulimit như các mức
 *   namespace). Hộp dùng chung nhân với máy chủ — là container,
 *   không phải máy ảo.
 * - "microvm": việc chạy trong một MÁY ẢO NHỎ (microVM)
 *   DÙNG-MỘT-LẦN (backend sandbox microVM — xem
 *   infra/microvmSandbox.ts): việc có NHÂN RIÊNG, không dùng
 *   chung nhân với máy chủ như container; mạng TẮT ở mức đặc tả
 *   máy (đặc tả không khai thiết bị mạng nào) — trừ việc agent
 *   khi chủ bật agentAllowNetwork, khi đó đặc tả khai mạng và
 *   ghi chú nói rõ; thư mục việc là vùng ghi duy nhất được chia
 *   sẻ với máy chủ, xuất hiện tại /work trong máy; trần bộ nhớ/CPU
 *   là TÀI NGUYÊN THẬT của máy (dung lượng RAM + số vCPU khai
 *   trong đặc tả). Máy do một LỆNH RUNNER do chủ cấu hình dựng
 *   (kiểu Firecracker): ai-os chỉ dựng đặc tả + lệnh chạy/diệt
 *   máy, không tự chứa trình điều khiển máy ảo.
 */
export type IsolationLevel =
  | "jail+pid"
  | "jail"
  | "namespaces"
  | "network"
  | "none"
  | "off"
  | "docker"
  | "microvm";

/**
 * Tên các BACKEND SANDBOX đã có cài đặt — cấu hình chọn một tên
 * (PolicyConfig.workerSandbox): "namespaces", "docker", "microvm"
 * (microVM CỤC BỘ qua lệnh runner do chủ cấu hình). Cổng
 * SandboxBackend bên dưới đã khai đúng hình dạng cho cả ba (một
 * lần chạy có lệnh khởi chạy nội bộ làm tay cầm, một dãy lệnh kết
 * liễu hộp, một mức + ghi chú cách ly). Backend microVM TỪ XA
 * (kiểu E2B/Daytona) vẫn là chuyện tương lai — chưa cài đặt.
 */
export type SandboxBackendKind = "namespaces" | "docker" | "microvm";

/**
 * Bối cảnh một lần chạy mà worker truyền cho backend sandbox: mọi
 * thứ backend cần để dựng hộp quanh đúng lần chạy đó. Thư mục việc
 * là đường dẫn TUYỆT ĐỐI trên máy chủ (thư mục riêng của việc, hoặc
 * bản sao worktree của nó — cổng môi trường quyết định); backend
 * Docker gắn nó tại /work trong hộp, backend microVM khai nó là
 * thư mục chia sẻ tại /work trong máy, backend namespace dùng nó
 * làm vùng ghi của mức jail.
 */
export interface SandboxLaunchContext {
  /** Thư mục làm việc của việc trên máy chủ (đã được cổng môi trường tạo). */
  workDir: string;
  /** Id của việc — backend Docker dùng để đặt tên hộp duy nhất theo việc + lần thử. */
  jobId: string;
  /** Số lần đã thử lại của việc ở lần chạy này (0 = lần đầu) — hậu tố tên hộp Docker. */
  attempt: number;
  /**
   * Trần bộ nhớ hiệu lực của lần chạy (MB) — BACKEND có trách nhiệm
   * thi hành nó bên trong lần chạy mình dựng: backend namespace nhúng
   * `ulimit -v` vào lệnh khởi chạy, backend Docker đặt cờ cgroup
   * --memory, backend microVM khai nó thành dung lượng RAM của máy.
   * Vì vậy worker truyền DÒNG LỆNH/ARGV THÔ (chưa bọc
   * ulimit) cho cổng này. <= 0 = không đặt trần.
   */
  memoryLimitMb: number;
  /**
   * Bộ biến môi trường ĐÃ GỘT của việc (cổng môi trường dựng). Backend
   * namespace không cần trường này (worker truyền env thẳng cho tiến
   * trình con khi spawn); backend Docker phải biến nó thành các cờ
   * -e vì tiến trình `docker` con không tự truyền env của nó vào hộp.
   */
  env: Record<string, string>;
  /**
   * Chủ cho phép lần chạy này DÙNG MẠNG hay không (mặc định vắng mặt =
   * KHÔNG — mọi hộp đều tắt mạng như cũ). CHỈ worker agent mới được
   * đặt true, và chỉ khi cấu hình của chủ bật công tắc riêng cho việc
   * agent (agentAllowNetwork — xem infra/agentWorker.ts): gọi API của
   * agent là việc cần mạng, nhưng việc shell KHÔNG bao giờ được hưởng
   * công tắc này. Backend thi hành: namespace bỏ lớp network
   * namespace rỗng (việc dùng mạng của máy chủ, các lớp mount/PID/jail
   * giữ nguyên), Docker bỏ cờ --network none. Dù backend nào, GHI
   * CHÚ của lần chạy phải nói nổi bật "mạng BẬT theo cấu hình chủ" —
   * không một lần chạy có mạng nào được ghi sổ như thể nó bị tắt
   * mạng.
   */
  allowNetwork?: boolean;
}

/** Một bước của dãy KẾT LIỄU HỘP: một lệnh chạy trên máy chủ, lỗi của nó bị bỏ qua theo thiết kế. */
export interface SandboxForceKillStep {
  file: string;
  args: string[];
}

/**
 * Một LẦN CHẠY ĐÃ DỰNG XONG trong hộp: worker chỉ việc spawn
 * (file, args) và áp kỷ luật kết liễu mà lần chạy khai báo. Đây là
 * điểm tổng quát hoá cho backend từ xa sau này: với backend Docker,
 * (file, args) là CLI `docker run ...` trên máy chủ và forceKill là
 * dãy `docker kill`/`docker rm -f` theo TÊN HỘP — giết tiến trình
 * CLI không thôi KHÔNG dừng được hộp; với backend microVM,
 * (file, args) là lệnh runner `run --spec ... --name ...` trên
 * máy chủ và forceKill là lệnh `kill <tên máy>` của chính runner
 * đó — giết tiến trình runner không thôi KHÔNG đảm bảo máy ảo
 * đã huỷ.
 */
export interface SandboxLaunch {
  /** Chương trình khởi chạy trực tiếp trên máy chủ ("unshare"/"sh"/chương trình gốc, hoặc "docker"). */
  file: string;
  /** Tham số đầy đủ cho chương trình đó. */
  args: string[];
  /** Mức cách ly THỰC TẾ của lần chạy này — backend hạ cấp thì mức này là mức đã hạ, không phải mức được xin. */
  level: IsolationLevel;
  /** Câu ghi chú đầy đủ — worker nối vào cuối đầu ra của việc, nhân ghi vào nhật ký (sự kiện job.isolation). */
  note: string;
  /**
   * Tín hiệu giết TIẾN TRÌNH CON TRỰC TIẾP khi quá trần (thời gian/đầu
   * ra): "SIGKILL" khi lệnh thật chạy sau một lớp bọc chặn SIGTERM
   * (unshare) hay sau CLI docker; "SIGTERM" khi tiến trình con trực
   * tiếp là chính việc. Backend quyết, worker chỉ thi hành.
   */
  killSignal: "SIGKILL" | "SIGTERM";
  /**
   * Dãy lệnh kết liễu HỘP phải chạy (tuần tự, bỏ qua lỗi) khi lần
   * chạy bị giết vì quá trần — null khi giết tiến trình con trực
   * tiếp là đủ (mọi backend chạy trong tiến trình con: namespace).
   * Backend Docker: giết hộp theo tên (docker kill + docker rm -f),
   * vì SIGKILL vào CLI docker không dừng container.
   */
  forceKill: SandboxForceKillStep[] | null;
  /**
   * Cây tiến trình con trực tiếp có ĐẠI DIỆN trung thực cho việc
   * hay không — quyết định worker có lấy mẫu CPU/bộ nhớ qua /proc
   * cho sổ công sức hay không. Backend namespace: true (tiến trình
   * con là việc, có thể sau unshare). Backend Docker: false — tiến
   * trình con chỉ là CLI khách mỏng, số đo của nó KHÔNG phải của
   * việc trong hộp; worker để cpuMs/peakMemoryBytes là null thay vì
   * ghi số sai (thời lượng tường vẫn đo bình thường quanh lần chạy).
   * Backend microVM: false vì cùng lý do — tiến trình con là lệnh
   * runner trên máy chủ, không phải việc trong máy ảo.
   */
  sampleProcessTree: boolean;
}

/**
 * Cổng BACKEND SANDBOX: hợp đồng "chạy một lệnh trong một hộp" mà
 * cả worker shell (dòng lệnh) lẫn worker agent (mảng tham số) dùng
 * chung. Domain chỉ khai nhu cầu; infra cài đặt:
 * - backend "namespaces": bọc tầng cách ly unshare hiện có
 *   (infra/isolation.ts) — các mức jail+pid/jail/namespaces/network/
 *   none/off như cũ, không đổi hành vi.
 * - backend "docker": mỗi lần chạy là một container dùng-một-lần.
 * - backend "microvm": mỗi lần chạy là một microVM dùng-một-lần
 *   qua lệnh runner do chủ cấu hình (infra/microvmSandbox.ts).
 * Backend được chọn theo cấu hình KHÔNG có nghĩa là mức đó luôn đạt:
 * backend Docker được chọn mà máy không có Docker thì nó HẠ XUỐNG
 * backend namespace; backend microVM được chọn mà runner không
 * khả dụng thì nó HẠ XUỐNG backend dự phòng (ở điểm lắp ráp là
 * Docker, rồi namespace) — ghi chú của lần chạy nói NỔI BẬT chuyện
 * hạ cấp và mức ghi vào sổ luôn là mức thật, theo đúng tiền lệ hạ
 * cấp của tầng namespace. Không backend nào hạ xuống "chạy trần".
 */
export interface SandboxBackend {
  /** Tên backend — khớp SandboxBackendKind của các cài đặt hiện có. */
  readonly kind: SandboxBackendKind;
  /** Dựng lần chạy cho một DÒNG LỆNH shell (worker shell): đích cuối trong hộp là `sh -c <lệnh>`. */
  prepareCommandLine(
    commandLine: string,
    context: SandboxLaunchContext,
  ): Promise<SandboxLaunch>;
  /**
   * Dựng lần chạy cho một MẢNG THAM SỐ (worker agent): argv giữ
   * nguyên từng phần tử, không nối chuỗi qua shell — như kỷ luật
   * wrapArgv của tầng namespace.
   */
  prepareArgv(
    argv: readonly string[],
    context: SandboxLaunchContext,
  ): Promise<SandboxLaunch>;
}

/**
 * Số đo một lần chạy do WORKER tự đo được — nguyên liệu cho sổ công sức
 * (JobRunRecord) mà nhân ghi vào nhật ký. Worker chạy tiến trình thật
 * (shell/agent) đo thời gian tường bằng đồng hồ đơn điệu và lấy mẫu
 * CPU/bộ nhớ từ /proc; worker giả không có gì để đo nên không trả
 * trường này — nhân khi đó lùi về thời lượng theo đồng hồ OS và để
 * CPU/bộ nhớ là null.
 */
export interface RunMetrics {
  /** Thời gian tường thực của lần chạy (mili-giây, đồng hồ đơn điệu). */
  durationMs: number;
  /** Thời gian CPU của cây tiến trình (mili-giây); null = không đo được. */
  cpuMs: number | null;
  /** Đỉnh tổng RSS của cây tiến trình (byte); null = không đo được. */
  peakMemoryBytes: number | null;
}

/**
 * Số TOKEN + MODEL mà một worker TỰ BÁO về cho một lần chạy việc agent
 * (cải tiến 29 — nguyên liệu cho thuộc tính GenAI của span vết, xem
 * domain/tracing.ts). Đây là kênh BÁO CÁO CẤU TRÚC duy nhất: worker
 * nào biết số token thật (adapter tự gọi API và đọc trường `usage`
 * của phản hồi) thì điền vào đây; worker nào không biết thì để vắng
 * — nhân KHÔNG bao giờ suy số token từ độ dài văn bản hay bất kỳ
 * phép ước lượng nào. Mọi trường đều tuỳ chọn riêng lẻ: biết model
 * mà không biết token (hoặc ngược lại) vẫn báo phần mình biết.
 *
 * THỰC TRẠNG (cải tiến 30): worker agent (infra/agentWorker.ts)
 * ĐIỀN trường này qua KÊNH PHỤ FILE — stdout/stderr của lệnh agent
 * được gộp thành đầu ra của việc (đầu ra đó còn là nguyên liệu cho
 * ngữ cảnh phụ thuộc + thu hoạch bộ nhớ) nên không đi qua đó được.
 * Worker đặt biến môi trường AIOS_USAGE_FILE trỏ vào thư mục làm
 * việc của lần chạy; adapter đóng gói (adapters/openai-agent.mjs)
 * ghi vào đó một JSON nhỏ {model, inputTokens, outputTokens} lấy
 * từ trường `usage` của phản hồi API (prompt_tokens/
 * completion_tokens); worker đọc lại sau khi lần chạy kết thúc,
 * validate chặt, điền vào đây rồi xoá file. Giá trị của biến chỉ
 * là TÊN FILE hiểu theo thư mục làm việc của lần chạy — dạng duy
 * nhất đúng ở mọi backend sandbox (đường dẫn tuyệt đối phía máy
 * chủ không tồn tại trong jail/Docker/microVM, nơi thư mục việc
 * nằm ở /work). Lệnh agent tuỳ biến không ghi file thì usage
 * vắng như trước (xem ghi chú ở infra/agentWorker.ts).
 */
export interface WorkerUsage {
  /** Tên model đã thật sự trả lời (ví dụ do adapter đọc từ cấu hình/phản hồi); null/không có = không biết. */
  model?: string | null;
  /** Số token đầu vào (prompt) API đã tính cho lần gọi; null/không có = không đo được. */
  inputTokens?: number | null;
  /** Số token đầu ra (completion) API đã tính cho lần gọi; null/không có = không đo được. */
  outputTokens?: number | null;
}

export interface WorkerResult {
  ok: boolean;
  exitCode: number | null;
  output: string;
  /**
   * Số token + model worker tự báo về (xem WorkerUsage — cải tiến
   * 29). Chỉ có ý nghĩa với việc agent; worker shell/mock không
   * bao giờ điền. Vắng = worker không báo được — span vết của lần
   * chạy khi đó không mang thuộc tính token/model, KHÔNG ước lượng.
   */
  usage?: WorkerUsage;
  /**
   * Tín hiệu đã kết liễu tiến trình con (ví dụ "SIGTERM"/"SIGKILL");
   * null/vắng = tiến trình thoát bằng mã thoát bình thường. Nhân chép
   * vào sổ công sức của lần chạy trong nhật ký.
   */
  signal?: string | null;
  /**
   * Số đo lần chạy do worker tự đo (xem RunMetrics). Thiếu trường này =
   * worker không đo (worker giả) — nhân vẫn ghi sổ công sức nhưng thời
   * lượng lùi về đồng hồ OS, CPU/bộ nhớ để null.
   */
  metrics?: RunMetrics;
  /**
   * true = thất bại vì worker bị GIẾT DO QUÁ TRẦN thời gian hiệu lực
   * (trần riêng của việc nếu có, không thì trần mặc định của OS). Nhân
   * dùng dấu này để ghi sự kiện nhật ký riêng (job.timeout) thay cho
   * job.failed thường — việc vẫn kết thúc "failed" và vẫn được thử lại
   * như mọi thất bại khác. Thiếu trường này = thất bại thường.
   */
  timedOut?: boolean;
  /**
   * Mức cách ly mức hệ điều hành worker đã áp cho lần chạy này, kèm câu
   * ghi chú đầy đủ (cùng câu được nối vào cuối đầu ra của việc). Nhân
   * dùng trường này để ghi sự kiện nhật ký riêng (job.isolation) — cả
   * khi mạng bị tắt nhờ cách ly lẫn khi cách ly không khả dụng/đã tắt,
   * để chủ tra sổ là biết mỗi việc đã chạy trong hàng rào nào. Cả
   * worker shell lẫn worker agent đều báo qua trường này khi được lắp
   * bộ bọc. Thiếu trường này = worker không có tầng cách ly (worker
   * giả, hoặc worker thật chạy không lắp bộ bọc) — nhân không ghi sự
   * kiện cách ly.
   */
  isolation?: {
    level: IsolationLevel;
    note: string;
  };
  /**
   * Mô tả LỆNH AGENT đã thực sự chạy cho lần chạy này (tên lệnh + tham
   * số sau khi đã thay chỗ giữ chỗ {prompt}), do worker agent dựng và
   * ĐÃ CHE GIẤU mọi giá trị trông giống bí mật (xem
   * infra/agentWorker.ts). Nhân ghi nó vào nhật ký bằng sự kiện RIÊNG
   * "job.agent" để chủ tra sổ là thấy đúng lệnh bên thứ ba nào đã chạy
   * trong hộp — lệnh agent là mã bên ngoài mà chủ cấu hình tin tưởng,
   * sổ phải nói rõ nó là lệnh gì. Chỉ worker agent trả trường này;
   * worker khác vắng mặt thì nhân không ghi sự kiện.
   */
  agentCommand?: string;
}

/**
 * ĐẦU VÀO PHỤ của một lần chạy mà nhân truyền kèm hồ sơ việc (tuỳ
 * chọn — vắng mặt là lần chạy thường như trước cải tiến 27). Hiện
 * chỉ có một kênh: STDIN. Nhân dùng kênh này cho BƯỚC KIỂM CHỨNG
 * (cải tiến 27): lệnh kiểm chứng của một việc nhận ĐẦU RA THÔ của
 * lần chạy việc qua stdin, để nó phán quyết trên đúng thứ việc vừa
 * làm ra mà không cần OS ghi thêm file trung gian nào. Chỉ worker
 * shell tôn trọng trường này (nó là bộ chạy lệnh kiểm chứng ở điểm
 * lắp ráp); worker agent và các worker giả bỏ qua — hợp đồng cổng
 * cho phép cài đặt khai ít tham số hơn.
 */
export interface WorkerRunInput {
  /** Văn bản đưa vào stdin của tiến trình chạy; không có = stdin như cũ (kế thừa/đóng theo từng worker). */
  stdinText?: string;
}

/** Bộ chạy worker: thực thi đúng một việc và trả kết quả, không tự quyết định. */
export interface WorkerRunner {
  run(job: Job, input?: WorkerRunInput): Promise<WorkerResult>;
}

/**
 * Bộ kiểm kê SẢN PHẨM ĐẦU RA: liệt kê các file trong thư mục riêng của
 * một việc (tên, đường dẫn đầy đủ, kích thước, mã băm, thời điểm sửa).
 * Nhân chỉ gọi cổng này cho việc vừa chuyển sang "done" — việc chưa xong
 * không được kiểm kê. Thư mục chưa tồn tại (việc không ghi file nào, hoặc
 * loại việc không có thư mục riêng) thì trả danh sách rỗng, không lỗi.
 */
export interface ArtifactInventory {
  inventory(jobId: string): Promise<JobArtifact[]>;
}

/**
 * Bộ sổ sách WORKTREE: tính BẢNG KÊ THAY ĐỔI của bản sao worktree của
 * một lần chạy so với thư mục nguồn, chụp nội dung các tệp thêm/sửa
 * vào khu bản chụp của việc, và dọn bản sao. Nhân gọi các việc
 * này NGAY khi một lần chạy của việc worktree kết thúc — bất kể
 * "done" hay "failed" (việc hỏng vẫn phải có bảng kê để xem nó đã
 * đổi gì) — theo thứ tự diff → capture → cleanup. Bản sao tự nó do cổng môi trường (infra)
 * tạo lúc worker bắt đầu chạy; cổng này chỉ lo phần sổ sách sau chạy
 * và việc dọn, theo đúng vị trí của bộ kiểm kê sản phẩm đầu ra.
 * `attempt` là số lần đã thử LẠI của việc ở lần chạy vừa xong (0 =
 * lần chạy đầu) — bản sao của mỗi lần thử là một cây riêng, đặt tên
 * theo id việc + số này (quy ước ở infra/fileWorktree.ts).
 */
export interface WorktreeInventory {
  /**
   * Bảng kê thay đổi của bản sao lần chạy này so với nguồn. Bản sao
   * không tồn tại (lần chạy không qua cổng môi trường có worktree,
   * hoặc bản sao đã bị dọn) thì trả danh sách rỗng, không lỗi.
   */
  diff(job: Job, attempt: number): Promise<WorktreeChange[]>;
  /**
   * Chụp NỘI DUNG của các tệp "added"/"modified" trong bảng kê vào
   * KHU BẢN CHỤP của việc — nhân gọi NGAY sau diff và TRƯỚC cleanup,
   * vì bản sao bị dọn ngay sau đó mà lệnh gộp về sau vẫn cần nội
   * dung để ghi về nguồn. Chỉ chụp file thường KHÔNG vượt ngưỡng
   * băm (đúng các dòng có sha256): tệp quá ngưỡng không có nội dung
   * để chụp — lệnh gộp sẽ báo rõ tệp đó không gộp được; liên kết
   * mềm không cần chụp (đích đã ghi ngay trong dòng bảng kê). Bản
   * chụp của lần chạy trước bị thay trọn bởi lần chạy này, khớp
   * với việc hồ sơ việc chỉ giữ bảng kê của lần gần nhất.
   */
  capture(
    job: Job,
    attempt: number,
    changes: WorktreeChange[],
  ): Promise<void>;
  /** Dọn bản sao của lần chạy này; chưa từng có bản sao thì không làm gì. */
  cleanup(job: Job, attempt: number): Promise<void>;
}

/**
 * Tình trạng của MỘT dòng bảng kê khi xét gộp về nguồn (kế hoạch gộp
 * của cổng WorktreeApplier):
 * - "ready": nguồn còn nguyên trạng ở đường này và nội dung cần ghi
 *   đã có sẵn (bản chụp / đích liên kết) — gộp được.
 * - "conflict": nguồn ĐÃ KHÁC so với lúc việc chạy (băm/đích lệch,
 *   tệp sửa/xoá đã biến mất, tệp thêm đã xuất hiện ở nguồn...) —
 *   gộp sẽ đè lên thay đổi không phải của việc.
 * - "unavailable": không gộp được vì thiếu căn cứ/nội dung: bảng kê
 *   cũ không có băm phía nguồn để kiểm chứng, tệp quá ngưỡng băm
 *   không có bản chụp nội dung, bản chụp thiếu hoặc lệch băm...
 * Cả "conflict" lẫn "unavailable" đều CHẶN việc gộp toàn bộ
 * (all-or-nothing): một dòng không gộp được là không dòng nào được
 * gộp, nguồn giữ nguyên.
 */
export type WorktreeApplyEntryStatus = "ready" | "conflict" | "unavailable";

/** Một dòng của KẾ HOẠCH GỘP: dòng bảng kê + kết luận kiểm chứng kèm lý do khi không "ready". */
export interface WorktreeApplyEntry {
  change: WorktreeChange;
  status: WorktreeApplyEntryStatus;
  /** Lý do không gộp được (khi status khác "ready"); null khi sẵn sàng. */
  reason: string | null;
}

/** Kết quả một lần gộp THẬT (đã ghi xuống nguồn): số mục theo từng loại thao tác. */
export interface WorktreeApplyResult {
  /** Số tệp thường đã ghi về nguồn (thêm + sửa). */
  written: number;
  /** Số liên kết mềm đã tạo/tạo lại ở nguồn. */
  symlinks: number;
  /** Số mục đã xoá khỏi nguồn theo bảng kê. */
  deleted: number;
}

/**
 * Bộ GỘP WORKTREE VỀ NGUỒN — nửa thực thi của lệnh `apply-worktree`
 * do CHỦ gọi (OS không bao giờ tự gộp). Hai bước tách bạch:
 * - plan(): KIỂM CHỨNG toàn bộ bảng kê của lần chạy gần nhất so với
 *   nguồn HIỆN TẠI — mỗi tệp sửa/xoá phải còn nguyên trạng (băm
 *   phía nguồn trong bảng kê khớp băm hiện tại; liên kết mềm khớp
 *   đích), mỗi tệp thêm phải chưa xuất hiện ở nguồn, và nội dung
 *   cần ghi (bản chụp) phải còn đó và khớp băm. Chỉ đọc, không ghi.
 * - apply(): tự chạy lại đúng kiểm chứng đó rồi mới ghi — bất kỳ
 *   dòng nào không "ready" là ném lỗi liệt kê các dòng chặn, KHÔNG
 *   ghi gì cả (all-or-nothing). Ghi gồm: tạo thư mục cha còn thiếu,
 *   ghi tệp thêm/sửa từ bản chụp, tạo lại liên kết mềm, xoá tệp
 *   theo kê. Đích gộp là thư mục nguồn trong hồ sơ việc; mọi đường
 *   dẫn trong bảng kê đều bị kiểm tra nằm TRONG cây nguồn (chống
 *   tràn đường dẫn từ hồ sơ bị sửa tay).
 *
 * GỘP CHỌN LỌC (cải tiến 35): cả hai bước nhận thêm `onlyPaths` —
 * danh sách đường dẫn tương đối trong bảng kê mà chủ chọn gộp
 * (nhân đã kiểm dạng + đối chiếu bảng kê trước khi gọi; bộ gộp
 * kiểm lại lần nữa và ném lỗi nếu có đường lạ). Khi có danh sách:
 * chỉ các dòng có đường thuộc danh sách mới được lập kế hoạch/ghi,
 * và kiểm chứng xung đột HÌNH HỌC (thư mục cha đang là tệp, thư
 * mục ở đích còn lá lạ) cũng chỉ tính trên các dòng xoá ĐƯỢC CHỌN
 * — vì các dòng xoá không được chọn sẽ không xảy ra trong lần gộp
 * này. Vắng `onlyPaths` = gộp toàn bộ bảng kê như trước.
 */
export interface WorktreeApplier {
  plan(job: Job, onlyPaths?: readonly string[]): Promise<WorktreeApplyEntry[]>;
  apply(job: Job, onlyPaths?: readonly string[]): Promise<WorktreeApplyResult>;
}

export interface Clock {
  nowIso(): string;
}

export interface IdGen {
  next(): string;
}

/** Cổng ngủ — để test thay đồng hồ giả, không ai dùng setTimeout trực tiếp. */
export interface Sleeper {
  sleep(ms: number): Promise<void>;
}
