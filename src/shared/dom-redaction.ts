const JUNK_SELECTORS = ["svg", "script", "style", "noscript", "canvas", "iframe", "video", "audio"];
const SENSITIVE_ATTRIBUTES = ["value", "data-token", "data-testid", "href", "src"];
const SENSITIVE_ATTRIBUTE_NAME_PATTERN = /(token|secret|session|cookie|access_token)/i;
const SENSITIVE_VALUE_PATTERN = /(token|secret|session|cookie|email|phone|access_token|code=)/i;

export function shouldRedactAttribute(attr: string, raw: string | null | undefined) {
    return SENSITIVE_ATTRIBUTE_NAME_PATTERN.test(attr) || Boolean(raw && SENSITIVE_VALUE_PATTERN.test(raw));
}

export function redactDomClone(clone: HTMLElement, maxLength = 200000) {
    JUNK_SELECTORS.forEach(tag => {
        clone.querySelectorAll(tag).forEach(el => el.remove());
    });
    clone.querySelectorAll("input, textarea, select").forEach((el: Element) => {
        const target = el as HTMLInputElement;
        target.removeAttribute("value");
        target.textContent = "";
    });
    clone.querySelectorAll("*").forEach((el: Element) => {
        SENSITIVE_ATTRIBUTES.forEach(attr => {
            const raw = el.getAttribute(attr);
            if (shouldRedactAttribute(attr, raw)) {
                el.setAttribute(attr, "[redacted]");
            }
        });
    });
    return clone.outerHTML.slice(0, maxLength);
}

export function collectRedactedDomSnapshot() {
    const targetElement = document.querySelector('div[role="dialog"]') || document.body;
    const clone = targetElement.cloneNode(true) as HTMLElement;
    const junkSelectors = ["svg", "script", "style", "noscript", "canvas", "iframe", "video", "audio"];
    const sensitiveAttributes = ["value", "data-token", "data-testid", "href", "src"];
    const sensitiveValuePattern = /(token|secret|session|cookie|email|phone|access_token|code=)/i;

    junkSelectors.forEach(tag => {
        clone.querySelectorAll(tag).forEach(el => el.remove());
    });
    clone.querySelectorAll("input, textarea, select").forEach((el: Element) => {
        const target = el as HTMLInputElement;
        target.removeAttribute("value");
        target.textContent = "";
    });
    clone.querySelectorAll("*").forEach((el: Element) => {
        sensitiveAttributes.forEach(attr => {
            const raw = el.getAttribute(attr);
            if (/(token|secret|session|cookie|access_token)/i.test(attr) || (raw && sensitiveValuePattern.test(raw))) {
                el.setAttribute(attr, "[redacted]");
            }
        });
    });
    return clone.outerHTML.slice(0, 200000);
}
