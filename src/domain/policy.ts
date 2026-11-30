// Cổng chính sách an toàn (policy gate) — "hàng rào" của OS tự hành.
// Mọi việc trước khi chạy đều phải qua đây. Cổng chỉ trả lời được/không,
// kèm lý do ghi vào nhật ký; nó không bao giờ tự nới luật.
import { evaluateDependencies, indexById } from "./dependencies.js";
import type { Job } from "./job.js";
import type { SandboxBackendKind } from "./ports.js";

export interface PolicyConfig {
  /** Các chuỗi con bị cấm xuất hiện trong dòng lệnh (so khớp không phân biệt hoa thường). */
  forbiddenPatterns: string[];
  /** Trần số việc được nhận trong một chu kỳ heartbeat. */
  maxJobsPerCycle: number;
  /** Trần tổng chi phí (cost) của các việc nhận trong một chu kỳ. */
  budgetPerCycle: number;
  /** Thời gian tối đa cho một worker chạy (mili-giây) — infra thi hành. */
  workerTimeoutMs: number;
  /**
   * Giới hạn bộ nhớ ảo cho một worker shell (MB) — infra thi hành bằng
   * `ulimit -v` (xem infra/shellWorker.ts). Vượt mức thì hệ điều hành từ
   * chối cấp phát/giết worker và việc ghi "failed" kèm lý do. Giá trị
   * <= 0 nghĩa là KHÔNG áp giới hạn (đường thoát cho các việc cần nhiều
   * không gian địa chỉ ảo, ví dụ việc chạy chính node — V8 đặt trước
   * hơn 1GB địa chỉ ảo nên không khởi động nổi dưới trần 512MB).
   */
  workerMemoryLimitMb: number;
  /**
   * Công tắc TẦNG CÁCH LY mức hệ điều hành cho worker shell (infra thi
   * hành bằng namespace — xem infra/isolation.ts): true (mặc định) =
   * khi máy dùng được `unshare` không cần root, lệnh của việc chạy
   * trong network namespace rỗng (mạng tắt) + mount namespace riêng;
   * máy không dùng được thì tự lùi về cổng môi trường như cũ. false =
   * tắt hẳn tầng này, việc chỉ chạy qua cổng môi trường (thư mục riêng
   * + gột biến + trần bộ nhớ). Mức cách ly thực tế của từng lần chạy
   * được ghi vào kết quả việc và nhật ký (sự kiện job.isolation).
   */
  workerIsolation: boolean;
  /**
   * Công tắc RIÊNG cho mức CÁCH LY HỆ THỐNG FILE (mức "jail" — xem
   * infra/isolation.ts), độc lập với công tắc mạng ở trên: true (mặc
   * định) = khi máy dựng được gốc file riêng bằng bind mount + chroot
   * trong mount namespace, việc chạy trong gốc đó (chỉ ghi được vào
   * thư mục riêng của việc gắn tại /work; hệ thống gắn chỉ-đọc; đường
   * dẫn ngoài vùng không tồn tại). false = không dựng gốc file riêng,
   * việc dừng ở mức namespace như trước (mạng tắt + mount riêng, hệ
   * thống file vẫn của máy chủ). Công tắc này chỉ có nghĩa khi
   * workerIsolation đang bật — tắt cả tầng cách ly thì mức file cũng
   * tắt theo. Mức thực tế của từng lần chạy vẫn ghi vào kết quả việc
   * và nhật ký (sự kiện job.isolation), kèm lý do khi mức file không
   * đạt (đã tắt theo cấu hình / không khả thi trên máy này).
   */
  workerFilesystemIsolation: boolean;
  /**
   * Công tắc RIÊNG cho PID NAMESPACE trong mức jail (mức "jail+pid" —
   * xem infra/isolation.ts), độc lập với hai công tắc trên: true (mặc
   * định) = khi mức jail dựng được và máy tạo được PID namespace
   * trong jail, việc chạy trong namespace tiến trình RIÊNG (là tiến
   * trình gốc PID 1 của namespace đó): không thấy tiến trình máy chủ,
   * không gửi tín hiệu được tới chúng; nếu nền tảng còn cho gắn /proc
   * MỚI của namespace đó vào gốc jail thì ps//proc trong jail cũng
   * chỉ thấy tiến trình của việc. false = việc ở mức jail thường,
   * dùng chung namespace tiến trình với máy chủ. Công tắc này chỉ có
   * nghĩa khi cả workerIsolation lẫn workerFilesystemIsolation đang
   * bật và mức jail đạt được. Mức thực tế của từng lần chạy vẫn ghi
   * vào kết quả việc và nhật ký (sự kiện job.isolation), kèm lý do
   * khi phần PID không đạt (đã tắt theo cấu hình / không khả thi /
   * /proc mới không gắn được trên máy này).
   */
  workerPidIsolation: boolean;
  /**
   * BACKEND SANDBOX cho worker (xem cổng SandboxBackend ở
   * domain/ports.ts và infra/sandbox.ts): "namespaces" (mặc định) =
   * tầng cách ly unshare hiện có với các công tắc workerIsolation/
   * workerFilesystemIsolation/workerPidIsolation ở trên — giữ
   * nguyên hành vi cũ. "docker" = mỗi lần chạy là một HỘP DOCKER
   * dùng-một-lần (mạng tắt, thư mục việc gắn tại /work, trần bộ
   * nhớ/CPU bằng cgroup). Chọn "docker" mà máy không có Docker thì
   * backend TỰ HẠ xuống "namespaces" và ghi chú của từng lần chạy
   * nói nổi bật chuyện hạ cấp (mức ghi vào nhật ký là mức thật).
   * "microvm" = mỗi lần chạy là một MÁY ẢO NHỎ dùng-một-lần qua
   * lệnh runner do chủ cấu hình (bốn trường workerMicroVm* dưới
   * đây; xem infra/microvmSandbox.ts): nhân riêng, mạng tắt ở mức
   * đặc tả máy, trần bộ nhớ/CPU là tài nguyên thật của máy. Chọn
   * "microvm" mà runner không khả dụng (chưa cấu hình, không chạy
   * được, hoặc chưa khai kernel/rootfs) thì backend TỰ HẠ xuống
   * backend dự phòng (Docker, rồi namespace) kèm cảnh báo nổi bật
   * như cùng kỷ luật — không bao giờ chạy trần. Khi backend là
   * "docker" hay "microvm", ba công tắc cách ly namespace ở trên
   * chỉ còn tác dụng ở đường hạ cấp cuối.
   */
  workerSandbox: SandboxBackendKind;
  /**
   * Ảnh Docker cho backend "docker" (chủ chỉ định trong config.json):
   * ảnh phải chứa `sh` cho việc shell, và chứa chính lệnh agent đã
   * cấu hình cho việc agent. Mặc định "alpine:latest" — ảnh nhỏ phổ
   * biến có shell. OS KHÔNG tự kéo ảnh: ảnh phải có sẵn trên máy
   * (chủ tự `docker pull` trước), thiếu ảnh thì lần chạy failed rõ
   * lý do từ chính thông điệp của docker.
   */
  workerDockerImage: string;
  /**
   * Trần CPU cho hộp Docker (số CPU, thi hành bằng cờ --cpus — trần
   * cgroup thật). Chỉ áp cho backend "docker". <= 0 = không đặt trần
   * CPU. Trần bộ nhớ của hộp lấy từ workerMemoryLimitMb (ở đó là
   * trần bộ nhớ ẢO qua ulimit cho backend namespace; ở backend
   * Docker cùng con số đó thành trần bộ nhớ THẬT qua --memory).
   */
  workerDockerCpus: number;
  /**
   * LỆNH RUNNER microVM cho backend "microvm" (chủ chỉ định trong
   * config.json): chương trình kiểu wrapper quanh Firecracker
   * thực thi hợp đồng hai động từ — `run --spec <file> --name
   * <tên>` (dựng máy theo đặc tả JSON ai-os ghi, chạy việc trong
   * máy, chuyển tiếp stdin/stdout/stderr, thoát bằng mã thoát của
   * việc, tự huỷ máy khi việc xong) và `kill <tên>` (huỷ máy theo
   * tên). Mặc định "" = CHƯA cấu hình: backend coi như không khả
   * dụng và hạ cấp như workerSandbox đã ghi. ai-os KHÔNG chứa
   * trình điều khiển máy ảo và không tự tải runner/kernel/rootfs
   * — chủ tự chuẩn bị trên máy (máy thật cần KVM).
   */
  workerMicroVmRunner: string;
  /**
   * Đường dẫn ẢNH NHÂN (kernel) cho máy microVM — runner nạp khi
   * dựng máy. Chỉ áp cho backend "microvm". Mặc định "" = chưa
   * cấu hình (backend không khả dụng, hạ cấp như trên).
   */
  workerMicroVmKernelPath: string;
  /**
   * Đường dẫn ẢNH GỐC FILE (rootfs) cho máy microVM — phải chứa
   * `sh` cho việc shell, và chứa chính lệnh agent đã cấu hình cho
   * việc agent (cùng kỷ luật với ảnh Docker). Chỉ áp cho backend
   * "microvm". Mặc định "" = chưa cấu hình.
   */
  workerMicroVmRootfsPath: string;
  /**
   * Số vCPU cho máy microVM (khai trong đặc tả máy — tài nguyên
   * thật của máy ảo). Chỉ áp cho backend "microvm". <= 0 = không
   * khai trong đặc tả (runner tự quyết mặc định của nó). Trần bộ
   * nhớ của máy lấy từ workerMemoryLimitMb (ở backend namespace
   * là trần bộ nhớ ẢO qua ulimit, ở backend Docker là trần cgroup,
   * ở đây cùng con số đó thành dung lượng RAM của máy).
   */
  workerMicroVmCpus: number;
  /** Nghỉ giữa hai chu kỳ heartbeat (mili-giây); 0 = chạy liền. */
  cycleDelayMs: number;
  /**
   * Công tắc BỘ LỌC ĐẦU RA (cải tiến 24 — xem domain/outputFilter.ts):
   * true (mặc định) = nhân tính bản đầu ra ĐÃ LỌC của mỗi lần chạy và
   * lưu vào hồ sơ việc ở trường `agentOutput` (bản dành cho việc agent
   * ở khâu sau đọc làm ngữ cảnh), đồng thời ghi số byte trước/sau lọc
   * vào sổ công sức của sự kiện kết thúc trong nhật ký. Đầu ra THÔ
   * trong trường `output` không bao giờ bị đụng tới, tắt hay bật.
   * false = tắt hẳn: `agentOutput` bằng nguyên `output`, nhật ký
   * không ghi số byte lọc — hành vi y như trước cải tiến 24.
   */
  outputFilter: boolean;
  /**
   * Công tắc BỘ NHỚ DỰ ÁN cho việc agent (cải tiến 28 — xem
   * domain/memory.ts): true = khi một việc AGENT chạy, nhân tiêm
   * các mục nhớ liên quan (khớp từ khoá với prompt) vào prompt
   * của nó, và sau khi nó chạy xong, nhân trích các dòng đầu ra
   * bắt đầu bằng `AIOS-MEMORY: <chủ đề> | <nội dung>` vào kho nhớ
   * chung (kèm nguồn là id việc + thời gian, qua các trần ghi).
   * Mặc định FALSE (tắt): không tiêm, không trích — hành vi y hệt
   * trước cải tiến 28. Đây là công tắc đổi hành vi prompt của
   * agent nên mặc định tắt và phải là boolean tường minh trong
   * config.json (điểm lắp ráp kiểm — giá trị lạ là lỗi cấu hình
   * dừng khởi động, cùng kỷ luật với outputFilter). Lệnh CLI
   * `memory` của chủ KHÔNG lệ thuộc công tắc này: chủ thêm/xem
   * kho nhớ lúc nào cũng được; công tắc chỉ cai việc agent tự
   * đọc/ghi. Việc shell không bao giờ được tiêm hay trích nhớ.
   */
  agentMemory: boolean;
  /**
   * Công tắc GHI VẾT (tracing) theo quy ước GenAI của
   * OpenTelemetry (cải tiến 29 — xem domain/tracing.ts): true =
   * mỗi lần chạy việc sinh các span (một span gốc cho lần chạy,
   * cộng span con cho bước kiểm chứng khi nó chạy) ghi vào file
   * <data>/traces.jsonl qua cổng TraceStore, và lệnh `trace
   * <jobId>` / mục token của `stats` đọc từ file đó. Mặc định
   * FALSE (tắt): không ghi span nào, không file vết nào được
   * tạo — hành vi y hệt trước cải tiến 29. Phải là boolean
   * tường minh trong config.json (điểm lắp ráp kiểm — giá trị
   * lạ là lỗi cấu hình dừng khởi động, cùng kỷ luật với
   * outputFilter/agentMemory). Lệnh `trace` của chủ đọc file
   * vết KHÔNG lệ thuộc công tắc này (như lệnh `memory` với
   * agentMemory): công tắc chỉ cai việc ghi. Span KHÔNG bao giờ
   * chứa nội dung prompt/đầu ra (content capture tắt — chỉ
   * siêu dữ liệu + số token khi worker tự báo về).
   */
  tracing: boolean;
  /**
   * Đường XUẤT VẾT ra hệ quan trắc bên ngoài (cải tiến 38,
   * gom lô ở cải tiến 42 — xem domain/tracing.ts + cổng
   * TraceExporter ở domain/ports.ts): null (mặc định) = KHÔNG
   * xuất — span chỉ ghi vào file vết tại chỗ như cải tiến 29,
   * và điểm lắp ráp không dựng bộ xuất nào nên không một kết
   * nối mạng nào được mở vì vết. Khi chủ đặt một object
   * {url, timeoutMs} trong config.json, các span của mỗi lần
   * chạy — sau khi mọi span đã ghi vào kho vết — được nhân
   * đẩy thêm tới `url` trong MỘT HTTP POST ở định dạng
   * OTLP/JSON chuẩn (collector OTLP nào cũng nhận: Jaeger,
   * Grafana Tempo, OpenTelemetry Collector...).
   * timeoutMs vắng trong file thì điểm lắp ráp điền mặc định
   * TRACING_EXPORT_DEFAULT_TIMEOUT_MS sau khi kiểm hợp lệ bằng
   * findInvalidTracingExport (URL phải là http/https parse
   * được, timeout là số nguyên trong khoảng
   * TRACING_EXPORT_TIMEOUT_RANGE) — giá trị lạ là
   * ConfigFileError dừng khởi động như mọi khoá cấu hình khác.
   * Xuất là lớp PHỤ tuyệt đối: tối đa MỘT lần thử mỗi lô (một
   * lô = một lần chạy), không thử lại âm thầm; lỗi
   * mạng/collector/timeout chỉ sinh ĐÚNG MỘT sự kiện nhật ký
   * job.trace.export_failed cho cả lô, KHÔNG BAO GIỜ đổi kết
   * cục lần chạy. Và nguyên tắc content capture TẮT của cải
   * tiến 29 áp nguyên cho đường xuất: payload chỉ chứa đúng
   * những gì span chứa — siêu dữ liệu, không nội dung.
   */
  tracingExport: TracingExportConfig | null;
  /**
   * Trần ký tự đầu ra của MỖI việc phụ thuộc được tiêm vào prompt
   * của việc agent (cải tiến 31 — trước là hằng số
   * AGENT_CONTEXT_PER_DEPENDENCY_CHARS trong domain/kernel.ts):
   * mặc định 3.000 = đúng giá trị cũ, nên không đặt khoá này thì
   * hành vi không đổi một byte. Chủ hạ xuống khi prompt phải gọn
   * (model cửa sổ nhỏ) hoặc nâng lên khi việc khâu sau cần đọc
   * trọn đầu ra dài của khâu trước. Khoảng hợp lệ xem
   * INJECTION_CAP_RANGES; điểm lắp ráp kiểm khi nạp config —
   * sai kiểu/ngoài khoảng là ConfigFileError dừng khởi động.
   */
  agentContextPerDependencyChars: number;
  /**
   * Trần ký tự TỔNG các phần đầu ra phụ thuộc tiêm vào một prompt
   * (cải tiến 31 — trước là hằng số AGENT_CONTEXT_TOTAL_CHARS):
   * mặc định 8.000 = giá trị cũ. Trần hiệu lực của mỗi phần là
   * min(agentContextPerDependencyChars, phần trần tổng còn lại)
   * — đặt trần tổng nhỏ hơn trần mỗi phần là hợp lệ, trần tổng
   * khi đó là nút thắt.
   */
  agentContextTotalChars: number;
  /**
   * Trần ký tự nội dung MỖI mục nhớ được tiêm vào prompt của việc
   * agent (cải tiến 31 — trước là hằng số
   * AGENT_MEMORY_PER_ENTRY_CHARS trong domain/memory.ts): mặc
   * định 1.000 = giá trị cũ. Đây là trần TIÊM (đọc); các trần
   * GHI của kho nhớ có ba khoá riêng ngay dưới đây (cải tiến 44).
   */
  memoryPerEntryChars: number;
  /**
   * Trần ký tự TỔNG các nội dung nhớ tiêm vào một prompt (cải
   * tiến 31 — trước là hằng số AGENT_MEMORY_TOTAL_CHARS): mặc
   * định 4.000 = giá trị cũ. Trần hiệu lực của mỗi mục là
   * min(memoryPerEntryChars, phần trần tổng còn lại) như cặp
   * trần ngữ cảnh phụ thuộc ở trên.
   */
  memoryTotalChars: number;
  /**
   * Trần số mục nhớ một lần chạy agent được GHI vào kho (cải
   * tiến 44 — trước là hằng số MEMORY_MAX_WRITES_PER_RUN trong
   * domain/memory.ts): mặc định 5 = đúng giá trị cũ, nên không
   * đặt khoá này thì hành vi không đổi một byte. Đây là trần
   * GHI — cặp với ba trần tiêm của cải tiến 31 ở trên. Chủ nâng
   * lên khi một lần chạy dài thật sự để lại nhiều tri thức đáng
   * giữ, hạ xuống khi muốn kho chỉ nhận rất ít mỗi lần chạy.
   * Khoảng hợp lệ xem MEMORY_WRITE_CAP_RANGES; điểm lắp ráp
   * kiểm khi nạp config — sai kiểu/ngoài khoảng là
   * ConfigFileError dừng khởi động.
   */
  memoryWriteMaxEntriesPerRun: number;
  /**
   * Trần ký tự NỘI DUNG của một mục nhớ khi GHI vào kho (cải
   * tiến 44 — trước là hằng số MEMORY_ENTRY_MAX_CHARS): mặc
   * định 1.000 = giá trị cũ. Nội dung dài hơn trần bị BỎ QUA
   * khi ghi (kèm sự kiện nhật ký job.memory.skipped như cũ) —
   * khác trần tiêm memoryPerEntryChars ở chỗ tiêm thì CẮT kèm
   * ghi chú, còn ghi thì bỏ hẳn vì cắt giữa câu là hỏng một sự
   * thật.
   */
  memoryWriteMaxEntryChars: number;
  /**
   * Trần TỔNG dung lượng kho nhớ (ký tự — tổng độ dài chủ đề +
   * nội dung của mọi mục; cải tiến 44 — trước là hằng số
   * MEMORY_STORE_MAX_CHARS): mặc định 200.000 = giá trị cũ.
   * Kho chạm trần thì mục mới bị bỏ qua khi ghi; chủ dọn kho
   * bằng lệnh `memory remove <id>` (cải tiến 32).
   */
  memoryWriteMaxStoreChars: number;
}

