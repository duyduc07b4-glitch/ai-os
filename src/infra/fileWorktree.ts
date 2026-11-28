// Sổ sách + cơ chế WORKTREE bằng file thật — nửa infra của tính năng
// "cách ly thư mục kiểu worktree" (học mẫu Orca: mỗi agent một bản
// sao thư mục riêng để chạy song song không dẫm nhau).
//
// Vòng đời một bản sao:
// 1. Cổng môi trường (infra/workerEnvironment.ts) gọi
//    prepareWorktreeCopy() ngay trước khi worker chạy: kiểm tra thư
//    mục nguồn, rồi SAO CHÉP cả cây nguồn thành một bản sao riêng
//    trong khu vực dữ liệu của OS — worker chạy với thư mục làm
//    việc là bản sao đó. Mỗi lần thử (attempt) một bản sao SẠCH từ
//    nguồn: bản sao cũ cùng tên bị xoá trước khi chép lại, không
//    mang rác lần thử trước.
// 2. Nhân gọi FileWorktreeInventory.diff() khi lần chạy kết thúc:
//    so bản sao với nguồn thành BẢNG KÊ THAY ĐỔI (thêm/sửa/xoá +
//    SHA-256 của tệp thêm/sửa) — "kết quả để gộp" cho người vận
//    hành tự quyết. OS KHÔNG BAO GIỜ tự ghi đè về thư mục nguồn.
// 3. Nhân gọi FileWorktreeInventory.cleanup(): bản sao bị dọn —
//    chỉ giữ lại bảng kê trong hồ sơ việc + nhật ký.
//
// An toàn:
// - Trần kích thước bản sao (MAX_WORKTREE_COPY_BYTES): nguồn lớn
//   hơn trần thì việc lỗi RÕ RÀNG trước khi chạy, bản sao dở bị
//   dọn — không để một việc sao chép cả cây dữ liệu khổng lồ vào
//   hộp cát trong im lặng.
// - Thư mục nguồn phải tồn tại và là thư mục; cấm nguồn là thư mục
//   nhà của người dùng, và cấm mọi chồng lấp hai chiều với thư mục
//   dữ liệu của chính OS (nguồn chứa thư mục dữ liệu = sao chép cả
//   OS vào bản sao, gồm chính bản sao đang chép — đệ quy vô hạn;
//   nguồn nằm trong thư mục dữ liệu = việc đọc/ghi vào ruột OS).
//   Các gốc hệ thống (/etc, /usr...) đã bị domain cấm từ cổng nạp.
// - Mục trong cây nguồn không phải file thường/thư mục/liên kết
//   mềm (socket, fifo, thiết bị...) làm việc lỗi rõ ràng: sao chép
//   một phần rồi giả vờ đủ là nói dối.
import { lstat, mkdir, readdir, readlink, rm, stat, symlink } from "node:fs/promises";
import { copyFile, chmod } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import type { Job, WorktreeChange } from "../domain/job.js";
import type { WorktreeInventory } from "../domain/ports.js";
import { DEFAULT_MAX_HASH_BYTES } from "./fileArtifactInventory.js";
import { hashFileStreaming } from "./fileHash.js";
import { jobDirName } from "./jobDir.js";

/**
 * Trần kích thước của MỘT bản sao worktree: tổng dung lượng các file
 * thường trong thư mục nguồn không được vượt 200MB. Vượt trần thì
 * việc lỗi trước khi chạy (xem prepareWorktreeCopy). Con số này cân
 * bằng hai phía: đủ cho mọi dự án mã nguồn thông thường, và đủ nhỏ
 * để một lần sao chép nhầm (trỏ vào cây dữ liệu lớn) bị chặn ngay
 * thay vì đầy đĩa hộp cát.
 */
export const MAX_WORKTREE_COPY_BYTES = 200 * 1024 * 1024;

