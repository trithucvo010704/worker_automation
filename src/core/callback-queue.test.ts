import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const {
    calculateCallbackRetryDelay,
    classifyCallbackError,
    isRetryableCallbackError,
    WorkerCallbackDispatcher
} = require("./callback-queue.js");

const {assertFlowGraphSafe} = require("./flow-executor.js");

function tmpQueuePath(name: string) {
    return path.join(os.tmpdir(), `vtt-worker-cb-${process.pid}-${name}-${Math.random().toString(36).slice(2)}.json`);
}

function cleanupQueue(queuePath: string) {
    for (const candidate of [
        queuePath,
        `${queuePath}.tmp`,
        `${queuePath}.dead-letter.json`,
        `${queuePath}.dead-letter.json.tmp`
    ]) {
        if (fs.existsSync(candidate)) fs.unlinkSync(candidate);
    }
}

function httpError(status: number) {
    const error: any = new Error(`Request failed with status code ${status}`);
    error.response = {status};
    return error;
}

function networkError(code: string) {
    const error: any = new Error(code);
    error.code = code;
    return error;
}

const noSleep = async () => undefined;

// ---------------------------------------------------------------------------
// L-07 — phân biệt lỗi tạm thời và lỗi vĩnh viễn
// ---------------------------------------------------------------------------

test("L-07: 5xx, timeout và mất mạng là lỗi TẠM THỜI (được retry)", () => {
    for (const error of [httpError(500), httpError(502), httpError(503), httpError(504),
        httpError(408), httpError(429), networkError("ECONNREFUSED"), networkError("ETIMEDOUT"),
        networkError("ECONNABORTED"), networkError("ENOTFOUND")]) {
        assert.equal(classifyCallbackError(error), "TRANSIENT");
        assert.equal(isRetryableCallbackError(error), true);
    }
});

test("L-07: 4xx nghiệp vụ là lỗi VĨNH VIỄN — không retry inline", () => {
    for (const status of [400, 404, 409, 410, 422]) {
        assert.equal(classifyCallbackError(httpError(status)), "PERMANENT");
        assert.equal(isRetryableCallbackError(httpError(status)), false);
    }
    // 401/403 tách riêng: ghép lại thiết bị là gửi tiếp được nên vẫn giữ trong hàng đợi.
    assert.equal(classifyCallbackError(httpError(401)), "AUTH");
    assert.equal(classifyCallbackError(httpError(403)), "AUTH");
});

test("L-07: backoff luỹ thừa chặn trên 30s kèm jitter", () => {
    assert.equal(calculateCallbackRetryDelay(1, 0), 1000);
    assert.equal(calculateCallbackRetryDelay(2, 0), 2000);
    assert.equal(calculateCallbackRetryDelay(3, 0), 4000);
    assert.equal(calculateCallbackRetryDelay(6, 0), 30000);
    assert.equal(calculateCallbackRetryDelay(99, 0), 30000);
    assert.ok(calculateCallbackRetryDelay(1, 0.999999) < 1250);
});

// ---------------------------------------------------------------------------
// L-07 — retry và hàng đợi bền vững
// ---------------------------------------------------------------------------

test("L-07: callback lỗi tạm thời rồi thành công — không ghi hàng đợi", async () => {
    const queuePath = tmpQueuePath("transient");
    let calls = 0;
    const dispatcher = new WorkerCallbackDispatcher({
        queuePath,
        sleep: noSleep,
        random: () => 0,
        post: async () => {
            calls += 1;
            if (calls < 3) throw httpError(503);
        }
    });

    const result = await dispatcher.send("complete", "/api/worker/jobs/j1/complete", {message: "ok"});

    assert.equal(result.delivered, true);
    assert.equal(result.queued, false);
    assert.equal(result.attempts, 3);
    assert.equal(fs.existsSync(queuePath), false);
});