export const defaultPolicyConfig: PolicyConfig = {
  forbiddenPatterns: [
    "rm -rf",
    "rm -fr",
    "sudo",
    "shutdown",
    "reboot",
    "mkfs",
    "dd if=",
    "curl ",
    "wget ",
    "> /dev/sd",
    ":(){",
  ],
  maxJobsPerCycle: 4,
  budgetPerCycle: 10,
  workerTimeoutMs: 5000,
  workerMemoryLimitMb: 512,
  workerIsolation: true,
  workerFilesystemIsolation: true,
  workerPidIsolation: true,
  workerSandbox: "namespaces",
  workerDockerImage: "alpine:latest",
  workerDockerCpus: 1,
  workerMicroVmRunner: "",
  workerMicroVmKernelPath: "",
  workerMicroVmRootfsPath: "",
  workerMicroVmCpus: 1,
  cycleDelayMs: 0,
  outputFilter: true,
  agentMemory: false,
  tracing: false,
  tracingExport: null,
  agentContextPerDependencyChars: 3_000,
  agentContextTotalChars: 8_000,
  memoryPerEntryChars: 1_000,
  memoryTotalChars: 4_000,
  memoryWriteMaxEntriesPerRun: 5,
  memoryWriteMaxEntryChars: 1_000,
  memoryWriteMaxStoreChars: 200_000,
};

