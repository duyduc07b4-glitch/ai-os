// Tầng CÁCH LY mức hệ điều hành cho worker — bước tiếp sau cổng
// môi trường (infra/workerEnvironment.ts). Cổng môi trường mới là THẮT
// CHẶT: việc vẫn chạy bằng quyền của tiến trình OS, vẫn ghi được ra
// đường dẫn tuyệt đối và vẫn chạm được mạng. Tầng này bọc lệnh của việc
// trong các NAMESPACE riêng bằng `unshare` (util-linux), KHÔNG cần
// root, nhờ user namespace:
// Hai hình dạng bọc qua cùng một cổng JobIsolator: worker shell bọc một
// DÒNG LỆNH (wrap — đích cuối là `sh -c <lệnh>`), worker agent bọc một
// MẢNG THAM SỐ (wrapArgv — đích cuối là chính argv gốc, nguyên vẹn từng
// phần tử, không qua shell diễn giải lại).
//
// - Network namespace RỖNG: việc không có bất kỳ giao diện mạng nào
//   (loopback cũng đang tắt) — không ra mạng được, kể cả gọi về chính
//   máy chủ. Đây là lớp chặn mạng ở mức hệ điều hành, khác hẳn danh
//   sách cấm theo mẫu của cổng chính sách (cấm được "curl" chứ không
//   cấm được mọi chương trình tự mở socket).
// - Mount namespace RIÊNG (kèm truyền bá mount "private"): thay đổi
//   mount của việc không rò ngược ra máy chủ.
// - GỐC FILE RIÊNG (mức "jail", khi máy dựng được và công tắc
//   workerFilesystemIsolation đang bật): bên trong mount namespace,
//   một script dựng gốc mới bằng BIND MOUNT rồi CHROOT vào đó — thư
//   mục riêng của việc gắn tại /work là vùng ghi duy nhất, các thư
//   mục hệ thống cần cho lệnh chạy (/usr, /etc...) gắn CHỈ-ĐỌC, vài
//   nút thiết bị an toàn (/dev/null...) gắn từng nút, và phần còn
//   lại của hệ thống file máy chủ (nhà thật của người dùng, thư mục
//   dữ liệu của OS...) ĐƠN GIẢN LÀ KHÔNG TỒN TẠI trong gốc mới.
// - PID NAMESPACE RIÊNG (mức "jail+pid", khi máy tạo được và công
//   tắc workerPidIsolation đang bật): unshare thêm --pid --fork —
//   việc là tiến trình gốc (PID 1) trong namespace tiến trình của
//   riêng nó: KHÔNG thấy tiến trình máy chủ và KHÔNG gửi tín hiệu
//   được tới chúng (ở mức jail thường, việc dùng chung namespace
//   tiến trình với máy chủ nên vẫn kill -0/kill được tiến trình
//   cùng người dùng). Script dựng gốc còn gắn một /proc MỚI của
//   chính namespace đó vào gốc jail NẾU nền tảng cho mount proc —
//   khi đó ps và /proc trong jail chỉ thấy tiến trình của việc.
//   Có nền tảng chặn mount proc trong user namespace (đã gặp thật:
//   container có /proc bị gắn khoá — mount proc thường lẫn
//   subset=pid đều bị từ chối): khi đó jail KHÔNG có /proc như mức
//   jail thường, và ghi chú cách ly nói rõ điều này — phần namespace
//   tiến trình vẫn tách riêng như thường, không khai khống.
//
// Nói trung thực về giới hạn còn lại: đây vẫn KHÔNG phải container
// đầy đủ. Không có cgroup (trần tài nguyên vẫn là ulimit như cũ —
// PID namespace cũng không ngăn một việc fork-bomb trong chính
// namespace của nó, ngoài trần bộ nhớ và giới hạn số tiến trình của
// hệ thống), và chroot giữ vai trò nhờ mount namespace giấu phần
// còn lại của cây thư mục chứ không phải nhờ một biên nhân hệ điều
// hành riêng; "root" trong user namespace vẫn chỉ ánh xạ về đúng
// người dùng thật trên máy chủ. So với trước, bước tiến thật là:
// đường dẫn tuyệt đối ngoài vùng cho phép không còn chạm được nữa,
// và (ở mức jail+pid) tiến trình máy chủ cũng ngoài tầm với.
//
// Hành vi lùi (fallback) là một phần của thiết kế, không phải lỗi:
// máy không dùng được unshare (thiếu lệnh, kernel tắt user namespace
// không cần root, AppArmor chặn...) thì việc vẫn chạy bình thường qua
// cổng môi trường như trước — và mức cách ly THỰC TẾ của từng lần chạy
// luôn được ghi rõ vào kết quả việc + nhật ký (sự kiện job.isolation),
// không bao giờ im lặng giả vờ đã cách ly.
import { execFile } from "node:child_process";
import { existsSync, lstatSync, readlinkSync } from "node:fs";
import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { IsolationLevel } from "../domain/ports.js";

/** Khả năng cách ly của máy, do bước dò (probe) kết luận. */
export interface IsolationCapability {
  /** Tách được network namespace (mạng tắt) hay không. */
  network: boolean;
  /** Tách được thêm mount namespace riêng hay không. */
  mount: boolean;
  /**
   * Dựng được GỐC FILE RIÊNG (bind mount + chroot trong mount
   * namespace) hay không — chỉ có nghĩa khi network + mount đều có.
   * Vắng mặt (undefined) = chưa dò mức này (bộ dò gốc chỉ trả mạng +
   * mount); bộ bọc UnshareIsolator tự dò thêm bằng bộ dò jail khi
   * công tắc mức file đang bật.
   */
  filesystem?: boolean;
  /**
   * Tạo được PID NAMESPACE bên trong jail hay không — chỉ có nghĩa
   * khi filesystem có. Vắng mặt = chưa dò (bộ bọc tự dò thêm bằng bộ
   * dò PID khi công tắc workerPidIsolation đang bật và mức jail khả
   * thi).
   */
  pid?: boolean;
  /**
   * Gắn được /proc MỚI của PID namespace đó vào gốc jail hay không —
   * chỉ có nghĩa khi pid có. Tách riêng khỏi pid vì có nền tảng cho
   * tạo PID namespace nhưng chặn mount proc trong user namespace
   * (gặp thật trên máy chạy ai-os); khi đó mức vẫn là "jail+pid"
   * nhưng jail không có /proc và ghi chú nói rõ.
   */
  pidProc?: boolean;
}

/** Lệnh khởi chạy đã bọc (hoặc chưa bọc) cho đúng một việc. */
export interface IsolatedLaunch {
  /**
   * Tên chương trình khởi chạy trực tiếp: "unshare" khi có cách ly;
   * khi không, là "sh" (bọc dòng lệnh) hoặc chính chương trình gốc của
   * việc (bọc mảng tham số).
   */
  file: string;
  /**
   * Tham số cho chương trình đó. Bọc dòng lệnh: cuối dãy luôn là
   * sh -c <dòng lệnh>. Bọc mảng tham số: cuối dãy là argv gốc của việc,
   * nguyên vẹn từng phần tử.
   */
  args: string[];
  /** Mức cách ly thực tế của lần chạy này. */
  level: IsolationLevel;
  /** Câu ghi chú đầy đủ — nối vào cuối đầu ra của việc và ghi vào nhật ký. */
  note: string;
}

/**
 * Bối cảnh một lần bọc — worker truyền vào để tầng cách ly dựng được
 * hàng rào cần biết chỗ của việc (mức jail cần thư mục riêng của việc
 * làm vùng ghi duy nhất). Vắng thư mục việc thì mức jail không dựng
 * được và bộ bọc tự lùi xuống mức namespaces (ghi rõ trong ghi chú).
 */
