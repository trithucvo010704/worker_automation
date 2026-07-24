import {Page} from "puppeteer-core";

export interface FacebookCommentScanOptions {
    max_comments?: number;
    /** Internal recursion guard for public-group DOM fallback. */
    public_fallback_attempted?: boolean;
}

export interface FacebookComment {
    comment_id: string;
    parent_comment_id: string | null;
    commenter_id: string | null;
    commenter_name: string | null;
    content: string;
    occurred_at: string;
}

export function extractFacebookCommentId(url: string | null): string | null {
    if (!url) return null;
    try {
        const parsed = new URL(url, "https://www.facebook.com");
        return parsed.searchParams.get("reply_comment_id") || parsed.searchParams.get("comment_id");
    } catch {
        return null;
    }
}

export async function scanFacebookPostComments(
    page: Page,
    options: FacebookCommentScanOptions = {}
) {
    // tsx/esbuild wraps named functions passed to page.evaluate with __name.
    // That helper exists in Node but not inside Facebook's browser context.
    // Install a harmless shim before evaluating the scanner, including for any
    // subsequent navigation that Facebook may trigger while loading the post.
    await page.evaluateOnNewDocument(() => {
        (window as any).__name = (target: any) => target;
    });
    await page.evaluate(() => {
        (window as any).__name = (target: any) => target;
    }).catch(() => {});

    const maxComments = Math.min(500, Math.max(1, Number(options.max_comments) || 100));
    await page.waitForSelector("[role='article']", {timeout: 15000});

    // A direct post URL can still render comments behind “View/Xem comments”.
    // Expand only comment-related controls; never touch composer/reply buttons.
    const controls = await page.$$("[role='button'], button, a[role='button']");
    let expandedCount = 0;
    for (const control of controls) {
        const expandable = await control.evaluate((element: Element) => {
            const target = element as HTMLElement;
            const label = String(target.getAttribute("aria-label") || target.innerText || target.textContent || "")
                .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
                .replace(/\s+/g, " ").trim().toLowerCase();
            const pattern = /^(?:view|see|show|xem|hien thi).*(?:comments?|binh luan)|^\d+\s*(?:comments?|binh luan)$/i;
            const rect = target.getBoundingClientRect();
            return pattern.test(label)
                && !/write|viet|reply|tra loi/.test(label)
                && rect.width > 0 && rect.height > 0;
        }).catch(() => false);
        if (!expandable) continue;
        await control.click().catch(() => {});
        expandedCount += 1;
        if (expandedCount >= 5) break;
    }
    if (expandedCount > 0) {
        await new Promise(resolve => setTimeout(resolve, 3000));
    }

    const scan = await page.evaluate((limit) => {
        const visible = (element: Element) => {
            const target = element as HTMLElement;
            const rect = target.getBoundingClientRect();
            const style = window.getComputedStyle(target);
            return rect.width > 0 && rect.height > 0
                && style.display !== "none" && style.visibility !== "hidden";
        };
        const normalize = (value: string | null | undefined) => String(value || "")
            .replace(/\s+/g, " ").trim();
        const extractId = (href: string | null) => {
            if (!href) return null;
            try {
                const parsed = new URL(href, location.href);
                return parsed.searchParams.get("reply_comment_id") || parsed.searchParams.get("comment_id");
            } catch {
                return null;
            }
        };
        const result: any[] = [];
        const seen = new Set<string>();
        const articles = Array.from(document.querySelectorAll("[role='article']"));
        const scanArticles = [...articles].sort((left, right) =>
            left.querySelectorAll("[role='article']").length
            - right.querySelectorAll("[role='article']").length);
        const semanticCommentRoots = Array.from(document.querySelectorAll<HTMLElement>(
            "[aria-label^='Comment by '], [aria-label^='Bình luận của '], [aria-label^='Binh luan cua '], [data-commentid], [data-comment-id]"
        ));
        const actionLabels = Array.from(document.querySelectorAll<HTMLElement>("[role='button'],button"))
            .map(element => normalize(element.getAttribute("aria-label") || element.innerText || element.textContent)
                .normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase());
        let commentLinkCount = 0;
        let visibleCommentLinkCount = 0;
        for (const article of scanArticles) {
            const links = Array.from(article.querySelectorAll<HTMLAnchorElement>("a[href*='comment_id='],a[href*='reply_comment_id=']"));
            const directLinks = links.filter(link => link.closest("[role='article']") === article);
            commentLinkCount += directLinks.length;
            visibleCommentLinkCount += directLinks.filter(link => visible(link)).length;
            // Facebook sometimes visually hides the timestamp permalink while
            // keeping it in the comment article. The href remains stable evidence.
            const commentLink = directLinks.find(link => visible(link)) || directLinks[0];
            if (!commentLink) continue;
            const parsed = new URL(commentLink.href, location.href);
            const rootCommentId = parsed.searchParams.get("comment_id");
            const replyCommentId = parsed.searchParams.get("reply_comment_id");
            const commentId = replyCommentId || rootCommentId;
            if (!commentId || seen.has(commentId)) continue;
            const semanticRootSelector = "[aria-label^='Comment by '], [aria-label^='Bình luận của '], [aria-label^='Binh luan cua ']";
            const semanticRoot = article.matches(semanticRootSelector)
                ? article as HTMLElement
                : article.querySelector<HTMLElement>(semanticRootSelector);
            const semanticAutoTexts = semanticRoot
                ? Array.from(semanticRoot.querySelectorAll<HTMLElement>("[dir='auto']"))
                    .filter(element => visible(element))
                    .map(element => normalize(element.innerText || element.textContent))
                    .filter(Boolean)
                : [];
            const semanticCommenterName = semanticAutoTexts[0] || null;
            const commenterNameFromLabel = normalize(semanticRoot?.getAttribute("aria-label"))
                .replace(/^(?:Comment by|Bình luận của|Binh luan cua)\s+/i, "")
                .replace(/\s+(?:just now|vừa xong|\d+\s+(?:seconds?|minutes?|hours?|days?).*)$/i, "")
                || null;
            const authorLink = Array.from(article.querySelectorAll<HTMLAnchorElement>("a[href]"))
                .find(link => {
                    if (!visible(link) || !normalize(link.textContent)
                        || /comment_id=|reply_comment_id=/.test(link.href)) return false;
                    try {
                        const parsed = new URL(link.href, location.href);
                        return !/^\/groups\//.test(parsed.pathname);
                    } catch {
                        return false;
                    }
                });
            const textCandidates = (semanticAutoTexts.length > 1
                ? semanticAutoTexts.slice(1)
                : Array.from(article.querySelectorAll<HTMLElement>("[dir='auto']"))
                    .filter(element => visible(element))
                    .map(element => normalize(element.innerText || element.textContent)))
                .filter(text => text
                    && text !== normalize(authorLink?.textContent)
                    && text !== semanticCommenterName
                    && text !== commenterNameFromLabel);
            const content = textCandidates.sort((a, b) => b.length - a.length)[0];
            if (!content) continue;
            const parentId = replyCommentId ? rootCommentId : null;
            let commenterId: string | null = null;
            if (authorLink?.href) {
                try {
                    const authorUrl = new URL(authorLink.href, location.href);
                    commenterId = authorUrl.searchParams.get("id")
                        || authorUrl.pathname.match(/^\/profile\.php\/([^/]+)/)?.[1]
                        || authorUrl.pathname.split("/").filter(Boolean)[0]
                        || null;
                } catch {}
            }
            result.push({
                comment_id: commentId,
                parent_comment_id: parentId,
                commenter_id: commenterId,
                commenter_name: normalize(authorLink?.textContent)
                    || semanticCommenterName
                    || commenterNameFromLabel,
                content,
                occurred_at: new Date().toISOString()
            });
            seen.add(commentId);
            if (result.length >= limit) break;
        }

        // Facebook's current desktop DOM may omit role=article and comment_id
        // permalinks. In that layout, locate the smallest container owning both
        // Like/Thích and Reply/Trả lời actions, then derive a deterministic DOM
        // identity. Page/group webhooks remain the authoritative source of real
        // provider IDs; this fallback is for group RPA ingestion.
        if (result.length < limit) {
            const normalizedAction = (element: Element) => normalize(
                element.getAttribute("aria-label") || element.textContent
            ).normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
            const isLeafAction = (element: Element, accepted: string[]) => {
                const label = normalizedAction(element);
                if (!accepted.includes(label)) return false;
                return !Array.from(element.children).some(child => accepted.includes(normalizedAction(child)));
            };
            const actionElements = Array.from(document.querySelectorAll<HTMLElement>("span,div,a,[role='button'],button"));
            const replyLeaves = actionElements.filter(element =>
                isLeafAction(element, ["reply", "tra loi", "phan hoi"]));
            const likeLabels = ["like", "thich"];
            const fingerprint = (value: string) => {
                let hash = 2166136261;
                for (let index = 0; index < value.length; index += 1) {
                    hash ^= value.charCodeAt(index);
                    hash = Math.imul(hash, 16777619);
                }
                return (hash >>> 0).toString(16).padStart(8, "0");
            };

            for (const reply of replyLeaves) {
                let root: HTMLElement | null = reply.parentElement;
                let commentRoot: HTMLElement | null = null;
                for (let depth = 0; root && depth < 12; depth += 1, root = root.parentElement) {
                    const descendants = Array.from(root.querySelectorAll<HTMLElement>("span,div,a,[role='button'],button"));
                    const hasLike = descendants.some(element => isLeafAction(element, likeLabels));
                    const autoTexts = root.querySelectorAll("[dir='auto']").length;
                    const textLength = normalize(root.innerText || root.textContent).length;
                    if (hasLike && autoTexts >= 2 && textLength > 0 && textLength < 2500) {
                        commentRoot = root;
                        break;
                    }
                }
                if (!commentRoot) continue;

                const anchors = Array.from(commentRoot.querySelectorAll<HTMLAnchorElement>("a[href]"))
                    .filter(anchor => visible(anchor));
                const authorLink = anchors.find(anchor => {
                    const label = normalize(anchor.textContent);
                    if (!label || label.length > 100) return false;
                    try {
                        const parsed = new URL(anchor.href, location.href);
                        return parsed.hostname.endsWith("facebook.com")
                            && !/\/groups\/[^/]+\/(?:posts|permalink)\//.test(parsed.pathname);
                    } catch {
                        return false;
                    }
                });
                const timestampLink = anchors.find(anchor => {
                    const label = normalize(anchor.textContent)
                        .normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
                    return label.length > 0 && label.length <= 16
                        && /^(?:just now|vua xong|\d+\s*(?:s|m|h|d|min|mins|gio|phut|ngay))/.test(label);
                });
                const textCandidates = Array.from(commentRoot.querySelectorAll<HTMLElement>("[dir='auto']"))
                    .filter(element => visible(element))
                    .map(element => normalize(element.innerText || element.textContent))
                    .filter(text => text
                        && text !== normalize(authorLink?.textContent)
                        && !["like", "reply", "thich", "tra loi", "phan hoi"].includes(
                            text.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
                        ));
                const content = textCandidates.sort((left, right) => right.length - left.length)[0];
                if (!content) continue;

                const providerId = extractId(timestampLink?.href || null);
                const authorHref = authorLink?.href || "unknown-author";
                const timestampText = normalize(timestampLink?.textContent) || "unknown-time";
                const commentId = providerId || `dom_${fingerprint(`${authorHref}|${timestampText}|${content}`)}`;
                if (seen.has(commentId)) continue;
                let commenterId: string | null = null;
                try {
                    const authorUrl = new URL(authorHref, location.href);
                    commenterId = authorUrl.searchParams.get("id")
                        || authorUrl.pathname.split("/").filter(Boolean)[0]
                        || null;
                } catch {}
                result.push({
                    comment_id: commentId,
                    parent_comment_id: null,
                    commenter_id: commenterId,
                    commenter_name: normalize(authorLink?.textContent) || null,
                    content,
                    occurred_at: new Date().toISOString(),
                    identity_source: providerId ? "PERMALINK" : "DOM_FINGERPRINT"
                });
                seen.add(commentId);
                if (result.length >= limit) break;
            }
        }
        return {
            comments: result,
            diagnostics: {
                article_count: articles.length,
                semantic_comment_root_count: semanticCommentRoots.length,
                body_anchor_count: document.querySelectorAll("a[href]").length,
                body_auto_text_count: document.querySelectorAll("[dir='auto']").length,
                reply_action_count: actionLabels.filter(label => label === "reply" || label === "tra loi").length,
                like_action_count: actionLabels.filter(label => label === "like" || label === "thich").length,
                global_comment_link_count: document.querySelectorAll(
                    "a[href*='comment_id='],a[href*='reply_comment_id=']"
                ).length,
                comment_link_count: commentLinkCount,
                visible_comment_link_count: visibleCommentLinkCount
            }
        };
    }, maxComments);
    const result = {
        collected_count: scan.comments.length,
        comments: scan.comments,
        diagnostics: {...scan.diagnostics, expanded_control_count: expandedCount}
    };

    const currentUrl = typeof (page as any).url === "function" ? page.url() : "";
    if (result.collected_count === 0
        && !options.public_fallback_attempted
        && /facebook\.com\/groups\/[^/]+\/(?:posts|permalink)\//i.test(currentUrl)) {
        let publicContext: any = null;
        try {
            publicContext = await page.browser().createBrowserContext();
            const publicPage = await publicContext.newPage();
            await publicPage.goto(currentUrl, {waitUntil: "networkidle2", timeout: 30000});
            const publicResult = await scanFacebookPostComments(publicPage, {
                ...options,
                public_fallback_attempted: true
            });
            return {
                ...publicResult,
                diagnostics: {
                    ...publicResult.diagnostics,
                    public_context_fallback: true,
                    authenticated_context_collected_count: 0
                }
            };
        } catch (error: any) {
            return {
                ...result,
                diagnostics: {
                    ...result.diagnostics,
                    public_context_fallback: false,
                    public_context_error: String(error?.message || error || "unknown").slice(0, 200)
                }
            };
        } finally {
            await publicContext?.close().catch(() => {});
        }
    }
    return result;
}
