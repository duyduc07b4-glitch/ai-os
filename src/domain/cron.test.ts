import { nextCronOccurrence, parseCronExpression } from "./cron.js";

describe("cron — đọc biểu thức: các dạng hợp lệ", () => {
  it("bước + khoảng + danh sách thứ: */15 9-17 * * 1-5", () => {
    const schedule = parseCronExpression("*/15 9-17 * * 1-5");
    expect(schedule.expression).toBe("*/15 9-17 * * 1-5");
    expect(schedule.minutes).toEqual([0, 15, 30, 45]);
    expect(schedule.hours).toEqual([9, 10, 11, 12, 13, 14, 15, 16, 17]);
    expect(schedule.daysOfMonth).toHaveLength(31);
    expect(schedule.months).toHaveLength(12);
    expect(schedule.daysOfWeek).toEqual([1, 2, 3, 4, 5]);
    expect(schedule.domRestricted).toBe(false);
    expect(schedule.dowRestricted).toBe(true);
  });

  it("chuẩn hoá khoảng trắng thừa khi lưu biểu thức", () => {
    expect(parseCronExpression("  */15   9-17  * * 1-5 ").expression).toBe(
      "*/15 9-17 * * 1-5",
    );
  });

  it("danh sách giờ và bước trong khoảng giờ", () => {
    expect(parseCronExpression("0 9,17 * * *").hours).toEqual([9, 17]);
    expect(parseCronExpression("0 9-17/2 * * *").hours).toEqual([
      9, 11, 13, 15, 17,
    ]);
  });

  it('dạng "a/n" hiểu là "a-<max>/n" như cron chuẩn', () => {
    expect(parseCronExpression("5/20 * * * *").minutes).toEqual([5, 25, 45]);
  });

  it("thứ 0, 7 và sun đều là Chủ nhật; tên tháng/thứ không phân biệt hoa thường", () => {
    expect(parseCronExpression("0 9 * * 0").daysOfWeek).toEqual([0]);
    expect(parseCronExpression("0 9 * * 7").daysOfWeek).toEqual([0]);
    expect(parseCronExpression("0 9 * * sun").daysOfWeek).toEqual([0]);
    expect(parseCronExpression("0 9 * * SUN").daysOfWeek).toEqual([0]);
    expect(parseCronExpression("0 9 * * mon-fri").daysOfWeek).toEqual([
      1, 2, 3, 4, 5,
    ]);
    expect(parseCronExpression("0 9 1 jan,apr *").months).toEqual([1, 4]);
    expect(parseCronExpression("0 9 1 JAN *").months).toEqual([1]);
  });

  it('"*/2" ở trường ngày được coi là BỊ GIỚI HẠN (như cron-forge), "*" trần thì không', () => {
    expect(parseCronExpression("0 0 */2 * *").domRestricted).toBe(true);
    expect(parseCronExpression("0 0 * * *").domRestricted).toBe(false);
    expect(parseCronExpression("0 0 * * *").dowRestricted).toBe(false);
  });
});

describe("cron — đọc biểu thức: từ chối ngay với lỗi nêu rõ trường/mục sai", () => {
  it("rỗng, thiếu trường, thừa trường giây, macro @", () => {
    expect(() => parseCronExpression("")).toThrow("biểu thức rỗng");
    expect(() => parseCronExpression("* * * *")).toThrow("cần đúng 5 trường");
    expect(() => parseCronExpression("0 0 9 * * *")).toThrow(
      "không có trường giây",
    );
    expect(() => parseCronExpression("@daily")).toThrow(
      'macro "@daily" không được hỗ trợ',
    );
  });

  it("giá trị ngoài khoảng bị nêu đúng tên trường", () => {
    expect(() => parseCronExpression("61 * * * *")).toThrow(
      "trường phút (trường 1) — giá trị 61 nằm ngoài khoảng cho phép 0–59",
    );
    expect(() => parseCronExpression("* 24 * * *")).toThrow(
      "trường giờ (trường 2) — giá trị 24 nằm ngoài khoảng cho phép 0–23",
    );
    expect(() => parseCronExpression("* * 0 * *")).toThrow(
      "trường ngày-trong-tháng (trường 3) — giá trị 0 nằm ngoài khoảng cho phép 1–31",
    );
    expect(() => parseCronExpression("* * * 13 *")).toThrow(
      "trường tháng (trường 4) — giá trị 13 nằm ngoài khoảng cho phép 1–12",
    );
    expect(() => parseCronExpression("* * * * 8")).toThrow(
      "trường ngày-trong-tuần (trường 5) — giá trị 8 nằm ngoài khoảng cho phép 0–7",
    );
  });

  it("bước sai, khoảng ngược, mục rỗng, giá trị không đọc được", () => {
    expect(() => parseCronExpression("*/0 * * * *")).toThrow(
      'bước "0" trong mục "*/0" không hợp lệ',
    );
    expect(() => parseCronExpression("17-9 * * * *")).toThrow(
      'khoảng "17-9" bị ngược',
    );
    expect(() => parseCronExpression("1,,2 * * * *")).toThrow(
      "có mục rỗng trong danh sách",
    );
    expect(() => parseCronExpression("x * * * *")).toThrow(
      'trường phút (trường 1) — giá trị "x" không đọc được',
    );
    expect(() => parseCronExpression("* * * foo *")).toThrow(
      'trường tháng (trường 4) — giá trị "foo" không đọc được',
    );
    expect(() => parseCronExpression("1-2-3 * * * *")).toThrow(
      'khoảng "1-2-3" không hợp lệ',
    );
  });
});

