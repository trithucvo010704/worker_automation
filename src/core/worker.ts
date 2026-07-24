import axios from "axios";
import * as fs from "fs";
import * as path from "path";
import puppeteer from "puppeteer-core";
import WebSocket from "ws";

import {normalizeProfileDir, ProfileRegistry} from "./browser/profile-registry.js";
import {BrowserActions} from "./brower.js";
import {normalizeFacebookPostUrl} from "./scanner/facebook-group-scanner.js";
import {collectRedactedDomSnapshot} from "../shared/dom-redaction.js";

export class FlowNodeValue {
    [key: string]: any;
    duration?: number;
    timeout?: number;
    url?: string;
    selector?: string;
    speed?: number;
    script?: string;
    code?: string;
    key?: string;
    text?: string;
    attribute?: string;
    target_selector?: string;
}

type WorkerConfig = {
    backendUrl: string;
    backendWsUrl: string;
    workerToken: string;
    backendDeviceId: string;
    localDeviceUid: string;
    deviceName?: string;
};

type PairPayload = {
    backendUrl: string;
    code: string;
    deviceName?: string;
    platform?: string;
    appVersion?: string;
};

type BackendJobMessage = {
    event: string;
    jobId: string;
    type: string;
    targetUrl: string;
    content: string;
    flow: any;
    targetType?: string;
    socialTargetId?: string;
    campaignTargetId?: string;
    profileId?: string;
    profileDir?: string;
};

type FlowResult = {
    status: number;
    message: string;
    screenshot?: string | null;
    postedUrl?: string | null;
    resultJson?: string | null;
    node_error?: any;
    domTree?: string | null;
};

const CONFIG_PATH = path.resolve(process.env.WORKER_CONFIG_PATH || path.join(process.cwd(), "worker-config.json"));
const DEVICE_ID_PATH = path.resolve(
    process.env.WORKER_DEVICE_ID_PATH || path.join(process.cwd(), "worker-device-id.txt"));
const WORKER_DATA_DIR = path.resolve(
    process.env.WORKER_DATA_DIR || path.join(process.cwd(), "worker-chrome-data"));
const WORKER_PROFILE = (process.env.WORKER_CHROME_PROFILE || "Default").trim() || "Default";

export function calculateReconnectDelay(attempt: number, randomValue = Math.random()) {
    const safeAttempt = Math.max(1, Math.floor(Number.isFinite(attempt) ? attempt : 1));
    const baseDelay = Math.min(30000, 1000 * (2 ** Math.min(safeAttempt - 1, 5)));
    const jitterRange = Math.max(250, Math.floor(baseDelay * 0.2));
    const safeRandom = Math.min(Math.max(randomValue, 0), 0.999999);
    return baseDelay + Math.floor(safeRandom * jitterRange);
}

