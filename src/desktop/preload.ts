import {contextBridge, ipcRenderer} from "electron";

contextBridge.exposeInMainWorld("vttWorker", {
    getStatus: () => ipcRenderer.invoke("worker:get-status"),
    pair: (payload: {backendUrl: string; code: string; deviceName: string}) =>
        ipcRenderer.invoke("worker:pair", payload),
    connect: () => ipcRenderer.invoke("worker:connect"),
    setupProfile: (profileKey: string) => ipcRenderer.invoke("worker:setup-profile", {profileKey}),
    checkForUpdates: () => ipcRenderer.invoke("worker:check-update"),
    getAppInfo: () => ipcRenderer.invoke("worker:get-app-info")
});