export interface WrapContext {
  /** Thư mục riêng của việc (cổng môi trường đã tạo) — vùng ghi duy nhất của mức jail. */
  workDir?: string;
  /**
   * Chủ đã MỞ MẠNG cho lần chạy này (công tắc agentAllowNetwork cho
   * việc agent — xem infra/agentWorker.ts): bộ bọc KHÔNG tạo network
   * namespace rỗng nữa (bỏ cờ --net khỏi dãy unshare), việc dùng
   * mạng của máy chủ; mount/PID/jail giữ nguyên. Mức "network" (chỉ
   * tách được mạng) khi đó không còn gì để tách → lùi về "none".
   * Ghi chú của lần chạy bị ghi đè phần "mạng tắt" thành sự thật
   * "mạng BẬT theo cấu hình chủ" (xem NETWORK_ALLOWED_NOTE_PREFIX) —
   * không lần chạy có mạng nào được ghi sổ như thể bị tắt mạng.
   * Vắng mặt/false = hành vi cũ: mạng tắt ở mọi mức có namespace.
   */
  networkAllowed?: boolean;
}

/**
 * Mở đầu ghi chú của một lần chạy được chủ MỞ MẠNG (agentAllowNetwork
 * cho việc agent): viết nổi bật và nói thẳng lần chạy này dùng mạng
 * của máy chủ theo quyết định của chủ — cùng kỷ luật "không cách ly
 * trên giấy" với cảnh báo hạ cấp Docker: phần còn lại của ghi chú mô
 * tả đúng các lớp cách ly khác (mount/PID/jail) vẫn đang áp.
 */
export const NETWORK_ALLOWED_NOTE_PREFIX =
  "⚠ MẠNG BẬT theo cấu hình chủ (agentAllowNetwork=true) — lần chạy này dùng MẠNG CỦA MÁY CHỦ, KHÔNG bị nhốt trong network namespace rỗng như việc thường (chủ mở mạng cho việc agent để gọi API); các lớp cách ly còn lại trong ghi chú dưới đây vẫn áp nguyên.";

/**
 * Ghi đè ghi chú cách ly cho một lần chạy được mở mạng: tiền tố cảnh
 * báo nổi bật + thay khẳng định "mạng tắt" mở đầu các câu mức
 * jail/jail+pid/namespaces bằng sự thật "mạng bật" của lần chạy này.
 * Ghi chú mức none/off không khẳng định gì về mạng nên chỉ thêm tiền
 * tố.
 */
export function networkAllowedNote(note: string): string {
  return `${NETWORK_ALLOWED_NOTE_PREFIX} ${note.replace(
    "mạng tắt",
    "mạng bật",
  )}`;
}

/** Dãy cờ unshare đã BỎ lớp mạng (lần chạy được chủ mở mạng): mọi cờ khác giữ nguyên. */
function withoutNetworkFlag(args: readonly string[]): string[] {
  return args.filter((arg) => arg !== "--net");
}

/**
 * Cổng bọc lệnh cách ly: các worker chỉ xin lệnh khởi chạy qua cổng
 * này, không tự biết `unshare` là gì. Nhờ vậy test thay được bản giả và
 * chính sách cách ly nằm ở đúng một nơi.
 */
export interface JobIsolator {
  /** Bọc một DÒNG LỆNH shell (worker shell): đích cuối là `sh -c <lệnh>`. */
  wrap(commandLine: string, context?: WrapContext): Promise<IsolatedLaunch>;
  /**
   * Bọc một MẢNG THAM SỐ (worker agent — worker này spawn trực tiếp
   * chương trình + tham số, không qua shell): đích cuối là chính argv
   * gốc. Khác biệt cốt yếu so với wrap(): argv KHÔNG bị nối thành chuỗi
   * rồi diễn giải lại bởi shell — từng tham số giữ nguyên là một phần
   * tử riêng, kể cả tham số chứa khoảng trắng hay ký tự đặc biệt.
   */
  wrapArgv(
    argv: readonly string[],
    context?: WrapContext,
  ): Promise<IsolatedLaunch>;
}

/**
 * Mức cách ly suy từ khả năng của máy (khi công tắc đang bật). Mức
 * jail cần CẢ BA khả năng: mạng + mount + dựng được gốc file riêng;
 * mức jail+pid cần thêm khả năng tạo PID namespace trong jail (khả
 * năng gắn /proc mới — pidProc — KHÔNG đổi mức, chỉ đổi ghi chú:
 * namespace tiến trình đã tách là sự thật cốt lõi của mức này).
 * Thiếu khả năng file thì dừng ở namespaces — mount namespace một
 * mình không giấu được hệ thống file.
 */
export function levelForCapability(
  capability: IsolationCapability,
): IsolationLevel {
  if (capability.network && capability.mount && capability.filesystem) {
    return capability.pid ? "jail+pid" : "jail";
  }
  if (capability.network && capability.mount) {
    return "namespaces";
  }
  if (capability.network) {
    return "network";
  }
  return "none";
}

/**
 * Câu ghi chú cho từng mức — MỘT nguồn duy nhất để kết quả việc, nhật
 * ký và tài liệu luôn nói cùng một kiểu. Viết đúng sự thật từng mức:
 * mức "none"/"off" nói rõ việc chỉ chạy qua cổng môi trường.
 */
export function isolationNote(level: IsolationLevel): string {
  switch (level) {
    case "jail+pid":
      return "cách ly: mạng tắt + gốc file riêng + namespace tiến trình riêng (hệ thống gắn chỉ-đọc, chỉ ghi được trong thư mục việc /work; đường dẫn ngoài vùng không tồn tại trong gốc mới; việc là tiến trình gốc trong namespace của nó — không thấy và không gửi tín hiệu được tới tiến trình máy chủ)";
    case "jail":
      return "cách ly: mạng tắt + gốc file riêng (hệ thống gắn chỉ-đọc, chỉ ghi được trong thư mục việc /work; đường dẫn ngoài vùng không tồn tại trong gốc mới)";
    case "namespaces":
      return "cách ly: mạng tắt + mount riêng (user namespace qua unshare)";
    case "network":
      return "cách ly: mạng tắt (network namespace qua unshare; máy này không tách được mount namespace)";
    case "none":
      return "cách ly: không khả dụng trên máy này (unshare/user namespace không dùng được), chỉ cổng môi trường";
    case "off":
      return "cách ly: đã tắt theo cấu hình (workerIsolation=false), chỉ cổng môi trường";
    case "docker":
      // Tầng namespace không bao giờ TỰ sinh mức này — nó thuộc
      // backend Docker (infra/sandbox.ts), nơi câu ghi chú đầy đủ
      // (ảnh, trần cgroup, /work) được soạn riêng theo từng lần
      // chạy. Case này chỉ giữ hàm đầy đủ trên union mức cách ly.
      return "cách ly: hộp Docker dùng-một-lần (mạng tắt, thư mục việc gắn tại /work)";
    case "microvm":
      // Như case docker ở trên: tầng namespace không bao giờ TỰ
      // sinh mức này — nó thuộc backend microVM
      // (infra/microvmSandbox.ts), nơi câu ghi chú đầy đủ (runner,
      // gốc file, trần tài nguyên thật) được soạn riêng theo từng
      // lần chạy. Case này chỉ giữ hàm đầy đủ trên union mức.
      return "cách ly: microVM dùng-một-lần (nhân riêng, mạng tắt ở mức đặc tả, thư mục việc chia sẻ tại /work)";
  }
}

