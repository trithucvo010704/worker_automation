import {Page} from "puppeteer-core";
import {sleepTimeout} from "../shared/utils.js";
import {FlowNodeValue} from "./worker.js";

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
        const script = value.script;
        return await this.page.evaluate(script);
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
}
