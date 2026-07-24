import assert from "node:assert/strict";
import test from "node:test";
import {replyFacebookComment, verifyFacebookCommentReply} from "./facebook-comment-reply.js";

test("replyFacebookComment targets exact comment and confirms submitted reply", async () => {
    const calls: string[] = [];
    let evaluateCall = 0;
    const page = {
        evaluate: async (_callback: unknown, value: unknown) => {
            evaluateCall += 1;
            calls.push(`evaluate:${evaluateCall}:${String(value)}`);
            if (evaluateCall === 1) return {x: 10, y: 20, rootTop: 100, rootBottom: 200};
            if (evaluateCall === 2) return {x: 30, y: 40, rootTop: 100, rootBottom: 200};
            return "reply-456";
        },
        mouse: {click: async (x: number, y: number) => calls.push(`click:${x}:${y}`)},
        keyboard: {
            sendCharacter: async (text: string) => calls.push(`text:${text}`),
            press: async (key: string) => calls.push(`key:${key}`)
        }
    };

    const result = await replyFacebookComment(page, {
        comment_id: "comment-123",
        text: "Cảm ơn bạn\nHẹn gặp lại",
        timeout: 5
    });

    assert.deepEqual(result, {
        comment_id: "comment-123",
        reply_comment_id: "reply-456",
        submitted: true
    });
    assert.deepEqual(calls, [
        "evaluate:1:comment-123",
        "click:10:20",
        "evaluate:2:[object Object]",
        "click:30:40",
        "text:Cảm ơn bạn",
        "key:Shift+Enter",
        "text:Hẹn gặp lại",
        "key:Enter",
        "evaluate:3:[object Object]"
    ]);
});

test("verifyFacebookCommentReply returns the provider reply id without posting again", async () => {
    let evaluateCall = 0;
    const page = {
        evaluate: async () => {
            evaluateCall += 1;
            return evaluateCall === 1 ? true : "reply-456";
        }
    };

    const result = await verifyFacebookCommentReply(page, {
        comment_id: "comment-123",
        text: "Cảm ơn bạn",
        timeout: 5
    });

    assert.deepEqual(result, {
        comment_id: "comment-123",
        reply_comment_id: "reply-456",
        submitted: true
    });
    assert.equal(evaluateCall, 2);
});

test("replyFacebookComment rejects missing provider comment identity", async () => {
    await assert.rejects(
        () => replyFacebookComment({}, {comment_id: "", text: "Xin chào"}),
        /FACEBOOK_COMMENT_ID_INVALID/
    );
});
