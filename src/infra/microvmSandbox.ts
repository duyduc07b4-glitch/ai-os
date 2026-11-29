// Tầng BACKEND MICROVM — cài đặt thứ ba của cổng SandboxBackend
// (domain/ports.ts), theo mẫu Docker Sandboxes (mỗi phiên làm
// việc một microVM dùng-một-lần, nhân riêng) nhưng CỤC BỘ và qua
// một LỆNH RUNNER do chủ cấu hình, kiểu Firecracker: ai-os KHÔNG
// chứa trình điều khiển máy ảo — với mỗi lần chạy nó dựng một
// ĐẶC TẢ MÁY (file JSON) rồi giao cho runner theo hợp đồng hai
// động từ:
//
//   <runner> run --spec <file-đặc-tả> --name <tên-máy>
//   <runner> kill <tên-máy>
//
// Runner theo hợp đồng: `run` dựng máy đúng đặc tả, chạy việc
// trong máy, chuyển tiếp stdin/stdout/stderr, thoát bằng mã
// thoát của việc và TỰ HUỶ máy khi việc kết thúc; `kill` huỷ máy
// theo tên (phải chịu được máy đã tự huỷ — ai-os bỏ qua lỗi của
// nó, xem runForceKillSteps ở infra/sandbox.ts).
//
// Hình dạng cách ly (ai-os khai trong đặc tả, runner thi hành):
// - NHÂN RIÊNG cho việc — khác container ở đúng điểm cốt lõi:
//   việc không dùng chung nhân với máy chủ.
// - MẠNG TẮT ở mức đặc tả: đặc tả khai network.enabled=false,
//   tức máy KHÔNG có thiết bị mạng nào — default-deny như
//   --network none của Docker, nhưng ở mức máy ảo. NGOẠI LỆ duy
//   nhất: bối cảnh allowNetwork của việc agent (chủ bật
//   agentAllowNetwork) thì đặc tả khai enabled=true và ghi chú
//   của lần chạy nói NỔI BẬT mạng bật — cùng kỷ luật hai backend
//   kia.
// - Thư mục việc là vùng ghi duy nhất được chia sẻ với máy chủ,
//   xuất hiện tại /work trong máy (cơ chế chia sẻ — virtio-fs,
//   9p... — là việc của runner; đặc tả chỉ khai cặp đường dẫn
//   host ↔ guest).
// - Trần bộ nhớ + CPU thành TÀI NGUYÊN THẬT của máy: dung lượng
//   RAM của máy = trần bộ nhớ của lần chạy (workerMemoryLimitMb),
//   số vCPU từ cấu hình — nhân của máy đếm thật, không phải
//   ulimit trên không gian địa chỉ ảo như tầng namespace.
// - BÍ MẬT không vào đặc tả và không lên dòng lệnh runner: đặc
//   tả chỉ mang TÊN các biến môi trường của việc (trường
//   envNames); runner được worker spawn bằng đúng env đã gột
//   của việc nên nó tự lấy GIÁ TRỊ từ môi trường của chính nó
//   và đưa vào máy — cùng kỷ luật `-e TÊN` của backend Docker
//   (mẻ 22): giá trị khoá không nằm trong file đặc tả cho cả
//   máy chủ đọc, cũng không nằm trên dòng lệnh.
//
// Hạ cấp là một phần của thiết kế, theo đúng tiền lệ Docker:
// backend microVM được chọn mà runner không khả dụng (chưa cấu
// hình runner/kernel/rootfs, lệnh không chạy được, hoặc runner
// không trả lời lệnh dò) thì mọi lần chạy HẠ XUỐNG backend dự
// phòng (ở điểm lắp ráp là Docker, rồi namespace) và ghi chú mở
// đầu bằng cảnh báo nổi bật — mức ghi vào kết quả việc + nhật
// ký là mức THẬT đã chạy, không bao giờ ghi "microvm" cho một
// lần chạy không vào máy ảo. Không có đường nào chạy trần.
//
// Số đo CPU/bộ nhớ qua /proc của máy chủ KHÔNG thấy việc trong
// máy (chỉ thấy tiến trình runner mỏng) nên lần chạy khai
// sampleProcessTree=false như backend Docker: worker để
// cpuMs/peakMemoryBytes là null — không ghi số của runner thay
// cho số của việc.
//
// GIỚI HẠN TRUNG THỰC: máy phát triển hiện tại KHÔNG có KVM và
// KHÔNG có runner microVM thật, nên backend này — như backend
// Docker ở mẻ 21 — được kiểm chứng bằng test đơn vị trên hàm
// dựng đặc tả thuần + test trọn đường qua một runner GIẢ LẬP
// (script mô phỏng đúng hợp đồng runner), và test tích hợp
// máy-thật tồn tại nhưng SKIP khi máy không có runner thật
// (xem microvmSandbox.integration.test.ts). Không ai được nhận
// là "đã chạy microVM thật" từ các test ở máy này.
import { execFile } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type {
  SandboxBackend,
  SandboxLaunch,
  SandboxLaunchContext,
} from "../domain/ports.js";

