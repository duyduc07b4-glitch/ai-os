// PROXY GIẤU KHOÁ cho việc agent (cải tiến 26) — nửa còn lại của
// mẫu Docker Sandboxes đã ghi trong sổ tìm tòi: ở đó, mọi request
// ra ngoài của agent đi qua một proxy trên máy chủ, và proxy ĐỔI
// token giữ chỗ thành khoá API thật sau khi request rời hộp — agent
// không bao giờ thấy khoá thật. Cải tiến 22 của ai-os mới làm được
// nửa đầu (khoá chỉ đọc từ biến môi trường, che giấu trong nhật
// ký), nhưng tiến trình agent vẫn NHẬN khoá thật qua envPassthrough:
// một agent bị tiêm prompt hay tự ý in biến môi trường là khoá lộ
// vào đầu ra của việc. Thành phần này khép nốt: khi bật, ai-os dựng
// MỘT proxy HTTP cục bộ cho đúng lần chạy đó:
//
// - Proxy chỉ bind 127.0.0.1 (cổng cấu hình được; 0 = hệ điều hành
//   chọn cổng trống ngẫu nhiên) và chỉ sống trong thời gian của lần
//   chạy — worker đóng nó ở mọi nhánh kết thúc.
// - Worker đưa cho agent URL của proxy + một TOKEN GIỮ CHỖ sinh
//   ngẫu nhiên cho lần chạy (xem generateProxyPlaceholder) thay cho
//   khoá thật. Agent gửi "Authorization: Bearer <token giữ chỗ>"
//   như thể đó là khoá của nó.
// - Proxy kiểm tra token giữ chỗ: khớp thì THAY bằng khoá thật rồi
//   chuyển tiếp nguyên vẹn (method, đường dẫn, query, header còn
//   lại, thân) tới upstream đã cấu hình; sai hoặc thiếu thì trả
//   401 và KHÔNG chuyển tiếp gì cả.
// - Khoá thật chỉ tồn tại trong bộ nhớ của tiến trình ai-os (và
//   proxy của nó): không vào cấu hình (chỉ TÊN biến nằm trong
//   config.json — kỷ luật của cải tiến 22), không vào môi trường
//   của agent, không vào hồ sơ việc/nhật ký/sản phẩm đầu ra. Mọi
//   văn bản proxy có thể in ra (thông điệp lỗi) đều được gột khoá
//   trước — phòng cả trường hợp upstream dội lại khoá trong thân lỗi.
//
// GIỚI HẠN thành thật:
// - Token giữ chỗ không phải "vô dụng" trong lúc lần chạy còn sống:
//   ai cầm nó cũng gọi được upstream BẰNG TÀI KHOẢN của chủ qua
//   proxy cục bộ này. Nó chỉ vô dụng NGOÀI proxy (upstream không
//   nhận nó) và CHẾT cùng lần chạy (proxy đóng, token không còn
//   nơi nào kiểm chứng). Nó không được ghi xuống bất cứ đâu.
// - Chỉ áp cho API qua HTTP dùng Bearer token (đúng định dạng các
//   endpoint tương thích OpenAI mà bộ chuyển adapters/openai-agent.mjs
//   nói chuyện). API ký request kiểu khác (HMAC, khoá trong query...)
//   không qua được mẫu này.
// - Agent phải với tới được 127.0.0.1 của MÁY CHỦ: đúng với lần
//   chạy trực tiếp và backend namespace khi agentAllowNetwork bật
//   (bỏ network namespace = dùng chung mạng máy chủ). Hộp Docker /
//   microVM có loopback RIÊNG nên không với tới proxy này — các
//   backend đó hiện vẫn phải dùng đường envPassthrough như cũ.
import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

/** Tiền tố nhận diện token giữ chỗ của proxy (không phải bí mật tự nó — xem giới hạn ở đầu file). */
export const PROXY_PLACEHOLDER_PREFIX = "aios-proxy-";

/**
 * Sinh token giữ chỗ cho MỘT lần chạy: tiền tố cố định + 128 bit
 * ngẫu nhiên. Ngẫu nhiên theo lần chạy để token của lần chạy trước
 * không dùng lại được và không đoán được; không lưu ở đâu cả.
 */