describe("cron — lần chạy kế tiếp", () => {
  // 28/11/2026 là Thứ bảy; 29/11 Chủ nhật; 30/11 Thứ hai; 4/12 Thứ sáu.
  it("mỗi 15 phút trong giờ hành chính: trong buổi thì tới mốc 15 phút kế, hết buổi Thứ sáu thì sang Thứ hai", () => {
    expect(
      nextCronOccurrence("2026-11-30T09:07:00.000Z", "*/15 9-17 * * 1-5", "UTC"),
    ).toBe("2026-11-30T09:15:00.000Z");
    // Thứ sáu 4/12 17:45: chế độ thường là chính mốc đó (khớp biểu thức);
    // "sau tuyệt đối" (xếp lịch lại sau khi chạy) nhảy qua cuối tuần.
    expect(
      nextCronOccurrence("2026-12-04T17:45:00.000Z", "*/15 9-17 * * 1-5", "UTC"),
    ).toBe("2026-12-04T17:45:00.000Z");
    expect(
      nextCronOccurrence("2026-12-04T17:45:00.000Z", "*/15 9-17 * * 1-5", "UTC", {
        strictlyAfter: true,
      }),
    ).toBe("2026-12-07T09:00:00.000Z");
  });

  it("danh sách giờ: 9h và 17h mỗi ngày", () => {
    expect(
      nextCronOccurrence("2026-11-28T10:00:00.000Z", "0 9,17 * * *", "UTC"),
    ).toBe("2026-11-28T17:00:00.000Z");
    expect(
      nextCronOccurrence("2026-11-28T18:00:00.000Z", "0 9,17 * * *", "UTC"),
    ).toBe("2026-11-29T09:00:00.000Z");
  });

  it("bước trong khoảng giờ và bước từ một giá trị", () => {
    expect(
      nextCronOccurrence("2026-11-28T10:00:00.000Z", "0 9-17/2 * * *", "UTC"),
    ).toBe("2026-11-28T11:00:00.000Z");
    expect(
      nextCronOccurrence("2026-11-28T00:06:00.000Z", "5/20 * * * *", "UTC"),
    ).toBe("2026-11-28T00:25:00.000Z");
  });

  it("đúng phút khớp: chế độ thường lấy chính mốc đó, sau-tuyệt-đối sang kỳ sau; qua giây thì mốc phút đó đã qua", () => {
    expect(
      nextCronOccurrence("2026-11-28T08:30:00.000Z", "30 8 * * *", "UTC"),
    ).toBe("2026-11-28T08:30:00.000Z");
    expect(
      nextCronOccurrence("2026-11-28T08:30:00.000Z", "30 8 * * *", "UTC", {
        strictlyAfter: true,
      }),
    ).toBe("2026-11-29T08:30:00.000Z");
    // 08:30:45 — ứng viên 08:30:00 đã ở quá khứ 45 giây, không chạy bù.
    expect(
      nextCronOccurrence("2026-11-28T08:30:45.000Z", "30 8 * * *", "UTC"),
    ).toBe("2026-11-29T08:30:00.000Z");
  });

  it("quy tắc OR kinh điển: '0 0 15 * 1' chạy ngày 15 VÀ mọi Thứ hai — không phải ngày vừa là 15 vừa là Thứ hai", () => {
    // Từ Thứ bảy 28/11/2026: Thứ hai gần nhất là 30/11, ngày 15 gần
    // nhất là 15/12 — OR cho 30/11. Nếu hiểu AND thì phải đợi tới
    // 15/2/2027 (ngày 15 đầu tiên rơi vào Thứ hai).
    expect(
      nextCronOccurrence("2026-11-28T00:00:00.000Z", "0 0 15 * 1", "UTC"),
    ).toBe("2026-11-30T00:00:00.000Z");
    // Thứ hai 14/12/2026 vừa chạy xong (sau tuyệt đối): kế tiếp là
    // ngày 15/12 theo vế ngày-trong-tháng, không phải Thứ hai 21/12.
    expect(
      nextCronOccurrence("2026-12-14T00:00:00.000Z", "0 0 15 * 1", "UTC", {
        strictlyAfter: true,
      }),
    ).toBe("2026-12-15T00:00:00.000Z");
  });

  it('"*/2" ở trường ngày vẫn kích hoạt vế OR (bị giới hạn như cron-forge)', () => {
    // Ngày lẻ HOẶC Thứ hai: từ Thứ bảy 28/11 (ngày chẵn, không phải
    // Thứ hai) → Chủ nhật 29/11 khớp qua vế ngày lẻ. Nếu "*/2" bị coi
    // là "*" (kiểu Vixie) thì đáp án sẽ là Thứ hai 30/11.
    expect(
      nextCronOccurrence("2026-11-28T00:00:00.000Z", "0 0 */2 * 1", "UTC"),
    ).toBe("2026-11-29T00:00:00.000Z");
  });

  it("chỉ một vế bị giới hạn thì chỉ vế đó quyết định", () => {
    expect(
      nextCronOccurrence("2026-11-28T00:00:00.000Z", "0 9 15 * *", "UTC"),
    ).toBe("2026-12-15T09:00:00.000Z");
    // Thứ bảy 28/11 10:00 đã qua 09:00 → Thứ bảy tuần sau 5/12.
    expect(
      nextCronOccurrence("2026-11-28T10:00:00.000Z", "0 9 * * 6", "UTC"),
    ).toBe("2026-12-05T09:00:00.000Z");
  });

  it("Chủ nhật viết bằng 0, 7 hay sun cho cùng một lần chạy", () => {
    for (const expr of ["0 9 * * 0", "0 9 * * 7", "0 9 * * sun"]) {
      expect(nextCronOccurrence("2026-11-28T08:00:00.000Z", expr, "UTC")).toBe(
        "2026-11-29T09:00:00.000Z",
      );
    }
  });

  it("cuối tháng: ngày 31 bỏ qua tháng 2 hẳn, không kẹp về cuối tháng", () => {
    expect(
      nextCronOccurrence("2027-02-10T00:00:00.000Z", "0 9 31 * *", "UTC"),
    ).toBe("2027-03-31T09:00:00.000Z");
    expect(
      nextCronOccurrence("2027-01-31T09:00:00.000Z", "0 9 31 * *", "UTC", {
        strictlyAfter: true,
      }),
    ).toBe("2027-03-31T09:00:00.000Z");
  });

  it("ngày 29/2: chỉ chạy năm nhuận, kể cả qua năm thế kỷ — và biểu thức không bao giờ khớp thì ném lỗi rõ", () => {
    // 2027 không nhuận: lần kế là 29/2/2028.
    expect(
      nextCronOccurrence("2027-03-01T00:00:00.000Z", "0 9 29 2 *", "UTC"),
    ).toBe("2028-02-29T09:00:00.000Z");
    // Vừa chạy xong 29/2/2028 (sau tuyệt đối): 2029–2031 không nhuận
    // → lần kế là 29/2/2032.
    expect(
      nextCronOccurrence("2028-02-29T09:00:00.000Z", "0 9 29 2 *", "UTC", {
        strictlyAfter: true,
      }),
    ).toBe("2032-02-29T09:00:00.000Z");
    // Ngày 31 tháng 2 không tồn tại ở bất kỳ năm nào.
    expect(() =>
      nextCronOccurrence("2026-11-28T00:00:00.000Z", "0 0 31 2 *", "UTC"),
    ).toThrow("Không tìm được lần chạy kế tiếp");
  });

  it("tên tháng + tên thứ: Thứ hai của tháng 1", () => {
    // Tháng 1/2027: 1/1 là Thứ sáu, Thứ hai đầu tiên là 4/1.
    expect(
      nextCronOccurrence("2026-11-28T00:00:00.000Z", "0 9 * jan mon", "UTC"),
    ).toBe("2027-01-04T09:00:00.000Z");
  });

  it("tôn trọng múi giờ của tiến trình (Asia/Tokyo): giờ và THỨ đều tính theo lịch địa phương", () => {
    // 2026-11-27T16:00Z = 01:00 Thứ bảy 28/11 giờ Tokyo: 09:00 Tokyo
    // hôm nay là 00:00Z ngày 28/11.
    expect(
      nextCronOccurrence("2026-11-27T16:00:00.000Z", "0 9 * * *", "Asia/Tokyo"),
    ).toBe("2026-11-28T00:00:00.000Z");
    // Thứ hai theo lịch Tokyo: 30/11 09:00 Tokyo = 00:00Z ngày 30/11.
    expect(
      nextCronOccurrence("2026-11-27T16:00:00.000Z", "0 9 * * 1", "Asia/Tokyo"),
    ).toBe("2026-11-30T00:00:00.000Z");
  });

  it("biểu thức sai bị ném lỗi ngay cả khi chỉ tính lần chạy (không đợi tới lúc chạy)", () => {
    expect(() =>
      nextCronOccurrence("2026-11-28T00:00:00.000Z", "61 * * * *", "UTC"),
    ).toThrow("trường phút");
    expect(() =>
      nextCronOccurrence("không-phải-mốc", "* * * * *", "UTC"),
    ).toThrow("Mốc thời gian không hợp lệ");
  });
});