/**
 * Hậu tố ghi chú về MỨC FILE khi việc dừng ở "namespaces" dù đã có
 * mount namespace — sổ sách phải nói rõ vì sao chưa phải jail, không
 * để chủ tưởng mount riêng là đã tách file:
 * - "disabled": chủ tắt riêng mức file (workerFilesystemIsolation).
 * - "infeasible": máy không dựng được gốc file riêng (dò jail hỏng).
 * - "no-workdir": lần bọc này không có thư mục việc để làm vùng ghi.
 * Các mức khác (jail/network/none/off) không dùng hậu tố này: jail đã
 * nói đủ trong câu chính; network/none/off thì mức file không tới
 * lượt bàn (không có mount namespace thì không dựng được gốc riêng).
 */
export type FilesystemNoteKind = "disabled" | "infeasible" | "no-workdir";

export function filesystemNoteSuffix(kind: FilesystemNoteKind): string {
  switch (kind) {
    case "disabled":
      return "cách ly file: đã tắt theo cấu hình (workerFilesystemIsolation=false) — hệ thống file chưa tách, việc vẫn chạm được đường dẫn tuyệt đối";
    case "infeasible":
      return "cách ly file: không khả thi trên máy này (không dựng được gốc file riêng bằng bind mount + chroot) — hệ thống file chưa tách, việc vẫn chạm được đường dẫn tuyệt đối";
    case "no-workdir":
      return "cách ly file: không dựng được cho lần chạy này (thiếu thư mục việc) — hệ thống file chưa tách, việc vẫn chạm được đường dẫn tuyệt đối";
  }
}

/**
 * Hậu tố ghi chú về PHẦN PID khi việc dừng ở mức "jail" dù mức
 * jail+pid đã được nhắm tới — sổ sách phải nói rõ vì sao namespace
 * tiến trình chưa tách, vì khác biệt này là bảo mật thật (dùng
 * chung namespace tiến trình = tiến trình cùng người dùng vẫn gửi
 * tín hiệu qua lại được):
 * - "disabled": chủ tắt riêng phần PID (workerPidIsolation).
 * - "infeasible": máy không tạo được PID namespace trong jail.
 */
export type PidNoteKind = "disabled" | "infeasible";

export function pidNoteSuffix(kind: PidNoteKind): string {
  switch (kind) {
    case "disabled":
      return "cách ly tiến trình: đã tắt theo cấu hình (workerPidIsolation=false) — việc dùng chung namespace tiến trình với máy chủ";
    case "infeasible":
      return "cách ly tiến trình: không khả thi trên máy này (không tạo được PID namespace trong jail) — việc dùng chung namespace tiến trình với máy chủ";
  }
}

/**
 * Hậu tố ghi chú về /proc MỚI ở mức "jail+pid" — mức chỉ khẳng định
 * namespace tiến trình đã tách; chuyện /proc phải nói riêng, đúng
 * sự thật từng máy:
 * - "mounted": script dựng gốc đã gắn /proc mới của chính namespace
 *   đó — ps và /proc trong jail chỉ thấy tiến trình của việc.
 * - "infeasible": nền tảng chặn mount proc trong user namespace
 *   (đã gặp thật: /proc của máy chủ bị gắn khoá trong container,
 *   mount proc thường lẫn subset=pid đều bị từ chối) — jail không
 *   có /proc như mức jail thường; namespace tiến trình vẫn tách
 *   riêng, chỉ là việc không có ps//proc để nhìn.
 */
export type ProcNoteKind = "mounted" | "infeasible";

export function procNoteSuffix(kind: ProcNoteKind): string {
  switch (kind) {
    case "mounted":
      return "/proc trong jail là proc MỚI của namespace tiến trình — ps và /proc chỉ thấy tiến trình của việc";
    case "infeasible":
      return "/proc mới không gắn được trên máy này (nền tảng chặn mount proc trong user namespace) — jail không có /proc như mức jail thường, nhưng namespace tiến trình vẫn tách riêng";
  }
}

/**
 * Tuỳ chọn dựng lệnh khởi chạy — phần liên quan MỨC FILE:
 * - jailPlan: kế hoạch gốc file riêng đã dựng cho việc này (xem
 *   planJail). Có kế hoạch + máy đủ khả năng file → mức jail.
 * - filesystemIntent: ý định theo cấu hình — "disabled" khi chủ tắt
 *   riêng mức file (để câu ghi chú nói đúng lý do dừng ở namespaces);
 *   vắng mặt = không khẳng định gì (đường gọi cũ, ghi chú giữ nguyên).
 */
export interface LaunchOptions {
  jailPlan?: JailPlan;
  filesystemIntent?: "enabled" | "disabled";
  /**
   * Ý định PID namespace theo cấu hình — "disabled" khi chủ tắt
   * riêng phần PID (workerPidIsolation), để ghi chú ở mức jail nói
   * đúng lý do chưa lên jail+pid; "enabled" khi đang bật (khi đó
   * việc dừng ở jail nghĩa là máy không tạo được PID namespace).
   * Vắng mặt = không khẳng định gì (đường gọi cũ, ghi chú giữ
   * nguyên). Chỉ áp dụng khi mức dừng ở "jail".
   */
  pidIntent?: "enabled" | "disabled";
  /**
   * Ghi đè lý do mức file trong ghi chú (bộ bọc dùng khi đã biết lý
   * do cụ thể của lần bọc này — ví dụ chuẩn bị cây gốc lỗi dù máy có
   * khả năng). Chỉ áp dụng khi mức dừng ở "namespaces".
   */
  filesystemNoteOverride?: FilesystemNoteKind;
  /**
   * Lần chạy này được chủ MỞ MẠNG (xem WrapContext.networkAllowed):
   * hàm dựng lệnh bỏ cờ --net khỏi dãy unshare và ghi chú đi qua
   * networkAllowedNote. Bộ bọc truyền xuống từ WrapContext; đường
   * gọi cũ vắng mặt = mạng tắt như cũ.
   */
  networkAllowed?: boolean;
}

/**
 * Câu ghi chú cuối cùng cho một lần khởi chạy: câu gốc theo mức, cộng
 * hậu tố mức file khi dừng ở namespaces mà chưa jail được. MỘT chỗ
 * duy nhất ghép câu để cả hai đường bọc (dòng lệnh + mảng tham số)
 * nói giống hệt nhau.
 */
function composeNote(
  level: IsolationLevel,
  capability: IsolationCapability,
  options?: LaunchOptions,
): string {
  const base = isolationNote(level);
  let composed = base;
  if (level === "namespaces") {
    if (options?.filesystemNoteOverride) {
      composed = `${base}; ${filesystemNoteSuffix(options.filesystemNoteOverride)}`;
    } else if (options?.filesystemIntent === "disabled") {
      composed = `${base}; ${filesystemNoteSuffix("disabled")}`;
    } else if (options?.filesystemIntent === "enabled") {
      if (!capability.filesystem) {
        composed = `${base}; ${filesystemNoteSuffix("infeasible")}`;
      } else {
        // Máy thừa khả năng mà vẫn không jail: chỉ có thể do thiếu kế
        // hoạch gốc (không có thư mục việc cho lần bọc này).
        composed = `${base}; ${filesystemNoteSuffix("no-workdir")}`;
      }
    }
  }
  // Lần chạy được chủ mở mạng: ghi chú phải nói sự thật đó (thay
  // khẳng định "mạng tắt" của câu mức) — xem networkAllowedNote.
  return options?.networkAllowed ? networkAllowedNote(composed) : composed;
}

