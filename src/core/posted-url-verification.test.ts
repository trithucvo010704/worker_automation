import assert from "node:assert/strict";
import test from "node:test";

import {
    facebookPostVerificationNeedle,
    looksLikeFacebookPostUrl,
    selectNewFacebookPostUrl
} from "./worker.js";

test("selectNewFacebookPostUrl returns only a permalink introduced after submit", () => {
    const oldPost = "https://www.facebook.com/groups/vtt/posts/100/";
    const freshPost = "https://www.facebook.com/groups/vtt/posts/101/?ref=share";

    assert.equal(selectNewFacebookPostUrl({
        currentUrl: "https://www.facebook.com/groups/vtt/",
        hrefs: [oldPost, freshPost],
        baselineUrls: [oldPost],
        targetUrl: "https://www.facebook.com/groups/vtt/"
    }), "https://www.facebook.com/groups/vtt/posts/101/");
});

test("selectNewFacebookPostUrl fails closed when DOM contains only an old feed post", () => {
    const oldPost = "https://www.facebook.com/groups/vtt/posts/100/";

    assert.equal(selectNewFacebookPostUrl({
        currentUrl: "https://www.facebook.com/groups/vtt/",
        hrefs: [oldPost],
        baselineUrls: [oldPost],
        targetUrl: "https://www.facebook.com/groups/vtt/"
    }), "https://www.facebook.com/groups/vtt/");
});

test("selectNewFacebookPostUrl accepts a newly navigated permalink but rejects a baseline permalink", () => {
    const oldPost = "https://www.facebook.com/groups/vtt/posts/100/";
    const freshPost = "https://www.facebook.com/groups/vtt/posts/101/";
    const targetUrl = "https://www.facebook.com/groups/vtt/";

    assert.equal(selectNewFacebookPostUrl({
        currentUrl: freshPost,
        hrefs: [],
        baselineUrls: [oldPost],
        targetUrl
    }), freshPost);
    assert.equal(selectNewFacebookPostUrl({
        currentUrl: oldPost,
        hrefs: [],
        baselineUrls: [oldPost],
        targetUrl
    }), targetUrl);
});

test("selectNewFacebookPostUrl does not take a post from another group", () => {
    assert.equal(selectNewFacebookPostUrl({
        currentUrl: "https://www.facebook.com/groups/vtt/",
        hrefs: ["https://www.facebook.com/groups/other/posts/999/"],
        baselineUrls: [],
        targetUrl: "https://www.facebook.com/groups/vtt/"
    }), "https://www.facebook.com/groups/vtt/");
});

test("a Facebook Group landing URL is not accepted as a verified submitted post", () => {
    assert.equal(looksLikeFacebookPostUrl("https://www.facebook.com/groups/vtt/"), false);
    assert.equal(looksLikeFacebookPostUrl("https://www.facebook.com/groups/vtt/posts/101/"), true);
});

test("verification needle survives Facebook hiding punctuation and underscores in rendered text", () => {
    const content = "[E2E_NO_URL_20260727_01] TEMPORARY E2E POST - DELETE AFTER VERIFICATION.";
    const rendered = "[E2ENOURL2026072701] TEMPORARY E2E POST - DELETE AFTER VERIFICATION.";
    assert.ok(
        facebookPostVerificationNeedle(rendered)
            .includes(facebookPostVerificationNeedle(content).slice(0, 20))
    );
});
