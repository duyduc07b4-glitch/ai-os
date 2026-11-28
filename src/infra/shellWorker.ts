// Bộ chạy worker THẬT qua lệnh shell — "command adapter" của OS.
// Việc tới được đây nghĩa là đã qua cổng chính sách. Worker chạy lệnh bằng
// sh -c với các lớp thắt chặt sau (bước tiến tới hộp cát thật — gọi đúng
// tên là THẮT CHẶT, chưa phải hộp cát hoàn chỉnh):
// - Thời gian tối đa (quá hạn là bị giết) và trần dung lượng đầu ra.
//   Trần thời gian hiệu lực là trần RIÊNG của việc (job.timeoutMs) nếu
//   việc có đặt, không thì trần mặc định của OS (constructor); việc bị
//   giết vì quá trần trả kết quả kèm dấu timedOut để nhân ghi sự kiện
//   job.timeout riêng, khác với failed thường.
// - Thư mục làm việc RIÊNG của việc + biến môi trường ĐÃ GỘT — cả hai xin
//   từ cổng môi trường (infra/workerEnvironment.ts), worker này không tự
//   đọc process.env hay tự chọn thư mục chạy.
// - Giới hạn bộ nhớ ảo bằng `ulimit -v` theo cấu hình (MB): vượt mức thì
//   hệ điều hành từ chối cấp phát/giết tiến trình, kết quả là "failed"
//   kèm ghi chú rõ lý do trong đầu ra.
// - SỔ CÔNG SỨC: mỗi lần chạy đều đo thời gian tường (đồng hồ đơn điệu)
//   và lấy mẫu CPU/bộ nhớ của cây tiến trình qua /proc (bộ lấy mẫu ở
//   infra/processSampler.ts), gắn vào kết quả qua trường metrics + signal
//   để nhân ghi vào nhật ký — kể cả lần chạy bị giết vì quá trần, nên
//   thời lượng của việc timeout là thời lượng THỰC tới lúc bị giết.
// - TẦNG CÁCH LY mức hệ điều hành (tuỳ chọn, qua cổng JobIsolator — xem
//   infra/isolation.ts): khi được lắp và máy dùng được `unshare` không
//   cần root, lệnh chạy trong network namespace rỗng (mạng tắt) + mount
//   namespace riêng; mức cách ly THỰC TẾ của lần chạy (kể cả "không khả
//   dụng" hay "đã tắt theo cấu hình") được ghi vào kết quả (trường
//   isolation — nhân ghi tiếp sự kiện job.isolation vào nhật ký) và nối
//   một dòng "[cách ly: ...]" vào cuối đầu ra của việc. Không lắp bộ
//   bọc thì worker chạy đúng như trước, kết quả không có trường này.
// Lưu ý trung thực: việc vẫn chạy bằng quyền của tiến trình OS — cổng
// chính sách là lớp chặn theo danh sách cấm, thư mục riêng chỉ giữ file
// ghi theo đường TƯƠNG ĐỐI. Mức cách ly quyết định phần còn lại: ở mức
// jail (mạng tắt + gốc file riêng), đường dẫn tuyệt đối ngoài thư mục
// việc không tồn tại nữa; ở các mức thấp hơn (namespaces/network/none/
// off), hệ thống file vẫn là của máy chủ và việc vẫn ghi được ra đường
// dẫn tuyệt đối. Việc lạ vẫn phải do chủ duyệt trước.
import { execFile } from "node:child_process";
import { performance } from "node:perf_hooks";
import { formatTimeoutSeconds, type Job } from "../domain/job.js";
import type {
  RunMetrics,
  WorkerResult,
  WorkerRunner,
} from "../domain/ports.js";
import type { JobIsolator } from "./isolation.js";
import { startProcessSampler } from "./processSampler.js";
import type {
  WorkerEnvironment,
  WorkerLaunchContext,
} from "./workerEnvironment.js";