/** Tên thư mục con chứa mọi bản sao worktree, nằm dưới gốc hộp cát cạnh các thư mục việc. */
export const WORKTREES_DIR_NAME = ".worktrees";

/**
 * Đường dẫn bản sao của một lần chạy: <gốc hộp cát>/.worktrees/
 * <tên thư mục việc>-a<số lần đã thử>. Nằm NGOÀI thư mục riêng của
 * việc để bộ kiểm kê sản phẩm đầu ra (chỉ quét thư mục việc) không
 * lẫn cây bản sao vào sản phẩm, và để mức jail gắn đúng bản sao làm
 * vùng ghi duy nhất khi thư mục làm việc là bản sao.
 */
export function worktreeCopyDir(
  sandboxRoot: string,
  jobId: string,
  attempt: number,
): string {
  return join(
    sandboxRoot,
    WORKTREES_DIR_NAME,
    `${jobDirName(jobId)}-a${attempt}`,
  );
}

/** Các hàng rào đường dẫn mà infra biết còn domain thì không (thư mục dữ liệu OS, nhà người dùng). */
export interface WorktreeSourceGuards {
  /** Thư mục dữ liệu của OS — nguồn không được bằng/nằm trong/chứa thư mục này. */
  dataDir?: string;
  /** Thư mục nhà của người dùng — nguồn không được BẰNG thư mục này. */
  homeDir?: string;
}

function isSameOrInside(path: string, root: string): boolean {
  return path === root || path.startsWith(`${root}${sep}`);
}

/**
 * Kiểm tra thư mục NGUỒN worktree trên đĩa thật (nửa infra của việc
 * kiểm nguồn — nửa chuỗi thuần ở domain/job.ts): nguồn phải tồn
 * tại và là thư mục; không được là thư mục nhà của người dùng;
 * không chồng lấp hai chiều với thư mục dữ liệu của OS. Trả đường
 * dẫn nguồn ĐÃ PHÂN GIẢI TUYỆT ĐỐI khi hợp lệ; ném lỗi rõ lý do
 * khi không — việc mang lỗi này kết thúc "failed" trước khi chạy,
 * kèm đúng thông điệp này trong đầu ra.
 */
export async function validateWorktreeSourceDir(
  source: string,
  guards: WorktreeSourceGuards = {},
): Promise<string> {
  const resolved = resolve(source);
  let info;
  try {
    info = await stat(resolved);
  } catch {
    throw new Error(
      `Thư mục nguồn worktree không tồn tại: ${resolved} — việc không chạy được trong bản sao của một thư mục không có thật.`,
    );
  }
  if (!info.isDirectory()) {
    throw new Error(
      `Thư mục nguồn worktree không phải là thư mục: ${resolved} — --worktree phải trỏ vào một thư mục dự án.`,
    );
  }
  if (guards.homeDir !== undefined && resolved === resolve(guards.homeDir)) {
    throw new Error(
      `Thư mục nguồn worktree bị cấm: ${resolved} là thư mục NHÀ của người dùng — sao chép cả nhà làm bản sao việc là việc không bao giờ có chủ đích; hãy trỏ vào đúng thư mục dự án bên trong.`,
    );
  }
  if (guards.dataDir !== undefined) {
    const dataDir = resolve(guards.dataDir);
    if (isSameOrInside(resolved, dataDir) || isSameOrInside(dataDir, resolved)) {
      throw new Error(
        `Thư mục nguồn worktree bị cấm: ${resolved} chồng lấp với thư mục dữ liệu của AI OS (${dataDir}) — nguồn chứa thư mục dữ liệu sẽ sao chép cả OS (gồm chính bản sao đang chép) vào bản sao, nguồn nằm trong thư mục dữ liệu là đọc ruột của OS.`,
      );
    }
  }
  return resolved;
}