/**
 * Tên máy của một lần chạy: duy nhất theo id việc + số lần thử
 * (mỗi lần thử lại là một máy mới, tên mới — máy cũ đã bị runner
 * huỷ khi lần chạy trước kết thúc). Id việc được gột về tập ký
 * tự an toàn cho tên máy ([a-zA-Z0-9_.-], ký tự đầu là chữ/số —
 * tiền tố "ai-os-vm-" đảm bảo điều đó) — cùng kỷ luật đặt tên
 * hộp của backend Docker.
 */
export function microVmName(jobId: string, attempt: number): string {
  const safe = jobId.replace(/[^a-zA-Z0-9_.-]/g, "-");
  return `ai-os-vm-${safe}-a${attempt}`;
}

/** Các mảnh cấu thành một lần chạy microVM — dữ liệu thuần để hàm dựng đặc tả là hàm thuần. */
export interface MicroVmLaunchSpec {
  /** Lệnh runner do chủ cấu hình (PolicyConfig.workerMicroVmRunner). */
  runner: string;
  /** Đường dẫn ảnh nhân (PolicyConfig.workerMicroVmKernelPath) — runner nạp khi dựng máy. */
  kernelImagePath: string;
  /** Đường dẫn ảnh gốc file (PolicyConfig.workerMicroVmRootfsPath) — phải chứa lệnh đích của việc. */
  rootfsPath: string;
  /** Số vCPU khai cho máy (PolicyConfig.workerMicroVmCpus); <= 0 = không khai, runner tự quyết. */
  cpus: number;
  /** Trần bộ nhớ của lần chạy (MB) — thành dung lượng RAM của máy; <= 0 = không khai. */
  memoryLimitMb: number;
  /** Thư mục việc trên máy chủ — chia sẻ vào máy tại /work. */
  workDir: string;
  /**
   * Env đã gột của việc — đặc tả chỉ mang TÊN của chúng (trường
   * envNames), giá trị KHÔNG vào đặc tả (xem đầu file).
   */
  env: Record<string, string>;
  /** Tên máy duy nhất của lần chạy này. */
  vmName: string;
  /** Dòng lệnh shell (việc shell) — đích trong máy là `sh -c <lệnh>`; argv khi đó vắng mặt. */
  commandLine?: string;
  /** Mảng tham số (việc agent) — nguyên vẹn từng phần tử trong đặc tả. */
  argv?: readonly string[];
  /**
   * Chủ mở mạng cho lần chạy này (chỉ việc agent qua công tắc
   * agentAllowNetwork): đặc tả khai network.enabled=true và ghi
   * chú nói rõ mạng BẬT theo cấu hình chủ. Vắng mặt/false = đặc
   * tả không khai thiết bị mạng nào (mạng tắt) như cũ.
   */
  networkAllowed?: boolean;
}

/**
 * ĐẶC TẢ MÁY mà ai-os ghi ra file cho runner đọc — hình dạng
 * JSON ổn định theo `version`: runner nào theo hợp đồng hai
 * động từ ở đầu file đều dựng máy từ đúng các trường này.
 */
export interface MicroVmSpec {
  /** Phiên bản hình dạng đặc tả — tăng khi hình dạng đổi không tương thích. */
  version: 1;
  /** Tên máy duy nhất của lần chạy (khớp --name ở lệnh run và đích của lệnh kill). */
  name: string;
  /** Đường dẫn ảnh nhân trên máy chủ. */
  kernelImagePath: string;
  /** Đường dẫn ảnh gốc file trên máy chủ. */
  rootfsPath: string;
  /** Số vCPU của máy; null = không khai — runner tự quyết mặc định của nó. */
  vcpuCount: number | null;
  /** Dung lượng RAM của máy (MB); null = không khai — runner tự quyết. */
  memorySizeMb: number | null;
  /** Mạng của máy: enabled=false nghĩa là đặc tả KHÔNG khai thiết bị mạng nào (máy không có mạng). */
  network: { enabled: boolean };
  /** Thư mục chia sẻ duy nhất với máy chủ: hostPath xuất hiện tại guestPath trong máy, là vùng ghi duy nhất được chia sẻ. */
  sharedDir: { hostPath: string; guestPath: "/work" };
  /**
   * TÊN các biến môi trường của việc mà runner phải đưa vào máy
   * — chỉ tên, KHÔNG có giá trị: runner lấy giá trị từ môi trường
   * của chính tiến trình runner (worker spawn nó bằng env đã gột
   * của việc). HOME vắng mặt ở đây vì đặc tả khai riêng ở trường
   * home (trong máy HOME là /work — cùng kỷ luật ép HOME của
   * backend Docker).
   */
  envNames: string[];
  /** Giá trị HOME trong máy — chính thư mục chia sẻ, theo đường dẫn guest. */
  home: "/work";
  /** Việc phải chạy trong máy: dòng lệnh shell hoặc mảng tham số nguyên vẹn. */
  payload:
    | { type: "commandLine"; commandLine: string }
    | { type: "argv"; argv: string[] };
}