/** Bốn khoá TRẦN TIÊM vào prompt của việc agent (cải tiến 31). */
export type InjectionCapField =
  | "agentContextPerDependencyChars"
  | "agentContextTotalChars"
  | "memoryPerEntryChars"
  | "memoryTotalChars";

/**
 * Khoảng hợp lệ của bốn khoá trần tiêm: số nguyên dương, trần
 * mỗi phần không quá 100.000 ký tự và trần tổng không quá
 * 1.000.000 ký tự — đủ rộng cho mọi nhu cầu thật (một prompt
 * tiêm 1 triệu ký tự đã là cực đoan) nhưng chặn được các giá
 * trị gõ nhầm vô nghĩa (0, âm, 10^12) vốn sẽ tắt tiêm trong im
 * lặng hoặc phình prompt không giới hạn. Điểm lắp ráp dùng
 * đúng bảng này để kiểm config.json (xem findInvalidInjectionCap).
 */
export const INJECTION_CAP_RANGES: Record<
  InjectionCapField,
  { min: number; max: number }
> = {
  agentContextPerDependencyChars: { min: 1, max: 100_000 },
  agentContextTotalChars: { min: 1, max: 1_000_000 },
  memoryPerEntryChars: { min: 1, max: 100_000 },
  memoryTotalChars: { min: 1, max: 1_000_000 },
};

