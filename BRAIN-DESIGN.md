# Thiết kế cắm não cho ai-os (BRAIN-DESIGN)

*Tài liệu thiết kế — giai đoạn A. Mọi thứ trong tài liệu này mô tả
hướng xây dựng, KHÔNG phải tính năng đã chạy được. Chỗ nào nói về
tương lai đều ghi rõ "thiết kế, chưa xây".*

## 1. Mục tiêu

ai-os hiện là một cái khung: có hàng đợi việc, có lịch hẹn giờ, có
hộp cách ly (sandbox) để chạy việc an toàn, có bước kiểm chứng, có
sổ ghi nhớ. Nhưng khung chưa có **não** — nó chỉ chạy những việc con
người nạp sẵn vào, không tự nghĩ ra việc mới.

Mục tiêu của thiết kế này: **chỉ cần sau này cắm một não AI thật
vào (bất kỳ chương trình agent hay mô hình AI ngoài nào), ai-os sẽ
tự vận hành được** — tự quét tìm nguồn việc, tự đánh giá việc nào
đáng làm, tự nạp việc vào hàng đợi, tự chạy trong hộp cách ly, tự
kiểm chứng kết quả, và tự ghi lại kinh nghiệm để lần sau làm tốt
hơn. Con người chỉ còn việc đặt giới hạn (ngân sách, lệnh được
phép) và đọc báo cáo.

Tài liệu này không cắm não thật và không hứa hẹn thời gian. Nó chỉ
chốt sẵn: não sẽ cắm vào đâu, não được phép làm gì, não phải tuân
theo hợp đồng nào — để khi xây tiếp thì không phải đập khung làm
lại.

## 2. Vòng tự vận hành

Toàn bộ hệ tự vận hành là một vòng khép kín, quay đi quay lại:

```text
        ┌──────────────────────────────────────────────────┐
        │                                                  │
        ▼                                                  │
  ┌───────────┐    ┌───────────┐    ┌──────────────────┐   │
  │ 1. QUÉT   │───▶│ 2. NÃO    │───▶│ 3. NẠP VIỆC      │   │
  │ nguồn     │    │ đánh giá  │    │ vào hàng đợi     │   │
  │ (giác     │    │ (việc nào │    │ (đúng hàng,     │   │
  │  quan)    │    │  đáng làm,│    │  đúng trần)     │   │
  │           │    │  chi phí?)│    │                  │   │
  └───────────┘    └───────────┘    └────────┬─────────┘   │
                                           │               │
                                           ▼               │
  ┌───────────┐    ┌───────────┐    ┌──────────────────┐   │
  │ 6. GHI NHỚ│◀───│ 5. KIỂM   │◀───│ 4. CHẠY          │   │
  │ rút kinh  │    │ CHỨNG     │    │ trong hộp cách ly│   │
  │ nghiệm    │    │ (đạt/trượt│    │ (sandbox)        │   │
  │           │    │  và vì sao)│    │                  │   │
  └───────────┘    └───────────┘    └──────────────────┘   │
        │                                                  │
        └────── kinh nghiệm được nạp lại vào bước 2 ───────┘
```

Giải thích từng bước bằng ngôn ngữ thường:

1. **Quét nguồn** — hệ thống nhìn ra ngoài qua các "giác quan":
   các lệnh quét chuẩn hoá (ví dụ quét danh sách cuộc thi mới,
   quét thư mục, đọc trạng thái kho code). Đầu ra là dữ kiện có
   cấu trúc (danh sách rõ ràng), không phải đoạn văn tự do.
2. **Não đánh giá** — một việc đặc biệt tên là "giám đốc" (xem
   mục 4a) chạy theo lịch, đọc dữ kiện quét được + kinh nghiệm đã
   ghi nhớ, rồi quyết định: việc nào đáng làm, việc nào bỏ qua,
   chi phí bao nhiêu là vừa.
3. **Nạp việc** — giám đốc không tự chạy việc; nó chỉ *sinh ra
   các việc mới* và nạp vào hàng đợi, đúng hàng đợi và đúng trần
   của hàng đó. Hàng đợi là nơi duy nhất việc được nhận vào hệ.
