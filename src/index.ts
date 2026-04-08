import 'dotenv/config';
import {runHttpServer} from "./core/http-server.js";
import {AgentWorker} from "./core/worker.js";

// Thực thi
runHttpServer()

AgentWorker.runInBackGround();
