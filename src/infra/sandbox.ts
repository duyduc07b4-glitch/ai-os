// Tầng BACKEND SANDBOX — cài đặt cổng SandboxBackend của domain
// (domain/ports.ts): hợp đồng "chạy một lệnh trong một hộp" dùng
// chung cho worker shell (dòng lệnh) và worker agent (mảng tham số).
// File này chứa hai cài đặt đầu; cài đặt thứ ba (microVM) nằm ở
// infra/microvmSandbox.ts và dùng chung killSignalForLevel ở đây:
//
// - NamespaceSandboxBackend ("namespaces", mặc định): BỌC tầng cách
//   ly unshare đã kiểm chứng (infra/isolation.ts) — không viết lại
//   một dòng logic cách ly nào; backend chỉ thêm phần "hợp đồng"
//   còn thiếu quanh bộ bọc: tự nhúng trần bộ nhớ (ulimit) vào lệnh
//   khởi chạy, suy tín hiệu giết từ mức cách ly theo đúng kỷ luật
//   hai worker vẫn dùng, và khẳng định cây tiến trình con đại diện
//   được cho việc (lấy mẫu /proc giữ nguyên ý nghĩa).
//
// - DockerSandboxBackend ("docker"): mỗi lần chạy là một CONTAINER
//   DÙNG-MỘT-LẦN (`docker run --rm`): mạng TẮT ở mức container
//   (--network none), thư mục việc gắn tại /work là vùng ghi duy
//   nhất được chia sẻ với máy chủ, trần bộ nhớ + CPU là trần
//   CGROUP THẬT của Docker (--memory/--memory-swap/--cpus) — bịt
//   đúng lỗ hổng "chưa có cgroup" mà tầng namespace vẫn ghi nhận:
//   ở đó trần chỉ là ulimit trên không gian địa chỉ ảo, còn ở đây
//   nhân đếm bộ nhớ thật của cả hộp. Người dùng trong hộp là chính
//   uid/gid của tiến trình OS (không phải root) nên file việc ghi
//   trong /work thuộc về đúng chủ trên máy chủ và hộp không có
//   quyền root ngay cả trong thế giới của nó. Hết giờ thì giết
//   HỘP theo tên (docker kill + docker rm -f) — giết tiến trình
//   CLI docker không thôi KHÔNG dừng được container, nên lần chạy
//   khai dãy forceKill cho worker thi hành. Số đo CPU/bộ nhớ qua
//   /proc của máy chủ KHÔNG thấy cây tiến trình trong hộp (chỉ
//   thấy CLI khách mỏng) nên lần chạy khai sampleProcessTree=false:
//   worker để cpuMs/peakMemoryBytes là null — không ghi số của
//   CLI thay cho số của việc. Nói thẳng giới hạn: container dùng
//   CHUNG NHÂN với máy chủ, đây không phải máy ảo; và daemon
//   Docker tự nó chạy bằng quyền root trên máy chủ — hộp giảm bề
//   mặt tấn công của VIỆC, không thay đổi đặc quyền của daemon.
//
// Hạ cấp là một phần của thiết kế, theo đúng tiền lệ của tầng
// namespace: backend Docker được chọn mà máy không có Docker
// (không có lệnh, hoặc daemon không chạy) thì mọi lần chạy HẠ
// XUỐNG backend namespace dự phòng, và ghi chú của lần chạy mở
// đầu bằng cảnh báo nổi bật về chuyện hạ cấp — mức ghi vào kết
// quả việc + nhật ký là mức THẬT đã chạy, không bao giờ ghi
// "docker" cho một lần chạy không vào hộp.
//
// Backend microVM CỤC BỘ (mẻ 23, infra/microvmSandbox.ts) là cài
// đặt thứ ba của cùng cổng này: mỗi lần chạy là một microVM
// dùng-một-lần qua lệnh runner do chủ cấu hình. Backend microVM
// từ xa (kiểu E2B/Daytona) vẫn chưa cài đặt — hình dạng
// SandboxLaunch đã sẵn cho nó khi có nhu cầu.
import { execFile } from "node:child_process";
import type {
  IsolationLevel,
  SandboxBackend,
  SandboxForceKillStep,
  SandboxLaunch,
  SandboxLaunchContext,
} from "../domain/ports.js";
import type { IsolatedLaunch, JobIsolator } from "./isolation.js";

