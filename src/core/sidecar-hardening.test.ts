import test from "node:test";
import assert from "node:assert/strict";
import type {AddressInfo} from "node:net";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

process.env.WORKER_LOCAL_TOKEN = "test-local-token";
process.env.WORKER_BACKEND_ALLOWLIST = "http://localhost:8080,https://api.votrithuc.click";
process.env.WORKER_CONFIG_PATH = path.join(os.tmpdir(), `vtt-worker-missing-config-${process.pid}.json`);
const operatorQueuePath = path.join(os.tmpdir(), `vtt-worker-operator-${process.pid}.json`);
process.env.WORKER_CALLBACK_QUEUE_PATH = operatorQueuePath;
delete process.env.WORKER_HOST;

const {
    app,
    assertSafeFlow,
    isCorsOriginAllowed,
    validateBackendUrl,
    WORKER_HTTP_HOST
} = require("./http-server.js");
const {AgentWorker, calculateReconnectDelay} = require("./worker.js");
const {redactDomClone, shouldRedactAttribute} = require("../shared/dom-redaction.js");

function cleanupOperatorQueue() {
    for (const candidate of [
        operatorQueuePath,
        `${operatorQueuePath}.tmp`,
        `${operatorQueuePath}.dead-letter.json`,
        `${operatorQueuePath}.dead-letter.json.tmp`
    ]) {
        if (fs.existsSync(candidate)) fs.unlinkSync(candidate);
    }
}

function operatorDeadLetter(id: string, jobId: string, secret: string) {
    return {
        id,
        kind: "fail",
        pathname: `/api/worker/jobs/${jobId}/fail`,
        payload: {
            message: secret,
            screenshotBase64: `image-${secret}`,
            domTree: `<div>${secret}</div>`
        },
        enqueuedAt: "2026-07-27T00:00:00.000Z",
        attempts: 5,
        lastError: `HTTP 400 | ${secret}`,
        deadLetteredAt: "2026-07-27T00:01:00.000Z",
        deadLetterReason: `PERMANENT:HTTP 400 | ${secret}`
    };
}

async function requestConnectWorkerWith(
    refreshProfileStatus: () => Promise<void>
): Promise<{response: Response; payload: any}> {
    const originalRunInBackground = AgentWorker.runInBackGround;
    const originalRefreshProfileStatus = AgentWorker.refreshProfileStatus;
    AgentWorker.runInBackGround = () => ({});
    AgentWorker.refreshProfileStatus = refreshProfileStatus;
    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>(resolve => server.once("listening", resolve));
    const {port} = server.address() as AddressInfo;
    try {
        const response = await fetch(`http://127.0.0.1:${port}/connect-worker`, {
            method: "POST",
            headers: {"content-type": "application/json"},
            body: "{}"
        });
        return {response, payload: await response.json()};
    } finally {
        server.close();
        AgentWorker.runInBackGround = originalRunInBackground;
        AgentWorker.refreshProfileStatus = originalRefreshProfileStatus;
    }
}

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
        assert.equal(payload.code, "WORKER_NOT_PAIRED");
        assert.match(payload.message, /Worker chưa được pair/);
        assert.match(payload.message, /pairing code trên HRM/);
        assert.doesNotMatch(payload.message, /Request failed|status code|axios/i);
    } finally {
        server.close();
    }
});

test("L-44: connect-worker translates backend 401 without leaking HTTP library details or token", async () => {
    const originalConsoleError = console.error;
    const logs: string[] = [];
    console.error = (...values: any[]) => logs.push(values.map(String).join(" "));
    try {
        const {response, payload} = await requestConnectWorkerWith(async () => {
            throw new Error(
                "WORKER_CALLBACK_FAILED:/api/worker/profile-status:"
                + "HTTP 401 | Request failed with status code 401 | Authorization: Bearer worker-secret-token"
                + ' | {"workerToken":"json-secret-token"}'
            );
        });
        const serialized = JSON.stringify(payload);
        const serverLog = logs.join("\n");

        assert.equal(response.status, 401);
        assert.equal(payload.status, 0);
        assert.equal(payload.code, "WORKER_TOKEN_INVALID");
        assert.match(payload.message, /Token Worker không hợp lệ/);
        assert.match(payload.message, /ghép lại thiết bị/);
        assert.doesNotMatch(serialized, /Request failed|status code|axios|worker-secret-token/i);
        assert.match(serverLog, /WORKER_TOKEN_INVALID/);
        assert.doesNotMatch(serverLog, /worker-secret-token|json-secret-token/);
    } finally {
        console.error = originalConsoleError;
    }
});

test("L-44: connect-worker translates connection refused into an actionable stable error", async () => {
    const {response, payload} = await requestConnectWorkerWith(async () => {
        const error: any = new Error("connect ECONNREFUSED 127.0.0.1:8080");
        error.code = "ECONNREFUSED";
        throw error;
    });

    assert.equal(response.status, 503);
    assert.equal(payload.code, "WORKER_BACKEND_UNAVAILABLE");
    assert.match(payload.message, /Không thể kết nối tới Backend/);
    assert.match(payload.message, /Backend đang chạy/);
    assert.doesNotMatch(JSON.stringify(payload), /ECONNREFUSED|127\.0\.0\.1|axios/i);
});

