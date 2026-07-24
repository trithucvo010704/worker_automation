import {Page} from "puppeteer-core";

export type FacebookGroupPreflightResult = {
    status: "READY" | "LOGIN_REQUIRED" | "INACCESSIBLE" | "NOT_JOINED" | "READ_ONLY" | "UNKNOWN";
    loggedIn: boolean;
    accessible: boolean;
    joined: boolean;
    canPost: boolean;
    groupId: string | null;
    reason: string;
    checkedAt: string;
};

export async function preflightFacebookGroup(page: Page): Promise<FacebookGroupPreflightResult> {
    const url = page.url();
    const groupId = (() => {
        try { return new URL(url).pathname.match(/^\/groups\/([^/]+)/)?.[1] || null; } catch { return null; }
    })();
    const state = await page.evaluate(() => {
        const normalize = (value: string | null | undefined) => String(value || "")
            .normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();
        const body = normalize(document.body?.innerText);
        const visible = (element: Element) => {
            const target = element as HTMLElement;
            const rect = target.getBoundingClientRect();
            const style = getComputedStyle(target);
            return rect.width > 0 && rect.height > 0 && style.display !== "none" && style.visibility !== "hidden";
        };
        const controls = Array.from(document.querySelectorAll("button, [role='button'], [role='textbox'], textarea"))
            .filter(visible)
            .map(element => normalize([
                element.getAttribute("aria-label"),
                element.getAttribute("title"),
                (element as HTMLElement).innerText,
                element.textContent
            ].filter(Boolean).join(" ")));
        const loginRequired = /log in to facebook|dang nhap facebook|email or phone|email hoac so dien thoai/.test(body)
            || /\/login|\/checkpoint/.test(location.pathname);
        const inaccessible = /content isn't available|this content isn't available|noi dung nay hien khong hien thi|trang nay hien khong co san/.test(body);
        const hasJoin = controls.some(value => /^(join group|join|tham gia nhom|tham gia)$/.test(value));
        const hasJoined = controls.some(value => /^(joined|da tham gia)$/.test(value));
        const hasComposer = controls.some(value => /write something|create a public post|ban viet gi di|tao bai viet cong khai/.test(value));
        return {loginRequired, inaccessible, hasJoin, hasJoined, hasComposer};
    });
    const loggedIn = !state.loginRequired;
    const accessible = loggedIn && !state.inaccessible && Boolean(groupId);
    const joined = accessible && (state.hasJoined || state.hasComposer) && !state.hasJoin;
    const canPost = accessible && state.hasComposer;
    let status: FacebookGroupPreflightResult["status"] = "UNKNOWN";
    let reason = "Chưa xác định được quyền đăng từ giao diện Facebook hiện tại";
    if (!loggedIn) {
        status = "LOGIN_REQUIRED";
        reason = "Chrome profile chưa đăng nhập Facebook hoặc đang bị checkpoint";
    } else if (!accessible) {
        status = "INACCESSIBLE";
        reason = "Facebook Group không truy cập được bằng profile này";
    } else if (state.hasJoin && !canPost) {
        status = "NOT_JOINED";
        reason = "Tài khoản Facebook chưa tham gia Group";
    } else if (canPost) {
        status = "READY";
        reason = "Tài khoản đã truy cập Group và thấy khung tạo bài viết";
    } else if (joined) {
        status = "READ_ONLY";
        reason = "Tài khoản đã tham gia nhưng không thấy quyền tạo bài viết";
    }
    return {status, loggedIn, accessible, joined, canPost, groupId, reason, checkedAt: new Date().toISOString()};
}
