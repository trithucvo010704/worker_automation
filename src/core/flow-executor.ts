import * as fs from "fs";
import * as path from "path";
import puppeteer from "puppeteer-core";

import {BrowserActions} from "./brower.js";
import {DOM_SNAPSHOT_SCRIPT} from "../shared/dom-redaction.js";

/**
 * Bộ chạy flow DÙNG CHUNG cho hai đường vào (L-11).
 *
 * Trước đây REST sidecar (`/execute-flow` trong http-server.ts) và WS worker (worker.ts)
 * có 2 vòng lặp node, 2 hàm validate (`assertSafeFlow` / `assertWorkflowSafe`) và 2 chỗ
 * thu thập bằng chứng riêng. Hardening một bên là quên bên kia.
 *
 * `/execute-flow` VẪN ĐANG ĐƯỢC DÙNG — backend gọi qua
 * `DATN_backend/.../integrations/WorkerRestClient.java:30` từ `SocialPosterService`.
 * Vì vậy module này GỘP chứ không xoá đường nào.
 *
 * Khác biệt bề mặt (mã trạng thái HTTP, hình dạng JSON, thông điệp lỗi) do từng caller
 * tự định hình — module này chỉ giữ phần lõi.
 */

/**
 * Shim cho helper `__name` mà esbuild/tsx chèn vào hàm khi giữ tên (keepNames) — xem L-45.
 *
 * Puppeteer serialize hàm truyền cho page.evaluate() rồi thực thi trong browser context,
 * nơi helper đó không tồn tại ⇒ "__name is not defined" phá mọi action khi chạy `npm run dev`.
 * Khai báo dưới dạng CHUỖI để chính đoạn shim không bị esbuild bọc lại.
 */
export const BROWSER_NAME_SHIM =
    "globalThis.__name = globalThis.__name || function (target) { return target; };";

const CHROME_LOCK_FILES = ["lockfile", "SingletonLock", "SingletonSocket", "SingletonCookie"];

export type FlowValidationDialect = "sidecar" | "worker";

export type FlowRuntimeProfile = {
    userDataDir: string;
    profileDirectory: string;
};

export type FlowRunState = {
    results: any[];
    errorLog: string | null;
    nodeError: any | null;
};

export type FlowRunOutcome = {
    /** 1 = flow chạy hết, 0 = lỗi node hoặc lỗi chí mạng. */
    status: number;
    message: string;
    results: any[];
    screenshot: string | null;
    domTree: string | null;
    nodeError: any | null;
    /** true khi lỗi xảy ra ngoài vòng lặp node (validate, launch Chrome, ...). */
    fatal: boolean;
    /** Dữ liệu do caller tự trích từ `page` trước khi đóng browser. */
    extra: Record<string, any>;
};

/**
 * Hai bộ thông điệp cho CÙNG một bộ luật. Giữ nguyên chuỗi lỗi cũ của từng đường vào
 * để không phá contract bề mặt (test sidecar khớp `/execute_script is disabled/`,
 * worker trả mã lỗi dạng token cho backend).
 */
const FLOW_VALIDATION_MESSAGES: Record<FlowValidationDialect, any> = {
    sidecar: {
        nodesRequired: () => "Missing flow.normalized_flow.nodes",
        nodesEmpty: () => "flow.normalized_flow.nodes must not be empty",
        startEndRequired: () => "flow.normalized_flow.startNodeId and endNodeId are required",
        startNotFound: () => "flow.normalized_flow.startNodeId does not exist in nodes",
        endNotFound: () => "flow.normalized_flow.endNodeId does not exist in nodes",
        executeScript: () => "execute_script is disabled for network-delivered flows",
        nodeInvalid: (id: string) => `Invalid workflow node: ${id}`,
        edgesInvalid: (id: string) => `Workflow node ${id} edges must be an array`,
        nextRequired: (id: string) => `Workflow node ${id} must point to the next node`,
        edgeMissing: (id: string, edge: string) => `Workflow node ${id} points to missing node ${edge}`,
        loop: () => "Workflow first-edge path contains a loop"
    },
    worker: {
        nodesRequired: () => "WORKFLOW_NODES_REQUIRED",
        nodesEmpty: () => "WORKFLOW_NODES_EMPTY",
        startEndRequired: () => "WORKFLOW_START_END_REQUIRED",
        startNotFound: () => "WORKFLOW_START_NODE_NOT_FOUND",
        endNotFound: () => "WORKFLOW_END_NODE_NOT_FOUND",
        executeScript: () => "EXECUTE_SCRIPT_DISABLED_FOR_WORKER_JOBS",
        nodeInvalid: (id: string) => `WORKFLOW_NODE_INVALID:${id}`,
        edgesInvalid: (id: string) => `WORKFLOW_NODE_EDGES_INVALID:${id}`,
        nextRequired: (id: string) => `WORKFLOW_NODE_NEXT_REQUIRED:${id}`,
        edgeMissing: (id: string, edge: string) => `WORKFLOW_NODE_EDGE_MISSING:${id}:${edge}`,
        loop: () => "WORKFLOW_FIRST_EDGE_LOOP"
    }
};

