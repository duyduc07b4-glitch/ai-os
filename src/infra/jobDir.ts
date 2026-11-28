// Quy ước tên thư mục riêng của việc — module nhỏ KHÔNG phụ thuộc
// ai, để mọi bộ phận infra (cổng môi trường, kiểm kê sản phẩm, sổ
// sách worktree, tầng cách ly) dùng chung một quy ước mà không tạo
// phụ thuộc vòng giữa chúng.

/**
 * Id việc thành tên thư mục an toàn: giữ chữ/số/gạch, còn lại thay
 * bằng "_". Đây là quy ước tên thư mục DUY NHẤT cho thư mục riêng
 * của việc — cổng môi trường tạo thư mục theo hàm này, bộ kiểm kê
 * sản phẩm đầu ra và bộ sổ sách worktree tìm lại đúng thư mục (hoặc
 * suy ra tên bản sao) cũng theo hàm này.
 */
export function jobDirName(jobId: string): string {
  const cleaned = jobId.replace(/[^A-Za-z0-9_-]/g, "_");
  return cleaned.length > 0 ? cleaned : "job";
}
