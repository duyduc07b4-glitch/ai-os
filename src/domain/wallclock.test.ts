import {
  formatDailyTime,
  formatWeekday,
  nextDailyOccurrence,
  nextMonthlyOccurrence,
  nextWeeklyOccurrence,
  parseDailyTime,
  parseWeekday,
} from "./wallclock.js";

describe("wallclock — đọc giờ tường HH:MM", () => {
  it("đọc đúng các giờ hợp lệ và viết lại có đệm 0", () => {
    expect(parseDailyTime("09:00")).toEqual({ hour: 9, minute: 0 });
    expect(parseDailyTime("00:00")).toEqual({ hour: 0, minute: 0 });
    expect(parseDailyTime("23:59")).toEqual({ hour: 23, minute: 59 });
    expect(formatDailyTime({ hour: 9, minute: 5 })).toBe("09:05");
  });

  it("từ chối mọi dạng sai: thiếu đệm, giờ 24, phút 60, chữ", () => {
    expect(parseDailyTime("9:00")).toBeNull();
    expect(parseDailyTime("24:00")).toBeNull();
    expect(parseDailyTime("09:60")).toBeNull();
    expect(parseDailyTime("09-00")).toBeNull();
    expect(parseDailyTime("sáng")).toBeNull();
    expect(parseDailyTime("")).toBeNull();
  });
});

describe("wallclock — lần xuất hiện kế tiếp của giờ hằng ngày", () => {
  it("giờ hẹn còn ở phía trước hôm nay thì lấy hôm nay (UTC)", () => {
    expect(
      nextDailyOccurrence("2026-11-28T08:30:00.000Z", "09:00", "UTC"),
    ).toBe("2026-11-28T09:00:00.000Z");
  });

  it("giờ hẹn đã qua hôm nay thì sang ngày mai", () => {
    expect(
      nextDailyOccurrence("2026-11-28T10:00:00.000Z", "09:00", "UTC"),
    ).toBe("2026-11-29T09:00:00.000Z");
  });

  it("đúng phút hẹn: chế độ thường là tới hẹn ngay, chế độ sau-tuyệt-đối sang ngày mai", () => {
    expect(
      nextDailyOccurrence("2026-11-28T09:00:00.000Z", "09:00", "UTC"),
    ).toBe("2026-11-28T09:00:00.000Z");
    expect(
      nextDailyOccurrence("2026-11-28T09:00:00.000Z", "09:00", "UTC", {
        strictlyAfter: true,
      }),
    ).toBe("2026-11-29T09:00:00.000Z");
  });

  it("qua biên tháng: 31/1 hẹn 09:00 đã qua thì lần kế là 1/2", () => {
    expect(
      nextDailyOccurrence("2027-01-31T10:00:00.000Z", "09:00", "UTC"),
    ).toBe("2027-02-01T09:00:00.000Z");
  });

  it("qua biên năm: 31/12 hẹn 09:00 đã qua thì lần kế là 1/1 năm sau", () => {
    expect(
      nextDailyOccurrence("2026-12-31T10:00:00.000Z", "09:00", "UTC"),
    ).toBe("2027-01-01T09:00:00.000Z");
  });

  it("tôn trọng múi giờ: 09:00 giờ Tokyo = 00:00Z cùng ngày", () => {
    // 2026-11-27T16:00Z = 01:00 ngày 28/11 giờ Tokyo: 09:00 Tokyo hôm
    // nay (28/11) là 00:00Z ngày 28/11 — còn ở phía trước.
    expect(
      nextDailyOccurrence("2026-11-27T16:00:00.000Z", "09:00", "Asia/Tokyo"),
    ).toBe("2026-11-28T00:00:00.000Z");
    // 2026-11-28T00:30Z = 09:30 Tokyo: đã qua 09:00, lần kế là 09:00
    // Tokyo ngày 29/11 = 00:00Z ngày 29/11.
    expect(
      nextDailyOccurrence("2026-11-28T00:30:00.000Z", "09:00", "Asia/Tokyo"),
    ).toBe("2026-11-29T00:00:00.000Z");
  });

  it("qua biên đổi giờ mùa (New York, xuân 2026): giờ tường giữ nguyên, mốc UTC xê dịch", () => {
    // 7/3/2026 09:00 New York còn là EST (UTC−5) = 14:00Z; 8/3/2026
    // chuyển sang EDT (UTC−4) nên 09:00 = 13:00Z.
    expect(
      nextDailyOccurrence("2026-03-07T15:00:00.000Z", "09:00", "America/New_York"),
    ).toBe("2026-03-08T13:00:00.000Z");
  });

  it("giờ hẹn sai dạng thì ném lỗi rõ ràng", () => {
    expect(() =>
      nextDailyOccurrence("2026-11-28T08:30:00.000Z", "9h", "UTC"),
    ).toThrow("Giờ tường hằng ngày không hợp lệ");
  });
});

