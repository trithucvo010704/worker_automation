/**
 * Redaction cho DOM bằng chứng gửi về Backend (trung tâm Self-Healing).
 *
 * L-19: bản cũ chỉ che ATTRIBUTE. Email và số điện thoại ứng viên nằm trong **nội dung
 * text** của bình luận Facebook nên đi nguyên vẹn về server và hiển thị trên UI.
 * L-21: bản cũ có 2 bản sao logic (`redactDomClone` có test, `collectRedactedDomSnapshot`
 * chạy thật) nên sửa bản có test không ảnh hưởng runtime.
 *
 * Cách gộp: chỉ còn MỘT bản thuật toán ở đây. Đường chạy thật không nhận hàm nữa mà nhận
 * `DOM_SNAPSHOT_SCRIPT` — chuỗi được dựng từ chính `.toString()` của các hàm được test.
 * Vì vậy mọi hàm dưới đây phải **tự chứa**: không tham chiếu biến ngoài phạm vi hàm
 * (trừ tham số mặc định, được khai báo lại trong IIFE của script).
 */

/** Độ dài tối đa của DOM snapshot gửi kèm bằng chứng lỗi. */
export const DOM_SNAPSHOT_MAX_LENGTH = 200000;

/**
 * Mã che dùng trong snapshot. Giữ ASCII để không phụ thuộc encoding khi HTML đi qua
 * CDP → Node → REST → UI.
 */
export const REDACTION_MARKERS = {
    attribute: "[redacted]",
    email: "[redacted-email]",
    phone: "[redacted-phone]",
    card: "[redacted-card]",
    secret: "[redacted-secret]",
    idDocument: "[redacted-id]",
    bankAccount: "[redacted-account]"
} as const;

export function shouldRedactAttribute(attr: string, raw: string | null | undefined) {
    var name = String(attr);
    var value = raw == null ? "" : String(raw);
    if (/(token|secret|session|cookie|access_token)/i.test(name)) {
        return true;
    }
    if (!value) {
        return false;
    }

    // L-47: marker dạng chữ vẫn giữ tương thích, nhưng không còn phụ thuộc marker
    // "email"/"phone" mới phát hiện được PII thật trong href/src.
    if (/(token|secret|session|cookie|access_token|code=)/i.test(value)) {
        return true;
    }

    // URL có thể percent-encode @, + hoặc dấu cách. Decode best-effort; URL lỗi không
    // được phép làm hỏng toàn bộ quá trình thu DOM evidence.
    var decoded = value;
    try {
        decoded = decodeURIComponent(value.replace(/\+/g, "%20"));
    } catch (_) {
        decoded = value;
    }
    var candidates = value + "\n" + decoded;
    if (/[A-Za-z0-9._%+\-]+\s*(?:@|\(at\)|\[at\])\s*[A-Za-z0-9\-]+(?:\.[A-Za-z0-9\-]+)+/i.test(candidates)) {
        return true;
    }

    // Phone trong URL chỉ che khi có ngữ cảnh rõ (`tel:` hoặc query param có nhãn).
    // Không quét mọi chuỗi số để giữ nguyên Facebook group/post ID vô hại.
    return /(?:tel:|[?&](?:phone|mobile|tel|contact)=)(?:\+|%2b)?\d[\d\s().\-]{7,18}/i.test(candidates);
}

/**
 * Che dữ liệu cá nhân / bí mật trong một đoạn text thuần.
 *
 * Thứ tự áp dụng có chủ đích: mẫu CÓ NHÃN chạy trước để `STK: 0123456789` ra
 * `[redacted-account]` thay vì bị mẫu SĐT nuốt trước.
 *
 * Danh sách mẫu được che:
 *  1. Email (kể cả dạng né `(at)` / `[at]`)
 *  2. SĐT Việt Nam: `0987654321`, `090 123 4567`, `0912.345.678`, `0912-345-678`
 *  3. SĐT quốc tế có dấu `+`: `+84 912 345 678`, `+1 (415) 555-2671`
 *  4. Số thẻ 13–19 chữ số qua kiểm Luhn **và** có phân nhóm hoặc có nhãn thẻ đứng trước.
 *     Riêng Luhn là KHÔNG đủ: 11.1% ID kiểu Facebook tình cờ qua Luhn (đo trên 3000 mẫu)
 *  5. Cặp khoá–giá trị bí mật: token, access_token, api_key, authorization, secret,
 *     session, cookie, password/passwd, otp, code
 *  6. Giấy tờ tuỳ thân có nhãn: CCCD / CMND / CMT / căn cước / hộ chiếu / passport
 *  7. Số tài khoản ngân hàng có nhãn: STK / số tài khoản / account number
 */
