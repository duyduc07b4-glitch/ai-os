# KIẾN TRÚC AI OS — Hệ điều hành cho đội agent tự hành

## Nói dễ hiểu trước

Một hệ điều hành thường (Windows, Linux) quản lý các *chương trình*: cho
chương trình nào chạy, chạy bao lâu, chương trình nào phải chờ, và ghi lại
mọi chuyện đã xảy ra. **AI OS làm đúng việc đó nhưng với "chương trình" là
các agent (tác nhân AI) và các việc giao cho agent.**

AI OS **không phải** một hệ điều hành viết từ số 0 (không có kernel riêng,
không thay thế Linux). Nó là một *lớp điều phối tự hành* chạy trên hệ điều
hành có sẵn: một runtime nhỏ, chạy trên máy của chủ, tự quản lý đội agent
như hệ điều hành quản lý tiến trình — nhưng bị nhốt trong một hàng rào an
toàn cứng do chủ đặt ra.

Hình dung: chủ là giám đốc nhà máy, AI OS là quản đốc ca. Quản đốc tự chia
việc, tự giám sát thợ, tự ghi sổ — nhưng không được tự ký chi tiền, không
được tự thuê thêm người ngoài danh sách, và trong xưởng luôn có một nút
dừng đỏ mà chủ bấm là cả dây chuyền đứng lại.

## 6 cơ quan của OS

### 1. Nhân điều phối (kernel / scheduler / heartbeat)

Trái tim của OS. Nó giữ một *nhịp tim* (heartbeat): cứ mỗi chu kỳ, nhân
thức dậy, nhìn hàng đợi, nhận một lượng việc vừa sức, cho chạy, ghi sổ,
rồi nghỉ tới chu kỳ sau. Nhân quyết định *thứ tự* và *nhịp độ*, không tự
làm việc.

- Mã nguồn: `src/domain/kernel.ts` — hàm `runCycle()` (một chu kỳ),
  `runHeartbeat(cycles)` (chạy N chu kỳ, gặp STOP thì dừng sớm) và
  `serve()` — chế độ chạy nền kiểu daemon (lệnh CLI `ai-os serve`):
  heartbeat lặp liên tục theo khoảng nghỉ đặt trước, mỗi chu kỳ nạp
  lại hàng đợi nên nhận cả việc được thêm vào *giữa lúc đang chạy*,
  dừng khi đủ trần số chu kỳ hoặc khi STOP bật (STOP luôn thắng).
- Mỗi chu kỳ đều bắt đầu bằng việc kiểm tra công tắc STOP trước khi
  nhận bất kỳ việc nào.

### 2. Quản lý agent (worker manager)

Mỗi việc được giao cho một *worker* chạy: worker là một tiến trình con bị
giới hạn — có thời gian chạy tối đa (quá hạn bị giết), có trần dung lượng
đầu ra, và nhận đúng một việc với dòng lệnh + giới hạn đã định. Nhân giám
sát worker: bắt đầu thì ghi `job.started`, xong thì ghi `job.done` hoặc
`job.failed` kèm mã thoát. Worker hỏng không làm sập nhân — việc đó chỉ
chuyển sang `failed`, chu kỳ vẫn đi tiếp.

- Mã nguồn: cổng `WorkerRunner` trong `src/domain/ports.ts`; các cài đặt
  ở `src/infra/`: `shellWorker.ts` (adapter lệnh shell thật, chạy `sh -c`
  qua `execFile` với timeout), `mockWorker.ts` (worker giả cho test —
  nhân được kiểm chứng mà không cần chạy lệnh thật), và từ v0.2:
  `agentWorker.ts` — **worker agent**: việc loại `agent` mang theo prompt,
  adapter khởi chạy một *lệnh agent ngoài* do chủ cấu hình trong
  `config.json` (mục `agentWorker`: tên lệnh + tham số — không gắn cứng
  nhà cung cấp nào), truyền prompt qua stdin, thu đầu ra có trần kích
  thước và trần thời gian như worker shell; mã thoát khác 0 thì việc
  `failed` và nhân áp cơ chế thử lại như thường. `mockAgentWorker.ts`
  là bản giả ghi lại mọi prompt đã nhận để test kiểm chứng.
  **Cắm AI thật (cải tiến 22):** hợp đồng prompt linh hoạt — tham số
  cấu hình chứa `"{prompt}"` thì prompt được thay vào mảng argv (không
  qua shell) thay cho stdin; bộ chuyển đóng gói sẵn
  `adapters/openai-agent.mjs` (Node thuần) gọi endpoint chat tương
  thích OpenAI, đọc khoá API *chỉ* từ biến môi trường (tên biến do
  `agentWorker.envPassthrough` khai — ngoại lệ tường minh duy nhất
  của cổng gột biến, chỉ cho việc agent); công tắc mạng riêng
  `agentAllowNetwork` (mặc định tắt) cho hộp agent dùng mạng khi chủ
  bật, ghi chú cách ly nói nổi bật "MẠNG BẬT theo cấu hình chủ", việc
  shell không được hưởng; và chốt tin cậy — mọi lần chạy agent được
  ghi sự kiện `job.agent` với lệnh + tham số hiệu lực đã che giấu giá
  trị giống bí mật, vì lệnh agent là mã bên thứ ba và hộp cát là hàng
  rào duy nhất quanh nó.
- **Trần thời gian riêng từng việc:** ngoài trần mặc định của OS, mỗi
  việc có thể mang trần riêng (`add --timeout <giây>`). Worker bị giết
  đúng ở trần của việc đó; việc chuyển `failed` với lý do ghi rõ "quá
  thời gian cho phép <n> giây" và sự kiện nhật ký riêng `job.timeout`;
  cơ chế thử lại vẫn áp dụng như một lần failed thường.
- **Cổng môi trường worker:** cả worker shell lẫn worker agent đều
  chạy trong một môi trường đã thắt chặt (`src/infra/
  workerEnvironment.ts`): mỗi việc có *thư mục làm việc riêng* nằm
  trong thư mục dữ liệu; biến môi trường được gột sạch — chỉ
  `PATH`/`LANG`/`TZ`/`USER` được đi qua, `HOME` trỏ vào thư mục riêng
  của việc, không bí mật nào của tiến trình cha lọt vào; kèm trần bộ
  nhớ ảo cho tiến trình con (`workerMemoryLimitMb` trong config, áp
  bằng `ulimit -v`).
