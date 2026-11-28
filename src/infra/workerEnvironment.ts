// Cổng môi trường worker (infra) — nơi DUY NHẤT giữ chính sách "thắt
// chặt môi trường chạy" cho worker shell. Mọi worker cần chạy một việc
// đều phải xin bối cảnh từ cổng này, nên luật không bị rải rác:
//
// 1) Thư mục làm việc RIÊNG cho từng việc: <gốc hộp cát>/<jobId>/, với
//    gốc hộp cát nằm dưới thư mục dữ liệu của OS (main.ts đặt là
//    <data>/sandbox). Lệnh chạy với cwd ở đó — file ghi
//    theo đường dẫn tương đối rơi vào thư mục riêng, không rơi vào thư
//    mục của OS hay thư mục của tiến trình cha.
// 2) Biến môi trường bị GỘT: chỉ một danh sách an toàn tối thiểu được
//    giữ lại (PATH, LANG, TZ, USER lấy từ môi trường cha) và HOME được
//    trỏ vào thư mục riêng của việc. MỌI biến khác của tiến trình cha —
//    đặc biệt các biến dạng *KEY*, *TOKEN*, *SECRET*, *PASSWORD* —
//    không được truyền xuống worker.
//
// Nói trung thực: đây là THẮT CHẶT, không phải hộp cát hoàn chỉnh —
// việc vẫn chạy bằng quyền của tiến trình OS, vẫn ghi được ra đường dẫn
// tuyệt đối ngoài thư mục riêng và vẫn chạm được mạng. Cách ly ở mức hệ
// điều hành (chroot/container/namespace) là bước sau, chưa có ở đây.
//
// WORKTREE: việc có thư mục nguồn (Job.worktreeSource) được cổng này
// chuẩn bị thêm một BẢN SAO RIÊNG của nguồn (xem infra/fileWorktree.ts)
// và thư mục làm việc của lần chạy là chính bản sao đó — nguồn không
// bao giờ bị việc ghi vào, thay đổi chỉ nằm ở bản sao cho tới khi nhân
// tính bảng kê và dọn bản sao sau lần chạy. Cổng này là nơi DUY NHẤT
// tạo bản sao, như nó là nơi duy nhất chọn thư mục chạy.
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Job } from "../domain/job.js";
import { prepareWorktreeCopy } from "./fileWorktree.js";
import { jobDirName } from "./jobDir.js";

// Xuất lại quy ước tên thư mục việc (định nghĩa ở infra/jobDir.ts)
// để các đường import cũ không phải đổi — một quy ước, một nơi giữ.
export { jobDirName };

/** Bối cảnh chạy đã thắt chặt cho đúng một việc. */
export interface WorkerLaunchContext {
  /** Thư mục làm việc riêng của việc (đã được tạo sẵn). */
  cwd: string;
  /** Bộ biến môi trường ĐÃ GỘT — chỉ chứa danh sách an toàn + HOME riêng. */
  env: Record<string, string>;
}

/**
 * Cổng (port) chuẩn bị môi trường chạy: worker chỉ biết xin bối cảnh qua
 * cổng này, không tự đọc process.env hay tự chọn thư mục chạy. Nhận cả
 * HỒ SƠ VIỆC (không chỉ id) vì bối cảnh chạy phụ thuộc vào việc: việc
 * worktree cần bản sao của thư mục nguồn của chính nó, theo đúng số
 * lần đã thử của nó.
 */
export interface WorkerEnvironment {
  prepare(job: Job): Promise<WorkerLaunchContext>;
}

/**
 * Cấu hình phần WORKTREE của cổng môi trường: vắng mặt (không truyền)
 * nghĩa là cổng này KHÔNG lắp quản lý worktree — việc worktree tới
 * cổng sẽ bị từ chối rõ ràng thay vì chạy sai thư mục. Điểm lắp ráp
 * thật luôn truyền cấu hình này.
 */