/**
 * Tín hiệu giết tiến trình con trực tiếp theo MỨC cách ly — kỷ luật
 * đã kiểm chứng của hai worker, nay nằm ở đúng một nơi: lệnh thật
 * chạy sau unshare (jail/jail+pid/namespaces/network), sau CLI
 * docker hoặc sau lệnh runner microVM thì phải SIGKILL (unshare
 * chặn SIGTERM khi chờ việc con; CLI docker/runner bị SIGTERM
 * cũng không đảm bảo hộp/máy dừng — và dãy forceKill mới là thứ
 * kết liễu hộp/máy); các mức còn lại (none/off — tiến trình con
 * trực tiếp là chính việc) thì SIGTERM là đủ.
 */
export function killSignalForLevel(
  level: IsolationLevel,
): "SIGKILL" | "SIGTERM" {
  return level === "jail" ||
    level === "jail+pid" ||
    level === "namespaces" ||
    level === "network" ||
    level === "docker" ||
    level === "microvm"
    ? "SIGKILL"
    : "SIGTERM";
}

/** Trần bộ nhớ (MB) → KB cho `ulimit -v`; <= 0 nghĩa là không đặt trần (trả 0). */
function memoryLimitKb(memoryLimitMb: number): number {
  return memoryLimitMb > 0 ? Math.floor(memoryLimitMb) * 1024 : 0;
}

/**
 * Nhúng trần bộ nhớ vào một DÒNG LỆNH shell bằng `ulimit -v` đặt
 * trước trong cùng `sh -c` — đúng cách worker shell vẫn làm: ulimit
 * áp cho shell và mọi tiến trình con của việc. Không có trần thì
 * dòng lệnh giữ nguyên.
 */
export function wrapCommandLineWithMemoryLimit(
  commandLine: string,
  memoryLimitMb: number,
): string {
  const limitKb = memoryLimitKb(memoryLimitMb);
  return limitKb > 0 ? `ulimit -v ${limitKb}; ${commandLine}` : commandLine;
}

/**
 * Nhúng trần bộ nhớ vào một MẢNG THAM SỐ bằng vỏ `sh -c 'ulimit -v
 * <KB>; exec "$@"'` — đúng cách worker agent vẫn làm: exec giữ
 * nguyên tiến trình (cùng PID) nên trần thời gian/giết vẫn trúng
 * đúng agent, tham số đi qua "$@" không bị diễn giải lại. Không có
 * trần thì argv giữ nguyên (bản sao mảng).
 */
export function wrapArgvWithMemoryLimit(
  argv: readonly string[],
  memoryLimitMb: number,
): string[] {
  const limitKb = memoryLimitKb(memoryLimitMb);
  if (limitKb <= 0) {
    return [...argv];
  }
  const head = argv[0];
  if (head === undefined) {
    throw new Error(
      "Không bọc được argv rỗng: phải có ít nhất tên chương trình.",
    );
  }
  return [
    "sh",
    "-c",
    `ulimit -v ${limitKb}; exec "$@"`,
    "ai-os-agent",
    head,
    ...argv.slice(1),
  ];
}

/** Chuyển một lệnh khởi chạy của tầng namespace thành SandboxLaunch theo hợp đồng cổng. */
function adaptIsolatedLaunch(launch: IsolatedLaunch): SandboxLaunch {
  return {
    file: launch.file,
    args: launch.args,
    level: launch.level,
    note: launch.note,
    killSignal: killSignalForLevel(launch.level),
    // Giết tiến trình con trực tiếp là đủ: việc chạy SAU unshare
    // trong cùng cây tiến trình, --kill-child kéo nó chết theo.
    forceKill: null,
    // Tiến trình con (có thể sau unshare) vẫn là cây của việc —
    // lấy mẫu /proc giữ nguyên ý nghĩa như trước.
    sampleProcessTree: true,
  };
}

