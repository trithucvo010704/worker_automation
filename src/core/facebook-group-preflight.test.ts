import assert from "node:assert/strict";
import test from "node:test";
import {preflightFacebookGroup} from "./facebook-group-preflight.js";

function page(url: string, state: any) {
    return {url: () => url, evaluate: async () => state} as any;
}

test("preflight reports ready only when the profile can access the composer", async () => {
    const result = await preflightFacebookGroup(page("https://www.facebook.com/groups/123", {
        loginRequired: false, inaccessible: false, hasJoin: false, hasJoined: true, hasComposer: true
    }));
    assert.equal(result.status, "READY");
    assert.equal(result.canPost, true);
    assert.equal(result.groupId, "123");
});

test("preflight distinguishes a profile that has not joined the group", async () => {
    const result = await preflightFacebookGroup(page("https://www.facebook.com/groups/123", {
        loginRequired: false, inaccessible: false, hasJoin: true, hasJoined: false, hasComposer: false
    }));
    assert.equal(result.status, "NOT_JOINED");
    assert.equal(result.joined, false);
    assert.equal(result.canPost, false);
});

test("preflight never reports permission when Facebook requires login", async () => {
    const result = await preflightFacebookGroup(page("https://www.facebook.com/login", {
        loginRequired: true, inaccessible: false, hasJoin: false, hasJoined: false, hasComposer: false
    }));
    assert.equal(result.status, "LOGIN_REQUIRED");
    assert.equal(result.loggedIn, false);
});