test("L-07: complete bị 400 không retry inline nhưng vẫn được giữ để chuyển dead-letter", async () => {
    const queuePath = tmpQueuePath("permanent");
    try {
        let calls = 0;
        const dispatcher = new WorkerCallbackDispatcher({
            queuePath,
            sleep: noSleep,
            random: () => 0,
            post: async () => {
                calls += 1;
                throw httpError(400);
            }
        });

        const result = await dispatcher.send("complete", "/api/worker/jobs/j-permanent/complete", {});

        assert.equal(calls, 1, "4xx không được retry inline");
        assert.equal(result.delivered, false);
        assert.equal(result.dropped, false);
        assert.equal(result.queued, true);
        assert.equal(fs.existsSync(queuePath), true);

        const flushed = await dispatcher.flush();
        assert.equal(flushed.dropped, 1);
        assert.equal(flushed.remaining, 0);
        assert.equal(fs.existsSync(`${queuePath}.dead-letter.json`), true);
    } finally {
        cleanupQueue(queuePath);
    }
});

test("L-07: backend chết lúc complete — kết quả job KHÔNG mất, kể cả khi worker restart", async () => {
    const queuePath = tmpQueuePath("durable");
    try {
        // Phiên 1: backend down hoàn toàn.
        const down = new WorkerCallbackDispatcher({
            queuePath,
            sleep: noSleep,
            random: () => 0,
            maxInlineAttempts: 3,
            post: async () => {
                throw networkError("ECONNREFUSED");
            }
        });
        const result = await down.send("complete", "/api/worker/jobs/j2/complete", {
            message: "Flow executed successfully",
            resultJson: "{\"posts\":3}"
        });
        assert.equal(result.delivered, false);
        assert.equal(result.queued, true);
        assert.equal(fs.existsSync(queuePath), true, "kết quả job phải nằm trên đĩa");

        // Phiên 2: worker khởi động lại (dispatcher hoàn toàn mới), backend đã lên.
        const received: any[] = [];
        const restarted = new WorkerCallbackDispatcher({
            queuePath,
            sleep: noSleep,
            random: () => 0,
            post: async (pathname: string, payload: any) => {
                received.push({pathname, payload});
            }
        });
        assert.equal(restarted.pendingCount(), 1);

        const flushed = await restarted.flush();

        assert.equal(flushed.delivered, 1);
        assert.equal(flushed.remaining, 0);
        assert.equal(received[0].pathname, "/api/worker/jobs/j2/complete");
        assert.equal(received[0].payload.resultJson, "{\"posts\":3}");
        assert.equal(fs.existsSync(queuePath), false);
    } finally {
        cleanupQueue(queuePath);
    }
});

test("L-07: flush bỏ bản ghi bị backend từ chối vĩnh viễn thay vì quay vòng mãi", async () => {
    const queuePath = tmpQueuePath("flush-permanent");
    try {
        const down = new WorkerCallbackDispatcher({
            queuePath, sleep: noSleep, random: () => 0, maxInlineAttempts: 1,
            post: async () => {
                throw httpError(503);
            }
        });
        await down.send("fail", "/api/worker/jobs/j3/fail", {message: "boom"});
        assert.equal(down.pendingCount(), 1);

        const rejecting = new WorkerCallbackDispatcher({
            queuePath, sleep: noSleep, random: () => 0,
            post: async () => {
                throw httpError(400);
            }
        });
        const flushed = await rejecting.flush();

        assert.equal(flushed.delivered, 0);
        assert.equal(flushed.dropped, 1);
        assert.equal(flushed.remaining, 0);
    } finally {
        cleanupQueue(queuePath);
    }
});

test("L-07: progress là best-effort — retry nhưng không chiếm hàng đợi bền vững", async () => {
    const queuePath = tmpQueuePath("progress");
    let calls = 0;
    const dispatcher = new WorkerCallbackDispatcher({
        queuePath, sleep: noSleep, random: () => 0, maxInlineAttempts: 3,
        post: async () => {
            calls += 1;
            throw httpError(500);
        }
    });

    const result = await dispatcher.send("progress", "/api/worker/jobs/j4/progress", {status: "RUNNING"});

    assert.equal(calls, 3);
    assert.equal(result.queued, false);
    assert.equal(fs.existsSync(queuePath), false);
});