/**
 * Cờ unshare cho mức ĐẦY ĐỦ (mạng + mount): --user tạo user namespace
 * (không cần root), --map-root-user ánh xạ người dùng hiện tại thành
 * root trong namespace (điều kiện để tách mount namespace), --net là
 * network namespace rỗng, --mount + --propagation private là mount
 * namespace riêng không rò mount ra ngoài, --kill-child để tiến trình
 * con bị giết theo khi unshare CHẾT. LƯU Ý đã kiểm chứng thật: unshare
 * CHẶN SIGTERM trong lúc chờ việc con — gửi SIGTERM thì cả cây vẫn
 * sống; --kill-child chỉ phát huy khi unshare chết thật (ví dụ bị
 * SIGKILL). Vì vậy cả hai worker đều giết bản bọc cách ly bằng
 * SIGKILL khi quá trần, để trần thời gian/đầu ra vẫn trúng đúng việc.
 */
export const UNSHARE_FULL_ARGS: readonly string[] = [
  "--user",
  "--map-root-user",
  "--net",
  "--mount",
  "--propagation",
  "private",
  "--kill-child",
];

/** Cờ unshare cho mức CHỈ MẠNG — đường lùi khi mount namespace không tách được. */
export const UNSHARE_NETWORK_ARGS: readonly string[] = [
  "--user",
  "--map-root-user",
  "--net",
  "--kill-child",
];

/**
 * Cờ unshare THÊM cho PID namespace, chỉ dùng ở mức jail+pid:
 * --pid xin namespace tiến trình mới, --fork là bắt buộc đi kèm —
 * unshare tự nó ở lại namespace cũ, chỉ tiến trình con fork ra mới
 * vào namespace mới và trở thành PID 1 của nó. Tương tác với
 * --kill-child giữ nguyên kỷ luật cũ: unshare vẫn chặn SIGTERM khi
 * chờ việc con, nên cả hai worker vẫn giết bằng SIGKILL; SIGKILL
 * vào unshare → --kill-child kéo việc con (PID 1 của namespace)
 * chết theo, và nhân hệ điều hành tự giết nốt mọi tiến trình còn
 * lại trong PID namespace khi PID 1 của nó chết.
 */
export const UNSHARE_PID_ARGS: readonly string[] = ["--pid", "--fork"];

/**
 * Dãy cờ đầy đủ cho một lần bọc jail: cờ đầy đủ thường, cộng cờ PID
 * (đặt ngay sau, trước chương trình đích) khi kế hoạch có PID
 * namespace.
 */
export function unshareJailArgs(pidNamespace: boolean): string[] {
  return pidNamespace
    ? [...UNSHARE_FULL_ARGS, ...UNSHARE_PID_ARGS]
    : [...UNSHARE_FULL_ARGS];
}

/**
 * Một đường dẫn hệ thống trên máy chủ, đã phân loại để dựng kế hoạch
 * jail: thư mục thật thì bind mount, liên kết mềm (bố cục merged-usr:
 * /bin -> usr/bin...) thì tạo lại đúng liên kết đó trong gốc mới,
 * không có thì bỏ qua.
 */
export interface HostPathInfo {
  /** Đường dẫn tuyệt đối trên máy chủ, ví dụ "/usr", "/bin". */
  path: string;
  kind: "dir" | "symlink" | "other" | "missing";
  /** Đích của liên kết mềm (nguyên văn, ví dụ "usr/bin") — chỉ khi kind là "symlink". */
  linkTarget?: string;
}

/**
 * Kế hoạch dựng GỐC FILE RIÊNG cho đúng một việc — dữ liệu thuần, do
 * planJail dựng từ bố cục máy chủ; script dựng gốc (buildJailSetupScript)
 * và việc chuẩn bị cây thư mục (prepareJailTree) đều đọc từ kế hoạch
 * này, nên test kiểm chứng được toàn bộ hình dạng jail mà không cần
 * máy có unshare.
 */
export interface JailPlan {
  /** Thư mục gốc mới trên máy chủ (điểm chroot vào) — nằm dưới <data>/sandbox/.jail/<tên thư mục việc>/root. */
  rootDir: string;
  /** Thư mục riêng của việc trên máy chủ — gắn tại /work trong gốc mới, vùng ghi DUY NHẤT. */
  workDir: string;
  /** Các thư mục hệ thống gắn bind + remount CHỈ-ĐỌC vào gốc mới. */
  systemBinds: { source: string; name: string }[];
  /** Các liên kết mềm tạo lại trong gốc mới (bố cục merged-usr của máy chủ). */
  symlinks: { name: string; target: string }[];
  /** Tên các nút thiết bị an toàn gắn từng nút vào /dev của gốc mới. */
  devices: string[];
  /** Mọi thư mục phải tồn tại trong cây gốc trước khi gắn (điểm gắn + /work + /tmp + /dev). */
  dirsToCreate: string[];
  /**
   * Lần bọc này có PID namespace riêng hay không (mức jail+pid):
   * quyết định dãy cờ unshare (thêm --pid --fork) ở hàm dựng lệnh
   * khởi chạy. Chỉ true khi máy tạo được PID namespace trong jail
   * VÀ công tắc workerPidIsolation đang bật.
   */
  pidNamespace: boolean;
  /**
   * Script dựng gốc có gắn /proc MỚI của PID namespace vào gốc hay
   * không — chỉ có nghĩa khi pidNamespace true và nền tảng cho
   * mount proc (dò riêng, vì có nền tảng cho tạo PID namespace
   * nhưng chặn mount proc). false = jail không có /proc như trước.
   */
  mountProc: boolean;
}

/** Các đường dẫn hệ ứng viên cho gốc jail — đủ cho một gốc tối thiểu chạy được lệnh thường. */
export const JAIL_SYSTEM_CANDIDATES: readonly string[] = [
  "/usr",
  "/etc",
  "/bin",
  "/sbin",
  "/lib",
  "/lib32",
  "/lib64",
  "/libx32",
];

/** Các nút thiết bị an toàn được gắn vào jail — không gắn cả /dev (tránh lộ thiết bị thật). */
export const JAIL_DEVICE_NAMES: readonly string[] = [
  "null",
  "zero",
  "full",
  "random",
  "urandom",
];

/** Tên thư mục con chứa cây gốc jail, nằm cạnh các thư mục việc dưới gốc hộp cát. */
export const JAIL_DIR_NAME = ".jail";

/**
 * Đường dẫn gốc jail của một việc, suy từ thư mục việc của nó: thư
 * mục việc là <gốc hộp cát>/<tên việc>, gốc jail là
 * <gốc hộp cát>/.jail/<tên việc>/root — NẰM NGOÀI thư mục việc để
 * cây gốc không lẫn vào vùng việc ghi (và bộ kiểm kê sản phẩm đầu ra
 * chỉ quét thư mục việc nên không thấy cây gốc).
 */
export function jailRootDirFor(workDir: string): string {
  return join(dirname(workDir), JAIL_DIR_NAME, basename(workDir), "root");
}

/**
 * Dựng kế hoạch jail từ bố cục máy chủ đã phân loại — hàm THUẦN:
 * thư mục thật thành bind chỉ-đọc, liên kết mềm thành liên kết tạo
 * lại, "other"/"missing" bỏ qua. Điểm gắn của mỗi bind là
 * <rootDir>/<tên cuối của đường dẫn>. Tuỳ chọn pid (tham số cuối,
 * vắng mặt = tắt cả hai): pidNamespace = lần bọc này tách PID
 * namespace; mountProc = script gắn thêm /proc mới (chỉ có nghĩa
 * khi pidNamespace bật — không có PID namespace riêng thì proc mới
 * cũng không gắn được, nên planJail tự ép mountProc về false nếu
 * pidNamespace tắt, giữ kế hoạch luôn nhất quán).
 */
