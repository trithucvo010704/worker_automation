import puppeteer from "puppeteer-core";
import {generateMac, sleepTimeout} from "../shared/utils.js";
import express from 'express';
import cors from 'cors';
import * as fs from 'fs';
import * as path from 'path';

import {ChromeProcessor} from "./chrome.js";
import {AgentWorker, WorkerConfigStore} from "./worker.js";
import {assertFlowGraphSafe, runFlow} from "./flow-executor.js";
import {normalizeProfileDir} from "./browser/profile-registry.js";

export const app = express();
const port = Number(process.env.WORKER_PORT || 3000);
export const WORKER_HTTP_HOST = process.env.WORKER_HOST || '127.0.0.1';
const allowedOrigins = (process.env.WORKER_ALLOWED_ORIGINS
    || 'http://localhost:3000,http://localhost:3001,http://localhost:3002,http://127.0.0.1:3000,http://127.0.0.1:3001,http://127.0.0.1:3002,https://hrm.votrithuc.click,https://hrm-dashboard-pi.vercel.app')
    .split(',')
    .map(origin => origin.trim())
    .filter(Boolean);
const corsOptions = {
    origin(origin: string | undefined, callback: (err: Error | null, allow?: boolean) => void) {
        if (isCorsOriginAllowed(origin)) {
            callback(null, true);
            return;
        }
        callback(new Error('Origin is not allowed by worker CORS policy'));
    },
    optionsSuccessStatus: 200
};

app.use(cors(corsOptions));
app.use(express.json({limit: '10mb'}));

export function isCorsOriginAllowed(origin: string | undefined) {
    return !origin || allowedOrigins.includes(origin);
}

export function requireLocalToken(req: express.Request, res: express.Response, next: express.NextFunction) {
    const localToken = process.env.WORKER_LOCAL_TOKEN || '';
    if (!localToken) {
        return res.status(403).json({
            status: 0,
            message: 'WORKER_LOCAL_TOKEN is required for this endpoint'
        });
    }
    if (req.header('x-worker-local-token') !== localToken) {
        return res.status(401).json({status: 0, message: 'Not authenticated'});
    }
    next();
}

function isLegacyProfileEnabled() {
    return process.env.WORKER_ENABLE_LEGACY_PROFILE === 'true';
}

export function validateBackendUrl(backendUrl: string) {
    const allowed = (process.env.WORKER_BACKEND_ALLOWLIST
        || 'https://api.votrithuc.click,http://localhost:8080,http://localhost:8081,http://127.0.0.1:8080,http://127.0.0.1:8081')
        .split(',')
        .map(value => value.trim().replace(/\/$/, ''))
        .filter(Boolean);
    const normalized = String(backendUrl || '').trim().replace(/\/$/, '');
    if (!allowed.includes(normalized)) {
        throw new Error('Backend URL is not allowed for this worker');
    }
}

export type ConnectWorkerOperatorError = {
    httpStatus: number;
    code: string;
    message: string;
    logDetail: string;
};

