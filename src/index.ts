import 'dotenv/config';
import {runHttpServer} from "./core/http-server.js";
import {AgentWorker} from "./core/worker.js";

export function startWorkerRuntime() {
    const server = runHttpServer();
    if (process.env.WS_ENABLE === 'true') {
        try {
            AgentWorker.runInBackGround();
        } catch (error: any) {
            console.log(`[worker] Waiting for pairing: ${error?.message || error}`);
        }
    } else {
        console.log("WebSocket Worker is DISABLED. Running in Local REST Sidecar mode.");
    }
    return server;
}

if (require.main === module) {
    startWorkerRuntime();
}