/**
 * Bộ luật an toàn DUY NHẤT cho flow nhận qua mạng. Sửa hardening ở đây là cả hai đường
 * vào cùng được bảo vệ.
 */
export function assertFlowGraphSafe(workflow: any, dialect: FlowValidationDialect = "worker") {
    const say = FLOW_VALIDATION_MESSAGES[dialect] || FLOW_VALIDATION_MESSAGES.worker;
    const nodes = workflow?.nodes;
    if (!nodes || typeof nodes !== "object") {
        throw new Error(say.nodesRequired());
    }
    if (Object.keys(nodes).length === 0) {
        throw new Error(say.nodesEmpty());
    }
    if (!workflow.startNodeId || !workflow.endNodeId) {
        throw new Error(say.startEndRequired());
    }
    if (!nodes[workflow.startNodeId]) {
        throw new Error(say.startNotFound());
    }
    if (!nodes[workflow.endNodeId]) {
        throw new Error(say.endNotFound());
    }
    if (Object.values(nodes).some((node: any) => node?.name === "execute_script")) {
        throw new Error(say.executeScript());
    }
    for (const [nodeId, node] of Object.entries(nodes)) {
        const current = node as any;
        if (!current || typeof current !== "object" || typeof current.name !== "string") {
            throw new Error(say.nodeInvalid(nodeId));
        }
        if (!Array.isArray(current.edges)) {
            throw new Error(say.edgesInvalid(nodeId));
        }
        if (nodeId !== workflow.endNodeId && current.edges.length === 0) {
            throw new Error(say.nextRequired(nodeId));
        }
        for (const edge of current.edges) {
            if (!nodes[edge]) {
                throw new Error(say.edgeMissing(nodeId, edge));
            }
        }
    }
    const visited = new Set<string>();
    let cursor = workflow.startNodeId;
    while (cursor !== workflow.endNodeId) {
        if (visited.has(cursor)) {
            throw new Error(say.loop());
        }
        visited.add(cursor);
        cursor = nodes[cursor].edges[0];
    }
}

export function resolveChromePath() {
    return process.env.CHROME_PATH || "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
}

export function deleteChromeLocks(userDataDir: string, logPrefix = "[flow]") {
    for (const lockName of CHROME_LOCK_FILES) {
        const lockPath = path.join(userDataDir, lockName);
        try {
            if (fs.existsSync(lockPath)) {
                fs.unlinkSync(lockPath);
                console.log(`${logPrefix} FLOW_LOCK_CLEARED Đã xoá lock Chrome: ${lockName}`);
            }
        } catch (_) {
            // Lock đang bị Chrome khác giữ — để puppeteer báo lỗi rõ hơn ở bước launch.
        }
    }
}

/**
 * Thu thập bằng chứng lỗi (DOM đã redaction + ảnh chụp) — bản DUY NHẤT.
 * DOM đi qua `DOM_SNAPSHOT_SCRIPT`, tức luôn được che text node (L-19).
 */
export async function captureFlowEvidence(page: any, logPrefix = "[flow]") {
    let domTree: string | null = null;
    let screenshot: string | null = null;
    try {
        domTree = await page.evaluate(DOM_SNAPSHOT_SCRIPT);
    } catch (error: any) {
        console.error(`${logPrefix} FLOW_EVIDENCE_DOM_FAILED Không lấy được DOM bằng chứng: ${error?.message || error}`);
    }
    try {
        screenshot = await page.screenshot({encoding: "base64", fullPage: false});
    } catch (error: any) {
        console.error(`${logPrefix} FLOW_EVIDENCE_SHOT_FAILED Không chụp được màn hình: ${error?.message || error}`);
    }
    return {domTree, screenshot};
}

export type RunFlowOptions = {
    /** `flow.normalized_flow` đã chuẩn hoá. */
    workflow: any;
    runtime: FlowRuntimeProfile;
    logPrefix: string;
    dialect?: FlowValidationDialect;
    chromePath?: string;
    /** Chạy ngay trước từng node; dùng để chụp baseline gắn với đúng thao tác. */
    beforeNode?: (page: any, node: any, state: FlowRunState) => Promise<void>;
    /** Chạy trước khi đóng browser, để caller trích dữ liệu phụ thuộc `page`. */
    afterFlow?: (page: any, state: FlowRunState) => Promise<Record<string, any>>;
};