/**
 * Tìm khoá trần tiêm ĐẦU TIÊN không hợp lệ trong cấu hình (giá
 * trị không phải số nguyên, hoặc ngoài khoảng INJECTION_CAP_RANGES)
 * — trả kèm khoảng đúng để điểm lắp ráp dựng thông điệp
 * ConfigFileError. Mọi khoá đều hợp lệ → null. Hàm thuần để kiểm
 * thử độc lập; thứ tự xét cố định theo INJECTION_CAP_RANGES nên
 * thông điệp lỗi ổn định khi nhiều khoá cùng sai.
 */
export function findInvalidInjectionCap(
  config: PolicyConfig,
): { field: InjectionCapField; min: number; max: number } | null {
  for (const field of Object.keys(INJECTION_CAP_RANGES) as InjectionCapField[]) {
    const range = INJECTION_CAP_RANGES[field];
    const value: unknown = config[field];
    if (
      typeof value !== "number" ||
      !Number.isInteger(value) ||
      value < range.min ||
      value > range.max
    ) {
      return { field, min: range.min, max: range.max };
    }
  }
  return null;
}

/** Ba khoá TRẦN GHI của kho nhớ dự án (cải tiến 44). */
export type MemoryWriteCapField =
  | "memoryWriteMaxEntriesPerRun"
  | "memoryWriteMaxEntryChars"
  | "memoryWriteMaxStoreChars";