/**
 * Sao chép đệ quy cả cây nguồn sang thư mục đích (đích phải CHƯA
 * tồn tại — người gọi dọn trước), đếm tổng dung lượng file thường
 * và chặn ngay khi vượt `maxBytes` (ném lỗi kèm con số; người gọi
 * chịu trách nhiệm dọn bản sao dở). File thường được chép nội dung
 * + giữ quyền (mode) để script chạy được trong bản sao như ở
 * nguồn; liên kết mềm được tạo lại đúng đích (không đi xuyên, đích
 * gãy cũng chép nguyên trạng); thư mục được tạo đệ quy. Mục lạ
 * (socket/fifo/thiết bị) → ném lỗi rõ đường dẫn.
 */
export async function copyWorktreeTree(
  source: string,
  dest: string,
  maxBytes: number = MAX_WORKTREE_COPY_BYTES,
): Promise<{ files: number; totalBytes: number }> {
  let files = 0;
  let totalBytes = 0;

  async function walk(srcDir: string, destDir: string): Promise<void> {
    await mkdir(destDir, { recursive: true });
    const entries = await readdir(srcDir, { withFileTypes: true });
    // Thứ tự theo tên để lần sao chép nào cũng duyệt cùng một thứ
    // tự — lỗi (vượt trần/mục lạ) chỉ đúng một tệp đầu tiên theo
    // thứ tự này, tra cứu được.
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const srcPath = join(srcDir, entry.name);
      const destPath = join(destDir, entry.name);
      if (entry.isDirectory()) {
        await walk(srcPath, destPath);
      } else if (entry.isSymbolicLink()) {
        const target = await readlink(srcPath);
        await symlink(target, destPath);
      } else if (entry.isFile()) {
        const info = await lstat(srcPath);
        totalBytes += info.size;
        if (totalBytes > maxBytes) {
          throw new Error(
            `Thư mục nguồn worktree quá lớn: đã vượt trần ${maxBytes} byte khi chép tới ${srcPath} — việc bị từ chối trước khi chạy. Hãy trỏ --worktree vào thư mục dự án gọn hơn (bỏ thư mục build/dữ liệu lớn ra khỏi cây nguồn).`,
          );
        }
        await copyFile(srcPath, destPath);
        await chmod(destPath, info.mode);
        files += 1;
      } else {
        throw new Error(
          `Thư mục nguồn worktree chứa mục không sao chép được: ${srcPath} (không phải file thường, thư mục hay liên kết mềm) — việc bị từ chối trước khi chạy.`,
        );
      }
    }
  }

  await walk(source, dest);
  return { files, totalBytes };
}

/** Một mục lá trong cây đã quét (file thường hoặc liên kết mềm) — nguyên liệu so bảng kê. */
interface TreeLeaf {
  type: "file" | "symlink";
  /** Kích thước file (byte); null với liên kết mềm. */
  size: number | null;
  /** Đích của liên kết mềm; null với file thường. */
  linkTarget: string | null;
}

/**
 * Quét đệ quy một cây thành bản đồ đường dẫn tương đối → mục lá.
 * Thư mục chỉ là khung (không thành mục): bảng kê là bảng kê TỆP,
 * như kiểm kê sản phẩm đầu ra — thư mục rỗng thêm/xoá không hiện.
 * Mục lạ (socket/fifo...) bị bỏ qua ở cả hai phía: chúng không sao
 * chép được (copyWorktreeTree đã từ chối từ đầu) nên không thuộc
 * về bảng kê thay đổi của bản sao.
 */
async function scanTree(root: string): Promise<Map<string, TreeLeaf>> {
  const leaves = new Map<string, TreeLeaf>();

  async function walk(dir: string, prefix: string): Promise<void> {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full, rel);
      } else if (entry.isSymbolicLink()) {
        leaves.set(rel, {
          type: "symlink",
          size: null,
          linkTarget: await readlink(full).catch(() => null),
        });
      } else if (entry.isFile()) {
        const info = await lstat(full);
        leaves.set(rel, { type: "file", size: info.size, linkTarget: null });
      }
    }
  }

  await walk(root, "");
  return leaves;
}