const MAX_OUTPUT_BYTES = 64 * 1024;

/** Tín hiệu/dấu hiệu cho thấy tiến trình chết vì bị từ chối cấp phát bộ nhớ. */
const MEMORY_DEATH_SIGNALS = new Set(["SIGABRT", "SIGSEGV", "SIGTRAP"]);
const MEMORY_DEATH_TEXT =
  /out of memory|memoryerror|cannot allocate|bad_alloc|allocation failure|resource temporarily unavailable/i;

export interface ShellWorkerOptions {
  /** Cổng chuẩn bị môi trường chạy đã thắt chặt (thư mục riêng + env đã gột). */
  environment: WorkerEnvironment;
  /**
   * Giới hạn bộ nhớ ảo cho worker (MB), thi hành bằng `ulimit -v`.
   * <= 0 = không áp giới hạn (xem PolicyConfig.workerMemoryLimitMb).
   */
  memoryLimitMb: number;
  /**
   * Tầng cách ly mức hệ điều hành (tuỳ chọn — xem infra/isolation.ts):
   * khi được lắp, bộ bọc quyết định lệnh khởi chạy trực tiếp (unshare
   * khi máy có khả năng, sh thường khi không) và mức cách ly thực tế
   * được ghi vào kết quả. Không lắp = chạy `sh -c` như trước, kết quả
   * không có trường isolation.
   */
  isolator?: JobIsolator;
}

export class ShellWorker implements WorkerRunner {
  constructor(
    private readonly timeoutMs: number,
    private readonly options: ShellWorkerOptions,
  ) {}

