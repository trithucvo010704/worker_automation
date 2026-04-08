import {Page} from "puppeteer-core";

import {BrowserActions} from "./brower.js";
import {ChromeProcessor} from "./chrome.js";
import PQueue from "p-queue";
import puppeteer from "puppeteer";
import {io, Socket} from "socket.io-client";
import {ChildProcess} from "child_process";

class AgentJobProxy {
    protocol: string;
    host: string;
    port: string;
    user: string;
    passwd: string;
}

class AgentJobFlow {
    normalized_flow: {
        nodes: { [key: string]: any };
        endNodeId: string;
        startNodeId: string;
    };
}

class AgentJobFlowNode {
    name: string;
    value: FlowNodeValue | null;
    nodeType: string;
    edges: string[];
    id?: string;
}

export class FlowNodeValue {
    duration?: number;
    timeout?: number;
    url?: string;
    selector?: string;
    speed?: number;
    script?: string;
    text?: string;
    attribute?: string;
    target_selector?: string;
}

class AgentJob {
    profile: { port: number, id: string, proxy: AgentJobProxy };
    flow: AgentJobFlow;
    id: string;
}

class AgentJobResult {
    job: AgentJob;
    result: any[];
    result_status: boolean;
    error_log: string;
    node_error: any;
}

export class AgentJobRunner {
    protected job: AgentJob;
    protected job_result: AgentJobResult;
    protected socket: Socket;
    protected process: ChildProcess;

    constructor(socket: Socket, job: AgentJob) {
        this.job = job;
        this.socket = socket;
        this.job_result = new AgentJobResult();
        this.job_result.job = job;
    }

    async runProcess() {
        const port = +this.job.profile.port;
        const profileId = this.job.profile.id;
        const proxy = this.job.profile.proxy;
        const proxyUrl = `${proxy.protocol}://${proxy.host}:${proxy.port}`;
        this.process = await ChromeProcessor.run(`Profile ${profileId}`, port, proxyUrl);
        const browser = await puppeteer.connect({
            browserURL: `http://127.0.0.1:${port}`, defaultViewport: null
        });
        const page: Page = await browser.newPage();
        await page.authenticate({
            username: proxy.user,
            password: proxy.passwd,
        });
        try {
            await page.goto("https://www.browserscan.net/bot-detection", {
                waitUntil: "networkidle2"
            });
            await this.executeWorkFlow(page);
        } catch (e) {
            this.job_result.result = null;
            this.job_result.result_status = false;
            this.job_result.error_log = e.message;
            throw e;
        } finally {
            this.socket.emit('web_simulator:jobs:done', this.job_result);
            await page.close();
            await browser.disconnect();
        }
    }

    async executeWorkFlow(page: Page) {
        const workflow = this.job.flow.normalized_flow;
        const startNodeId = workflow.startNodeId;
        const endNodeId = workflow.endNodeId;
        const nodes = workflow.nodes;

        let cNodeId = startNodeId;
        const actions = new BrowserActions(page);
        const results = [];

        while (cNodeId !== endNodeId) {
            const node: AgentJobFlowNode = nodes[cNodeId];
            try {
                console.log(node.name, node.value);
                const result = await actions[node.name](node.value);
                results.push(result);
                cNodeId = node.edges[0]
            } catch (e) {
                this.job_result.result = results;
                this.job_result.result_status = false;
                this.job_result.error_log = e.message;
                node.id = cNodeId;
                this.job_result.node_error = node;
                break;
            }
        }
        this.job_result.result = results;
        this.job_result.result_status = true;
    }

}

export class AgentWorker {
    protected socket: Socket;
    protected queue: PQueue;
    private readonly machineMac: string;

    constructor() {
        const numProcess = parseInt(process.env.MAX_PROCESSOR || '4');
        const interval = parseInt(process.env.INTERVAL_PROCESSOR || '1000');
        this.queue = new PQueue({
            concurrency: numProcess,
            intervalCap: numProcess,
            interval: interval
        });
        this.machineMac = process.env.MAC;
        console.log("MAC_MACHINE: ", this.machineMac);

    }

    stop() {
        this.queue.clear();
        if (!this.socket) {
            return;
        }
        this.socket.close();
    }

    async start() {
        if (!this.machineMac) {
            throw new Error("MAC not found");
        }
        const wsEndpoint = process.env.WS_ENDPOINT || 'http://127.0.0.1:3000';
        this.socket = io(wsEndpoint, {
            path: process.env.WS_PATH || "/web-simulator",
            transports: ["websocket"],
            timeout: 30000,
            auth: {
                token: `Bearer ${this.machineMac}`
            },
            reconnectionDelay: 10000,
            reconnectionDelayMax: 20000,
            reconnectionAttempts: 5,
            reconnection: true
        });
        this.socket.on('connect', () => {
            console.log('Machine connected!');
        });

        this.socket.on("web_simulator:jobs:execute", (job: AgentJob) => {
            this.queue.add(() => {
                const runner = new AgentJobRunner(this.socket, job);
                runner.runProcess().then(() => {
                    console.log("done job - " + job.id);
                });
            });
        });
        this.socket.on("connect_error", (error: { message: any; }) => {
            console.error(`connect_error: ${error.message}`);
        });
        this.socket.on('disconnect', () => {
            console.log('Machine disconnected!');
        });
    }

    static runInBackGround() {
        const worker = new AgentWorker();
        worker.start().catch(console.error);
        // Graceful shutdown
        process.on('SIGINT', () => {
            console.log('Shutting down worker...');
            worker.stop();
            process.exit(0);
        });
    }
}
