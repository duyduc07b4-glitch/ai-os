// "Việc" (job) — đơn vị công việc mà AI OS điều phối, tương đương một
// tiến trình trong hệ điều hành thường. Mọi thay đổi trạng thái đều đi qua
// hàm transition() để không trạng thái nào bị nhảy tắt trái luật.

import { nextCronOccurrence, parseCronExpression } from "./cron.js";
import {
  formatDailyTime,
  nextDailyOccurrence,
  nextMonthlyOccurrence,
  nextWeeklyOccurrence,
  parseDailyTime,
} from "./wallclock.js";

export type JobStatus = "queued" | "running" | "done" | "failed" | "blocked";

export type JobKind = "shell" | "mock" | "agent";

/**
 * Một SẢN PHẨM ĐẦU RA của việc: file việc để lại trong thư mục riêng của
 * nó (hộp cát <jobId>/) khi chạy xong. Nhân kiểm kê các file này ngay khi
 * việc chuyển sang "done" và lưu danh sách vào hồ sơ việc, để việc phụ
 * thuộc hoặc chủ lấy đường dẫn mà dùng tiếp — xem cổng ArtifactInventory.
 */
export interface JobArtifact {
  /** Tên file (chỉ tên, không kèm thư mục). */
  name: string;
  /** Đường dẫn đầy đủ tới file — dùng nguyên đường này để mở/đọc. */
  path: string;
  /** Kích thước theo byte. */
  sizeBytes: number;
  /**
   * Mã băm SHA-256 của nội dung file; null khi file QUÁ LỚN (vượt ngưỡng
   * băm) — khi đó `oversized` là true và file chỉ được kiểm kê, không băm.
   */
  sha256: string | null;
  /** Thời điểm sửa gần nhất (ISO). */
  modifiedAt: string;
  /** true = file vượt ngưỡng băm nên chỉ liệt kê kèm ghi chú "quá lớn". */
  oversized: boolean;
}

/** Loại thay đổi của một tệp trong BẢNG KÊ WORKTREE (xem Job.worktreeChanges). */
export type WorktreeChangeKind = "added" | "modified" | "deleted";

/**
 * Một dòng trong BẢNG KÊ THAY ĐỔI của bản sao worktree so với thư mục
 * nguồn sau một lần chạy — "kết quả để gộp" của việc worktree: người
 * vận hành xem bảng kê này (lệnh `artifacts <jobId>`) rồi tự quyết
 * gộp hay bỏ. OS KHÔNG BAO GIỜ TỰ gộp: việc gộp chỉ xảy ra khi chủ
 * gọi đích danh lệnh `apply-worktree <jobId>`, sau khi đã kiểm chứng
 * nguồn còn nguyên trạng so với lúc việc chạy (xem các trường băm
 * phía nguồn bên dưới và cổng WorktreeApplier ở ports.ts).
 */
export interface WorktreeChange {
  /** Đường dẫn TƯƠNG ĐỐI trong cây thư mục (dấu tách "/"), ví dụ "src/app.ts". */
  path: string;
  kind: WorktreeChangeKind;
  /**
   * Kích thước (byte): với "added"/"modified" là kích thước ở BẢN SAO,
   * với "deleted" là kích thước tệp đã mất ở NGUỒN; null khi mục là
   * liên kết mềm (không có kích thước nội dung để ghi).
   */
  sizeBytes: number | null;
  /**
   * SHA-256 nội dung ở BẢN SAO — chỉ có với "added"/"modified" là file
   * thường không vượt ngưỡng băm; "deleted", liên kết mềm và file quá
   * lớn (xem `oversized`) thì null. File quá ngưỡng băm được so bằng
   * KÍCH THƯỚC mà thôi (ghi rõ ở README).
   */
  sha256: string | null;
  /**
   * SHA-256 nội dung ở NGUỒN tại thời điểm tính bảng kê — chỉ có với
   * "modified"/"deleted" là file thường không vượt ngưỡng băm. Đây là
   * căn cứ để lệnh gộp (apply-worktree) kiểm chứng nguồn CÒN NGUYÊN
   * TRẠNG so với lúc việc chạy: băm hiện tại của nguồn lệch băm này
   * là XUNG ĐỘT, gộp bị dừng toàn bộ. "added" (nguồn chưa có tệp),
   * liên kết mềm và file quá ngưỡng thì null; bảng kê của các bản
   * ai-os cũ (trước cải tiến 19) cũng null ở các dòng sửa/xoá — lệnh
   * gộp coi đó là "không kiểm chứng được" và từ chối gộp mặc định.
   */
  sourceSha256: string | null;
  /**
   * Đích của LIÊN KẾT MỀM ở BẢN SAO — chỉ có với "added"/"modified" là
   * liên kết mềm: đây là đích lệnh gộp sẽ tạo lại ở nguồn. File thường
   * và dòng "deleted" thì null (nội dung file thường nằm ở bản chụp —
   * xem cổng WorktreeInventory.capture).
   */
  linkTarget: string | null;
  /**
   * Đích của LIÊN KẾT MỀM ở NGUỒN tại thời điểm tính bảng kê — chỉ có
   * với "modified"/"deleted" là liên kết mềm: căn cứ kiểm chứng xung
   * đột cho liên kết mềm, tương đương sourceSha256 của file thường.
   * Các trường hợp còn lại null.
   */
  sourceLinkTarget: string | null;
  /** true = file vượt ngưỡng băm nên chỉ so bằng kích thước, không băm. */
  oversized: boolean;
}