  async run(job: Job): Promise<WorkerResult> {
    // Chuẩn bị môi trường (thư mục riêng + bản sao worktree nếu việc
    // có nguồn) có thể lỗi TRƯỚC khi chạy — nguồn worktree không
    // tồn tại/quá trần kích thước, đĩa không ghi được...: biến thành
    // kết quả failed rõ lý do thay vì ném qua nhân làm hỏng cả chu
    // kỳ; không tiến trình nào của việc được khởi động ở nhánh này.
    let launch: WorkerLaunchContext;
    try {
      launch = await this.options.environment.prepare(job);
    } catch (err) {
      return {
        ok: false,
        exitCode: null,
        output: `[không chuẩn bị được môi trường chạy: ${err instanceof Error ? err.message : String(err)}]`,
      };
    }
    // Trần thời gian HIỆU LỰC: trần riêng của việc (job.timeoutMs) nếu
    // có, không thì trần mặc định của OS truyền vào constructor.
    const timeoutMs = job.timeoutMs ?? this.timeoutMs;
    const limitMb = this.options.memoryLimitMb;
    const limitKb = limitMb > 0 ? Math.floor(limitMb) * 1024 : 0;
    // ulimit là của chính shell chạy lệnh: đặt trước trong cùng tiến trình
    // sh -c để nó áp cho shell và mọi tiến trình con của việc.
    const commandLine =
      limitKb > 0
        ? `ulimit -v ${limitKb}; ${job.commandLine}`
        : job.commandLine;

    // Tầng cách ly (nếu được lắp) quyết định chương trình khởi chạy
    // trực tiếp: "unshare" bọc namespace khi máy có khả năng, "sh"
    // thường khi không khả dụng/đã tắt — dòng lệnh (đã kèm ulimit) nằm
    // nguyên ở cuối dãy tham số trong mọi trường hợp, nên trần bộ nhớ
    // áp bên TRONG namespace như cũ.
    const isolated = this.options.isolator
      ? await this.options.isolator.wrap(commandLine, {
          workDir: launch.cwd,
        })
      : null;
    const launchFile = isolated?.file ?? "sh";
    const launchArgs = isolated?.args ?? ["-c", commandLine];

    return new Promise((resolve) => {
      // Đích cuối của mọi nhánh kết quả: khi có tầng cách ly, gắn mức
      // cách ly thực tế vào kết quả (nhân ghi sự kiện job.isolation) và
      // nối dòng "[cách ly: ...]" vào cuối đầu ra — kể cả khi việc
      // failed, để hồ sơ việc luôn nói rõ nó đã chạy trong hàng rào nào.
      const finish = (result: WorkerResult): void => {
        if (!isolated) {
          resolve(result);
          return;
        }
        resolve({
          ...result,
          output: `${result.output}\n[${isolated.note}]`.trim(),
          isolation: { level: isolated.level, note: isolated.note },
        });
      };
      // Sổ công sức: thời gian tường đo bằng đồng hồ ĐƠN ĐIỆU quanh
      // đúng vòng đời tiến trình con (không lệ thuộc đồng hồ hệ thống),
      // CPU/bộ nhớ do bộ lấy mẫu /proc gom cho cả cây tiến trình (xem
      // infra/processSampler.ts — không lấy được mẫu thì hai trường đó
      // là null trong số đo, không bịa số).
      const startedAt = performance.now();
      let sampler: ReturnType<typeof startProcessSampler> | null = null;
      const child = execFile(
        launchFile,
        launchArgs,
        {
          timeout: timeoutMs,
          maxBuffer: MAX_OUTPUT_BYTES,
          // Tín hiệu giết khi quá trần (thời gian/đầu ra): lệnh thực
          // sự chạy sau unshare (mức jail/namespaces/network) thì phải là
          // SIGKILL — unshare CHẶN SIGTERM trong lúc chờ việc con
          // (kiểm chứng thật: SIGTERM chờ 3 giây cả cây vẫn sống),
          // SIGKILL giết unshare và cờ --kill-child kéo việc con chết
          // theo ngay. Các trường hợp còn lại: SIGTERM như mặc định
          // cũ. Cùng kỷ luật với worker agent (infra/agentWorker.ts).
          killSignal:
            isolated &&
            (isolated.level === "jail" ||
              isolated.level === "jail+pid" ||
              isolated.level === "namespaces" ||
              isolated.level === "network")
              ? "SIGKILL"
              : "SIGTERM",
          cwd: launch.cwd,
          env: launch.env,
        },
        (error, stdout, stderr) => {
          const sample = sampler?.stop() ?? null;
          const metrics: RunMetrics = {
            durationMs: Math.round(performance.now() - startedAt),
            cpuMs: sample?.cpuMs ?? null,
            peakMemoryBytes: sample?.peakMemoryBytes ?? null,
          };
          const output = [stdout, stderr]
            .filter((part) => part.trim().length > 0)
            .join("\n")
            .trim();
          if (!error) {
            finish({ ok: true, exitCode: 0, output, signal: null, metrics });
            return;
          }
          const code =
            typeof error.code === "number" ? error.code : null;
          const signal = (error as { signal?: string | null }).signal ?? null;
          const timedOut = (error as { killed?: boolean }).killed === true;
          if (timedOut) {
            finish({
              ok: false,
              exitCode: code,
              signal,
              timedOut: true,
              metrics,
              output: `${output}\n[worker bị giết: quá thời gian cho phép ${formatTimeoutSeconds(timeoutMs)} (quá thời gian tối đa ${timeoutMs}ms)]`.trim(),
            });
            return;
          }
          const memoryKilled =
            limitKb > 0 &&
            ((signal !== null && MEMORY_DEATH_SIGNALS.has(signal)) ||
              MEMORY_DEATH_TEXT.test(output));
          finish({
            ok: false,
            exitCode: code,
            signal,
            metrics,
            output: memoryKilled
              ? `${output}\n[worker bị giết: vượt giới hạn bộ nhớ ${limitMb}MB (ulimit -v ${limitKb}KB)]`.trim()
              : output,
          });
        },
      );
      sampler =
        child.pid !== undefined ? startProcessSampler(child.pid) : null;
    });
  }
}