/**
 * Khoảng hợp lệ của ba khoá trần ghi bộ nhớ: số nguyên dương.
 * Trần mỗi lần chạy tối đa 1.000 mục (một lần chạy để lại hơn
 * nghìn mục là xả rác, không phải ghi nhớ); trần mỗi mục tối
 * đa 100.000 ký tự như các trần mỗi-phần khác; trần tổng kho
 * tối đa 10.000.000 ký tự — kho được nạp trọn vào bộ nhớ mỗi
 * lần đọc nên phải có trần cứng, nhưng 10 triệu ký tự đã gấp
 * 50 lần mặc định, đủ cho mọi dự án thật. Điểm lắp ráp dùng
 * đúng bảng này để kiểm config.json (xem
 * findInvalidMemoryWriteCap).
 */
export const MEMORY_WRITE_CAP_RANGES: Record<
  MemoryWriteCapField,
  { min: number; max: number }
> = {
  memoryWriteMaxEntriesPerRun: { min: 1, max: 1_000 },
  memoryWriteMaxEntryChars: { min: 1, max: 100_000 },
  memoryWriteMaxStoreChars: { min: 1, max: 10_000_000 },
};

/**
 * Tìm khoá trần ghi bộ nhớ ĐẦU TIÊN không hợp lệ trong cấu
 * hình — cùng hợp đồng với findInvalidInjectionCap của cải
 * tiến 31: trả kèm khoảng đúng để điểm lắp ráp dựng thông
 * điệp ConfigFileError; mọi khoá đều hợp lệ → null. Hàm
 * thuần để kiểm thử độc lập; thứ tự xét cố định theo
 * MEMORY_WRITE_CAP_RANGES nên thông điệp lỗi ổn định khi
 * nhiều khoá cùng sai.
 */
