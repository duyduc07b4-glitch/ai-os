// Đánh giá phụ thuộc việc (job dependencies) — logic thuần của domain.
// Một việc chỉ được chạy khi MỌI việc trong `dependsOn` của nó đã "done".
// Ba kết cục có thể:
// - "ready":   không phụ thuộc ai, hoặc mọi phụ thuộc đều đã done.
// - "waiting": còn phụ thuộc chưa xong (queued/running) — việc ở yên
//   "queued", KHÔNG phải lỗi, không bị chặn; chu kỳ sau xét lại.
// - "broken":  có phụ thuộc kết thúc ở trạng thái cuối xấu ("failed" hoặc
//   "blocked"), hoặc phụ thuộc không còn tồn tại — việc không bao giờ chạy
//   được nữa, nhân sẽ đánh dấu nó "blocked" kèm `reason` ghi vào nhật ký,
//   thay vì để nó treo vô hạn trong hàng đợi.
import type { Job } from "./job.js";

export type DependencyVerdict =
  | { kind: "ready" }
  | { kind: "waiting"; pending: Job[] }
  | { kind: "broken"; reason: string };

/** Lập chỉ mục việc theo id — nguyên liệu cho việc tra cứu phụ thuộc. */
export function indexById(jobs: Job[]): Map<string, Job> {
  return new Map(jobs.map((job) => [job.id, job]));
}

/**
 * Xét một việc dựa trên trạng thái hiện tại của các việc nó phụ thuộc.
 * "broken" thắng "waiting": chỉ cần một phụ thuộc đã kết thúc xấu là việc
 * coi như không chạy được, kể cả khi các phụ thuộc khác vẫn đang chờ —
 * lý do nêu phụ thuộc xấu đầu tiên theo đúng thứ tự liệt kê trong dependsOn.
 */
export function evaluateDependencies(
  job: Job,
  byId: ReadonlyMap<string, Job>,
): DependencyVerdict {
  const pending: Job[] = [];
  for (const depId of job.dependsOn) {
    const dep = byId.get(depId);
    if (!dep) {
      return {
        kind: "broken",
        reason:
          `Việc phụ thuộc ${depId} không còn tồn tại trong hàng đợi — ` +
          `việc "${job.title}" (${job.id}) không bao giờ chạy được nên bị chặn.`,
      };
    }
    if (dep.status === "failed" || dep.status === "blocked") {
      return {
        kind: "broken",
        reason:
          `Việc phụ thuộc "${dep.title}" (${dep.id}) kết thúc ở trạng thái ${dep.status} — ` +
          `việc "${job.title}" (${job.id}) bị chặn, không chạy.`,
      };
    }
    if (dep.status !== "done") {
      pending.push(dep);
    }
  }
  if (pending.length > 0) {
    return { kind: "waiting", pending };
  }
  return { kind: "ready" };
}
