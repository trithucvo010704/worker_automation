import {Page} from "puppeteer-core";
import {sleepTimeout} from "../shared/utils.js";
import {scanFacebookGroupPosts} from "./scanner/facebook-group-scanner.js";
import {scanFacebookPostComments} from "./scanner/facebook-comment-scanner.js";
import {FlowNodeValue} from "./worker.js";
import {replyFacebookComment, verifyFacebookCommentReply} from "./facebook-comment-reply.js";
import {preflightFacebookGroup} from "./facebook-group-preflight.js";

const FACEBOOK_COMPOSER_LABELS = [
    "What's on your mind",
    "What’s on your mind",
    "Bạn đang nghĩ gì",
    "Write something",
    "Viết gì đó",
    "Bạn viết gì đi",
    "Create a public post",
    "Tạo bài viết công khai"
];

export function detectFacebookPostSubmissionError(text: string): string | null {
    const normalized = String(text || "")
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .toLowerCase();
    if (normalized.includes("trouble with using the url that you provided")
        || normalized.includes("unable to use the url that you provided")
        || normalized.includes("couldn't use the url that you provided")
        || normalized.includes("khong the su dung url ban da cung cap")
        || normalized.includes("gap su co voi url ban da cung cap")) {
        return "FACEBOOK_POST_REJECTED_URL: Facebook từ chối URL trong nội dung bài đăng";
    }
    return null;
}

export class BrowserActions {
    private page: Page;

    constructor(page: Page) {
        this.page = page;
    }

    async randomSleep(min: number, max: number = min) {
        const duration = Math.floor(Math.random() * (max - min + 1) + min);
        return new Promise(resolve => setTimeout(resolve, duration));
    }


    async start() {
        console.log('BrowserActions - Starting');
        return true;
    }

    async sleep(value: FlowNodeValue) {
        console.log('BrowserActions - Sleeping');
        const durationMs = (value.duration ?? 5) * 1000;
        await sleepTimeout(durationMs);
        return true;
    }

    async to_url(value: FlowNodeValue) {
        console.log('BrowserActions - To_url');
        const timeoutMs = (value.timeout ?? 5) * 1000;
        await this.page.goto(value.url, {
            waitUntil: "networkidle2"
        });
        await sleepTimeout(timeoutMs);
        return true;
    }

    async scan_facebook_group_posts(value: FlowNodeValue) {
        console.log('BrowserActions - scan_facebook_group_posts');
        await this.waitForPageSettled();
        try {
            return await scanFacebookGroupPosts(this.page, value as any);
        } catch (error: any) {
            if (!this.isNavigationContextError(error)) {
                throw error;
            }
            await this.waitForPageSettled();
            return await scanFacebookGroupPosts(this.page, value as any);
        }
    }

    async scan_facebook_post_comments(value: FlowNodeValue) {
        console.log('BrowserActions - scan_facebook_post_comments');
        await this.waitForPageSettled();
        return await scanFacebookPostComments(this.page, value as any);
    }

    async reply_facebook_comment(value: FlowNodeValue) {
        console.log('BrowserActions - reply_facebook_comment');
        await this.waitForPageSettled();
        return await replyFacebookComment(this.page, {
            comment_id: String(value.comment_id || ''),
            text: String(value.text || ''),
            timeout: value.timeout
        });
    }

    async verify_facebook_comment_reply(value: FlowNodeValue) {
        console.log('BrowserActions - verify_facebook_comment_reply');
        await this.waitForPageSettled();
        return await verifyFacebookCommentReply(this.page, {
            comment_id: String(value.comment_id || ''),
            text: String(value.text || ''),
            timeout: value.timeout
        });
    }

    async preflight_facebook_group(_value: FlowNodeValue) {
        console.log('BrowserActions - preflight_facebook_group');
        await this.waitForPageSettled();
        return preflightFacebookGroup(this.page);
    }