export function planJail(
  rootDir: string,
  workDir: string,
  hostPaths: readonly HostPathInfo[],
  devices: readonly string[],
  pid?: { pidNamespace?: boolean; mountProc?: boolean },
): JailPlan {
  const systemBinds: JailPlan["systemBinds"] = [];
  const symlinks: JailPlan["symlinks"] = [];
  for (const info of hostPaths) {
    const name = basename(info.path);
    if (info.kind === "dir") {
      systemBinds.push({ source: info.path, name });
    } else if (info.kind === "symlink" && info.linkTarget !== undefined) {
      symlinks.push({ name, target: info.linkTarget });
    }
  }
  const pidNamespace = pid?.pidNamespace === true;
  const mountProc = pidNamespace && pid?.mountProc === true;
  const dirsToCreate = [
    rootDir,
    join(rootDir, "work"),
    join(rootDir, "tmp"),
    join(rootDir, "dev"),
    ...(mountProc ? [join(rootDir, "proc")] : []),
    ...systemBinds.map((bind) => join(rootDir, bind.name)),
  ];
  return {
    rootDir,
    workDir,
    systemBinds,
    symlinks,
    devices: [...devices],
    dirsToCreate,
    pidNamespace,
    mountProc,
  };
}

/**
 * Script dựng gốc jail — chạy bằng `sh -c` BÊN TRONG unshare (đã có
 * user + mount namespace), nhận $1 = rootDir, $2 = workDir, phần "$@
 * còn lại là argv đích của việc. Script làm, theo thứ tự:
 * 1. Tự bind gốc jail lên chính nó (điều kiện để chroot/mount ổn định).
 * 2. Bind từng thư mục hệ thống (thử --bind, lùi --rbind: trên một số
 *    hệ thống file, bind thường một thư mục bị lỗi trong khi rbind
 *    được — kiểm chứng thật trên overlayfs) rồi remount CHỈ-ĐỌC.
 * 3. Bind từng nút thiết bị an toàn vào /dev của gốc.
 * 4. Bind thư mục việc vào /work (gắn SAU các remount chỉ-đọc để giữ
 *    quyền ghi) — vùng ghi duy nhất.
 * 5. Khi kế hoạch có mountProc: gắn /proc MỚI của PID namespace của
 *    chính lần chạy này vào $ROOT/proc (procfs mới chỉ chứa tiến
 *    trình trong namespace). Bước này chỉ có mặt khi bộ dò PID đã
 *    kết luận gắn được trên máy này — dò không được thì kế hoạch
 *    không có bước này và jail không có /proc như trước.
 * 6. HOME=/work, chroot vào gốc, một vỏ trampoline `cd /work` rồi
 *    exec đúng argv đích (chroot tự chdir về "/" nên phải cd lại
 *    trong gốc; argv đi qua "$@" nên không bị diễn giải lại).
 * Mọi bước mount hỏng đều `exit <mã riêng>` — thà việc failed rõ lý
 * do còn hơn chạy tiếp với hàng rào dựng dở. Các mã riêng giúp tra
 * được bước nào hỏng khi đọc đầu ra của việc.
 */
export function buildJailSetupScript(plan: JailPlan): string {
  const lines: string[] = [
    'ROOT="$1"; WORK="$2"; shift 2',
    'mount --bind "$ROOT" "$ROOT" || exit 31',
  ];
  let code = 32;
  for (const bind of plan.systemBinds) {
    lines.push(
      `mount --bind ${bind.source} "$ROOT/${bind.name}" 2>/dev/null || mount --rbind ${bind.source} "$ROOT/${bind.name}" || exit ${code}`,
    );
    code += 1;
    lines.push(
      `mount -o remount,ro,bind "$ROOT/${bind.name}" || exit ${code}`,
    );
    code += 1;
  }
  for (const device of plan.devices) {
    lines.push(
      `mount --bind "/dev/${device}" "$ROOT/dev/${device}" || exit ${code}`,
    );
    code += 1;
  }
  lines.push(`mount --bind "$WORK" "$ROOT/work" || exit ${code}`);
  if (plan.mountProc) {
    code += 1;
    lines.push(`mount -t proc proc "$ROOT/proc" || exit ${code}`);
  }
  lines.push("export HOME=/work");
  // Mã 99 cho bước cd của trampoline: nằm NGOÀI dãy mã tuần tự của
  // các bước mount (dãy này dài tuỳ số bind/thiết bị/proc — trước
  // đây mã cứng 39 đã trùng với một bước gắn thiết bị khi máy có đủ
  // 5 nút /dev, làm mã thoát hết riêng để tra cứu).
  lines.push(
    `exec chroot "$ROOT" /bin/sh -c 'cd /work || exit 99; exec "$@"' ai-os-job "$@"`,
  );
  return lines.join("\n");
}

/**
 * Mức + câu ghi chú cho một lần khởi chạy JAIL — MỘT chỗ duy nhất
 * quyết định, để cả hai đường bọc nói giống hệt nhau:
 * - Kế hoạch có PID namespace → mức "jail+pid", câu gốc của mức đó
 *   cộng hậu tố /proc theo đúng sự thật của kế hoạch (gắn được /
 *   nền tảng chặn).
 * - Không có → mức "jail"; khi ý định PID được khẳng định qua
 *   options.pidIntent, cộng hậu tố nói rõ lý do chưa tách namespace
 *   tiến trình (đã tắt theo cấu hình / không khả thi trên máy này).
 *   Đường gọi cũ không truyền pidIntent thì ghi chú giữ nguyên.
 */
function composeJailNote(
  plan: JailPlan,
  options?: LaunchOptions,
): { level: IsolationLevel; note: string } {
  let composed: { level: IsolationLevel; note: string };
  if (plan.pidNamespace) {
    composed = {
      level: "jail+pid",
      note: `${isolationNote("jail+pid")}; ${procNoteSuffix(
        plan.mountProc ? "mounted" : "infeasible",
      )}`,
    };
  } else {
    const base = isolationNote("jail");
    if (options?.pidIntent === "disabled") {
      composed = { level: "jail", note: `${base}; ${pidNoteSuffix("disabled")}` };
    } else if (options?.pidIntent === "enabled") {
      composed = {
        level: "jail",
        note: `${base}; ${pidNoteSuffix("infeasible")}`,
      };
    } else {
      composed = { level: "jail", note: base };
    }
  }
  // Lần chạy được chủ mở mạng: mức jail giữ nguyên cấu trúc (gốc
  // file + namespace tiến trình) nhưng ghi chú phải nói mạng BẬT —
  // xem networkAllowedNote.
  return options?.networkAllowed
    ? { level: composed.level, note: networkAllowedNote(composed.note) }
    : composed;
}

/**
 * Dựng lệnh khởi chạy MỨC JAIL cho đường DÒNG LỆNH (worker shell):
 * unshare <cờ đầy đủ (+ cờ PID khi kế hoạch có)> sh -c <script dựng
 * gốc> ai-os-jail <root> <work> sh -c <lệnh> — đích cuối vẫn là
 * `sh -c <lệnh gốc>` nhưng chạy trong gốc file riêng, cwd /work.
 */
export function buildJailLaunch(
  commandLine: string,
  plan: JailPlan,
  options?: LaunchOptions,
): IsolatedLaunch {
  const { level, note } = composeJailNote(plan, options);
  const jailArgs = unshareJailArgs(plan.pidNamespace);
  return {
    file: "unshare",
    args: [
      // Mở mạng theo cấu hình chủ: bỏ đúng cờ --net, jail (mount +
      // chroot + PID) không phụ thuộc gì vào network namespace.
      ...(options?.networkAllowed ? withoutNetworkFlag(jailArgs) : jailArgs),
      "sh",
      "-c",
      buildJailSetupScript(plan),
      "ai-os-jail",
      plan.rootDir,
      plan.workDir,
      "sh",
      "-c",
      commandLine,
    ],
    level,
    note,
  };
}