4. **Chạy** — các việc được lấy ra chạy trong hộp cách ly như
   ai-os vẫn làm: mạng tắt mặc định, thư mục riêng, giới hạn bộ
   nhớ và thời gian.
5. **Kiểm chứng** — việc chạy xong chưa phải là xong: một lệnh
   kiểm chứng độc lập phán "đạt" hay "trượt" và vì sao. Trượt thì
   việc bị tính là hỏng và chạy lại theo luật thử lại sẵn có.
6. **Ghi nhớ rút kinh nghiệm** — kết quả kiểm chứng và sổ công
   sức (mất bao lâu, tốn bao nhiêu token) được đúc thành các dòng
   kinh nghiệm ngắn, ghi vào bộ nhớ dự án. Lượt quét sau, những
   kinh nghiệm này được nạp lại vào bước 2 — đó là cách hệ "học"
   ở thiết kế này (xem giới hạn ở mục 6).

## 3. Các ổ cắm ĐÃ CÓ

Những mảnh dưới đây đã xây xong và đã kiểm chứng trong ai-os hiện
tại. Mỗi mảnh là một ổ cắm mà não tương lai sẽ dùng:

| Cải tiến | Nó là gì | Vai trò trong vòng tự vận hành |
|---|---|---|
| #22 — Việc dạng agent | Việc có thể giao cho một lệnh agent ngoài bất kỳ (gửi yêu cầu qua stdin), mạng tắt mặc định | **Chỗ cắm não**: giám đốc và mọi việc "cần suy nghĩ" đều chạy qua ổ này; đổi não = đổi lệnh cấu hình, không sửa khung |
| #26 — Cổng giấu khoá | Khoá API thật không bao giờ lọt vào tay chương trình agent; agent chỉ cầm khoá giả, cổng trung gian hoán khoá thật khi gọi ra ngoài | Não gọi được API trả phí mà **không lộ khoá**, kể cả khi não bị lừa in ra môi trường của nó |
| #27 — Bước kiểm chứng | Mỗi việc có thể gắn một lệnh kiểm chứng riêng; đạt mới tính xong, trượt thì chạy lại | **Trọng tài của vòng**: não không tự chấm bài của mình; kết quả kiểm chứng là đầu vào của bước ghi nhớ |
| #28 / #32 / #44 — Bộ nhớ dự án | Kho ghi nhớ chung: hệ tự nạp mục liên quan vào yêu cầu của việc agent, việc chạy xong có thể đề xuất ghi thêm qua dòng `AIOS-MEMORY:`; có lệnh xoá từng mục; các trần ghi đều chỉnh được trong cấu hình | **Trí nhớ dài hạn của vòng học**: kinh nghiệm nằm ở đây và được nạp lại theo ngữ cảnh |
| #29 / #30 — Truy vết + đếm token thật | Mỗi lần chạy được ghi thành các đoạn vết (span) theo chuẩn OpenTelemetry; số token thật do chính chương trình agent báo về qua kênh riêng | **Sổ đo của vòng**: biết mỗi việc tốn bao nhiêu token/thời gian — nguyên liệu để đo "có học được không" (mục 4c) |
| #31 / #44 — Các trần trong cấu hình | Giới hạn nạp ngữ cảnh (kết quả việc phụ thuộc, bộ nhớ) và giới hạn ghi bộ nhớ đều là khoá cấu hình, sai là từ chối khởi động | **Van chỉnh của vòng**: chủ nhân siết/nới mức "đậm" của ngữ cảnh và bộ nhớ mà không sửa code |
| #46 — Lịch cron đầy đủ | Việc có thể hẹn bằng biểu thức cron 5 trường chuẩn (phút giờ ngày tháng thứ) | **Nhịp của vòng**: giám đốc và các lệnh quét chạy đúng nhịp này, không cần ai đánh thức |
| #47 — Nhiều hàng đợi có trần riêng | Việc thuộc về hàng đợi có tên; mỗi hàng có trần số việc và trần ngân sách riêng mỗi chu kỳ; chọn việc luân phiên công bằng giữa các hàng | **Ngăn chứa có hạn mức**: việc giám đốc sinh ra đi vào hàng riêng với trần riêng, không tràn ngập việc thường |