test("L-07: bản ghi quá lớn bị cắt bằng chứng nhưng GIỮ kết quả job", async () => {
    const queuePath = tmpQueuePath("trim");
    try {
        const dispatcher = new WorkerCallbackDispatcher({
            queuePath, sleep: noSleep, random: () => 0, maxInlineAttempts: 1,
            maxEntryBytes: 2048,
            post: async () => {
                throw httpError(503);
            }
        });
        await dispatcher.send("complete", "/api/worker/jobs/j5/complete", {
            message: "Flow executed successfully",
            resultJson: "{\"comments\":12}",
            screenshotBase64: "A".repeat(9000),
            domTree: "<div>".repeat(2000)
        });

        const [entry] = JSON.parse(fs.readFileSync(queuePath, "utf8"));
        assert.equal(entry.trimmed, true);
        assert.equal(entry.payload.screenshotBase64, undefined);
        assert.equal(entry.payload.domTree, undefined);
        assert.equal(entry.payload.resultJson, "{\"comments\":12}");
    } finally {
        cleanupQueue(queuePath);
    }
});

test("L-07: file hàng đợi hỏng không làm chết worker", async () => {
    const queuePath = tmpQueuePath("corrupt");
    try {
        fs.writeFileSync(queuePath, "{not json", "utf8");
        const dispatcher = new WorkerCallbackDispatcher({
            queuePath, sleep: noSleep, random: () => 0,
            post: async () => undefined
        });
        assert.equal(dispatcher.pendingCount(), 0);
        assert.deepEqual(await dispatcher.flush(), {delivered: 0, dropped: 0, remaining: 0});
    } finally {
        cleanupQueue(queuePath);
    }
});

test("L-07: enqueue trong lúc flush await network không bị snapshot cũ ghi đè", async () => {
    const queuePath = tmpQueuePath("concurrent-flush");
    try {
        const seed = new WorkerCallbackDispatcher({
            queuePath, sleep: noSleep, random: () => 0, maxInlineAttempts: 1,
            post: async () => {
                throw httpError(503);
            }
        });
        await seed.send("complete", "/api/worker/jobs/a/complete", {job: "a"});

        let releaseA!: () => void;
        let markAStarted!: () => void;
        const aStarted = new Promise<void>(resolve => {
            markAStarted = resolve;
        });
        const holdA = new Promise<void>(resolve => {
            releaseA = resolve;
        });
        const dispatcher = new WorkerCallbackDispatcher({
            queuePath, sleep: noSleep, random: () => 0, maxInlineAttempts: 1,
            post: async (pathname: string) => {
                if (pathname.includes("/a/")) {
                    markAStarted();
                    await holdA;
                    return;
                }
                throw httpError(503);
            }
        });

        const flushing = dispatcher.flush();
        await aStarted;
        const resultB = await dispatcher.send("fail", "/api/worker/jobs/b/fail", {job: "b"});
        assert.equal(resultB.queued, true);
        releaseA();
        const flushed = await flushing;

        assert.equal(flushed.delivered, 1);
        assert.equal(flushed.remaining, 1);
        const queue = JSON.parse(fs.readFileSync(queuePath, "utf8"));
        assert.deepEqual(queue.map((entry: any) => entry.payload.job), ["b"]);
    } finally {
        cleanupQueue(queuePath);
    }
});

