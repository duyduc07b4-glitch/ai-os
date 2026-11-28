// Cài đặt cổng Hasher bằng SHA-256 của node:crypto (thuật toán băm chuẩn,
// có sẵn trong Node — không cần thư viện ngoài).
import { createHash } from "node:crypto";
import type { Hasher } from "../domain/ports.js";

export class Sha256Hasher implements Hasher {
  sha256(text: string): string {
    return createHash("sha256").update(text, "utf8").digest("hex");
  }
}
