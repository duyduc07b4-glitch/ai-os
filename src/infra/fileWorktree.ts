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
//    SHA-256 hai phía: phía bản sao để biết nội dung sẽ gộp, phía
//    nguồn để về sau kiểm chứng nguồn còn nguyên trạng). Nhân gọi
//    tiếp capture(): chụp NỘI DUNG các tệp thêm/sửa vào khu bản
//    chụp của việc — căn cứ vật chất cho lệnh gộp. OS KHÔNG BAO
//    GIỜ TỰ gộp về nguồn: gộp chỉ xảy ra khi chủ gọi đích danh
//    lệnh apply-worktree (bộ FileWorktreeApplier ở cuối file này).
// 3. Nhân gọi FileWorktreeInventory.cleanup(): bản sao bị dọn —
//    giữ lại bảng kê trong hồ sơ việc + bản chụp nội dung + nhật ký.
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
import { dirname, join, resolve, sep } from "node:path";
import type { Job, WorktreeChange } from "../domain/job.js";
import type {
  WorktreeApplier,
  WorktreeApplyEntry,
  WorktreeApplyResult,
  WorktreeInventory,
} from "../domain/ports.js";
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
 * đổi, khác cỡ = modified) và mang cờ oversized, cả hai băm đều
 * null — nói rõ ở đây và ở README, không giả vờ đã băm. Liên kết
 * mềm so bằng đích. Mỗi dòng còn ghi căn cứ PHÍA NGUỒN tại thời
 * điểm tính kê (sourceSha256 cho file thường, sourceLinkTarget cho
 * liên kết mềm) — đó là mốc để lệnh gộp về sau kiểm chứng nguồn
 * còn nguyên trạng: nguồn đã bị ai khác đổi sau khi việc chạy thì
 * băm/đích hiện tại lệch mốc này và việc gộp bị dừng. Mục đổi LOẠI
 * (file ↔ liên kết mềm) hiện thành một cặp deleted + added — rõ
 * ràng hơn cho quyết định gộp. Kết quả sắp theo đường dẫn để bảng
 * kê ổn định giữa các lần tính.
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
      changes.push(await deletedChange(rel, source, inSource, maxHashBytes));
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
      changes.push(await deletedChange(rel, source, inSource, maxHashBytes));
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
          sourceSha256: null,
          linkTarget: inCopy.linkTarget,
          sourceLinkTarget: inSource.linkTarget,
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
          sourceSha256: null,
          linkTarget: null,
          sourceLinkTarget: null,
          oversized: true,
        });
      }
      continue;
    }
    if (inSource.size !== inCopy.size) {
      const [sourceHash, copyHash] = await Promise.all([
        hashFileStreaming(join(source, rel)),
        hashFileStreaming(join(copyDir, rel)),
      ]);
      changes.push({
        path: rel,
        kind: "modified",
        sizeBytes: inCopy.size,
        sha256: copyHash,
        sourceSha256: sourceHash,
        linkTarget: null,
        sourceLinkTarget: null,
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
        sourceSha256: sourceHash,
        linkTarget: null,
        sourceLinkTarget: null,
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
      sourceSha256: null,
      linkTarget: leaf.linkTarget,
      sourceLinkTarget: null,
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
      sourceSha256: null,
      linkTarget: null,
      sourceLinkTarget: null,
      oversized: true,
    };
  }
  return {
    path: rel,
    kind: "added",
    sizeBytes: leaf.size,
    sha256: await hashFileStreaming(join(copyDir, rel)),
    sourceSha256: null,
    linkTarget: null,
    sourceLinkTarget: null,
    oversized: false,
  };
}

/**
 * Dòng "deleted" cho một mục chỉ còn ở nguồn: ghi căn cứ PHÍA NGUỒN
 * (băm nội dung với file thường không quá ngưỡng; đích với liên kết
 * mềm) để lệnh gộp kiểm chứng tệp sắp xoá còn đúng là tệp việc đã
 * thấy lúc chạy. File nguồn quá ngưỡng băm: không băm, mang cờ
 * oversized — lệnh gộp khi đó chỉ kiểm chứng được bằng kích thước.
 */