/**
 * Backend NAMESPACE: bọc một JobIsolator (trong thực tế là
 * UnshareIsolator). Mọi quyết định cách ly (dò khả năng, dựng jail,
 * câu ghi chú, hạ cấp giữa các mức namespace) vẫn do bộ bọc quyết
 * như cũ — backend này chỉ thực thi phần hợp đồng của cổng: nhúng
 * trần bộ nhớ TRƯỚC khi bọc (để ulimit nằm bên trong namespace như
 * hai worker vẫn sắp xếp) và dịch kết quả sang SandboxLaunch.
 */
export class NamespaceSandboxBackend implements SandboxBackend {
  readonly kind = "namespaces" as const;

  constructor(private readonly isolator: JobIsolator) {}

  async prepareCommandLine(
    commandLine: string,
    context: SandboxLaunchContext,
  ): Promise<SandboxLaunch> {
    const launch = await this.isolator.wrap(
      wrapCommandLineWithMemoryLimit(commandLine, context.memoryLimitMb),
      {
        workDir: context.workDir,
        // Công tắc mạng của chủ cho việc agent (chỉ worker agent
        // đặt qua SandboxLaunchContext.allowNetwork) — bộ bọc bỏ
        // lớp network namespace và ghi chú nói rõ mạng BẬT.
        networkAllowed: context.allowNetwork === true,
      },
    );
    return adaptIsolatedLaunch(launch);
  }

  async prepareArgv(
    argv: readonly string[],
    context: SandboxLaunchContext,
  ): Promise<SandboxLaunch> {
    const launch = await this.isolator.wrapArgv(
      wrapArgvWithMemoryLimit(argv, context.memoryLimitMb),
      {
        workDir: context.workDir,
        networkAllowed: context.allowNetwork === true,
      },
    );
    return adaptIsolatedLaunch(launch);
  }
}

/**
 * Tên hộp Docker của một lần chạy: duy nhất theo id việc + số lần
 * thử (mỗi lần thử lại là một hộp mới, tên mới — hộp cũ đã bị --rm
 * dọn khi kết thúc). Id việc được gột về tập ký tự Docker cho phép
 * trong tên container ([a-zA-Z0-9_.-], ký tự đầu là chữ/số — tiền
 * tố "ai-os-" đảm bảo điều đó).
 */
export function dockerContainerName(jobId: string, attempt: number): string {
  const safe = jobId.replace(/[^a-zA-Z0-9_.-]/g, "-");
  return `ai-os-${safe}-a${attempt}`;
}

/** Các mảnh cấu thành một lần chạy Docker — dữ liệu thuần để hàm dựng lệnh là hàm thuần. */
export interface DockerLaunchSpec {
  /** Ảnh nền (cấu hình chỉ định) — phải có sẵn trên máy, backend không tự kéo. */
  image: string;
  /** Trần CPU (số CPU, cờ --cpus); <= 0 = không đặt trần. */
  cpus: number;
  /** Trần bộ nhớ (MB, cờ --memory + --memory-swap cùng giá trị); <= 0 = không đặt trần. */
  memoryLimitMb: number;
  /** Thư mục việc trên máy chủ — gắn tại /work trong hộp. */
  workDir: string;
  /** Env đã gột của việc — thành các cờ -e; HOME bị ép thành /work (xem buildDockerArgs). */
  env: Record<string, string>;
  /** uid/gid chạy trong hộp; null = không đặt --user (hộp chạy bằng root — chỉ khi máy không cho biết uid). */
  user: { uid: number; gid: number } | null;
  /** Tên hộp duy nhất của lần chạy này. */
  containerName: string;
  /** Dòng lệnh shell (việc shell) — đích trong hộp là `sh -c <lệnh>`; argv khi đó vắng mặt. */
  commandLine?: string;
  /** Mảng tham số (việc agent) — nguyên vẹn từng phần tử sau tên ảnh. */
  argv?: readonly string[];
  /**
   * Chủ mở mạng cho lần chạy này (chỉ việc agent qua công tắc
   * agentAllowNetwork): KHÔNG gắn --network none — hộp dùng mạng
   * mặc định của Docker và ghi chú nói rõ mạng BẬT theo cấu hình
   * chủ. Vắng mặt/false = mạng tắt như cũ.
   */
  networkAllowed?: boolean;
}