export function generateProxyPlaceholder(): string {
  return `${PROXY_PLACEHOLDER_PREFIX}${randomBytes(16).toString("hex")}`;
}

export interface KeyProxyOptions {
  /**
   * URL gốc của API agent thật (ví dụ "https://api.openai.com"
   * hoặc địa chỉ máy chủ stub trong test). Đường dẫn + query của
   * request tới được NỐI vào sau URL gốc này (một tiền tố đường
   * dẫn trong URL gốc, nếu có, được giữ).
   */
  upstream: string;
  /**
   * Khoá API thật — CHỈ sống trong bộ nhớ của tiến trình ai-os:
   * người gọi (worker agent) đọc nó từ biến môi trường của tiến
   * trình OS theo đúng tên biến cấu hình khai, truyền vào đây, và
   * không ghi nó ra bất cứ bề mặt nào khác.
   */
  realKey: string;
  /** Token giữ chỗ mà agent phải trình trong header Authorization. */
  placeholder: string;
  /** Cổng lắng nghe trên 127.0.0.1; 0 hoặc vắng mặt = hệ điều hành chọn cổng trống. */
  port?: number;
  /** Trần thời gian chờ upstream trả lời (ms); mặc định 300 giây. */
  timeoutMs?: number;
}

/** Một proxy đang chạy: địa chỉ cho agent dùng + hàm đóng dứt điểm. */
export interface RunningKeyProxy {
  /** URL gốc agent phải gọi thay cho URL API thật, dạng "http://127.0.0.1:<cổng>". */
  url: string;
  /** Cổng thực tế đang lắng nghe (sau khi hệ điều hành chọn, nếu cấu hình để 0). */
  port: number;
  /** Token giữ chỗ của lần chạy này (để worker đưa vào môi trường của agent). */
  placeholder: string;
  /** Đóng proxy; an toàn khi gọi nhiều lần, không ném lỗi. */
  close(): Promise<void>;
}

const DEFAULT_TIMEOUT_MS = 300_000;

/** Header không được sao chép nguyên vẹn qua proxy (proxy tự đặt lại). */
const REQUEST_HEADER_DROP = new Set([
  "host",
  "authorization",
  "connection",
  "content-length",
]);
const RESPONSE_HEADER_DROP = new Set([
  "connection",
  "content-length",
  "transfer-encoding",
]);

/**
 * Dựng và khởi động proxy giấu khoá. Ném lỗi rõ ràng khi URL
 * upstream không hợp lệ hoặc cổng không bind được — người gọi
 * (worker agent) biến lỗi đó thành kết quả failed của việc, agent
 * không được khởi động khi proxy chưa sẵn sàng.
 */