export interface WorkerEnvironmentWorktreeOptions {
  /**
   * Thư mục dữ liệu của OS: hàng rào chống chồng lấp với thư mục
   * nguồn (xem validateWorktreeSourceDir ở infra/fileWorktree.ts).
   */
  dataDir?: string;
  /** Thư mục nhà của người dùng (hàng rào nguồn = nhà); mặc định tự dò bằng os.homedir(). */
  homeDir?: string;
  /** Trần kích thước một bản sao (byte); mặc định MAX_WORKTREE_COPY_BYTES. Tiêm nhỏ trong test. */
  maxCopyBytes?: number;
}

/**
 * Các biến môi trường cha được phép đi qua cổng — danh sách an toàn tối
 * thiểu để lệnh shell thường vẫn chạy được (tìm lệnh, ngôn ngữ, múi giờ,
 * tên người dùng). HOME không nằm trong danh sách này vì nó bị THAY bằng
 * thư mục riêng của việc (xem prepare).
 */
const PASSTHROUGH_KEYS = ["PATH", "LANG", "TZ", "USER"] as const;

/** PATH dự phòng khi môi trường cha không có PATH (hiếm, nhưng lệnh vẫn phải tìm được). */
const FALLBACK_PATH = "/usr/local/bin:/usr/bin:/bin";

/**
 * Cài đặt cổng bằng thư mục trên đĩa: gốc hộp cát là một thư mục con của
 * thư mục dữ liệu OS (main.ts truyền vào), mỗi việc một thư mục con.
 * `parentEnv` tiêm được để test kiểm chứng việc gột mà không đụng vào
 * môi trường thật của tiến trình chạy test.
 */
export class SandboxWorkerEnvironment implements WorkerEnvironment {
  constructor(
    private readonly sandboxRoot: string,
    private readonly parentEnv: NodeJS.ProcessEnv = process.env,
    private readonly worktree?: WorkerEnvironmentWorktreeOptions,
  ) {}

  async prepare(job: Job): Promise<WorkerLaunchContext> {
    const jobDir = join(this.sandboxRoot, jobDirName(job.id));
    await mkdir(jobDir, { recursive: true });

    // Việc WORKTREE: thư mục làm việc là BẢN SAO của thư mục nguồn,
    // không phải thư mục riêng trống như việc thường. Chuẩn bị bản
    // sao ở đây — lỗi chuẩn bị (nguồn hỏng/quá trần...) ném ra để
    // worker biến thành kết quả failed TRƯỚC khi chạy, không tiến
    // trình nào của việc được khởi động với thư mục sai.
    let cwd = jobDir;
    if (job.worktreeSource !== null) {
      if (!this.worktree) {
        throw new Error(
          `Việc "${job.title}" có thư mục nguồn worktree (${job.worktreeSource}) nhưng cổng môi trường chưa được lắp quản lý worktree — từ chối chạy để không làm việc trong thư mục sai.`,
        );
      }
      cwd = await prepareWorktreeCopy({
        sandboxRoot: this.sandboxRoot,
        jobId: job.id,
        attempt: job.attempts,
        source: job.worktreeSource,
        guards: {
          dataDir: this.worktree.dataDir,
          homeDir: this.worktree.homeDir ?? homedir(),
        },
        maxCopyBytes: this.worktree.maxCopyBytes,
      });
    }

    const env: Record<string, string> = {};
    for (const key of PASSTHROUGH_KEYS) {
      const value = this.parentEnv[key];
      if (typeof value === "string" && value.length > 0) {
        env[key] = value;
      }
    }
    if (!env.PATH) {
      env.PATH = FALLBACK_PATH;
    }
    // HOME trỏ vào thư mục làm việc của việc: công cụ nào ghi vào
    // $HOME (cache, cấu hình) cũng rơi vào hộp của việc (thư mục
    // riêng, hoặc bản sao worktree), không vào nhà thật.
    env.HOME = cwd;
    return { cwd, env };
  }
}