- **Tầng cách ly namespace (worker shell + worker agent):** trên
  cổng môi trường, cả hai worker thật còn bọc lệnh của việc trong
  *namespace riêng* bằng `unshare` không cần root
  (`src/infra/isolation.ts`, công tắc `workerIsolation` trong config,
  mặc định bật): **network namespace rỗng** — việc không có giao diện
  mạng nào, ra mạng là không thể ở mức hệ điều hành — và **mount
  namespace riêng**. Worker shell bọc theo *dòng lệnh* (đích cuối là
  `sh -c <lệnh>`), worker agent bọc theo *mảng tham số* (đích cuối là
  argv gốc nguyên vẹn, không qua shell diễn giải lại; khi có trần bộ
  nhớ, thứ tự là unshare → vỏ `ulimit` → `exec` → agent). Khả năng
  của máy được tự dò bằng lệnh vô hại (`unshare ... true`, dò một
  lần rồi nhớ, dùng chung cho cả hai worker); máy không dùng được
  thì việc lùi về cổng môi trường như cũ. Mức cách ly *thực tế* của
  từng lần chạy luôn được ghi vào kết quả việc và nhật ký (sự kiện
  `job.isolation`) — kể cả khi không khả dụng hay đã tắt, không có
  chuyện "cách ly trên giấy". Một kỷ luật giết đã kiểm chứng thật:
  unshare *chặn* SIGTERM trong lúc chờ việc con, nên khi lệnh thực
  sự chạy sau unshare, trần thời gian/đầu ra giết bằng **SIGKILL** —
  lúc đó cờ `--kill-child` mới kéo đúng việc con chết theo.
- **Cách ly hệ thống file — mức "jail" (cả hai worker):** trên cùng
  tầng cách ly, khi máy dựng được và công tắc riêng
  `workerFilesystemIsolation` (mặc định bật, độc lập với công tắc
  mạng) đang bật, việc chạy trong một **gốc file riêng** dựng ngay
  trong mount namespace của nó: thư mục riêng của việc gắn tại
  `/work` là *vùng ghi duy nhất*; các thư mục hệ thống cần cho lệnh
  chạy (`/usr`, `/etc`... theo bố cục thật của máy) gắn bind rồi
  remount **chỉ-đọc**; bố cục merged-usr (`/bin -> usr/bin`...) được
  tạo lại thành liên kết mềm trong gốc; `/dev` chỉ gắn từng nút an
  toàn (null, zero, full, random, urandom); xong xuôi thì `chroot`
  vào gốc — phần còn lại của cây thư mục máy chủ (nhà thật của
  người dùng, thư mục dữ liệu của OS) *không tồn tại* trong gốc
  mới, nên đường dẫn tuyệt đối ngoài vùng cho phép không còn chạm
  được. Khả năng jail được dò riêng bằng cách dựng thử một gốc tạm
  và chạy `true` trong đó; không dựng được (hoặc chủ tắt riêng mức
  file) thì việc lùi xuống mức namespaces và ghi chú trong sổ nói
  đúng lý do. Nói thẳng về giới hạn còn lại của mức jail thường:
  việc dùng *chung namespace tiến trình* với máy chủ (tiến trình
  cùng người dùng vẫn gửi tín hiệu qua lại được — đó là lý do có
  mức jail+pid ngay dưới), không có cgroup (trần tài nguyên vẫn là
  ulimit), và chroot là hàng rào *đường dẫn* nhờ mount namespace
  giấu cây
  thư mục chứ không phải biên nhân riêng; "root" trong user
  namespace vẫn ánh xạ về đúng người dùng thật trên máy chủ.
- **PID namespace trong jail — mức "jail+pid" (cả hai worker):**
  trên mức jail, khi máy tạo được và công tắc riêng
  `workerPidIsolation` (mặc định bật, độc lập với công tắc mạng và
  công tắc file) đang bật, unshare thêm `--pid --fork`: việc là
  *tiến trình gốc (PID 1)* trong namespace tiến trình của riêng
  nó — không thấy tiến trình máy chủ và không gửi tín hiệu được
  tới chúng (ở mức jail thường, việc vẫn kill được tiến trình cùng
  người dùng). Script dựng gốc gắn thêm một `/proc` *mới* của
  chính namespace đó vào gốc jail khi nền tảng cho mount proc —
  khi đó `ps`//proc trong jail chỉ thấy tiến trình của việc. Khả
  năng được dò *hai nấc riêng* (tạo PID namespace / gắn proc mới)
  vì chúng tách rời nhau trên thực tế: máy chạy ai-os tạo được
  PID namespace nhưng nền tảng chặn mount proc trong user
  namespace (/proc của container bị gắn khoá — mount thường lẫn
  `subset=pid` đều bị từ chối), nên mức thực tế ở đó là jail+pid
  *không có /proc*, và ghi chú cách ly của từng lần chạy nói đúng
  như vậy. Kỷ luật giết giữ nguyên: unshare vẫn chặn SIGTERM nên
  trần vẫn giết bằng SIGKILL, `--kill-child` kéo PID 1 của
  namespace chết theo, và nhân tự dọn mọi tiến trình còn lại
  trong namespace. Giới hạn còn lại: vẫn không có cgroup, và PID
  namespace không ngăn fork-bomb *trong chính namespace của việc*
  ngoài trần bộ nhớ ulimit + giới hạn tiến trình của hệ thống.