test("L-07: queue path không ghi được phải báo memoryPending, không được nhận vơ durable", async () => {
    const parentFile = tmpQueuePath("unwritable-parent");
    fs.writeFileSync(parentFile, "not-a-directory", "utf8");
    const queuePath = path.join(parentFile, "queue.json");
    try {
        const dispatcher = new WorkerCallbackDispatcher({
            queuePath, sleep: noSleep, random: () => 0, maxInlineAttempts: 1,
            post: async () => {
                throw networkError("ECONNREFUSED");
            }
        });
        const result = await dispatcher.send("complete", "/api/worker/jobs/no-disk/complete", {ok: true});

        assert.equal(result.queued, false);
        assert.equal(result.durable, false);
        assert.equal(result.memoryPending, true);
        assert.match(result.lastError || "", /CALLBACK_PERSISTENCE_FAILED/);
        assert.equal(dispatcher.pendingCount(), 1, "callback vẫn được giữ tạm trong RAM");
    } finally {
        if (fs.existsSync(parentFile)) fs.unlinkSync(parentFile);
    }
});

test("L-07: hết retry phải chuyển sang dead-letter bền vững thay vì xoá", async () => {
    const queuePath = tmpQueuePath("exhausted");
    try {
        const dispatcher = new WorkerCallbackDispatcher({
            queuePath, sleep: noSleep, random: () => 0,
            maxInlineAttempts: 1, maxQueuedAttempts: 2,
            post: async () => {
                throw httpError(503);
            }
        });
        await dispatcher.send("fail", "/api/worker/jobs/exhausted/fail", {result: "must-survive"});

        const flushed = await dispatcher.flush();

        assert.equal(flushed.dropped, 1);
        assert.equal(flushed.remaining, 0);
        assert.equal(fs.existsSync(queuePath), false);
        const deadLetters = JSON.parse(fs.readFileSync(`${queuePath}.dead-letter.json`, "utf8"));
        assert.equal(deadLetters[0].payload.result, "must-survive");
        assert.match(deadLetters[0].deadLetterReason, /RETRY_EXHAUSTED/);

        const restarted = new WorkerCallbackDispatcher({
            queuePath, sleep: noSleep, random: () => 0,
            post: async () => undefined
        });
        assert.equal(restarted.deadLetterCount(), 1);
        assert.equal(restarted.recoverDeadLetters(), 1);
        assert.equal(restarted.deadLetterCount(), 0);
        assert.equal(restarted.pendingCount(), 1);
        const [recovered] = JSON.parse(fs.readFileSync(queuePath, "utf8"));
        assert.equal(recovered.payload.result, "must-survive");
        assert.equal(recovered.attempts, 0);
    } finally {
        cleanupQueue(queuePath);
    }
});

test("N-68: operator chỉ thấy metadata dead-letter đã lọc", () => {
    const queuePath = tmpQueuePath("operator-sanitized");
    const deadLetterPath = `${queuePath}.dead-letter.json`;
    try {
        fs.writeFileSync(deadLetterPath, JSON.stringify([{
            id: "cb-safe-1",
            kind: "fail",
            pathname: "/api/worker/jobs/job-123/fail",
            payload: {
                screenshotBase64: "secret-image",
                domTree: "<div>private</div>",
                message: "private failure"
            },
            enqueuedAt: "2026-07-27T00:00:00.000Z",
            attempts: 9,
            lastError: "HTTP 400 | private backend detail",
            deadLetteredAt: "2026-07-27T00:01:00.000Z",
            deadLetterReason: "PERMANENT:HTTP 400 | private backend detail",
            trimmed: true
        }]), "utf8");
        const dispatcher = new WorkerCallbackDispatcher({
            queuePath,
            post: async () => undefined
        });

        const summaries = dispatcher.listDeadLettersSanitized();

        assert.deepEqual(summaries, [{
            id: "cb-safe-1",
            kind: "fail",
            jobId: "job-123",
            enqueuedAt: "2026-07-27T00:00:00.000Z",
            attempts: 9,
            deadLetteredAt: "2026-07-27T00:01:00.000Z",
            reasonCode: "PERMANENT",
            trimmed: true
        }]);
        assert.doesNotMatch(JSON.stringify(summaries), /payload|lastError|secret-image|private/);
    } finally {
        cleanupQueue(queuePath);
    }
});