async function deletedChange(
  rel: string,
  source: string,
  leaf: TreeLeaf,
  maxHashBytes: number,
): Promise<WorktreeChange> {
  if (leaf.type === "symlink") {
    return {
      path: rel,
      kind: "deleted",
      sizeBytes: null,
      sha256: null,
      sourceSha256: null,
      linkTarget: null,
      sourceLinkTarget: leaf.linkTarget,
      oversized: false,
    };
  }
  const size = leaf.size ?? 0;
  if (size > maxHashBytes) {
    return {
      path: rel,
      kind: "deleted",
      sizeBytes: leaf.size,
      sha256: null,
      sourceSha256: null,
      linkTarget: null,
      sourceLinkTarget: null,
      oversized: true,
    };
  }
  return {
    path: rel,
    kind: "deleted",
    sizeBytes: leaf.size,
    sha256: null,
    sourceSha256: await hashFileStreaming(join(source, rel)),
    linkTarget: null,
    sourceLinkTarget: null,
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

/** Tên thư mục con chứa mọi BẢN CHỤP nội dung worktree, nằm dưới gốc hộp cát cạnh thư mục các bản sao. */
export const WORKTREE_SNAPSHOTS_DIR_NAME = ".worktree-snapshots";

/**
 * Đường dẫn khu BẢN CHỤP của một việc: <gốc hộp cát>/
 * .worktree-snapshots/<tên thư mục việc>/ — bên trong là cây con
 * mang đúng đường dẫn tương đối của các tệp thêm/sửa đã chụp từ
 * bản sao của lần chạy gần nhất. Nằm NGOÀI thư mục riêng của việc
 * (nơi kiểm kê sản phẩm đầu ra quét) và ngoài cây bản sao (bị dọn
 * sau mỗi lần chạy): bản chụp là thứ DUY NHẤT còn giữ nội dung
 * thay đổi sau khi bản sao bị dọn, để lệnh gộp về sau ghi lại về
 * nguồn. Mỗi lần chụp mới thay trọn bản chụp cũ của việc.
 */
export function worktreeSnapshotDir(sandboxRoot: string, jobId: string): string {
  return join(
    sandboxRoot,
    WORKTREE_SNAPSHOTS_DIR_NAME,
    jobDirName(jobId),
  );
}

/**
 * Cài đặt cổng WorktreeInventory của domain bằng file thật: bảng
 * kê tính từ chính bản sao cổng môi trường đã tạo dưới gốc hộp
 * cát; chụp là chép nội dung các tệp thêm/sửa từ bản sao sang khu
 * bản chụp của việc; dọn là xoá đệ quy cây bản sao. Bản sao không
 * tồn tại (lần chạy không qua cổng môi trường có worktree) → bảng
 * kê rỗng, chụp không có gì để chụp, dọn là việc rỗng — không lỗi.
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

  async capture(
    job: Job,
    attempt: number,
    changes: WorktreeChange[],
  ): Promise<void> {
    if (job.worktreeSource === null) {
      return;
    }
    const snapshotDir = worktreeSnapshotDir(this.sandboxRoot, job.id);
    // Bản chụp của lần chạy trước bị thay trọn: hồ sơ việc chỉ giữ
    // bảng kê của lần gần nhất, bản chụp lệch bảng kê là dữ liệu rác
    // nguy hiểm (gộp nhầm nội dung của lần chạy cũ).
    await rm(snapshotDir, { recursive: true, force: true });
    const copyDir = worktreeCopyDir(this.sandboxRoot, job.id, attempt);
    for (const change of changes) {
      // Chỉ chụp file thường có băm ở bản sao: đúng các dòng thêm/
      // sửa không vượt ngưỡng. Tệp quá ngưỡng (sha256 null, cờ
      // oversized) không có nội dung để chụp — lệnh gộp sẽ báo rõ
      // không gộp được; liên kết mềm mang đích ngay trong bảng kê.
      if (change.kind === "deleted" || change.sha256 === null) {
        continue;
      }
      const from = join(copyDir, change.path);
      const to = join(snapshotDir, change.path);
      await mkdir(dirname(to), { recursive: true });
      await copyFile(from, to);
      const info = await lstat(from);
      await chmod(to, info.mode);
    }
  }

  async cleanup(job: Job, attempt: number): Promise<void> {
    await rm(worktreeCopyDir(this.sandboxRoot, job.id, attempt), {
      recursive: true,
      force: true,
    });
  }
}

/**
 * Phân giải đường dẫn TƯƠNG ĐỐI của một dòng bảng kê vào trong một
 * cây gốc, CHỐNG TRÀN: đường tuyệt đối, đoạn ".." hoặc kết quả lọt
 * ra ngoài gốc đều bị trả null. Bảng kê do chính OS sinh ra luôn
 * sạch, nhưng hồ sơ việc là file JSON sửa tay được — lệnh gộp
 * không bao giờ được tin đường dẫn trong hồ sơ một cách mù quáng.
 */
function resolveInsideTree(root: string, rel: string): string | null {
  if (rel.length === 0 || rel.startsWith("/") || rel.includes("\\")) {
    return null;
  }
  const parts = rel.split("/").filter((part) => part !== "" && part !== ".");
  if (parts.length === 0 || parts.some((part) => part === "..")) {
    return null;
  }
  const resolvedRoot = resolve(root);
  const full = resolve(join(resolvedRoot, ...parts));
  if (full !== resolvedRoot && full.startsWith(`${resolvedRoot}${sep}`)) {
    return full;
  }
  return null;
}

/** Một dòng bảng kê là LIÊN KẾT MỀM hay file thường — suy từ chính dòng kê (liên kết mềm không có kích thước nội dung). */
function changeIsSymlink(change: WorktreeChange): boolean {
  return change.sizeBytes === null;
}

/**
 * Bộ GỘP WORKTREE VỀ NGUỒN bằng file thật — cài đặt cổng
 * WorktreeApplier của domain. Xem ports.ts về hợp đồng hai bước
 * plan/apply và nguyên tắc all-or-nothing; ở đây là các kiểm chứng
 * cụ thể trên đĩa:
 * - Nguồn phải còn tồn tại và là thư mục (không thì ném lỗi ngay —
 *   không có đích để gộp).
 * - Mỗi đường trong bảng kê phải phân giải được vào TRONG cây
 *   nguồn, không đi qua thư mục cha nào là liên kết mềm ở nguồn
 *   (ghi xuyên liên kết là ghi ra ngoài cây lúc nào không hay).
 * - Tệp sửa/xoá: băm (hoặc đích liên kết) hiện tại ở nguồn phải
 *   khớp căn cứ phía nguồn đã ghi trong bảng kê lúc tính kê; tệp
 *   quá ngưỡng bị xoá chỉ kiểm chứng được bằng kích thước. Bảng
 *   kê cũ (trước cải tiến 19) thiếu căn cứ → "unavailable", từ
 *   chối gộp mặc định thay vì gộp mù.
 * - Tệp thêm/sửa cần ghi: bản chụp phải tồn tại trong khu bản
 *   chụp của việc và băm của bản chụp phải khớp băm phía bản sao
 *   trong bảng kê (bản chụp bị sửa tay → không tin).
 * - Hình học cây: tệp thêm/sửa không được có thư mục cha đang là
 *   TỆP ở nguồn (trừ khi chính tệp đó cũng bị xoá trong cùng bảng
 *   kê), và nếu ở nguồn đang là THƯ MỤC thì mọi lá trong thư mục
 *   đó phải thuộc diện xoá của cùng bảng kê — ngoài ra là xung đột.
 * - Gộp CHỌN LỌC (cải tiến 35): plan/apply nhận danh sách đường
 *   chủ chọn — chỉ các dòng thuộc danh sách được kiểm chứng/ghi,
 *   và "diện xoá" cho kiểm chứng hình học chỉ gồm các dòng xoá
 *   ĐƯỢC CHỌN (dòng xoá không chọn không xảy ra trong lần gộp
 *   này nên không che chắn cho dòng ghi nào được).
 */
export class FileWorktreeApplier implements WorktreeApplier {
  constructor(
    private readonly sandboxRoot: string,
    private readonly maxHashBytes: number = DEFAULT_MAX_HASH_BYTES,
  ) {}

  async plan(
    job: Job,
    onlyPaths?: readonly string[],
  ): Promise<WorktreeApplyEntry[]> {
    const source = job.worktreeSource;
    if (source === null) {
      throw new Error(
        `Không gộp được: việc ${job.id} không phải việc worktree (không có thư mục nguồn).`,
      );
    }
    let info;
    try {
      info = await stat(source);
    } catch {
      throw new Error(
        `Không gộp được: thư mục nguồn worktree không còn tồn tại: ${source} — không còn đích để gộp về.`,
      );
    }
    if (!info.isDirectory()) {
      throw new Error(
        `Không gộp được: thư mục nguồn worktree không còn là thư mục: ${source}.`,
      );
    }
    const changes = this.selectChanges(job, onlyPaths);
    const sourceLeaves = await scanTree(source);
    // Tập đường bị XOÁ chỉ gồm các dòng ĐƯỢC CHỌN: ở gộp chọn
    // lọc, dòng xoá không được chọn sẽ không xảy ra trong lần
    // gộp này, nên nó không được phép "che" cho kiểm chứng hình
    // học của một dòng ghi được chọn (thư mục cha còn là tệp ở
    // nguồn thì dòng ghi đó vẫn bị chặn như thường).
    const deletedPaths = new Set(
      changes
        .filter((change) => change.kind === "deleted")
        .map((change) => change.path),
    );
    const entries: WorktreeApplyEntry[] = [];
    for (const change of changes) {
      entries.push(
        await this.planEntry(job, source, sourceLeaves, deletedPaths, change),
      );
    }
    return entries;
  }

  /**
   * Lọc bảng kê theo DANH SÁCH CHỌN của gộp chọn lọc: vắng danh
   * sách = toàn bộ bảng kê (đường cũ). Có danh sách mà một đường
   * không có dòng nào trong bảng kê → ném lỗi rõ ràng: nhân đã
   * đối chiếu từ trước, đây là chốt chặn cuối để bộ gộp không
   * bao giờ lặng lẽ gộp thiếu so với điều chủ đã chọn.
   */
  private selectChanges(
    job: Job,
    onlyPaths?: readonly string[],
  ): WorktreeChange[] {
    if (onlyPaths === undefined) {
      return job.worktreeChanges;
    }
    const wanted = new Set(onlyPaths);
    for (const path of wanted) {
      if (!job.worktreeChanges.some((change) => change.path === path)) {
        throw new Error(
          `Không gộp được: đường "${path}" trong danh sách chọn không có trong bảng kê thay đổi của việc ${job.id}.`,
        );
      }
    }
    return job.worktreeChanges.filter((change) => wanted.has(change.path));
  }

  private async planEntry(
    job: Job,
    source: string,
    sourceLeaves: Map<string, TreeLeaf>,
    deletedPaths: Set<string>,
    change: WorktreeChange,
  ): Promise<WorktreeApplyEntry> {
    const blocked = (
      status: WorktreeApplyEntry["status"],
      reason: string,
    ): WorktreeApplyEntry => ({ change, status, reason });
    const ready: WorktreeApplyEntry = { change, status: "ready", reason: null };

    const dest = resolveInsideTree(source, change.path);
    if (dest === null) {
      return blocked(
        "unavailable",
        "đường dẫn trong bảng kê tràn ra ngoài cây nguồn — từ chối chạm vào",
      );
    }
    if (await this.hasSymlinkParent(source, change.path)) {
      return blocked(
        "conflict",
        "một thư mục cha ở nguồn đã thành liên kết mềm sau khi việc chạy — gộp sẽ ghi xuyên ra ngoài cây nguồn",
      );
    }
    const inSource = sourceLeaves.get(change.path);
    const symlink = changeIsSymlink(change);

    if (change.kind === "added") {
      if (inSource) {
        return blocked(
          "conflict",
          "nguồn đã xuất hiện mục này sau khi việc chạy — gộp sẽ đè lên nội dung không phải của việc",
        );
      }
      const shape = await this.checkWriteShape(
        source,
        sourceLeaves,
        deletedPaths,
        change,
      );
      if (shape !== null) {
        return shape;
      }
      return symlink
        ? this.checkSymlinkContent(change)
        : this.checkFileContent(job, change);
    }

    if (change.kind === "modified") {
      if (!inSource) {
        return blocked(
          "conflict",
          "mục này đã biến mất khỏi nguồn sau khi việc chạy — nguồn không còn nguyên trạng",
        );
      }
      if ((inSource.type === "symlink") !== symlink) {
        return blocked(
          "conflict",
          "loại mục ở nguồn đã đổi (file thường ↔ liên kết mềm) sau khi việc chạy",
        );
      }
      if (!symlink && change.oversized) {
        // Tệp quá ngưỡng: không băm phía nào, không bản chụp — báo
        // đúng lý do này thay vì rơi xuống lý do "bảng kê cũ".
        return this.checkFileContent(job, change);
      }
      const state = symlink
        ? this.checkSymlinkSourceState(change, inSource)
        : await this.checkFileSourceState(source, change, inSource);
      if (state !== null) {
        return state;
      }
      return symlink
        ? this.checkSymlinkContent(change)
        : this.checkFileContent(job, change);
    }

    // deleted
    if (!inSource) {
      return blocked(
        "conflict",
        "mục này đã không còn ở nguồn — không còn gì để xoá theo bảng kê",
      );
    }
    if ((inSource.type === "symlink") !== symlink) {
      return blocked(
        "conflict",
        "loại mục ở nguồn đã đổi (file thường ↔ liên kết mềm) sau khi việc chạy",
      );
    }
    if (symlink) {
      return this.checkSymlinkSourceState(change, inSource) ?? ready;
    }
    if (change.oversized) {
      // Tệp quá ngưỡng lúc tính kê không có băm phía nguồn — chỉ
      // kiểm chứng được bằng kích thước đã ghi trong bảng kê.
      return inSource.size === change.sizeBytes
        ? ready
        : blocked(
            "conflict",
            "kích thước ở nguồn đã khác so với lúc việc chạy (tệp quá ngưỡng băm nên chỉ kiểm chứng được bằng kích thước)",
          );
    }
    return (await this.checkFileSourceState(source, change, inSource)) ?? ready;
  }

  /**
   * Kiểm chứng NGUỒN CÒN NGUYÊN TRẠNG cho một tệp thường sửa/xoá:
   * băm hiện tại ở nguồn phải khớp sourceSha256 trong bảng kê.
   * Trả null khi nguyên trạng; trả dòng chặn khi lệch hoặc khi
   * bảng kê thiếu căn cứ (bảng kê cũ — từ chối gộp mặc định).
   */
  private async checkFileSourceState(
    source: string,
    change: WorktreeChange,
    inSource: TreeLeaf,
  ): Promise<WorktreeApplyEntry | null> {
    if (change.sourceSha256 === null) {
      return {
        change,
        status: "unavailable",
        reason:
          "bảng kê không có băm phía nguồn (bảng kê của bản ai-os cũ) — không kiểm chứng được nguồn còn nguyên trạng, từ chối gộp mặc định",
      };
    }
    if ((inSource.size ?? 0) > this.maxHashBytes) {
      return {
        change,
        status: "conflict",
        reason:
          "tệp ở nguồn đã lớn vượt ngưỡng băm sau khi việc chạy — không còn kiểm chứng được bằng băm",
      };
    }
    const currentHash = await hashFileStreaming(join(source, change.path));
    if (currentHash !== change.sourceSha256) {
      return {
        change,
        status: "conflict",
        reason:
          "nội dung ở nguồn đã khác so với lúc việc chạy (băm hiện tại lệch băm phía nguồn trong bảng kê)",
      };
    }
    return null;
  }

  /** Kiểm chứng nguyên trạng cho LIÊN KẾT MỀM sửa/xoá: đích hiện tại ở nguồn phải khớp sourceLinkTarget. */
  private checkSymlinkSourceState(
    change: WorktreeChange,
    inSource: TreeLeaf,
  ): WorktreeApplyEntry | null {
    if (change.sourceLinkTarget === null) {
      return {
        change,
        status: "unavailable",
        reason:
          "bảng kê không ghi đích liên kết phía nguồn (bảng kê của bản ai-os cũ) — không kiểm chứng được, từ chối gộp mặc định",
      };
    }
    if (inSource.linkTarget !== change.sourceLinkTarget) {
      return {
        change,
        status: "conflict",
        reason:
          "đích liên kết ở nguồn đã khác so với lúc việc chạy",
      };
    }
    return null;
  }

  /** Kiểm chứng NỘI DUNG SẼ GHI cho một tệp thường thêm/sửa: bản chụp phải có mặt và khớp băm phía bản sao. */
  private async checkFileContent(
    job: Job,
    change: WorktreeChange,
  ): Promise<WorktreeApplyEntry> {
    if (change.oversized) {
      return {
        change,
        status: "unavailable",
        reason:
          "tệp vượt ngưỡng băm — lúc tính kê chỉ so bằng kích thước, nội dung không được chụp lại nên không gộp được; cần nội dung thì chạy lại việc hoặc chép tay",
      };
    }
    if (change.sha256 === null) {
      return {
        change,
        status: "unavailable",
        reason: "bảng kê không có băm phía bản sao — không có căn cứ để tin bản chụp",
      };
    }
    const snapshotPath = resolveInsideTree(
      worktreeSnapshotDir(this.sandboxRoot, job.id),
      change.path,
    );
    if (snapshotPath === null) {
      return {
        change,
        status: "unavailable",
        reason: "đường dẫn trong bảng kê tràn ra ngoài khu bản chụp — từ chối chạm vào",
      };
    }
    let snapshotHash: string;
    try {
      snapshotHash = await hashFileStreaming(snapshotPath);
    } catch {
      return {
        change,
        status: "unavailable",
        reason:
          "không tìm thấy bản chụp nội dung của tệp này (bản chụp chỉ có ở các lần chạy từ bản ai-os có tính năng gộp)",
      };
    }
    if (snapshotHash !== change.sha256) {
      return {
        change,
        status: "unavailable",
        reason: "bản chụp nội dung lệch băm phía bản sao trong bảng kê — không tin được, không gộp",
      };
    }
    return { change, status: "ready", reason: null };
  }

  /** Kiểm chứng nội dung sẽ ghi cho LIÊN KẾT MỀM thêm/sửa: đích cần tạo phải ghi ngay trong bảng kê. */
  private checkSymlinkContent(change: WorktreeChange): WorktreeApplyEntry {
    if (change.linkTarget === null) {
      return {
        change,
        status: "unavailable",
        reason:
          "bảng kê không ghi đích liên kết phía bản sao (bảng kê của bản ai-os cũ) — không biết phải tạo liên kết trỏ đi đâu",
      };
    }
    return { change, status: "ready", reason: null };
  }

  /**
   * Kiểm chứng HÌNH HỌC CÂY cho một dòng sắp GHI (thêm): thư mục
   * cha không được đang là TỆP ở nguồn (trừ khi tệp đó cũng bị
   * xoá trong cùng bảng kê — bước xoá chạy trước bước ghi), và
   * nếu ở chính đường này nguồn đang có THƯ MỤC thì mọi lá trong
   * thư mục phải thuộc diện xoá của cùng bảng kê (gộp sẽ gỡ thư
   * mục rỗng đó đi; còn lá lạ là nội dung không phải của việc).
   */
  private async checkWriteShape(
    source: string,
    sourceLeaves: Map<string, TreeLeaf>,
    deletedPaths: Set<string>,
    change: WorktreeChange,
  ): Promise<WorktreeApplyEntry | null> {
    const parts = change.path.split("/");
    for (let i = 1; i < parts.length; i += 1) {
      const prefix = parts.slice(0, i).join("/");
      if (sourceLeaves.has(prefix) && !deletedPaths.has(prefix)) {
        return {
          change,
          status: "conflict",
          reason: `thư mục cha "${prefix}" ở nguồn đang là một tệp — không ghi lọt vào trong nó được`,
        };
      }
    }
    const dest = join(source, change.path);
    const info = await lstat(dest).catch(() => null);
    if (info?.isDirectory()) {
      const prefix = `${change.path}/`;
      const stray = [...sourceLeaves.keys()].filter(
        (path) => path.startsWith(prefix) && !deletedPaths.has(path),
      );
      if (stray.length > 0) {
        return {
          change,
          status: "conflict",
          reason: `ở nguồn đường này đang là thư mục còn chứa ${stray.length} tệp không thuộc bảng kê (ví dụ ${stray[0]}) — gộp sẽ phải gỡ cả chúng`,
        };
      }
    }
    return null;
  }

  /** Có thư mục cha nào trên đường của `rel` ở nguồn đang là LIÊN KẾT MỀM không (ghi xuyên qua là ra ngoài cây). */
  private async hasSymlinkParent(source: string, rel: string): Promise<boolean> {
    const parts = rel.split("/");
    let current = source;
    for (let i = 0; i < parts.length - 1; i += 1) {
      current = join(current, parts[i] as string);
      const info = await lstat(current).catch(() => null);
      if (info === null) {
        return false;
      }
      if (info.isSymbolicLink()) {
        return true;
      }
      if (!info.isDirectory()) {
        return false;
      }
    }
    return false;
  }

  async apply(
    job: Job,
    onlyPaths?: readonly string[],
  ): Promise<WorktreeApplyResult> {
    const source = job.worktreeSource;
    if (source === null) {
      throw new Error(
        `Không gộp được: việc ${job.id} không phải việc worktree (không có thư mục nguồn).`,
      );
    }
    // Tự kiểm chứng lại từ đầu ngay trước khi ghi: kế hoạch tính
    // từ trước (kể cả của chính lệnh này ở bước dry-run) không bao
    // giờ là căn cứ để ghi — nguồn có thể vừa bị đổi xong. Gộp
    // chọn lọc cũng vậy: kiểm chứng lại đúng phần đã chọn.
    const entries = await this.plan(job, onlyPaths);
    const blockers = entries.filter((entry) => entry.status !== "ready");
    if (blockers.length > 0) {
      throw new Error(
        `Không gộp được về nguồn ${source} — ${blockers.length} dòng bị chặn, KHÔNG gộp gì cả: ${blockers
          .map((entry) => `${entry.change.path} (${entry.reason ?? entry.status})`)
          .join("; ")}`,
      );
    }
    const snapshotDir = worktreeSnapshotDir(this.sandboxRoot, job.id);
    let written = 0;
    let symlinks = 0;
    let deleted = 0;
    // XOÁ TRƯỚC, GHI SAU: cặp đổi loại (file ↔ liên kết mềm) cùng
    // một đường dẫn chỉ trôi khi phía xoá dọn đường trước; tệp cha
    // bị xoá cũng phải đi trước khi thư mục con được tạo lại.
    for (const entry of entries) {
      if (entry.change.kind !== "deleted") {
        continue;
      }
      const dest = resolveInsideTree(source, entry.change.path);
      if (dest === null) {
        continue;
      }
      await rm(dest, { force: true });
      deleted += 1;
    }
    for (const entry of entries) {
      const change = entry.change;
      if (change.kind === "deleted") {
        continue;
      }
      const dest = resolveInsideTree(source, change.path);
      if (dest === null) {
        continue;
      }
      await mkdir(dirname(dest), { recursive: true });
      const existing = await lstat(dest).catch(() => null);
      if (existing?.isDirectory()) {
        // Thư mục rỗng còn sót (mọi lá trong đó vừa bị xoá ở bước
        // trên — kế hoạch đã chặn trường hợp còn lá lạ): gỡ đi để
        // ghi tệp. Còn nội dung thì rm không đệ quy sẽ ném lỗi —
        // dừng gộp ở đây còn hơn ghi đè mù.
        await rm(dest, { recursive: false });
      } else if (existing !== null) {
        // Gỡ mục cũ trước khi ghi: ghi đè THẲNG lên một liên kết
        // mềm sẽ ghi xuyên theo đích của nó — ra ngoài cây nguồn.
        await rm(dest, { force: true });
      }
      if (changeIsSymlink(change)) {
        await symlink(change.linkTarget as string, dest);
        symlinks += 1;
      } else {
        const snapshotPath = resolveInsideTree(snapshotDir, change.path);
        if (snapshotPath === null) {
          throw new Error(
            `Không gộp được: đường dẫn bản chụp của ${change.path} tràn ra ngoài khu bản chụp.`,
          );
        }
        await copyFile(snapshotPath, dest);
        const snapshotInfo = await lstat(snapshotPath);
        await chmod(dest, snapshotInfo.mode);
        written += 1;
      }
    }
    return { written, symlinks, deleted };
  }
}