/**
 * Dựng ĐẶC TẢ MÁY cho một lần chạy — hàm THUẦN, test kiểm chứng
 * từng trường an toàn mà không cần máy có runner/KVM thật:
 * - network.enabled=false theo mặc định: máy không có thiết bị
 *   mạng nào (default-deny). Chỉ spec.networkAllowed (chủ mở
 *   mạng cho việc agent) mới khai enabled=true.
 * - memorySizeMb/vcpuCount là TÀI NGUYÊN THẬT của máy, ánh xạ từ
 *   trần của lần chạy + cấu hình; trần <= 0 thì khai null (không
 *   đặt trần — runner tự quyết), không bịa một con số.
 * - envNames chỉ mang TÊN biến (đã bỏ HOME — trường home lo),
 *   sắp xếp theo bảng chữ cái để đặc tả xác định; giá trị bí mật
 *   không bao giờ xuất hiện trong đặc tả.
 * - sharedDir là cặp host ↔ /work: vùng ghi duy nhất được chia
 *   sẻ với máy chủ, và là thư mục làm việc của việc trong máy —
 *   khớp vai trò của nó ở mọi backend khác.
 */
export function buildMicroVmSpec(spec: MicroVmLaunchSpec): MicroVmSpec {
  return {
    version: 1,
    name: spec.vmName,
    kernelImagePath: spec.kernelImagePath,
    rootfsPath: spec.rootfsPath,
    vcpuCount: spec.cpus > 0 ? Math.floor(spec.cpus) : null,
    memorySizeMb:
      spec.memoryLimitMb > 0 ? Math.floor(spec.memoryLimitMb) : null,
    network: { enabled: spec.networkAllowed === true },
    sharedDir: { hostPath: spec.workDir, guestPath: "/work" },
    envNames: Object.keys(spec.env)
      .filter((key) => key !== "HOME")
      .sort(),
    home: "/work",
    payload:
      spec.commandLine !== undefined
        ? { type: "commandLine", commandLine: spec.commandLine }
        : { type: "argv", argv: [...(spec.argv ?? [])] },
  };
}

/**
 * Dãy tham số của lệnh `run` giao máy cho runner — hàm thuần:
 * runner đọc đặc tả từ file (đường dẫn tuyệt đối — runner chạy
 * với thư mục làm việc là thư mục việc nên đường tương đối sẽ
 * lạc) và dựng máy mang đúng tên đã khai để lệnh `kill <tên>`
 * về sau tìm được.
 */
export function buildMicroVmRunArgs(vmName: string, specPath: string): string[] {
  return ["run", "--name", vmName, "--spec", specPath];
}

/**
 * Câu ghi chú cách ly của mức "microvm" — nói đúng những gì máy
 * có và không có: runner nào, gốc file nào, mạng tắt ở mức đặc
 * tả, thư mục việc chia sẻ tại /work, trần tài nguyên THẬT nào
 * đang khai (chỉ kể trần thực sự được khai), và điểm hơn
 * container là nhân riêng.
 */