/**
 * Vòng lặp node DUY NHẤT: validate → dọn lock → mở Chrome → nạp shim __name →
 * chạy từng node → thu bằng chứng khi lỗi → hook afterFlow → đóng Chrome.
 */
export async function runFlow(options: RunFlowOptions): Promise<FlowRunOutcome> {
    const logPrefix = options.logPrefix;
    const dialect = options.dialect ?? "worker";
    const workflow = options.workflow;

    try {
        assertFlowGraphSafe(workflow, dialect);
    } catch (error: any) {
        console.error(`${logPrefix} FLOW_REJECTED Flow bị từ chối trước khi mở Chrome: ${error?.message || error}`);
        return emptyOutcome(error?.message || "Invalid workflow", true);
    }

    const runtime = options.runtime;
    if (!fs.existsSync(runtime.userDataDir)) {
        fs.mkdirSync(runtime.userDataDir, {recursive: true});
    }
    deleteChromeLocks(runtime.userDataDir, logPrefix);

    let browser: any = null;
    try {
        browser = await puppeteer.launch({
            executablePath: options.chromePath || resolveChromePath(),
            headless: false,
            defaultViewport: null,
            args: [
                `--user-data-dir=${runtime.userDataDir}`,
                `--profile-directory=${runtime.profileDirectory}`,
                "--no-first-run",
                "--no-default-browser-check",
                "--disable-infobars",
                "--no-proxy-server"
            ]
        });

        const pages = await browser.pages();
        const page = pages.length > 0 ? pages[0] : await browser.newPage();
        // L-45: cài shim cho document hiện tại và mọi document sau khi điều hướng.
        await page.evaluateOnNewDocument(BROWSER_NAME_SHIM).catch(() => undefined);
        await page.evaluate(BROWSER_NAME_SHIM).catch(() => undefined);
        console.log(`${logPrefix} FLOW_STARTED Chrome đã mở, bắt đầu chạy flow`);

        const actions = new BrowserActions(page);
        const results: any[] = [];
        let errorLog: string | null = null;
        let nodeError: any = null;
        let domTree: string | null = null;
        let cursor = workflow.startNodeId;

        while (cursor !== workflow.endNodeId) {
            const node = workflow.nodes[cursor];
            try {
                if (options.beforeNode) {
                    await options.beforeNode(page, {...node, id: cursor}, {results, errorLog, nodeError});
                }
                console.log(`${logPrefix} FLOW_NODE Node: ${node.name}`, node.value);
                const handler = (actions as any)[node.name];
                if (typeof handler !== "function") {
                    throw new Error(`Unsupported worker action: ${node.name}`);
                }
                results.push(await handler.call(actions, node.value));
                cursor = node.edges[0];
            } catch (error: any) {
                errorLog = error?.message || "Node execution failed";
                nodeError = {...node, id: cursor};
                console.error(`${logPrefix} FLOW_NODE_FAILED Node ${cursor} lỗi: ${errorLog}`);
                const evidence = await captureFlowEvidence(page, logPrefix);
                domTree = evidence.domTree;
                if (evidence.screenshot) {
                    results.push(evidence.screenshot);
                }
                break;
            }
        }

        let extra: Record<string, any> = {};
        if (options.afterFlow) {
            try {
                extra = await options.afterFlow(page, {results, errorLog, nodeError}) || {};
            } catch (error: any) {
                console.error(`${logPrefix} FLOW_AFTER_HOOK_FAILED Hook sau flow lỗi: ${error?.message || error}`);
            }
        }

        const lastResult = results[results.length - 1];
        const screenshot = typeof lastResult === "string" && lastResult.length > 1000 ? lastResult : null;

        await browser.close().catch(() => undefined);

        if (errorLog) {
            console.log(`${logPrefix} FLOW_FAILED Flow dừng tại node: ${nodeError?.name}`);
            return {status: 0, message: errorLog, results, screenshot, domTree, nodeError, fatal: false, extra};
        }
        console.log(`${logPrefix} FLOW_SUCCEEDED Flow chạy xong`);
        return {
            status: 1,
            message: "Flow executed successfully",
            results,
            screenshot,
            domTree: null,
            nodeError: null,
            fatal: false,
            extra
        };
    } catch (error: any) {
        console.error(`${logPrefix} FLOW_FATAL Lỗi chí mạng khi chạy flow: ${error?.message || error}`);
        if (browser) {
            try {
                await browser.close();
            } catch (_) {
            }
        }
        return emptyOutcome(error?.message || "Unknown error", true);
    }
}

function emptyOutcome(message: string, fatal: boolean): FlowRunOutcome {
    return {
        status: 0,
        message,
        results: [],
        screenshot: null,
        domTree: null,
        nodeError: null,
        fatal,
        extra: {}
    };
}