    async click_element(value: FlowNodeValue) {
        console.log('BrowserActions - click_element');
        const selector = value.selector;
        const timeoutMs = (value.timeout ?? 5) * 1000;
        const element = await this.page.waitForSelector(selector, {visible: true, timeout: timeoutMs});
        if (!element) throw new Error(`Không tìm thấy phần tử: ${selector}`);

        const box = await element.boundingBox();
        if (!box) throw new Error(`Phần tử không hiển thị trên layout: ${selector}`);

        const x = box.x + box.width * (0.2 + Math.random() * 0.6);
        const y = box.y + box.height * (0.2 + Math.random() * 0.6);

        await this.page.mouse.move(x, y, {steps: Math.floor(Math.random() * 10) + 5});

        await this.randomSleep(100, 400);

        await this.page.mouse.down();
        await this.randomSleep(50, 150);
        await this.page.mouse.up();

        console.log(`BrowserActions - click_element thành công: ${selector}`);
        return true;
    }

    async click_facebook_post_button(value: FlowNodeValue) {
        console.log('BrowserActions - click_facebook_post_button');
        const timeoutMs = (value.timeout ?? 15) * 1000;
        const selector = value.selector;
        const labels = (value.labels || ['Đăng', 'Post', 'Publish']).map(String);

        await this.dismissFacebookComposerSuggestions();
        const startedAt = Date.now();

        while (Date.now() - startedAt < timeoutMs) {
            const semanticSelector = "div[role='dialog'] [role='button'], div[role='dialog'] button";
            const candidateSelector = selector ? `${selector}, ${semanticSelector}` : semanticSelector;
            const buttons = await this.page.$$(candidateSelector);
            const candidates: Array<{button: any; raw: string; score: number}> = [];
            for (const button of buttons) {
                const meta = await button.evaluate((el: Element, expectedLabels: string[]) => {
                    const normalize = (value: string | null | undefined) => String(value || '')
                        .normalize('NFD')
                        .replace(/[\u0300-\u036f]/g, '')
                        .trim()
                        .toLowerCase();
                    const target = el as HTMLElement;
                    const rect = target.getBoundingClientRect();
                    const style = window.getComputedStyle(target);
                    const rawValues = [
                        target.getAttribute('aria-label'),
                        target.getAttribute('title'),
                        target.innerText,
                        target.textContent
                    ].filter((item): item is string => Boolean(item));
                    const raw = rawValues.join(' ');
                    const normalizedValues = rawValues.map(normalize);
                    const matches = expectedLabels
                        .map(normalize)
                        .some(label => label && normalizedValues.includes(label));
                    const disabled = !!target.closest('[aria-disabled="true"], [disabled]')
                        || target.getAttribute('aria-disabled') === 'true'
                        || target.hasAttribute('disabled');
                    const visible = rect.width > 0
                        && rect.height > 0
                        && style.display !== 'none'
                        && style.visibility !== 'hidden';
                    const area = rect.width * rect.height;
                    return {matches, disabled, visible, raw, area, y: rect.y};
                }, labels).catch(() => ({matches: false, disabled: true, visible: false, raw: '', area: 0, y: 0}));

                if (meta.matches && meta.visible && !meta.disabled) {
                    candidates.push({button, raw: meta.raw, score: meta.area + meta.y});
                }
            }

            candidates.sort((left, right) => right.score - left.score);
            const selected = candidates[0];
            if (selected) {
                await this.clickElementHandle(selected.button, selected.raw || 'Facebook post button');
                await this.waitForFacebookPostSubmission(Math.max(timeoutMs, 12000));
                console.log(`BrowserActions - click_facebook_post_button đã xác nhận submit: ${selected.raw}`);
                return true;
            }

            await sleepTimeout(500);
        }

        throw new Error("Không tìm thấy nút Đăng/Post trong Facebook dialog");
    }