describe("wallclock — đọc thứ trong tuần", () => {
  it("dạng chữ mon…sun (không phân biệt hoa thường) và dạng số 0–6 cho cùng một thứ", () => {
    expect(parseWeekday("sun")).toBe(0);
    expect(parseWeekday("mon")).toBe(1);
    expect(parseWeekday("tue")).toBe(2);
    expect(parseWeekday("wed")).toBe(3);
    expect(parseWeekday("thu")).toBe(4);
    expect(parseWeekday("fri")).toBe(5);
    expect(parseWeekday("sat")).toBe(6);
    expect(parseWeekday("MON")).toBe(1);
    expect(parseWeekday(" Fri ")).toBe(5);
    expect(parseWeekday("0")).toBe(0);
    expect(parseWeekday("6")).toBe(6);
    expect(formatWeekday(0)).toBe("sun");
    expect(formatWeekday(1)).toBe("mon");
    expect(formatWeekday(6)).toBe("sat");
  });

  it("từ chối thứ lạ: tên đầy đủ, số ngoài 0–6, chuỗi rỗng", () => {
    expect(parseWeekday("monday")).toBeNull();
    expect(parseWeekday("7")).toBeNull();
    expect(parseWeekday("-1")).toBeNull();
    expect(parseWeekday("01")).toBeNull();
    expect(parseWeekday("")).toBeNull();
    expect(parseWeekday("thứ hai")).toBeNull();
  });
});

