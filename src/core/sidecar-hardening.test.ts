import test from "node:test";
import assert from "node:assert/strict";
import type {AddressInfo} from "node:net";
import * as os from "node:os";
import * as path from "node:path";

process.env.WORKER_LOCAL_TOKEN = "test-local-token";
process.env.WORKER_BACKEND_ALLOWLIST = "http://localhost:8080,https://api.votrithuc.click";
process.env.WORKER_CONFIG_PATH = path.join(os.tmpdir(), `vtt-worker-missing-config-${process.pid}.json`);
delete process.env.WORKER_HOST;

const {
    app,
    assertSafeFlow,
    isCorsOriginAllowed,
    validateBackendUrl,
    WORKER_HTTP_HOST
} = require("./http-server.js");
const {calculateReconnectDelay} = require("./worker.js");
const {redactDomClone, shouldRedactAttribute} = require("../shared/dom-redaction.js");

class FakeElement {
    private removed = false;

    constructor(
        private readonly tag: string,
        private readonly attrs: Record<string, string> = {},
        public textContent = "",
        private readonly children: FakeElement[] = []
    ) {
    }

    querySelectorAll(selector: string) {
        const selectors = selector.split(",").map(part => part.trim()).filter(Boolean);
        const descendants = this.children.flatMap(child => [child, ...child.querySelectorAll("*")]);
        if (selector === "*") {
            return descendants.filter(child => !child.removed);
        }
        return descendants.filter(child => !child.removed && selectors.includes(child.tag));
    }

    remove() {
        this.removed = true;
    }

    removeAttribute(name: string) {
        delete this.attrs[name];
    }

    getAttribute(name: string) {
        return this.attrs[name] ?? null;
    }

    setAttribute(name: string, value: string) {
        this.attrs[name] = value;
    }

    get outerHTML() {
        if (this.removed) {
            return "";
        }
        const attrs = Object.entries(this.attrs)
            .map(([key, value]) => ` ${key}="${value}"`)
            .join("");
        return `<${this.tag}${attrs}>${this.textContent}${this.children.map(child => child.outerHTML).join("")}</${this.tag}>`;
    }
}

function executeFlowBody(nodeName = "click") {
    return {
        flow: {
            normalized_flow: {
                startNodeId: "start",
                endNodeId: "end",
                nodes: {
                    start: {name: nodeName, value: {}, edges: ["end"]},
                    end: {name: "end", value: {}, edges: []}
                }
            }
        }
    };
}

test("HTTP sidecar defaults to loopback binding", () => {
    assert.equal(WORKER_HTTP_HOST, "127.0.0.1");
});

test("CORS allows local/dashboard origins and rejects unlisted origins", () => {
    assert.equal(isCorsOriginAllowed(undefined), true);
    assert.equal(isCorsOriginAllowed("http://localhost:3001"), true);
    assert.equal(isCorsOriginAllowed("https://hrm-dashboard-pi.vercel.app"), true);
    assert.equal(isCorsOriginAllowed("https://evil.example"), false);
});

test("backend URL allowlist accepts exact normalized origins only", () => {
    assert.doesNotThrow(() => validateBackendUrl("http://localhost:8080/"));
    assert.doesNotThrow(() => validateBackendUrl("https://api.votrithuc.click"));
    assert.throws(
        () => validateBackendUrl("http://localhost.evil.example:8080"),
        /Backend URL is not allowed/
    );
});

test("reconnect delay uses bounded exponential backoff with jitter", () => {
    assert.equal(calculateReconnectDelay(1, 0), 1000);
    assert.equal(calculateReconnectDelay(2, 0), 2000);
    assert.equal(calculateReconnectDelay(3, 0), 4000);
    assert.equal(calculateReconnectDelay(6, 0), 30000);
    assert.equal(calculateReconnectDelay(100, 0), 30000);
    assert.ok(calculateReconnectDelay(1, 0.999999) < 1250);
    assert.ok(calculateReconnectDelay(100, 0.999999) < 36000);
});

test("execute_script nodes are rejected before browser execution", () => {
    assert.throws(
        () => assertSafeFlow(executeFlowBody("execute_script").flow),
        /execute_script is disabled/
    );
});