test("N-68: selected recovery giữ dead-letter không được chọn và deduplicate queue chính", () => {
    const queuePath = tmpQueuePath("operator-selected");
    const deadLetterPath = `${queuePath}.dead-letter.json`;
    try {
        const base = {
            kind: "fail",
            payload: {message: "kept"},
            enqueuedAt: "2026-07-27T00:00:00.000Z",
            attempts: 5,
            deadLetteredAt: "2026-07-27T00:01:00.000Z",
            deadLetterReason: "RETRY_EXHAUSTED:HTTP 503"
        };
        fs.writeFileSync(queuePath, JSON.stringify([{
            ...base,
            id: "cb-existing",
            pathname: "/api/worker/jobs/existing/fail",
            attempts: 0
        }]), "utf8");
        fs.writeFileSync(deadLetterPath, JSON.stringify([
            {...base, id: "cb-existing", pathname: "/api/worker/jobs/existing/fail"},
            {...base, id: "cb-selected", pathname: "/api/worker/jobs/selected/fail"},
            {...base, id: "cb-unselected", pathname: "/api/worker/jobs/unselected/fail"}
        ]), "utf8");
        const dispatcher = new WorkerCallbackDispatcher({
            queuePath,
            post: async () => undefined
        });

        assert.equal(dispatcher.recoverDeadLetterIds(["cb-existing", "cb-selected"]), 2);

        const queue = JSON.parse(fs.readFileSync(queuePath, "utf8"));
        const deadLetters = JSON.parse(fs.readFileSync(deadLetterPath, "utf8"));
        assert.deepEqual(queue.map((entry: any) => entry.id), ["cb-existing", "cb-selected"]);
        assert.equal(queue[1].attempts, 0);
        assert.equal(queue[1].lastError, undefined);
        assert.deepEqual(deadLetters.map((entry: any) => entry.id), ["cb-unselected"]);
    } finally {
        cleanupQueue(queuePath);
    }
});

test("N-68: selected recovery ném lỗi và giữ file khi dead-letter không đọc được", () => {
    const queuePath = tmpQueuePath("operator-corrupt");
    const deadLetterPath = `${queuePath}.dead-letter.json`;
    try {
        fs.writeFileSync(deadLetterPath, "{broken", "utf8");
        const dispatcher = new WorkerCallbackDispatcher({
            queuePath,
            post: async () => undefined
        });

        assert.throws(() => dispatcher.recoverDeadLetterIds(["cb-1"]));
        assert.equal(fs.readFileSync(deadLetterPath, "utf8"), "{broken");
    } finally {
        cleanupQueue(queuePath);
    }
});

test("N-68: selected recovery ném lỗi ghi queue và không xoá dead-letter", () => {
    const parentFile = tmpQueuePath("operator-write-failure");
    const queuePath = path.join(parentFile, "queue.json");
    const deadLetterPath = tmpQueuePath("operator-write-failure-dead");
    try {
        fs.writeFileSync(parentFile, "not-a-directory", "utf8");
        fs.writeFileSync(deadLetterPath, JSON.stringify([{
            id: "cb-write-failure",
            kind: "fail",
            pathname: "/api/worker/jobs/write-failure/fail",
            payload: {message: "must-survive"},
            enqueuedAt: "2026-07-27T00:00:00.000Z",
            attempts: 5,
            deadLetteredAt: "2026-07-27T00:01:00.000Z",
            deadLetterReason: "RETRY_EXHAUSTED:HTTP 503"
        }]), "utf8");
        const dispatcher = new WorkerCallbackDispatcher({
            queuePath,
            deadLetterPath,
            post: async () => undefined
        });

        assert.throws(() => dispatcher.recoverDeadLetterIds(["cb-write-failure"]));
        const deadLetters = JSON.parse(fs.readFileSync(deadLetterPath, "utf8"));
        assert.deepEqual(deadLetters.map((entry: any) => entry.id), ["cb-write-failure"]);
    } finally {
        if (fs.existsSync(parentFile)) fs.unlinkSync(parentFile);
        if (fs.existsSync(deadLetterPath)) fs.unlinkSync(deadLetterPath);
        if (fs.existsSync(`${deadLetterPath}.tmp`)) fs.unlinkSync(`${deadLetterPath}.tmp`);
    }
});