- **Tầng backend sandbox cắm-thay-được (`src/infra/sandbox.ts`, cổng
  `SandboxBackend` ở `src/domain/ports.ts`):** cả hai worker không
  còn gọi thẳng tầng cách ly nữa mà xin *một lần chạy trong hộp* từ
  backend được chọn bằng `workerSandbox` trong config. Hợp đồng
  cổng: worker truyền lệnh THÔ + bối cảnh (thư mục việc, id việc +
  lần thử, trần bộ nhớ, env đã gột); backend trả lần chạy đã dựng
  (chương trình + tham số khởi chạy, mức + ghi chú cách ly thực tế,
  tín hiệu giết, dãy kết liễu hộp, và cờ có lấy mẫu cây tiến trình
  cho sổ công sức hay không) và *tự thi hành trần bộ nhớ bên trong
  lần chạy*. Hai cài đặt: (1) backend **namespaces** (mặc định) bọc
  đúng tầng unshare ở các mục trên — không viết lại logic cách ly
  đã kiểm chứng, chỉ thêm phần hợp đồng quanh nó (nhúng `ulimit`,
  suy tín hiệu giết từ mức); (2) backend **docker**: mỗi lần chạy
  là một *container dùng-một-lần* (`docker run --rm`) — mạng tắt
  ở mức container (`--network none`), thư mục việc gắn tại `/work`
  là vùng ghi duy nhất được chia sẻ với máy chủ, `--user` theo
  uid/gid của tiến trình OS (việc trong hộp không phải root), và
  trần bộ nhớ + CPU là **trần cgroup thật** (`--memory` +
  `--memory-swap` khoá swap bằng đúng trần + `--cpus`) — bịt đúng
  lỗ hổng "không có cgroup" mà các mức namespace vẫn ghi nhận.
  Ảnh nền do `workerDockerImage` chỉ định (mặc định
  `alpine:latest`, phải có sẵn trên máy — OS không tự kéo ảnh;
  việc agent chạy *chính lệnh agent đã cấu hình bên trong ảnh*,
  nên ảnh phải chứa lệnh đó). Kỷ luật giết khác hẳn namespace:
  giết tiến trình CLI docker *không* dừng được container, nên lần
  chạy khai dãy kết liễu hộp theo tên duy nhất
  `ai-os-<id việc>-a<lần thử>` (`docker kill` + `docker rm -f`)
  và worker chạy dãy đó trước khi trả kết quả của một lần chạy bị
  giết vì quá trần. Số đo CPU/bộ nhớ qua /proc của máy chủ không
  thấy cây tiến trình trong hộp (chỉ thấy CLI khách mỏng) nên lần
  chạy Docker khai `sampleProcessTree=false` — sổ công sức để hai
  số đó là *null*, thời lượng tường vẫn đo thật; không ghi số của
  CLI thay cho số của việc. Hạ cấp theo đúng tiền lệ của tầng
  namespace: chọn docker mà máy không có Docker (dò bằng
  `docker info`, kết quả dò được nhớ) thì lần chạy hạ xuống
  backend namespace và ghi chú mở đầu bằng cảnh báo *nổi bật* —
  mức ghi vào nhật ký là mức thật. Giới hạn nói thẳng: container
  dùng *chung nhân* với máy chủ (không phải máy ảo), và daemon
  Docker tự nó chạy bằng root — hộp giảm bề mặt tấn công của việc,
  không đổi đặc quyền của daemon. Hình dạng cổng đã để sẵn cho
  backend microVM từ xa (kiểu E2B/Daytona: lần chạy có tay cầm
  khởi chạy nội bộ + dãy kết liễu hộp) nhưng *chưa cài đặt* —
  khi nào có nhu cầu thật và tài khoản riêng của chủ mới làm.
- **Cách ly thư mục kiểu worktree (`add --worktree <thư-mục-nguồn>`,
  học mẫu Orca):** việc có thư mục nguồn không chạy trong thư mục
  riêng trống như việc thường. Ngay trước mỗi lần chạy, cổng môi
  trường sao chép cả cây nguồn thành một **bản sao riêng** nằm
  trong khu vực dữ liệu của OS (`<gốc hộp cát>/.worktrees/
  <tên việc>-a<số lần đã thử>` — `src/infra/fileWorktree.ts`) và
  worker chạy với thư mục làm việc là chính bản sao đó: nhiều việc
  cùng một nguồn chạy song song không dẫm nhau, và **thư mục nguồn
  không bao giờ bị việc ghi vào**. Bản sao kết hợp nguyên vẹn với
  các tầng cách ly sẵn có — ở mức jail, thư mục được gắn tại
  `/work` chính là bản sao. Khi lần chạy kết thúc — `done` *lẫn*
  `failed` — nhân tính **bảng kê thay đổi** của bản sao so với
  nguồn qua cổng `WorktreeInventory` (tệp thêm/sửa/xoá + SHA-256
  phía bản sao, cùng bộ băm đọc-theo-luồng và cùng ngưỡng băm
  100MB như kiểm kê sản phẩm; file quá ngưỡng chỉ so bằng kích
  thước), lưu vào hồ sơ việc, ghi sự kiện riêng
  `job.worktree.diff`, **chụp nội dung** các tệp thêm/sửa vào khu
  bản chụp của việc (`<gốc hộp cát>/.worktree-snapshots/<tên
  việc>/` — chỉ tệp không vượt ngưỡng băm 100MB; tệp quá ngưỡng
  không có nội dung để chụp), rồi **dọn bản sao** — giữ bảng kê +
  bản chụp. Bảng kê còn ghi căn cứ PHÍA NGUỒN tại thời điểm tính
  kê (băm nội dung nguồn của tệp sửa/xoá, đích liên kết phía
  nguồn) làm mốc kiểm chứng cho lệnh gộp. OS **không bao giờ tự
  gộp về nguồn**: gộp chỉ xảy ra khi người vận hành gọi đích danh
  lệnh `apply-worktree <jobId>` (cổng `WorktreeApplier`, cài đặt
  `FileWorktreeApplier` cùng file) — trước khi ghi, bộ gộp kiểm
  chứng nguồn còn nguyên trạng (mỗi tệp sửa/xoá khớp băm/đích
  phía nguồn trong bảng kê; tệp thêm chưa xuất hiện ở nguồn; nội
  dung bản chụp khớp băm phía bản sao; đường dẫn không tràn khỏi
  cây nguồn, không xuyên thư mục cha là liên kết mềm); một dòng
  lệch là dừng toàn bộ, **không gộp gì cả** (all-or-nothing, sự
  kiện `job.worktree.apply.refused`); bảng kê của bản cũ thiếu
  băm phía nguồn thì bị từ chối mặc định vì không kiểm chứng
  được. Gộp thành công được đánh dấu vào hồ sơ việc
  (`worktreeAppliedAt` — gộp lần hai bị từ chối) và ghi sự kiện
  `job.worktree.applied` kèm số tệp đã gộp; `--dry-run` chỉ in
  kế hoạch đã kiểm chứng. Mỗi lần thử một bản sao
  **sạch từ nguồn** (bản sao cũ cùng tên bị xoá trước khi chép
  lại) — lần thử lại không mang rác lần trước. Hàng rào nguồn:
  domain chặn từ cổng nạp (đường dẫn phải tuyệt đối; cấm `/`,
  `/home` chính nó, và các gốc hệ thống `/etc`, `/usr`, `/bin`,
  `/sbin`, `/lib*`, `/proc`, `/sys`, `/dev`, `/boot`, `/root`);
  infra kiểm lại trên đĩa lúc chuẩn bị (nguồn phải tồn tại và là
  thư mục; cấm nguồn là thư mục nhà của người dùng và mọi chồng
  lấp hai chiều với thư mục dữ liệu của OS); tổng dung lượng file
  của bản sao bị chặn ở **trần 200MB** — vượt trần thì việc lỗi rõ
  ràng *trước khi chạy* và bản sao dở bị dọn. Lỗi chuẩn bị môi
  trường nói chung (nguồn hỏng, quá trần...) nay thành kết quả
  `failed` rõ lý do từ cả hai worker thật, thay vì ném ra làm
  hỏng chu kỳ của nhân.