export interface Job {
  id: string;
  title: string;
  kind: JobKind;
  /**
   * Tên HÀNG ĐỢI việc thuộc về (cải tiến 47 — nhiều hàng đợi): đặt
   * qua CLI bằng --queue; việc không nêu hàng đợi thuộc hàng đợi
   * mặc định "default" và hành xử y hệt trước cải tiến này. Mỗi
   * hàng đợi có trần việc chạy mỗi chu kỳ + ngân sách riêng trong
   * cấu hình (khoá "queues" — xem domain/policy.ts), trần toàn
   * cục vẫn là trần trên cùng. Hàng đợi phải được KHAI BÁO trong
   * cấu hình (trừ "default" luôn có sẵn) — nhân từ chối nạp việc
   * vào hàng đợi chưa khai báo ngay tại cổng nạp, để không việc
   * nào rơi vào hàng đợi không tồn tại và treo không bao giờ chạy.
   * Tên được kiểm dạng ngay tại createJob (xem validateQueueName).
   */
  queue: string;
  /**
   * Lệnh dạng một dòng chữ; cổng chính sách soi chuỗi này trước khi chạy.
   * Với việc loại "agent", trường này chứa PROMPT: cổng vẫn soi như thường,
   * rồi worker agent truyền nguyên văn prompt cho lệnh agent ngoài qua stdin.
   */
  commandLine: string;
  /** Chi phí trừ vào ngân sách của chu kỳ (đơn vị trừu tượng, mặc định 1). */
  cost: number;
  /** Độ ưu tiên: số càng lớn càng được nhận trước; mặc định 0. */
  priority: number;
  /** Số lần tối đa được thử lại sau khi thất bại; mặc định 0 = không thử lại. */
  maxRetries: number;
  /** Số lần đã thử lại tính tới hiện tại (0 = chưa từng thử lại). */
  attempts: number;
  /**
   * Trần thời gian RIÊNG của việc (mili-giây); null = dùng trần mặc định
   * của OS (PolicyConfig.workerTimeoutMs). Khi việc chạy, worker bị giết
   * đúng ở trần hiệu lực này (trần riêng nếu có, không thì trần mặc định);
   * việc bị giết vì quá trần kết thúc "failed" với lý do rõ ràng và sự
   * kiện nhật ký riêng (job.timeout — xem kernel), vẫn hưởng cơ chế thử
   * lại như một thất bại thường.
   */
  timeoutMs: number | null;
  /**
   * Khoảng lặp của việc ĐỊNH KỲ (mili-giây); null = việc một lần.
   * Việc định kỳ chạy xong ("done") sẽ được nhân tự xếp lại vào hàng đợi
   * với `nextRunAt` = lúc hoàn thành + khoảng này (xem kernel). Việc định
   * kỳ "failed" hết lượt thử lại thì dừng hẳn ở "failed" — không xếp lịch.
   */
  everyMs: number | null;
  /**
   * Mốc giờ tường MỘT LẦN (ISO) của việc hẹn theo giờ cụ thể — đặt qua
   * CLI bằng --at; null = việc không hẹn kiểu này. Việc chỉ chạy khi đã
   * tới mốc này (qua `nextRunAt`, luôn bằng chính mốc này trong suốt đời
   * việc); chạy xong là "done" hẳn, KHÔNG tự xếp lịch lại. Mốc nằm
   * trong QUÁ KHỨ lúc nạp thì việc coi như đã tới hẹn: chạy ngay ở chu
   * kỳ đầu tiên (quy tắc đã chọn, ghi ở KIEN-TRUC.md).
   */
  runAt: string | null;
  /**
   * Giờ tường HẰNG NGÀY ("HH:MM", theo múi giờ của tiến trình — xem
   * domain/wallclock.ts) của việc hẹn lặp theo ngày — đặt qua CLI bằng
   * --daily; null = việc không hẹn kiểu này. Chạy xong ("done"), nhân
   * xếp lịch lại sang NGÀY MAI cùng giờ tường (sự kiện
   * job.rescheduled.wallclock); failed hết lượt thử lại thì dừng hẳn,
   * không xếp lịch (sự kiện job.reschedule.skipped) như việc --every.
   */
  dailyAt: string | null;
  /**
   * Thứ trong tuần (0–6, 0 = Chủ nhật) của việc hẹn lặp theo TUẦN — đặt
   * qua CLI bằng --weekly; luôn đi cặp với `weeklyAt` (cả hai cùng null
   * hoặc cùng có). Chạy xong ("done"), nhân xếp lịch lại sang tuần sau
   * cùng thứ + giờ tường (cùng sự kiện job.rescheduled.wallclock như
   * --daily); failed hết lượt thử lại thì dừng hẳn như --daily.
   */
  weeklyDay: number | null;
  /**
   * Giờ tường ("HH:MM", theo múi giờ của tiến trình) của việc hẹn lặp
   * theo TUẦN — nửa còn lại của cặp với `weeklyDay`.
   */
  weeklyAt: string | null;
  /**
   * Ngày trong tháng (1–31) của việc hẹn lặp theo THÁNG — đặt qua CLI
   * bằng --monthly; luôn đi cặp với `monthlyAt`. Tháng nào KHÔNG có
   * ngày này (ngày 31 ở tháng 2) thì BỎ QUA tháng đó hẳn — không chạy
   * bù, không kẹp về ngày cuối tháng (xem domain/wallclock.ts).
   */
  monthlyDay: number | null;
  /**
   * Giờ tường ("HH:MM", theo múi giờ của tiến trình) của việc hẹn lặp
   * theo THÁNG — nửa còn lại của cặp với `monthlyDay`.
   */
  monthlyAt: string | null;
  /**
   * Biểu thức CRON 5 trường ĐÃ CHUẨN HOÁ của việc hẹn lặp theo cron —
   * đặt qua CLI bằng --cron; null = việc không hẹn kiểu này. Ngữ
   * nghĩa đầy đủ ở domain/cron.ts (gồm quy tắc OR kinh điển khi cả
   * ngày-trong-tháng và ngày-trong-tuần cùng bị giới hạn). Chạy xong
   * ("done"), nhân xếp lịch lại sang lần khớp kế tiếp của biểu thức
   * (sự kiện job.rescheduled.wallclock như các lịch tường khác);
   * failed hết lượt thử lại thì dừng hẳn, không xếp lịch.
   */
  cronExpr: string | null;
  /**
   * Thời điểm chạy kế tiếp (ISO); nhân không nhận việc trước thời điểm
   * này — việc ở yên "queued", không tính là lỗi. Với việc một lần
   * không hẹn giờ, trường này luôn null; với việc định kỳ --every mới
   * nạp, nó bằng thời điểm nạp (tới hẹn ngay, chạy ở chu kỳ đầu tiên);
   * với việc --at nó bằng chính mốc đích; với việc --daily nó là lần
   * xuất hiện kế tiếp của giờ hẹn (hôm nay nếu chưa qua, mai nếu đã qua);
   * với việc --weekly/--monthly nó là lần xuất hiện kế tiếp của thứ/ngày
   * hẹn kèm giờ hẹn (tuần/tháng này nếu chưa tới, kỳ sau nếu đã qua —
   * tháng thiếu ngày hẹn thì nhảy sang tháng có ngày đó); với việc
   * --cron nó là lần khớp kế tiếp của biểu thức.
   */
  nextRunAt: string | null;
  /**
   * Phụ thuộc việc: id của các việc phải ở trạng thái "done" thì việc này
   * mới được chạy. Rỗng = không phụ thuộc ai, chạy như việc thường. Nếu một
   * việc phụ thuộc kết thúc "failed"/"blocked" thì việc này bị "blocked"
   * kèm lý do (xem domain/dependencies.ts và bước quét của nhân).
   */
  dependsOn: string[];
  /**
   * Lệnh KIỂM CHỨNG tuỳ chọn (một dòng lệnh shell) — đặt qua CLI bằng
   * --verify; null = việc không có bước kiểm chứng, hành vi y như
   * trước cải tiến 27. Khi một lần chạy kết thúc THÀNH CÔNG mà việc
   * có lệnh này, nhân chạy thêm lệnh kiểm chứng (bộ chạy kiểm chứng
   * riêng — xem KernelDeps.verifyWorker ở domain/kernel.ts): lệnh
   * chạy trong THƯ MỤC RIÊNG của việc (nơi sản phẩm đầu ra của lần
   * chạy nằm) và nhận ĐẦU RA THÔ TOÀN BỘ của lần chạy qua STDIN.
   * Kiểm chứng thoát 0 → lần chạy mới thật là "done"; thoát khác 0
   * hoặc quá trần thời gian → lần chạy tính là "failed" (sự kiện
   * riêng job.verify_failed) và hưởng cơ chế thử lại như thất bại
   * thường — lần thử lại chạy lại CẢ việc lẫn lệnh kiểm chứng. Cổng
   * chính sách soi lệnh này bằng đúng danh sách cấm như commandLine
   * (xem evaluateJob ở domain/policy.ts) TRƯỚC khi việc chạy.
   */
  verifyCommand: string | null;
  /**
   * Kết quả KIỂM CHỨNG của lần chạy GẦN NHẤT (cải tiến 27): true =
   * lần chạy gần nhất có lệnh kiểm chứng và nó đạt (thoát 0); false =
   * có lệnh kiểm chứng và nó TRƯỢT (lần chạy đó vì thế tính là
   * "failed"); null = lần chạy gần nhất không có bước kiểm chứng nào
   * (việc không đặt lệnh kiểm chứng, hoặc lần chạy hỏng trước khi tới
   * bước kiểm chứng, hoặc việc chưa từng chạy). Nhân đặt lại null mỗi
   * khi việc được xếp lại vào hàng đợi (thử lại/xếp lịch/chạy lại tay)
   * cùng kỷ luật với exitCode — dấu này chỉ thuộc về đúng lần chạy
   * gần nhất đã kết thúc.
   */
  verified: boolean | null;
  /**
   * Thư mục NGUỒN của việc WORKTREE (đường dẫn tuyệt đối) — đặt qua
   * CLI bằng --worktree; null = việc thường. Việc có nguồn thì mỗi
   * lần chạy, worker chạy trong một BẢN SAO RIÊNG của thư mục này
   * (kiểu git worktree của Orca: mỗi việc một bản sao, chạy song
   * song không dẫm nhau — xem cổng môi trường ở infra và cổng
   * WorktreeInventory ở ports.ts). Thư mục nguồn KHÔNG BAO GIỜ bị
   * việc ghi vào: thay đổi chỉ nằm ở bản sao, và bản sao bị dọn sau
   * khi nhân tính xong bảng kê thay đổi (trường worktreeChanges).
   */
  worktreeSource: string | null;
  /**
   * BẢNG KÊ THAY ĐỔI của bản sao worktree so với nguồn ở lần chạy
   * GẦN NHẤT: nhân điền ngay khi lần chạy kết thúc — việc "done"
   * lẫn "failed" đều có bảng kê (việc hỏng vẫn phải cho xem nó đã
   * đổi những gì trước khi hỏng). Việc chưa từng chạy, hoặc việc
   * không có worktree, thì luôn rỗng. Việc chạy lại (thử lại/định
   * kỳ) giữ bảng kê của lần gần nhất cho tới khi lần kế tiếp kết
   * thúc và bảng kê được tính lại.
   */
  worktreeChanges: WorktreeChange[];
  /**
   * Thời điểm (ISO) bảng kê worktree của lần chạy gần nhất ĐÃ ĐƯỢC
   * GỘP về thư mục nguồn bằng lệnh `apply-worktree` của chủ; null =
   * chưa gộp (hoặc chưa có bảng kê nào). Nhân đặt lại null mỗi khi
   * một lần chạy mới kết thúc và bảng kê được tính lại — dấu "đã
   * gộp" chỉ thuộc về đúng bảng kê hiện tại, và là hàng rào chống
   * gộp lần hai: apply-worktree từ chối khi trường này đã có.
   */
  worktreeAppliedAt: string | null;
  /**
   * Các ĐƯỜNG trong bảng kê hiện tại ĐÃ được gộp về nguồn bởi
   * những lần gộp CHỌN LỌC (apply-worktree --files, cải tiến 35)
   * trước khi bảng kê được gộp đủ. Gộp chọn lọc không đặt
   * worktreeAppliedAt (bảng kê còn phần chưa gộp), nên hồ sơ
   * phải nhớ phần nào đã gộp: để số thay đổi "bỏ qua" luôn tính
   * trên phần CHƯA gộp, để chọn lại một đường đã gộp là lỗi rõ
   * ràng thay vì xung đột giả (nguồn đã mang đúng thay đổi đó),
   * và để lần gộp phủ nốt phần còn lại hoàn tất bảng kê rồi mới
   * đặt worktreeAppliedAt. Nhân đặt lại [] mỗi khi một lần chạy
   * mới kết thúc và bảng kê được tính lại, cùng lúc
   * worktreeAppliedAt về null — danh sách chỉ thuộc về đúng
   * bảng kê hiện tại.
   */
  worktreeAppliedFiles: string[];
  /**
   * Sản phẩm đầu ra đã kiểm kê: nhân điền danh sách này ngay khi việc
   * chuyển sang "done" (kiểm kê thư mục riêng của việc). Việc chưa "done"
   * thì luôn rỗng — OS không kiểm kê việc chưa chạy xong. Việc định kỳ
   * được xếp lịch lại vẫn giữ danh sách của lần chạy gần nhất, tới khi lần
   * chạy kế tiếp "done" và danh sách được kiểm kê lại.
   */
  artifacts: JobArtifact[];
  status: JobStatus;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  exitCode: number | null;
  output: string;
  /**
   * Đầu ra ĐÃ LỌC dành cho agent (cải tiến 24 — bộ lọc ở
   * domain/outputFilter.ts): nhân tính bản này từ đầu ra THÔ của lần
   * chạy gần nhất ngay khi nó kết thúc, khi công tắc
   * PolicyConfig.outputFilter bật (mặc định bật) — đây là bản một
   * việc agent ở khâu sau nên nhận làm ngữ cảnh, thay cho bản thô dài
   * dòng đốt token. Trường `output` ở trên LUÔN giữ bản thô (cắt 4000
   * ký tự như trước) — lọc không làm mất dữ liệu. Công tắc tắt, hoặc
   * bộ lọc không nén được (fail-open / never-longer), thì trường này
   * BẰNG `output`. Việc chưa từng chạy thì rỗng như `output`.
   */
  agentOutput: string;
  blockedReason: string | null;
}

