import {Page} from "puppeteer-core";

export interface FacebookGroupScanOptions {
    max_posts?: number;
    max_duration_seconds?: number;
    max_empty_scroll_rounds?: number;
    scroll_delay_ms?: number;
    scroll_step_ratio?: number;
    post_markers?: string[];
    article_selectors?: string[];
    author_selectors?: string[];
    content_selectors?: string[];
    expand_control_selectors?: string[];
    expand_button_texts?: string[];
    inaccessible_texts?: string[];
    container_parent_depth?: number;
}

export interface FacebookPost {
    facebook_post_id: string;
    post_url: string | null;
    author_name: string | null;
    author_profile_url: string | null;
    content: string | null;
    content_truncated: boolean;
    posted_at: string | null;
    phone: string | null;
}

interface FacebookSelectorStrategy {
    postMarkers: string[];
    articleSelectors: string[];
    authorSelectors: string[];
    contentSelectors: string[];
    expandControlSelectors: string[];
    expandButtonTexts: string[];
    inaccessibleTexts: string[];
    containerParentDepth: number;
}

export function extractFacebookPostId(url: string | null): string | null {
    if (!url) return null;
    const patterns = [
        /\/posts\/([^/?#]+)/,
        /\/permalink\/([^/?#]+)/,
        /[?&]set=gm\.([^&#]+)/,
        /[?&]story_fbid=([^&#]+)/,
        /[?&]fbid=([^&#]+)/
    ];
    for (const pattern of patterns) {
        const match = url.match(pattern);
        if (match?.[1]) return match[1];
    }
    return null;
}

export function normalizeFacebookPostUrl(url: string | null): string | null {
    if (!url) return null;
    try {
        const parsed = new URL(url);
        const groupPostMatch = parsed.pathname.match(/^(\/groups\/[^/]+\/posts\/[^/]+)/);
        if (groupPostMatch) return `${parsed.origin}${groupPostMatch[1]}/`;
        const permalinkMatch = parsed.pathname.match(/^(\/permalink\/[^/]+)/);
        if (permalinkMatch) return `${parsed.origin}${permalinkMatch[1]}/`;

        const postId = extractFacebookPostId(parsed.href);
        const groupId = parsed.searchParams.get("idorvanity");
        if (postId && groupId && parsed.searchParams.get("set")?.startsWith("gm.")) {
            return `${parsed.origin}/groups/${groupId}/posts/${postId}/`;
        }

        parsed.searchParams.delete("comment_id");
        for (const key of Array.from(parsed.searchParams.keys())) {
            if (key.startsWith("__")) parsed.searchParams.delete(key);
        }
        return parsed.href;
    } catch {
        return url;
    }
}

export async function scanFacebookGroupPosts(page: Page, options: FacebookGroupScanOptions = {}) {
    await page.evaluateOnNewDocument(() => {
        (window as any).__name = (target: any) => target;
    });
    await page.evaluate(() => {
        (window as any).__name = (target: any) => target;
    }).catch(() => {});

    const maxPosts = bounded(options.max_posts, 50, 1, 500);
    console.log(`[Crawler] scanFacebookGroupPosts Options:`, JSON.stringify(options, null, 2));
    const maxDurationSeconds = bounded(options.max_duration_seconds, 3600, 5, 86400);
    const maxEmptyRounds = bounded(options.max_empty_scroll_rounds, 10, 1, 100);
    const scrollDelayMs = bounded(options.scroll_delay_ms, 1500, 100, 30000);
    const scrollStepRatio = boundedFloat(options.scroll_step_ratio, 0.8, 0.1, 3);
    const selectorStrategy = buildSelectorStrategy(options);
    console.log(`[Crawler] Selector Strategy:`, JSON.stringify(selectorStrategy, null, 2));
    const startedAt = Date.now();
    const deadlineAt = startedAt + maxDurationSeconds * 1000;
    const posts = new Map<string, FacebookPost>();
    let emptyRounds = 0;
    let duplicateCount = 0;
    let expansionClickCount = 0;
    let skippedUnverifiedCount = 0;
    let stopReason = "NO_NEW_POSTS";

    while (true) {
        if (Date.now() >= deadlineAt) {
            stopReason = "MAX_DURATION";
            break;
        }

        const inaccessible = await page.evaluate((strategy) => {
            const text = (document.body?.innerText || "").toLowerCase();
            return strategy.inaccessibleTexts.some(item => text.includes(item.toLowerCase()));
        }, selectorStrategy);
        if (inaccessible) throw new Error("GROUP_INACCESSIBLE_OR_SESSION_EXPIRED");

        const expandedThisRound = await expandVisiblePostContent(page, selectorStrategy);
        expansionClickCount += expandedThisRound;
        if (expandedThisRound > 0) {
            await new Promise(resolve => setTimeout(resolve, 300));
        }

        try {
            const handles = await page.$$('a[href*="__cft__"]:not([data-hovered="true"])');
            for (const handle of handles) {
                try {
                    await handle.evaluate(el => el.setAttribute("data-hovered", "true"));
                    const href = await handle.evaluate(el => (el as HTMLAnchorElement).href);
                    if (!/\/posts\/|\/permalink\/|story_fbid=|[?&]set=gm\./.test(href)) {
                        await handle.hover();
                        await new Promise(resolve => setTimeout(resolve, 100));
                    }
                } catch (e) {}
                handle.dispose().catch(() => {});
            }
            await new Promise(resolve => setTimeout(resolve, 150));
        } catch (e) {}

        const parsed = await page.evaluate((strategy) => {
            const queryAll = (root: ParentNode, selectors: string[]) => {
                const result: Element[] = [];
                for (const selector of selectors) {
                    try {
                        result.push(...Array.from(root.querySelectorAll(selector)));
                    } catch (e) {}
                }
                return Array.from(new Set(result));
            };
            const queryFirst = (root: ParentNode, selectors: string[]) => {
                for (const selector of selectors) {
                    try {
                        const found = root.querySelector(selector);
                        if (found) return found;
                    } catch (e) {}
                }
                return null;
            };
            const absolute = (href: string | null) => href ? new URL(href, location.href).href : null;
            const groupPath = location.pathname;
            const normalizeText = (value: string | null | undefined) => (value || "")
                .replace(/\s+/g, " ")
                .trim()
                .toLowerCase();
            const isTruncatedContent = (value: string | null | undefined) => {
                const normalized = normalizeText(value);
                if (/(…|\.\.\.)?(\s*(xem\s+th\S*m|see\s+more))+$/.test(normalized)) return true;
                return strategy.expandButtonTexts.some(item => {
                    const marker = normalizeText(item);
                    return normalized.endsWith(marker) && normalized.includes("…");
                });
            };

            const getVisibleText = (root: Element) => {
                let text = "";
                const stack: any[] = [root];
                while (stack.length > 0) {
                    const node = stack.pop();
                    if (!node) continue;
                    if (node.nodeType === 3) {
                        text += node.textContent;
                    } else if (node.nodeType === 1) {
                        const el = node as Element;
                        const style = window.getComputedStyle(el);
                        if (style.display === "none" || style.visibility === "hidden") continue;
                        if (style.position === "absolute" && style.top !== "0px" && style.top !== "auto") continue;
                        for (let i = el.childNodes.length - 1; i >= 0; i--) stack.push(el.childNodes[i]);
                    }
                }

                const spans = Array.from(root.querySelectorAll("*")).filter(el => el.children.length === 0);
                if (spans.length > 0) {
                    const filteredSpans = spans.filter(el => {
                        const style = window.getComputedStyle(el);
                        if (style.display === "none" || style.visibility === "hidden") return false;
                        if (style.position === "absolute" && style.top !== "0px" && style.top !== "auto") return false;
                        return true;
                    });
                    if (filteredSpans.length > 0) {
                        filteredSpans.sort((a, b) => {
                            const orderA = parseInt(window.getComputedStyle(a).order, 10) || 0;
                            const orderB = parseInt(window.getComputedStyle(b).order, 10) || 0;
                            return orderA - orderB;
                        });
                        return filteredSpans.map(el => el.textContent).join("").trim();
                    }
                }
                return text.trim();
            };

            const parseRelativeTime = (text: string | null): string | null => {
                if (!text) return null;
                const str = text.toLowerCase().trim();
                if (!str) return null;
                
                const formatSQL = (d: Date) => {
                    const pad = (n: number) => n.toString().padStart(2, '0');
                    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
                };
                
                const now = new Date();
                if (str === "vừa xong" || str === "just now" || str.includes("vừa xong")) {
                    return formatSQL(now);
                }
                const matchMins = str.match(/(\d+)\s*(phút|m|min)/);
                if (matchMins) {
                    return formatSQL(new Date(now.getTime() - parseInt(matchMins[1], 10) * 60000));
                }
                const matchHours = str.match(/(\d+)\s*(giờ|h|hrs|hour)/);
                if (matchHours) {
                    return formatSQL(new Date(now.getTime() - parseInt(matchHours[1], 10) * 3600000));
                }
                const matchDays = str.match(/(\d+)\s*(ngày|d|days)/);
                if (matchDays) {
                    return formatSQL(new Date(now.getTime() - parseInt(matchDays[1], 10) * 86400000));
                }
                const matchWeeks = str.match(/(\d+)\s*(tuần|w|weeks)/);
                if (matchWeeks) {
                    return formatSQL(new Date(now.getTime() - parseInt(matchWeeks[1], 10) * 604800000));
                }
                const matchMonths = str.match(/(\d+)\s*(tháng|mo|months)/);
                if (matchMonths) {
                    return formatSQL(new Date(now.getTime() - parseInt(matchMonths[1], 10) * 2592000000));
                }
                const matchYears = str.match(/(\d+)\s*(năm|y|years)/);
                if (matchYears) {
                    return formatSQL(new Date(now.getTime() - parseInt(matchYears[1], 10) * 31536000000));
                }
                
                const matchDate = str.match(/(\d{1,2})\s*tháng\s*(\d{1,2})/);
                if (matchDate) {
                    const day = parseInt(matchDate[1], 10);
                    const month = parseInt(matchDate[2], 10) - 1;
                    const result = new Date(now.getFullYear(), month, day);
                    if (result > now) result.setFullYear(result.getFullYear() - 1);
                    return formatSQL(result);
                }
                
                return null;
            };

            const postMarkers = queryAll(document, strategy.postMarkers);
            const articleContainers = new Set<Element>();
            for (const marker of postMarkers) {
                let current = marker;
                let depth = 0;
                while (current && current.parentElement && current.parentElement.getAttribute("role") !== "feed" && depth < strategy.containerParentDepth) {
                    current = current.parentElement;
                    depth++;
                }
                if (current && current.parentElement && current.parentElement.getAttribute("role") === "feed") {
                    articleContainers.add(current);
                }
            }

            const articles = Array.from(new Set([
                ...Array.from(articleContainers),
                ...queryAll(document, strategy.articleSelectors)
            ]));
            return articles.map(article => {
                const belongsToNestedArticle = (element: Element) => {
                    const closestArticle = element.closest("[role='article']");
                    return closestArticle !== null && closestArticle !== article;
                };
                const links = Array.from(article.querySelectorAll<HTMLAnchorElement>("a[href]"));
                const postLinks = links.filter(link => /\/posts\/|\/permalink\/|story_fbid=|[?&]set=gm\./.test(link.href));
                const postLink = postLinks.find(link => !new URL(link.href, location.href).searchParams.has("comment_id")) || postLinks[0];

                const authorEl = queryFirst(article, strategy.authorSelectors);
                const authorLink = authorEl as HTMLAnchorElement || links.find(link => {
                    const href = link.href || "";
                    const text = link.textContent?.trim() || "";
                    if (!text) return false;
                    if (/\/posts\/|\/permalink\/|story_fbid=|fbid=/.test(href)) return false;
                    try {
                        const cleanHrefPath = new URL(href, location.href).pathname;
                        if (cleanHrefPath === groupPath || cleanHrefPath === groupPath + "discussion" || cleanHrefPath === groupPath + "discussion/") return false;
                    } catch (e) {
                        return false;
                    }
                    if (/^(just now|vừa xong|mins?|hours?|days?|weeks?|months?|\d+[hmds]|\d+\s+(giờ|phút|ngày|tuần|tháng)|[0-9/:]+)$/i.test(text)) return false;
                    if (/^[•·\s]+$/.test(text)) return false;
                    return true;
                });

                const contentElement = queryAll(article, strategy.contentSelectors)
                    .find(element => !belongsToNestedArticle(element)) as HTMLElement | undefined;
                if (!contentElement) return null;
                const resolvedAuthorLink = authorLink
                    && !belongsToNestedArticle(authorLink)
                    && Boolean(authorLink.compareDocumentPosition(contentElement) & Node.DOCUMENT_POSITION_FOLLOWING)
                    ? authorLink
                    : null;

                const tsLink = postLinks.find(link => !new URL(link.href, location.href).searchParams.has("comment_id")) || null;
                let contentText = contentElement?.innerText?.trim() || "";
                const isTruncated = isTruncatedContent(contentText);
                if (isTruncated) {
                    contentText = contentText.replace(/(…|\.\.\.)?\s*(xem\s+thêm|see\s+more)$/i, "").trim();
                }
                contentText = contentText.replace(/\s*(?:\u2026|\.{3}|[\u00c2-\uffff]{1,8})?\s*(?:xem\s+th\S*m|see\s+more)\s*$/i, "").trim();
                const rawTsText = tsLink ? (tsLink.getAttribute("aria-label") || getVisibleText(tsLink) || tsLink.innerText) : null;
                const parsedTs = parseRelativeTime(rawTsText);
                
                return {
                    post_url: absolute(postLink?.getAttribute("href") || null),
                    author_name: resolvedAuthorLink?.textContent?.trim() || null,
                    author_profile_url: absolute(resolvedAuthorLink?.getAttribute("href") || null),
                    content: contentText || null,
                    content_truncated: isTruncated,
                    posted_at: parsedTs || rawTsText
                };
            }).filter(Boolean);
        }, selectorStrategy);

        let newCount = 0;
        for (const post of parsed) {
            const normalizedPostUrl = normalizeFacebookPostUrl(post.post_url);
            const postId = extractFacebookPostId(normalizedPostUrl);
            
            console.log(`[Scanner-Node] ID=${postId} | posted_at=${post.posted_at} | content="${post.content?.substring(0, 30)}..."`);
            
            if (!normalizedPostUrl || !postId || !post.content?.trim()) {
                skippedUnverifiedCount++;
                continue;
            }
            if (posts.has(postId)) {
                duplicateCount++;
                continue;
            }
            const phone = post.content?.match(/(?:\+84|0)(?:[\s.-]*\d){9,10}/)?.[0]?.replace(/[^\d+]/g, "") || null;
            posts.set(postId, {...post, post_url: normalizedPostUrl, phone, facebook_post_id: postId});
            newCount++;
            if (posts.size >= maxPosts) {
                stopReason = "MAX_POSTS";
                break;
            }
        }
        if (posts.size >= maxPosts) break;

        emptyRounds = newCount === 0 ? emptyRounds + 1 : 0;
        if (emptyRounds >= maxEmptyRounds) {
            stopReason = "NO_NEW_POSTS";
            break;
        }
        await page.evaluate((ratio) => {
            window.scrollBy({top: Math.max(window.innerHeight * ratio, 200), behavior: "smooth"});
        }, scrollStepRatio);
        const remainingMs = Math.max(0, deadlineAt - Date.now());
        if (remainingMs <= 0) {
            stopReason = "MAX_DURATION";
            break;
        }
        await new Promise(resolve => setTimeout(resolve, Math.min(scrollDelayMs + Math.floor(Math.random() * 250), remainingMs)));
    }

    const finishedAt = Date.now();
    return {
        stop_reason: stopReason,
        max_duration_seconds: maxDurationSeconds,
        max_empty_scroll_rounds: maxEmptyRounds,
        scroll_delay_ms: scrollDelayMs,
        scroll_step_ratio: scrollStepRatio,
        selector_strategy: selectorStrategy,
        collected_count: posts.size,
        unique_count: posts.size,
        duplicate_count: duplicateCount,
        skipped_unverified_count: skippedUnverifiedCount,
        expansion_click_count: expansionClickCount,
        truncated_content_count: Array.from(posts.values()).filter(post => post.content_truncated).length,
        started_at: new Date(startedAt).toISOString(),
        finished_at: new Date(finishedAt).toISOString(),
        duration_ms: finishedAt - startedAt,
        posts: Array.from(posts.values())
    };
}

async function expandVisiblePostContent(page: Page, selectorStrategy: FacebookSelectorStrategy): Promise<number> {
    const targets = await page.evaluate((strategy) => {
        const queryAll = (root: ParentNode, selectors: string[]) => {
            const result: Element[] = [];
            for (const selector of selectors) {
                try {
                    result.push(...Array.from(root.querySelectorAll(selector)));
                } catch (e) {}
            }
            return Array.from(new Set(result));
        };
        const normalizeText = (value: string | null | undefined) => (value || "")
            .replace(/\u2026/g, "...")
            .replace(/\s+/g, " ")
            .trim()
            .toLowerCase();
        const isExpandText = (value: string | null | undefined) => {
            const normalized = normalizeText(value).replace(/^(\.\.\.|[\u00c2-\uffff]{1,8})\s*/, "");
            if (/^(xem\s+th\S*m|see\s+more)$/.test(normalized)) return true;
            return strategy.expandButtonTexts.some(item => normalized === normalizeText(item));
        };
        const isTruncatedContent = (value: string | null | undefined) => {
            const normalized = normalizeText(value);
            return /(?:\.\.\.|[\u00c2-\uffff]{1,8})?\s*(xem\s+th\S*m|see\s+more)$/.test(normalized);
        };
        const isVisible = (element: HTMLElement) => {
            const style = window.getComputedStyle(element);
            const rect = element.getBoundingClientRect();
            return style.display !== "none"
                && style.visibility !== "hidden"
                && rect.width > 0
                && rect.height > 0;
        };
        const isInsideOrAfterContent = (contentElement: HTMLElement, control: HTMLElement) => {
            if (contentElement.contains(control)) return true;
            return Boolean(contentElement.compareDocumentPosition(control) & Node.DOCUMENT_POSITION_FOLLOWING);
        };
        const belongsToNestedArticle = (article: Element, element: Element) => {
            if (article.getAttribute("role") !== "article") return false;
            const closestArticle = element.closest("[role='article']");
            return closestArticle !== null && closestArticle !== article;
        };

        const postMarkers = queryAll(document, strategy.postMarkers);
        const articleContainers = new Set<Element>();
        for (const marker of postMarkers) {
            let current = marker;
            let depth = 0;
            while (current && current.parentElement && current.parentElement.getAttribute("role") !== "feed" && depth < strategy.containerParentDepth) {
                current = current.parentElement;
                depth++;
            }
            if (current && current.parentElement && current.parentElement.getAttribute("role") === "feed") {
                articleContainers.add(current);
            }
        }

        const articles = Array.from(new Set([
            ...Array.from(articleContainers),
            ...queryAll(document, strategy.articleSelectors)
        ]));
        const found: { id: string; beforeText: string }[] = [];
        let index = 0;

        for (const article of articles) {
            const contentElement = queryAll(article, strategy.contentSelectors)
                .find(element => !belongsToNestedArticle(article, element)) as HTMLElement | undefined;
            if (!contentElement) continue;
            const beforeText = contentElement.innerText || contentElement.textContent || "";
            if (!isTruncatedContent(beforeText)) continue;

            const controls = queryAll(article, strategy.expandControlSelectors) as HTMLElement[];
            let expandControl = controls.find(control =>
                isVisible(control)
                && isExpandText(control.innerText || control.textContent || control.getAttribute("aria-label") || control.getAttribute("title"))
                && isInsideOrAfterContent(contentElement, control)
            );
            if (!expandControl) {
                const textElements = Array.from(article.querySelectorAll<HTMLElement>("span, div, a, button, [role='button'], [aria-label], [title]"))
                    .filter(element => element.children.length === 0);
                const textElement = textElements.find(element =>
                    isVisible(element)
                    && isExpandText(element.innerText || element.textContent || element.getAttribute("aria-label") || element.getAttribute("title"))
                    && isInsideOrAfterContent(contentElement, element)
                );
                expandControl = textElement?.closest<HTMLElement>("button,[role='button'],a,[tabindex]") || textElement;
            }
            if (!expandControl) continue;

            const id = `ez-expand-${Date.now()}-${index++}`;
            expandControl.setAttribute("data-ez-expand-id", id);
            contentElement.setAttribute("data-ez-expand-content-id", id);
            found.push({ id, beforeText });
        }

        return found;
    }, selectorStrategy).catch(() => []);

    let attemptedClicks = 0;
    for (const target of targets) {
        const point = await page.evaluate((id) => {
            const control = document.querySelector<HTMLElement>(`[data-ez-expand-id="${id}"]`);
            if (!control) return null;
            const initialRect = control.getBoundingClientRect();
            // If the button is already scrolled past (far above the viewport), skip it so we don't scroll back up!
            if (initialRect.top < -window.innerHeight) return null;
            
            control.scrollIntoView({ block: "center", inline: "nearest" });
            const rect = control.getBoundingClientRect();
            if (rect.width <= 0 || rect.height <= 0) return null;
            return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
        }, target.id).catch(() => null);
        if (!point) continue;
        await page.mouse.click(point.x, point.y).catch(() => {});
        attemptedClicks++;
        await new Promise(resolve => setTimeout(resolve, 120));
    }

    if (attemptedClicks > 0) {
        await new Promise(resolve => setTimeout(resolve, 1000));
        return attemptedClicks;
    }

    return 0;
}

function bounded(value: number | undefined, fallback: number, min: number, max: number): number {
    const result = Number.isFinite(Number(value)) ? Number(value) : fallback;
    return Math.min(max, Math.max(min, result));
}

function boundedFloat(value: number | undefined, fallback: number, min: number, max: number): number {
    const result = Number.isFinite(Number(value)) ? Number(value) : fallback;
    return Math.min(max, Math.max(min, result));
}

function buildSelectorStrategy(options: FacebookGroupScanOptions): FacebookSelectorStrategy {
    return {
        postMarkers: stringList(options.post_markers, []),
        articleSelectors: stringList(options.article_selectors, []),
        authorSelectors: stringList(options.author_selectors, []),
        contentSelectors: stringList(options.content_selectors, []),
        expandControlSelectors: stringList(options.expand_control_selectors, []),
        expandButtonTexts: stringList(options.expand_button_texts, []).map(item => item.toLowerCase()),
        inaccessibleTexts: stringList(options.inaccessible_texts, []),
        containerParentDepth: bounded(options.container_parent_depth, 30, 1, 100)
    };
}

function stringList(value: unknown, fallback: string[]): string[] {
    if (!Array.isArray(value)) return fallback;
    const result = value.map(item => String(item || "").trim()).filter(Boolean);
    return result.length > 0 ? result : fallback;
}