export function findInvalidMemoryWriteCap(
  config: PolicyConfig,
): { field: MemoryWriteCapField; min: number; max: number } | null {
  for (const field of Object.keys(
    MEMORY_WRITE_CAP_RANGES,
  ) as MemoryWriteCapField[]) {
    const range = MEMORY_WRITE_CAP_RANGES[field];
    const value: unknown = config[field];
    if (
      typeof value !== "number" ||
      !Number.isInteger(value) ||
      value < range.min ||
      value > range.max
    ) {
      return { field, min: range.min, max: range.max };
    }
  }
  return null;
}

/**
 * Cấu hình ĐƯỜNG XUẤT VẾT OTLP (cải tiến 38) SAU KHI đã kiểm
 * hợp lệ + điền mặc định ở điểm lắp ráp: `url` là địa chỉ
 * HTTP/HTTPS của collector nhận OTLP/JSON (thường kết thúc
 * bằng /v1/traces, ví dụ http://localhost:4318/v1/traces của
 * OpenTelemetry Collector chạy cục bộ); `timeoutMs` là trần
 * chờ cho MỖI lần POST một lô span của một lần chạy (gom lô —
 * cải tiến 42) — quá trần thì lần xuất đó tính là hỏng (sự
 * kiện job.trace.export_failed), không thử lại. Hình dạng THÔ
 * trong config.json cho phép vắng timeoutMs; hình dạng đã
 * chuẩn hoá ở đây luôn có đủ hai trường (xem
 * normalizeTracingExport).
 */
export interface TracingExportConfig {
  url: string;
  timeoutMs: number;
}

/** Trần chờ mặc định cho một lần POST xuất vết khi config.json không đặt timeoutMs (5 giây). */
export const TRACING_EXPORT_DEFAULT_TIMEOUT_MS = 5_000;

/**
 * Khoảng hợp lệ của timeoutMs đường xuất vết: tối thiểu
 * 100ms (nhỏ hơn thì ngay cả collector cục bộ cũng khó trả
 * lời kịp — gần như chắc chắn là gõ nhầm), tối đa 60.000ms
 * (lớn hơn thì một collector treo sẽ ghim chu kỳ của nhân
 * quá lâu cho một lớp quan trắc phụ — xuất vết không bao giờ
 * đáng chờ một phút). Điểm lắp ráp dùng đúng khoảng này để
 * kiểm config.json (xem findInvalidTracingExport).
 */