/**
 * Tên biến môi trường trông giống BÍ MẬT (khoá API, token, mật
 * khẩu...): giá trị của chúng không bao giờ được viết vào dòng lệnh
 * `docker run` (nơi mọi tiến trình trên máy chủ đều đọc được qua
 * danh sách tiến trình) — cờ -e chỉ mang TÊN biến, Docker tự lấy
 * giá trị từ môi trường của chính tiến trình CLI docker (worker
 * spawn CLI bằng đúng env đã gột + biến chủ cho phép truyền, nên
 * giá trị vẫn tới được hộp mà không lộ trên dòng lệnh).
 */
const SECRET_ENV_NAME = /KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL/i;

/**
 * Dựng dãy tham số `docker run` cho một lần chạy — hàm THUẦN, test
 * kiểm chứng từng cờ an toàn mà không cần máy có Docker:
 * - `--rm`: hộp dùng-một-lần, daemon tự dọn khi hộp kết thúc.
 * - `-i`: giữ stdin mở để worker agent truyền prompt vào hộp
 *   (việc shell không đọc stdin thì vô hại).
 * - `--network none`: MẠNG TẮT ở mức container — hộp không có giao
 *   diện mạng nào ra ngoài (kể cả về máy chủ), default-deny như
 *   network namespace rỗng của tầng namespace. NGOẠI LỆ duy nhất:
 *   spec.networkAllowed (chủ mở mạng cho việc agent) thì cờ này
 *   vắng mặt và hộp dùng mạng mặc định của Docker.
 * - `--memory <MB>m` + `--memory-swap` cùng giá trị: trần bộ nhớ
 *   CGROUP thật, và swap bị khoá bằng đúng trần đó (không đặt
 *   memory-swap thì hộp còn đổi bộ nhớ ra swap ngoài trần).
 * - `--cpus <n>`: trần CPU cgroup.
 * - `--user <uid>:<gid>`: việc trong hộp KHÔNG phải root.
 * - `-v <thư mục việc>:/work` + `--workdir /work`: thư mục việc là
 *   vùng ghi duy nhất được chia sẻ với máy chủ, và là thư mục làm
 *   việc của việc — khớp vai trò của nó ở mọi backend khác.
 * - `-e HOME=/work` rồi các biến đã gột của việc: env của tiến
 *   trình `docker` con KHÔNG tự vào hộp, nên phải khai từng biến;
 *   HOME của việc trên máy chủ (chính thư mục việc) vô nghĩa trong
 *   hộp nên bị thay bằng /work — cùng một thư mục, đúng đường dẫn
 *   trong hộp.
 */
export function buildDockerArgs(spec: DockerLaunchSpec): string[] {
  const args: string[] = ["run", "--rm", "-i", "--name", spec.containerName];
  // Mạng: mặc định --network none (tắt hẳn). Chỉ khi chủ mở mạng
  // cho việc agent (networkAllowed) mới bỏ cờ này — hộp khi đó
  // dùng mạng mặc định của Docker, và ghi chú cách ly nói rõ.
  if (!spec.networkAllowed) {
    args.push("--network", "none");
  }
  if (spec.memoryLimitMb > 0) {
    const mb = Math.floor(spec.memoryLimitMb);
    args.push("--memory", `${mb}m`, "--memory-swap", `${mb}m`);
  }
  if (spec.cpus > 0) {
    args.push("--cpus", String(spec.cpus));
  }
  if (spec.user) {
    args.push("--user", `${spec.user.uid}:${spec.user.gid}`);
  }
  args.push("-v", `${spec.workDir}:/work`, "--workdir", "/work");
  args.push("-e", "HOME=/work");
  for (const [key, value] of Object.entries(spec.env)) {
    if (key === "HOME") {
      continue;
    }
    // Biến trông giống bí mật: chỉ truyền TÊN (-e TÊN), Docker lấy
    // giá trị từ env của tiến trình CLI — giá trị không nằm trên
    // dòng lệnh cho cả máy chủ đọc (xem SECRET_ENV_NAME).
    args.push("-e", SECRET_ENV_NAME.test(key) ? key : `${key}=${value}`);
  }
  args.push(spec.image);
  if (spec.commandLine !== undefined) {
    args.push("sh", "-c", spec.commandLine);
  } else {
    args.push(...(spec.argv ?? []));
  }
  return args;
}