- File việc tạo ra trong thư mục riêng của nó trở thành **sản phẩm
  đầu ra (artifacts)** của việc — cơ quan 6 có lệnh kiểm kê chúng.
  (Việc worktree ghi vào bản sao, nên "sản phẩm" của nó chính là
  bảng kê thay đổi ở mục trên — lệnh `artifacts` in cả hai.)

### 3. Hàng đợi việc có trạng thái (job queue)

Mọi việc sống trong một hàng đợi *lưu bền*: OS tắt đi mở lại, việc vẫn còn
nguyên trạng thái. Mỗi việc đi qua đúng 5 trạng thái, không nhảy tắt:

```
queued ──► running ──► done
   │           └─────► failed
   └───────► blocked   (bị cổng chính sách chặn trước khi chạy)
```

Chuyển trạng thái trái bảng này là lỗi lập trình và bị hàm `transition()`
ném lỗi ngay. Nhờ lưu bền + luật chuyển trạng thái chặt, mở hàng đợi ra
lúc nào cũng trả lời được: việc này đang ở đâu, vì sao.

- Mã nguồn: `src/domain/job.ts` (định nghĩa việc + bảng chuyển trạng
  thái), `src/infra/fileJobStore.ts` (lưu file JSON qua bộ ghi
  nguyên tử `src/infra/atomicWrite.ts`: file tạm riêng từng lần ghi
  + fsync + đổi tên + fsync thư mục — ghi dở hay mất điện cũng không
  hỏng file chính; xem thêm "độ bền dữ liệu" ở cơ quan 4).

Ngoài trạng thái, mỗi việc còn mang: **độ ưu tiên** (việc ưu tiên cao
chạy trước; cùng mức thì việc nạp trước chạy trước), **số lần thử lại**
(failed còn lượt thì tự quay lại `queued`), **phụ thuộc việc** và
**lịch định kỳ**:

- **Phụ thuộc việc** (`add --after <jobId>`, lặp lại được): việc chỉ
  chạy khi *mọi* việc phụ thuộc đã `done`. Phụ thuộc nào kết thúc
  `failed`/`blocked` thì việc này bị `blocked` luôn, kèm lý do ghi vào
  nhật ký — không treo vô hạn chờ một việc không bao giờ xong. Logic
  phân loại (sẵn sàng / đang chờ / đã hỏng) nằm ở
  `src/domain/dependencies.ts`.
- **Việc định kỳ** (`add --every <60s|5m|1h>`): việc chạy xong (`done`)
  thì tự xếp lại vào hàng đợi, lần chạy kế tiếp = lúc hoàn thành +
  khoảng. Chưa tới hẹn thì nằm yên ở `queued`, không tính là lỗi.
  Failed hết lượt thử lại thì dừng hẳn ở `failed`, không xếp lịch lại.
- **Lịch theo giờ tường** (`add --at <thời điểm ISO>` /
  `add --daily <HH:MM>` / `add --weekly <thứ> <HH:MM>` /
  `add --monthly <ngày> <HH:MM>`): hẹn theo *đồng hồ treo tường* thay
  vì khoảng đều. Việc `--at` chạy đúng **một lần** vào mốc đã hẹn rồi
  `done` hẳn; mốc nằm trong quá khứ lúc nạp thì coi như đã tới hẹn —
  chạy ngay ở chu kỳ đầu tiên. Việc `--daily` chạy mỗi ngày vào giờ
  `HH:MM` theo **múi giờ của tiến trình** (biến `TZ` nếu có, không thì
  giờ hệ thống của máy); chạy xong thì tự xếp lịch sang *ngày mai cùng
  giờ tường* (sự kiện nhật ký riêng `job.rescheduled.wallclock`),
  failed hết lượt thử lại thì dừng hẳn như việc định kỳ. Việc
  `--weekly` là cùng cơ chế theo tuần: `<thứ>` dạng chữ `mon`…`sun`
  hoặc số `0`–`6` (0 = Chủ nhật), chạy xong xếp sang *tuần sau cùng
  thứ + giờ*. Việc `--monthly` chạy vào `<ngày>` 1–31 mỗi tháng;
  **tháng nào không có ngày hẹn (ngày 31 ở tháng 2) thì BỎ QUA tháng
  đó hẳn** — không chạy bù, không kẹp về ngày cuối tháng. Cả năm kiểu
  lịch (`--every`, `--at`, `--daily`, `--weekly`, `--monthly`) loại
  trừ nhau — một việc chỉ mang một kiểu, xung đột bị từ chối ngay lúc
  tạo. Mọi kiểu lịch đều dùng chung trường `nextRunAt` và chung cơ
  chế tới-hẹn của nhân, nên chúng kết hợp tự nhiên với phụ thuộc
  việc, trần thời gian riêng và thử lại. Logic dịch giờ tường nằm ở
  `src/domain/wallclock.ts`.

### 4. Trí nhớ (memory: nhật ký chỉ-ghi-thêm + trạng thái)

OS có hai thứ trí nhớ:

- **Nhật ký (journal)** — file JSONL *chỉ ghi thêm* (append-only): mỗi sự
  kiện một dòng, có mốc thời gian, loại sự kiện, mã việc, nội dung. Không
  có thao tác sửa hay xoá dòng cũ. Đây là "hộp đen" của OS: chủ mở ra là
  thấy OS đã nhận việc gì, chạy việc gì, chặn việc gì, lúc nào.
- **Trạng thái (state)** — chính là hàng đợi ở cơ quan 3: bức tranh hiện
  tại, khác với nhật ký là dòng lịch sử.

- Mã nguồn: cổng `Journal` trong `src/domain/ports.ts`, cài đặt
  `src/infra/fileJournal.ts`.

Nhật ký còn được **chống sửa bằng chuỗi băm**: mỗi mục mang một mã băm
SHA-256 tính trên (mã băm của mục trước + nội dung mục này), nối nhau
từ một hằng số gốc — sửa hay xoá bất kỳ mục nào ở giữa thì các mục sau
lộ ra ngay. Lệnh `ai-os verify` rà soát toàn bộ chuỗi, báo "nguyên
vẹn" hoặc chỉ đúng mục gãy đầu tiên (mã thoát 1 khi gãy). Logic chuỗi
thuần ở `src/domain/journalChain.ts`, bộ băm ở
`src/infra/sha256Hasher.ts`.

Mỗi sự kiện kết thúc một lần chạy (`job.done` / `job.failed` /
`job.timeout`) còn mang **sổ công sức** của lần chạy đó (trường
`metrics`): thời lượng tường thực, mã thoát, tín hiệu kết liễu, thời
gian CPU và đỉnh bộ nhớ của cây tiến trình — worker đo bằng đồng hồ
đơn điệu + lấy mẫu `/proc` (xem cơ quan 6), nhân ghi kèm vào sự kiện,
và số đo là một phần của nội dung được băm nên sửa số trong file là
gãy chuỗi như sửa chữ. Mục không có `metrics` vẫn băm theo đúng dạng
cũ, nên nhật ký ghi trước tính năng này kiểm chứng lại vẫn nguyên
vẹn. Kiểu dữ liệu: `JobRunRecord` trong `src/domain/ports.ts`.

**Độ bền dữ liệu + khoá liên tiến trình (củng cố lõi):** cả hai thứ
trí nhớ trên đều nằm trong thư mục dữ liệu, và thư mục đó nay có ba
lớp bảo vệ ở tầng hạ tầng:

- **Khoá độc quyền thư mục dữ liệu** — file `LOCK` tạo độc quyền
  (O_EXCL), ghi PID + mốc giữ khoá + token riêng từng lần giữ. Mọi
  thao tác sửa trạng thái của nhân (nạp/huỷ/chạy lại việc, gộp
  worktree, từng chu kỳ chạy) và bước đọc-băm-cuối + ghi-thêm của
  nhật ký đều chạy trong khoá, qua cổng `DataLock`
  (`src/domain/ports.ts`, cài đặt `src/infra/fileDataLock.ts`).
  Tiến trình ai-os thứ hai trên cùng thư mục gặp khoá đang sống thì
  nhận lỗi rõ ràng nêu PID người giữ và mốc giữ — dừng lại thay vì
  ghi đè lẫn nhau. *Khoá cũ hồi* (người giữ đã chết) được thu hồi
  an toàn theo hai tiêu chí ghi rõ: PID không còn tồn tại trên máy,
  hoặc nội dung khoá không đọc được mà file đã già hơn ân hạn 5
  giây (người giữ thật ghi nội dung ngay sau khi tạo file); khi xoá
  khoá cũ hồi phải đối chiếu nội dung không đổi để không xoá nhầm
  khoá mới, và lúc nhả khoá chỉ xoá đúng token của mình. Trong cùng
  một tiến trình, lời gọi lồng trong cùng chuỗi async (nhân giữ
  khoá gọi nhật ký) dùng chung một vùng tới hạn qua
  AsyncLocalStorage; lời gọi độc lập đồng thời trên cùng thể hiện
  thì xếp hàng trong bộ nhớ. Giới hạn nói thẳng: xét PID chỉ có
  nghĩa trên cùng một máy — thư mục dữ liệu không được đặt qua thư
  mục mạng; và đây là khoá tư vấn giữa các tiến trình ai-os, không
  chặn chương trình lạ cố tình ghi vào thư mục.
- **Chịu file hỏng, không mất dữ liệu âm thầm** — file hàng đợi
  hỏng (JSON không đọc được, sai cấu trúc) bị *cách ly* nguyên vẹn
  từng byte sang `queue.json.corrupt-<dấu thời gian>` và thao tác
  nạp ném `CorruptQueueError` nêu đường dẫn bản cách ly + cách
  khôi phục; OS dừng an toàn thay vì coi như hàng đợi trống rồi
  ghi đè mất trắng ở lần lưu sau. Nhật ký bị *cụt dòng cuối* do
  sập giữa lúc ghi thêm thì bộ đọc bỏ qua đoạn cụt và báo riêng
  qua `readWarning()` — lệnh `verify`/`status` in thành cảnh báo
  "dòng cụt do ghi dở", phân biệt rõ với "gãy chuỗi băm" (chuỗi
  của các mục còn lại vẫn nguyên vẹn); lần ghi thêm kế tiếp cắt
  đoạn cụt trước khi ghi. Dòng hỏng ở *giữa* nhật ký là lỗi nghiêm
  trọng: ném `JournalCorruptionError` nêu số dòng. Còn
  `config.json` hỏng cú pháp thì khởi động dừng hẳn, nêu tên file
  + vị trí lỗi của bộ parse — không chạy mặc định âm thầm. Trước
  đợt củng cố này cả ba chỗ đều nuốt lỗi thành giá trị rỗng/mặc
  định; đó là các đường mất dữ liệu lặng lẽ đã bị đóng.

### 5. Cổng chính sách an toàn (policy gate)

Hàng rào của OS, đặt *trước* mọi lần chạy việc. Ba lớp:

1. **Danh sách hành động bị cấm** — các mẫu lệnh bị cấm xuất hiện trong
   dòng lệnh (mặc định gồm `rm -rf`, `sudo`, `shutdown`, `mkfs`, `curl`,
   `wget`… cấu hình được trong `config.json`). Việc chứa mẫu cấm bị
   chuyển thẳng sang `blocked` kèm lý do ghi vào nhật ký — worker không
   bao giờ được chạm vào nó.