export const TRACING_EXPORT_TIMEOUT_RANGE = { min: 100, max: 60_000 };

/**
 * Kiểm giá trị THÔ của khoá "tracingExport" trong config.json:
 * trả về mô tả vấn đề ĐẦU TIÊN gặp (chuỗi ngắn để điểm lắp ráp
 * nhúng vào ConfigFileError nêu rõ trường), hoặc null khi hợp
 * lệ. Hợp lệ gồm cả hai dạng "tắt": vắng hẳn (undefined) và
 * null tường minh. Khi là object: `url` bắt buộc là chuỗi
 * parse được thành URL http/https; `timeoutMs` vắng thì hợp
 * lệ (điểm lắp ráp điền mặc định), có mặt thì phải là số
 * nguyên trong TRACING_EXPORT_TIMEOUT_RANGE. Hàm thuần để
 * kiểm thử độc lập, cùng tiền lệ findInvalidInjectionCap.
 */
export function findInvalidTracingExport(value: unknown): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== "object" || Array.isArray(value)) {
    return 'phải là một object { "url": ..., "timeoutMs": ... } hoặc null (null/vắng = không xuất vết)';
  }
  const raw = value as Record<string, unknown>;
  if (typeof raw.url !== "string" || raw.url.length === 0) {
    return '"url" phải là một chuỗi địa chỉ collector OTLP (ví dụ "http://localhost:4318/v1/traces")';
  }
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(raw.url);
  } catch {
    return `"url" không parse được thành URL hợp lệ: ${JSON.stringify(raw.url)}`;
  }
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    return `"url" phải dùng giao thức http hoặc https — hiện tại: ${JSON.stringify(raw.url)}`;
  }
  if (raw.timeoutMs !== undefined) {
    if (
      typeof raw.timeoutMs !== "number" ||
      !Number.isInteger(raw.timeoutMs) ||
      raw.timeoutMs < TRACING_EXPORT_TIMEOUT_RANGE.min ||
      raw.timeoutMs > TRACING_EXPORT_TIMEOUT_RANGE.max
    ) {
      return `"timeoutMs" phải là một số nguyên từ ${TRACING_EXPORT_TIMEOUT_RANGE.min} tới ${TRACING_EXPORT_TIMEOUT_RANGE.max} (mili-giây chờ mỗi lần POST xuất vết) — giá trị hiện tại: ${JSON.stringify(raw.timeoutMs)}`;
    }
  }
  return null;
}

/**
 * Chuẩn hoá giá trị THÔ của khoá "tracingExport" (đã qua
 * findInvalidTracingExport) thành TracingExportConfig | null:
 * null/vắng → null (không xuất); object hợp lệ → đủ hai
 * trường, timeoutMs vắng được điền
 * TRACING_EXPORT_DEFAULT_TIMEOUT_MS. Điểm lắp ráp gọi hàm
 * này ngay sau bước kiểm để PolicyConfig mà nhân nhận luôn
 * mang hình dạng đã chuẩn hoá.
 */
export function normalizeTracingExport(
  value: unknown,
): TracingExportConfig | null {
  if (value === undefined || value === null) {
    return null;
  }
  const raw = value as { url: string; timeoutMs?: number };
  return {
    url: raw.url,
    timeoutMs: raw.timeoutMs ?? TRACING_EXPORT_DEFAULT_TIMEOUT_MS,
  };
}

export type PolicyDecision =
  | { allowed: true }
  | { allowed: false; reason: string };

/**
 * Soi một việc: dòng lệnh có chứa hành động bị cấm hay không. LỆNH
 * KIỂM CHỨNG (Job.verifyCommand — cải tiến 27) bị soi bằng ĐÚNG danh
 * sách cấm này, ở cùng cổng, TRƯỚC khi việc chạy: một lệnh kiểm chứng
 * chứa mẫu cấm thì việc bị chặn như một dòng lệnh chính chứa mẫu cấm
 * (lý do nói rõ mẫu cấm nằm ở lệnh kiểm chứng, để chủ biết phải sửa
 * chuỗi nào). Kiểm chứng là mã chạy thật trong hộp của việc — nó
 * không được là đường vòng qua cổng.
 */