describe("wallclock — lần xuất hiện kế tiếp của lịch hằng tuần", () => {
  // 28/11/2026 là Thứ bảy; 29/11 Chủ nhật; 30/11 Thứ hai; 1/12 Thứ ba.
  it("thứ hẹn còn ở phía trước trong tuần thì lấy tuần này, qua biên tháng", () => {
    expect(
      nextWeeklyOccurrence("2026-11-28T08:00:00.000Z", 1, "09:00", "UTC"),
    ).toBe("2026-11-30T09:00:00.000Z");
    expect(
      nextWeeklyOccurrence("2026-11-30T10:00:00.000Z", 2, "09:00", "UTC"),
    ).toBe("2026-12-01T09:00:00.000Z");
  });

  it("đúng thứ hôm nay: chưa qua giờ thì lấy hôm nay, đã qua giờ thì sang tuần sau", () => {
    expect(
      nextWeeklyOccurrence("2026-11-28T08:00:00.000Z", 6, "09:00", "UTC"),
    ).toBe("2026-11-28T09:00:00.000Z");
    expect(
      nextWeeklyOccurrence("2026-11-28T10:00:00.000Z", 6, "09:00", "UTC"),
    ).toBe("2026-12-05T09:00:00.000Z");
  });

  it("đúng phút hẹn: chế độ thường là tới hẹn ngay, chế độ sau-tuyệt-đối sang tuần sau", () => {
    expect(
      nextWeeklyOccurrence("2026-11-28T09:00:00.000Z", 6, "09:00", "UTC"),
    ).toBe("2026-11-28T09:00:00.000Z");
    expect(
      nextWeeklyOccurrence("2026-11-28T09:00:00.000Z", 6, "09:00", "UTC", {
        strictlyAfter: true,
      }),
    ).toBe("2026-12-05T09:00:00.000Z");
  });

  it("tôn trọng múi giờ: thứ được tính trên lịch địa phương (Asia/Tokyo)", () => {
    // 2026-11-27T16:00Z = 01:00 Thứ bảy 28/11 giờ Tokyo; hẹn Chủ nhật
    // 09:00 Tokyo = 00:00Z ngày 29/11.
    expect(
      nextWeeklyOccurrence("2026-11-27T16:00:00.000Z", 0, "09:00", "Asia/Tokyo"),
    ).toBe("2026-11-29T00:00:00.000Z");
  });

  it("qua biên đổi giờ mùa NẰM TRONG tuần (New York, xuân 2026): giờ tường giữ nguyên, mốc UTC xê dịch", () => {
    // Thứ bảy 7/3/2026 10:00 EST (15:00Z); Chủ nhật 8/3 chuyển sang EDT:
    // 09:00 Chủ nhật đó = 13:00Z (không phải 14:00Z như EST).
    expect(
      nextWeeklyOccurrence(
        "2026-03-07T15:00:00.000Z",
        0,
        "09:00",
        "America/New_York",
      ),
    ).toBe("2026-03-08T13:00:00.000Z");
    // Thứ hai 9/3 đã là EDT hẳn: 09:00 = 13:00Z.
    expect(
      nextWeeklyOccurrence(
        "2026-03-07T15:00:00.000Z",
        1,
        "09:00",
        "America/New_York",
      ),
    ).toBe("2026-03-09T13:00:00.000Z");
    // Mùa thu quay lại: Thứ bảy 31/10/2026 11:00 EDT (15:00Z); Thứ hai
    // 2/11 đã về EST: 09:00 = 14:00Z.
    expect(
      nextWeeklyOccurrence(
        "2026-10-31T15:00:00.000Z",
        1,
        "09:00",
        "America/New_York",
      ),
    ).toBe("2026-11-02T14:00:00.000Z");
  });

  it("thứ hoặc giờ sai thì ném lỗi rõ ràng", () => {
    expect(() =>
      nextWeeklyOccurrence("2026-11-28T08:00:00.000Z", 7, "09:00", "UTC"),
    ).toThrow("Thứ trong tuần không hợp lệ");
    expect(() =>
      nextWeeklyOccurrence("2026-11-28T08:00:00.000Z", -1, "09:00", "UTC"),
    ).toThrow("Thứ trong tuần không hợp lệ");
    expect(() =>
      nextWeeklyOccurrence("2026-11-28T08:00:00.000Z", 1, "9h", "UTC"),
    ).toThrow("Giờ tường hằng tuần không hợp lệ");
  });
});