export interface NewJobInput {
  id: string;
  title: string;
  kind: JobKind;
  commandLine: string;
  cost: number;
  createdAt: string;
  /**
   * Tên HÀNG ĐỢI việc thuộc về (cải tiến 47): vắng = hàng đợi mặc
   * định "default". Có thì createJob kiểm dạng tên ngay tại cổng
   * (xem validateQueueName); việc tên đó có ĐƯỢC KHAI BÁO trong
   * cấu hình hay không là kiểm tra của NHÂN lúc nạp (domain không
   * biết cấu hình) — xem Kernel.enqueue.
   */
  queue?: string;
  priority?: number;
  maxRetries?: number;
  /** Trần thời gian riêng (mili-giây, phải > 0); không có = dùng trần mặc định của OS. */
  timeoutMs?: number;
  /** Id các việc phụ thuộc (phải "done" trước); mặc định không phụ thuộc. */
  dependsOn?: string[];
  /**
   * Lệnh KIỂM CHỨNG tuỳ chọn (một dòng lệnh shell): có (và không rỗng
   * sau khi cắt khoảng trắng) thì mỗi lần chạy thành công của việc
   * được kiểm chứng thêm bằng lệnh này trước khi tính là "done" —
   * xem trường Job.verifyCommand. Chuỗi rỗng/toàn khoảng trắng được
   * chuẩn hoá thành "không có lệnh kiểm chứng" (null).
   */
  verifyCommand?: string;
  /**
   * Thư mục NGUỒN worktree (đường dẫn tuyệt đối) — có thì việc thành
   * việc worktree: mỗi lần chạy làm trong một bản sao riêng của thư
   * mục này. createJob kiểm tra dạng đường dẫn + các gốc bị cấm ở mức
   * chuỗi; tồn tại/là thư mục/trần kích thước do infra kiểm lúc chuẩn
   * bị bản sao (xem validateWorktreeSource bên dưới).
   */
  worktreeSource?: string;
  /** Khoảng lặp (mili-giây, phải > 0) — có thì việc thành việc định kỳ. */
  everyMs?: number;
  /** Mốc giờ tường một lần (ISO) — có thì việc hẹn chạy một lần vào mốc đó. */
  runAt?: string;
  /** Giờ tường hằng ngày "HH:MM" — có thì việc hẹn chạy hằng ngày vào giờ đó. */
  dailyAt?: string;
  /** Thứ trong tuần (0–6, 0 = Chủ nhật) — đi cặp với weeklyAt, có cả hai thì việc hẹn chạy hằng tuần. */
  weeklyDay?: number;
  /** Giờ tường "HH:MM" của lịch hằng tuần — đi cặp với weeklyDay. */
  weeklyAt?: string;
  /** Ngày trong tháng (1–31) — đi cặp với monthlyAt, có cả hai thì việc hẹn chạy hằng tháng. */
  monthlyDay?: number;
  /** Giờ tường "HH:MM" của lịch hằng tháng — đi cặp với monthlyDay. */
  monthlyAt?: string;
  /**
   * Biểu thức CRON 5 trường (ví dụ lịch mỗi 15 phút trong giờ
   * hành chính, Thứ hai–Thứ sáu) — có thì việc hẹn chạy theo lịch
   * cron; createJob đọc + kiểm tra ngay tại cổng (biểu thức sai bị
   * từ chối với lỗi nêu rõ trường/mục sai) và lưu dạng ĐÃ CHUẨN
   * HOÁ vào hồ sơ.
   */
  cronExpr?: string;
  /**
   * Múi giờ dùng để dịch giờ tường (hằng ngày/tuần/tháng) sang mốc ISO
   * (mặc định "UTC"); nhân truyền múi giờ của tiến trình vào đây (xem
   * domain/wallclock.ts về quy tắc chọn múi giờ).
   */
  timeZone?: string;
}

