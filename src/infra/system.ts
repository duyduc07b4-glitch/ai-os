// Các cài đặt hạ tầng nhỏ: đồng hồ hệ thống và bộ sinh mã việc.
import { randomUUID } from "node:crypto";
import type { Clock, IdGen } from "../domain/ports.js";

export const systemClock: Clock = {
  nowIso: () => new Date().toISOString(),
};

export const uuidGen: IdGen = {
  next: () => `job-${randomUUID().slice(0, 8)}`,
};