/**
 * Câu ghi chú cách ly của mức "docker" — nói đúng những gì hộp có
 * và không có: ảnh nào, mạng tắt, trần cgroup nào đang đặt (chỉ
 * kể trần THỰC SỰ được đặt), vùng ghi /work, không-root, và giới
 * hạn trung thực là hộp dùng chung nhân với máy chủ.
 */
export function dockerIsolationNote(spec: {
  image: string;
  cpus: number;
  memoryLimitMb: number;
  user: { uid: number; gid: number } | null;
  networkAllowed?: boolean;
}): string {
  const caps: string[] = [];
  if (spec.memoryLimitMb > 0) {
    caps.push(`trần bộ nhớ ${Math.floor(spec.memoryLimitMb)}MB`);
  }
  if (spec.cpus > 0) {
    caps.push(`trần CPU ${spec.cpus}`);
  }
  const capsText =
    caps.length > 0
      ? `, ${caps.join(" + ")} bằng cgroup của Docker`
      : " (không đặt trần bộ nhớ/CPU)";
  const userText = spec.user
    ? `, chạy bằng uid ${spec.user.uid} trong hộp (không phải root)`
    : " (không đặt --user: hộp chạy bằng root)";
  // Mạng BẬT theo cấu hình chủ phải nổi bật ngay trong câu đầu của
  // ghi chú, không chôn ở cuối — sổ không được nói "mạng tắt" cho
  // một hộp có mạng (xem NETWORK_ALLOWED_NOTE_PREFIX ở tầng
  // namespace cho cùng một kỷ luật).
  const networkText = spec.networkAllowed
    ? "⚠ MẠNG BẬT theo cấu hình chủ (agentAllowNetwork=true) — hộp dùng mạng mặc định của Docker, KHÔNG gắn --network none (chủ mở mạng cho việc agent để gọi API)"
    : "mạng tắt --network none";
  return `cách ly: hộp Docker dùng-một-lần (ảnh ${spec.image}, ${networkText}, thư mục việc gắn tại /work là vùng ghi duy nhất được chia sẻ với máy chủ${capsText}${userText}; hộp dùng chung nhân với máy chủ — container, không phải máy ảo)`;
}

/**
 * Bộ dò khả năng Docker: true khi lệnh `docker` có và daemon trả
 * lời. Tiêm được để test điều khiển kết quả dò mà không phụ thuộc
 * máy thật — cùng kỷ luật với CommandProbe của tầng namespace.
 */
export type DockerProbe = () => Promise<boolean>;

/** Trần thời gian cho một lần dò Docker — dò là việc phụ, không được treo worker. */
const DOCKER_PROBE_TIMEOUT_MS = 3000;

/** Bộ dò thật: `docker info` lấy phiên bản server; lỗi/thiếu lệnh/daemon chết/quá hạn đều là false. */
export const systemDockerProbe: DockerProbe = () =>
  new Promise((resolve) => {
    execFile(
      "docker",
      ["info", "--format", "{{.ServerVersion}}"],
      { timeout: DOCKER_PROBE_TIMEOUT_MS },
      (error) => {
        resolve(error === null);
      },
    );
  });

/** uid/gid của tiến trình OS hiện tại; nền tảng không có khái niệm này (không phải POSIX) thì null. */
function currentUserId(): { uid: number; gid: number } | null {
  if (
    typeof process.getuid === "function" &&
    typeof process.getgid === "function"
  ) {
    return { uid: process.getuid(), gid: process.getgid() };
  }
  return null;
}

export interface DockerSandboxBackendOptions {
  /** Ảnh nền cho mọi lần chạy (PolicyConfig.workerDockerImage). */
  image: string;
  /** Trần CPU cho mọi lần chạy (PolicyConfig.workerDockerCpus). */
  cpus: number;
  /**
   * Backend dự phòng khi Docker không khả dụng — trong thực tế là
   * NamespaceSandboxBackend: lần chạy hạ xuống đó và ghi chú nói
   * nổi bật chuyện hạ cấp (xem DOCKER_DEGRADED_NOTE_PREFIX).
   */
  fallback: SandboxBackend;
  /** Bộ dò khả năng Docker; mặc định là bộ dò thật. Test tiêm bản giả. */
  probe?: DockerProbe;
  /** Nguồn uid/gid cho --user; mặc định lấy của tiến trình OS. Test tiêm để ổn định. */
  user?: () => { uid: number; gid: number } | null;
}