/** Tên hàng đợi MẶC ĐỊNH — hàng đợi duy nhất luôn tồn tại, không cần khai báo trong cấu hình. */
export const DEFAULT_QUEUE_NAME = "default";

/** Độ dài tối đa của một tên hàng đợi (ký tự) — tên là nhãn vận hành ngắn, không phải mô tả. */
export const QUEUE_NAME_MAX_LENGTH = 64;

/**
 * Dạng tên hàng đợi hợp lệ: bắt đầu bằng chữ cái hoặc chữ số, sau
 * đó là chữ cái/chữ số/gạch ngang/gạch dưới. Tên hàng đợi xuất
 * hiện trong dòng lệnh (--queue), trong config.json và trong báo
 * cáo — giữ nó ở bảng chữ ASCII đơn giản để không một bề mặt nào
 * phải xử lý tên có khoảng trắng hay ký tự lạ.
 */
const QUEUE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

/** Tên hàng đợi (ĐÃ cắt khoảng trắng hai đầu) có đúng dạng không — hàm thuần cho cổng cấu hình dùng chung. */
export function isValidQueueName(name: string): boolean {
  return (
    name.length > 0 &&
    name.length <= QUEUE_NAME_MAX_LENGTH &&
    QUEUE_NAME_PATTERN.test(name)
  );
}

