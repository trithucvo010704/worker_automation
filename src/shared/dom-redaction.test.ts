import test from "node:test";
import assert from "node:assert/strict";

const {
    DOM_SNAPSHOT_SCRIPT,
    redactDomClone,
    redactSensitiveText,
    shouldRedactAttribute
} = require("./dom-redaction.js");

/**
 * DOM giả tối thiểu — đủ để chạy đúng thuật toán redaction thật (bản duy nhất)
 * trên Node, không cần jsdom.
 */
class FakeText {
    readonly nodeType = 1 + 2;
    parentNode: FakeElement | null = null;

    constructor(public nodeValue: string) {
    }

    get outerHTML() {
        return this.nodeValue;
    }
}

class FakeElement {
    readonly nodeType = 1;
    parentNode: FakeElement | null = null;
    readonly childNodes: Array<FakeElement | FakeText> = [];

    constructor(
        public readonly tag: string,
        private readonly attrs: Record<string, string> = {},
        children: Array<FakeElement | FakeText | string> = []
    ) {
        for (const child of children) {
            const node = typeof child === "string" ? new FakeText(child) : child;
            node.parentNode = this;
            this.childNodes.push(node);
        }
    }

    private get elementChildren(): FakeElement[] {
        return this.childNodes.filter(node => node.nodeType === 1) as FakeElement[];
    }

    querySelectorAll(selector: string): FakeElement[] {
        const wanted = selector.split(",").map(part => part.trim()).filter(Boolean);
        const found: FakeElement[] = [];
        const stack: FakeElement[] = [...this.elementChildren];
        while (stack.length > 0) {
            const current = stack.shift() as FakeElement;
            found.push(current);
            stack.unshift(...current.elementChildren);
        }
        return selector === "*" ? found : found.filter(node => wanted.includes(node.tag));
    }

    remove() {
        const parent = this.parentNode;
        if (!parent) return;
        const index = parent.childNodes.indexOf(this);
        if (index >= 0) {
            parent.childNodes.splice(index, 1);
        }
        this.parentNode = null;
    }

    removeAttribute(name: string) {
        delete this.attrs[name];
    }

    getAttribute(name: string) {
        return this.attrs[name] ?? null;
    }

    setAttribute(name: string, value: string) {
        this.attrs[name] = value;
    }

    set textContent(value: string) {
        this.childNodes.splice(0, this.childNodes.length);
        if (value) {
            const node = new FakeText(value);
            node.parentNode = this;
            this.childNodes.push(node);
        }
    }

    get textContent(): string {
        return this.childNodes.map(node => node.nodeType === 1
            ? (node as FakeElement).textContent
            : (node as FakeText).nodeValue).join("");
    }

    get outerHTML(): string {
        const attrs = Object.entries(this.attrs)
            .map(([key, value]) => ` ${key}="${value}"`)
            .join("");
        return `<${this.tag}${attrs}>${this.childNodes.map(node => node.outerHTML).join("")}</${this.tag}>`;
    }
}

// ---------------------------------------------------------------------------
// L-19 — text node phải được che, không chỉ attribute
// ---------------------------------------------------------------------------

test("L-19: email ứng viên trong text node bị che", () => {
    assert.equal(
        redactSensitiveText("Em quan tâm ạ, mail em là ung.vien+cv@gmail.com nhé"),
        "Em quan tâm ạ, mail em là [redacted-email] nhé"
    );
    assert.equal(
        redactSensitiveText("lien.he@cong-ty.com.vn"),
        "[redacted-email]"
    );
    assert.equal(
        redactSensitiveText("nguyenvana (at) gmail.com"),
        "[redacted-email]"
    );
});

test("L-19: số điện thoại Việt Nam trong text node bị che", () => {
    for (const sample of [
        "0987654321",
        "090 123 4567",
        "0912.345.678",
        "0912-345-678",
        "+84 912 345 678",
        "+84912345678"
    ]) {
        assert.equal(
            redactSensitiveText(`Liên hệ em qua ${sample} ạ`),
            "Liên hệ em qua [redacted-phone] ạ",
            `mẫu chưa bị che: ${sample}`
        );
    }
});

test("L-19: số điện thoại quốc tế trong text node bị che", () => {
    assert.equal(redactSensitiveText("call +1 (415) 555-2671"), "call [redacted-phone]");
    assert.equal(redactSensitiveText("call +44 20 7946 0958"), "call [redacted-phone]");
});

test("L-19: bí mật có nhãn, số thẻ, giấy tờ và tài khoản trong text node bị che", () => {
    assert.match(redactSensitiveText("access_token=EAAG123abcXYZ"), /access_token=\[redacted-secret\]/);
    assert.match(redactSensitiveText("password: hunter2secret"), /password=\[redacted-secret\]/);
    assert.match(redactSensitiveText("Thẻ 4111 1111 1111 1111"), /\[redacted-card\]/);
    assert.match(redactSensitiveText("CCCD: 012345678901"), /\[redacted-id\]/);
    assert.match(redactSensitiveText("STK 1234567890 Vietcombank"), /\[redacted-account\]/);
});

test("L-47: secret có nhãn và value chỉ gồm chữ vẫn bị che", () => {
    assert.equal(
        redactSensitiveText("password: huntersecret"),
        "password=[redacted-secret]"
    );
    assert.equal(
        redactSensitiveText("access_token=EAAGabcXYZ"),
        "access_token=[redacted-secret]"
    );
});

