import axios from "axios";
import * as fs from "fs";
import * as path from "path";
import WebSocket from "ws";

import {normalizeProfileDir, ProfileRegistry} from "./browser/profile-registry.js";
import {normalizeFacebookPostUrl} from "./scanner/facebook-group-scanner.js";
import {runFlow} from "./flow-executor.js";
import {CallbackKind, WorkerCallbackDispatcher} from "./callback-queue.js";
import {sleepTimeout} from "../shared/utils.js";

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

export type FlowResult = {
    status: number;
    message: string;
    screenshot?: string | null;
    postedUrl?: string | null;
    resultJson?: string | null;
    node_error?: any;
    domTree?: string | null;
};

const POST_FLOW_ACTION_BY_NODE_ID: Record<string, string> = {
    open_box: "FB_OPEN_BOX",
    type_hook: "FB_TYPE_HOOK",
    paste_body: "FB_PASTE_BODY",
    click_post: "FB_CLICK_POST"
};

/**
 * L-20: actionName ổn định nằm trong node.value theo flow contract, không phải node.name
 * (node.name chỉ là tên handler runtime như `enter_input`). Worker cũ vẫn được hỗ trợ bằng
 * map node id của bốn bước post hiện hành.
 */
export function resolveFailureActionName(nodeError: any): string | undefined {
    const explicit = nodeError?.value?.actionName;
    if (typeof explicit === "string") {
        const normalized = explicit.trim();
        if (/^[A-Z][A-Z0-9_]{1,99}$/.test(normalized)) {
            return normalized;
        }
    }
    const nodeId = typeof nodeError?.id === "string" ? nodeError.id.trim() : "";
    return POST_FLOW_ACTION_BY_NODE_ID[nodeId];
}

export function buildWorkerFailurePayload(result: FlowResult) {
    return {
        message: result.message,
        screenshotBase64: result.screenshot,
        domTree: result.domTree,
        nodeId: result.node_error?.id,
        actionName: resolveFailureActionName(result.node_error),
        nodeError: result.node_error
    };
}

export function selectNewFacebookPostUrl(input: {
    currentUrl: string | null | undefined;
    hrefs: string[];
    baselineUrls: Iterable<string>;
    targetUrl: string;
}): string {
    const baseline = new Set(Array.from(input.baselineUrls)
        .map(url => normalizeFacebookPostUrl(url))
        .filter((url): url is string => Boolean(url)));
    const groupId = extractFacebookGroupIdentifier(input.targetUrl);
    const belongsToTarget = (url: string) => !groupId || url.includes(`/groups/${groupId}/`);
    const isFreshPost = (url: string | null): url is string =>
        Boolean(url && looksLikeFacebookPostUrl(url) && belongsToTarget(url) && !baseline.has(url));

    const currentUrl = normalizeFacebookPostUrl(input.currentUrl);
    if (isFreshPost(currentUrl)) {
        return currentUrl;
    }

    const freshCandidates = Array.from(new Set(input.hrefs
        .map(href => normalizeFacebookPostUrl(href))
        .filter(isFreshPost)));
    return freshCandidates[0] || input.targetUrl;
}