/**
 * Kiểm dạng tên HÀNG ĐỢI ở cổng tạo việc (mức thuần chuỗi như
 * validateWorktreeSource): cắt khoảng trắng hai đầu, tên rỗng /
 * quá dài / chứa ký tự ngoài dạng cho phép đều bị từ chối với lỗi
 * rõ ràng. Trả tên ĐÃ CHUẨN HOÁ khi hợp lệ. Tên đúng dạng nhưng
 * CHƯA ĐƯỢC KHAI BÁO trong cấu hình là chuyện khác — nhân kiểm
 * lúc nạp việc (domain không biết cấu hình).
 */
export function validateQueueName(name: string): string {
  const trimmed = name.trim();
  if (trimmed.length === 0) {
    throw new Error(
      "Tên hàng đợi không hợp lệ: tên rỗng — cần một tên như \"batch\" hoặc \"urgent\" (hoặc bỏ --queue để dùng hàng đợi mặc định \"default\").",
    );
  }
  if (trimmed.length > QUEUE_NAME_MAX_LENGTH) {
    throw new Error(
      `Tên hàng đợi quá dài: "${trimmed}" (${trimmed.length} ký tự, tối đa ${QUEUE_NAME_MAX_LENGTH}).`,
    );
  }
  if (!QUEUE_NAME_PATTERN.test(trimmed)) {
    throw new Error(
      `Tên hàng đợi không hợp lệ: "${trimmed}" (chỉ gồm chữ cái/chữ số/gạch ngang/gạch dưới, bắt đầu bằng chữ cái hoặc chữ số — ví dụ "batch", "urgent-2").`,
    );
  }
  return trimmed;
}

