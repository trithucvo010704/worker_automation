import {sleepTimeout} from "../shared/utils.js";

export type FacebookCommentReplyInput = {
    comment_id: string;
    text: string;
    timeout?: number;
};

type Point = {x: number; y: number; rootTop: number; rootBottom: number};

export async function findFacebookCommentReply(
    page: any,
    input: Pick<FacebookCommentReplyInput, "comment_id" | "text">
) {
    const commentId = String(input.comment_id || "").trim();
    const text = String(input.text || "").trim();
    if (!commentId || !text) return null;
    return page.evaluate((expected: {commentId: string; text: string}) => {
        const normalize = (value: string | null | undefined) => String(value || "")
            .replace(/\s+/g, " ").trim();
        for (const link of Array.from(document.querySelectorAll<HTMLAnchorElement>(
            "a[href*='comment_id=']"
        ))) {
            let url: URL;
            try {
                url = new URL(link.href, location.href);
            } catch {
                continue;
            }
            const parentCommentId = url.searchParams.get("comment_id");
            const nestedReplyId = url.searchParams.get("reply_comment_id");
            const replyId = parentCommentId === expected.commentId
                ? nestedReplyId
                : (nestedReplyId === expected.commentId ? parentCommentId : null);
            if (!replyId || replyId === expected.commentId) continue;
            let ancestor: HTMLElement | null = link;
            for (let depth = 0; ancestor && depth < 18; depth += 1) {
                if (!ancestor.closest("[contenteditable='true']")
                    && normalize(ancestor.innerText || ancestor.textContent).includes(normalize(expected.text))) {
                    return replyId;
                }
                ancestor = ancestor.parentElement;
            }
        }
        return null;
    }, {commentId, text}) as Promise<string | null>;
}

export async function expandFacebookCommentReplies(page: any, commentId: string) {
    return page.evaluate((targetCommentId: string) => {
        const normalize = (value: string | null | undefined) => String(value || "")
            .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
            .replace(/\s+/g, " ").trim().toLowerCase();
        const visible = (element: Element) => {
            const target = element as HTMLElement;
            const rect = target.getBoundingClientRect();
            const style = window.getComputedStyle(target);
            return rect.width > 0 && rect.height > 0
                && style.display !== "none" && style.visibility !== "hidden";
        };
        const anchor = Array.from(document.querySelectorAll<HTMLAnchorElement>("a[href*='comment_id=']"))
            .find(link => {
                try {
                    const url = new URL(link.href, location.href);
                    return url.searchParams.get("comment_id") === targetCommentId
                        || url.searchParams.get("reply_comment_id") === targetCommentId;
                } catch {
                    return false;
                }
            });
        if (!anchor) return false;

        let ancestor: HTMLElement | null = anchor;
        for (let depth = 0; ancestor && depth < 18; depth += 1) {
            const control = Array.from(ancestor.querySelectorAll<HTMLElement>("[role='button'],button"))
                .find(candidate => {
                    if (!visible(candidate)) return false;
                    const label = normalize(candidate.getAttribute("aria-label")
                        || candidate.innerText || candidate.textContent);
                    return /(^|\s)(view|see|xem)(\s+all)?\s+\d*\s*(more\s+)?(repl(y|ies)|response|phan hoi)/.test(label)
                        || /^\d+\s*(repl(y|ies)|response|phan hoi)$/.test(label);
                });
            if (control) {
                control.click();
                return true;
            }
            ancestor = ancestor.parentElement;
        }
        return false;
    }, commentId) as Promise<boolean>;
}

export async function verifyFacebookCommentReply(page: any, input: FacebookCommentReplyInput) {
    const timeoutMs = Math.max(5, Number(input.timeout || 25)) * 1000;
    const startedAt = Date.now();
    await expandFacebookCommentReplies(page, String(input.comment_id || "").trim());
    while (Date.now() - startedAt < timeoutMs) {
        const replyId = await findFacebookCommentReply(page, input);
        if (replyId) {
            return {
                comment_id: String(input.comment_id).trim(),
                reply_comment_id: replyId,
                submitted: true
            };
        }
        await sleepTimeout(500);
    }
    throw new Error("FACEBOOK_COMMENT_REPLY_NOT_FOUND");
}

