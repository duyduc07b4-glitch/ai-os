// Lớp ui: giao diện dòng lệnh của AI OS.
// Ui chỉ nói chuyện với domain (nhân + cổng + bộ dựng báo cáo) —
// không chạm thẳng vào infra; điểm lắp ráp (main.ts) nối dây.
import { resolve } from "node:path";
import { parseCronExpression } from "../domain/cron.js";
import {
  DEFAULT_QUEUE_NAME,
  formatTimeoutSeconds,
  type JobKind,
} from "../domain/job.js";
import { verifyChain } from "../domain/journalChain.js";
import { memoryEntryId } from "../domain/memory.js";
import {
  formatWeekday,
  parseDailyTime,
  parseWeekday,
} from "../domain/wallclock.js";
import type { Kernel } from "../domain/kernel.js";
import type { Hasher, Journal } from "../domain/ports.js";
import type { PolicyConfig } from "../domain/policy.js";
import { buildStatusReport } from "../domain/report.js";
import {
  computeRunStats,
  formatBytes,
  formatDurationMs,
} from "../domain/stats.js";
import {
  spanDurationMs,
  summarizeTraceUsage,
} from "../domain/tracing.js";
import type { MemoryEntry, TraceSpan } from "../domain/ports.js";
import { startDashboardServer } from "./dashboard.js";
import { isVersionRequest, versionLine } from "./version.js";

export interface CliDeps {
  kernel: Kernel;
  journal: Journal;
  hasher: Hasher;
  config: PolicyConfig;
  isStopped(): Promise<boolean>;
  engageStop(): Promise<void>;
  releaseStop(): Promise<void>;
  /**
   * Token xác thực của bảng điều khiển web, điểm lắp ráp đã phân giải
   * sẵn (biến môi trường AI_OS_DASHBOARD_TOKEN thắng trường
   * "dashboardToken" trong file cấu hình). null = chưa cấu hình ở đâu
   * cả — lệnh dashboard từ chối khởi động, không chạy mở.
   */
  dashboardToken: string | null;
}