describe("wallclock — lần xuất hiện kế tiếp của lịch hằng tháng", () => {
  it("ngày hẹn còn ở phía trước trong tháng thì lấy tháng này; đã qua thì sang tháng sau", () => {
    expect(
      nextMonthlyOccurrence("2026-11-28T08:00:00.000Z", 28, "09:00", "UTC"),
    ).toBe("2026-11-28T09:00:00.000Z");
    expect(
      nextMonthlyOccurrence("2026-11-28T10:00:00.000Z", 28, "09:00", "UTC"),
    ).toBe("2026-12-28T09:00:00.000Z");
  });

  it("qua biên năm: hẹn ngày 15 đã qua giữa tháng 12 thì lần kế là 15/1 năm sau", () => {
    expect(
      nextMonthlyOccurrence("2026-12-15T10:00:00.000Z", 15, "09:00", "UTC"),
    ).toBe("2027-01-15T09:00:00.000Z");
  });

  it("đúng phút hẹn: chế độ thường là tới hẹn ngay, chế độ sau-tuyệt-đối sang tháng sau", () => {
    expect(
      nextMonthlyOccurrence("2026-11-28T09:00:00.000Z", 28, "09:00", "UTC"),
    ).toBe("2026-11-28T09:00:00.000Z");
    expect(
      nextMonthlyOccurrence("2026-11-28T09:00:00.000Z", 28, "09:00", "UTC", {
        strictlyAfter: true,
      }),
    ).toBe("2026-12-28T09:00:00.000Z");
  });

  it("tháng thiếu ngày thì BỎ QUA hẳn: ngày 31 không chạy ở tháng 2, không kẹp về 28/2", () => {
    // Vừa chạy xong 31/1/2027 (chế độ sau-tuyệt-đối như nhân xếp lịch
    // lại): tháng 2/2027 không có ngày 31 → lần kế là 31/3.
    expect(
      nextMonthlyOccurrence("2027-01-31T09:00:00.000Z", 31, "09:00", "UTC", {
        strictlyAfter: true,
      }),
    ).toBe("2027-03-31T09:00:00.000Z");
    // Đang ở giữa tháng 2 cũng vậy: nhảy thẳng sang 31/3.
    expect(
      nextMonthlyOccurrence("2027-02-10T00:00:00.000Z", 31, "09:00", "UTC"),
    ).toBe("2027-03-31T09:00:00.000Z");
    // Ngày 30 cũng vắng mặt ở tháng 2.
    expect(
      nextMonthlyOccurrence("2027-02-01T00:00:00.000Z", 30, "09:00", "UTC"),
    ).toBe("2027-03-30T09:00:00.000Z");
  });

  it("ngày 29: tháng 2 năm nhuận có, năm thường thì bỏ qua sang tháng 3", () => {
    // 2028 nhuận: 29/1 đã qua → 29/2/2028 tồn tại.
    expect(
      nextMonthlyOccurrence("2028-01-30T10:00:00.000Z", 29, "09:00", "UTC"),
    ).toBe("2028-02-29T09:00:00.000Z");
    // 2027 không nhuận: 29/1 đã qua → tháng 2 không có 29 → 29/3.
    expect(
      nextMonthlyOccurrence("2027-01-30T10:00:00.000Z", 29, "09:00", "UTC"),
    ).toBe("2027-03-29T09:00:00.000Z");
  });

  it("tôn trọng múi giờ (Asia/Tokyo) và biên đổi giờ mùa (America/New_York)", () => {
    // 2026-11-27T16:00Z = 01:00 ngày 28/11 giờ Tokyo; hẹn ngày 1 lúc
    // 09:00 Tokyo = 00:00Z ngày 1/12.
    expect(
      nextMonthlyOccurrence("2026-11-27T16:00:00.000Z", 1, "09:00", "Asia/Tokyo"),
    ).toBe("2026-12-01T00:00:00.000Z");
    // 15/2/2026 New York còn EST; lần kế 15/3 đã là EDT: 09:00 = 13:00Z.
    expect(
      nextMonthlyOccurrence(
        "2026-02-16T00:00:00.000Z",
        15,
        "09:00",
        "America/New_York",
      ),
    ).toBe("2026-03-15T13:00:00.000Z");
  });

  it("ngày 0, ngày 32 và giờ sai dạng bị từ chối rõ ràng", () => {
    expect(() =>
      nextMonthlyOccurrence("2026-11-28T08:00:00.000Z", 0, "09:00", "UTC"),
    ).toThrow("Ngày trong tháng không hợp lệ");
    expect(() =>
      nextMonthlyOccurrence("2026-11-28T08:00:00.000Z", 32, "09:00", "UTC"),
    ).toThrow("Ngày trong tháng không hợp lệ");
    expect(() =>
      nextMonthlyOccurrence("2026-11-28T08:00:00.000Z", 15, "25:00", "UTC"),
    ).toThrow("Giờ tường hằng tháng không hợp lệ");
  });
});
