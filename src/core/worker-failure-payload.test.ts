import assert from "node:assert/strict";
import test from "node:test";

import {buildWorkerFailurePayload, resolveFailureActionName} from "./worker.js";

test("L-20: explicit stable actionName comes from nodeError.value", () => {
    assert.equal(resolveFailureActionName({
        id: "custom-node",
        name: "enter_input",
        value: {actionName: "FB_TYPE_HOOK"}
    }), "FB_TYPE_HOOK");
});

test("L-20: legacy post-flow node ids map to stable action names", () => {
    assert.equal(resolveFailureActionName({id: "open_box", name: "open_facebook_post_box"}), "FB_OPEN_BOX");
    assert.equal(resolveFailureActionName({id: "type_hook", name: "enter_input"}), "FB_TYPE_HOOK");
    assert.equal(resolveFailureActionName({id: "paste_body", name: "clipboard_paste"}), "FB_PASTE_BODY");
    assert.equal(resolveFailureActionName({id: "click_post", name: "click_facebook_post_button"}), "FB_CLICK_POST");
});

test("L-20: unknown node never falls back to runtime nodeError.name", () => {
    assert.equal(resolveFailureActionName({id: "unknown", name: "FB_DANGEROUS_RUNTIME_NAME"}), undefined);
    assert.equal(resolveFailureActionName({
        id: "unknown",
        name: "enter_input",
        value: {actionName: "invalid action name"}
    }), undefined);
});

test("L-20: fail callback payload includes stable actionName and evidence fields", () => {
    const nodeError = {
        id: "click_post",
        name: "click_facebook_post_button",
        value: {actionName: "FB_CLICK_POST"}
    };
    const payload = buildWorkerFailurePayload({
        status: 0,
        message: "submit failed",
        screenshot: "base64",
        domTree: "<redacted>",
        node_error: nodeError
    });

    assert.deepEqual(payload, {
        message: "submit failed",
        screenshotBase64: "base64",
        domTree: "<redacted>",
        nodeId: "click_post",
        actionName: "FB_CLICK_POST",
        nodeError
    });
});