/**
 * Các gốc HỆ THỐNG bị cấm làm thư mục nguồn worktree: nguồn bằng hoặc
 * nằm trong một gốc này đều bị từ chối — sao chép cả cây hệ thống vào
 * hộp cát vừa vô nghĩa vừa nguy hiểm (và /proc, /sys, /dev không phải
 * cây file thường để sao được). Thư mục dữ liệu của chính OS và thư
 * mục nhà của người dùng do INFRA cấm thêm lúc chuẩn bị bản sao, vì
 * domain không biết hai đường dẫn đó.
 */
const WORKTREE_FORBIDDEN_ROOTS: readonly string[] = [
  "/etc",
  "/usr",
  "/bin",
  "/sbin",
  "/lib",
  "/lib32",
  "/lib64",
  "/libx32",
  "/proc",
  "/sys",
  "/dev",
  "/boot",
  "/root",
];

/** Chuẩn hoá một đường dẫn POSIX ở mức CHUỖI: gộp "." và "..", bỏ dấu "/" thừa. */
function normalizePosixPath(path: string): string {
  const segments: string[] = [];
  for (const segment of path.split("/")) {
    if (segment === "" || segment === ".") {
      continue;
    }
    if (segment === "..") {
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  return `/${segments.join("/")}`;
}

/**
 * Kiểm tra dạng của thư mục NGUỒN worktree ở mức THUẦN CHUỖI (domain
 * không chạm đĩa): phải là đường dẫn tuyệt đối; không phải gốc "/"
 * hay thư mục cha của mọi nhà (/home); không bằng/nằm trong các gốc
 * hệ thống bị cấm. Trả đường dẫn ĐÃ CHUẨN HOÁ khi hợp lệ; ném lỗi rõ
 * lý do khi không. Tồn tại thật/là thư mục/kích thước là việc của
 * infra lúc chuẩn bị bản sao (cổng môi trường) — ở đây chỉ chặn các
 * nguồn vô nghĩa/nguy hiểm ngay từ cổng nạp việc.
 */
export function validateWorktreeSource(source: string): string {
  const trimmed = source.trim();
  if (trimmed.length === 0 || !trimmed.startsWith("/")) {
    throw new Error(
      `Thư mục nguồn worktree không hợp lệ: "${source}" (cần đường dẫn TUYỆT ĐỐI tới một thư mục, ví dụ /home/ban/du-an).`,
    );
  }
  const normalized = normalizePosixPath(trimmed);
  if (normalized === "/") {
    throw new Error(
      "Thư mục nguồn worktree bị cấm: gốc \"/\" — không sao chép cả cây hệ thống làm bản sao việc.",
    );
  }
  if (normalized === "/home") {
    throw new Error(
      "Thư mục nguồn worktree bị cấm: \"/home\" là thư mục cha của mọi nhà người dùng — hãy trỏ vào đúng thư mục dự án bên trong nhà của bạn.",
    );
  }
  for (const root of WORKTREE_FORBIDDEN_ROOTS) {
    if (normalized === root || normalized.startsWith(`${root}/`)) {
      throw new Error(
        `Thư mục nguồn worktree bị cấm: "${normalized}" nằm trong gốc hệ thống ${root} — chỉ trỏ worktree vào thư mục dự án của bạn.`,
      );
    }
  }
  return normalized;
}

export function createJob(input: NewJobInput): Job {
  // Hàng đợi (cải tiến 47): vắng = hàng đợi mặc định; có thì kiểm
  // dạng tên ngay tại cổng tạo việc như mọi trường hẹn lịch khác.
  const queue =
    input.queue === undefined
      ? DEFAULT_QUEUE_NAME
      : validateQueueName(input.queue);
  const everyMs = input.everyMs ?? null;
  if (everyMs !== null && (!Number.isFinite(everyMs) || everyMs <= 0)) {
    throw new Error(
      `Khoảng lặp không hợp lệ: ${input.everyMs} (cần số mili-giây > 0).`,
    );
  }
  // Lịch giờ tường: chuẩn hoá + kiểm tra dạng ngay tại cổng tạo việc.
  let runAt: string | null = null;
  if (input.runAt !== undefined) {
    const runAtMs = Date.parse(input.runAt);
    if (!Number.isFinite(runAtMs)) {
      throw new Error(
        `Mốc giờ tường không hợp lệ: "${input.runAt}" (cần một thời điểm ISO đọc được, ví dụ 2026-11-29T09:00:00+09:00).`,
      );
    }
    runAt = new Date(runAtMs).toISOString();
  }
  let dailyAt: string | null = null;
  if (input.dailyAt !== undefined) {
    const parsedDaily = parseDailyTime(input.dailyAt);
    if (parsedDaily === null) {
      throw new Error(
        `Giờ tường hằng ngày không hợp lệ: "${input.dailyAt}" (cần dạng HH:MM, 00:00–23:59).`,
      );
    }
    dailyAt = formatDailyTime(parsedDaily);
  }
  // Lịch hằng tuần: thứ và giờ là MỘT cặp — thiếu một trong hai là lỗi,
  // vì "hằng tuần" không có giờ (hoặc không có thứ) không hẹn được gì.
  let weeklyDay: number | null = null;
  let weeklyAt: string | null = null;
  if (input.weeklyDay !== undefined || input.weeklyAt !== undefined) {
    if (input.weeklyDay === undefined || input.weeklyAt === undefined) {
      throw new Error(
        "Lịch hằng tuần cần đủ cả thứ (0–6, 0 = Chủ nhật) và giờ (HH:MM) — đang thiếu một trong hai.",
      );
    }
    if (
      !Number.isInteger(input.weeklyDay) ||
      input.weeklyDay < 0 ||
      input.weeklyDay > 6
    ) {
      throw new Error(
        `Thứ trong tuần không hợp lệ: ${input.weeklyDay} (cần số nguyên 0–6, 0 = Chủ nhật).`,
      );
    }
    const parsedWeekly = parseDailyTime(input.weeklyAt);
    if (parsedWeekly === null) {
      throw new Error(
        `Giờ tường hằng tuần không hợp lệ: "${input.weeklyAt}" (cần dạng HH:MM, 00:00–23:59).`,
      );
    }
    weeklyDay = input.weeklyDay;
    weeklyAt = formatDailyTime(parsedWeekly);
  }
  // Lịch hằng tháng: cùng quy tắc cặp ngày + giờ như lịch hằng tuần.
  let monthlyDay: number | null = null;
  let monthlyAt: string | null = null;
  if (input.monthlyDay !== undefined || input.monthlyAt !== undefined) {
    if (input.monthlyDay === undefined || input.monthlyAt === undefined) {
      throw new Error(
        "Lịch hằng tháng cần đủ cả ngày (1–31) và giờ (HH:MM) — đang thiếu một trong hai.",
      );
    }
    if (
      !Number.isInteger(input.monthlyDay) ||
      input.monthlyDay < 1 ||
      input.monthlyDay > 31
    ) {
      throw new Error(
        `Ngày trong tháng không hợp lệ: ${input.monthlyDay} (cần số nguyên 1–31).`,
      );
    }
    const parsedMonthly = parseDailyTime(input.monthlyAt);
    if (parsedMonthly === null) {
      throw new Error(
        `Giờ tường hằng tháng không hợp lệ: "${input.monthlyAt}" (cần dạng HH:MM, 00:00–23:59).`,
      );
    }
    monthlyDay = input.monthlyDay;
    monthlyAt = formatDailyTime(parsedMonthly);
  }
  // Lịch CRON: đọc + kiểm tra toàn bộ biểu thức ngay tại cổng tạo
  // việc (domain/cron.ts nêu rõ trường/mục sai trong lỗi); hồ sơ lưu
  // dạng ĐÃ CHUẨN HOÁ để hiển thị và tính lần chạy sau nói cùng một
  // biểu thức với người dùng đã gõ.
  let cronExpr: string | null = null;
  if (input.cronExpr !== undefined) {
    cronExpr = parseCronExpression(input.cronExpr).expression;
  }
  // Một việc chỉ mang MỘT kiểu lịch: lặp theo khoảng (--every) và hẹn
  // theo giờ tường (--at/--daily/--weekly/--monthly/--cron) loại trừ
  // nhau — trộn vào một việc thì "lần chạy kế tiếp" không còn một
  // nghĩa duy nhất.
  const scheduleKinds = [
    everyMs !== null ? "--every" : null,
    runAt !== null ? "--at" : null,
    dailyAt !== null ? "--daily" : null,
    weeklyAt !== null ? "--weekly" : null,
    monthlyAt !== null ? "--monthly" : null,
    cronExpr !== null ? "--cron" : null,
  ].filter((kind) => kind !== null);
  if (scheduleKinds.length > 1) {
    throw new Error(
      `Xung đột lịch: một việc chỉ được mang một kiểu lịch, đang nhận ${scheduleKinds.join(" + ")} — bỏ bớt, giữ lại một.`,
    );
  }
  const timeoutMs = input.timeoutMs ?? null;
  if (timeoutMs !== null && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
    throw new Error(
      `Trần thời gian không hợp lệ: ${input.timeoutMs} (cần số mili-giây > 0).`,
    );
  }
  // Nguồn worktree: kiểm tra dạng + gốc cấm ngay tại cổng tạo việc
  // (mức chuỗi thuần); đường dẫn lưu vào hồ sơ là bản ĐÃ CHUẨN HOÁ để
  // mọi lớp sau (bản sao, bảng kê, hiển thị) nói cùng một đường dẫn.
  const worktreeSource =
    input.worktreeSource !== undefined
      ? validateWorktreeSource(input.worktreeSource)
      : null;
  // Lần chạy đầu tiên của mỗi kiểu lịch: --every là tới hẹn ngay;
  // --at là chính mốc đích (quá khứ cũng giữ nguyên — việc được coi là
  // đã tới hẹn và chạy ở chu kỳ đầu tiên); --daily/--weekly/--monthly
  // là lần xuất hiện kế tiếp của lịch hẹn theo múi giờ của tiến trình;
  // --cron là lần khớp kế tiếp của biểu thức theo cùng múi giờ đó.
  const timeZone = input.timeZone ?? "UTC";
  const firstRunAt =
    everyMs !== null
      ? input.createdAt
      : runAt !== null
        ? runAt
        : dailyAt !== null
          ? nextDailyOccurrence(input.createdAt, dailyAt, timeZone)
          : weeklyDay !== null && weeklyAt !== null
            ? nextWeeklyOccurrence(
                input.createdAt,
                weeklyDay,
                weeklyAt,
                timeZone,
              )
            : monthlyDay !== null && monthlyAt !== null
              ? nextMonthlyOccurrence(
                  input.createdAt,
                  monthlyDay,
                  monthlyAt,
                  timeZone,
                )
              : cronExpr !== null
                ? nextCronOccurrence(input.createdAt, cronExpr, timeZone)
                : null;
  // Lệnh kiểm chứng: chuẩn hoá ngay tại cổng tạo việc — cắt khoảng
  // trắng hai đầu; rỗng sau khi cắt = không có lệnh kiểm chứng (null),
  // để mọi lớp sau chỉ phải xét null hay không.
  const verifyCommandRaw = input.verifyCommand?.trim();
  const verifyCommand =
    verifyCommandRaw !== undefined && verifyCommandRaw.length > 0
      ? verifyCommandRaw
      : null;
  return {
    id: input.id,
    title: input.title,
    kind: input.kind,
    queue,
    commandLine: input.commandLine,
    verifyCommand,
    verified: null,
    cost: input.cost,
    priority: input.priority ?? 0,
    maxRetries: input.maxRetries ?? 0,
    attempts: 0,
    timeoutMs,
    everyMs,
    runAt,
    dailyAt,
    weeklyDay,
    weeklyAt,
    monthlyDay,
    monthlyAt,
    cronExpr,
    nextRunAt: firstRunAt,
    // Khử trùng lặp ngay tại đây để invariant "mỗi phụ thuộc chỉ liệt kê
    // một lần" giữ ở mọi đường tạo việc.
    dependsOn: [...new Set(input.dependsOn ?? [])],
    worktreeSource,
    worktreeChanges: [],
    worktreeAppliedAt: null,
    worktreeAppliedFiles: [],
    artifacts: [],
    status: "queued",
    createdAt: input.createdAt,
    startedAt: null,
    finishedAt: null,
    exitCode: null,
    output: "",
    agentOutput: "",
    blockedReason: null,
  };
}

/**
 * Viết một trần thời gian (mili-giây) thành nhãn giây gọn cho thông báo:
 * 1000 → "1 giây", 5000 → "5 giây", 150 → "0.15 giây". Mọi lớp (nhân,
 * worker, CLI) dùng chung hàm này để lý do "quá thời gian cho phép" luôn
 * viết một kiểu duy nhất.
 */
export function formatTimeoutSeconds(timeoutMs: number): string {
  const seconds = timeoutMs / 1000;
  const text = Number.isInteger(seconds)
    ? String(seconds)
    : String(Number(seconds.toFixed(3)));
  return `${text} giây`;
}

/** Bảng chuyển trạng thái hợp lệ — trái bảng này là lỗi lập trình, phải ném lỗi. */
const ALLOWED: Record<JobStatus, JobStatus[]> = {
  queued: ["running", "blocked"],
  running: ["done", "failed"],
  // Việc có lịch chạy lại (--every theo khoảng, hoặc lịch giờ tường
  // --daily/--weekly/--monthly/--cron) chạy xong được nhân xếp lại vào hàng
  // đợi cho lần chạy kế tiếp (kèm nextRunAt mới) — đây là đường "done"
  // duy nhất không phải trạng thái cuối, và chỉ nhân mới được đi đường này.
  done: ["queued"],
  // Việc thất bại còn lượt thử lại được xếp lại vào hàng đợi (do nhân quyết,
  // dựa trên attempts < maxRetries); hết lượt thì "failed" là trạng thái cuối.
  failed: ["queued"],
  blocked: [],
};

export function canTransition(from: JobStatus, to: JobStatus): boolean {
  return ALLOWED[from].includes(to);
}

export function transition(
  job: Job,
  to: JobStatus,
  patch: Partial<Job> = {},
): Job {
  if (!canTransition(job.status, to)) {
    throw new Error(
      `Chuyển trạng thái trái luật: ${job.status} -> ${to} (việc ${job.id})`,
    );
  }
  return { ...job, ...patch, status: to };
}

/** Đếm số việc theo từng trạng thái — nguyên liệu cho báo cáo trạng thái. */
export function summarize(jobs: Job[]): Record<JobStatus, number> {
  const counts: Record<JobStatus, number> = {
    queued: 0,
    running: 0,
    done: 0,
    failed: 0,
    blocked: 0,
  };
  for (const job of jobs) {
    counts[job.status] += 1;
  }
  return counts;
}

/**
 * Đếm số việc theo từng trạng thái NHÓM THEO HÀNG ĐỢI (cải tiến
 * 47) — nguyên liệu cho thống kê theo hàng đợi của báo cáo trạng
 * thái. Chỉ hàng đợi nào có ít nhất một việc mới có mục; nơi gọi
 * tự bổ sung các hàng đợi đã khai báo trong cấu hình mà chưa có
 * việc nào nếu muốn hiện cả chúng.
 */
export function summarizeByQueue(
  jobs: Job[],
): Record<string, Record<JobStatus, number>> {
  const byQueue: Record<string, Record<JobStatus, number>> = {};
  for (const job of jobs) {
    let counts = byQueue[job.queue];
    if (counts === undefined) {
      counts = { queued: 0, running: 0, done: 0, failed: 0, blocked: 0 };
      byQueue[job.queue] = counts;
    }
    counts[job.status] += 1;
  }
  return byQueue;
}