    private async dismissFacebookComposerSuggestions() {
        const hasVisibleSuggestions = await this.page.evaluate(() => {
            const dialog = document.querySelector("div[role='dialog']");
            if (!dialog) return false;
            return Array.from(dialog.querySelectorAll("[role='listbox'], [role='option']")).some(element => {
                const target = element as HTMLElement;
                const rect = target.getBoundingClientRect();
                const style = window.getComputedStyle(target);
                return rect.width > 0 && rect.height > 0
                    && style.display !== 'none' && style.visibility !== 'hidden';
            });
        }).catch(() => false);
        if (hasVisibleSuggestions) {
            await this.page.keyboard.press('Escape');
            await sleepTimeout(500);
            console.log('BrowserActions - đã đóng popup gợi ý trong Facebook composer');
        }
    }

    private async waitForFacebookPostSubmission(timeoutMs: number) {
        const startedAt = Date.now();
        const composerSelector = "div[role='dialog'] div[role='textbox'][contenteditable='true']";
        while (Date.now() - startedAt < timeoutMs) {
            const dialogText = await this.page.evaluate(() => {
                const dialog = document.querySelector("div[role='dialog']");
                return dialog ? (dialog.textContent || "") : "";
            }).catch(() => "");
            const submissionError = detectFacebookPostSubmissionError(dialogText);
            if (submissionError) {
                throw new Error(submissionError);
            }
            const composer = await this.page.$(composerSelector).catch(() => null);
            if (!composer || !(await this.isVisibleAndEnabled(composer))) {
                return;
            }
            await sleepTimeout(500);
        }
        throw new Error("POST_SUBMISSION_NOT_CONFIRMED: Facebook composer vẫn mở sau khi bấm Đăng/Post");
    }

    async scroll_by_duration(value: FlowNodeValue) {
        console.log('BrowserActions - scroll_by_duration');
        const startTime = Date.now();
        const duration = value.duration;
        const timeout = value.timeout;
        const speed = value.speed;
        const durationMs = duration * 1000;
        const timeoutMs = timeout * 1000;

        while (Date.now() - startTime < durationMs) {
            await this.humanScroll(speed, timeoutMs);
        }
        return true;
    }

    async scroll_until_when(value: FlowNodeValue) {
        console.log('BrowserActions - scroll_by_duration');
        const startTime = Date.now();

        const selector = value.selector;
        const duration = value.duration;
        const timeout = value.timeout;
        const speed = value.speed;
        const durationMs = duration * 1000;
        const timeoutMs = timeout * 1000;

        while (Date.now() - startTime < durationMs) {
            await this.humanScroll(speed, timeoutMs);

            const element = await this.page.waitForSelector(selector, {visible: true, timeout: timeout});
            if (element) {
                return true;
            }

        }
        return true;
    }


    async execute_script(value: FlowNodeValue) {
        console.log('BrowserActions - execute_script');
        const script = value.code ?? value.script;
        if (!script) throw new Error('execute_script cần value.code hoặc value.script');
        return await this.page.evaluate(script);
    }

