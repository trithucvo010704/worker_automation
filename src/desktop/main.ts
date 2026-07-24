import {app, BrowserWindow, ipcMain, Menu, nativeImage, session, shell, Tray} from "electron";
import * as path from "path";

const LOCAL_ORIGIN = "file://";
const LOOPBACK = "http://127.0.0.1:3000";
let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;

function isTrustedSender(url: string) {
    return url.startsWith(LOCAL_ORIGIN);
}

function assertTrustedSender(event: Electron.IpcMainInvokeEvent) {
    if (!isTrustedSender(event.senderFrame.url)) {
        throw new Error("Nguồn gọi không được phép");
    }
}

function cleanText(value: unknown, max: number) {
    const text = String(value || "").trim();
    if (!text || text.length > max) throw new Error("Dữ liệu không hợp lệ");
    return text;
}

async function localRequest(pathname: string, options?: RequestInit) {
    const response = await fetch(`${LOOPBACK}${pathname}`, {
        ...options,
        headers: {"Content-Type": "application/json", ...(options?.headers || {})}
    });
    const body = await response.json().catch(() => ({status: 0, message: `HTTP ${response.status}`}));
    if (!response.ok || body?.status === 0) {
        throw new Error(body?.message || `HTTP ${response.status}`);
    }
    return body;
}

function createWindow() {
    mainWindow = new BrowserWindow({
        width: 1080,
        height: 760,
        minWidth: 820,
        minHeight: 620,
        show: false,
        title: "VTT Careers Worker",
        backgroundColor: "#f6f8fc",
        webPreferences: {
            preload: path.join(__dirname, "preload.js"),
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
            webSecurity: true
        }
    });
    mainWindow.removeMenu();
    mainWindow.loadFile(path.join(app.getAppPath(), "desktop", "index.html"));
    mainWindow.once("ready-to-show", () => mainWindow?.show());
    mainWindow.webContents.on("will-navigate", event => event.preventDefault());
    mainWindow.webContents.setWindowOpenHandler(({url}) => {
        if (url.startsWith("https://hrm.votrithuc.click") || url.startsWith("https://jobs.votrithuc.click")) {
            shell.openExternal(url);
        }
        return {action: "deny"};
    });
    mainWindow.on("close", event => {
        if (!(app as any).isQuitting) {
            event.preventDefault();
            mainWindow?.hide();
        }
    });
}

function createTray() {
    const icon = nativeImage.createFromDataURL(
        "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAIklEQVQ4T2NkoBAwUqifYdQABhqG/4eRDVQwUOEAjAwAANh2AxHhdcdQAAAAAElFTkSuQmCC"
    );
    tray = new Tray(icon);
    tray.setToolTip("VTT Careers Worker");
    tray.setContextMenu(Menu.buildFromTemplate([
        {label: "Mở Worker", click: () => { mainWindow?.show(); mainWindow?.focus(); }},
        {type: "separator"},
        {label: "Thoát", click: () => { (app as any).isQuitting = true; app.quit(); }}
    ]));
    tray.on("double-click", () => { mainWindow?.show(); mainWindow?.focus(); });
}

function registerIpc() {
    ipcMain.handle("worker:get-app-info", event => {
        assertTrustedSender(event);
        return {
            version: app.getVersion(),
            packaged: app.isPackaged,
            defaultBackendUrl: process.env.WORKER_DEFAULT_BACKEND_URL
                || (app.isPackaged ? "https://api.votrithuc.click" : "http://localhost:8080")
        };
    });
    ipcMain.handle("worker:get-status", async event => {
        assertTrustedSender(event);
        const [health, profile] = await Promise.all([
            localRequest("/health"),
            localRequest("/worker-profile-status")
        ]);
        return {health, profile};
    });
    ipcMain.handle("worker:pair", async (event, payload) => {
        assertTrustedSender(event);
        const backendUrl = cleanText(payload?.backendUrl, 200).replace(/\/$/, "");
        const code = cleanText(payload?.code, 120);
        const deviceName = cleanText(payload?.deviceName, 100);
        return localRequest("/pair-worker", {
            method: "POST",
            body: JSON.stringify({backendUrl, code, deviceName, platform: process.platform, appVersion: app.getVersion()})
        });
    });
    ipcMain.handle("worker:connect", async event => {
        assertTrustedSender(event);
        return localRequest("/connect-worker", {method: "POST", body: "{}"});
    });
    ipcMain.handle("worker:setup-profile", async (event, payload) => {
        assertTrustedSender(event);
        const profileKey = String(payload?.profileKey || "default").trim().slice(0, 100) || "default";
        return localRequest("/setup-profile", {method: "POST", body: JSON.stringify({profileKey})});
    });
    ipcMain.handle("worker:check-update", async event => {
        assertTrustedSender(event);
        if (!app.isPackaged || process.env.WORKER_UPDATE_ENABLED !== "true") {
            return {enabled: false, message: "Cập nhật tự động chỉ bật cho bản phát hành đã cấu hình nguồn update."};
        }
        const {autoUpdater} = await import("electron-updater");
        autoUpdater.autoDownload = false;
        const result = await autoUpdater.checkForUpdates();
        return {enabled: true, version: result?.updateInfo?.version || app.getVersion()};
    });
}

app.whenReady().then(async () => {
    process.chdir(app.getPath("userData"));
    process.env.WS_ENABLE = "true";
    const runtime = require("../index.js") as typeof import("../index.js");
    runtime.startWorkerRuntime();
    session.defaultSession.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));
    registerIpc();
    createWindow();
    createTray();
});

app.on("window-all-closed", () => {
    // Worker tiếp tục chạy ở system tray cho đến khi người dùng chọn Thoát.
});
app.on("before-quit", () => { (app as any).isQuitting = true; });