2. **Trần mỗi chu kỳ** — tối đa bao nhiêu việc một chu kỳ được nhận
   (`maxJobsPerCycle`) và tổng "ngân sách" chi phí việc của chu kỳ
   (`budgetPerCycle`, mỗi việc có một `cost`). Việc vượt trần không bị
   huỷ — nó *hoãn* sang chu kỳ sau. Đây là cách OS không bao giờ tự
   "chạy hết ga" ngoài ý chủ.
3. **Công tắc dừng khẩn cấp (STOP)** — một file tên `STOP` trong thư mục
   dữ liệu. File tồn tại = nhân dừng nhận việc ngay từ chu kỳ kế tiếp
   (việc đang chạy dở không bị giết giữa chừng). Xoá file = chạy lại.
   Đơn giản đến mức ai cũng tự kiểm chứng được, không cần tin lời OS.

Mọi quyết định của cổng (cho qua / chặn / hoãn / dừng) đều ghi vào nhật
ký — cổng không bao giờ hành động lặng lẽ.

- Mã nguồn: `src/domain/policy.ts` (soi lệnh cấm + lập kế hoạch chu kỳ
  theo trần), `src/infra/fileStopSignal.ts` (công tắc STOP bằng file).

### 6. Báo cáo + bảng trạng thái (reporting)

Cơ quan hướng ra chủ: lệnh `ai-os status` in một báo cáo gọn — công tắc
STOP đang bật hay tắt, hàng đợi đếm theo 5 trạng thái, thông số cổng
chính sách đang hiệu lực, danh sách việc kèm lý do chặn/đầu ra, và các sự
kiện nhật ký gần nhất. Nguyên tắc kế thừa từ nhà máy thật: báo cáo phải
nêu việc cần chủ quyết định lên đầu, và ngày không có tiến triển cũng có
báo cáo nói rõ điều đó.

**Sổ công sức theo việc** (lấy cảm hứng từ theo dõi thời gian của phần
mềm quản lý dự án, ở mức máy): lệnh `ai-os stats` tổng hợp từ toàn bộ
nhật ký — theo từng việc: số lần chạy, số lần xong/lỗi/quá giờ, tổng
và trung bình thời lượng, thời lượng lần gần nhất, tổng CPU, đỉnh bộ
nhớ; kèm tổng toàn hệ thống và tỉ lệ lỗi. Bảng điều khiển web có thêm
cột **Thời lượng** (gần nhất · tổng · số lần chạy) dùng cùng bộ tổng
hợp. Số đo gốc do worker tự đo: thời gian tường bằng đồng hồ đơn điệu
quanh vòng đời tiến trình con (việc bị giết vì quá trần ghi thời
lượng *thực tới lúc bị giết* vào chính sự kiện `job.timeout`), CPU
(user+system) và đỉnh tổng RSS của cả cây tiến trình lấy mẫu từ
`/proc` mỗi ~25ms (`src/infra/processSampler.ts`). Giới hạn nói
thẳng: lấy mẫu không phải hạch toán nhân (Node không phơi
wait4/getrusage cho tiến trình con) — tiến trình cháu sinh–chết gọn
trong một nhịp mẫu có thể bị sót; đo không được (worker giả, không
có `/proc`) thì ghi `null` và hiện "—", không bao giờ bịa số; lần
chạy thuộc nhật ký cũ vẫn được đếm số lần và báo riêng là chưa có
số đo. Bộ tổng hợp thuần ở `src/domain/stats.ts`.

Cùng một trạng thái đó còn xem được trên **bảng điều khiển web**
(`ai-os dashboard`): một trang HTML mở tại máy của chủ, tự làm mới
mỗi 10 giây — số việc theo trạng thái, việc gần nhất, sự kiện nhật
ký, trạng thái cổng an toàn và kết quả kiểm chứng chuỗi băm mới
nhất. Vì nay bảng này *điều khiển được* (thêm việc shell, huỷ việc
đang chờ, chạy lại việc đã lỗi, bấm công tắc STOP ngay trên web),
nó bắt buộc **xác thực bằng token**: token lấy từ biến môi trường
`AI_OS_DASHBOARD_TOKEN` hoặc trường `dashboardToken` trong file cấu
hình — thiếu token thì dashboard *từ chối khởi động*, không chạy
mở. So token hằng-thời-gian (trên bản băm SHA-256), đăng nhập tạo
phiên bằng cookie HttpOnly + SameSite=Strict, mọi POST ghi đều đòi
mã CSRF riêng của phiên, và mỗi hành động ghi một sự kiện nhật ký
riêng (`dashboard.job.add` / `dashboard.job.cancel` /
`dashboard.job.retry` / `dashboard.stop`). Việc thêm qua web đi qua
đúng cổng của nhân như việc thêm bằng CLI — lệnh cấm vẫn bị chặn y
hệt, web không phải đường tắt quanh cổng. Máy chủ vẫn chỉ nghe trên
127.0.0.1; xem từ xa thì dùng đường hầm SSH, không mở ra mạng (chưa
có HTTPS). Hai thao tác ghi mới của nhân — `cancelJob` (việc queued
→ blocked kèm lý do huỷ) và `requeueJob` (việc failed → queued,
*giữ nguyên* số lần đã thử để quy tắc thử lại không bị đặt lại) —
nằm ở domain để mọi đường gọi đều dùng chung một luật. Lệnh `ai-os artifacts <jobId>` kiểm kê sản phẩm đầu
ra của một việc đã xong: tên file, đường dẫn đầy đủ, kích thước, mã
băm SHA-256 và thời gian sửa — để việc phụ thuộc hoặc chính chủ lấy
đường dẫn dùng tiếp (file trên 100MB chỉ liệt kê, không tính băm).

- Mã nguồn: `src/domain/report.ts` (dựng cấu trúc báo cáo, thuần dữ
  liệu) + `src/domain/stats.ts` (tổng hợp sổ công sức, thuần dữ
  liệu) + `src/ui/cli.ts` (in ấn và các lệnh CLI) +
  `src/ui/dashboard.ts` (bảng trạng thái web) +
  `src/infra/fileArtifactInventory.ts` (kiểm kê sản phẩm đầu ra) +
  `src/infra/processSampler.ts` (lấy mẫu CPU/bộ nhớ qua `/proc`).