    async open_facebook_post_box(value: FlowNodeValue) {
        console.log('BrowserActions - open_facebook_post_box');
        const input = value || {};
        // N-30: `code`/`script` là field legacy từ backend. Cố tình không đọc hay thực thi
        // chúng để worker cũ và backend mới có thể được rollout độc lập mà không mở lại eval.
        const selector = typeof input.selector === "string" && input.selector.trim().length <= 1000
            ? input.selector.trim()
            : "";
        // Payload `labels` được chấp nhận để tương thích contract nhưng không được dùng làm
        // authority chọn element: chỉ intent VN/EN cố định trong binary mới được phép click.
        const labels = FACEBOOK_COMPOSER_LABELS;
        const timeoutSeconds = Number(input.timeout);
        const timeoutMs = Number.isFinite(timeoutSeconds)
            ? Math.min(30000, Math.max(100, timeoutSeconds * 1000))
            : 15000;
        const preferred = new Set<any>();
        if (selector) {
            try {
                for (const element of await this.page.$$(selector)) {
                    preferred.add(element);
                }
            } catch (_) {
                // Selector do backend heal có thể đã lỗi thời/không hợp lệ; fallback semantic
                // cố định vẫn phải hoạt động và tuyệt đối không biến selector thành JavaScript.
            }
        }

        // Chỉ candidate tương tác thực sự. `[aria-label]` hoặc `span` quá rộng:
        // Facebook đặt aria-label="Group content" trên `role=main`, trong khi innerText
        // của cả vùng vẫn chứa "Write something...". Chấm theo diện tích sẽ click nhầm
        // toàn bộ Group thay vì nút mở composer.
        const semanticElements = await this.page
            .$$("button, [role='button']")
            .catch(() => []);
        const elements = [...preferred, ...semanticElements.filter(element => !preferred.has(element))];
        const candidates: Array<{element: any; raw: string; score: number}> = [];

        for (const element of elements) {
            const meta = await element.evaluate((el: Element, expectedLabels: string[]) => {
                const normalize = (text: string | null | undefined) => String(text || "")
                    .normalize("NFD")
                    .replace(/[\u0300-\u036f]/g, "")
                    .replace(/\s+/g, " ")
                    .trim()
                    .toLowerCase();
                const target = el as HTMLElement;
                const interactive = target.tagName === "BUTTON"
                    || target.getAttribute("role") === "button";
                const rect = target.getBoundingClientRect();
                const style = window.getComputedStyle(target);
                const raw = [
                    target.getAttribute("aria-label"),
                    target.getAttribute("title"),
                    target.innerText,
                    target.textContent
                ].filter((item): item is string => Boolean(item)).join(" ");
                const normalizedRaw = normalize(raw);
                const matchesIntent = expectedLabels
                    .map(normalize)
                    .some(label => label && normalizedRaw.includes(label));
                const disabled = target.getAttribute("aria-disabled") === "true"
                    || target.hasAttribute("disabled")
                    || Boolean(target.closest('[aria-disabled="true"], [disabled]'));
                const visible = rect.width > 0
                    && rect.height > 0
                    && style.display !== "none"
                    && style.visibility !== "hidden";
                return {raw, matchesIntent, disabled, visible, interactive, area: rect.width * rect.height};
            }, labels).catch(() => ({
                raw: "", matchesIntent: false, disabled: true, visible: false, interactive: false, area: 0
            }));

            if (meta.interactive && meta.matchesIntent && meta.visible && !meta.disabled) {
                candidates.push({
                    element,
                    raw: meta.raw,
                    score: (preferred.has(element) ? 1_000_000 : 0) + meta.area
                });
            }
        }

        candidates.sort((left, right) => right.score - left.score);
        const selected = candidates[0];
        if (!selected) {
            throw new Error("Không tìm thấy nút mở hộp soạn bài Facebook hợp lệ");
        }

        await this.clickElementHandle(selected.element, selected.raw || "Facebook composer trigger");
        const startedAt = Date.now();
        while (Date.now() - startedAt < timeoutMs) {
            const composer = await this.page
                .$(`div[role='dialog'] div[role='textbox'][contenteditable='true']`)
                .catch(() => null);
            if (composer && await this.isVisibleAndEnabled(composer)) {
                return true;
            }
            await sleepTimeout(100);
        }
        throw new Error("FACEBOOK_COMPOSER_NOT_OPENED: Không thấy hộp soạn bài sau khi click");
    }