export class WorkerConfigStore {
    static getOrCreateLocalDeviceUid() {
        if (fs.existsSync(DEVICE_ID_PATH)) {
            return fs.readFileSync(DEVICE_ID_PATH, "utf8").trim();
        }
        const uid = `datn-worker-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
        fs.writeFileSync(DEVICE_ID_PATH, uid, "utf8");
        return uid;
    }

    static load(): WorkerConfig | null {
        if (!fs.existsSync(CONFIG_PATH)) {
            return null;
        }
        return JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
    }

    static save(config: WorkerConfig) {
        fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2), "utf8");
    }

    static status() {
        const config = this.load();
        return {
            paired: !!config?.workerToken,
            backendUrl: config?.backendUrl,
            backendWsUrl: config?.backendWsUrl,
            backendDeviceId: config?.backendDeviceId,
            localDeviceUid: config?.localDeviceUid ?? this.getOrCreateLocalDeviceUid(),
            deviceName: config?.deviceName
        };
    }
}

export class AgentWorker {
    private static singleton: AgentWorker | null = null;
    private ws: WebSocket | null = null;
    private heartbeatTimer: NodeJS.Timeout | null = null;
    private reconnectTimer: NodeJS.Timeout | null = null;
    private reconnectAttempt = 0;
    private stopRequested = false;
    private static connectionState = {
        state: "DISCONNECTED",
        connectedAt: null as string | null,
        lastHeartbeatAt: null as string | null,
        lastError: null as string | null,
        nextRetryAt: null as string | null,
        reconnectAttempt: 0
    };
    private readonly config: WorkerConfig;
    private readonly profiles = new ProfileRegistry();

    constructor(config?: WorkerConfig) {
        const resolved = config ?? WorkerConfigStore.load();
        if (!resolved?.workerToken) {
            throw new Error("Worker chưa được pair. Hãy tạo pairing code trên HRM rồi kết nối thiết bị.");
        }
        this.config = resolved;
    }

    static async pairWithBackend(payload: PairPayload) {
        if (!payload.backendUrl || !payload.code) {
            throw new Error("backendUrl and code are required");
        }
        const backendUrl = payload.backendUrl.replace(/\/$/, "");
        this.assertAllowedBackendUrl(backendUrl);
        const localDeviceUid = WorkerConfigStore.getOrCreateLocalDeviceUid();
        const response = await axios.post(`${backendUrl}/api/worker-devices/pair`, {
            code: payload.code,
            deviceId: localDeviceUid,
            deviceName: payload.deviceName || process.env.COMPUTERNAME || "DATN Worker",
            platform: payload.platform || process.platform,
            appVersion: payload.appVersion || process.env.npm_package_version || "dev"
        });
        const data = response.data?.data ?? response.data?.payload ?? response.data;
        const config: WorkerConfig = {
            backendUrl,
            backendWsUrl: data.backendWsUrl || `${backendUrl}/ws/workers`,
            workerToken: data.workerToken,
            backendDeviceId: data.deviceId,
            localDeviceUid,
            deviceName: payload.deviceName
        };
        WorkerConfigStore.save(config);
        return WorkerConfigStore.status();
    }

    private static assertAllowedBackendUrl(backendUrl: string) {
        const allowed = (process.env.WORKER_BACKEND_ALLOWLIST
            || "https://api.votrithuc.click,http://localhost:8080,http://localhost:8081,http://127.0.0.1:8080,http://127.0.0.1:8081")
            .split(",")
            .map(value => value.trim().replace(/\/$/, ""))
            .filter(Boolean);
        if (!allowed.includes(backendUrl)) {
            throw new Error("Backend URL is not allowed for this worker");
        }
    }

    static runInBackGround() {
        if (AgentWorker.singleton) {
            return AgentWorker.singleton;
        }
        const worker = new AgentWorker();
        AgentWorker.singleton = worker;
        worker.start().catch(console.error);

        process.once("SIGINT", () => {
            console.log("Shutting down worker...");
            worker.stop();
            process.exit(0);
        });
        return worker;
    }

    static async refreshProfileStatus() {
        const worker = AgentWorker.singleton ?? new AgentWorker();
        await worker.reportProfileStatus();
    }

    static status() {
        return {
            ...WorkerConfigStore.status(),
            connection: {...AgentWorker.connectionState}
        };
    }

    static async reportNamedProfileStatus(profileKey: string, profileReady: boolean) {
        const worker = AgentWorker.singleton ?? new AgentWorker();
        if (!profileKey || profileKey === "default") {
            await worker.reportProfileStatus();
            return;
        }
        await worker.postWorker("/api/worker/profiles/status", {
            profileKey,
            status: profileReady ? "READY" : "LOGIN_REQUIRED",
            message: profileReady ? "Worker profile ready" : "Worker profile needs Facebook login"
        });
    }

    async start() {
        if (this.stopRequested) return;
        const wsUrl = this.buildWsUrl();
        AgentWorker.connectionState = {
            ...AgentWorker.connectionState,
            state: this.reconnectAttempt > 0 ? "RECONNECTING" : "CONNECTING",
            lastError: null,
            nextRetryAt: null,
            reconnectAttempt: this.reconnectAttempt
        };
        console.log(`[worker] Connecting to backend: ${wsUrl.replace(this.config.workerToken, "***")}`);
        this.ws = new WebSocket(wsUrl, {
            headers: {
                Authorization: `Bearer ${this.config.workerToken}`
            }
        });

        this.ws.on("open", () => {
            console.log("[worker] Connected to backend");
            this.reconnectAttempt = 0;
            AgentWorker.connectionState = {
                state: "CONNECTED",
                connectedAt: new Date().toISOString(),
                lastHeartbeatAt: new Date().toISOString(),
                lastError: null,
                nextRetryAt: null,
                reconnectAttempt: 0
            };
            this.send({event: "worker.heartbeat"});
            this.reportProfileStatus().catch(console.error);
            this.heartbeatTimer = setInterval(() => {
                this.send({event: "worker.heartbeat"});
                AgentWorker.connectionState.lastHeartbeatAt = new Date().toISOString();
            }, 15000);
        });

        this.ws.on("message", (raw) => {
            this.handleMessage(raw.toString()).catch((error) => {
                console.error("[worker] Message handling failed:", error);
            });
        });

        this.ws.on("close", () => {
            console.log("[worker] Disconnected from backend");
            if (this.heartbeatTimer) {
                clearInterval(this.heartbeatTimer);
                this.heartbeatTimer = null;
            }
            if (!this.stopRequested && AgentWorker.singleton === this) {
                this.scheduleReconnect();
            }
        });

        this.ws.on("error", (error) => {
            console.error("[worker] WebSocket error:", error.message);
            AgentWorker.connectionState.lastError = error.message;
        });
    }

    stop() {
        this.stopRequested = true;
        if (this.heartbeatTimer) {
            clearInterval(this.heartbeatTimer);
            this.heartbeatTimer = null;
        }
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
        }
        this.ws?.close();
        this.ws = null;
        this.profiles.stopAll().catch(console.error);
        AgentWorker.singleton = null;
        AgentWorker.connectionState = {
            ...AgentWorker.connectionState,
            state: "STOPPED",
            nextRetryAt: null
        };
    }

    private scheduleReconnect() {
        this.reconnectAttempt += 1;
        const delay = calculateReconnectDelay(this.reconnectAttempt);
        AgentWorker.connectionState = {
            ...AgentWorker.connectionState,
            state: "RECONNECTING",
            nextRetryAt: new Date(Date.now() + delay).toISOString(),
            reconnectAttempt: this.reconnectAttempt
        };
        this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null;
            if (!this.stopRequested && AgentWorker.singleton === this) {
                this.start().catch((error) => {
                    AgentWorker.connectionState.lastError = error?.message || String(error);
                    this.scheduleReconnect();
                });
            }
        }, delay);
    }

    private async handleMessage(raw: string) {
        const message = JSON.parse(raw);
        if (message.event !== "worker.job.execute") {
            return;
        }
        const job = message as BackendJobMessage;
        const profileId = this.resolveProfileId(job);
        if (!this.profiles.acquire(profileId)) {
            await this.failJob(job.jobId, {message: `Worker profile ${profileId} đang bận, mỗi profile chỉ chạy 1 job tại một thời điểm`});
            return;
        }
        try {
            await this.progressJob(job.jobId, {status: "RUNNING", message: `Worker bắt đầu chạy job trên profile ${profileId}`});
            const result = await this.executeFlow(job, profileId);
            if (result.status === 1) {
                await this.completeJob(job.jobId, {
                    postedUrl: result.postedUrl,
                    screenshotBase64: result.screenshot,
                    message: result.message,
                    resultJson: result.resultJson
                });
            } else {
                await this.failJob(job.jobId, {
                    message: result.message,
                    screenshotBase64: result.screenshot,
                    domTree: result.domTree,
                    nodeId: result.node_error?.id,
                    nodeError: result.node_error
                });
            }
        } catch (error: any) {
            await this.failJob(job.jobId, {message: error?.message || "Unknown worker error"});
        } finally {
            this.profiles.release(profileId);
        }
    }

    private async executeFlow(job: BackendJobMessage, profileId = "default"): Promise<FlowResult> {
        if (!job.flow?.normalized_flow) {
            return {status: 0, message: "Missing flow.normalized_flow"};
        }
        this.validateJob(job);

        const chromePath = process.env.CHROME_PATH
            || "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";

        const runtimeProfile = this.resolveRuntimeProfile(job, profileId);
        if (!fs.existsSync(runtimeProfile.userDataDir)) {
            fs.mkdirSync(runtimeProfile.userDataDir, {recursive: true});
        }
        this.deleteChromeLocks(runtimeProfile.userDataDir);

        let browser: any = null;
        try {
            browser = await puppeteer.launch({
                executablePath: chromePath,
                headless: false,
                defaultViewport: null,
                args: [
                    `--user-data-dir=${runtimeProfile.userDataDir}`,
                    `--profile-directory=${runtimeProfile.profileDirectory}`,
                    "--no-first-run",
                    "--no-default-browser-check",
                    "--disable-infobars",
                    "--no-proxy-server"
                ]
            });

            const pages = await browser.pages();
            const page = pages.length > 0 ? pages[0] : await browser.newPage();
            const workflow = job.flow.normalized_flow;
            this.assertWorkflowSafe(workflow);
            let cNodeId = workflow.startNodeId;
            const actions = new BrowserActions(page);
            const results: any[] = [];
            let nodeError: any = null;
            let errorLog: string | null = null;
            let domTree: string | null = null;

            while (cNodeId !== workflow.endNodeId) {
                const node = workflow.nodes[cNodeId];
                try {
                    console.log(`[worker] Node: ${node.name}`, node.value);
                    const handler = (actions as any)[node.name];
                    if (typeof handler !== "function") {
                        throw new Error(`Unsupported worker action: ${node.name}`);
                    }
                    const result = await handler.call(actions, node.value);
                    results.push(result);
                    cNodeId = node.edges[0];
                } catch (error: any) {
                    errorLog = error?.message || "Node execution failed";
                    nodeError = {...node, id: cNodeId};
                    const evidence = await this.captureEvidence(page);
                    domTree = evidence.domTree;
                    if (evidence.screenshot) {
                        results.push(evidence.screenshot);
                    }
                    break;
                }
            }

            const lastResult = results[results.length - 1];
            const screenshot = typeof lastResult === "string" && lastResult.length > 1000 ? lastResult : null;
            const postedUrl = await this.resolvePostedUrl(page, job);
            const resultJson = this.extractResultJson(job, results);
            const postState = await this.detectFacebookPostState(page);
            await browser.close();

            if (errorLog) {
                return {status: 0, message: errorLog, node_error: nodeError, domTree, screenshot};
            }
            return {
                status: 1,
                message: postState === "PENDING_APPROVAL"
                    ? "Flow executed successfully; Facebook group post may be pending approval"
                    : "Flow executed successfully",
                screenshot,
                postedUrl,
                resultJson
            };
        } catch (error: any) {
            if (browser) {
                try {
                    await browser.close();
                } catch (_) {
                }
            }
            return {status: 0, message: error?.message || "Fatal worker error"};
        }
    }

    private validateJob(job: BackendJobMessage) {
        if (!job.targetUrl || !job.targetUrl.trim()) {
            throw new Error("TARGET_URL_REQUIRED");
        }
        let parsed: URL;
        try {
            parsed = new URL(job.targetUrl);
        } catch {
            throw new Error("TARGET_URL_INVALID");
        }
        const host = parsed.hostname.toLowerCase();
        const isFacebook = host === "facebook.com" || host === "www.facebook.com" || host.endsWith(".facebook.com");
        if ((job.type || "").startsWith("FACEBOOK") && !isFacebook) {
            throw new Error("FACEBOOK_TARGET_URL_REQUIRED");
        }
        const targetType = (job.targetType || this.inferFacebookTargetType(job.targetUrl)).toUpperCase();
        if (targetType === "GROUP" && !this.isFacebookGroupUrl(job.targetUrl)) {
            throw new Error("FACEBOOK_GROUP_URL_INVALID");
        }
    }

    private assertWorkflowSafe(workflow: any) {
        const nodes = workflow?.nodes;
        if (!nodes || typeof nodes !== "object") {
            throw new Error("WORKFLOW_NODES_REQUIRED");
        }
        if (Object.keys(nodes).length === 0) {
            throw new Error("WORKFLOW_NODES_EMPTY");
        }
        if (!workflow.startNodeId || !workflow.endNodeId) {
            throw new Error("WORKFLOW_START_END_REQUIRED");
        }
        if (!nodes[workflow.startNodeId]) {
            throw new Error("WORKFLOW_START_NODE_NOT_FOUND");
        }
        if (!nodes[workflow.endNodeId]) {
            throw new Error("WORKFLOW_END_NODE_NOT_FOUND");
        }
        const unsafe = Object.values(nodes).find((node: any) => node?.name === "execute_script");
        if (unsafe) {
            throw new Error("EXECUTE_SCRIPT_DISABLED_FOR_WORKER_JOBS");
        }
        for (const [nodeId, node] of Object.entries(nodes)) {
            const current = node as any;
            if (!current || typeof current !== "object" || typeof current.name !== "string") {
                throw new Error(`WORKFLOW_NODE_INVALID:${nodeId}`);
            }
            if (!Array.isArray(current.edges)) {
                throw new Error(`WORKFLOW_NODE_EDGES_INVALID:${nodeId}`);
            }
            if (nodeId !== workflow.endNodeId && current.edges.length === 0) {
                throw new Error(`WORKFLOW_NODE_NEXT_REQUIRED:${nodeId}`);
            }
            for (const edge of current.edges) {
                if (!nodes[edge]) {
                    throw new Error(`WORKFLOW_NODE_EDGE_MISSING:${nodeId}:${edge}`);
                }
            }
        }
        const visited = new Set<string>();
        let cursor = workflow.startNodeId;
        while (cursor !== workflow.endNodeId) {
            if (visited.has(cursor)) {
                throw new Error("WORKFLOW_FIRST_EDGE_LOOP");
            }
            visited.add(cursor);
            cursor = nodes[cursor].edges[0];
        }
    }

    private resolveProfileId(job: BackendJobMessage) {
        const profileId = (job.profileId || "default").trim();
        return profileId || "default";
    }

    private resolveRuntimeProfile(job: BackendJobMessage, profileId: string) {
        if (profileId === "default") {
            return {
                userDataDir: WORKER_DATA_DIR,
                profileDirectory: WORKER_PROFILE
            };
        }
        const profileDir = normalizeProfileDir(profileId, job.profileDir);
        return {
            userDataDir: path.join(WORKER_DATA_DIR, "profiles", profileDir),
            profileDirectory: "Default"
        };
    }

    private inferFacebookTargetType(targetUrl: string) {
        return this.isFacebookGroupUrl(targetUrl) ? "GROUP" : "CUSTOM";
    }

    private isFacebookGroupUrl(targetUrl: string) {
        try {
            const parsed = new URL(targetUrl);
            return /^\/groups\/[^/]+\/?/.test(parsed.pathname);
        } catch {
            return false;
        }
    }

    private async resolvePostedUrl(page: any, job: BackendJobMessage): Promise<string> {
        if (job.type !== "FACEBOOK_POST") {
            return job.targetUrl;
        }
        const currentUrl = normalizeFacebookPostUrl(page.url());
        if (this.looksLikeFacebookPostUrl(currentUrl)) {
            return currentUrl;
        }

        const groupId = this.extractGroupIdentifier(job.targetUrl);
        const hrefs: string[] = await page.evaluate(() => {
            return Array.from(document.querySelectorAll("a[href]"))
                .map(anchor => (anchor as HTMLAnchorElement).href)
                .filter(Boolean);
        }).catch(() => [] as string[]);

        const candidates: string[] = Array.from(new Set<string>(
            hrefs
                .map(href => normalizeFacebookPostUrl(href))
                .filter((href): href is string => !!href && this.looksLikeFacebookPostUrl(href))
        ));
        const sameGroup = groupId
            ? candidates.find(url => url.includes(`/groups/${groupId}/`))
            : null;
        return sameGroup || candidates[0] || job.targetUrl;
    }

    private looksLikeFacebookPostUrl(url: string | null) {
        if (!url) return false;
        return /\/groups\/[^/]+\/posts\/[^/?#]+\/?$|\/permalink\/[^/?#]+\/?$|story_fbid=|[?&]set=gm\./.test(url);
    }

    private extractGroupIdentifier(targetUrl: string) {
        try {
            const parsed = new URL(targetUrl);
            return parsed.pathname.match(/^\/groups\/([^/]+)/)?.[1] || null;
        } catch {
            return null;
        }
    }

    private extractResultJson(job: BackendJobMessage, results: any[]) {
        if (job.type !== "FACEBOOK_GROUP_SCAN" && job.type !== "FACEBOOK_COMMENT_SCAN"
            && job.type !== "FACEBOOK_COMMENT_REPLY" && job.type !== "FACEBOOK_COMMENT_REPLY_VERIFY"
            && job.type !== "FACEBOOK_TARGET_PREFLIGHT") {
            return null;
        }
        try {
            const scanResult = [...results].reverse().find(result =>
                result && typeof result === "object" && !Array.isArray(result)
                && ("posts" in result || "comments" in result || "collected_count" in result
                    || "canPost" in result || "reply_comment_id" in result)
            );
            return JSON.stringify(scanResult || results);
        } catch {
            return null;
        }
    }

    private async detectFacebookPostState(page: any) {
        const text = await page.evaluate(() => document.body?.innerText || "").catch(() => "");
        const normalized = String(text).toLowerCase();
        if (/(pending approval|awaiting approval|đang chờ phê duyệt|chờ quản trị viên phê duyệt)/i.test(normalized)) {
            return "PENDING_APPROVAL";
        }
        return "POSTED_OR_UNKNOWN";
    }

    private async captureEvidence(page: any) {
        try {
            const domTree = await page.evaluate(collectRedactedDomSnapshot);
            const screenshot = await page.screenshot({encoding: "base64", fullPage: false});
            return {domTree, screenshot};
        } catch (error) {
            console.error("[worker] Failed to capture evidence:", error);
            return {domTree: null, screenshot: null};
        }
    }

    private async progressJob(jobId: string, payload: any) {
        await this.postWorker(`/api/worker/jobs/${jobId}/progress`, payload);
    }

    private async completeJob(jobId: string, payload: any) {
        await this.postWorker(`/api/worker/jobs/${jobId}/complete`, payload);
    }

    private async failJob(jobId: string, payload: any) {
        await this.postWorker(`/api/worker/jobs/${jobId}/fail`, payload);
    }

    private async postWorker(pathname: string, payload: any) {
        await axios.post(`${this.config.backendUrl}${pathname}`, payload, {
            headers: {
                Authorization: `Bearer ${this.config.workerToken}`
            },
            timeout: 30000
        });
    }

    private async reportProfileStatus() {
        const profilePath = path.join(WORKER_DATA_DIR, WORKER_PROFILE);
        const hasCookies = [
            path.join(profilePath, "Cookies"),
            path.join(profilePath, "Network", "Cookies")
        ].some((cookiePath) => fs.existsSync(cookiePath));
        const message = hasCookies
            ? "Worker profile ready"
            : "Worker profile needs Facebook login. Call local POST /setup-profile first.";
        await this.postWorker("/api/worker/profile-status", {
            profileReady: hasCookies,
            message
        });
        const profileKey = (process.env.WORKER_PROFILE_KEY || "").trim();
        if (profileKey) {
            await this.postWorker("/api/worker/profiles/status", {
                profileKey,
                status: hasCookies ? "READY" : "LOGIN_REQUIRED",
                message
            });
        }
    }

    private send(payload: any) {
        if (this.ws?.readyState === WebSocket.OPEN) {
            this.ws.send(JSON.stringify(payload));
        }
    }

    private buildWsUrl() {
        let wsBase = this.config.backendWsUrl || `${this.config.backendUrl}/ws/workers`;
        const wsUrl = wsBase.replace(/^http:\/\//, "ws://").replace(/^https:\/\//, "wss://");
        const separator = wsUrl.includes("?") ? "&" : "?";
        return `${wsUrl}${separator}token=${encodeURIComponent(this.config.workerToken)}`;
    }

    private deleteChromeLocks(userDataDir = WORKER_DATA_DIR) {
        for (const lockName of ["lockfile", "SingletonLock", "SingletonSocket", "SingletonCookie"]) {
            const lockPath = path.join(userDataDir, lockName);
            try {
                if (fs.existsSync(lockPath)) {
                    fs.unlinkSync(lockPath);
                }
            } catch (_) {
            }
        }
    }
}
