import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globals: true,
    include: ["src/**/*.test.ts"],
    coverage: {
      provider: "v8",
      include: ["src/domain/**/*.ts"],
      exclude: ["src/**/*.test.ts"],
      // Cổng chất lượng: nghiệp vụ (domain) phải được test phủ từ 80% trở lên.
      thresholds: { lines: 80, functions: 80, branches: 70 },
    },
  },
});