/**
 * Mở đầu ghi chú của một lần chạy bị HẠ CẤP từ Docker xuống
 * backend dự phòng — viết nổi bật và nói thẳng mức "docker" đã
 * KHÔNG đạt, theo đúng kỷ luật "không cách ly trên giấy" của tầng
 * namespace: mức ghi vào sổ là mức của backend dự phòng, câu này
 * chỉ giải thích vì sao.
 */
export const DOCKER_DEGRADED_NOTE_PREFIX =
  "⚠ SANDBOX DOCKER KHÔNG KHẢ DỤNG trên máy này (không tìm thấy lệnh docker hoặc daemon không chạy) — lần chạy này ĐÃ HẠ XUỐNG backend namespace, KHÔNG chạy trong hộp Docker.";

/**
 * Backend DOCKER: xem đầu file về hình dạng hộp và kỷ luật hạ cấp.
 * Kết quả dò khả năng được NHỚ sau lần chạy đầu (khả năng của máy
 * không đổi giữa các việc — cùng kỷ luật nhớ của UnshareIsolator).
 */
export class DockerSandboxBackend implements SandboxBackend {
  readonly kind = "docker" as const;
  private availabilityPromise: Promise<boolean> | null = null;

  constructor(private readonly options: DockerSandboxBackendOptions) {}

  private resolveAvailability(): Promise<boolean> {
    this.availabilityPromise ??= (
      this.options.probe ?? systemDockerProbe
    )().catch(() => false);
    return this.availabilityPromise;
  }

  private async buildLaunch(
    spec: Omit<DockerLaunchSpec, "image" | "cpus" | "user" | "containerName">,
    context: SandboxLaunchContext,
  ): Promise<SandboxLaunch> {
    const user = (this.options.user ?? currentUserId)();
    const fullSpec: DockerLaunchSpec = {
      ...spec,
      // Công tắc mạng đi theo BỐI CẢNH lần chạy (chỉ worker agent
      // đặt khi chủ bật agentAllowNetwork) — backend không tự quyết.
      networkAllowed: context.allowNetwork === true,
      image: this.options.image,
      cpus: this.options.cpus,
      user,
      containerName: dockerContainerName(context.jobId, context.attempt),
    };
    return {
      file: "docker",
      args: buildDockerArgs(fullSpec),
      level: "docker",
      note: dockerIsolationNote(fullSpec),
      // SIGKILL cho CLI (xem killSignalForLevel) — nhưng thứ kết
      // liễu HỘP thật là dãy forceKill theo tên hộp dưới đây.
      killSignal: "SIGKILL",
      forceKill: [
        { file: "docker", args: ["kill", fullSpec.containerName] },
        { file: "docker", args: ["rm", "-f", fullSpec.containerName] },
      ],
      // CLI docker chỉ là khách mỏng — số /proc của nó không phải
      // của việc trong hộp; để null còn hơn ghi số sai vào sổ.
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
        note: `${DOCKER_DEGRADED_NOTE_PREFIX} ${launch.note}`,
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
        note: `${DOCKER_DEGRADED_NOTE_PREFIX} ${launch.note}`,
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

/**
 * Chạy dãy KẾT LIỄU HỘP của một lần chạy bị giết vì quá trần —
 * worker gọi sau khi đã giết tiến trình con trực tiếp. Từng bước
 * chạy tuần tự với trần thời gian riêng; MỌI lỗi đều bị nuốt theo
 * thiết kế: hộp có thể đã tự kết thúc trước khi lệnh kill tới
 * (khi đó docker kill báo "no such container" — chuyện thường,
 * không phải lỗi của lần chạy), và việc kết liễu hộp không bao
 * giờ được làm hỏng kết quả của một việc vốn đã kết thúc.
 */
export async function runForceKillSteps(
  steps: readonly SandboxForceKillStep[],
): Promise<void> {
  for (const step of steps) {
    await new Promise<void>((resolve) => {
      execFile(step.file, [...step.args], { timeout: 5000 }, () => {
        resolve();
      });
    });
  }
}