export async function replyFacebookComment(page: any, input: FacebookCommentReplyInput) {
    const commentId = String(input.comment_id || "").trim();
    const text = String(input.text || "").trim();
    const timeoutMs = Math.max(5, Number(input.timeout || 25)) * 1000;
    if (!/^[A-Za-z0-9_:-]{3,150}$/.test(commentId)) {
        throw new Error("FACEBOOK_COMMENT_ID_INVALID");
    }
    if (!text) {
        throw new Error("FACEBOOK_COMMENT_REPLY_EMPTY");
    }

    const replyControl = await page.evaluate((targetCommentId: string) => {
        const visible = (element: Element) => {
            const target = element as HTMLElement;
            const rect = target.getBoundingClientRect();
            const style = window.getComputedStyle(target);
            return rect.width > 0 && rect.height > 0
                && style.display !== "none" && style.visibility !== "hidden";
        };
        const normalize = (value: string | null | undefined) => String(value || "")
            .normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim().toLowerCase();
        const matchesComment = (href: string) => {
            try {
                const url = new URL(href, location.href);
                return url.searchParams.get("reply_comment_id") === targetCommentId
                    || url.searchParams.get("comment_id") === targetCommentId;
            } catch {
                return false;
            }
        };
        const anchor = Array.from(document.querySelectorAll<HTMLAnchorElement>("a[href]"))
            .find(link => matchesComment(link.href));
        const attributed = document.querySelector<HTMLElement>(
            `[data-commentid="${CSS.escape(targetCommentId)}"], [data-comment-id="${CSS.escape(targetCommentId)}"]`
        );
        const roots: HTMLElement[] = [];
        if (attributed) roots.push(attributed);
        const semanticRoot = anchor?.closest<HTMLElement>(
            "[aria-label^='Comment by '], [aria-label^='Bình luận của '], [role='article']"
        );
        if (semanticRoot && !roots.includes(semanticRoot)) roots.push(semanticRoot);

        // Facebook's current Group post dialog no longer marks each comment as
        // role=article. Walk from the exact comment permalink upward and choose
        // the nearest ancestor that also owns a visible Reply control.
        let ancestor = anchor?.parentElement || null;
        for (let depth = 0; ancestor && depth < 18; depth += 1) {
            if (!roots.includes(ancestor)) roots.push(ancestor);
            ancestor = ancestor.parentElement;
        }

        for (const root of roots) {
            const button = Array.from(root.querySelectorAll<HTMLElement>("[role='button'],button"))
                .find(candidate => {
                    const label = normalize(candidate.getAttribute("aria-label")
                        || candidate.innerText || candidate.textContent);
                    return visible(candidate) && (label === "reply" || label === "tra loi");
                });
            if (!button) continue;
            const rect = button.getBoundingClientRect();
            const rootRect = root.getBoundingClientRect();
            return {
                x: rect.x + rect.width / 2,
                y: rect.y + rect.height / 2,
                rootTop: rootRect.top,
                rootBottom: rootRect.bottom
            };
        }

        // Last-resort layout fallback for the Group post dialog. The exact
        // permalink still anchors identity; choose only the visible Reply
        // control closest to that permalink instead of a global first match.
        if (anchor) {
            const anchorRect = anchor.getBoundingClientRect();
            const candidate = Array.from(document.querySelectorAll<HTMLElement>("[role='button'],button"))
                .filter(element => {
                    const label = normalize(element.getAttribute("aria-label")
                        || element.innerText || element.textContent);
                    return visible(element) && (label === "reply" || label === "tra loi");
                })
                .map(element => {
                    const rect = element.getBoundingClientRect();
                    const anchorY = anchorRect.top + anchorRect.height / 2;
                    const buttonY = rect.top + rect.height / 2;
                    return {element, rect, distance: Math.abs(buttonY - anchorY)};
                })
                .filter(item => item.distance <= 500)
                .sort((left, right) => left.distance - right.distance)[0];
            if (candidate) {
                return {
                    x: candidate.rect.x + candidate.rect.width / 2,
                    y: candidate.rect.y + candidate.rect.height / 2,
                    rootTop: Math.min(anchorRect.top, candidate.rect.top),
                    rootBottom: Math.max(anchorRect.bottom, candidate.rect.bottom)
                };
            }
        }
        return null;
    }, commentId) as Point | null;

    if (!replyControl) {
        throw new Error("FACEBOOK_COMMENT_REPLY_CONTROL_NOT_FOUND");
    }
    await page.mouse.click(replyControl.x, replyControl.y);

    const startedAt = Date.now();
    let editor: Point | null = null;
    while (Date.now() - startedAt < timeoutMs) {
        editor = await page.evaluate((targetBounds: {rootTop: number; rootBottom: number}) => {
            const candidates = Array.from(document.querySelectorAll<HTMLElement>(
                "[role='textbox'][contenteditable='true']"
            )).filter(element => {
                const rect = element.getBoundingClientRect();
                const style = window.getComputedStyle(element);
                return rect.width > 0 && rect.height > 0
                    && style.display !== "none" && style.visibility !== "hidden";
            }).map(element => {
                const rect = element.getBoundingClientRect();
                const distance = Math.min(
                    Math.abs(rect.top - targetBounds.rootBottom),
                    Math.abs(rect.bottom - targetBounds.rootTop));
                return {rect, distance};
            }).sort((left, right) => left.distance - right.distance);
            const selected = candidates[0];
            if (!selected || selected.distance > 500) return null;
            return {
                x: selected.rect.x + Math.min(selected.rect.width / 2, 120),
                y: selected.rect.y + selected.rect.height / 2,
                rootTop: targetBounds.rootTop,
                rootBottom: targetBounds.rootBottom
            };
        }, replyControl);
        if (editor) break;
        await sleepTimeout(300);
    }
    if (!editor) {
        throw new Error("FACEBOOK_COMMENT_REPLY_EDITOR_NOT_FOUND");
    }

    await page.mouse.click(editor.x, editor.y);
    const lines = text.split("\n");
    for (let index = 0; index < lines.length; index += 1) {
        if (lines[index]) {
            await page.keyboard.sendCharacter(lines[index]);
        }
        if (index < lines.length - 1) {
            // Plain Enter submits a Facebook comment. Shift+Enter preserves
            // intentional line breaks without prematurely posting.
            await page.keyboard.press("Shift+Enter");
        }
    }
    await page.keyboard.press("Enter");

    while (Date.now() - startedAt < timeoutMs) {
        const replyId = await findFacebookCommentReply(page, {comment_id: commentId, text});
        if (replyId) {
            return {comment_id: commentId, reply_comment_id: replyId, submitted: true};
        }
        await sleepTimeout(500);
    }
    throw new Error("FACEBOOK_COMMENT_REPLY_SUBMISSION_NOT_CONFIRMED");
}
