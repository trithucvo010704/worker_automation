import 'dotenv/config';
import {runHttpServer} from "./core/http-server.js";
import {AgentWorker} from "./core/worker.js";

// Thực thi
runHttpServer();

// Trong kịch bản ĐATN, Spring Boot gọi qua REST /execute-flow nên không bắt buộc dùng Websocket
if (process.env.WS_ENABLE === 'true') {
    AgentWorker.runInBackGround();
} else {
    console.log("WebSocket Worker is DISABLED. Running in Local REST Sidecar mode.");
}