export function microVmIsolationNote(spec: {
  runner: string;
  rootfsPath: string;
  cpus: number;
  memoryLimitMb: number;
  networkAllowed?: boolean;
}): string {
  const caps: string[] = [];
  if (spec.memoryLimitMb > 0) {
    caps.push(`RAM ${Math.floor(spec.memoryLimitMb)}MB`);
  }
  if (spec.cpus > 0) {
    caps.push(`${Math.floor(spec.cpus)} vCPU`);
  }
  const capsText =
    caps.length > 0
      ? `, ${caps.join(" + ")} là tài nguyên thật của máy`
      : " (không đặt trần bộ nhớ/CPU — runner tự quyết)";
  // Mạng BẬT theo cấu hình chủ phải nổi bật ngay trong câu đầu
  // của ghi chú, không chôn ở cuối — cùng kỷ luật hai backend kia:
  // sổ không được nói "mạng tắt" cho một máy có mạng.
  const networkText = spec.networkAllowed
    ? "⚠ MẠNG BẬT theo cấu hình chủ (agentAllowNetwork=true) — đặc tả khai thiết bị mạng cho máy (chủ mở mạng cho việc agent để gọi API)"
    : "mạng tắt — đặc tả không khai thiết bị mạng nào";
  return `cách ly: microVM dùng-một-lần (runner ${spec.runner}, gốc file ${spec.rootfsPath}, nhân riêng — không dùng chung nhân với máy chủ như container, ${networkText}, thư mục việc chia sẻ tại /work là vùng ghi duy nhất được chia sẻ với máy chủ${capsText})`;
}

/**
 * Bộ dò khả năng runner microVM: true khi lệnh runner trả lời
 * lệnh dò. Tiêm được để test điều khiển kết quả dò mà không phụ
 * thuộc máy thật — cùng kỷ luật với DockerProbe của backend
 * Docker.
 */
export type MicroVmProbe = () => Promise<boolean>;

/** Trần thời gian cho một lần dò runner — dò là việc phụ, không được treo worker. */
const MICROVM_PROBE_TIMEOUT_MS = 3000;

/** Bộ dò thật theo runner đã cấu hình: `<runner> --version`; lỗi/thiếu lệnh/runner chết/quá hạn đều là false. */
export function systemMicroVmProbe(runner: string): MicroVmProbe {
  return () =>
    new Promise((resolve) => {
      execFile(
        runner,
        ["--version"],
        { timeout: MICROVM_PROBE_TIMEOUT_MS },
        (error) => {
          resolve(error === null);
        },
      );
    });
}

export interface MicroVmSandboxBackendOptions {
  /** Lệnh runner (PolicyConfig.workerMicroVmRunner); "" = chưa cấu hình → backend không khả dụng. */
  runner: string;
  /** Đường dẫn ảnh nhân (PolicyConfig.workerMicroVmKernelPath); "" = chưa cấu hình → không khả dụng. */
  kernelImagePath: string;
  /** Đường dẫn ảnh gốc file (PolicyConfig.workerMicroVmRootfsPath); "" = chưa cấu hình → không khả dụng. */
  rootfsPath: string;
  /** Số vCPU cho mọi lần chạy (PolicyConfig.workerMicroVmCpus). */
  cpus: number;
  /**
   * Thư mục ai-os ghi file đặc tả của từng lần chạy (điểm lắp
   * ráp truyền <thư-mục-dữ-liệu>/vm-specs). PHẢI là đường dẫn
   * TUYỆT ĐỐI: runner chạy với thư mục làm việc là thư mục việc
   * nên đường tương đối sẽ lạc. File đặc tả giữ lại sau lần chạy
   * làm hồ sơ của lần chạy (chỉ chứa tên biến môi trường, không
   * chứa giá trị bí mật nào).
   */
  specDir: string;
  /**
   * Backend dự phòng khi microVM không khả dụng — ở điểm lắp ráp
   * là backend Docker (vốn lại dự phòng bằng namespace): lần chạy
   * hạ xuống đó và ghi chú nói nổi bật chuyện hạ cấp (xem
   * MICROVM_DEGRADED_NOTE_PREFIX).
   */
  fallback: SandboxBackend;
  /** Bộ dò khả năng runner; mặc định là bộ dò thật theo runner đã cấu hình. Test tiêm bản giả. */
  probe?: MicroVmProbe;
}

/**
 * Mở đầu ghi chú của một lần chạy bị HẠ CẤP từ microVM xuống
 * backend dự phòng — viết nổi bật và nói thẳng mức "microvm" đã
 * KHÔNG đạt, theo đúng kỷ luật "không cách ly trên giấy" của các
 * backend trước: mức ghi vào sổ là mức của backend dự phòng, câu
 * này chỉ giải thích vì sao.
 */
export const MICROVM_DEGRADED_NOTE_PREFIX =
  "⚠ SANDBOX MICROVM KHÔNG KHẢ DỤNG trên máy này (runner microVM chưa cấu hình/không chạy được, hoặc chưa khai kernel/rootfs) — lần chạy này ĐÃ HẠ XUỐNG backend dự phòng, KHÔNG chạy trong microVM.";