    async enter_input(value: FlowNodeValue) {
        console.log('BrowserActions - scroll_by_duration');

        const selector = value.selector;
        const text = value.text;
        const timeout = (value.timeout ?? 5) * 1000;
        const elementSelector = await this.page.waitForSelector(selector, {visible: true, timeout: timeout});
        if (!elementSelector) throw new Error(`Không tìm thấy phần tử: ${selector}`);

        await this.page.focus(selector);
        for (const char of text) {
            await this.page.keyboard.type(char);
            // Tốc độ gõ phím ngẫu nhiên (mô phỏng việc gõ phím tay)
            await this.randomSleep(50, 250);

            // Đôi khi gõ sai và xóa đi gõ lại
            if (Math.random() > 0.95) {
                await this.randomSleep(200, 500);
                await this.page.keyboard.press('Backspace');
                await this.randomSleep(100, 300);
                await this.page.keyboard.type(char);
            }
        }
        return true;
    }

    async press_key(value: FlowNodeValue) {
        console.log('BrowserActions - press_key');
        const key = value.key || 'Escape';
        await this.page.keyboard.press(key as any);
        await this.randomSleep(200, 500);
        return true;
    }

    async get_current_url() {
        console.log('BrowserActions - get_current_url');
        return this.page.url();
    }

    async get_element_attribute(value: FlowNodeValue) {
        console.log('BrowserActions - get_element_attribute');
        const selector = value.selector;
        const attributeName = value.attribute;
        const timeout = (value.timeout ?? 5) * 1000;
        await this.page.waitForSelector(selector, {visible: true, timeout: timeout});
        return await this.page.$eval(selector, (el, attr) => el.getAttribute(attr), attributeName);
    }

    async get_element_html(value: FlowNodeValue) {
        console.log('BrowserActions - get_element_html');
        const selector = value.selector;
        await this.page.waitForSelector(selector);
        return await this.page.$eval(selector, el => el.outerHTML);
    }

    async get_element_content(value: FlowNodeValue) {
        console.log('BrowserActions - get_element_content');
        const selector = value.selector;
        await this.page.waitForSelector(selector);
        return await this.page.$eval(selector, el => (el as HTMLElement).innerText.trim());
    }

    async get_table_data(value: FlowNodeValue) {
        console.log('BrowserActions - get_table_data');
        const selector = value.selector;
        await this.page.waitForSelector(selector);
        return await this.page.evaluate((sel: any) => {
            const table = document.querySelector(sel) as HTMLTableElement | null;
            if (!table) return [];
            return Array.from(table.rows).map(row => {
                return Array.from(row.cells).map(cell => cell.innerText.trim());
            });
        }, selector);
    }

    async scroll_element_by_duration(value: FlowNodeValue) {
        console.log('BrowserActions - scroll_element_by_duration');
        const selector = value.selector;
        const durationMs = value.duration * 1000;
        const timeoutMs = (value.timeout ?? 5) * 1000;
        const speed = value.speed;

        const startTime = Date.now();
        await this.page.waitForSelector(selector);
        while (Date.now() - startTime < durationMs) {
            await this.humanScrollOnElement(selector, speed, timeoutMs);
        }
    }

    async scroll_element_until_when(value: FlowNodeValue) {
        console.log('BrowserActions - scroll_element_until_when');
        const selector = value.selector;
        const targetSelector = value.target_selector;
        const durationMs = value.duration * 1000;
        const timeoutMs = (value.timeout ?? 5) * 1000;
        const speed = value.speed;

        const startTime = Date.now();
        await this.page.waitForSelector(selector);
        while (Date.now() - startTime < durationMs) {
            await this.humanScrollOnElement(selector, speed, durationMs);
            const targetElement = await this.page.waitForSelector(targetSelector, {visible: true, timeout: timeoutMs});
            if (targetElement) {
                return true;
            }
        }
    }

    async get_page_html() {
        console.log('BrowserActions - get_page_html');
        return await this.page.evaluate(() => {
            const clone = document.documentElement.cloneNode(true) as HTMLElement;
            const removeTags = [
                'script', 'style', 'noscript', 'link', 'svg',
                'path', 'iframe', 'canvas', 'img', 'video', 'audio'
            ];
            removeTags.forEach(tag => {
                const elements = clone.querySelectorAll(tag);
                elements.forEach(el => el.remove());
            });
            return clone.innerHTML.replace(/\s+/g, ' ').trim();
        });
    }