export function evaluateJob(job: Job, config: PolicyConfig): PolicyDecision {
  const haystack = job.commandLine.toLowerCase();
  for (const pattern of config.forbiddenPatterns) {
    if (haystack.includes(pattern.toLowerCase())) {
      return {
        allowed: false,
        reason: `Dòng lệnh chứa hành động bị cấm: "${pattern}"`,
      };
    }
  }
  if (job.verifyCommand !== null) {
    const verifyHaystack = job.verifyCommand.toLowerCase();
    for (const pattern of config.forbiddenPatterns) {
      if (verifyHaystack.includes(pattern.toLowerCase())) {
        return {
          allowed: false,
          reason: `Lệnh kiểm chứng chứa hành động bị cấm: "${pattern}"`,
        };
      }
    }
  }
  return { allowed: true };
}

export interface CyclePlan {
  /** Các việc được nhận chạy trong chu kỳ này (theo thứ tự ưu tiên). */
  selected: Job[];
  /**
   * Các việc còn phải chờ: chạm trần số lượng/ngân sách, chưa đủ phụ
   * thuộc, hoặc việc định kỳ chưa tới hẹn chạy kế tiếp.
   */
  deferred: Job[];
  spentBudget: number;
}

/**
 * Việc đã "tới hẹn" chưa: việc không mang lịch (nextRunAt = null) luôn
 * tới hẹn; việc có lịch — định kỳ theo khoảng, một lần theo giờ tường
 * (--at) hay hằng ngày theo giờ tường (--daily) — chỉ tới hẹn khi thời
 * điểm chạy kế tiếp đã đến. Cả ba kiểu lịch đều dùng chung trường
 * nextRunAt này nên cơ chế tới-hẹn chỉ có một. Chưa truyền mốc "bây
 * giờ" thì coi như mọi việc đều tới hẹn (hành vi cũ).
 */
export function isDue(job: Job, nowIso?: string): boolean {
  return (
    nowIso === undefined || job.nextRunAt === null || job.nextRunAt <= nowIso
  );
}

/**
 * Thứ tự nhận việc: ưu tiên (priority) cao trước; cùng ưu tiên thì việc
 * được tạo sớm hơn (createdAt nhỏ hơn) trước. Việc trùng cả hai tiêu chí
 * giữ nguyên thứ tự trong hàng đợi nhờ phép sắp xếp ổn định của JS.
 */
export function compareQueueOrder(a: Job, b: Job): number {
  if (a.priority !== b.priority) {
    return b.priority - a.priority;
  }
  if (a.createdAt !== b.createdAt) {
    return a.createdAt < b.createdAt ? -1 : 1;
  }
  return 0;
}

/**
 * Lập kế hoạch một chu kỳ: lấy việc đang "queued" theo thứ tự ưu tiên
 * (xem compareQueueOrder), dừng khi chạm trần số việc hoặc ngân sách.
 * Việc còn chờ phụ thuộc (chưa "ready" — xem dependencies.ts) không được
 * chọn trong chu kỳ này và được tính là hoãn: nó ở yên "queued", không
 * phải lỗi. Việc có phụ thuộc đã hỏng ("broken") bình thường đã bị nhân
 * quét sang "blocked" trước khi lập kế hoạch; nếu còn sót ở đây thì cũng
 * chỉ bị hoãn chứ không bao giờ được chọn chạy. Việc ĐỊNH KỲ chưa tới
 * hẹn (nextRunAt ở tương lai so với `nowIso`) cũng vậy: hoãn, ở yên
 * "queued", không phải lỗi — nhân luôn truyền mốc hiện tại vào.
 */
export function planCycle(
  jobs: Job[],
  config: PolicyConfig,
  nowIso?: string,
): CyclePlan {
  const selected: Job[] = [];
  let spent = 0;
  const byId = indexById(jobs);
  const allQueued = jobs.filter((job) => job.status === "queued");
  const queued = allQueued
    .filter(
      (job) => evaluateDependencies(job, byId).kind === "ready" && isDue(job, nowIso),
    )
    .sort(compareQueueOrder);
  // Việc chưa "ready" (còn chờ phụ thuộc) hoặc chưa tới hẹn là hoãn ngay
  // từ đầu; việc ready + tới hẹn nhưng chạm trần sẽ được vòng lặp dưới
  // thêm vào cùng danh sách này.
  const deferred: Job[] = allQueued.filter(
    (job) =>
      evaluateDependencies(job, byId).kind !== "ready" || !isDue(job, nowIso),
  );
  for (const job of queued) {
    const fitsCount = selected.length < config.maxJobsPerCycle;
    const fitsBudget = spent + job.cost <= config.budgetPerCycle;
    if (fitsCount && fitsBudget) {
      selected.push(job);
      spent += job.cost;
    } else {
      deferred.push(job);
    }
  }
  return { selected, deferred, spentBudget: spent };
}