/**
 * Backend MICROVM: xem đầu file về hình dạng máy, hợp đồng
 * runner và kỷ luật hạ cấp. Kết quả dò khả năng được NHỚ sau
 * lần chạy đầu (khả năng của máy không đổi giữa các việc — cùng
 * kỷ luật nhớ của hai backend kia).
 */
export class MicroVmSandboxBackend implements SandboxBackend {
  readonly kind = "microvm" as const;
  private availabilityPromise: Promise<boolean> | null = null;

  constructor(private readonly options: MicroVmSandboxBackendOptions) {}

  private resolveAvailability(): Promise<boolean> {
    this.availabilityPromise ??= (async () => {
      // Chưa cấu hình đủ bộ ba runner/kernel/rootfs thì không có
      // máy nào dựng được — không khả dụng ngay, khỏi dò: đây là
      // điều kiện CẤU HÌNH, không phải khả năng của máy.
      if (
        this.options.runner.length === 0 ||
        this.options.kernelImagePath.length === 0 ||
        this.options.rootfsPath.length === 0
      ) {
        return false;
      }
      try {
        return await (
          this.options.probe ?? systemMicroVmProbe(this.options.runner)
        )();
      } catch {
        return false;
      }
    })();
    return this.availabilityPromise;
  }

  private async buildLaunch(
    spec: Omit<
      MicroVmLaunchSpec,
      "runner" | "kernelImagePath" | "rootfsPath" | "cpus" | "vmName"
    >,
    context: SandboxLaunchContext,
  ): Promise<SandboxLaunch> {
    const fullSpec: MicroVmLaunchSpec = {
      ...spec,
      // Công tắc mạng đi theo BỐI CẢNH lần chạy (chỉ worker agent
      // đặt khi chủ bật agentAllowNetwork) — backend không tự quyết.
      networkAllowed: context.allowNetwork === true,
      runner: this.options.runner,
      kernelImagePath: this.options.kernelImagePath,
      rootfsPath: this.options.rootfsPath,
      cpus: this.options.cpus,
      vmName: microVmName(context.jobId, context.attempt),
    };
    const vmSpec = buildMicroVmSpec(fullSpec);
    // Ghi đặc tả ra file cho runner đọc. Ghi hỏng (đĩa đầy, quyền
    // ghi...) thì prepare ném lỗi và worker ghi lần chạy failed
    // rõ lý do — thà hỏng nổi bật còn hơn chạy không đặc tả.
    await mkdir(this.options.specDir, { recursive: true });
    const specPath = join(this.options.specDir, `${fullSpec.vmName}.json`);
    await writeFile(specPath, `${JSON.stringify(vmSpec, null, 2)}\n`, "utf8");
    return {
      file: fullSpec.runner,
      args: buildMicroVmRunArgs(fullSpec.vmName, specPath),
      level: "microvm",
      note: microVmIsolationNote(fullSpec),
      // SIGKILL cho tiến trình runner (xem killSignalForLevel) —
      // nhưng thứ kết liễu MÁY thật là lệnh kill theo tên dưới đây.
      killSignal: "SIGKILL",
      forceKill: [
        { file: fullSpec.runner, args: ["kill", fullSpec.vmName] },
      ],
      // Tiến trình con chỉ là runner trên máy chủ — số /proc của
      // nó không phải của việc trong máy; để null còn hơn ghi số
      // sai vào sổ (như backend Docker).
      sampleProcessTree: false,
    };
  }

  async prepareCommandLine(
    commandLine: string,
    context: SandboxLaunchContext,
  ): Promise<SandboxLaunch> {
    if (!(await this.resolveAvailability())) {
      const launch = await this.options.fallback.prepareCommandLine(
        commandLine,
        context,
      );
      return {
        ...launch,
        note: `${MICROVM_DEGRADED_NOTE_PREFIX} ${launch.note}`,
      };
    }
    return this.buildLaunch(
      {
        memoryLimitMb: context.memoryLimitMb,
        workDir: context.workDir,
        env: context.env,
        commandLine,
      },
      context,
    );
  }

  async prepareArgv(
    argv: readonly string[],
    context: SandboxLaunchContext,
  ): Promise<SandboxLaunch> {
    if (!(await this.resolveAvailability())) {
      const launch = await this.options.fallback.prepareArgv(argv, context);
      return {
        ...launch,
        note: `${MICROVM_DEGRADED_NOTE_PREFIX} ${launch.note}`,
      };
    }
    return this.buildLaunch(
      {
        memoryLimitMb: context.memoryLimitMb,
        workDir: context.workDir,
        env: context.env,
        argv,
      },
      context,
    );
  }
}
