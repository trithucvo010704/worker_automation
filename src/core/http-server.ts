import puppeteer from "puppeteer-core";
import {generateMac, sleepTimeout} from "../shared/utils.js";
import express from 'express';
import cors from 'cors';
import * as fs from 'fs';
import * as path from 'path';

import {ChromeProcessor} from "./chrome.js";
import {AgentWorker, WorkerConfigStore} from "./worker.js";
import {BrowserActions} from "./brower.js";
import {collectRedactedDomSnapshot} from "../shared/dom-redaction.js";
import {normalizeProfileDir} from "./browser/profile-registry.js";

export const app = express();
const port = Number(process.env.WORKER_PORT || 3000);
export const WORKER_HTTP_HOST = process.env.WORKER_HOST || '127.0.0.1';
const allowedOrigins = (process.env.WORKER_ALLOWED_ORIGINS
    || 'http://localhost:3000,http://localhost:3001,http://localhost:3002,http://127.0.0.1:3000,http://127.0.0.1:3001,http://127.0.0.1:3002,https://hrm.votrithuc.click,https://hrm-dashboard-pi.vercel.app')
    .split(',')
    .map(origin => origin.trim())
    .filter(Boolean);
const localToken = process.env.WORKER_LOCAL_TOKEN || '';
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

export function assertSafeFlow(flow: any) {
    const workflow = flow?.normalized_flow;
    const nodes = workflow?.nodes;
    if (!nodes || typeof nodes !== 'object') {
        throw new Error('Missing flow.normalized_flow.nodes');
    }
    if (Object.keys(nodes).length === 0) {
        throw new Error('flow.normalized_flow.nodes must not be empty');
    }
    if (!workflow.startNodeId || !workflow.endNodeId) {
        throw new Error('flow.normalized_flow.startNodeId and endNodeId are required');
    }
    if (!nodes[workflow.startNodeId]) {
        throw new Error('flow.normalized_flow.startNodeId does not exist in nodes');
    }
    if (!nodes[workflow.endNodeId]) {
        throw new Error('flow.normalized_flow.endNodeId does not exist in nodes');
    }
    const unsafeNode = Object.values(nodes).find((node: any) => node?.name === 'execute_script');
    if (unsafeNode) {
        throw new Error('execute_script is disabled for network-delivered flows');
    }
    for (const [nodeId, node] of Object.entries(nodes)) {
        const current = node as any;
        if (!current || typeof current !== 'object' || typeof current.name !== 'string') {
            throw new Error(`Invalid workflow node: ${nodeId}`);
        }
        if (!Array.isArray(current.edges)) {
            throw new Error(`Workflow node ${nodeId} edges must be an array`);
        }
        if (nodeId !== workflow.endNodeId && current.edges.length === 0) {
            throw new Error(`Workflow node ${nodeId} must point to the next node`);
        }
        for (const edge of current.edges) {
            if (!nodes[edge]) {
                throw new Error(`Workflow node ${nodeId} points to missing node ${edge}`);
            }
        }
    }
    const visited = new Set<string>();
    let cursor = workflow.startNodeId;
    while (cursor !== workflow.endNodeId) {
        if (visited.has(cursor)) {
            throw new Error('Workflow first-edge path contains a loop');
        }
        visited.add(cursor);
        cursor = nodes[cursor].edges[0];
    }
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
    } catch (e) {
        res.status(400).json({status: 0, message: e.message});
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

    const chromePath = process.env.CHROME_PATH
        || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
    const runtime = resolveWorkerProfile(profileKey);

    console.log(`[execute-flow] Starting with worker profile: ${runtime.profileKey}`);

    // Xóa lock files trước khi launch
    for (const lockName of ['lockfile', 'SingletonLock', 'SingletonSocket', 'SingletonCookie']) {
        const lockPath = path.join(runtime.userDataDir, lockName);
        try { if (fs.existsSync(lockPath)) { fs.unlinkSync(lockPath); console.log(`[execute-flow] Deleted: ${lockName}`); } } catch (_) {}
    }

    let browser = null;

    try {
        browser = await puppeteer.launch({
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

        const pages = await browser.pages();
        const page = pages.length > 0 ? pages[0] : await browser.newPage();
        console.log(`[execute-flow] Chrome launched, starting flow...`);

        // Execute flow
        const workflow = flow.normalized_flow;
        let cNodeId = workflow.startNodeId;
        const actions = new BrowserActions(page);
        const results: any[] = [];
        let errorLog = null;
        let nodeError = null;

        let domTree = null;

        while (cNodeId !== workflow.endNodeId) {
            const node = workflow.nodes[cNodeId];
            try {
                console.log(`[execute-flow] Node: ${node.name}`, node.value);
                const handler = (actions as any)[node.name];
                if (typeof handler !== 'function') {
                    throw new Error(`Unsupported worker action: ${node.name}`);
                }
                const result = await handler.call(actions, node.value);
                results.push(result);
                cNodeId = node.edges[0];
            } catch (e) {
                errorLog = e.message;
                nodeError = {...node, id: cNodeId};
                console.error(`[execute-flow] ❌ Error at node ${cNodeId}: ${e.message}`);
                
                // Thu thập bằng chứng cho Agent 3 (Vision) chẩn đoán lỗi
                try {
                    console.log(`[execute-flow] 📸 Capturing error snapshot & DOM tree for Vision Agent...`);
                    domTree = await page.evaluate(collectRedactedDomSnapshot);
                    const stuckScreenshot = await page.screenshot({ encoding: 'base64', fullPage: false });
                    results.push(stuckScreenshot);
                } catch (snapErr) {
                    console.error(`[execute-flow] Failed to capture snapshot:`, snapErr);
                }
                break;
            }
        }

        let screenshot = null;
        const lastResult = results[results.length - 1];
        if (typeof lastResult === 'string' && lastResult.length > 1000) {
            screenshot = lastResult;
        }

        await browser.close();

        if (errorLog) {
            console.log(`[execute-flow] ❌ Flow failed at node: ${nodeError?.name}`);
            res.json({status: 0, message: errorLog, node_error: nodeError, result: results, domTree});
        } else {
            console.log(`[execute-flow] ✅ Flow completed successfully`);
            res.json({status: 1, message: 'Flow executed successfully', screenshot, result: results});
        }
    } catch (err) {
        console.error(`[execute-flow] ❌ Fatal error:`, err);
        if (browser) try { await browser.close(); } catch (_) {}
        res.json({status: 0, message: err.message || 'Unknown error'});
    }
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
