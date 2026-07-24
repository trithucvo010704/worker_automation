import assert from "node:assert/strict";
import test from "node:test";
import {extractFacebookCommentId, scanFacebookPostComments} from "./facebook-comment-scanner.js";

test("extractFacebookCommentId reads root and nested Facebook comment URLs", () => {
    assert.equal(extractFacebookCommentId("https://www.facebook.com/groups/1/posts/2/?comment_id=3"), "3");
    assert.equal(extractFacebookCommentId("https://www.facebook.com/groups/1/posts/2/?comment_id=3&reply_comment_id=4"), "4");
    assert.equal(extractFacebookCommentId("https://www.facebook.com/groups/1/posts/2/"), null);
});

test("scanFacebookPostComments installs the esbuild __name shim before scanning", async () => {
    const calls: string[] = [];
    let evaluateCall = 0;
    const fakePage = {
        evaluateOnNewDocument: async () => { calls.push("evaluateOnNewDocument"); },
        $$: async () => { calls.push("findExpansionControls"); return []; },
        evaluate: async (_callback: unknown, limit?: number) => {
            evaluateCall += 1;
            if (evaluateCall === 1) {
                calls.push("evaluateShim");
                return undefined;
            }
            calls.push(`evaluateScanner:${limit}`);
            return {comments: [], diagnostics: {
                article_count: 1,
                semantic_comment_root_count: 0,
                body_anchor_count: 0,
                body_auto_text_count: 0,
                reply_action_count: 0,
                like_action_count: 0,
                global_comment_link_count: 0,
                comment_link_count: 0,
                visible_comment_link_count: 0
            }};
        },
        waitForSelector: async () => { calls.push("waitForSelector"); }
    };

    const result = await scanFacebookPostComments(fakePage as any, {max_comments: 25});

    assert.deepEqual(calls, [
        "evaluateOnNewDocument",
        "evaluateShim",
        "waitForSelector",
        "findExpansionControls",
        "evaluateScanner:25"
    ]);
    assert.deepEqual(result, {
        collected_count: 0,
        comments: [],
        diagnostics: {
            article_count: 1,
            semantic_comment_root_count: 0,
            body_anchor_count: 0,
            body_auto_text_count: 0,
            reply_action_count: 0,
            like_action_count: 0,
            global_comment_link_count: 0,
            comment_link_count: 0,
            visible_comment_link_count: 0,
            expanded_control_count: 0
        }
    });
});