const HELP = `AI OS v0.8 — hệ điều hành cho đội agent tự hành

Cách dùng: ai-os [--data <thư-mục>] <lệnh> [tuỳ chọn]

Lệnh:
  add --title "<tên>" --kind shell|mock --cmd "<dòng lệnh>" [--cost <n>]
      [--priority <n>] [--retries <n>] [--timeout <giây>]
      [--after <jobId>]... [--every <khoảng> | --at <thời điểm> | --daily <HH:MM>
      | --weekly <thứ> <HH:MM> | --monthly <ngày> <HH:MM> | --cron "<biểu thức>"]
      [--worktree <thư-mục-nguồn>] [--verify "<lệnh kiểm chứng>"] [--queue <tên>]
                                  Thêm một việc vào hàng đợi (priority càng
                                  lớn càng chạy trước; retries = số lần thử
                                  lại tối đa khi thất bại; --timeout <giây> =
                                  trần thời gian RIÊNG của việc: worker bị
                                  giết đúng ở trần này thay cho trần mặc
                                  định của OS, việc failed với lý do rõ
                                  "quá thời gian cho phép <n> giây" và sự
                                  kiện nhật ký riêng job.timeout, vẫn được
                                  thử lại như failed thường; không đặt thì
                                  dùng trần mặc định của OS; --after <jobId> có
                                  thể lặp lại: việc chỉ chạy khi MỌI việc
                                  phụ thuộc đã done — phụ thuộc nào failed/
                                  blocked thì việc này bị blocked kèm lý do;
                                  --every <khoảng> dạng 60s|5m|1h biến việc
                                  thành ĐỊNH KỲ: chạy xong (done) thì tự xếp
                                  lại hàng đợi, lần chạy kế tiếp = lúc hoàn
                                  thành + khoảng; chưa tới hẹn thì ở yên
                                  queued; failed hết lượt thử lại thì dừng
                                  hẳn ở failed, không xếp lịch lại.
                                  CÁC KIỂU LỊCH loại trừ nhau — một việc chỉ
                                  mang một kiểu: --at <thời điểm ISO> hẹn
                                  chạy MỘT LẦN vào mốc giờ tường đó (ví dụ
                                  2026-11-29T09:00:00+09:00; không ghi múi
                                  giờ thì hiểu theo giờ địa phương của tiến
                                  trình; mốc ở QUÁ KHỨ = tới hẹn ngay, chạy
                                  ở chu kỳ đầu tiên; chạy xong là done hẳn);
                                  --daily <HH:MM> hẹn chạy HẰNG NGÀY vào
                                  giờ tường đó theo múi giờ của tiến trình
                                  (biến TZ nếu có, không thì giờ hệ thống):
                                  chạy xong thì tự xếp lịch sang ngày mai
                                  cùng giờ (sự kiện job.rescheduled.wallclock);
                                  failed hết lượt thử lại thì dừng hẳn như
                                  --every. --weekly <thứ> <HH:MM> hẹn chạy
                                  HẰNG TUẦN vào thứ đó: <thứ> viết dạng chữ
                                  mon|tue|wed|thu|fri|sat|sun hoặc dạng số
                                  0–6 với 0 = Chủ nhật, 1 = Thứ hai, …,
                                  6 = Thứ bảy; chạy xong thì tự xếp lịch
                                  sang tuần sau cùng thứ + giờ (cùng sự
                                  kiện job.rescheduled.wallclock).
                                  --monthly <ngày> <HH:MM> hẹn chạy HẰNG
                                  THÁNG vào ngày đó (1–31): tháng nào
                                  KHÔNG có ngày hẹn (ví dụ ngày 31 ở tháng
                                  2) thì BỎ QUA tháng đó — không chạy bù,
                                  không kẹp về ngày cuối tháng; chạy xong
                                  thì tự xếp lịch sang lần ngày hẹn kế
                                  tiếp (cùng sự kiện trên).
                                  --cron "<biểu thức>" hẹn chạy theo
                                  biểu thức CRON 5 trường chuẩn (phút
                                  giờ ngày-trong-tháng tháng ngày-trong-
                                  tuần, ví dụ "*/15 9-17 * * 1-5" = mỗi
                                  15 phút từ 9h tới 17h, Thứ hai–Thứ sáu)
                                  theo múi giờ của tiến trình: hỗ trợ *,
                                  khoảng a-b, danh sách a,b,c, bước /n và
                                  tên viết tắt tháng/thứ (jan, mon…);
                                  0 và 7 đều là Chủ nhật. CHÚ Ý quy tắc
                                  OR kinh điển: khi CẢ ngày-trong-tháng
                                  VÀ ngày-trong-tuần cùng bị giới hạn,
                                  việc chạy khi MỘT TRONG HAI khớp.
                                  Không có trường giây, không nhận
                                  macro @daily…; biểu thức sai bị từ
                                  chối ngay lúc thêm việc, lỗi nêu rõ
                                  trường/mục sai. Chạy xong thì tự xếp
                                  lịch sang lần khớp kế tiếp (cùng sự
                                  kiện job.rescheduled.wallclock); failed
                                  hết lượt thử lại thì dừng hẳn như các
                                  lịch khác.
                                  --queue <tên> đặt việc vào HÀNG ĐỢI có
                                  tên đó (không đặt = hàng đợi mặc định
                                  "default", hành vi như trước). Mỗi hàng
                                  đợi có TRẦN RIÊNG mỗi chu kỳ (số việc +
                                  ngân sách) khai trong config.json ở khoá
                                  "queues"; trần toàn cục của OS vẫn là
                                  trần trên cùng cho tổng mọi hàng đợi.
                                  Việc được chọn theo VÒNG TRÒN giữa các
                                  hàng đợi còn chỗ (mỗi vòng mỗi hàng đợi
                                  tối đa một việc) — một hàng đợi đông
                                  việc không chết đói các hàng đợi khác;
                                  trong từng hàng đợi, ưu tiên vẫn quyết
                                  định thứ tự. Hàng đợi có tên phải được
                                  khai báo trước trong cấu hình — nạp
                                  việc vào hàng đợi chưa khai báo bị từ
                                  chối ngay kèm danh sách hàng đợi đang có.
                                  --worktree <thư-mục-nguồn> biến việc thành
                                  việc WORKTREE (kiểu git worktree): mỗi lần
                                  chạy, OS sao chép thư mục nguồn thành một
                                  BẢN SAO RIÊNG và worker làm việc trong
                                  bản sao đó — thư mục nguồn KHÔNG bao giờ
                                  bị ghi, nhiều việc cùng một nguồn chạy
                                  song song không dẫm nhau. Lần chạy kết
                                  thúc (done hay failed) OS tính BẢNG KÊ
                                  THAY ĐỔI của bản sao so với nguồn (thêm/
                                  sửa/xoá + SHA-256), lưu vào hồ sơ việc
                                  (xem bằng lệnh artifacts) rồi DỌN bản
                                  sao; mỗi lần thử lại là một bản sao SẠCH
                                  từ nguồn. OS KHÔNG TỰ gộp về nguồn —
                                  gộp chỉ xảy ra khi chủ gọi lệnh
                                  apply-worktree (xem dưới). Nguồn quá
                                  200MB, không tồn tại, hoặc là thư mục hệ
                                  thống/thư mục dữ liệu của OS/thư mục nhà
                                  thì việc bị từ chối rõ ràng.
                                  --verify "<lệnh kiểm chứng>" đặt BƯỚC
                                  KIỂM CHỨNG cho việc: mỗi lần chạy THÀNH
                                  CÔNG, OS chạy thêm lệnh này trong thư
                                  mục riêng của việc (đầu ra của việc
                                  được đưa qua stdin của lệnh kiểm
                                  chứng); lệnh thoát 0 mới tính là done,
                                  thoát khác 0 hoặc quá trần thời gian
                                  thì lần chạy tính là FAILED (sự kiện
                                  job.verify_failed) và được thử lại như
                                  thất bại thường — lần thử lại chạy lại
                                  cả việc lẫn lệnh kiểm chứng. Cổng chính
                                  sách soi lệnh kiểm chứng bằng đúng danh
                                  sách cấm như dòng lệnh chính
  add --title "<tên>" --kind agent --prompt "<prompt>" [các tuỳ chọn như trên]
                                  Việc agent: prompt được truyền qua stdin cho
                                  lệnh agent ngoài đã cấu hình trong config.json
                                  (mục "agentWorker": { "command", "args" })
  list                            Liệt kê mọi việc và trạng thái (việc done
                                  kèm số lượng sản phẩm đầu ra đã kiểm kê)
  artifacts <jobId>               Liệt kê SẢN PHẨM ĐẦU RA của một việc done:
                                  tên file, đường dẫn đầy đủ, kích thước, mã
                                  băm SHA-256, thời điểm sửa — để việc phụ
                                  thuộc hoặc người dùng lấy đường dẫn dùng
                                  tiếp. File quá lớn (> 100MB) chỉ được liệt
                                  kê kèm ghi chú "quá lớn", không có mã băm.
                                  Với việc WORKTREE, lệnh này in thêm BẢNG
                                  KÊ THAY ĐỔI của bản sao so với thư mục
                                  nguồn ở lần chạy gần nhất (thêm/sửa/xoá
                                  + SHA-256 của tệp thêm/sửa) — kể cả khi
                                  việc failed, vì bảng kê là căn cứ để chủ
                                  quyết gộp hay bỏ
  apply-worktree <jobId> [--dry-run] [--files <đường1,đường2,...>]
                                  GỘP bảng kê worktree của lần chạy gần
                                  nhất về thư mục nguồn — lệnh của chủ,
                                  OS không bao giờ tự gộp. Trước khi ghi,
                                  OS KIỂM CHỨNG nguồn còn nguyên trạng so
                                  với lúc việc chạy (mỗi tệp sửa/xoá phải
                                  khớp băm phía nguồn đã ghi trong bảng
                                  kê; tệp thêm phải chưa xuất hiện ở
                                  nguồn; nội dung sẽ ghi lấy từ bản chụp
                                  lúc tính kê và phải khớp băm phía bản
                                  sao). Một dòng lệch là XUNG ĐỘT: dừng,
                                  liệt kê, KHÔNG gộp gì cả
                                  (all-or-nothing). Tệp vượt ngưỡng băm
                                  (100MB) không có bản chụp nội dung nên
                                  không gộp được — lệnh báo rõ. Gộp xong
                                  được đánh dấu vào hồ sơ việc (gộp lần
                                  hai bị từ chối) và ghi nhật ký
                                  job.worktree.applied. --dry-run chỉ in
                                  kế hoạch gộp + kết quả kiểm chứng,
                                  không đụng vào nguồn. --files <danh
                                  sách cách nhau bằng dấu phẩy> = GỘP
                                  CHỌN LỌC: chỉ các đường tương đối
                                  được liệt kê mới được kiểm chứng +
                                  gộp (xung đột ở file không chọn
                                  không chặn); phần còn lại giữ
                                  nguyên ở nguồn, bảng kê KHÔNG bị
                                  đánh dấu đã gộp để gộp tiếp sau;
                                  đường tuyệt đối, đường chứa ".."
                                  hay đường không có trong bảng kê
                                  đều bị từ chối và không gộp gì cả
  run [--cycles <n>]              Chạy heartbeat n chu kỳ (mặc định 1)
  serve [--interval <giây>] [--max-cycles <n>]
                                  Chạy nền: heartbeat lặp liên tục, mỗi chu
                                  kỳ nhận cả việc mới nạp vào trong lúc chạy.
                                  Nghỉ <interval> giây giữa các chu kỳ (mặc
                                  định 5); dừng khi đủ <max-cycles> chu kỳ
                                  (mặc định 0 = không giới hạn) hoặc khi công
                                  tắc STOP bật — STOP luôn thắng tuyệt đối
  status [--journal <n>]          Báo cáo: hàng đợi + cổng chính sách + nhật ký gần nhất
  stats                           SỔ CÔNG SỨC tổng hợp từ nhật ký: theo từng
                                  việc — số lần chạy, tổng/trung bình thời
                                  lượng, lần chạy gần nhất, số lần lỗi và
                                  timeout, tổng CPU và đỉnh bộ nhớ (hai số
                                  này chỉ có ở lần chạy đo được qua /proc
                                  trên Linux, không đo được thì hiện "—"
                                  chứ không bịa 0); kèm tổng toàn hệ thống
                                  và tỉ lệ lỗi. Lần chạy thuộc nhật ký cũ
                                  (chưa có số đo) vẫn được đếm vào số lần
                                  chạy và được báo riêng là "chưa có số đo".
                                  Khi file vết (tracing) có span, stats in
                                  thêm mục TOKEN theo việc từ file vết —
                                  chỉ tính các lần chạy worker CÓ báo số
                                  token, và nói rõ độ phủ đó
  memory list                     Liệt kê KHO BỘ NHỚ DỰ ÁN (cải tiến 28):
                                  các mục nhớ do các lần chạy agent trước
                                  để lại và mục chủ thêm tay — chủ đề,
                                  nguồn (id việc hoặc "cli"), thời gian ghi,
                                  nội dung, và ĐỊNH DANH (id) của từng mục
                                  (cải tiến 32: id suy từ chính nội dung
                                  mục, ổn định — không đổi khi mục khác bị
                                  xoá; dùng id này cho memory remove). Kho
                                  do OS quản lý ngoài hộp cát
                                  của việc: việc agent chỉ NHẬN mục liên
                                  quan được tiêm vào prompt và ĐỀ XUẤT mục
                                  mới bằng dòng "AIOS-MEMORY: <chủ đề> |
                                  <nội dung>" trong đầu ra của nó
  memory add "<chủ đề>" "<nội dung>"
                                  Chủ thêm một mục nhớ vào kho (nguồn ghi
                                  là "cli", ghi nhật ký memory.added). Qua
                                  đúng các trần ghi như mục agent đề xuất
                                  (nội dung tối đa 1000 ký tự, chủ đề tối
                                  đa 120 ký tự, kho tối đa 200.000 ký tự,
                                  trùng hệt mục đã có thì từ chối) — vượt
                                  trần là báo lỗi rõ lý do, không ghi
  memory search "<từ khoá>"       Tìm trong kho theo từ khoá (không phân
                                  biệt hoa thường, khớp chuỗi con trong
                                  chủ đề + nội dung). Việc agent TỰ đọc/
                                  ghi kho chỉ khi công tắc "agentMemory":
                                  true trong config.json (mặc định TẮT) —
                                  lệnh memory của chủ lúc nào cũng dùng
                                  được, không lệ thuộc công tắc
  memory remove "<id>"            Chủ XOÁ một mục nhớ khỏi kho theo định
                                  danh (cải tiến 32; id xem ở memory list).
                                  Mục đã xoá không còn được tiêm vào việc
                                  agent nữa; việc xoá ghi nhật ký
                                  memory.removed (id + chủ đề + đoạn đầu
                                  nội dung) nên truy vết được từ sổ có
                                  chuỗi băm. Id không tồn tại là báo lỗi
                                  rõ ràng và kho không đổi. Cũng không lệ
                                  thuộc công tắc agentMemory
  trace <jobId>                   DÒNG THỜI GIAN các lần chạy của một việc,
                                  đọc từ FILE VẾT <data>/traces.jsonl (cải
                                  tiến 29): mỗi lần chạy là một vết gồm
                                  span gốc (việc agent: "invoke_agent";
                                  việc shell/mock: "execute_tool" — tên
                                  theo quy ước ngữ nghĩa GenAI của
                                  OpenTelemetry) và span con cho bước kiểm
                                  chứng khi nó chạy, kèm thời lượng +
                                  trạng thái + tên model/số token CHỈ KHI
                                  worker có báo về. Vết chỉ được GHI khi
                                  công tắc "tracing": true trong
                                  config.json (mặc định TẮT — tắt thì
                                  không có file vết); lệnh trace ĐỌC được
                                  bất kể công tắc. Span không bao giờ
                                  chứa nội dung prompt/đầu ra — chỉ siêu
                                  dữ liệu và độ dài ký tự
  dashboard [--port <n>]          Mở bảng ĐIỀU KHIỂN web tại
                                  http://127.0.0.1:<port> (mặc định 8420): số
                                  việc theo trạng thái, việc gần nhất, nhật ký,
                                  cổng an toàn, kiểm chứng chuỗi băm — và, sau
                                  khi đăng nhập, ĐIỀU KHIỂN được: thêm việc
                                  shell, huỷ việc đang chờ, chạy lại việc đã
                                  lỗi, bấm công tắc STOP (mọi hành động đều
                                  ghi nhật ký riêng dashboard.*). BẮT BUỘC có
                                  token xác thực: biến môi trường
                                  AI_OS_DASHBOARD_TOKEN hoặc trường
                                  "dashboardToken" trong <data>/config.json —
                                  thiếu token thì từ chối khởi động, không
                                  chạy mở. Đăng nhập tại /login (hoặc mở
                                  /?token=<token> lần đầu); mọi POST ghi đều
                                  cần mã CSRF của phiên. Máy chủ chỉ nghe
                                  trên 127.0.0.1 — xem từ xa thì dùng đường
                                  hầm SSH (ssh -L), đừng mở ra mạng
  verify                          Kiểm chứng toàn vẹn nhật ký bằng chuỗi băm:
                                  báo "nguyên vẹn" hoặc chỉ rõ mục đầu tiên
                                  bị sửa/gãy chuỗi (mã thoát 1 nếu gãy)
  stop                            Bật công tắc dừng khẩn cấp (file STOP)
  resume                          Tắt công tắc dừng, OS hoạt động lại
  --version | -v | version        In PHIÊN BẢN của gói rồi thoát 0: đúng
                                  một dòng chứa số phiên bản lấy từ trường
                                  "version" của package.json của chính gói
                                  (nguồn duy nhất — không chép cứng ở đâu
                                  khác). Chạy được ở BẤT KỲ thư mục nào:
                                  điểm khởi động trả lời TRƯỚC khi nạp cấu
                                  hình, nên không cần thư mục dữ liệu tồn
                                  tại hay config.json hợp lệ. Chỉ nhận diện
                                  ở vị trí đối số ĐẦU TIÊN — sau một lệnh
                                  con (vd add --version) nó vẫn là tham số
                                  của lệnh con đó như trước
  help                            Hiện trợ giúp này
`;