/**
 * Dựng lệnh khởi chạy MỨC JAIL cho đường MẢNG THAM SỐ (worker
 * agent): như buildJailLaunch nhưng argv đích của việc nằm nguyên
 * vẹn sau (root, work) — script dựng gốc chuyển tiếp qua "$@" tới
 * trampoline trong chroot, không phần tử nào bị nối chuỗi.
 */
export function buildJailArgvLaunch(
  argv: readonly string[],
  plan: JailPlan,
  options?: LaunchOptions,
): IsolatedLaunch {
  const { level, note } = composeJailNote(plan, options);
  const jailArgs = unshareJailArgs(plan.pidNamespace);
  return {
    file: "unshare",
    args: [
      ...(options?.networkAllowed ? withoutNetworkFlag(jailArgs) : jailArgs),
      "sh",
      "-c",
      buildJailSetupScript(plan),
      "ai-os-jail",
      plan.rootDir,
      plan.workDir,
      ...argv,
    ],
    level,
    note,
  };
}

/**
 * Dựng lệnh khởi chạy từ khả năng của máy — hàm THUẦN, test kiểm chứng
 * cấu trúc mà không cần máy có unshare thật:
 * - Đủ khả năng + có kế hoạch jail: mức jail (xem buildJailLaunch).
 * - Đủ mạng + mount: unshare <cờ đầy đủ> sh -c <lệnh>.
 * - Chỉ mạng: unshare <cờ mạng> sh -c <lệnh>.
 * - Không khả năng: sh -c <lệnh> như cũ (lùi về cổng môi trường).
 */
export function buildIsolatedLaunch(
  commandLine: string,
  capability: IsolationCapability,
  options?: LaunchOptions,
): IsolatedLaunch {
  const level = levelForCapability(capability);
  if ((level === "jail" || level === "jail+pid") && options?.jailPlan) {
    return buildJailLaunch(commandLine, options.jailPlan, options);
  }
  const effectiveLevel: IsolationLevel =
    level === "jail" || level === "jail+pid" ? "namespaces" : level;
  // Mở mạng theo cấu hình chủ mà máy chỉ tách được mạng: lớp cách
  // ly duy nhất của mức "network" chính là mạng — mở mạng thì không
  // còn lớp nào, mức thật của lần chạy là "none" (chỉ cổng môi
  // trường), ghi chú mang tiền tố mạng BẬT. Không được ghi "network"
  // cho một lần chạy dùng mạng máy chủ.
  if (options?.networkAllowed && effectiveLevel === "network") {
    return {
      file: "sh",
      args: ["-c", commandLine],
      level: "none",
      note: composeNote("none", capability, options),
    };
  }
  const note = composeNote(effectiveLevel, capability, options);
  if (effectiveLevel === "namespaces") {
    return {
      file: "unshare",
      args: [
        ...(options?.networkAllowed
          ? withoutNetworkFlag(UNSHARE_FULL_ARGS)
          : UNSHARE_FULL_ARGS),
        "sh",
        "-c",
        commandLine,
      ],
      level: effectiveLevel,
      note,
    };
  }
  if (effectiveLevel === "network") {
    return {
      file: "unshare",
      args: [...UNSHARE_NETWORK_ARGS, "sh", "-c", commandLine],
      level: effectiveLevel,
      note,
    };
  }
  return { file: "sh", args: ["-c", commandLine], level: effectiveLevel, note };
}

/**
 * Tách argv thành (chương trình, phần tham số còn lại) cho trường hợp
 * KHÔNG bọc namespace: worker cứ spawn đúng chương trình gốc như cũ.
 * argv rỗng là lỗi lập trình của phía gọi (không có gì để chạy) — ném
 * lỗi rõ ràng thay vì sinh lệnh khởi chạy vô nghĩa.
 */
function splitArgv(argv: readonly string[]): {
  file: string;
  args: string[];
} {
  const head = argv[0];
  if (head === undefined) {
    throw new Error(
      "Không bọc được argv rỗng: phải có ít nhất tên chương trình.",
    );
  }
  return { file: head, args: argv.slice(1) };
}

/**
 * Dựng lệnh khởi chạy cho worker spawn theo MẢNG THAM SỐ (worker
 * agent) — hàm THUẦN như buildIsolatedLaunch: có khả năng thì đặt
 * `unshare <cờ>` ra NGOÀI CÙNG, argv gốc nguyên vẹn ở cuối dãy; không
 * khả năng thì trả argv tách đầu như cũ (lùi về cổng môi trường).
 *
 * Thứ tự bọc khi worker agent CŨNG có trần bộ nhớ: worker tự bọc
 * ulimit vào argv TRƯỚC (vỏ `sh -c 'ulimit -v ...; exec "$@"'` — xem
 * infra/agentWorker.ts), tầng này bọc unshare ra ngoài argv đó. Cấu
 * trúc cuối cùng: unshare → sh (đặt ulimit) → exec → agent. Nhờ vậy
 * ulimit áp bên TRONG namespace cho đúng tiến trình agent (exec thay
 * thế tiến trình, không thêm lớp), còn `--kill-child` của unshare giữ
 * cho trần thời gian/trần đầu ra của worker — vốn giết tiến trình con
 * trực tiếp (lúc này là unshare) — vẫn kéo theo đúng agent.
 */
export function buildIsolatedArgvLaunch(
  argv: readonly string[],
  capability: IsolationCapability,
  options?: LaunchOptions,
): IsolatedLaunch {
  const level = levelForCapability(capability);
  if ((level === "jail" || level === "jail+pid") && options?.jailPlan) {
    return buildJailArgvLaunch(argv, options.jailPlan, options);
  }
  const effectiveLevel: IsolationLevel =
    level === "jail" || level === "jail+pid" ? "namespaces" : level;
  // Như đường dòng lệnh: mở mạng + máy chỉ tách được mạng → mức
  // thật là "none", argv chạy trực tiếp, ghi chú nói rõ.
  if (options?.networkAllowed && effectiveLevel === "network") {
    const { file, args } = splitArgv(argv);
    return {
      file,
      args,
      level: "none",
      note: composeNote("none", capability, options),
    };
  }
  const note = composeNote(effectiveLevel, capability, options);
  if (effectiveLevel === "namespaces") {
    return {
      file: "unshare",
      args: [
        ...(options?.networkAllowed
          ? withoutNetworkFlag(UNSHARE_FULL_ARGS)
          : UNSHARE_FULL_ARGS),
        ...argv,
      ],
      level: effectiveLevel,
      note,
    };
  }
  if (effectiveLevel === "network") {
    return {
      file: "unshare",
      args: [...UNSHARE_NETWORK_ARGS, ...argv],
      level: effectiveLevel,
      note,
    };
  }
  const { file, args } = splitArgv(argv);
  return { file, args, level: effectiveLevel, note };
}

/**
 * Bộ dò khả năng: chạy một chương trình và trả true nếu nó thoát 0.
 * Tiêm được để test điều khiển kết quả dò mà không phụ thuộc máy thật.
 */
export type CommandProbe = (file: string, args: string[]) => Promise<boolean>;

/** Trần thời gian cho một lần dò — dò là việc phụ, không được treo worker. */
const PROBE_TIMEOUT_MS = 3000;

/** Bộ dò thật: chạy lệnh bằng execFile, lỗi/khác 0/quá hạn đều là false. */
export const systemProbe: CommandProbe = (file, args) =>
  new Promise((resolve) => {
    execFile(file, args, { timeout: PROBE_TIMEOUT_MS }, (error) => {
      resolve(error === null);
    });
  });