export async function startKeyProxy(
  options: KeyProxyOptions,
): Promise<RunningKeyProxy> {
  let upstreamUrl: URL;
  try {
    upstreamUrl = new URL(options.upstream);
  } catch {
    throw new Error(
      `URL upstream của proxy giấu khoá không hợp lệ: ${JSON.stringify(options.upstream)} — phải là một URL http/https đầy đủ (ví dụ "https://api.openai.com").`,
    );
  }
  if (upstreamUrl.protocol !== "http:" && upstreamUrl.protocol !== "https:") {
    throw new Error(
      `URL upstream của proxy giấu khoá phải dùng http hoặc https — hiện tại: ${JSON.stringify(options.upstream)}.`,
    );
  }
  // Gốc chuyển tiếp: origin + tiền tố đường dẫn (bỏ "/" cuối để nối
  // đường dẫn của request — luôn bắt đầu bằng "/" — không thành "//").
  const upstreamBase = (
    upstreamUrl.origin + upstreamUrl.pathname
  ).replace(/\/+$/, "");
  const expectedAuthorization = `Bearer ${options.placeholder}`;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  // Gột khoá thật khỏi mọi văn bản proxy sắp viết ra — upstream có
  // dội lại khoá trong thân lỗi thì văn bản đó cũng không mang khoá
  // tới bất cứ ai đọc đầu ra của proxy.
  const scrub = (text: string): string =>
    options.realKey.length > 0
      ? text.split(options.realKey).join("***")
      : text;

  const server: Server = createServer((req, res) => {
    void (async () => {
      const sendJson = (status: number, payload: unknown): void => {
        const body = Buffer.from(JSON.stringify(payload), "utf8");
        res.writeHead(status, {
          "Content-Type": "application/json",
          "Content-Length": body.length,
        });
        res.end(body);
      };
      try {
        // CỔNG TOKEN: chỉ request trình đúng token giữ chỗ của lần
        // chạy này mới được chuyển tiếp. Sai/thiếu → 401 tại chỗ,
        // upstream không nhận được gì.
        if (req.headers.authorization !== expectedAuthorization) {
          sendJson(401, {
            error:
              "proxy giấu khoá của ai-os: token giữ chỗ không đúng hoặc thiếu — request không được chuyển tiếp.",
          });
          return;
        }
        // Đọc trọn thân request (request API của agent là JSON nhỏ;
        // đọc trọn để chuyển tiếp nguyên vẹn bằng fetch).
        const chunks: Buffer[] = [];
        for await (const chunk of req) {
          chunks.push(chunk as Buffer);
        }
        const body = Buffer.concat(chunks);
        const headers: Record<string, string> = {};
        for (const [name, value] of Object.entries(req.headers)) {
          if (value === undefined || REQUEST_HEADER_DROP.has(name)) {
            continue;
          }
          headers[name] = Array.isArray(value) ? value.join(", ") : value;
        }
        // THAY KHOÁ: khoá thật chỉ được gắn Ở ĐÂY, trên đường ra
        // khỏi máy — header của agent mang token giữ chỗ tới proxy,
        // header upstream nhận là khoá thật.
        headers.authorization = `Bearer ${options.realKey}`;
        const method = req.method ?? "GET";
        const response = await fetch(`${upstreamBase}${req.url ?? "/"}`, {
          method,
          headers,
          body:
            method === "GET" || method === "HEAD" ? undefined : body,
          signal: AbortSignal.timeout(timeoutMs),
          // Không tự đi theo chuyển hướng: trả nguyên 3xx cho agent
          // như upstream đã trả (proxy trong suốt, không diễn giải).
          redirect: "manual",
        });
        const responseBody = Buffer.from(await response.arrayBuffer());
        const responseHeaders: Record<string, string> = {};
        response.headers.forEach((value, name) => {
          if (!RESPONSE_HEADER_DROP.has(name.toLowerCase())) {
            responseHeaders[name] = value;
          }
        });
        responseHeaders["content-length"] = String(responseBody.length);
        res.writeHead(response.status, responseHeaders);
        res.end(responseBody);
      } catch (err) {
        // Upstream không tới được/quá hạn/lỗi giữa chừng → 502 sạch:
        // thông điệp đi qua hàm gột, không mang khoá thật.
        if (!res.headersSent) {
          sendJson(502, {
            error: scrub(
              `proxy giấu khoá của ai-os: không chuyển tiếp được tới upstream (${err instanceof Error ? err.message : String(err)}).`,
            ),
          });
        } else {
          res.end();
        }
      }
    })();
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error): void => {
      reject(
        new Error(
          `proxy giấu khoá không bind được 127.0.0.1:${options.port ?? 0} — ${err.message}`,
        ),
      );
    };
    server.once("error", onError);
    // CHỈ bind loopback: proxy mang khoá thật trong tay, nó không
    // bao giờ được lộ ra mạng ngoài máy.
    server.listen(options.port ?? 0, "127.0.0.1", () => {
      server.removeListener("error", onError);
      resolve();
    });
  });
  const address = server.address() as AddressInfo;

  let closed = false;
  return {
    url: `http://127.0.0.1:${address.port}`,
    port: address.port,
    placeholder: options.placeholder,
    close: async (): Promise<void> => {
      if (closed) {
        return;
      }
      closed = true;
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        // Đẩy nhanh việc đóng: ngắt các kết nối keep-alive đang rỗi
        // thay vì chờ chúng tự hết hạn (Node >= 18.2 có sẵn).
        server.closeIdleConnections?.();
      });
    },
  };
}