    async humanScroll(speed: number, timeoutMs: number) {
        const scrollStep = Math.floor(Math.random() * speed);

        await this.page.evaluate((step) => {
            window.scrollBy({
                top: step,
                left: 0,
                behavior: 'smooth'
            });
        }, scrollStep);

        await this.randomSleep(Math.floor(timeoutMs / 2), timeoutMs);

        if (Math.random() > 0.8) {
            await this.randomSleep(timeoutMs);
        }
    }

    async humanScrollOnElement(selector: string, speed: number, timeoutMs: number) {
        const scrollStep = Math.floor(Math.random() * speed);

        await this.page.evaluate((elSelector, step) => {
            const el = document.querySelector(elSelector);
            if (el) el.scrollTop += step;
        }, selector, scrollStep);

        await this.randomSleep(Math.floor(timeoutMs / 2), timeoutMs);

        if (Math.random() > 0.8) {
            await this.randomSleep(timeoutMs);
        }
    }

    /**
     * Chụp screenshot trang hiện tại (Agent 2 - Social Poster).
     * Trả về base64 string.
     */
    async take_screenshot(value: FlowNodeValue) {
        console.log('BrowserActions - take_screenshot');
        return await this.page.screenshot({
            encoding: 'base64',
            fullPage: false
        });
    }

    /**
     * Paste nội dung từ clipboard nhanh (Agent 2 - Social Poster).
     * Dùng cho body content dài (tránh type từng ký tự mất 4 phút).
     * Strategy C: type hook line (human-like) + clipboard paste body (nhanh).
     */
    async clipboard_paste(value: FlowNodeValue) {
        console.log('BrowserActions - clipboard_paste');
        const selector = value.selector;
        const text = value.text;
        const timeout = (value.timeout ?? 5) * 1000;

        // Đảm bảo element đã sẵn sàng
        await this.page.waitForSelector(selector, {visible: true, timeout: timeout});
        await this.page.focus(selector);

        // Inject text vào clipboard và paste
        await this.page.evaluate(async (t: string) => {
            await navigator.clipboard.writeText(t);
        }, text);

        await this.randomSleep(200, 500);

        await this.page.keyboard.down('Control');
        await this.page.keyboard.press('KeyV');
        await this.page.keyboard.up('Control');

        await this.randomSleep(300, 800);
        console.log(`BrowserActions - clipboard_paste done: ${text.length} chars`);
        return true;
    }

    /**
     * Chờ một element xuất hiện trên trang (Agent 2 - Social Poster).
     */
    async wait_for_selector(value: FlowNodeValue) {
        console.log('BrowserActions - wait_for_selector');
        const selector = value.selector;
        const timeout = (value.timeout ?? 10) * 1000;
        const element = await this.page.waitForSelector(selector, {visible: true, timeout: timeout});
        return !!element;
    }