/**
 * Dò khả năng cách ly của máy bằng cách chạy `unshare ... true` — lệnh
 * `true` vô hại, chỉ để kiểm tra namespace có TẠO được không. Thử mức
 * đầy đủ trước, rồi lùi xuống mức chỉ-mạng. Mọi lỗi (thiếu unshare,
 * kernel/AppArmor chặn user namespace...) đều kết luận "không khả
 * năng" ở mức tương ứng — không bao giờ ném lỗi ra ngoài.
 */
export async function detectIsolationCapability(
  probe: CommandProbe,
): Promise<IsolationCapability> {
  if (await probe("unshare", [...UNSHARE_FULL_ARGS, "true"])) {
    return { network: true, mount: true };
  }
  if (await probe("unshare", [...UNSHARE_NETWORK_ARGS, "true"])) {
    return { network: true, mount: false };
  }
  return { network: false, mount: false };
}

/**
 * Bộ dò khả năng JAIL: dựng thử một gốc file riêng tạm thời và chạy
 * một lệnh vô hại trong đó; true = thoát 0. Tiêm được như CommandProbe
 * để test không phụ thuộc máy thật.
 */
export type JailProbe = () => Promise<boolean>;

/**
 * Phân loại bố cục máy chủ cho kế hoạch jail: lstat từng đường dẫn ứng
 * viên (theo liên kết, không đi xuyên) + readlink cho liên kết mềm.
 * Lỗi đọc (đường dẫn biến mất giữa chừng...) coi là "missing" — jail
 * thiếu một thư mục hệ thống còn hơn làm hỏng cả lần bọc.
 */
export function detectHostLayout(
  candidates: readonly string[] = JAIL_SYSTEM_CANDIDATES,
): HostPathInfo[] {
  return candidates.map((path) => {
    try {
      const stat = lstatSync(path);
      if (stat.isSymbolicLink()) {
        return {
          path,
          kind: "symlink" as const,
          linkTarget: readlinkSyncSafe(path),
        };
      }
      return {
        path,
        kind: stat.isDirectory() ? ("dir" as const) : ("other" as const),
      };
    } catch {
      return { path, kind: "missing" as const };
    }
  });
}

function readlinkSyncSafe(path: string): string | undefined {
  try {
    return readlinkSync(path);
  } catch {
    return undefined;
  }
}

/** Các nút thiết bị an toàn THỰC SỰ có trên máy này (trong JAIL_DEVICE_NAMES). */
export function detectJailDevices(): string[] {
  return JAIL_DEVICE_NAMES.filter((name) => existsSync(join("/dev", name)));
}

/**
 * Chuẩn bị CÂY GỐC jail trên đĩa theo kế hoạch: tạo mọi thư mục điểm
 * gắn, tạo lại các liên kết mềm, và tạo file rỗng làm điểm gắn cho
 * từng nút thiết bị. Mọi thao tác đều chịu được "đã tồn tại" (cây của
 * một việc được dùng lại qua các lần thử lại của việc đó) — lỗi thật
 * (không ghi được...) thì ném ra để bộ bọc lùi mức sạch sẽ.
 */
export async function prepareJailTree(plan: JailPlan): Promise<void> {
  for (const dir of plan.dirsToCreate) {
    await mkdir(dir, { recursive: true });
  }
  for (const link of plan.symlinks) {
    const linkPath = join(plan.rootDir, link.name);
    try {
      const stat = lstatSync(linkPath);
      if (stat.isSymbolicLink()) {
        continue;
      }
      // Có thứ khác chiếm chỗ (thư mục rỗng từ lần chuẩn bị theo bố
      // cục cũ...) — dọn đi để tạo liên kết đúng.
      await rm(linkPath, { recursive: true, force: true });
    } catch {
      // Chưa tồn tại — đúng trường hợp thường, tạo mới bên dưới.
    }
    await symlink(link.target, linkPath);
  }
  for (const device of plan.devices) {
    const devicePath = join(plan.rootDir, "dev", device);
    if (!existsSync(devicePath)) {
      await writeFile(devicePath, "");
    }
  }
}

/** Trần thời gian cho bộ dò jail — dựng gốc thử tốn hơn `true` thường một chút. */
const JAIL_PROBE_TIMEOUT_MS = 8000;

/**
 * Chạy lệnh `true` trong một jail TẠM dựng bằng ĐÚNG kế hoạch +
 * script sản xuất sẽ dùng (tuỳ chọn pid truyền vào kế hoạch), rồi
 * dọn cây tạm. Đây là động cơ chung của các bộ dò mức jail: bất kỳ
 * lỗi nào (mount bị từ chối, chroot không được...) đều là false —
 * khả năng cách ly là chuyện "được thì dùng", không bao giờ ném
 * lỗi ra ngoài.
 */