export async function runCli(
  argv: string[],
  deps: CliDeps,
  out: (text: string) => void = (text) => {
    process.stdout.write(text);
  },
): Promise<number> {
  try {
    return await dispatchCli(argv, deps, out);
  } catch (err) {
    // Lỗi hạ tầng/tình trạng (thư mục dữ liệu đang bị khoá bởi tiến
    // trình khác, file hàng đợi bị hỏng đã cách ly, nhật ký hỏng ở
    // giữa...) đi ra bằng THÔNG ĐIỆP rõ ràng + mã 1 — không để tiến
    // trình sập với vết ngăn xếp khó đọc. Các lỗi nghiệp vụ mà từng
    // lệnh tự xử lý (thiếu tham số, việc không tồn tại...) vẫn giữ
    // nguyên đường cũ của chúng.
    out(`Lỗi: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
}

async function dispatchCli(
  argv: string[],
  deps: CliDeps,
  out: (text: string) => void,
): Promise<number> {
  // Yêu cầu xem phiên bản (cải tiến 36): nhận diện ở đối số ĐẦU
  // TIÊN và trả lời ngay, không đụng vào nhân/nhật ký/cấu hình —
  // xem phiên bản không bao giờ là việc của OS. Điểm khởi động
  // (main.ts) còn chặn TRƯỚC cả khâu nạp cấu hình để tiến trình
  // thật chạy được ở nơi cấu hình hỏng; nhánh này giữ cùng hành
  // vi cho đường gọi runCli trực tiếp (test, nhúng).
  if (isVersionRequest(argv)) {
    out(versionLine());
    return 0;
  }
  const [command, ...rest] = argv;
  switch (command) {
    case "add":
      return cmdAdd(rest, deps, out);
    case "list":
      return cmdList(deps, out);
    case "artifacts":
      return cmdArtifacts(rest, deps, out);
    case "apply-worktree":
      return cmdApplyWorktree(rest, deps, out);
    case "run":
      return cmdRun(rest, deps, out);
    case "serve":
      return cmdServe(rest, deps, out);
    case "status":
      return cmdStatus(rest, deps, out);
    case "stats":
      return cmdStats(deps, out);
    case "memory":
      return cmdMemory(rest, deps, out);
    case "trace":
      return cmdTrace(rest, deps, out);
    case "dashboard":
      return cmdDashboard(rest, deps, out);
    case "verify":
      return cmdVerify(deps, out);
    case "stop":
      await deps.engageStop();
      out("Đã bật công tắc STOP — OS sẽ không nhận thêm việc nào.\n");
      return 0;
    case "resume":
      await deps.releaseStop();
      out("Đã tắt công tắc STOP — OS hoạt động lại.\n");
      return 0;
    case "help":
    case undefined:
      out(HELP);
      return 0;
    default:
      out(`Không rõ lệnh: ${command}\n\n${HELP}`);
      return 1;
  }
}

function flagValue(args: string[], name: string): string | null {
  const idx = args.indexOf(name);
  if (idx < 0) {
    return null;
  }
  return args[idx + 1] ?? null;
}

/**
 * Đọc khoảng lặp "--every 60s|5m|1h" thành mili-giây.
 * Trả NaN nếu sai dạng — nơi gọi chịu trách nhiệm báo lỗi rõ ràng.
 */
function parseEveryMs(raw: string): number {
  const match = /^(\d+(?:\.\d+)?)(s|m|h)$/.exec(raw.trim());
  if (!match) {
    return Number.NaN;
  }
  const unitMs =
    match[2] === "s" ? 1_000 : match[2] === "m" ? 60_000 : 3_600_000;
  return Math.round(Number(match[1]) * unitMs);
}

/** Viết khoảng lặp (mili-giây) gọn lại dạng 2s|5m|1h để hiển thị. */
function formatEvery(ms: number): string {
  if (ms % 3_600_000 === 0) {
    return `${ms / 3_600_000}h`;
  }
  if (ms % 60_000 === 0) {
    return `${ms / 60_000}m`;
  }
  if (ms % 1_000 === 0) {
    return `${ms / 1_000}s`;
  }
  return `${ms}ms`;
}

/**
 * Hai giá trị đi liền sau một cờ (vd --weekly mon 09:00); null khi cờ
 * không xuất hiện. Thiếu giá trị thì phần thiếu là chuỗi rỗng — khâu
 * kiểm tra hợp lệ phía sau sẽ báo lỗi rõ ràng thay vì nuốt mất.
 */
function flagPair(args: string[], name: string): [string, string] | null {
  const idx = args.indexOf(name);
  if (idx < 0) {
    return null;
  }
  return [args[idx + 1] ?? "", args[idx + 2] ?? ""];
}

/** Mọi giá trị của một cờ lặp lại được (vd --after xuất hiện nhiều lần). */
function flagValues(args: string[], name: string): string[] {
  const values: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === name && args[i + 1] !== undefined) {
      values.push(args[i + 1] as string);
    }
  }
  return values;
}

async function cmdAdd(
  args: string[],
  deps: CliDeps,
  out: (text: string) => void,
): Promise<number> {
  const title = flagValue(args, "--title");
  const kindRaw = flagValue(args, "--kind") ?? "shell";
  // Việc agent mang prompt: nhận qua --prompt (hoặc --cmd như các loại khác).
  const commandLine = flagValue(args, "--cmd") ?? flagValue(args, "--prompt");
  const costRaw = flagValue(args, "--cost");
  if (!title || !commandLine) {
    out(
      'Thiếu tham số: cần --title và --cmd (việc agent: --prompt). Xem "ai-os help".\n',
    );
    return 1;
  }
  if (kindRaw !== "shell" && kindRaw !== "mock" && kindRaw !== "agent") {
    out(`Loại việc không hợp lệ: ${kindRaw} (chỉ shell|mock|agent).\n`);
    return 1;
  }
  const kind: JobKind = kindRaw;
  const cost = costRaw ? Number(costRaw) : undefined;
  const priorityRaw = flagValue(args, "--priority");
  const priority = priorityRaw ? Number(priorityRaw) : undefined;
  const retriesRaw = flagValue(args, "--retries");
  const retries = retriesRaw ? Number(retriesRaw) : undefined;
  const timeoutRaw = flagValue(args, "--timeout");
  let timeoutMs: number | undefined;
  if (timeoutRaw !== null) {
    const timeoutSec = Number(timeoutRaw);
    timeoutMs = Math.round(timeoutSec * 1000);
    if (!Number.isFinite(timeoutSec) || timeoutSec <= 0 || timeoutMs < 1) {
      out(
        `--timeout không hợp lệ: ${timeoutRaw} (cần số giây > 0, ví dụ 30 hoặc 0.5).\n`,
      );
      return 1;
    }
  }
  const after = flagValues(args, "--after");
  const everyRaw = flagValue(args, "--every");
  let everyMs: number | undefined;
  if (everyRaw !== null) {
    everyMs = parseEveryMs(everyRaw);
    if (!Number.isFinite(everyMs) || everyMs <= 0) {
      out(
        `--every không hợp lệ: ${everyRaw} (cần dạng 60s, 5m, 1h — số kèm đơn vị s/m/h và lớn hơn 0).\n`,
      );
      return 1;
    }
  }
  const atRaw = flagValue(args, "--at");
  let runAt: string | undefined;
  if (atRaw !== null) {
    const atMs = Date.parse(atRaw);
    if (!Number.isFinite(atMs)) {
      out(
        `--at không hợp lệ: ${atRaw} (cần một thời điểm ISO đọc được, ví dụ 2026-11-29T09:00:00+09:00).\n`,
      );
      return 1;
    }
    runAt = new Date(atMs).toISOString();
  }
  const dailyRaw = flagValue(args, "--daily");
  let dailyAt: string | undefined;
  if (dailyRaw !== null) {
    if (parseDailyTime(dailyRaw) === null) {
      out(
        `--daily không hợp lệ: ${dailyRaw} (cần dạng HH:MM đúng hai chữ số, 00:00–23:59).\n`,
      );
      return 1;
    }
    dailyAt = dailyRaw.trim();
  }
  const weeklyPair = flagPair(args, "--weekly");
  let weeklyDay: number | undefined;
  let weeklyAt: string | undefined;
  if (weeklyPair !== null) {
    const [dayRaw, timeRaw] = weeklyPair;
    const parsedDay = parseWeekday(dayRaw);
    if (parsedDay === null) {
      out(
        `--weekly không hợp lệ: thứ "${dayRaw}" (cần mon|tue|wed|thu|fri|sat|sun hoặc số 0–6, 0 = Chủ nhật).\n`,
      );
      return 1;
    }
    if (parseDailyTime(timeRaw) === null) {
      out(
        `--weekly không hợp lệ: giờ "${timeRaw}" (cần dạng HH:MM đúng hai chữ số, 00:00–23:59; cách dùng: --weekly <thứ> <HH:MM>).\n`,
      );
      return 1;
    }
    weeklyDay = parsedDay;
    weeklyAt = timeRaw.trim();
  }
  const monthlyPair = flagPair(args, "--monthly");
  let monthlyDay: number | undefined;
  let monthlyAt: string | undefined;
  if (monthlyPair !== null) {
    const [dayRaw, timeRaw] = monthlyPair;
    const parsedDay = Number(dayRaw);
    if (!Number.isInteger(parsedDay) || parsedDay < 1 || parsedDay > 31) {
      out(
        `--monthly không hợp lệ: ngày "${dayRaw}" (cần số nguyên 1–31).\n`,
      );
      return 1;
    }
    if (parseDailyTime(timeRaw) === null) {
      out(
        `--monthly không hợp lệ: giờ "${timeRaw}" (cần dạng HH:MM đúng hai chữ số, 00:00–23:59; cách dùng: --monthly <ngày> <HH:MM>).\n`,
      );
      return 1;
    }
    monthlyDay = parsedDay;
    monthlyAt = timeRaw.trim();
  }
  const cronRaw = flagValue(args, "--cron");
  let cronExpr: string | undefined;
  if (cronRaw !== null) {
    // Kiểm tra biểu thức ngay tại CLI để lỗi hiện rõ tại chỗ gõ lệnh
    // (createJob ở domain cũng đọc lại lần nữa cho mọi đường nạp);
    // giá trị truyền xuống là biểu thức GỐC — domain chuẩn hoá.
    try {
      parseCronExpression(cronRaw);
    } catch (err) {
      out(`${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    }
    cronExpr = cronRaw;
  }
  const worktreeRaw = flagValue(args, "--worktree");
  // Đường nguồn worktree được phân giải thành TUYỆT ĐỐI ngay tại CLI
  // (theo thư mục làm việc của người gọi): hồ sơ việc chỉ lưu đường
  // tuyệt đối đã chuẩn hoá, để bản sao/bảng kê về sau không lệ thuộc
  // vào thư mục chạy của bất kỳ tiến trình nào khác.
  const worktreeSource =
    worktreeRaw !== null ? resolve(worktreeRaw) : undefined;
  // Lệnh kiểm chứng tuỳ chọn (--verify): truyền thẳng xuống nhân;
  // createJob chuẩn hoá chuỗi rỗng thành "không có lệnh kiểm chứng".
  const verifyRaw = flagValue(args, "--verify");
  const verifyCommand = verifyRaw !== null ? verifyRaw : undefined;
  // Hàng đợi có tên tuỳ chọn (--queue, cải tiến 47): truyền thẳng
  // xuống nhân — createJob kiểm dạng tên, nhân kiểm hàng đợi đã
  // được khai báo trong cấu hình chưa; cả hai lỗi đều hiện rõ tại
  // đây qua đường bắt lỗi của lệnh add ở dưới.
  const queueRaw = flagValue(args, "--queue");
  const queue = queueRaw !== null ? queueRaw : undefined;
  // Một việc chỉ mang MỘT kiểu lịch: chặn xung đột ngay tại CLI cho dễ
  // hiểu (createJob ở domain cũng chặn lại lần nữa cho mọi đường nạp).
  const scheduleFlags = [
    everyRaw !== null ? "--every" : null,
    atRaw !== null ? "--at" : null,
    dailyRaw !== null ? "--daily" : null,
    weeklyPair !== null ? "--weekly" : null,
    monthlyPair !== null ? "--monthly" : null,
    cronRaw !== null ? "--cron" : null,
  ].filter((flag) => flag !== null);
  if (scheduleFlags.length > 1) {
    out(
      `Xung đột lịch: một việc chỉ được mang một kiểu lịch, đang nhận ${scheduleFlags.join(" + ")} — bỏ bớt, giữ lại một.\n`,
    );
    return 1;
  }
  try {
    const job = await deps.kernel.enqueue({
      title,
      kind,
      commandLine,
      cost: Number.isFinite(cost) ? cost : undefined,
      priority: Number.isFinite(priority) ? priority : undefined,
      maxRetries: Number.isFinite(retries) ? retries : undefined,
      timeoutMs,
      dependsOn: after.length > 0 ? after : undefined,
      everyMs,
      runAt,
      dailyAt,
      weeklyDay,
      weeklyAt,
      monthlyDay,
      monthlyAt,
      cronExpr,
      worktreeSource,
      verifyCommand,
      queue,
    });
    // Nhắc tên hàng đợi trong thông điệp thành công chỉ khi việc
    // vào hàng đợi có tên (cải tiến 47) — việc ở "default" giữ
    // nguyên dòng thông báo như trước.
    out(
      `Đã thêm việc ${job.id} [${job.status}] ${job.title}${job.queue !== DEFAULT_QUEUE_NAME ? ` (hàng đợi "${job.queue}")` : ""}\n`,
    );
    return 0;
  } catch (err) {
    out(`${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
}

async function cmdVerify(
  deps: CliDeps,
  out: (text: string) => void,
): Promise<number> {
  const entries = await deps.journal.all();
  // Cảnh báo dòng cụt (nếu có) in RIÊNG trước kết luận chuỗi băm:
  // dòng cụt do ghi dở KHÔNG phải gãy chuỗi — hai chuyện khác nhau
  // phải nói hai câu khác nhau, không để người chạy lẫn lộn.
  const warning = deps.journal.readWarning?.() ?? null;
  if (warning) {
    out(`CẢNH BÁO ĐỌC NHẬT KÝ: ${warning}\n`);
  }
  if (entries.length === 0) {
    out("Nhật ký trống — chưa có mục nào để kiểm chứng.\n");
    return 0;
  }
  const report = verifyChain(entries, deps.hasher);
  if (!report.ok && report.brokenAt !== null) {
    const broken = entries[report.brokenAt - 1];
    out(
      `NHẬT KÝ BỊ GÃY CHUỖI tại mục thứ ${report.brokenAt}/${report.total}` +
        (broken
          ? ` (sự kiện "${broken.event}", lúc ${broken.at})`
          : "") +
        `.\nLý do: ${report.reason ?? ""}\n` +
        `Trước điểm gãy: ${report.protectedCount} mục có băm đã khớp, ${report.unprotectedCount} mục cũ chưa có băm.\n`,
    );
    return 1;
  }
  out(
    `Nhật ký NGUYÊN VẸN: tổng ${report.total} mục — ${report.protectedCount} mục có băm đều khớp chuỗi` +
      (report.unprotectedCount > 0
        ? `; ${report.unprotectedCount} mục đầu chưa có băm (nhật ký cũ, đoạn chưa được bảo vệ).`
        : ".") +
      "\n",
  );
  return 0;
}

async function cmdList(
  deps: CliDeps,
  out: (text: string) => void,
): Promise<number> {
  const jobs = await deps.kernel.listJobs();
  if (jobs.length === 0) {
    out("Hàng đợi trống.\n");
    return 0;
  }
  for (const job of jobs) {
    const extra =
      job.status === "blocked" ? ` — ${job.blockedReason ?? ""}` : "";
    const deps =
      job.dependsOn.length > 0
        ? `, phụ thuộc: ${job.dependsOn.join(", ")}`
        : "";
    const tmo =
      job.timeoutMs !== null
        ? `, trần thời gian riêng: ${formatTimeoutSeconds(job.timeoutMs)}`
        : "";
    const recur =
      job.everyMs !== null
        ? `, lặp mỗi ${formatEvery(job.everyMs)}, chạy tiếp: ${job.nextRunAt ?? "—"}`
        : "";
    const wall =
      job.runAt !== null
        ? `, lịch tường một lần: ${job.runAt}`
        : job.dailyAt !== null
          ? `, lịch tường hằng ngày ${job.dailyAt}, chạy tiếp: ${job.nextRunAt ?? "—"}`
          : job.weeklyDay !== null && job.weeklyAt !== null
            ? `, lịch tường hằng tuần ${formatWeekday(job.weeklyDay)} ${job.weeklyAt}, chạy tiếp: ${job.nextRunAt ?? "—"}`
            : job.monthlyDay !== null && job.monthlyAt !== null
              ? `, lịch tường hằng tháng ngày ${job.monthlyDay} ${job.monthlyAt}, chạy tiếp: ${job.nextRunAt ?? "—"}`
              : job.cronExpr !== null
                ? `, lịch cron "${job.cronExpr}", chạy tiếp: ${job.nextRunAt ?? "—"}`
                : "";
    const wt =
      job.worktreeSource !== null
        ? `, worktree: ${job.worktreeSource}` +
          (job.startedAt !== null
            ? `, thay đổi lần chạy gần nhất: +${job.worktreeChanges.filter((c) => c.kind === "added").length} ~${job.worktreeChanges.filter((c) => c.kind === "modified").length} -${job.worktreeChanges.filter((c) => c.kind === "deleted").length}`
            : "")
        : "";
    const arts =
      job.status === "done" ? `, ${job.artifacts.length} sản phẩm đầu ra` : "";
    // Hàng đợi của việc (cải tiến 47): chỉ hiện khi khác hàng đợi
    // mặc định — việc ở "default" giữ nguyên dòng list như trước.
    const q =
      job.queue !== DEFAULT_QUEUE_NAME ? `, hàng đợi: ${job.queue}` : "";
    out(
      `${job.id}  [${job.status}]  (${job.kind}, cost ${job.cost}, ưu tiên ${job.priority}, đã thử lại ${job.attempts}/${job.maxRetries}${q}${deps}${tmo}${recur}${wall}${wt}${arts})  ${job.title} :: ${job.commandLine}${extra}\n`,
    );
  }
  return 0;
}

async function cmdArtifacts(
  args: string[],
  deps: CliDeps,
  out: (text: string) => void,
): Promise<number> {
  const jobId = args[0];
  if (!jobId) {
    out('Thiếu tham số: cần <jobId>. Cách dùng: ai-os artifacts <jobId>.\n');
    return 1;
  }
  const jobs = await deps.kernel.listJobs();
  const job = jobs.find((candidate) => candidate.id === jobId);
  if (!job) {
    out(`Không tìm thấy việc ${jobId} trong hàng đợi.\n`);
    return 1;
  }
  out(
    `Sản phẩm đầu ra của việc ${job.id} — "${job.title}" [${job.status}]:\n`,
  );
  if (job.status !== "done") {
    out(
      "Việc chưa ở trạng thái done — OS chỉ kiểm kê sản phẩm khi việc chạy xong (done).\n",
    );
  } else if (job.artifacts.length === 0) {
    out("(việc không để lại file nào trong thư mục riêng của nó)\n");
  } else {
    for (const artifact of job.artifacts) {
      out(`- ${artifact.name} — ${artifact.sizeBytes} byte\n`);
      out(`  đường dẫn: ${artifact.path}\n`);
      out(
        artifact.oversized
          ? "  sha256: (quá lớn — chỉ kiểm kê, không băm)\n"
          : `  sha256: ${artifact.sha256 ?? ""}\n`,
      );
      out(`  sửa lúc: ${artifact.modifiedAt}\n`);
    }
  }
  if (job.worktreeSource !== null) {
    // Bảng kê worktree của lần chạy gần nhất — in cả khi việc failed
    // (bảng kê chính là căn cứ để chủ quyết gộp hay bỏ), khác sản
    // phẩm đầu ra ở trên vốn chỉ có khi done.
    out(
      `\nBảng kê thay đổi worktree (nguồn: ${job.worktreeSource}) — lần chạy gần nhất:\n`,
    );
    if (job.startedAt === null && job.worktreeChanges.length === 0) {
      out("(việc chưa chạy lần nào — chưa có bảng kê)\n");
    } else if (job.worktreeChanges.length === 0) {
      out("(không có thay đổi nào so với nguồn được ghi nhận — không có gì để gộp)\n");
    } else {
      for (const change of job.worktreeChanges) {
        const label =
          change.kind === "added"
            ? "thêm"
            : change.kind === "modified"
              ? "sửa"
              : "xoá";
        out(
          `- [${label}] ${change.path}` +
            (change.sizeBytes !== null ? ` — ${change.sizeBytes} byte` : "") +
            "\n",
        );
        if (change.kind !== "deleted") {
          out(
            change.oversized
              ? "  sha256: (quá lớn — chỉ so bằng kích thước)\n"
              : change.sha256 !== null
                ? `  sha256 (ở bản sao): ${change.sha256}\n`
                : "  sha256: (liên kết mềm — không băm nội dung)\n",
          );
        }
      }
      if (job.worktreeAppliedAt !== null) {
        out(
          `Bảng kê này ĐÃ được gộp về thư mục nguồn lúc ${job.worktreeAppliedAt} (lệnh apply-worktree).\n`,
        );
      } else {
        out(
          "OS không tự gộp về thư mục nguồn — gộp bằng lệnh apply-worktree <jobId> (thêm --dry-run để xem kế hoạch trước), hoặc bỏ qua nếu không ưng.\n",
        );
        if (job.worktreeAppliedFiles.length > 0) {
          out(
            `Đã gộp chọn lọc trước đó: ${job.worktreeAppliedFiles.join(", ")} — các đường còn lại chưa gộp, gộp tiếp bằng apply-worktree <jobId> --files <các đường còn lại>.\n`,
          );
        }
      }
    }
  }
  return 0;
}

/**
 * Lệnh `apply-worktree <jobId> [--dry-run] [--files <đường1,đường2,...>]`
 * — in KẾ HOẠCH GỘP từng dòng bảng kê (sẵn sàng / xung đột / không
 * gộp được kèm lý do) rồi, khi không phải dry-run và mọi dòng đều
 * sẵn sàng, kết quả gộp thật. Các từ chối ở mức hồ sơ việc (không
 * phải việc worktree, chưa có bảng kê, đã gộp rồi...) và lỗi kiểm
 * dạng danh sách --files do nhân ném lỗi — in nguyên văn, mã 1.
 * Có dòng bị chặn: in rõ và mã 1, nguồn không bị đụng vào.
 * --files = GỘP CHỌN LỌC (cải tiến 35): chỉ các đường được liệt
 * kê (tương đối, cách nhau bằng dấu phẩy) mới được kiểm chứng +
 * gộp; phần còn lại của bảng kê giữ nguyên ở nguồn, bảng kê
 * không bị đánh dấu đã gộp để gộp tiếp sau.
 */
async function cmdApplyWorktree(
  args: string[],
  deps: CliDeps,
  out: (text: string) => void,
): Promise<number> {
  const jobId = args[0];
  if (!jobId || jobId.startsWith("--")) {
    out(
      "Thiếu tham số: cần <jobId>. Cách dùng: ai-os apply-worktree <jobId> [--dry-run] [--files <đường1,đường2,...>].\n",
    );
    return 1;
  }
  const dryRun = args.includes("--dry-run");
  let files: string[] | undefined;
  if (args.includes("--files")) {
    const filesRaw = flagValue(args, "--files");
    if (filesRaw === null || filesRaw.startsWith("--")) {
      out(
        "Thiếu giá trị cho --files: cần danh sách đường dẫn tương đối cách nhau bằng dấu phẩy, ví dụ --files data.txt,sub/code.txt.\n",
      );
      return 1;
    }
    files = filesRaw.split(",");
  }
  let outcome;
  try {
    outcome = await deps.kernel.applyWorktree(jobId, { dryRun, files });
  } catch (err) {
    out(`${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
  const { job, entries } = outcome;
  out(
    `Kế hoạch gộp worktree của việc ${job.id} — "${job.title}" về nguồn ${job.worktreeSource ?? ""}:\n`,
  );
  if (outcome.selectedFiles !== null) {
    out(
      `Gộp chọn lọc: chỉ ${entries.length}/${entries.length + outcome.skippedChanges} dòng bảng kê được chọn (các file: ${outcome.selectedFiles.join(", ")}); ${outcome.skippedChanges} thay đổi còn lại bị bỏ qua, giữ nguyên ở nguồn. Kiểm chứng xung đột CHỈ áp cho các file được chọn — xung đột ở file không chọn không chặn lần gộp này.\n`,
    );
  }
  for (const entry of entries) {
    const label =
      entry.change.kind === "added"
        ? "thêm"
        : entry.change.kind === "modified"
          ? "sửa"
          : "xoá";
    if (entry.status === "ready") {
      out(`- [${label}] ${entry.change.path} — sẵn sàng\n`);
    } else if (entry.status === "conflict") {
      out(`- [${label}] ${entry.change.path} — XUNG ĐỘT: ${entry.reason ?? ""}\n`);
    } else {
      out(
        `- [${label}] ${entry.change.path} — KHÔNG GỘP ĐƯỢC: ${entry.reason ?? ""}\n`,
      );
    }
  }
  const blockers = entries.filter((entry) => entry.status !== "ready");
  if (outcome.dryRun) {
    out(
      blockers.length > 0
        ? `Chạy thử (dry-run): ${blockers.length}/${entries.length} dòng bị chặn — gộp thật sẽ bị từ chối, nguồn chưa bị đụng vào.\n`
        : "Chạy thử (dry-run): mọi dòng đều sẵn sàng — gộp thật sẽ ghi đúng kế hoạch trên. Nguồn chưa bị đụng vào.\n",
    );
    return blockers.length > 0 ? 1 : 0;
  }
  if (!outcome.applied) {
    out(
      `KHÔNG gộp gì cả (all-or-nothing): ${blockers.length}/${entries.length} dòng bị chặn — nguồn giữ nguyên. Xử lý các dòng trên rồi gọi lại.\n`,
    );
    return 1;
  }
  if (outcome.selectedFiles !== null) {
    out(
      outcome.job.worktreeAppliedAt !== null
        ? `Đã gộp chọn lọc về nguồn: ${outcome.written} tệp ghi, ${outcome.symlinks} liên kết mềm, ${outcome.deleted} mục xoá (các file: ${outcome.selectedFiles.join(", ")}). Bảng kê nay đã gộp đủ mọi đường — đã đánh dấu đã gộp, không gộp lại lần hai.\n`
        : `Đã gộp chọn lọc về nguồn: ${outcome.written} tệp ghi, ${outcome.symlinks} liên kết mềm, ${outcome.deleted} mục xoá (các file: ${outcome.selectedFiles.join(", ")}). Còn ${outcome.skippedChanges} thay đổi chưa gộp — bảng kê CHƯA được đánh dấu đã gộp toàn bộ; gộp tiếp phần còn lại bằng --files với các đường còn lại.\n`,
    );
    return 0;
  }
  out(
    `Đã gộp về nguồn: ${outcome.written} tệp ghi, ${outcome.symlinks} liên kết mềm, ${outcome.deleted} mục xoá. Bảng kê đã được đánh dấu đã gộp — không gộp lại lần hai.\n`,
  );
  return 0;
}

async function cmdRun(
  args: string[],
  deps: CliDeps,
  out: (text: string) => void,
): Promise<number> {
  const cyclesRaw = flagValue(args, "--cycles");
  const cycles = cyclesRaw ? Math.max(1, Number(cyclesRaw) || 1) : 1;
  const summaries = await deps.kernel.runHeartbeat(cycles);
  for (const s of summaries) {
    out(
      s.halted
        ? `Chu kỳ ${s.cycle}: DỪNG bởi công tắc STOP.\n`
        : `Chu kỳ ${s.cycle}: chạy ${s.ran}, chặn ${s.blocked}, lỗi ${s.failed}, hoãn ${s.deferred}.\n`,
    );
  }
  return 0;
}

async function cmdServe(
  args: string[],
  deps: CliDeps,
  out: (text: string) => void,
): Promise<number> {
  const intervalRaw = flagValue(args, "--interval");
  const intervalSec = intervalRaw ? Number(intervalRaw) : 5;
  if (!Number.isFinite(intervalSec) || intervalSec < 0) {
    out(`--interval không hợp lệ: ${intervalRaw} (cần số giây ≥ 0).\n`);
    return 1;
  }
  const maxCyclesRaw = flagValue(args, "--max-cycles");
  const maxCycles = maxCyclesRaw ? Number(maxCyclesRaw) : 0;
  if (!Number.isInteger(maxCycles) || maxCycles < 0) {
    out(
      `--max-cycles không hợp lệ: ${maxCyclesRaw} (cần số nguyên ≥ 0; 0 = không giới hạn).\n`,
    );
    return 1;
  }
  out(
    `Chạy nền: nghỉ ${intervalSec}s giữa các chu kỳ, ` +
      (maxCycles === 0
        ? "không giới hạn số chu kỳ — dừng bằng lệnh stop (file STOP).\n"
        : `tối đa ${maxCycles} chu kỳ.\n`),
  );
  const summary = await deps.kernel.serve({
    intervalMs: Math.round(intervalSec * 1000),
    maxCycles,
    onCycle: (s) => {
      out(
        s.halted
          ? `Chu kỳ ${s.cycle}: DỪNG bởi công tắc STOP.\n`
          : `Chu kỳ ${s.cycle}: chạy ${s.ran}, chặn ${s.blocked}, lỗi ${s.failed}, hoãn ${s.deferred}.\n`,
      );
    },
  });
  const totals = `tổng chạy ${summary.ran}, chặn ${summary.blocked}, lỗi ${summary.failed}, hoãn ${summary.deferred}`;
  out(
    summary.endReason === "stop"
      ? `Serve kết thúc: công tắc STOP đã dừng vòng lặp sau ${summary.cyclesRun} chu kỳ — ${totals}.\n`
      : `Serve kết thúc: đủ ${summary.cyclesRun} chu kỳ (max-cycles) — ${totals}.\n`,
  );
  return 0;
}

/**
 * Lệnh `memory` — mặt CLI của KHO BỘ NHỚ DỰ ÁN (cải tiến 28), đi
 * qua nhân (ui không chạm thẳng kho): `list` in toàn bộ kho theo
 * thứ tự ghi kèm ĐỊNH DANH của từng mục (cải tiến 32), `add`
 * thêm một mục với nguồn "cli" (nhân áp đúng các trần ghi như
 * với đề xuất của agent, nhưng vượt trần là LỖI in rõ thay vì
 * bỏ qua lặng lẽ), `search` lọc theo một từ khoá, `remove` xoá
 * một mục theo định danh (nhân ghi nhật ký memory.removed; id
 * không tồn tại là lỗi rõ ràng, kho không đổi).
 * Lỗi của nhân (kho chưa lắp, vượt trần...) in nguyên văn, mã 1.
 */
async function cmdMemory(
  args: string[],
  deps: CliDeps,
  out: (text: string) => void,
): Promise<number> {
  const [sub, ...rest] = args;
  const printEntries = (entries: MemoryEntry[]) => {
    for (const entry of entries) {
      out(
        `- [${entry.topic}] (id: ${memoryEntryId(entry)}, nguồn: ${entry.source}, lúc ${entry.at})\n  ${entry.content}\n`,
      );
    }
  };
  try {
    if (sub === "list") {
      const entries = await deps.kernel.listMemory();
      if (entries.length === 0) {
        out(
          "Kho bộ nhớ dự án trống — chưa có mục nhớ nào (việc agent ghi bằng dòng AIOS-MEMORY: trong đầu ra khi công tắc agentMemory bật, hoặc chủ thêm bằng lệnh memory add).\n",
        );
        return 0;
      }
      out(`Kho bộ nhớ dự án — ${entries.length} mục (cũ → mới):\n`);
      printEntries(entries);
      return 0;
    }
    if (sub === "add") {
      const [topic, content] = rest;
      if (!topic || !content) {
        out(
          'Thiếu tham số: cần <chủ đề> và <nội dung>. Cách dùng: ai-os memory add "<chủ đề>" "<nội dung>".\n',
        );
        return 1;
      }
      const entry = await deps.kernel.addMemory(topic, content);
      out(
        `Đã thêm mục nhớ "${entry.topic}" vào kho bộ nhớ dự án (nguồn: cli, lúc ${entry.at}).\n`,
      );
      return 0;
    }
    if (sub === "search") {
      const keyword = rest.join(" ");
      if (keyword.trim() === "") {
        out(
          'Thiếu tham số: cần <từ khoá>. Cách dùng: ai-os memory search "<từ khoá>".\n',
        );
        return 1;
      }
      const entries = await deps.kernel.searchMemory(keyword);
      if (entries.length === 0) {
        out(`Không có mục nhớ nào khớp "${keyword}".\n`);
        return 0;
      }
      out(`${entries.length} mục nhớ khớp "${keyword}":\n`);
      printEntries(entries);
      return 0;
    }
    if (sub === "remove") {
      const id = rest[0];
      if (!id) {
        out(
          'Thiếu tham số: cần <id>. Cách dùng: ai-os memory remove "<id>" (id xem ở lệnh memory list).\n',
        );
        return 1;
      }
      const removed = await deps.kernel.removeMemory(id);
      out(
        `Đã xoá mục nhớ "${removed.topic}" (id: ${memoryEntryId(removed)}) khỏi kho bộ nhớ dự án.\n`,
      );
      return 0;
    }
    out(
      `Không rõ lệnh con của memory: ${sub ?? "(trống)"} (chỉ có list | add | search | remove). Xem "ai-os help".\n`,
    );
    return 1;
  } catch (err) {
    out(`${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
}

/**
 * Lệnh `trace <jobId>` — in DÒNG THỜI GIAN các lần chạy của một
 * việc từ FILE VẾT (cải tiến 29), đọc qua nhân (ui không chạm
 * thẳng kho): các span của việc được nhóm theo traceId (một
 * lần chạy = một vết), span gốc in trước, span con (bước kiểm
 * chứng) thụt vào dưới span cha. Mỗi span in: tên theo quy ước
 * GenAI, trạng thái (ĐẠT/LỖI từ mã STATUS_CODE_*), thời lượng
 * tính từ chính hai mốc nano trong file vết, và model/số token
 * KHI span mang các thuộc tính đó (worker không báo thì không
 * in — không suy diễn). Việc không có span nào (chưa chạy, hoặc
 * các lần chạy diễn ra khi công tắc tracing tắt) được báo rõ
 * kèm nhắc về công tắc — mã 0, vì "chưa có vết" là một trạng
 * thái hợp lệ, không phải lỗi. Kho vết chưa lắp / file vết hỏng
 * giữa file do nhân ném lỗi — in nguyên văn, mã 1, như `memory`.
 */
async function cmdTrace(
  args: string[],
  deps: CliDeps,
  out: (text: string) => void,
): Promise<number> {
  const jobId = args[0];
  if (!jobId || jobId.startsWith("--")) {
    out("Thiếu tham số: cần <jobId>. Cách dùng: ai-os trace <jobId>.\n");
    return 1;
  }
  let spans: TraceSpan[];
  try {
    spans = await deps.kernel.tracesForJob(jobId);
  } catch (err) {
    out(`${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
  const warning = deps.kernel.traceReadWarning();
  if (warning) {
    out(`CẢNH BÁO ĐỌC FILE VẾT: ${warning}\n`);
  }
  const jobs = await deps.kernel.listJobs();
  const job = jobs.find((candidate) => candidate.id === jobId);
  out(
    `Dòng thời gian của việc ${jobId}${job ? ` — "${job.title}"` : ""} (từ file vết tracing):\n`,
  );
  if (spans.length === 0) {
    out(
      job
        ? "Chưa có vết nào cho việc này — hoặc việc chưa chạy lần nào, hoặc các lần chạy diễn ra khi công tắc \"tracing\" trong config.json đang TẮT (mặc định tắt: không có span nào được ghi).\n"
        : "Không tìm thấy việc này trong hàng đợi và cũng không có vết nào mang id của nó.\n",
    );
    return 0;
  }
  // Nhóm theo traceId, giữ thứ tự xuất hiện (tracesForJob đã sắp
  // theo mốc bắt đầu, span gốc trước span con trong cùng một vết).
  const traces = new Map<string, TraceSpan[]>();
  for (const span of spans) {
    const group = traces.get(span.traceId) ?? [];
    group.push(span);
    traces.set(span.traceId, group);
  }
  let runNumber = 0;
  for (const [traceId, group] of traces) {
    runNumber += 1;
    const root = group.find((span) => span.parentSpanId === undefined);
    const rootStartMs = root
      ? Number(BigInt(root.startTimeUnixNano) / 1_000_000n)
      : null;
    out(
      `Lần chạy ${runNumber} — trace ${traceId.slice(0, 8)}…` +
        (rootStartMs !== null
          ? `, bắt đầu ${new Date(rootStartMs).toISOString()}`
          : "") +
        ":\n",
    );
    const ordered = [...group].sort((a, b) => {
      if (a.parentSpanId === undefined && b.parentSpanId !== undefined) {
        return -1;
      }
      if (a.parentSpanId !== undefined && b.parentSpanId === undefined) {
        return 1;
      }
      return 0;
    });
    for (const span of ordered) {
      const indent = span.parentSpanId === undefined ? "  " : "    ↳ ";
      const statusText =
        span.status.code === "STATUS_CODE_OK" ? "ĐẠT" : "LỖI";
      const extras: string[] = [];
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
      out(
        `${indent}${span.name} [${statusText}] ${formatDurationMs(spanDurationMs(span))}` +
          (extras.length > 0 ? ` — ${extras.join(", ")}` : "") +
          "\n",
      );
    }
  }
  return 0;
}

const DEFAULT_DASHBOARD_PORT = 8420;

async function cmdDashboard(
  args: string[],
  deps: CliDeps,
  out: (text: string) => void,
): Promise<number> {
  const portRaw = flagValue(args, "--port");
  const port = portRaw ? Number(portRaw) : DEFAULT_DASHBOARD_PORT;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    out(`--port không hợp lệ: ${portRaw} (cần số nguyên 1–65535).\n`);
    return 1;
  }
  // Bảng điều khiển có quyền ghi (thêm/huỷ/chạy lại việc, bấm STOP) nên
  // KHÔNG chạy khi chưa có token xác thực — từ chối rõ ràng thay vì mở
  // một máy chủ ai cũng ra lệnh được.
  if (!deps.dashboardToken) {
    out(
      "Bảng điều khiển cần token xác thực — chưa cấu hình ở đâu cả nên KHÔNG khởi động.\n" +
        "Cách đặt: biến môi trường AI_OS_DASHBOARD_TOKEN=<token> khi chạy lệnh dashboard,\n" +
        'hoặc thêm trường "dashboardToken": "<token>" vào file config.json trong thư mục dữ liệu.\n',
    );
    return 1;
  }
  try {
    const handle = await startDashboardServer(
      { ...deps, authToken: deps.dashboardToken },
      port,
    );
    out(
      `Bảng điều khiển web (có xác thực): http://127.0.0.1:${handle.port}/\n` +
        "Đăng nhập tại /login bằng token đã cấu hình. Trang tự làm mới mỗi 10 giây. Nhấn Ctrl+C để tắt máy chủ.\n",
    );
    // Tiến trình sống tiếp nhờ máy chủ đang nghe cổng (main.ts không gọi
    // process.exit) — trả về mã 0 ở đây không tắt dashboard.
    return 0;
  } catch (err) {
    out(
      `Không mở được bảng trạng thái ở cổng ${port}: ${
        err instanceof Error ? err.message : String(err)
      }\n`,
    );
    return 1;
  }
}

/**
 * Lệnh `stats` — in sổ công sức tổng hợp từ TOÀN BỘ nhật ký (bộ tổng
 * hợp ở domain/stats.ts). Là một lệnh riêng thay vì nhồi vào `list` vì
 * hai nguồn dữ liệu khác nhau: `list` đọc hàng đợi HIỆN TẠI (việc đang
 * ở trạng thái nào), còn `stats` đọc LỊCH SỬ trong nhật ký — gồm cả
 * việc đã chạy xong từ lâu, việc định kỳ đã qua nhiều vòng, và lần chạy
 * thử lại; đó mới là nơi "việc nào tốn bao nhiêu" sống.
 */
async function cmdStats(
  deps: CliDeps,
  out: (text: string) => void,
): Promise<number> {
  const entries = await deps.journal.all();
  const jobs = await deps.kernel.listJobs();
  const report = computeRunStats(entries, jobs);
  const lines: string[] = [];
  lines.push("=== AI OS — SỔ CÔNG SỨC (tổng hợp từ nhật ký) ===");
  if (report.jobs.length === 0) {
    lines.push("(chưa có lần chạy nào được ghi trong nhật ký)");
  }
  for (const stats of report.jobs) {
    lines.push(
      `${stats.jobId}  ${stats.title} — ${stats.runs} lần chạy ` +
        `(xong ${stats.done}, lỗi ${stats.failed}, quá giờ ${stats.timeouts}), ` +
        `tổng thời lượng ${formatDurationMs(stats.totalDurationMs)}, ` +
        `trung bình ${formatDurationMs(stats.avgDurationMs)}, ` +
        `lần gần nhất ${formatDurationMs(stats.lastDurationMs)}, ` +
        `CPU ${formatDurationMs(stats.totalCpuMs)}, bộ nhớ đỉnh ${formatBytes(stats.peakMemoryBytes)}` +
        // Đoạn KIỂM CHỨNG (cải tiến 34): chỉ hiện khi việc thật sự
        // có lần chạy qua bước kiểm chứng — việc chưa từng kiểm
        // chứng thì dòng giữ nguyên như cũ, không thêm một chữ.
        (stats.verifiedRuns > 0
          ? `, kiểm chứng ${stats.verifiedRuns} lần, tổng thời lượng kiểm chứng ${formatDurationMs(stats.totalVerifyDurationMs)}`
          : ""),
    );
  }
  const t = report.totals;
  lines.push(
    `TOÀN HỆ THỐNG: ${t.runs} lần chạy (xong ${t.done}, lỗi ${t.failed}, quá giờ ${t.timeouts}), ` +
      `tỉ lệ lỗi ${(t.failureRate * 100).toFixed(1)}%, ` +
      `tổng thời lượng ${formatDurationMs(t.totalDurationMs)}, ` +
      `trung bình ${formatDurationMs(t.avgDurationMs)}, ` +
      `CPU ${formatDurationMs(t.totalCpuMs)}, bộ nhớ đỉnh ${formatBytes(t.peakMemoryBytes)}` +
      (t.verifiedRuns > 0
        ? `, kiểm chứng ${t.verifiedRuns} lần, tổng thời lượng kiểm chứng ${formatDurationMs(t.totalVerifyDurationMs)}`
        : "") +
      (t.unmeasuredRuns > 0
        ? `; ${t.unmeasuredRuns} lần chạy thuộc nhật ký cũ — chưa có số đo, chỉ đếm số lần.`
        : "."),
  );
  // Mục TOKEN từ FILE VẾT (cải tiến 29): nguồn dữ liệu khác
  // hẳn sổ công sức ở trên (file traces.jsonl, không phải nhật
  // ký) nên in thành mục riêng, và chỉ khi file vết có span —
  // chưa bật tracing bao giờ thì stats giữ nguyên như cũ. Đọc
  // vết lỗi (kho chưa lắp ở cấu hình chạy này, file hỏng giữa)
  // thì BỎ QUA mục này: stats là báo cáo của nhật ký, mục token
  // là lớp làm giàu — tiền lệ lỗi sổ sách phụ không làm hỏng
  // báo cáo chính (job.memory.error / job.trace.error).
  try {
    const spans = await deps.kernel.listTraces();
    if (spans.length > 0) {
      const usage = summarizeTraceUsage(spans);
      lines.push("--- TOKEN theo việc (từ file vết tracing) ---");
      if (usage.totals.runsWithUsage === 0) {
        lines.push(
          `Chưa có lần chạy nào báo số token (${usage.totals.runs} lần chạy có vết) — worker hiện tại không trả số token về (xem giới hạn ở mục Tracing trong README), nên không có tổng token để in; đây là "không đo được", không phải 0.`,
        );
      } else {
        for (const jobUsage of usage.jobs) {
          if (jobUsage.runsWithUsage === 0) {
            continue;
          }
          const title =
            jobs.find((job) => job.id === jobUsage.jobId)?.title ??
            jobUsage.jobId;
          lines.push(
            `${jobUsage.jobId}  ${title} — token vào ${jobUsage.inputTokens}, ra ${jobUsage.outputTokens} ` +
              `(trên ${jobUsage.runsWithUsage}/${jobUsage.runs} lần chạy có báo số)`,
          );
        }
        lines.push(
          `TỔNG TOKEN: vào ${usage.totals.inputTokens}, ra ${usage.totals.outputTokens} ` +
            `(trên ${usage.totals.runsWithUsage}/${usage.totals.runs} lần chạy có báo số — lần không báo không đóng góp, không ước lượng).`,
        );
      }
    }
  } catch {
    // Bỏ qua mục token — xem ghi chú ở trên.
  }
  out(`${lines.join("\n")}\n`);
  return 0;
}

async function cmdStatus(
  args: string[],
  deps: CliDeps,
  out: (text: string) => void,
): Promise<number> {
  const journalRaw = flagValue(args, "--journal");
  const journalLimit = journalRaw ? Math.max(1, Number(journalRaw) || 10) : 10;
  const jobs = await deps.kernel.listJobs();
  const entries = await deps.journal.recent(journalLimit);
  // Sổ công sức tổng hợp trên TOÀN BỘ nhật ký (như lệnh stats):
  // status cần nó để hiện số byte ngữ cảnh đã tiêm ở lần chạy
  // gần nhất của từng việc (cải tiến 31) — mục tiêm chỉ có trên
  // sự kiện kết thúc lần chạy, vốn có thể nằm ngoài cửa sổ
  // --journal gần nhất ở trên.
  const runStats = computeRunStats(await deps.journal.all(), jobs);
  const report = buildStatusReport(
    jobs,
    entries,
    await deps.isStopped(),
    deps.config,
    runStats,
  );

  const lines: string[] = [];
  lines.push("=== AI OS — BÁO CÁO TRẠNG THÁI ===");
  lines.push(
    `Công tắc STOP: ${report.stopped ? "ĐANG BẬT (OS không nhận việc)" : "tắt (OS sẵn sàng)"}`,
  );
  lines.push(
    `Hàng đợi: tổng ${report.total} việc — queued ${report.counts.queued}, running ${report.counts.running}, done ${report.counts.done}, failed ${report.counts.failed}, blocked ${report.counts.blocked}`,
  );
  if (report.queues.length > 1) {
    // Thống kê THEO HÀNG ĐỢI (cải tiến 47): chỉ hiện khi có từ
    // hai hàng đợi trở lên — báo cáo một-hàng-đợi (mọi cấu hình
    // trước cải tiến này) giữ nguyên như trước.
    lines.push("Thống kê theo hàng đợi:");
    for (const queue of report.queues) {
      lines.push(
        `  hàng đợi "${queue.name}": tổng ${queue.total} việc — queued ${queue.counts.queued}, running ${queue.counts.running}, done ${queue.counts.done}, failed ${queue.counts.failed}, blocked ${queue.counts.blocked} (trần mỗi chu kỳ: tối đa ${queue.maxJobsPerCycle} việc, ngân sách ${queue.budgetPerCycle})`,
      );
    }
  }
  lines.push(
    `Cổng chính sách: tối đa ${report.policy.maxJobsPerCycle} việc/chu kỳ, ngân sách ${report.policy.budgetPerCycle}/chu kỳ, worker tối đa ${report.policy.workerTimeoutMs}ms, ${report.policy.forbiddenCount} mẫu lệnh cấm.`,
  );
  lines.push("");
  lines.push("--- Việc trong hàng đợi ---");
  if (report.jobs.length === 0) {
    lines.push("(trống)");
  }
  for (const job of report.jobs) {
    lines.push(`[${job.status}] ${job.title} :: ${job.commandLine}`);
    if (job.queue !== DEFAULT_QUEUE_NAME) {
      // Hàng đợi của việc (cải tiến 47): chỉ hiện khi khác hàng
      // đợi mặc định — việc ở "default" giữ nguyên như trước.
      lines.push(`    hàng đợi: ${job.queue}`);
    }
    if (job.status === "blocked") {
      lines.push(`    lý do chặn: ${job.blockedReason ?? ""}`);
    }
    if (job.output) {
      const firstLine = job.output.split("\n")[0] ?? "";
      lines.push(`    đầu ra: ${firstLine.slice(0, 120)}`);
    }
    if (job.agentOutput && job.agentOutput !== job.output) {
      // Bản đầu ra ĐÃ LỌC dành cho agent (cải tiến 24, được việc
      // agent ở khâu sau đọc làm ngữ cảnh — cải tiến 25): chỉ hiện
      // khi KHÁC bản thô, kèm số byte tiết kiệm được tính trên hai
      // bản đang lưu trong hồ sơ; hai bản bằng nhau thì hiện thêm
      // là thừa. Số byte đầy đủ của lần chạy (trước cắt hồ sơ) nằm
      // trong sổ công sức ở nhật ký.
      const rawBytes = new TextEncoder().encode(job.output).length;
      const agentBytes = new TextEncoder().encode(job.agentOutput).length;
      const firstLine = job.agentOutput.split("\n")[0] ?? "";
      lines.push(`    đầu ra cho agent (đã lọc): ${firstLine.slice(0, 120)}`);
      lines.push(
        `    (bản cho agent tiết kiệm ${rawBytes - agentBytes} byte so với bản thô: ${rawBytes} → ${agentBytes} byte)`,
      );
    }
    if (job.verified !== null) {
      // Kết quả KIỂM CHỨNG của lần chạy gần nhất (cải tiến 27): chỉ
      // hiện khi lần chạy gần nhất thật sự qua bước kiểm chứng —
      // việc không đặt lệnh kiểm chứng thì verified luôn null và
      // báo cáo giữ nguyên như trước.
      lines.push(
        job.verified
          ? "    kiểm chứng: ĐẠT (lệnh kiểm chứng thoát 0)"
          : "    kiểm chứng: TRƯỢT (lần chạy gần nhất tính là thất bại vì kiểm chứng — chi tiết ở sự kiện job.verify_failed)",
      );
    }
    const injection = report.injections?.[job.id];
    if (injection !== undefined) {
      // Số byte NGỮ CẢNH ĐÃ TIÊM ở lần chạy gần nhất (cải tiến
      // 31): mỗi phía chỉ hiện khi lần chạy đó thật sự tiêm phía
      // đó — việc không tiêm phía nào thì không có mục trong
      // report.injections và báo cáo giữ nguyên như trước.
      const parts: string[] = [];
      if (injection.contextBytes !== null && injection.contextBytes > 0) {
        parts.push(`${injection.contextBytes} byte (phụ thuộc)`);
      }
      if (injection.memoryBytes !== null && injection.memoryBytes > 0) {
        parts.push(`${injection.memoryBytes} byte (bộ nhớ)`);
      }
      if (parts.length > 0) {
        lines.push(`    ngữ cảnh đã tiêm: ${parts.join(" + ")}`);
      }
    }
  }
  const journalWarning = deps.journal.readWarning?.() ?? null;
  if (journalWarning) {
    lines.push(`Cảnh báo nhật ký: ${journalWarning}`);
  }
  lines.push("");
  lines.push(`--- Nhật ký gần nhất (${report.recentJournal.length} sự kiện) ---`);
  for (const entry of report.recentJournal) {
    lines.push(`${entry.at}  ${entry.event}  ${entry.message}`);
  }
  out(`${lines.join("\n")}\n`);
  return 0;
}