## Kiến trúc mã nguồn: 3 lớp, chặn bằng máy

Kế thừa nguyên bộ khung ai-factory-template của nhà máy:

```
src/ui/      CLI — chỉ gọi qua domain, không chạm thẳng infra
src/domain/  Nghiệp vụ thuần: job, policy, kernel, report + các "cổng"
src/infra/   Cài đặt cổng: file JSON/JSONL, tiến trình con, đồng hồ
src/main.ts  Điểm lắp ráp duy nhất (composition root)
```

Luật lớp không nằm ở lời nhắc mà nằm ở máy kiểm tra: `npm run check` chạy
ESLint (cấm domain đọc `process.env`, cấm `setTimeout` ngoài
`infra/scheduler.ts`…), TypeScript strict, dependency-cruiser (domain
không được import infra/ui; ui không được import infra; cấm import vòng)
và Vitest. Trong quá trình xây v0.1, cổng này đã bắt được một lỗi thật
(test ở lớp domain import worker của infra) và lỗi được sửa ở mã nguồn
chứ không nới cổng.

## Ranh giới tự hành — OS chỉ tự hành TRONG hàng rào

Đây là phần quan trọng nhất của thiết kế, viết rõ để không ai (kể cả
chính OS) hiểu nhầm:

- **Không tự nhân bản ra ngoài máy.** OS chạy trên máy của chủ, cho mục
  đích của chủ. Nó không tự sao chép sang máy khác, không tự tạo tài
  khoản, không tự mở rộng phạm vi.
- **Không tự tiêu tiền.** Không có cơ quan nào trong OS cầm tiền hay gọi
  dịch vụ trả phí. "Ngân sách" của cổng chính sách là ngân sách *việc*
  (số lượng/chi phí trừu tượng mỗi chu kỳ), không phải tiền thật.
- **Việc vượt rào phải chờ chủ duyệt.** Việc lạ, việc ngoài danh sách đã
  định, việc dính tới tài khoản/pháp lý/tiền thật — OS ghi lại và chờ,
  không tự quyết. Cổng chính sách là danh sách *cấm theo mẫu*, không
  phải hộp cát (sandbox) hoàn hảo: nó chặn được các mẫu nguy hiểm đã
  biết, nhưng không thay thế được việc chủ duyệt các việc lạ. Worker
  nay chạy trong môi trường đã thắt chặt (thư mục riêng từng việc,
  biến môi trường đã gột, trần bộ nhớ) và — cả worker shell lẫn
  worker agent — trong namespace riêng tắt mạng khi máy cho phép,
  kèm gốc file riêng (mức jail) khi máy dựng được: khi đó đường dẫn
  tuyệt đối ngoài thư mục việc không còn tồn tại với việc. Dù vậy
  jail vẫn chưa phải container đầy đủ (không PID namespace, không
  cgroup) nên không gọi nó là hộp cát hoàn chỉnh. Khi chủ chọn
  backend Docker (`workerSandbox: "docker"`), việc chạy trong
  container dùng-một-lần có cgroup thật — lớp hộp mạnh hơn hẳn
  danh sách cấm và tầng namespace, đúng hướng "an toàn bằng hộp
  chứa, không bằng vá danh sách cấm"; microVM mỗi việc là bước
  tiếp theo đã để sẵn cổng, chưa cài đặt.
- **Chủ luôn dừng được ngay.** File STOP là quyền lực tối hậu, hoạt động
  độc lập với mọi cơ quan khác, kể cả khi nhân đang chạy.
- **Mọi hành động đều ghi log.** Không có hành động "ngoài sổ": nhận
  việc, chạy, chặn, hoãn, dừng — tất cả nằm trong nhật ký chỉ-ghi-thêm.

## Đã có gì, và còn thiếu gì

