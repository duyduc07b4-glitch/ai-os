// ESLint flat config — "nội quy cài vào máy".
// Nguyên tắc: luật nào máy kiểm tra được thì KHÔNG ghi vào AGENTS.md,
// mà ghi ở đây (hoặc ở .dependency-cruiser.cjs / test), để agent muốn sai cũng không sai được.
import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["dist", "node_modules", "coverage"] },
  {
    // File cấu hình CommonJS của dependency-cruiser chạy trong môi trường Node.
    files: ["**/*.cjs"],
    languageOptions: {
      globals: {
        module: "readonly",
        require: "readonly",
        __dirname: "readonly",
        exports: "writable",
      },
    },
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    rules: {
      // Ví dụ luật "cấm tận gốc" kiểu Grok Bot: cấm một API mà agent hay dùng sai.
      // Ở đây cấm setTimeout trong toàn dự án: muốn hẹn giờ thì dùng hàm schedule()
      // trong src/infra (nơi duy nhất được phép), để test kiểm soát được thời gian.
      "no-restricted-syntax": [
        "error",
        {
          selector: "CallExpression[callee.name='setTimeout']",
          message:
            "Không dùng setTimeout trực tiếp. Dùng hàm schedule() ở src/infra/scheduler.ts (nơi duy nhất được phép) để test kiểm soát được thời gian.",
        },
      ],
      "no-console": ["warn", { allow: ["error"] }],
    },
  },
  {
    // Lớp domain (nghiệp vụ thuần) bị cấm chạm vào hạ tầng:
    // không import từ infra/ui, không đọc biến môi trường trực tiếp.
    files: ["src/domain/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["**/infra/**", "**/ui/**"],
              message:
                "Lớp domain không được import từ infra/ui. Định nghĩa 'cổng' (port) trong src/domain/ports.ts và để infra cài đặt nó.",
            },
          ],
        },
      ],
      "no-restricted-syntax": [
        "error",
        {
          selector: "MemberExpression[object.name='process'][property.name='env']",
          message:
            "Domain không đọc process.env. Nhận cấu hình qua tham số (do infra truyền vào).",
        },
        {
          selector: "CallExpression[callee.name='setTimeout']",
          message:
            "Không dùng setTimeout trực tiếp. Dùng hàm schedule() ở src/infra/scheduler.ts.",
        },
      ],
    },
  },
  {
    // Ngoại lệ duy nhất cho setTimeout: file scheduler của infra.
    files: ["src/infra/scheduler.ts"],
    rules: { "no-restricted-syntax": "off" },
  },
  {
    // Bộ chuyển adapters/ là các script Node ĐỘC LẬP đóng vai lệnh
    // agent bên ngoài (không phải mã của OS) — chúng chạy bằng Node
    // thuần nên cần globals của Node mà cấu hình mặc định không khai.
    files: ["adapters/**/*.mjs"],
    languageOptions: {
      globals: {
        process: "readonly",
        console: "readonly",
        fetch: "readonly",
        AbortSignal: "readonly",
        URL: "readonly",
      },
    },
  },
);