export function redactSensitiveText(input: string): string {
    if (!input) {
        return input;
    }
    var output = String(input);
    // L-47: secret có thể chỉ gồm chữ (`password: huntersecret`,
    // `access_token=EAAGabcXYZ`). Fast-path phải nhận cả nhãn secret có separator,
    // nhưng vẫn bỏ nhanh phần lớn text node giao diện không có PII.
    if (!/[0-9@]|[(\[]at[)\]]|(?:access[_-]?token|api[_-]?key|authorization|passwd|password|secret|session|cookie|token|otp|code)\b\s*[:=]/i.test(output)) {
        return output;
    }

    // (5) khoá bí mật có nhãn
    output = output.replace(
        /\b(access[_-]?token|api[_-]?key|authorization|passwd|password|secret|session|cookie|token|otp|code)\b\s*[:=]\s*["']?([^"'\s<>&,;]{3,})["']?/gi,
        "$1=[redacted-secret]");

    // (6) giấy tờ tuỳ thân có nhãn
    output = output.replace(
        /\b(CCCD|CMND|CMT|căn cước công dân|căn cước|can cuoc|hộ chiếu|ho chieu|passport)\b\s*(?:số|so|no\.?|#)?\s*[:=]?\s*[A-Za-z0-9][A-Za-z0-9.\-]{5,15}/gi,
        "$1: [redacted-id]");

    // (7) số tài khoản ngân hàng có nhãn
    output = output.replace(
        /\b(STK|số tài khoản|so tai khoan|account number|acct)\b\s*(?:số|so|no\.?|#)?\s*[:=]?\s*\d[\d\s.\-]{5,20}\d/gi,
        "$1: [redacted-account]");

    // (1) email
    output = output.replace(
        /[A-Za-z0-9._%+\-]+\s*(?:@|\(at\)|\[at\])\s*[A-Za-z0-9\-]+(?:\.[A-Za-z0-9\-]+)+/g,
        "[redacted-email]");

    // (4) số thẻ.
    //
    // Luhn ĐƠN THUẦN là không đủ. Đo thực nghiệm trên 3000 ID kiểu Facebook (15–17 chữ số):
    // 11.1% tình cờ qua Luhn và bị che thành [redacted-card]. Snapshot DOM sinh ra để phục vụ
    // chẩn đoán Self-Healing (VTTHRM-EPIC-12); xoá mất ID bài viết cứ 9 lần 1 là phá hỏng
    // đúng chức năng mà nó tồn tại để phục vụ.
    //
    // Vì vậy ngoài Luhn còn phải có MỘT trong hai dấu hiệu của số thẻ thật:
    //   (a) viết theo nhóm cách nhau bằng dấu cách/gạch — cách số thẻ luôn được hiển thị, hoặc
    //   (b) có nhãn thẻ đứng ngay trước.
    // Chuỗi chữ số trần, không nhãn, không phân nhóm thì giữ nguyên: trong DOM Facebook nó
    // gần như chắc chắn là ID chứ không phải thẻ.
    output = output.replace(/(?<![\d\-.])(?:\d[ \-]?){12,18}\d(?![\d\-.])/g, function (match, offset, whole) {
        var digits = match.replace(/\D/g, "");
        if (digits.length < 13 || digits.length > 19) {
            return match;
        }
        var grouped = /\d[ \-]\d/.test(match);
        var start = offset - 24 < 0 ? 0 : offset - 24;
        var before = String(whole).slice(start, offset);
        var labelled = /(thẻ|the|card|visa|master(?:card)?|jcb|amex)\b[^\d]{0,12}$/i.test(before);
        if (!grouped && !labelled) {
            return match;
        }
        var sum = 0;
        var double = false;
        for (var i = digits.length - 1; i >= 0; i--) {
            var value = digits.charCodeAt(i) - 48;
            if (double) {
                value *= 2;
                if (value > 9) {
                    value -= 9;
                }
            }
            sum += value;
            double = !double;
        }
        return sum % 10 === 0 ? "[redacted-card]" : match;
    });

    // (2)+(3) số điện thoại — chỉ nhận chuỗi bắt đầu bằng `+` (quốc tế) hoặc `0` (nội địa),
    // nhờ vậy ID số dài của Facebook, timestamp và ngày tháng không bị nuốt.
    output = output.replace(
        /(?<![\w+.])(?:\+\d{1,3}[\s.\-]?(?:\(\d{1,4}\)[\s.\-]?)?\d(?:[\s.\-]?\d){5,13}|0\d(?:[\s.\-]?\d){7,10})(?![\w])/g,
        "[redacted-phone]");

    return output;
}

/**
 * Làm sạch một bản clone DOM tại chỗ rồi trả về HTML đã cắt ngắn.
 *
 * Bản DUY NHẤT — cả sidecar REST lẫn WS worker đều đi qua đây (trực tiếp trong test,
 * hoặc qua `DOM_SNAPSHOT_SCRIPT` khi chạy trong browser context).
 */
export function redactDomClone(
    root: any,
    maxLength: number = 200000,
    redactText: (value: string) => string = redactSensitiveText,
    redactAttribute: (attr: string, raw: string | null) => boolean = shouldRedactAttribute
): string {
    var junkSelectors = ["svg", "script", "style", "noscript", "canvas", "iframe", "video", "audio"];
    var sensitiveAttributes = ["value", "data-token", "data-testid", "href", "src"];

    for (var j = 0; j < junkSelectors.length; j++) {
        var junk = root.querySelectorAll(junkSelectors[j]);
        for (var k = 0; k < junk.length; k++) {
            junk[k].remove();
        }
    }

    var fields = root.querySelectorAll("input, textarea, select");
    for (var f = 0; f < fields.length; f++) {
        fields[f].removeAttribute("value");
        fields[f].textContent = "";
    }

    var elements = root.querySelectorAll("*");
    for (var e = 0; e < elements.length; e++) {
        for (var a = 0; a < sensitiveAttributes.length; a++) {
            var raw = elements[e].getAttribute(sensitiveAttributes[a]);
            if (redactAttribute(sensitiveAttributes[a], raw)) {
                elements[e].setAttribute(sensitiveAttributes[a], "[redacted]");
            }
        }
    }

    // L-19: duyệt text node. Dùng stack thay vì đệ quy để hàm không cần helper có tên
    // (esbuild/tsx bọc hàm có tên bằng __name, xem L-45).
    var stack = [root];
    while (stack.length > 0) {
        var current = stack.pop();
        var children = current && current.childNodes ? current.childNodes : [];
        for (var c = 0; c < children.length; c++) {
            var child = children[c];
            if (child.nodeType === 3) {
                var text = child.nodeValue == null ? "" : String(child.nodeValue);
                var masked = redactText(text);
                if (masked !== text) {
                    child.nodeValue = masked;
                }
            } else if (child.nodeType === 1) {
                stack.push(child);
            }
        }
    }

    return String(root.outerHTML).slice(0, maxLength);
}

/**
 * Script chạy trong browser context (`page.evaluate(DOM_SNAPSHOT_SCRIPT)`).
 *
 * Được dựng từ `.toString()` của đúng các hàm ở trên — không có bản sao thứ hai để
 * quên đồng bộ. Không phụ thuộc helper `__name` của esbuild vì các hàm này không khai
 * báo hàm con có tên.
 */
export const DOM_SNAPSHOT_SCRIPT = [
    "(function () {",
    "  var shouldRedactAttribute = " + shouldRedactAttribute.toString() + ";",
    "  var redactSensitiveText = " + redactSensitiveText.toString() + ";",
    "  var redactDomClone = " + redactDomClone.toString() + ";",
    "  var target = document.querySelector('div[role=\"dialog\"]') || document.body;",
    "  if (!target) { return ''; }",
    "  return redactDomClone(target.cloneNode(true), " + DOM_SNAPSHOT_MAX_LENGTH
    + ", redactSensitiveText, shouldRedactAttribute);",
    "})()"
].join("\n");