test("L-07: vượt maxQueueEntries là cảnh báo mềm, không evict callback cũ", async () => {
    const queuePath = tmpQueuePath("overflow");
    try {
        const dispatcher = new WorkerCallbackDispatcher({
            queuePath, sleep: noSleep, random: () => 0,
            maxInlineAttempts: 1, maxQueueEntries: 2,
            post: async () => {
                throw httpError(503);
            }
        });
        for (const job of ["oldest", "middle", "newest"]) {
            await dispatcher.send("complete", `/api/worker/jobs/${job}/complete`, {job});
        }

        const queue = JSON.parse(fs.readFileSync(queuePath, "utf8"));
        assert.deepEqual(queue.map((entry: any) => entry.payload.job), ["oldest", "middle", "newest"]);
        assert.equal(dispatcher.pendingCount(), 3);
    } finally {
        cleanupQueue(queuePath);
    }
});

// ---------------------------------------------------------------------------
// L-11 — một bộ luật, hai bộ thông điệp
// ---------------------------------------------------------------------------

function flowWith(nodeName: string) {
    return {
        startNodeId: "start",
        endNodeId: "end",
        nodes: {
            start: {name: nodeName, value: {}, edges: ["end"]},
            end: {name: "end", value: {}, edges: []}
        }
    };
}

test("L-11: cùng một bộ luật chặn execute_script cho CẢ hai đường vào", () => {
    assert.throws(() => assertFlowGraphSafe(flowWith("execute_script"), "sidecar"),
        /execute_script is disabled for network-delivered flows/);
    assert.throws(() => assertFlowGraphSafe(flowWith("execute_script"), "worker"),
        /EXECUTE_SCRIPT_DISABLED_FOR_WORKER_JOBS/);
    assert.doesNotThrow(() => assertFlowGraphSafe(flowWith("click"), "sidecar"));
    assert.doesNotThrow(() => assertFlowGraphSafe(flowWith("click"), "worker"));
});

test("L-11: mọi luật khác cũng áp cho cả hai dialect với đúng thông điệp cũ", () => {
    const loop = {
        startNodeId: "start",
        endNodeId: "end",
        nodes: {
            start: {name: "sleep", value: {}, edges: ["middle"]},
            middle: {name: "sleep", value: {}, edges: ["start"]},
            end: {name: "end", value: {}, edges: []}
        }
    };
    assert.throws(() => assertFlowGraphSafe(loop, "sidecar"), /Workflow first-edge path contains a loop/);
    assert.throws(() => assertFlowGraphSafe(loop, "worker"), /WORKFLOW_FIRST_EDGE_LOOP/);

    const empty = {startNodeId: "start", endNodeId: "end", nodes: {}};
    assert.throws(() => assertFlowGraphSafe(empty, "sidecar"), /nodes must not be empty/);
    assert.throws(() => assertFlowGraphSafe(empty, "worker"), /WORKFLOW_NODES_EMPTY/);

    const dangling = {
        startNodeId: "start",
        endNodeId: "end",
        nodes: {
            start: {name: "click", value: {}, edges: ["ghost"]},
            end: {name: "end", value: {}, edges: []}
        }
    };
    assert.throws(() => assertFlowGraphSafe(dangling, "sidecar"), /points to missing node ghost/);
    assert.throws(() => assertFlowGraphSafe(dangling, "worker"), /WORKFLOW_NODE_EDGE_MISSING:start:ghost/);
});