## 4. Các mảnh CÒN THIẾU — thiết kế ngay, chưa xây

Bốn mảnh dưới đây **chưa có trong code**. Thiết kế chốt ở đây để
giai đoạn B xây đúng hợp đồng, không xây thừa.

### 4a. Vai "giám đốc" — việc sinh việc

**Ý tưởng:** giám đốc là một *loại việc định kỳ* như mọi việc
khác (chạy trong hộp cách ly, qua ổ cắm agent #22, theo lịch cron
#46) — chỉ khác ở đầu ra: thay vì sản phẩm cuối, đầu ra của nó là
**một danh sách việc mới** để nạp vào hàng đợi.

**Hợp đồng vào (những gì giám đốc được nhận):**

- Dữ kiện quét mới nhất từ các giác quan (mục 4b), dạng có cấu
  trúc, có giới hạn độ dài như các trần nạp ngữ cảnh hiện tại.
- Các mục bộ nhớ liên quan (qua cơ chế nạp bộ nhớ #28 sẵn có).
- Ảnh chụp trạng thái hàng đợi: mỗi hàng còn bao nhiêu chỗ theo
  trần của nó — để giám đốc không sinh việc vượt trần vô ích.

**Hợp đồng ra (những gì giám đốc được phép trả về):**

- Một danh sách việc đề xuất, mỗi việc gồm đúng các trường mà
  lệnh nạp việc hiện tại đã có: tiêu đề, loại việc (shell/agent),
  lệnh hoặc yêu cầu, hàng đợi đích, chi phí ước tính, mức ưu
  tiên, lệnh kiểm chứng (bắt buộc với việc do giám đốc sinh —
  việc không có cách kiểm chứng thì không được sinh).
- **Giới hạn cứng:** mỗi lượt giám đốc sinh tối đa N việc (N là
  khoá cấu hình mới, mặc định nhỏ — ví dụ 5); tổng chi phí ước
  tính của cả lượt không vượt ngân sách lượt (mục 4d). Vượt giới
  hạn thì phần thừa bị cắt và ghi nhật ký, không im lặng nuốt.
- Giám đốc **không được** tự nạp thẳng vào hàng đợi: danh sách
  đề xuất đi qua một bước gác cổng của nhân hệ thống (kiểm tra
  định dạng, kiểm tra trần, kiểm tra danh sách lệnh cấm như mọi
  việc khác) rồi mới thành việc thật. Não đề xuất — khung quyết
  định nhận hay không, giống cách bộ nhớ #28 vẫn làm ("agent đề
  xuất, nhân hệ thống ghi").

**Thiết kế, chưa xây:** loại việc `director`, định dạng danh
sách đề xuất, bước gác cổng, và hai khoá cấu hình giới hạn trên.

### 4b. "Giác quan" — lệnh quét chuẩn hoá

**Ý tưởng:** não không được tự ý chạy lệnh tuỳ tiện để "nhìn ra
ngoài". Nó chỉ được gọi các **lệnh quét đã đăng ký trước**, mỗi
lệnh là một giác quan: một việc shell thường (chạy trong hộp cách
ly như mọi việc) có đầu ra bắt buộc là **dữ kiện có cấu trúc**
(một danh sách bản ghi JSON, mỗi bản ghi có các trường cố định do
lệnh đó khai báo).

**Hợp đồng của một giác quan:**

- Khai báo tĩnh trong cấu hình: tên giác quan, lệnh chạy, các
  trường đầu ra, giới hạn số bản ghi tối đa mỗi lần quét.
- Đầu ra sai định dạng → lượt quét đó bị bỏ, ghi nhật ký, giám
  đốc nhận được "giác quan X hỏng" thay vì dữ kiện rác.
- Giác quan chỉ đọc: lệnh quét bị gác cổng như mọi việc shell
  (danh sách lệnh cấm áp dụng đầy đủ), và mặc định không có mạng
  trừ khi chủ nhân bật riêng cho việc agent như hiện tại.
- Ví dụ giác quan dự kiến (minh hoạ, chưa xây): quét danh sách
  cuộc thi đang mở; quét trạng thái các kho code; quét thư mục
  đầu vào của chủ nhân.

**Thiết kế, chưa xây:** định dạng khai báo giác quan, bộ kiểm
tra định dạng đầu ra, và cách gắn kết quả quét vào hợp đồng vào
của giám đốc (mục 4a).

### 4c. Vòng học — từ kết quả thành kinh nghiệm

**Ý tưởng:** "học" ở đây là một vòng khép kín bằng dữ kiện đo
được, không phải cảm tính:

1. Mỗi việc chạy xong có ba dữ kiện cứng: kết quả kiểm chứng
   (đạt/trượt + lý do trượt), sổ công sức (thời lượng, token —
   từ #29/#30), và trần/ngữ cảnh đã nạp cho nó.
2. Một việc tổng kết định kỳ (chạy như việc thường) đọc các dữ
   kiện này theo cửa sổ thời gian (ví dụ 7 ngày), đúc thành các
   dòng kinh nghiệm ngắn theo đúng định dạng bộ nhớ hiện tại
   (`AIOS-MEMORY: <chủ đề> | <nội dung>`), ví dụ: "loại việc X
   với nhà cung cấp Y trượt kiểm chứng 4/5 lần vì lý do Z — lần
   sau đổi cách làm W hoặc bỏ qua".
3. Kinh nghiệm vào bộ nhớ qua đúng đường ghi hiện tại (trần ghi
   #44 áp dụng đầy đủ; mục trùng bị từ chối; chủ nhân xoá được
   từng mục bằng lệnh #32).
4. Lượt giám đốc sau nạp các mục liên quan vào ngữ cảnh (cơ chế
   #28 sẵn có) — kinh nghiệm cũ thật sự ảnh hưởng quyết định
   mới, khép kín vòng ở mục 2.

**Tiêu chí đo "có học được không"** (đo bằng số có sẵn trong sổ,
không đo bằng cảm giác):

- **Tỉ lệ việc đạt kiểm chứng** theo cửa sổ trượt 7 ngày: nếu
  kinh nghiệm có tác dụng, tỉ lệ này phải tăng (hoặc giữ cao)
  theo thời gian thay vì đứng yên.
- **Tỉ lệ trượt lặp lại cùng một lý do**: một lý do trượt đã có
  mục kinh nghiệm tương ứng mà vẫn tái diễn nhiều lần = vòng học
  không ăn — phải báo cáo chủ nhân thay vì tự nhận là đang học.
- **Chi phí mỗi việc đạt** (token + thời lượng trên mỗi việc đạt
  kiểm chứng): học tốt thì con số này giảm dần.
- Ba con số trên được tính từ nhật ký và sổ vết hiện có; việc
  tổng kết ghi chúng vào báo cáo trạng thái để chủ nhân đối
  chiếu bất cứ lúc nào.

**Thiết kế, chưa xây:** việc tổng kết định kỳ và ba công thức đo
trên. (Cơ chế ghi/nạp bộ nhớ mà nó dùng thì đã có sẵn: #28, #32,
#44.)

### 4d. Hàng rào an toàn cho não

Não là chương trình ngoài, có thể sai hoặc bị dữ kiện quét được
lừa. Hàng rào dưới đây là điều kiện để cắm não, không phải tuỳ
chọn:

- **Ngân sách mỗi chu kỳ:** tổng chi phí việc (gồm cả việc giám
  đốc sinh ra) bị chặn bởi trần ngân sách toàn cục hiện tại cộng
  trần riêng của từng hàng đợi (#47). Giám đốc có thêm ngân sách
  lượt riêng (mục 4a) — hết ngân sách là dừng sinh việc, ghi
  nhật ký, chờ chu kỳ sau.
- **Mạng tắt mặc định:** giữ nguyên luật hiện tại — chỉ việc
  agent mới có thể được bật mạng, và chỉ khi chủ nhân cấu hình;
  việc shell và giác quan không có mạng. Khoá API chỉ đi qua
  cổng giấu khoá (#26), không qua biến môi trường trần.
- **Lệnh được phép:** mọi việc — kể cả việc giám đốc sinh — đều
  qua cổng chính sách và danh sách lệnh cấm hiện tại trước khi
  chạy; giám đốc không có đường vòng. Việc chạm tới tài khoản,
  tiền, hay tư cách pháp lý nằm ngoài hàng rào tự chủ hiện tại:
  hệ ghi lại và chờ chủ nhân, không tự quyết.
- **Mọi hành động vào nhật ký chuỗi băm:** sinh việc, gác cổng
  từ chối, cắt bớt vì vượt giới hạn, ghi kinh nghiệm — tất cả
  phải là sự kiện trong nhật ký chuỗi băm hiện tại, để chủ nhân
  chạy `verify` kiểm được toàn bộ quá trình không bị sửa lén.
  Thiết kế này không thêm loại sự kiện nào phá vỡ định dạng cũ:
  nhật ký cũ phải kiểm chứng nguyên vẹn như trước.
- **Công tắc STOP hiện tại vẫn là tối cao:** dừng khẩn cấp dừng
  cả giám đốc lẫn việc nó đã sinh.

## 5. Lộ trình 3 giai đoạn

- **Giai đoạn A — Thiết kế (tài liệu này).** Chốt vòng tự vận
  hành, các ổ cắm đã có, hợp đồng của bốn mảnh còn thiếu và hàng
  rào an toàn. *Trạng thái: xong khi tài liệu này được duyệt.*
- **Giai đoạn B — Xây khung các mảnh thiếu (thiết kế, chưa
  làm).** Xây loại việc giám đốc + hợp đồng sinh việc + gác cổng
  (4a), khai báo giác quan + kiểm tra định dạng đầu ra (4b), và
  việc tổng kết của vòng học (4c) — tất cả chạy được với **bất
  kỳ lệnh agent ngoài nào** qua ổ cắm #22, kể cả một chương
  trình giả lập đơn giản để kiểm chứng, **chưa cần khoá API
  thật**. Tiêu chí xong: chạy thử đầu-cuối một vòng khép kín
  bằng agent giả lập — quét → sinh việc → chạy → kiểm chứng →
  ghi kinh nghiệm → lượt sau nạp lại được kinh nghiệm đó.
- **Giai đoạn C — Cắm não thật (cần quyết định của chủ nhân).**
  Chọn một não thật (chương trình agent có sẵn hoặc adapter gọi
  API), cấp khoá API qua cổng giấu khoá (#26), đặt ngân sách chi
  tiêu thật. *Điều kiện bắt buộc trước giai đoạn này: chủ nhân
  quyết định rõ khoá API của nhà cung cấp nào và trần chi tiêu —
  hệ thống không tự tạo tài khoản và không tự chi tiền.*

## 6. Giới hạn thành thật

- **Bộ nhớ hiện tại khớp theo từ khoá**, không hiểu nghĩa: mục
  kinh nghiệm chỉ được nạp lại khi yêu cầu của việc mới có chung
  từ khoá đủ dài với nó. Kinh nghiệm viết bằng tiếng Việt ngắn
  (từ 1–2 ký tự bị bỏ qua khi khớp) sẽ khớp yếu — vòng học ở
  thiết kế này kế thừa nguyên giới hạn đó.
- **"Tự học" ở đây nghĩa là**: rút kinh nghiệm dạng văn bản, lưu
  vào bộ nhớ, và nạp lại theo ngữ cảnh cho các lượt sau. Nó
  **không phải** huấn luyện lại mô hình, không làm mô hình nền
  thông minh hơn, và chất lượng "bài học" phụ thuộc hoàn toàn vào
  não được cắm ở giai đoạn C.
- **Não chưa tồn tại trong hệ:** đến hết giai đoạn B, ai-os vẫn
  không tự nghĩ được gì — nó chỉ sẵn sàng để được nghĩ hộ một
  cách có kiểm soát. Mọi tuyên bố "tự vận hành" chỉ đúng sau
  giai đoạn C và trong hàng rào ở mục 4d.
- Hàng rào an toàn hiện tại vẫn là **danh sách cấm**, không phải
  hộp cách ly tuyệt đối; hộp cách ly (namespace/Docker/microVM)
  là lớp chặn chính cho mã lạ, và các giới hạn thành thật của
  từng lớp đã ghi trong README chính.