**Đã có (chạy được, có bằng chứng trong `KET-QUA-CHAY-THAT.md`):** cả 6
cơ quan — hàng đợi 5 trạng thái lưu bền với độ ưu tiên, thử lại, phụ
thuộc việc, việc định kỳ theo khoảng và **lịch theo giờ tường** (một
lần `--at`, hằng ngày `--daily`, hằng tuần `--weekly`, hằng tháng
`--monthly`); heartbeat theo lệnh gọi *và* chế độ chạy
nền `serve`; worker shell thật, worker giả, và **worker agent** — việc
được giao cho một lệnh agent ngoài cấu hình được (OS tự nó không nhúng
mô hình AI nào; nó điều phối agent của chủ qua stdin/stdout, trong
cùng hàng rào cổng chính sách + trần + STOP); cổng môi trường worker
(thư mục riêng từng việc, biến môi trường đã gột, trần bộ nhớ),
**tầng cách ly namespace cho cả worker shell lẫn worker agent**
(mạng tắt + mount riêng qua `unshare` không cần root, tự dò khả
năng, ghi mức thực tế vào nhật ký) và **cách ly hệ thống file mức
jail** (gốc file riêng bằng bind mount + chroot trong mount
namespace: chỉ ghi được trong thư mục việc gắn tại /work, hệ thống
gắn chỉ-đọc, đường dẫn ngoài vùng không tồn tại; công tắc riêng
`workerFilesystemIsolation`, tự dò khả năng, lùi mức sạch sẽ kèm
ghi chú lý do) và **PID namespace trong jail** (mức jail+pid: việc
là tiến trình gốc trong namespace tiến trình riêng, không thấy và
không gửi tín hiệu được tới tiến trình máy chủ, /proc mới của
namespace gắn vào gốc khi nền tảng cho mount proc; công tắc riêng
`workerPidIsolation`, dò hai nấc, ghi chú nói đúng cả trường hợp
proc không gắn được) và trần
thời gian riêng từng việc; cổng chính sách (cấm theo mẫu + 2 trần);
STOP bằng file; nhật ký chống sửa bằng chuỗi băm với lệnh `verify`;
sản phẩm đầu ra (artifacts) kiểm kê được; báo cáo CLI + bảng trạng
thái web có xác thực và điều khiển được (token bắt buộc, phiên +
CSRF; thêm/huỷ/chạy lại việc và bấm STOP ngay trên web — việc thêm
qua web vẫn qua đúng cổng chính sách như CLI); **sổ công sức theo
việc** (mỗi sự kiện kết thúc lần chạy mang số đo thời lượng/mã
thoát/tín hiệu/CPU/bộ nhớ dưới bảo vệ chuỗi băm; lệnh `stats` tổng
hợp theo việc + toàn hệ thống; cột Thời lượng trên bảng điều
khiển); **cách ly thư mục kiểu worktree** (`--worktree`: mỗi lần
chạy làm trong một bản sao riêng của thư mục nguồn — nguồn không
bao giờ bị ghi; bảng kê thay đổi thêm/sửa/xoá kèm SHA-256 được
tính khi lần chạy kết thúc kể cả khi failed, lưu vào hồ sơ việc +
sự kiện `job.worktree.diff`, xem bằng lệnh `artifacts`; bản sao
bị dọn sau khi tính kê, nội dung tệp thêm/sửa được chụp lại cho
lệnh gộp; mỗi lần thử lại là một bản sao sạch; trần
bản sao 200MB và hàng rào cấm nguồn hệ thống/thư mục dữ liệu OS/
thư mục nhà; OS không tự gộp về nguồn — gộp bằng lệnh
`apply-worktree` của chủ, có kiểm chứng xung đột all-or-nothing
trước khi ghi); và **lõi dữ liệu đã được củng cố**: khoá file liên
tiến trình cho thư mục dữ liệu (tiến trình thứ hai bị từ chối rõ
ràng thay vì ghi đè lẫn nhau, khoá cũ hồi tự thu hồi), ghi file
trạng thái nguyên tử kèm fsync, và chịu file hỏng không mất dữ
liệu âm thầm (hàng đợi hỏng → cách ly + lỗi rõ ràng; nhật ký cụt
dòng cuối → cảnh báo riêng khác hẳn gãy chuỗi băm; config hỏng cú
pháp → dừng khởi động) — chi tiết ở cơ quan 4; và **tầng backend
sandbox cắm-thay-được** cho cả hai worker (cổng `SandboxBackend`:
backend namespace bọc tầng unshare ở trên, backend **Docker**
chạy mỗi việc trong một container dùng-một-lần — mạng tắt, thư
mục việc tại /work, không-root trong hộp, trần bộ nhớ/CPU bằng
cgroup thật, giết hộp theo tên khi quá trần, tự hạ xuống
namespace kèm cảnh báo nổi bật khi máy không có Docker — chi
tiết ở cơ quan 2); và **cắm AI thật cho việc agent** (cải tiến
22: hợp đồng prompt `{prompt}` qua argv hoặc stdin, bộ chuyển
API HTTP đóng gói sẵn `adapters/openai-agent.mjs` cho endpoint
tương thích OpenAI với khoá chỉ đọc từ biến môi trường qua
`envPassthrough`, công tắc mạng riêng `agentAllowNetwork` cho
hộp agent kèm ghi chú nhật ký nói rõ khi mạng BẬT, và sự kiện
`job.agent` ghi lệnh agent đã chạy với bí mật đã che giấu — chi
tiết ở cơ quan 2; kiểm chứng trọn đường bằng bản build thật với
máy chủ API giả lập cục bộ và CLI agent giả ở cả hai đường
prompt, chạy bằng khoá thật là bước một lệnh của chủ). Số test hiện tại:
**397** (cộng 3 test tích hợp Docker thật tự skip khi máy không
có Docker), `npm run check` xanh.

**Còn thiếu (nói thẳng, chưa làm):**

- **Cách ly mạnh hơn nữa cho worker** — backend Docker đã bịt
  phần cgroup (trần CPU/bộ nhớ theo cơ chế nhân) khi được chọn,
  nhưng backend *namespace* vẫn chưa có cgroup (trần vẫn là
  `ulimit` — PID namespace cũng không thay được cgroup cho
  fork-bomb trong namespace của việc), và container vẫn dùng
  chung nhân với máy chủ: **backend microVM** (mỗi việc một máy
  ảo nhỏ dùng-một-lần, kiểu E2B/Daytona) mới chỉ có hình dạng
  cổng để sẵn, *chưa cài đặt*. Cũng còn thiếu một tài khoản
  người dùng quyền hạn chế riêng cho worker trên máy chủ ở
  backend namespace. Cây gốc jail của mỗi việc hiện được giữ
  lại sau khi chạy (rất nhẹ) — chưa có bước dọn tự động.
- **Xác thực bảng web còn tối thiểu** — đã có token bắt buộc, phiên +
  CSRF và điều khiển được (thêm/huỷ/chạy lại việc, bấm STOP), nhưng
  mới là *một token chung*: chưa phân tài khoản/quyền theo người dùng,
  phiên nằm trong bộ nhớ tiến trình dashboard (khởi động lại là đăng
  xuất hết), và chưa có HTTPS — vẫn dựa vào localhost + đường hầm SSH.
- **Lịch phong phú hơn lịch giờ tường hiện có** — lịch giờ tường đã
  có một lần (`--at`), hằng ngày (`--daily`), hằng tuần (`--weekly`)
  và hằng tháng (`--monthly`); chưa có biểu thức cron đầy đủ. Và khi
  máy **ngủ qua mốc hẹn**, việc chỉ
  chạy bù đúng một lần ở chu kỳ đầu tiên sau khi máy thức (mốc đã qua
  = đã tới hẹn) — các lần hẹn bị bỏ lỡ trong lúc máy ngủ không được
  chạy bù từng lần.
- **Nhiều hàng đợi** — hiện mọi việc chung một hàng đợi duy nhất.
- **Giới hạn của lệnh gộp worktree** — lệnh `apply-worktree` đã
  có (xem mục worktree ở cơ quan 2), nhưng cố ý còn hẹp: gộp là
  **all-or-nothing theo cả bảng kê** — chưa có gộp chọn lọc từng
  tệp; tệp **quá ngưỡng băm 100MB không gộp được** (không băm,
  không bản chụp nội dung — lệnh báo rõ thay vì gộp mù); thư mục
  ở nguồn bị rỗng sau khi xoá tệp theo kê **không được dọn**
  theo (bảng kê là bảng kê tệp, không phải bảng kê thư mục);
  và việc gộp dựa trên kiểm chứng băm tại thời điểm gọi lệnh —
  không có khoá (lock) chống một tiến trình khác sửa nguồn đúng
  giữa lúc đang ghi.
