import { spawn } from "node:child_process";
import {
  clockTicksPerSecond,
  parseProcStat,
  parseVmRssKb,
  startProcessSampler,
} from "./processSampler.js";

describe("processSampler — đọc rút gọn /proc", () => {
  it("parseProcStat: lấy ppid + utime + stime, chịu được tên tiến trình chứa khoảng trắng và ngoặc", () => {
    // Dạng thật của /proc/<pid>/stat: pid (comm) state ppid ... utime là
    // trường 14, stime là trường 15 — sau comm, token[1]/[11]/[12].
    const line =
      "4321 (tên lạ (có ngoặc) và khoảng trắng) S 1234 4321 4321 0 -1 4194304 100 0 0 0 25 7 0 0 20 0 1 0 1000 5000000 200";
    const parsed = parseProcStat(line);
    expect(parsed).toEqual({ ppid: 1234, ticks: 32 });
  });

  it("parseProcStat: nội dung hỏng trả null, không ném lỗi", () => {
    expect(parseProcStat("không có ngoặc nào cả")).toBeNull();
    expect(parseProcStat("123 (x) S")).toBeNull();
  });

  it("parseVmRssKb: đọc đúng dòng VmRSS, thiếu dòng thì null", () => {
    const status = "Name:\tsleep\nVmPeak:\t  10000 kB\nVmRSS:\t    3456 kB\n";
    expect(parseVmRssKb(status)).toBe(3456);
    expect(parseVmRssKb("Name:\tzombie\n")).toBeNull();
  });

  it("clockTicksPerSecond: cho ra một số nguyên dương hợp lệ", () => {
    const ticks = clockTicksPerSecond();
    expect(Number.isInteger(ticks)).toBe(true);
    expect(ticks).toBeGreaterThan(0);
  });
});

describe("processSampler — lấy mẫu tiến trình thật", () => {
  it("tiến trình sleep 0.4s: có mẫu CPU ≥ 0 và bộ nhớ đỉnh > 0", async () => {
    const child = spawn("sleep", ["0.4"], { stdio: "ignore" });
    expect(child.pid).toBeTypeOf("number");
    const sampler = startProcessSampler(child.pid as number, 20);
    await new Promise<void>((resolve) => {
      child.on("close", () => resolve());
    });
    const sample = sampler.stop();
    expect(sample).not.toBeNull();
    expect(sample?.cpuMs).toBeGreaterThanOrEqual(0);
    expect(sample?.peakMemoryBytes).toBeGreaterThan(0);
  });

  it("cây tiến trình: CPU của tiến trình CON (cháu của gốc) cũng được tính", async () => {
    // sh sinh ra một tiến trình con bận CPU ~0.3s rồi chờ nó — số tick
    // của tiến trình con phải xuất hiện trong tổng của cây.
    const child = spawn(
      "sh",
      ["-c", "node -e 'const t=Date.now(); while(Date.now()-t<300);' & wait"],
      { stdio: "ignore" },
    );
    const sampler = startProcessSampler(child.pid as number, 20);
    await new Promise<void>((resolve) => {
      child.on("close", () => resolve());
    });
    const sample = sampler.stop();
    expect(sample).not.toBeNull();
    // Tiến trình con đốt ~300ms CPU; lấy mẫu có thể hụt một phần ở hai
    // đầu nhưng không thể gần 0.
    expect(sample?.cpuMs).toBeGreaterThan(100);
  });

  it("pid không tồn tại: stop() trả null — không bịa số", () => {
    const sampler = startProcessSampler(999_999_999, 10);
    expect(sampler.stop()).toBeNull();
  });
});