test("empty flows are rejected before browser execution", () => {
    assert.throws(
        () => assertSafeFlow({
            normalized_flow: {
                startNodeId: "start",
                endNodeId: "end",
                nodes: {}
            }
        }),
        /nodes must not be empty/
    );
});

test("flows must have a first-edge path to end", () => {
    assert.throws(
        () => assertSafeFlow({
            normalized_flow: {
                startNodeId: "start",
                endNodeId: "end",
                nodes: {
                    start: {name: "sleep", value: {}, edges: ["middle"]},
                    middle: {name: "sleep", value: {}, edges: ["start"]},
                    end: {name: "end", value: {}, edges: []}
                }
            }
        }),
        /contains a loop/
    );
});

test("local token is required for execute-flow", async () => {
    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>(resolve => server.once("listening", resolve));
    const {port} = server.address() as AddressInfo;
    try {
        const response = await fetch(`http://127.0.0.1:${port}/execute-flow`, {
            method: "POST",
            headers: {"content-type": "application/json"},
            body: JSON.stringify(executeFlowBody())
        });
        const payload = await response.json();

        assert.equal(response.status, 401);
        assert.equal(payload.status, 0);
        assert.match(payload.message, /Not authenticated/);
    } finally {
        server.close();
    }
});

test("execute-flow rejects execute_script with a valid local token", async () => {
    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>(resolve => server.once("listening", resolve));
    const {port} = server.address() as AddressInfo;
    try {
        const response = await fetch(`http://127.0.0.1:${port}/execute-flow`, {
            method: "POST",
            headers: {
                "content-type": "application/json",
                "x-worker-local-token": "test-local-token"
            },
            body: JSON.stringify(executeFlowBody("execute_script"))
        });
        const payload = await response.json();

        assert.equal(response.status, 400);
        assert.equal(payload.status, 0);
        assert.match(payload.message, /execute_script is disabled/);
    } finally {
        server.close();
    }
});

test("pair-worker rejects backend URLs outside the allowlist before pairing", async () => {
    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>(resolve => server.once("listening", resolve));
    const {port} = server.address() as AddressInfo;
    try {
        const response = await fetch(`http://127.0.0.1:${port}/pair-worker`, {
            method: "POST",
            headers: {"content-type": "application/json"},
            body: JSON.stringify({backendUrl: "https://evil.example", code: "123456"})
        });
        const payload = await response.json();

        assert.equal(response.status, 400);
        assert.equal(payload.status, 0);
        assert.match(payload.message, /Backend URL is not allowed/);
    } finally {
        server.close();
    }
});

test("connect-worker returns an actionable Vietnamese error before pairing", async () => {
    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>(resolve => server.once("listening", resolve));
    const {port} = server.address() as AddressInfo;
    try {
        const response = await fetch(`http://127.0.0.1:${port}/connect-worker`, {
            method: "POST",
            headers: {"content-type": "application/json"},
            body: "{}"
        });
        const payload = await response.json();

        assert.equal(response.status, 400);
        assert.equal(payload.status, 0);
        assert.match(payload.message, /Worker chưa được pair/);
        assert.match(payload.message, /pairing code trên HRM/);
    } finally {
        server.close();
    }
});

test("DOM evidence redaction removes active content and sensitive values", () => {
    const root = new FakeElement("div", {}, "", [
        new FakeElement("script", {}, "alert('x')"),
        new FakeElement("input", {value: "person@example.com"}),
        new FakeElement("a", {href: "https://app.example/callback?code=secret-code"}, "login"),
        new FakeElement("div", {"data-token": "abc123"}, "token holder"),
        new FakeElement("img", {src: "https://cdn.example/photo.jpg"})
    ]);

    const html = redactDomClone(root as any);

    assert.equal(shouldRedactAttribute("data-token", "abc123"), true);
    assert.doesNotMatch(html, /<script/);
    assert.doesNotMatch(html, /person@example.com/);
    assert.match(html, /href="\[redacted\]"/);
    assert.match(html, /data-token="\[redacted\]"/);
    assert.match(html, /src="https:\/\/cdn\.example\/photo\.jpg"/);
});