test("L-47: href chứa email hoặc phone có nhãn bị che, URL vô hại được giữ nguyên", () => {
    assert.equal(
        shouldRedactAttribute("href", "https://example.test/apply?user=ung.vien@gmail.com"),
        true
    );
    assert.equal(
        shouldRedactAttribute("href", "https://example.test/apply?user=ung.vien%40gmail.com"),
        true
    );
    assert.equal(
        shouldRedactAttribute("href", "https://example.test/contact?phone=0987654321"),
        true
    );
    assert.equal(
        shouldRedactAttribute("href", "https://facebook.com/groups/1279318687017264/posts/889"),
        false
    );
    assert.equal(
        shouldRedactAttribute("src", "https://cdn.example.test/assets/avatar-20260727.png"),
        false
    );
    assert.equal(
        shouldRedactAttribute("src", "https://cdn.example.test/assets/phone-icon.svg"),
        false
    );
    assert.equal(
        shouldRedactAttribute("href", "https://docs.example.test/email-template"),
        false
    );
});

test("L-47: DOM snapshot che toàn bộ href có PII nhưng giữ href Facebook vô hại", () => {
    const root = new FakeElement("div", {}, [
        new FakeElement("a", {href: "https://example.test/?user=ung.vien@gmail.com"}, ["apply"]),
        new FakeElement("a", {href: "https://facebook.com/groups/1279318687017264/posts/889"}, ["post"])
    ]);

    const html = redactDomClone(root as any);

    assert.match(html, /href="\[redacted\]"/);
    assert.doesNotMatch(html, /ung\.vien@gmail\.com/);
    assert.match(html, /href="https:\/\/facebook\.com\/groups\/1279318687017264\/posts\/889"/);
});

test("L-19: redaction không phá dữ liệu vô hại của DOM bằng chứng", () => {
    // ID group/post của Facebook phải giữ nguyên để Self-Healing còn chẩn đoán được.
    assert.equal(redactSensitiveText("groups/1279318687017264/posts/889"), "groups/1279318687017264/posts/889");
    assert.equal(redactSensitiveText("Cập nhật 2026-07-27 lúc 06:48:32"), "Cập nhật 2026-07-27 lúc 06:48:32");
    assert.equal(redactSensitiveText("Bình luận · 12 phút"), "Bình luận · 12 phút");
    assert.equal(redactSensitiveText(""), "");
});

test("L-19: redactDomClone che email và SĐT nằm trong nội dung bình luận", () => {
    const root = new FakeElement("div", {}, [
        new FakeElement("div", {"data-testid": "comment"}, [
            new FakeElement("span", {}, ["Em ứng tuyển ạ, mail ung.vien@gmail.com, sđt 0987654321"])
        ]),
        new FakeElement("script", {}, ["alert('x')"]),
        new FakeElement("input", {value: "person@example.com"}),
        new FakeElement("a", {href: "https://app.example/callback?code=secret-code"}, ["login"])
    ]);

    const html = redactDomClone(root as any);

    assert.doesNotMatch(html, /ung\.vien@gmail\.com/);
    assert.doesNotMatch(html, /0987654321/);
    assert.match(html, /\[redacted-email\]/);
    assert.match(html, /\[redacted-phone\]/);
    assert.doesNotMatch(html, /<script/);
    assert.match(html, /href="\[redacted\]"/);
});

test("L-19/L-21: chỉ còn MỘT bản logic — script chạy trong browser dựng từ chính hàm được test", () => {
    assert.equal(typeof DOM_SNAPSHOT_SCRIPT, "string");
    assert.ok(DOM_SNAPSHOT_SCRIPT.includes(redactSensitiveText.toString()),
        "DOM_SNAPSHOT_SCRIPT phải nhúng đúng redactSensitiveText đang được test");
    assert.ok(DOM_SNAPSHOT_SCRIPT.includes(redactDomClone.toString()),
        "DOM_SNAPSHOT_SCRIPT phải nhúng đúng redactDomClone đang được test");
    assert.ok(DOM_SNAPSHOT_SCRIPT.includes(shouldRedactAttribute.toString()),
        "DOM_SNAPSHOT_SCRIPT phải nhúng đúng shouldRedactAttribute đang được test");
    // Không được tham chiếu biến ngoài module scope khi serialize sang browser.
    assert.doesNotMatch(DOM_SNAPSHOT_SCRIPT, /\bexports\./);
    assert.doesNotMatch(DOM_SNAPSHOT_SCRIPT, /\brequire\(/);
});

test("L-19: script snapshot chạy được trên DOM giả và cho ra HTML đã che", () => {
    const dialog = new FakeElement("div", {role: "dialog"}, [
        new FakeElement("span", {}, ["Mail: ung.vien@gmail.com — SĐT 0987654321"])
    ]);
    const fakeDocument = {
        querySelector(selector: string) {
            return selector.includes("dialog") ? dialog : null;
        },
        body: dialog
    };
    (dialog as any).cloneNode = () => dialog;

    const html = new Function("document", `return ${DOM_SNAPSHOT_SCRIPT};`)(fakeDocument);

    assert.match(html, /\[redacted-email\]/);
    assert.match(html, /\[redacted-phone\]/);
});
