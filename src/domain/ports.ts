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

/** Trí nhớ của OS: nhật ký chỉ-ghi-thêm (append-only), không sửa không xoá. */
export interface Journal {
  append(entry: JournalEntry): Promise<void>;
  recent(limit: number): Promise<JournalEntry[]>;
  /** Toàn bộ nhật ký theo thứ tự ghi — phục vụ kiểm chứng chuỗi băm. */
  all(): Promise<JournalEntry[]>;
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
 */
export type IsolationLevel =
  | "jail+pid"
  | "jail"
  | "namespaces"
  | "network"
  | "none"
  | "off";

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

export interface WorkerResult {
  ok: boolean;
  exitCode: number | null;
  output: string;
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
}

/** Bộ chạy worker: thực thi đúng một việc và trả kết quả, không tự quyết định. */
export interface WorkerRunner {
  run(job: Job): Promise<WorkerResult>;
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
 * một lần chạy so với thư mục nguồn, và dọn bản sao. Nhân gọi hai việc
 * này NGAY khi một lần chạy của việc worktree kết thúc — bất kể
 * "done" hay "failed" (việc hỏng vẫn phải có bảng kê để xem nó đã
 * đổi gì) — rồi mới dọn. Bản sao tự nó do cổng môi trường (infra)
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
  /** Dọn bản sao của lần chạy này; chưa từng có bản sao thì không làm gì. */
  cleanup(job: Job, attempt: number): Promise<void>;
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