async function runTempJailLaunch(
  pid: { pidNamespace?: boolean; mountProc?: boolean } | undefined,
  tag: string,
): Promise<boolean> {
  const base = join(
    tmpdir(),
    `ai-os-${tag}-probe-${process.pid}-${Date.now()}`,
  );
  try {
    const workDir = join(base, "work");
    const rootDir = join(base, "root");
    await mkdir(workDir, { recursive: true });
    const plan = planJail(
      rootDir,
      workDir,
      detectHostLayout(),
      detectJailDevices(),
      pid,
    );
    await prepareJailTree(plan);
    const launch = buildJailLaunch("true", plan);
    return await new Promise<boolean>((resolve) => {
      execFile(
        launch.file,
        launch.args,
        { timeout: JAIL_PROBE_TIMEOUT_MS },
        (error) => {
          resolve(error === null);
        },
      );
    });
  } catch {
    return false;
  } finally {
    await rm(base, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Bộ dò jail THẬT: dựng một cây gốc tạm và chạy lệnh `true` trong
 * jail thường (không PID namespace) — xem runTempJailLaunch.
 */
export const systemJailProbe: JailProbe = () =>
  runTempJailLaunch(undefined, "jail");

/** Kết luận của bộ dò PID: tách được namespace tiến trình không, và gắn được /proc mới không. */
export interface PidCapability {
  pid: boolean;
  proc: boolean;
}

/**
 * Bộ dò khả năng PID: chạy thử jail tạm theo biến thể PID. Tiêm
 * được như CommandProbe để test không phụ thuộc máy thật.
 */
export type PidProbe = () => Promise<PidCapability>;

/**
 * Bộ dò PID THẬT, hai nấc — vì hai khả năng này tách rời nhau trên
 * thực tế (gặp thật: máy tạo được PID namespace nhưng nền tảng
 * chặn mount proc trong user namespace):
 * 1. Jail tạm có PID namespace + gắn /proc mới: chạy được → cả hai
 *    đều có.
 * 2. Jail tạm chỉ có PID namespace (không bước gắn proc): chạy
 *    được → có namespace tiến trình, không có /proc mới.
 * Cả hai đều hỏng → không có PID namespace trong jail trên máy này.
 */
export const systemPidProbe: PidProbe = async () => {
  if (
    await runTempJailLaunch(
      { pidNamespace: true, mountProc: true },
      "pid-proc",
    )
  ) {
    return { pid: true, proc: true };
  }
  if (
    await runTempJailLaunch({ pidNamespace: true, mountProc: false }, "pid")
  ) {
    return { pid: true, proc: false };
  }
  return { pid: false, proc: false };
};

export interface UnshareIsolatorOptions {
  /**
   * Công tắc cấu hình (PolicyConfig.workerIsolation): false = tắt hẳn
   * tầng cách ly — wrap() trả ngay lệnh thường kèm mức "off", không dò
   * máy, không bọc namespace.
   */
  enabled: boolean;
  /**
   * Công tắc RIÊNG cho mức file (PolicyConfig.workerFilesystemIsolation):
   * false = không dò jail, không dựng gốc riêng — việc dừng ở mức
   * namespaces/network như trước, ghi chú nói rõ đã tắt theo cấu hình.
   * Vắng mặt = bật (mặc định của cấu hình).
   */
  filesystemEnabled?: boolean;
  /**
   * Công tắc RIÊNG cho PID namespace trong jail
   * (PolicyConfig.workerPidIsolation): false = không dò PID, kế
   * hoạch jail không có namespace tiến trình — việc dừng ở mức
   * jail thường, ghi chú nói rõ đã tắt theo cấu hình. Vắng mặt =
   * bật (mặc định của cấu hình). Chỉ có nghĩa khi mức file đang bật
   * và mức jail khả thi.
   */
  pidEnabled?: boolean;
  /** Bộ dò khả năng; mặc định là bộ dò thật trên máy. Test tiêm bản giả. */
  probe?: CommandProbe;
  /** Bộ dò khả năng jail; mặc định là bộ dò thật. Test tiêm bản giả. */
  jailProbe?: JailProbe;
  /** Bộ dò khả năng PID trong jail; mặc định là bộ dò thật. Test tiêm bản giả. */
  pidProbe?: PidProbe;
  /** Bố cục máy chủ cho kế hoạch jail; mặc định tự dò thật. Test tiêm bố cục giả. */
  hostLayout?: HostPathInfo[];
  /** Nút thiết bị cho kế hoạch jail; mặc định tự dò thật. Test tiêm danh sách giả. */
  devices?: string[];
}

/**
 * Bộ bọc cách ly bằng unshare. Kết quả dò được NHỚ (cache) sau lần bọc
 * đầu tiên: khả năng của máy không đổi giữa các việc, dò lại mỗi việc
 * chỉ tốn thêm một tiến trình con vô ích.
 */
export class UnshareIsolator implements JobIsolator {
  private capabilityPromise: Promise<IsolationCapability> | null = null;

  constructor(private readonly options: UnshareIsolatorOptions) {}

  /** Mức file có đang được bật theo cấu hình hay không (vắng mặt = bật). */
  private get filesystemEnabled(): boolean {
    return this.options.filesystemEnabled !== false;
  }

  /** Phần PID namespace có đang được bật theo cấu hình hay không (vắng mặt = bật). */
  private get pidEnabled(): boolean {
    return this.options.pidEnabled !== false;
  }

  /**
   * Khả năng của máy — dò một lần rồi nhớ, dùng chung cho cả hai
   * đường bọc. Dò jail chỉ chạy khi: tầng đang bật + mức file đang
   * bật + máy đã có mạng + mount (thiếu mount namespace thì không
   * dựng được gốc riêng, dò jail chỉ tốn công). Dò PID chỉ chạy
   * thêm khi mức jail đã khả thi và phần PID đang bật (không jail
   * thì không có chuyện PID namespace trong jail).
   */
  private resolveCapability(): Promise<IsolationCapability> {
    this.capabilityPromise ??= (async () => {
      const base = await detectIsolationCapability(
        this.options.probe ?? systemProbe,
      );
      if (!base.network || !base.mount || !this.filesystemEnabled) {
        return base;
      }
      const filesystem = await (this.options.jailProbe ?? systemJailProbe)();
      if (!filesystem || !this.pidEnabled) {
        return { ...base, filesystem };
      }
      const pidCap = await (this.options.pidProbe ?? systemPidProbe)();
      return { ...base, filesystem, pid: pidCap.pid, pidProc: pidCap.proc };
    })();
    return this.capabilityPromise;
  }

  /**
   * Dựng kế hoạch jail cho một lần bọc: cần thư mục việc (vùng ghi)
   * trong bối cảnh. Không có thư mục việc, hoặc chuẩn bị cây gốc lỗi
   * (đĩa đầy, quyền lạ...) → trả null để đường bọc lùi xuống mức
   * namespaces kèm ghi chú rõ lý do — KHÔNG bao giờ để lỗi chuẩn bị
   * jail làm hỏng một việc vốn chạy được ở mức namespace.
   */
  private async resolveJailPlan(
    capability: IsolationCapability,
    context?: WrapContext,
  ): Promise<JailPlan | null> {
    if (!capability.filesystem || !context?.workDir) {
      return null;
    }
    try {
      // Đường dẫn trong kế hoạch PHẢI tuyệt đối: script dựng gốc chạy
      // bằng tiến trình worker mà cwd là chính thư mục việc, nên một
      // thư mục việc tương đối (kiểu --data ./data — thư mục dữ liệu
      // mặc định .ai-os-data cũng là tương đối) sẽ bị diễn giải lại
      // theo gốc sai và mount trỏ vào hư không (lỗi thật, bắt được khi
      // kiểm chứng bản cài v0.2.0: "mount point does not exist").
      const workDir = resolve(context.workDir);
      const plan = planJail(
        jailRootDirFor(workDir),
        workDir,
        this.options.hostLayout ?? detectHostLayout(),
        this.options.devices ?? detectJailDevices(),
        {
          pidNamespace: capability.pid === true,
          mountProc: capability.pidProc === true,
        },
      );
      await prepareJailTree(plan);
      return plan;
    } catch {
      return null;
    }
  }

  /**
   * Tuỳ chọn mức file truyền xuống hàm dựng lệnh thuần — gồm cả lý do
   * cụ thể khi máy có khả năng jail, có thư mục việc, mà vẫn không
   * dựng được kế hoạch (chuẩn bị cây gốc lỗi): ghi "infeasible" thay
   * vì đổ cho thiếu thư mục việc.
   */
  private launchOptions(
    plan: JailPlan | null,
    capability: IsolationCapability,
    context?: WrapContext,
  ): LaunchOptions {
    return {
      filesystemIntent: this.filesystemEnabled ? "enabled" : "disabled",
      pidIntent: this.pidEnabled ? "enabled" : "disabled",
      ...(context?.networkAllowed ? { networkAllowed: true } : {}),
      ...(plan ? { jailPlan: plan } : {}),
      ...(plan === null && capability.filesystem && context?.workDir
        ? { filesystemNoteOverride: "infeasible" as const }
        : {}),
    };
  }

  async wrap(
    commandLine: string,
    context?: WrapContext,
  ): Promise<IsolatedLaunch> {
    if (!this.options.enabled) {
      return {
        file: "sh",
        args: ["-c", commandLine],
        level: "off",
        note:
          context?.networkAllowed === true
            ? networkAllowedNote(isolationNote("off"))
            : isolationNote("off"),
      };
    }
    const capability = await this.resolveCapability();
    const plan = await this.resolveJailPlan(capability, context);
    return buildIsolatedLaunch(
      commandLine,
      capability,
      this.launchOptions(plan, capability, context),
    );
  }

  async wrapArgv(
    argv: readonly string[],
    context?: WrapContext,
  ): Promise<IsolatedLaunch> {
    if (!this.options.enabled) {
      // Tắt theo cấu hình: không dò máy, trả argv nguyên trạng kèm mức
      // "off" — worker spawn đúng chương trình gốc như khi chưa có
      // tầng cách ly, nhưng sổ sách vẫn ghi rõ là đã tắt.
      const { file, args } = splitArgv(argv);
      return {
        file,
        args,
        level: "off",
        note:
          context?.networkAllowed === true
            ? networkAllowedNote(isolationNote("off"))
            : isolationNote("off"),
      };
    }
    const capability = await this.resolveCapability();
    const plan = await this.resolveJailPlan(capability, context);
    return buildIsolatedArgvLaunch(
      argv,
      capability,
      this.launchOptions(plan, capability, context),
    );
  }
}