/**
 * Tính BẢNG KÊ THAY ĐỔI giữa thư mục nguồn và bản sao: tệp chỉ có ở
 * bản sao là "added", chỉ có ở nguồn là "deleted", có ở cả hai mà
 * nội dung khác là "modified". File thường được so bằng SHA-256
 * (đọc theo luồng, dùng chung bộ băm với kiểm kê sản phẩm); file
 * vượt ngưỡng băm chỉ so bằng KÍCH THƯỚC (bằng cỡ = coi như không
 * đổi, khác cỡ = modified) và mang cờ oversized, sha256 null —
 * nói rõ ở đây và ở README, không giả vờ đã băm. Liên kết mềm so
 * bằng đích. Mục đổi LOẠI (file ↔ liên kết mềm) hiện thành một cặp
 * deleted + added — rõ ràng hơn cho quyết định gộp tay. Kết quả
 * sắp theo đường dẫn để bảng kê ổn định giữa các lần tính.
 */
export async function diffWorktreeTrees(
  source: string,
  copyDir: string,
  maxHashBytes: number = DEFAULT_MAX_HASH_BYTES,
): Promise<WorktreeChange[]> {
  const [sourceLeaves, copyLeaves] = await Promise.all([
    scanTree(source),
    scanTree(copyDir),
  ]);
  const changes: WorktreeChange[] = [];

  const allPaths = new Set<string>([
    ...sourceLeaves.keys(),
    ...copyLeaves.keys(),
  ]);
  for (const rel of [...allPaths].sort()) {
    const inSource = sourceLeaves.get(rel);
    const inCopy = copyLeaves.get(rel);
    if (inSource && !inCopy) {
      changes.push({
        path: rel,
        kind: "deleted",
        sizeBytes: inSource.size,
        sha256: null,
        oversized: false,
      });
      continue;
    }
    if (!inSource && inCopy) {
      changes.push(await addedChange(rel, copyDir, inCopy, maxHashBytes));
      continue;
    }
    if (!inSource || !inCopy) {
      continue;
    }
    if (inSource.type !== inCopy.type) {
      changes.push({
        path: rel,
        kind: "deleted",
        sizeBytes: inSource.size,
        sha256: null,
        oversized: false,
      });
      changes.push(await addedChange(rel, copyDir, inCopy, maxHashBytes));
      continue;
    }
    if (inSource.type === "symlink") {
      if (inSource.linkTarget !== inCopy.linkTarget) {
        changes.push({
          path: rel,
          kind: "modified",
          sizeBytes: null,
          sha256: null,
          oversized: false,
        });
      }
      continue;
    }
    // Cả hai là file thường.
    const copySize = inCopy.size ?? 0;
    const oversized = copySize > maxHashBytes || (inSource.size ?? 0) > maxHashBytes;
    if (oversized) {
      if (inSource.size !== inCopy.size) {
        changes.push({
          path: rel,
          kind: "modified",
          sizeBytes: inCopy.size,
          sha256: null,
          oversized: true,
        });
      }
      continue;
    }
    if (inSource.size !== inCopy.size) {
      changes.push({
        path: rel,
        kind: "modified",
        sizeBytes: inCopy.size,
        sha256: await hashFileStreaming(join(copyDir, rel)),
        oversized: false,
      });
      continue;
    }
    const [sourceHash, copyHash] = await Promise.all([
      hashFileStreaming(join(source, rel)),
      hashFileStreaming(join(copyDir, rel)),
    ]);
    if (sourceHash !== copyHash) {
      changes.push({
        path: rel,
        kind: "modified",
        sizeBytes: inCopy.size,
        sha256: copyHash,
        oversized: false,
      });
    }
  }
  return changes;
}

