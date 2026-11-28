// dependency-cruiser — "lan can" chặn import sai đường giữa các lớp.
// Chạy bằng: npm run depcruise  (đã nằm trong cổng CI: npm run check)
/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: "domain-la-thanh-dia",
      comment:
        "Lớp domain (nghiệp vụ thuần) không phụ thuộc vào ui hay infra — chỉ định nghĩa cổng (port) và để lớp ngoài cài đặt.",
      severity: "error",
      from: { path: "^src/domain" },
      to: { path: "^src/(ui|infra)" },
    },
    {
      name: "ui-khong-cham-thang-infra",
      comment:
        "Lớp ui chỉ gọi qua domain (service), không chạm thẳng vào infra (DB, API ngoài).",
      severity: "error",
      from: { path: "^src/ui" },
      to: { path: "^src/infra" },
    },
    {
      name: "khong-phu-thuoc-vong",
      comment: "Không import vòng tròn — dấu hiệu kiến trúc đang mục.",
      severity: "error",
      from: {},
      to: { circular: true },
    },
  ],
  options: {
    doNotFollow: { path: "node_modules" },
    tsConfig: { fileName: "tsconfig.json" },
    enhancedResolveOptions: {
      exportsFields: ["exports"],
      conditionNames: ["import", "require", "node", "default"],
    },
  },
};