export function looksLikeFacebookPostUrl(url: string | null) {
    if (!url) return false;
    return /\/groups\/[^/]+\/posts\/[^/?#]+\/?$|\/permalink\/[^/?#]+\/?$|story_fbid=|[?&]set=gm\./.test(url);
}

export function facebookPostVerificationNeedle(content: string | null | undefined) {
    return String(content || "")
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .replace(/[^a-z0-9]/gi, "")
        .toLowerCase()
        .slice(0, 48);
}

function extractFacebookGroupIdentifier(targetUrl: string) {
    try {
        const parsed = new URL(targetUrl);
        return parsed.pathname.match(/^\/groups\/([^/]+)/)?.[1] || null;
    } catch {
        return null;
    }
}

const CONFIG_PATH = path.resolve(process.env.WORKER_CONFIG_PATH || path.join(process.cwd(), "worker-config.json"));
const DEVICE_ID_PATH = path.resolve(
    process.env.WORKER_DEVICE_ID_PATH || path.join(process.cwd(), "worker-device-id.txt"));
const WORKER_DATA_DIR = path.resolve(
    process.env.WORKER_DATA_DIR || path.join(process.cwd(), "worker-chrome-data"));
const WORKER_PROFILE = (process.env.WORKER_CHROME_PROFILE || "Default").trim() || "Default";
/** Khoá profile mặc định, khớp với resolveWorkerProfile() ở http-server và desktop/main. */
const DEFAULT_PROFILE_KEY = "default";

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
    /**
     * L-07: một dispatcher duy nhất cho cả tiến trình. Dùng chung file hàng đợi nên
     * không được tạo nhiều bản song song (tránh ghi đè lẫn nhau).
     */
    private static callbackDispatcher: WorkerCallbackDispatcher | null = null;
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
        // Singleton đang chạy giữ config cũ trong bộ nhớ (this.config là readonly, gán một lần
        // lúc khởi tạo). Không làm mới thì worker vẫn dùng token cũ, WebSocket kẹt RECONNECTING
        // và backend thấy thiết bị OFFLINE mãi — trong khi người dùng đã thấy báo "pair thành công".
        AgentWorker.reloadConfig();
        return WorkerConfigStore.status();
    }

    /**
     * Dựng lại singleton bằng config vừa lưu để việc ghép thiết bị có hiệu lực ngay,
     * không cần khởi động lại tiến trình worker.
     */
    static reloadConfig() {
        const current = AgentWorker.singleton;
        if (current) {
            current.stop();
            AgentWorker.singleton = null;
        }
        return AgentWorker.runInBackGround();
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
        const key = (profileKey || "").trim() || DEFAULT_PROFILE_KEY;
        // Luôn báo trạng thái theo profileKey. Nhánh cũ chuyển riêng "default" sang endpoint
        // device-level legacy, nên bản ghi WorkerProfile mặc định không bao giờ rời trạng thái
        // LOGIN_REQUIRED — chặn tạo FacebookAccount, gán target, preflight và chiến dịch.
        await worker.postWorker("/api/worker/profiles/status", {
            profileKey: key,
            status: profileReady ? "READY" : "LOGIN_REQUIRED",
            message: profileReady ? "Worker profile ready" : "Worker profile needs Facebook login"
        });
        // Giữ tương thích ngược với cờ profileReady cấp thiết bị.
        await worker.postWorker("/api/worker/profile-status", {
            profileReady,
            message: profileReady ? "Worker profile ready" : "Worker profile needs Facebook login"
        }).catch(() => undefined);
    }

    async start() {
        if (this.stopRequested) return;
        // L-07: worker vừa khởi động lại — kết quả job của phiên trước còn nằm trên đĩa.
        const dispatcher = AgentWorker.callbacks();
        const pending = dispatcher.pendingCount();
        if (pending > 0) {
            console.log(`[worker] CALLBACK_QUEUE_RESUMED Còn ${pending} callback tồn từ phiên trước, sẽ gửi lại`);
        }
        dispatcher.startBackgroundFlush();
        dispatcher.flush().catch(() => undefined);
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
            // L-07: backend vừa sống lại — đẩy ngay các callback còn tồn trên đĩa.
            AgentWorker.callbacks().flush().catch((error) => {
                console.error(`[worker] CALLBACK_FLUSH_FAILED ${error?.message || error}`);
            });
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
                await this.failJob(job.jobId, buildWorkerFailurePayload(result));
            }
        } catch (error: any) {
            // L-07: nhánh này từng gọi failJob mà bản thân failJob lại ném khi backend chết,
            // nên kết quả job mất trắng. Nay failJob đi qua hàng đợi bền vững và không ném.
            console.error(`[worker] JOB_HANDLER_FAILED Job ${job.jobId} lỗi ngoài vòng flow: ${error?.message || error}`);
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

        // L-11: vòng lặp node, hàm validate và chỗ thu bằng chứng nằm trong flow-executor
        // dùng chung với REST sidecar `/execute-flow`. Phần riêng của WS worker (postedUrl,
        // resultJson, trạng thái duyệt bài) đi qua hook afterFlow vì cần `page` còn sống.
        let postUrlsBeforeSubmit: string[] | null = null;
        const outcome = await runFlow({
            workflow: job.flow.normalized_flow,
            runtime: this.resolveRuntimeProfile(job, profileId),
            logPrefix: "[worker]",
            dialect: "worker",
            beforeNode: async (page, node) => {
                if (job.type === "FACEBOOK_POST" && node.name === "click_facebook_post_button") {
                    postUrlsBeforeSubmit = await this.collectFacebookPostUrls(page);
                }
            },
            afterFlow: async (page) => ({
                postedUrl: await this.resolvePostedUrl(page, job, postUrlsBeforeSubmit),
                postState: await this.detectFacebookPostState(page)
            })
        });

        if (outcome.status !== 1) {
            return {
                status: 0,
                message: outcome.fatal ? (outcome.message || "Fatal worker error") : outcome.message,
                node_error: outcome.nodeError,
                domTree: outcome.domTree,
                screenshot: outcome.screenshot
            };
        }
        const postedUrl = outcome.extra.postedUrl ?? null;
        if (job.type === "FACEBOOK_POST" && !looksLikeFacebookPostUrl(normalizeFacebookPostUrl(postedUrl))) {
            return {
                status: 0,
                message: "POST_SUBMISSION_UNVERIFIED: Facebook đã đóng composer nhưng Worker chưa xác minh được permalink",
                node_error: {
                    id: "screenshot",
                    name: "take_screenshot",
                    value: {actionName: "FB_CLICK_POST"}
                },
                screenshot: outcome.screenshot
            };
        }
        return {
            status: 1,
            message: outcome.extra.postState === "PENDING_APPROVAL"
                ? "Flow executed successfully; Facebook group post may be pending approval"
                : "Flow executed successfully",
            screenshot: outcome.screenshot,
            postedUrl: postedUrl ?? job.targetUrl,
            resultJson: this.extractResultJson(job, outcome.results)
        };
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

    /**
     * L-11: bộ luật an toàn cho flow nhận qua mạng KHÔNG còn bản riêng ở đây.
     * `runFlow()` gọi `assertFlowGraphSafe(workflow, "worker")` trong flow-executor —
     * cùng luật với REST sidecar `/execute-flow`, chỉ khác bộ thông điệp lỗi.
     * Cố tình không để lại wrapper private để không mọc lại điểm validate thứ hai.
     */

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

    private async collectFacebookPostUrls(page: any): Promise<string[]> {
        const hrefs: string[] = await page.evaluate(() => {
            return Array.from(document.querySelectorAll("a[href]"))
                .map(anchor => (anchor as HTMLAnchorElement).href)
                .filter(Boolean);
        }).catch(() => [] as string[]);
        return hrefs
            .map(href => normalizeFacebookPostUrl(href))
            .filter((href): href is string => Boolean(href && looksLikeFacebookPostUrl(href)));
    }

    private async resolvePostedUrl(
        page: any,
        job: BackendJobMessage,
        postUrlsBeforeSubmit: Iterable<string> | null
    ): Promise<string> {
        if (job.type !== "FACEBOOK_POST") {
            return job.targetUrl;
        }
        if (!postUrlsBeforeSubmit) {
            return job.targetUrl;
        }
        const hrefs = await this.collectFacebookPostUrls(page);
        const selected = selectNewFacebookPostUrl({
            currentUrl: page.url(),
            hrefs,
            baselineUrls: postUrlsBeforeSubmit,
            targetUrl: job.targetUrl
        });
        if (looksLikeFacebookPostUrl(normalizeFacebookPostUrl(selected))) {
            return selected;
        }

        const navigatedUrl = await this.openSubmittedFacebookPost(page, job);
        return looksLikeFacebookPostUrl(normalizeFacebookPostUrl(navigatedUrl))
            ? navigatedUrl
            : job.targetUrl;
    }

    private async openSubmittedFacebookPost(page: any, job: BackendJobMessage): Promise<string | null> {
        const needle = facebookPostVerificationNeedle(job.content);
        const groupId = extractFacebookGroupIdentifier(job.targetUrl);
        if (!needle || !groupId) {
            return null;
        }

        const clicked = await page.evaluate((expectedNeedle: string, expectedGroupId: string) => {
            const normalize = (value: string | null | undefined) => String(value || "")
                .normalize("NFD")
                .replace(/[\u0300-\u036f]/g, "")
                .replace(/[^a-z0-9]/gi, "")
                .toLowerCase();
            const leaves = Array.from(document.querySelectorAll("div, span"))
                .filter(element => normalize(element.textContent).includes(expectedNeedle))
                .sort((left, right) =>
                    (left.textContent || "").length - (right.textContent || "").length);
            let container: Element | null = leaves[0] || null;
            for (let depth = 0; container && depth < 12; depth += 1) {
                const timestamp = Array.from(container.querySelectorAll("a[href]")).find(anchor => {
                    const target = anchor as HTMLAnchorElement;
                    const href = target.href;
                    return (target.textContent || "").trim().length > 10
                        && href.includes(`/groups/${expectedGroupId}`)
                        && href.includes("#?");
                }) as HTMLElement | undefined;
                if (timestamp) {
                    timestamp.click();
                    return true;
                }
                container = container.parentElement;
            }
            return false;
        }, needle, groupId).catch(() => false);
        if (!clicked) {
            return null;
        }

        const deadline = Date.now() + 5000;
        while (Date.now() < deadline) {
            const currentUrl = normalizeFacebookPostUrl(page.url());
            if (currentUrl && looksLikeFacebookPostUrl(currentUrl)
                    && currentUrl.includes(`/groups/${groupId}/`)) {
                return currentUrl;
            }
            await sleepTimeout(250);
        }
        return null;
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

    private async progressJob(jobId: string, payload: any) {
        await this.sendCallback("progress", `/api/worker/jobs/${jobId}/progress`, payload);
    }

    private async completeJob(jobId: string, payload: any) {
        await this.sendCallback("complete", `/api/worker/jobs/${jobId}/complete`, payload);
    }

    private async failJob(jobId: string, payload: any) {
        await this.sendCallback("fail", `/api/worker/jobs/${jobId}/fail`, payload);
    }

    /**
     * L-07: mọi callback job đi qua dispatcher có retry + hàng đợi bền vững.
     * Không bao giờ ném — backend chết không được phép làm mất kết quả job.
     */
    private async sendCallback(kind: CallbackKind, pathname: string, payload: any) {
        return AgentWorker.callbacks().send(kind, pathname, payload);
    }

    private async postWorker(pathname: string, payload: any) {
        // Trạng thái profile là best-effort và nằm trên đường request đồng bộ của
        // /connect-worker, nên chỉ thử 2 lượt để không treo endpoint cục bộ.
        const result = await AgentWorker.callbacks().send("profile", pathname, payload, {maxInlineAttempts: 2});
        if (!result.delivered) {
            throw new Error(`WORKER_CALLBACK_FAILED:${pathname}:${result.lastError || "unknown"}`);
        }
    }

    /** POST thô tới backend — điểm duy nhất chạm mạng, dispatcher bọc retry quanh nó. */
    private static async rawPost(pathname: string, payload: any) {
        // Đọc lại config mỗi lần gửi: sau khi ghép lại thiết bị (L-43) các bản ghi còn tồn
        // trong hàng đợi phải dùng token MỚI, nếu không sẽ 401 vĩnh viễn.
        const config = AgentWorker.singleton?.config ?? WorkerConfigStore.load();
        if (!config?.workerToken) {
            throw new Error("Worker chưa được pair. Hãy tạo pairing code trên HRM rồi kết nối thiết bị.");
        }
        await axios.post(`${config.backendUrl}${pathname}`, payload, {
            headers: {
                Authorization: `Bearer ${config.workerToken}`
            },
            timeout: 30000
        });
    }

    static callbacks() {
        if (!AgentWorker.callbackDispatcher) {
            AgentWorker.callbackDispatcher = new WorkerCallbackDispatcher({
                post: (pathname, payload) => AgentWorker.rawPost(pathname, payload),
                queuePath: process.env.WORKER_CALLBACK_QUEUE_PATH
            });
        }
        return AgentWorker.callbackDispatcher;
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
        // Luôn báo trạng thái theo profileKey, kể cả khi WORKER_PROFILE_KEY không được đặt.
        // Trước đây nhánh này bị bỏ qua với cấu hình mặc định, khiến bản ghi WorkerProfile
        // kẹt LOGIN_REQUIRED vĩnh viễn và chặn toàn bộ luồng chiến dịch.
        const profileKey = (process.env.WORKER_PROFILE_KEY || "").trim() || DEFAULT_PROFILE_KEY;
        await this.postWorker("/api/worker/profiles/status", {
            profileKey,
            status: hasCookies ? "READY" : "LOGIN_REQUIRED",
            message
        });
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
}