/** Dòng "added" cho một mục chỉ có ở bản sao: băm nội dung bản sao (trừ khi quá ngưỡng/liên kết mềm). */
async function addedChange(
  rel: string,
  copyDir: string,
  leaf: TreeLeaf,
  maxHashBytes: number,
): Promise<WorktreeChange> {
  if (leaf.type === "symlink") {
    return {
      path: rel,
      kind: "added",
      sizeBytes: null,
      sha256: null,
      oversized: false,
    };
  }
  const size = leaf.size ?? 0;
  if (size > maxHashBytes) {
    return {
      path: rel,
      kind: "added",
      sizeBytes: leaf.size,
      sha256: null,
      oversized: true,
    };
  }
  return {
    path: rel,
    kind: "added",
    sizeBytes: leaf.size,
    sha256: await hashFileStreaming(join(copyDir, rel)),
    oversized: false,
  };
}

export interface PrepareWorktreeOptions {
  sandboxRoot: string;
  jobId: string;
  attempt: number;
  /** Thư mục nguồn như ghi trong hồ sơ việc (đã qua kiểm dạng của domain). */
  source: string;
  guards?: WorktreeSourceGuards;
  /** Trần kích thước bản sao (byte); mặc định MAX_WORKTREE_COPY_BYTES. Tiêm nhỏ trong test. */
  maxCopyBytes?: number;
}

/**
 * Chuẩn bị bản sao cho ĐÚNG một lần chạy — cổng môi trường gọi
 * ngay trước khi worker chạy: kiểm nguồn trên đĩa, DỌN bản sao cũ
 * cùng tên nếu còn (mỗi lần thử một bản sao SẠCH từ nguồn), chép
 * cây nguồn vào vị trí bản sao. Mọi lỗi (nguồn hỏng, quá trần...)
 * ném ra kèm lý do rõ ràng và bản sao dở được dọn ngay — worker
 * biến lỗi này thành kết quả "failed" trước khi chạy, không một
 * tiến trình nào của việc được khởi động. Trả đường dẫn bản sao
 * (thư mục làm việc của worker cho lần chạy này).
 */
export async function prepareWorktreeCopy(
  options: PrepareWorktreeOptions,
): Promise<string> {
  const source = await validateWorktreeSourceDir(options.source, options.guards);
  const copyDir = worktreeCopyDir(
    options.sandboxRoot,
    options.jobId,
    options.attempt,
  );
  await rm(copyDir, { recursive: true, force: true });
  try {
    await copyWorktreeTree(
      source,
      copyDir,
      options.maxCopyBytes ?? MAX_WORKTREE_COPY_BYTES,
    );
  } catch (err) {
    await rm(copyDir, { recursive: true, force: true }).catch(() => undefined);
    throw err;
  }
  return copyDir;
}

/**
 * Cài đặt cổng WorktreeInventory của domain bằng file thật: bảng
 * kê tính từ chính bản sao cổng môi trường đã tạo dưới gốc hộp
 * cát; dọn là xoá đệ quy cây bản sao. Bản sao không tồn tại (lần
 * chạy không qua cổng môi trường có worktree) → bảng kê rỗng,
 * dọn là việc rỗng — không lỗi.
 */
export class FileWorktreeInventory implements WorktreeInventory {
  constructor(
    private readonly sandboxRoot: string,
    private readonly maxHashBytes: number = DEFAULT_MAX_HASH_BYTES,
  ) {}

  async diff(job: Job, attempt: number): Promise<WorktreeChange[]> {
    if (job.worktreeSource === null) {
      return [];
    }
    const copyDir = worktreeCopyDir(this.sandboxRoot, job.id, attempt);
    try {
      const info = await stat(copyDir);
      if (!info.isDirectory()) {
        return [];
      }
    } catch {
      return [];
    }
    return diffWorktreeTrees(job.worktreeSource, copyDir, this.maxHashBytes);
  }

  async cleanup(job: Job, attempt: number): Promise<void> {
    await rm(worktreeCopyDir(this.sandboxRoot, job.id, attempt), {
      recursive: true,
      force: true,
    });
  }
}