test("L-44: connect-worker translates timeout into an actionable stable error", async () => {
    const {response, payload} = await requestConnectWorkerWith(async () => {
        const error: any = new Error("timeout of 30000ms exceeded");
        error.code = "ECONNABORTED";
        throw error;
    });

    assert.equal(response.status, 504);
    assert.equal(payload.code, "WORKER_BACKEND_TIMEOUT");
    assert.match(payload.message, /Backend phản hồi quá lâu/);
    assert.doesNotMatch(JSON.stringify(payload), /ECONNABORTED|30000ms|axios/i);
});

test("L-44: connect-worker preserves the existing success response", async () => {
    const {response, payload} = await requestConnectWorkerWith(async () => undefined);

    assert.equal(response.status, 200);
    assert.equal(payload.status, 1);
    assert.equal(payload.message, "Worker backend connection started");
});

test("N-68: operator callbacks endpoint fails closed when local token is unset", async () => {
    const previousToken = process.env.WORKER_LOCAL_TOKEN;
    delete process.env.WORKER_LOCAL_TOKEN;
    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>(resolve => server.once("listening", resolve));
    const {port} = server.address() as AddressInfo;
    try {
        const response = await fetch(`http://127.0.0.1:${port}/operator/callbacks`);
        assert.equal(response.status, 403);
    } finally {
        process.env.WORKER_LOCAL_TOKEN = previousToken;
        server.close();
    }
});

test("N-68: operator callbacks endpoint rejects a wrong local token", async () => {
    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>(resolve => server.once("listening", resolve));
    const {port} = server.address() as AddressInfo;
    try {
        const response = await fetch(`http://127.0.0.1:${port}/operator/callbacks`, {
            headers: {"x-worker-local-token": "wrong-token"}
        });
        assert.equal(response.status, 401);
    } finally {
        server.close();
    }
});

test("N-68: authorized operator GET returns sanitized dead-letter metadata", async () => {
    cleanupOperatorQueue();
    fs.writeFileSync(`${operatorQueuePath}.dead-letter.json`, JSON.stringify([
        operatorDeadLetter("cb-http-safe", "job-http-safe", "must-not-leak")
    ]), "utf8");
    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>(resolve => server.once("listening", resolve));
    const {port} = server.address() as AddressInfo;
    try {
        const response = await fetch(`http://127.0.0.1:${port}/operator/callbacks`, {
            headers: {"x-worker-local-token": "test-local-token"}
        });
        const body = await response.json();
        const serialized = JSON.stringify(body);

        assert.equal(response.status, 200);
        assert.equal(body.data.deadLetterCount, 1);
        assert.equal(body.data.deadLetters[0].id, "cb-http-safe");
        assert.equal(body.data.deadLetters[0].jobId, "job-http-safe");
        assert.equal(body.data.deadLetters[0].reasonCode, "PERMANENT");
        assert.doesNotMatch(serialized, /payload|lastError|must-not-leak|screenshotBase64|domTree/);
    } finally {
        server.close();
    }
});

test("N-68: recover endpoint requires explicit confirmation and bounded ids", async () => {
    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>(resolve => server.once("listening", resolve));
    const {port} = server.address() as AddressInfo;
    try {
        const headers = {
            "content-type": "application/json",
            "x-worker-local-token": "test-local-token"
        };
        const missingConfirm = await fetch(
            `http://127.0.0.1:${port}/operator/callbacks/dead-letters/recover`,
            {method: "POST", headers, body: JSON.stringify({ids: ["cb-http-safe"]})}
        );
        const emptyIds = await fetch(
            `http://127.0.0.1:${port}/operator/callbacks/dead-letters/recover`,
            {method: "POST", headers, body: JSON.stringify({confirm: true, ids: []})}
        );

        assert.equal(missingConfirm.status, 400);
        assert.equal(emptyIds.status, 400);
        const deadLetters = JSON.parse(fs.readFileSync(`${operatorQueuePath}.dead-letter.json`, "utf8"));
        assert.deepEqual(deadLetters.map((entry: any) => entry.id), ["cb-http-safe"]);
    } finally {
        server.close();
    }
});

test("N-68: authorized recovery moves only selected ids and never flushes", async () => {
    cleanupOperatorQueue();
    fs.writeFileSync(`${operatorQueuePath}.dead-letter.json`, JSON.stringify([
        operatorDeadLetter("cb-http-selected", "job-selected", "selected-secret"),
        operatorDeadLetter("cb-http-kept", "job-kept", "kept-secret")
    ]), "utf8");
    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>(resolve => server.once("listening", resolve));
    const {port} = server.address() as AddressInfo;
    try {
        const response = await fetch(
            `http://127.0.0.1:${port}/operator/callbacks/dead-letters/recover`,
            {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    "x-worker-local-token": "test-local-token"
                },
                body: JSON.stringify({confirm: true, ids: ["cb-http-selected"]})
            }
        );
        const body = await response.json();
        const queue = JSON.parse(fs.readFileSync(operatorQueuePath, "utf8"));
        const deadLetters = JSON.parse(fs.readFileSync(`${operatorQueuePath}.dead-letter.json`, "utf8"));

        assert.equal(response.status, 200);
        assert.equal(body.data.recovered, 1);
        assert.equal(body.data.pendingCount, 1);
        assert.equal(body.data.deadLetterCount, 1);
        assert.deepEqual(queue.map((entry: any) => entry.id), ["cb-http-selected"]);
        assert.deepEqual(deadLetters.map((entry: any) => entry.id), ["cb-http-kept"]);
    } finally {
        server.close();
        cleanupOperatorQueue();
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