    async inspect_facebook_composer_controls() {
        console.log('BrowserActions - inspect_facebook_composer_controls');
        return await this.page.evaluate(() => {
            const visible = (element: Element) => {
                const target = element as HTMLElement;
                const rect = target.getBoundingClientRect();
                const style = window.getComputedStyle(target);
                return rect.width > 0 && rect.height > 0
                    && style.display !== 'none'
                    && style.visibility !== 'hidden';
            };
            const dialogs = Array.from(document.querySelectorAll("div[role='dialog']"));
            const composerDialogs = dialogs.filter(dialog =>
                dialog.querySelector("div[role='textbox'][contenteditable='true']"));
            const controls = composerDialogs.flatMap(dialog =>
                Array.from(dialog.querySelectorAll("button, [role='button'], [aria-label]"))
                    .map(element => {
                        const target = element as HTMLElement;
                        const rect = target.getBoundingClientRect();
                        const text = String(target.innerText || target.textContent || '')
                            .replace(/\s+/g, ' ').trim().slice(0, 120);
                        return {
                            tag: target.tagName.toLowerCase(),
                            role: target.getAttribute('role'),
                            ariaLabel: target.getAttribute('aria-label'),
                            title: target.getAttribute('title'),
                            tabIndex: target.getAttribute('tabindex'),
                            disabled: target.hasAttribute('disabled'),
                            ariaDisabled: target.getAttribute('aria-disabled'),
                            visible: visible(target),
                            bounds: {
                                x: Math.round(rect.x), y: Math.round(rect.y),
                                width: Math.round(rect.width), height: Math.round(rect.height)
                            },
                            text
                        };
                    }));
            return {
                dialogCount: dialogs.length,
                composerDialogCount: composerDialogs.length,
                visibleSuggestionCount: composerDialogs.reduce((count, dialog) =>
                    count + Array.from(dialog.querySelectorAll("[role='listbox'], [role='option']"))
                        .filter(visible).length, 0),
                controls
            };
        });
    }

    private async waitForPageSettled() {
        await this.page.waitForFunction(
            () => document.readyState === "interactive" || document.readyState === "complete",
            {timeout: 10000}
        ).catch(() => {});
        const pageAny = this.page as any;
        if (typeof pageAny.waitForNetworkIdle === "function") {
            await pageAny.waitForNetworkIdle({idleTime: 1000, timeout: 10000}).catch(() => {});
        } else {
            await sleepTimeout(1000);
        }
        await this.waitForStableUrl(15000, 2000);
    }

    private isNavigationContextError(error: any): boolean {
        const message = String(error?.message || error || "");
        return /Execution context was destroyed|Cannot find context|navigation/i.test(message);
    }

    private async waitForStableUrl(timeoutMs: number, stableMs: number): Promise<void> {
        const startedAt = Date.now();
        let lastUrl = this.page.url();
        let lastChangedAt = Date.now();

        while (Date.now() - startedAt < timeoutMs) {
            await sleepTimeout(250);
            const currentUrl = this.page.url();
            if (currentUrl !== lastUrl) {
                lastUrl = currentUrl;
                lastChangedAt = Date.now();
                continue;
            }
            if (Date.now() - lastChangedAt >= stableMs) return;
        }
    }

    private async clickElementHandle(element: any, description: string) {
        await element.evaluate((el: Element) => {
            el.scrollIntoView({block: "center", inline: "center", behavior: "instant"});
        }).catch(() => {});
        await sleepTimeout(250);
        const box = await element.boundingBox();
        if (!box) throw new Error(`Phần tử không hiển thị trên layout: ${description}`);

        // Click quanh tâm sau khi scroll. Facebook thường render nút composer chỉ ló
        // một phần ở đáy viewport; dải 20–80% cũ có thể rơi ra ngoài viewport.
        const x = box.x + box.width * (0.4 + Math.random() * 0.2);
        const y = box.y + box.height * (0.4 + Math.random() * 0.2);
        await this.page.mouse.move(x, y, {steps: Math.floor(Math.random() * 10) + 5});
        await this.randomSleep(100, 400);
        await this.page.mouse.down();
        await this.randomSleep(50, 150);
        await this.page.mouse.up();
    }

    private async isVisibleAndEnabled(element: any) {
        return await element.evaluate((el: Element) => {
            const target = el as HTMLElement;
            const rect = target.getBoundingClientRect();
            const style = window.getComputedStyle(target);
            return rect.width > 0
                && rect.height > 0
                && style.display !== 'none'
                && style.visibility !== 'hidden'
                && target.getAttribute('aria-disabled') !== 'true'
                && !target.hasAttribute('disabled')
                && !target.closest('[aria-disabled="true"], [disabled]');
        }).catch(() => false);
    }

}