function sanitizeConnectWorkerLogDetail(value: unknown) {
    return String(value || "Unknown connect-worker error")
        .replace(/Bearer\s+[^\s,;"']+/gi, "Bearer [redacted]")
        .replace(/((?:worker[_-]?token|authorization|pairing[_-]?code|token)["']?\s*[:=]\s*["']?)[^\s,;"']+/gi,
            "$1[redacted]")
        .replace(/([?&](?:token|code)=)[^&\s]+/gi, "$1[redacted]")
        .slice(0, 800);
}

/**
 * L-44: lỗi axios/callback là chi tiết nội bộ. Operator chỉ nhận code + hướng xử lý
 * ổn định; server log giữ status/network code đã lọc và không bao giờ chứa token.
 */
export function toConnectWorkerOperatorError(error: any): ConnectWorkerOperatorError {
    const raw = String(error?.message || error || "");
    const responseStatus = Number(error?.response?.status);
    const embeddedStatus = Number(raw.match(/(?:HTTP|status code)\s+(\d{3})/i)?.[1]);
    const status = Number.isFinite(responseStatus) && responseStatus > 0
        ? responseStatus
        : (Number.isFinite(embeddedStatus) && embeddedStatus > 0 ? embeddedStatus : null);
    const networkCode = String(error?.code || raw.match(
        /\b(ECONNABORTED|ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|ETIMEDOUT|EAI_AGAIN)\b/i
    )?.[1] || "").toUpperCase();
    const logDetail = sanitizeConnectWorkerLogDetail(
        [status ? `HTTP ${status}` : null, networkCode || null, raw].filter(Boolean).join(" | ")
    );

    if (/Worker chưa được pair/i.test(raw)) {
        return {
            httpStatus: 400,
            code: "WORKER_NOT_PAIRED",
            message: "Worker chưa được pair. Hãy tạo pairing code trên HRM rồi kết nối thiết bị.",
            logDetail
        };
    }
    if (status === 401) {
        return {
            httpStatus: 401,
            code: "WORKER_TOKEN_INVALID",
            message: "Token Worker không hợp lệ hoặc đã hết hiệu lực. Hãy ghép lại thiết bị bằng pairing code mới trên HRM.",
            logDetail
        };
    }
    if (status === 403) {
        return {
            httpStatus: 403,
            code: "WORKER_TOKEN_FORBIDDEN",
            message: "Token Worker không có quyền kết nối Backend. Hãy ghép lại thiết bị hoặc liên hệ quản trị viên.",
            logDetail
        };
    }
    if (networkCode === "ECONNABORTED" || networkCode === "ETIMEDOUT" || /timeout/i.test(raw)) {
        return {
            httpStatus: 504,
            code: "WORKER_BACKEND_TIMEOUT",
            message: "Backend phản hồi quá lâu. Hãy kiểm tra kết nối mạng và thử lại.",
            logDetail
        };
    }
    if (["ECONNREFUSED", "ECONNRESET", "EHOSTUNREACH", "ENETUNREACH", "ENOTFOUND", "EAI_AGAIN"]
        .includes(networkCode) || /network error|socket hang up/i.test(raw)) {
        return {
            httpStatus: 503,
            code: "WORKER_BACKEND_UNAVAILABLE",
            message: "Không thể kết nối tới Backend. Hãy kiểm tra Backend đang chạy và kết nối mạng, rồi thử lại.",
            logDetail
        };
    }
    return {
        httpStatus: 502,
        code: "WORKER_BACKEND_CONNECTION_FAILED",
        message: "Không thể kết nối Worker với Backend. Hãy kiểm tra cấu hình và thử lại.",
        logDetail
    };
}

/**
 * L-11: bộ luật an toàn giờ nằm trong flow-executor và dùng chung với WS worker.
 * Giữ nguyên tên hàm + nguyên văn thông điệp lỗi ('sidecar' dialect) để không đổi
 * hợp đồng của `/execute-flow` mà backend đang gọi.
 */
export function assertSafeFlow(flow: any) {
    assertFlowGraphSafe(flow?.normalized_flow, 'sidecar');
}

app.get('/get_mac', (req, res) => {
    if (!isLegacyProfileEnabled()) {
        return res.status(404).json({message: 'Legacy profile endpoint disabled', status: 0});
    }
    let mac = process.env.MAC;
    if (!mac) {
        res.status(400).json({message: 'MAC does not exist', status: 0});
    } else {
        res.json({data: {value: mac}, message: 'MAC exists', status: 1});
    }
});

app.post('/set_mac', requireLocalToken, (req, res) => {
    if (!isLegacyProfileEnabled()) {
        return res.status(404).json({message: 'Legacy profile endpoint disabled', status: 0});
    }
    try {
        let mac = generateMac(req.body.mac);
        AgentWorker.runInBackGround();
        res.json({data: {value: mac}, message: 'MAC created', status: 1});
    } catch (e) {
        res.status(400).json({message: e.message, status: 0});
    }
});

app.post('/open_profile', requireLocalToken, async (req, res) => {
    if (!isLegacyProfileEnabled()) {
        return res.status(404).json({message: 'Legacy profile endpoint disabled', status: 0});
    }
    const mac = process.env.MAC;
    const authMac = req.headers['x-machine-mac'];
    if (!authMac || authMac !== mac) {
        return res.status(401).send('Not authenticated');
    }
    const profile = req.body;
    const port = profile['port'];
    const proxy = profile['proxy'];
    try {
        await ChromeProcessor.run(`Profile_${profile['id']}`, port, proxy['url']);
        const browser = await puppeteer.connect({
            browserURL: `http://127.0.0.1:${port}`, defaultViewport: null
        });
        const page = await browser.newPage();
        await page.authenticate({username: proxy['user'], password: proxy['passwd']});
        await page.goto("https://www.browserscan.net/bot-detection", {waitUntil: "networkidle2"});
        res.json({status: 1, message: "Successfully"});
    } catch (err) {
        console.error(err);
        res.json({status: 0, message: "Failed"});
    }
});

app.get('/health', (req, res) => {
    res.json({
        status: 1,
        message: 'Worker is healthy',
        uptime: process.uptime(),
        appVersion: process.env.npm_package_version || 'dev',
        worker: AgentWorker.status()
    });
});

app.get('/pair-status', (req, res) => {
    res.json({status: 1, data: AgentWorker.status()});
});

app.post('/pair-worker', async (req, res) => {
    try {
        validateBackendUrl(req.body?.backendUrl);
        const status = await AgentWorker.pairWithBackend(req.body);
        res.json({status: 1, message: 'Worker paired successfully', data: status});
    } catch (e) {
        res.status(400).json({status: 0, message: e.message});
    }
});

app.post('/connect-worker', async (req, res) => {
    try {
        AgentWorker.runInBackGround();
        await AgentWorker.refreshProfileStatus();
        res.json({status: 1, message: 'Worker backend connection started', data: WorkerConfigStore.status()});
    } catch (error: any) {
        const operatorError = toConnectWorkerOperatorError(error);
        console.error(`[connect-worker] ${operatorError.code}: ${operatorError.logDetail}`);
        res.status(operatorError.httpStatus).json({
            status: 0,
            code: operatorError.code,
            message: operatorError.message
        });
    }
});

app.get('/operator/callbacks', requireLocalToken, (_req, res) => {
    try {
        const dispatcher = AgentWorker.callbacks();
        const deadLetters = dispatcher.listDeadLettersSanitized();
        res.json({
            status: 1,
            data: {
                pendingCount: dispatcher.pendingCount(),
                deadLetterCount: deadLetters.length,
                deadLetters
            }
        });
    } catch (error: any) {
        res.status(500).json({
            status: 0,
            message: `CALLBACK_QUEUE_UNREADABLE:${error?.message || error}`
        });
    }
});

app.post('/operator/callbacks/dead-letters/recover', requireLocalToken, (req, res) => {
    if (req.body?.confirm !== true) {
        return res.status(400).json({status: 0, message: 'confirm=true is required'});
    }
    if (!Array.isArray(req.body?.ids) || req.body.ids.length < 1 || req.body.ids.length > 100) {
        return res.status(400).json({status: 0, message: 'ids must contain between 1 and 100 callback ids'});
    }
    const ids = req.body.ids.map((id: unknown) => typeof id === 'string' ? id.trim() : '');
    if (ids.some((id: string) => !/^[A-Za-z0-9._:-]{1,200}$/.test(id))) {
        return res.status(400).json({status: 0, message: 'ids contains an invalid callback id'});
    }
    try {
        const dispatcher = AgentWorker.callbacks();
        const recovered = dispatcher.recoverDeadLetterIds([...new Set<string>(ids)]);
        const deadLetters = dispatcher.listDeadLettersSanitized();
        return res.json({
            status: 1,
            data: {
                recovered,
                pendingCount: dispatcher.pendingCount(),
                deadLetterCount: deadLetters.length
            }
        });
    } catch (error: any) {
        return res.status(500).json({
            status: 0,
            message: `CALLBACK_DEAD_LETTER_RECOVERY_FAILED:${error?.message || error}`
        });
    }
});

// ========================================
// Worker profile directory — RIÊNG cho Agent 2
// Không dùng chung Chrome User Data gốc (tránh lock conflict)
// Lần đầu: mở Chrome → login FB thủ công → cookie tự lưu
// Các lần sau: tái dùng profile đã login
// ========================================
const WORKER_DATA_DIR = path.resolve(
    process.env.WORKER_DATA_DIR || path.join(process.cwd(), 'worker-chrome-data'));
const WORKER_PROFILE = (process.env.WORKER_CHROME_PROFILE || 'Default').trim() || 'Default';

function resolveWorkerProfile(profileKey?: unknown) {
    const key = String(profileKey || '').trim();
    if (!key || key === 'default') {
        return {profileKey: 'default', userDataDir: WORKER_DATA_DIR, profileDirectory: WORKER_PROFILE};
    }
    return {
        profileKey: key,
        userDataDir: path.join(WORKER_DATA_DIR, 'profiles', normalizeProfileDir(key)),
        profileDirectory: WORKER_PROFILE
    };
}

function profileCookiePath(userDataDir: string, profileDirectory: string) {
    const profilePath = path.join(userDataDir, profileDirectory);
    return [path.join(profilePath, 'Cookies'), path.join(profilePath, 'Network', 'Cookies')]
        .find(candidate => fs.existsSync(candidate));
}

/**
 * Kiểm tra worker profile đã được setup chưa (đã login FB)
 */
app.get('/worker-profile-status', (req, res) => {
    const runtime = resolveWorkerProfile(req.query.profileKey);
    const profilePath = path.join(runtime.userDataDir, runtime.profileDirectory);
    const exists = fs.existsSync(profilePath);
    const cookiePath = profileCookiePath(runtime.userDataDir, runtime.profileDirectory);
    const hasCookies = Boolean(cookiePath);
    res.json({
        status: 1,
        pairing: WorkerConfigStore.status(),
        profileKey: runtime.profileKey,
        profilePath: runtime.userDataDir,
        profileExists: exists,
        hasCookies: hasCookies,
        cookiePath,
        message: hasCookies
            ? 'Worker profile ready (has cookies)'
            : 'Worker profile needs Facebook login. Call POST /setup-profile first.'
    });
});

/**
 * Mở Chrome với worker profile để login Facebook thủ công.
 * Gọi 1 lần duy nhất. Sau khi login xong, đóng Chrome bình thường.
 */
app.post('/setup-profile', async (req, res) => {
    const chromePath = process.env.CHROME_PATH
        || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';

    const runtime = resolveWorkerProfile(req.body?.profileKey);

    if (!fs.existsSync(runtime.userDataDir)) {
        fs.mkdirSync(runtime.userDataDir, {recursive: true});
    }

    try {
        const browser = await puppeteer.launch({
            executablePath: chromePath,
            headless: false,
            defaultViewport: null,
            args: [
                `--user-data-dir=${runtime.userDataDir}`,
                `--profile-directory=${runtime.profileDirectory}`,
                '--no-first-run',
                '--no-default-browser-check',
                '--disable-infobars',
                '--no-proxy-server'
            ]
        });

        // Mở Facebook cho user login
        const pages = await browser.pages();
        const page = pages[0] || await browser.newPage();
        await page.goto('https://www.facebook.com', {
            waitUntil: 'domcontentloaded',
            timeout: 30000
        }).catch((error) => {
            console.warn('[setup-profile] Facebook navigation did not finish in time; Chrome remains open for manual login:',
                error?.message || error);
        });

        res.json({
            status: 1,
            profileKey: runtime.profileKey,
            message: 'Chrome opened with worker profile. Please login to Facebook manually, then CLOSE Chrome when done. Cookies will be saved.'
        });

        // Đợi browser đóng (user tự đóng sau khi login)
        browser.on('disconnected', () => {
            console.log(`[setup-profile] Chrome closed. Worker profile ${runtime.profileKey} saved.`);
            const hasCookies = Boolean(profileCookiePath(runtime.userDataDir, runtime.profileDirectory));
            AgentWorker.reportNamedProfileStatus(runtime.profileKey, hasCookies)
                .then(() => console.log('[setup-profile] Worker profile status synchronized with backend.'))
                .catch((error) => console.error('[setup-profile] Could not synchronize profile status:', error?.message || error));
        });
    } catch (err) {
        console.error('[setup-profile] Error:', err);
        res.json({status: 0, message: err.message});
    }
});

/**
 * Execute Flow — Agent 2 (Social Poster) gọi từ Spring Boot.
 * Dùng worker profile riêng (đã login FB sẵn).
 */
app.post('/execute-flow', requireLocalToken, async (req, res) => {
    const {flow, profileKey} = req.body;

    if (!flow || !flow.normalized_flow) {
        return res.status(400).json({
            status: 0,
            message: 'Missing flow.normalized_flow in request body'
        });
    }
    try {
        assertSafeFlow(flow);
    } catch (error: any) {
        return res.status(400).json({status: 0, message: error.message});
    }

    const runtime = resolveWorkerProfile(profileKey);
    console.log(`[execute-flow] FLOW_REQUESTED Chạy flow với worker profile: ${runtime.profileKey}`);

    // L-11: dọn lock, mở Chrome, nạp shim __name (L-45), chạy vòng lặp node và thu bằng chứng
    // đều nằm trong flow-executor dùng chung với WS worker. Hình dạng response của endpoint
    // này giữ nguyên để không phá SocialPosterService phía backend.
    const outcome = await runFlow({
        workflow: flow.normalized_flow,
        runtime,
        logPrefix: '[execute-flow]',
        dialect: 'sidecar'
    });

    if (outcome.status === 1) {
        return res.json({
            status: 1,
            message: 'Flow executed successfully',
            screenshot: outcome.screenshot,
            result: outcome.results
        });
    }
    if (outcome.fatal) {
        return res.json({status: 0, message: outcome.message || 'Unknown error'});
    }
    return res.json({
        status: 0,
        message: outcome.message,
        node_error: outcome.nodeError,
        result: outcome.results,
        domTree: outcome.domTree
    });
});


let httpServer: ReturnType<typeof app.listen> | null = null;

export const runHttpServer = () => {
    if (httpServer) return httpServer;
    httpServer = app.listen(port, WORKER_HTTP_HOST, () => {
        console.log(`Machine app listening on http://${WORKER_HTTP_HOST}:${port}`);
        console.log(`Worker profile dir: ${WORKER_DATA_DIR}`);
    });
    return httpServer;
}
