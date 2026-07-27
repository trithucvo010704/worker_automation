import * as fs from "fs";
import * as path from "path";

/**
 * Hàng đợi bền vững + retry có backoff cho callback Worker → Backend (L-07).
 *
 * Trước đây `postWorker` chỉ gọi `axios.post` một lần với timeout 30s. Backend down đúng
 * lúc `complete` là MẤT HẲN kết quả job, còn profile phía backend kẹt `BUSY`. Tệ hơn,
 * `catch` của `handleMessage` lại gọi `failJob` nên khi backend chết thì chính catch cũng ném.
 *
 * Chính sách ở đây:
 *  - `progress` / `profile`: best-effort. Retry trong tiến trình rồi bỏ qua, không ghi đĩa
 *    (mất một mốc tiến độ không làm mất kết quả).
 *  - `complete` / `fail`: BỀN VỮNG. Hết lượt retry trong tiến trình thì ghi ra đĩa và tiếp
 *    tục thử lại nền; worker restart vẫn đọc lại hàng đợi và gửi tiếp.
 *  - Lỗi VĨNH VIỄN (4xx nghiệp vụ) KHÔNG retry. Ba endpoint `/internal/**` phía backend nay
 *    trả 400 thay vì 200 khi không resolve được tenant — retry 400 mãi là vô nghĩa.
 */

export type CallbackKind = "progress" | "complete" | "fail" | "profile";

export type CallbackErrorClass = "TRANSIENT" | "AUTH" | "PERMANENT";

export type QueuedCallback = {
    id: string;
    kind: CallbackKind;
    pathname: string;
    payload: any;
    enqueuedAt: string;
    attempts: number;
    lastError?: string;
    trimmed?: boolean;
    deadLetteredAt?: string;
    deadLetterReason?: string;
};

export type DeadLetterSummary = {
    id: string;
    kind: CallbackKind;
    jobId: string | null;
    enqueuedAt: string;
    attempts: number;
    deadLetteredAt: string | null;
    reasonCode: string | null;
    trimmed: boolean;
};

export type CallbackSendResult = {
    delivered: boolean;
    queued: boolean;
    /** true khi backend từ chối vĩnh viễn — đã bỏ, không thử lại. */
    dropped: boolean;
    attempts: number;
    errorClass: CallbackErrorClass | null;
    lastError: string | null;
    /** true khi chỉ còn giữ trong RAM vì không thể ghi đĩa; sẽ mất nếu process chết. */
    memoryPending?: boolean;
    /** true khi callback đã được xác nhận nằm trên đĩa. */
    durable?: boolean;
};

/** Kind nào phải sống sót qua việc worker bị tắt giữa chừng. */
const DURABLE_KINDS: CallbackKind[] = ["complete", "fail"];

/** 4xx vẫn nên thử lại: quá hạn / quá sớm / bị bóp tốc độ. */
const RETRYABLE_CLIENT_STATUSES = [408, 425, 429];

/** Mã lỗi mạng của axios/node — không có response nghĩa là chưa chạm tới backend. */
const TRANSIENT_NETWORK_CODES = [
    "ECONNABORTED", "ECONNREFUSED", "ECONNRESET", "EHOSTUNREACH", "ENETDOWN",
    "ENETUNREACH", "ENOTFOUND", "EPIPE", "ETIMEDOUT", "EAI_AGAIN", "ERR_NETWORK"
];

export const DEFAULT_CALLBACK_QUEUE_PATH = path.resolve(
    process.env.WORKER_CALLBACK_QUEUE_PATH || path.join(process.cwd(), "worker-callback-queue.json"));

/**
 * Phân loại lỗi callback.
 *
 * - `PERMANENT`: backend đã trả lời và từ chối vì lý do nghiệp vụ (400/404/409/422...).
 *   Thử lại bao nhiêu lần cũng ra kết quả đó.
 * - `AUTH`: 401/403 — token có thể đã bị xoay vòng; ghép lại thiết bị là gửi được tiếp,
 *   nên vẫn giữ trong hàng đợi bền vững nhưng không quay vòng dồn dập.
 * - `TRANSIENT`: 5xx, timeout, mất mạng, backend chưa lên.
 */
export function classifyCallbackError(error: any): CallbackErrorClass {
    const status = error?.response?.status ?? error?.status;
    if (typeof status === "number") {
        if (status >= 500) return "TRANSIENT";
        if (RETRYABLE_CLIENT_STATUSES.includes(status)) return "TRANSIENT";
        if (status === 401 || status === 403) return "AUTH";
        if (status >= 400) return "PERMANENT";
        return "TRANSIENT";
    }
    const code = String(error?.code || "").toUpperCase();
    if (TRANSIENT_NETWORK_CODES.includes(code)) return "TRANSIENT";
    if (/timeout|socket hang up|network error/i.test(String(error?.message || ""))) return "TRANSIENT";
    // Không xác định được ⇒ coi là tạm thời. Ưu tiên KHÔNG mất kết quả job.
    return "TRANSIENT";
}

export function isRetryableCallbackError(error: any) {
    return classifyCallbackError(error) !== "PERMANENT";
}

/** Backoff luỹ thừa chặn trên 30s, jitter 20% — cùng dạng với backoff reconnect WebSocket. */
export function calculateCallbackRetryDelay(attempt: number, randomValue = Math.random()) {
    const safeAttempt = Math.max(1, Math.floor(Number.isFinite(attempt) ? attempt : 1));
    const baseDelay = Math.min(30000, 1000 * (2 ** Math.min(safeAttempt - 1, 5)));
    const jitterRange = Math.max(250, Math.floor(baseDelay * 0.2));
    const safeRandom = Math.min(Math.max(randomValue, 0), 0.999999);
    return baseDelay + Math.floor(safeRandom * jitterRange);
}

export type CallbackDispatcherOptions = {
    post: (pathname: string, payload: any) => Promise<any>;
    queuePath?: string;
    deadLetterPath?: string;
    /** Số lần thử ngay trong tiến trình trước khi rơi xuống hàng đợi đĩa. */
    maxInlineAttempts?: number;
    /** Số lần thử tối đa cho mỗi bản ghi trong hàng đợi trước khi bỏ. */
    maxQueuedAttempts?: number;
    maxQueueEntries?: number;
    maxEntryBytes?: number;
    sleep?: (ms: number) => Promise<void>;
    random?: () => number;
};

export class WorkerCallbackDispatcher {
    private readonly post: (pathname: string, payload: any) => Promise<any>;
    private readonly queuePath: string;
    private readonly deadLetterPath: string;
    private readonly maxInlineAttempts: number;
    private readonly maxQueuedAttempts: number;
    private readonly maxQueueEntries: number;
    private readonly maxEntryBytes: number;
    private readonly sleep: (ms: number) => Promise<void>;
    private readonly random: () => number;
    private flushTimer: NodeJS.Timeout | null = null;
    private flushing = false;
    private sequence = 0;
    /**
     * Fail-safe trong cùng process khi filesystem tạm thời không ghi được. Đây KHÔNG phải
     * durable storage; kết quả trả về phải nói rõ `memoryPending=true, durable=false`.
     */
    private readonly memoryFallback: QueuedCallback[] = [];

    constructor(options: CallbackDispatcherOptions) {
        this.post = options.post;
        this.queuePath = options.queuePath || DEFAULT_CALLBACK_QUEUE_PATH;
        this.deadLetterPath = options.deadLetterPath || `${this.queuePath}.dead-letter.json`;
        this.maxInlineAttempts = options.maxInlineAttempts ?? 4;
        this.maxQueuedAttempts = options.maxQueuedAttempts ?? 200;
        this.maxQueueEntries = options.maxQueueEntries ?? 200;
        this.maxEntryBytes = options.maxEntryBytes ?? 4 * 1024 * 1024;
        this.sleep = options.sleep ?? ((ms: number) => new Promise(resolve => setTimeout(resolve, ms)));
        this.random = options.random ?? Math.random;
    }

    /**
     * Gửi một callback. Không bao giờ ném — caller (handleMessage) không được chết vì
     * backend chết. Kết quả job được giữ lại trên đĩa nếu chưa gửi được.
     */
    async send(
        kind: CallbackKind,
        pathname: string,
        payload: any,
        options: {maxInlineAttempts?: number} = {}
    ): Promise<CallbackSendResult> {
        const maxInlineAttempts = Math.max(1, options.maxInlineAttempts ?? this.maxInlineAttempts);
        let attempts = 0;
        let errorClass: CallbackErrorClass | null = null;
        let lastError: string | null = null;

        while (attempts < maxInlineAttempts) {
            attempts += 1;
            try {
                await this.post(pathname, payload);
                if (attempts > 1) {
                    console.log(`[worker] CALLBACK_RETRY_OK Gửi lại thành công ${pathname} sau ${attempts} lượt`);
                }
                return {delivered: true, queued: false, dropped: false, attempts, errorClass: null, lastError: null};
            } catch (error: any) {
                errorClass = classifyCallbackError(error);
                lastError = this.describe(error);
                if (errorClass === "PERMANENT") {
                    if (this.isDurable(kind)) {
                        // Complete/fail không được biến mất chỉ vì backend từ chối. Đưa vào
                        // queue để background flush chuyển sang dead-letter có thể phục hồi.
                        break;
                    }
                    console.error(`[worker] CALLBACK_PERMANENT_REJECT Backend từ chối vĩnh viễn ${pathname}`
                        + ` (${lastError}) — không thử lại`);
                    return {delivered: false, queued: false, dropped: true, attempts, errorClass, lastError};
                }
                if (attempts < maxInlineAttempts) {
                    const delay = calculateCallbackRetryDelay(attempts, this.random());
                    console.warn(`[worker] CALLBACK_RETRY Lượt ${attempts}/${maxInlineAttempts} thất bại cho`
                        + ` ${pathname} (${errorClass}: ${lastError}) — thử lại sau ${delay}ms`);
                    await this.sleep(delay);
                }
            }
        }

        if (!this.isDurable(kind)) {
            console.warn(`[worker] CALLBACK_DROPPED_BEST_EFFORT Bỏ callback ${kind} ${pathname}`
                + ` sau ${attempts} lượt (${lastError}) — loại này không ghi hàng đợi`);
            return {delivered: false, queued: false, dropped: true, attempts, errorClass, lastError};
        }

        const storage = this.enqueue({
            id: this.nextId(),
            kind,
            pathname,
            payload,
            enqueuedAt: new Date().toISOString(),
            attempts,
            lastError: lastError ?? undefined
        });
        if (storage === "disk") {
            console.error(`[worker] CALLBACK_QUEUED Đã ghi ${kind} ${pathname} vào hàng đợi bền vững`
                + ` sau ${attempts} lượt thất bại (${lastError}) — kết quả job KHÔNG bị mất`);
            return {
                delivered: false, queued: true, dropped: false, attempts, errorClass, lastError,
                memoryPending: false, durable: true
            };
        }
        console.error(`[worker] CALLBACK_QUEUE_VOLATILE Không thể ghi ${kind} ${pathname} xuống đĩa;`
            + " đang giữ tạm trong RAM và sẽ thử lại, nhưng có thể mất nếu worker bị tắt");
        return {
            delivered: false, queued: false, dropped: false, attempts, errorClass,
            lastError: `${lastError || "callback failed"} | CALLBACK_PERSISTENCE_FAILED`,
            memoryPending: true, durable: false
        };
    }

    /** Đọc hàng đợi trên đĩa và thử gửi lại. An toàn khi gọi lặp lại. */
    async flush(): Promise<{delivered: number; dropped: number; remaining: number}> {
        if (this.flushing) {
            return {delivered: 0, dropped: 0, remaining: this.readQueue().length};
        }
        this.flushing = true;
        let delivered = 0;
        let dropped = 0;
        try {
            const diskPending = this.readQueue();
            const pending = [
                ...diskPending.map(entry => ({entry, source: "disk" as const})),
                ...this.memoryFallback.map(entry => ({entry, source: "memory" as const}))
            ];
            if (pending.length === 0) {
                return {delivered: 0, dropped: 0, remaining: 0};
            }
            console.log(`[worker] CALLBACK_FLUSH_START Đang gửi lại ${pending.length} callback tồn đọng`);
            for (const pendingEntry of pending) {
                const {entry, source} = pendingEntry;
                try {
                    await this.post(entry.pathname, entry.payload);
                    delivered += 1;
                    this.removeEntry(entry.id, source);
                    console.log(`[worker] CALLBACK_FLUSH_OK Đã gửi lại ${entry.kind} ${entry.pathname}`);
                } catch (error: any) {
                    const errorClass = classifyCallbackError(error);
                    entry.attempts += 1;
                    entry.lastError = this.describe(error);
                    if (errorClass === "PERMANENT") {
                        if (this.deadLetter(entry, source, `PERMANENT:${entry.lastError}`)) {
                            dropped += 1;
                            console.error(`[worker] CALLBACK_FLUSH_PERMANENT Đã chuyển ${entry.kind} ${entry.pathname}`
                                + ` sang dead-letter — backend từ chối vĩnh viễn (${entry.lastError})`);
                        }
                        continue;
                    }
                    if (entry.attempts >= this.maxQueuedAttempts) {
                        if (this.deadLetter(entry, source, `RETRY_EXHAUSTED:${entry.lastError}`)) {
                            dropped += 1;
                            console.error(`[worker] CALLBACK_FLUSH_EXHAUSTED Đã chuyển ${entry.kind} ${entry.pathname}`
                                + ` sang dead-letter sau ${entry.attempts} lượt (${entry.lastError})`);
                        }
                        continue;
                    }
                    this.updateEntry(entry, source);
                }
            }
            return {delivered, dropped, remaining: this.pendingCount()};
        } finally {
            this.flushing = false;
        }
    }

    /** Bật vòng gửi lại nền. Gọi khi worker khởi động và mỗi lần WebSocket nối lại. */
    startBackgroundFlush(intervalMs = 30000) {
        if (this.flushTimer) {
            return;
        }
        this.flushTimer = setInterval(() => {
            this.flush().catch((error) => {
                console.error(`[worker] CALLBACK_FLUSH_FAILED ${error?.message || error}`);
            });
        }, intervalMs);
        if (typeof this.flushTimer.unref === "function") {
            this.flushTimer.unref();
        }
    }

    stopBackgroundFlush() {
        if (this.flushTimer) {
            clearInterval(this.flushTimer);
            this.flushTimer = null;
        }
    }

    pendingCount() {
        return this.readQueue().length + this.memoryFallback.length;
    }

    deadLetterCount() {
        try {
            return this.readQueueStrict(this.deadLetterPath).length;
        } catch (error: any) {
            console.error(`[worker] CALLBACK_DEAD_LETTER_UNREADABLE Không đọc được dead-letter:`
                + ` ${error?.message || error}`);
            return 0;
        }
    }

    /**
     * Bề mặt operator chỉ được thấy metadata tối thiểu. Không trả payload, lastError,
     * pathname, screenshot hay DOM vì dead-letter có thể chứa bằng chứng nhạy cảm.
     */
    listDeadLettersSanitized(): DeadLetterSummary[] {
        return this.readQueueStrict(this.deadLetterPath).map(entry => {
            const jobMatch = String(entry.pathname || "").match(/^\/api\/worker\/jobs\/([^/]+)\//);
            return {
                id: entry.id,
                kind: entry.kind,
                jobId: jobMatch ? jobMatch[1] : null,
                enqueuedAt: entry.enqueuedAt,
                attempts: entry.attempts,
                deadLetteredAt: entry.deadLetteredAt || null,
                reasonCode: entry.deadLetterReason
                    ? String(entry.deadLetterReason).split(":", 1)[0] || null
                    : null,
                trimmed: Boolean(entry.trimmed)
            };
        });
    }

    /**
     * Chỉ phục hồi các id operator đã chọn. Ghi queue chính trước khi loại khỏi
     * dead-letter; nếu ghi lỗi thì ném và giữ nguyên dead-letter để không mất callback.
     */
    recoverDeadLetterIds(ids: string[]) {
        const requested = new Set(ids.map(id => String(id || "").trim()).filter(Boolean));
        if (requested.size === 0) return 0;

        const deadLetters = this.readQueueStrict(this.deadLetterPath);
        const selected = deadLetters.filter(entry => requested.has(entry.id));
        if (selected.length === 0) return 0;

        const queue = this.readQueueStrict(this.queuePath);
        const knownIds = new Set(queue.map(entry => entry.id));
        for (const deadEntry of selected) {
            if (knownIds.has(deadEntry.id)) continue;
            const {
                deadLetteredAt: _deadLetteredAt,
                deadLetterReason: _deadLetterReason,
                ...entry
            } = deadEntry;
            queue.push({...entry, attempts: 0, lastError: undefined});
            knownIds.add(entry.id);
        }

        this.writeQueue(queue);
        this.writeQueue(
            deadLetters.filter(entry => !requested.has(entry.id)),
            this.deadLetterPath
        );
        return selected.length;
    }

    /**
     * Đưa toàn bộ dead-letter về queue chính sau khi operator đã sửa contract/token/backend.
     * Ghi queue chính TRƯỚC rồi mới xoá dead-letter: crash giữa chừng chỉ tạo bản sao trùng id,
     * không làm mất callback. Lần recover kế tiếp sẽ deduplicate theo id.
     */
    recoverDeadLetters() {
        try {
            const deadLetters = this.readQueueStrict(this.deadLetterPath);
            if (deadLetters.length === 0) return 0;
            const recovered = this.recoverDeadLetterIds(deadLetters.map(entry => entry.id));
            console.log(`[worker] CALLBACK_DEAD_LETTER_RECOVERED Đã đưa ${recovered} callback về queue chính`);
            return recovered;
        } catch (error: any) {
            console.error(`[worker] CALLBACK_DEAD_LETTER_RECOVERY_FAILED Không phục hồi được dead-letter:`
                + ` ${error?.message || error}; giữ nguyên dữ liệu để thử lại`);
            return 0;
        }
    }

    private isDurable(kind: CallbackKind) {
        return DURABLE_KINDS.includes(kind);
    }

    private nextId() {
        this.sequence += 1;
        return `cb-${Date.now()}-${this.sequence}-${Math.floor(this.random() * 1e6)}`;
    }

    private describe(error: any) {
        const status = error?.response?.status ?? error?.status;
        const code = error?.code;
        const message = error?.message || String(error);
        return [status ? `HTTP ${status}` : null, code || null, message].filter(Boolean).join(" | ");
    }

    private enqueue(entry: QueuedCallback): "disk" | "memory" {
        try {
            const queue = this.readQueueStrict(this.queuePath);
            queue.push(this.shrinkIfNeeded(entry));
            if (queue.length > this.maxQueueEntries) {
                // Đây là soft limit: không được đổi sự cố backend thành mất kết quả job.
                console.error(`[worker] CALLBACK_QUEUE_OVERFLOW Hàng đợi vượt ngưỡng ${this.maxQueueEntries}`
                    + ` bản ghi (${queue.length}); vẫn giữ toàn bộ callback để phục hồi`);
            }
            this.writeQueue(queue);
            return "disk";
        } catch (error: any) {
            this.memoryFallback.push(this.shrinkIfNeeded(entry));
            console.error(`[worker] CALLBACK_QUEUE_WRITE_FAILED Không ghi được hàng đợi callback:`
                + ` ${error?.message || error}`);
            return "memory";
        }
    }

    /**
     * Ảnh chụp base64 và DOM tree có thể vài MB. Nếu bản ghi quá lớn thì bỏ BẰNG CHỨNG,
     * giữ lại KẾT QUẢ — đúng thứ tự ưu tiên của L-07.
     */
    private shrinkIfNeeded(entry: QueuedCallback): QueuedCallback {
        try {
            if (Buffer.byteLength(JSON.stringify(entry), "utf8") <= this.maxEntryBytes) {
                return entry;
            }
        } catch (_) {
            // payload không serialize được — vẫn cố cắt bớt bên dưới.
        }
        const payload = {...(entry.payload || {})};
        delete payload.screenshotBase64;
        delete payload.screenshot;
        delete payload.domTree;
        console.warn(`[worker] CALLBACK_PAYLOAD_TRIMMED Bản ghi ${entry.kind} ${entry.pathname} quá lớn,`
            + " đã bỏ ảnh chụp/DOM để giữ được kết quả job");
        return {...entry, payload, trimmed: true};
    }

    /**
     * Cập nhật đúng một entry trên trạng thái đĩa MỚI NHẤT. Không ghi lại snapshot mà
     * `flush()` đọc trước lúc await network, nhờ đó callback enqueue trong thời gian await
     * không bị ghi đè.
     */
    private updateEntry(entry: QueuedCallback, source: "disk" | "memory") {
        if (source === "memory") {
            const index = this.memoryFallback.findIndex(candidate => candidate.id === entry.id);
            if (index >= 0) this.memoryFallback[index] = entry;
            // Filesystem có thể đã hồi phục: thử nâng entry RAM thành durable ngay.
            this.promoteMemoryEntry(entry);
            return;
        }
        try {
            const current = this.readQueueStrict(this.queuePath);
            const index = current.findIndex(candidate => candidate.id === entry.id);
            if (index >= 0) {
                current[index] = entry;
                this.writeQueue(current);
            }
        } catch (error: any) {
            console.error(`[worker] CALLBACK_QUEUE_UPDATE_FAILED Không cập nhật được callback ${entry.id}:`
                + ` ${error?.message || error}; giữ bản cũ trên đĩa để thử lại`);
        }
    }

    private removeEntry(id: string, source: "disk" | "memory") {
        if (source === "memory") {
            const index = this.memoryFallback.findIndex(candidate => candidate.id === id);
            if (index >= 0) this.memoryFallback.splice(index, 1);
            return;
        }
        try {
            const current = this.readQueueStrict(this.queuePath);
            const next = current.filter(candidate => candidate.id !== id);
            if (next.length !== current.length) this.writeQueue(next);
        } catch (error: any) {
            // Callback có thể được gửi lặp ở flush sau; Backend complete/fail là idempotent.
            console.error(`[worker] CALLBACK_QUEUE_REMOVE_FAILED Đã gửi callback ${id} nhưng chưa xoá được`
                + ` khỏi queue (${error?.message || error}); sẽ có thể gửi lặp`);
        }
    }

    /**
     * Dead-letter được ghi TRƯỚC khi xoá queue chính. Nếu worker chết giữa hai bước,
     * callback có thể xuất hiện ở cả hai nơi nhưng không thể biến mất.
     */
    private deadLetter(entry: QueuedCallback, source: "disk" | "memory", reason: string) {
        const deadEntry: QueuedCallback = {
            ...entry,
            deadLetteredAt: new Date().toISOString(),
            deadLetterReason: reason
        };
        try {
            const deadLetters = this.readQueueStrict(this.deadLetterPath);
            if (!deadLetters.some(candidate => candidate.id === entry.id)) {
                deadLetters.push(deadEntry);
                this.writeQueue(deadLetters, this.deadLetterPath);
            }
            this.removeEntry(entry.id, source);
            return true;
        } catch (error: any) {
            console.error(`[worker] CALLBACK_DEAD_LETTER_WRITE_FAILED Không lưu được callback ${entry.id}`
                + ` vào dead-letter (${error?.message || error}); giữ trong queue chính`);
            this.updateEntry(entry, source);
            return false;
        }
    }

    private promoteMemoryEntry(entry: QueuedCallback) {
        const index = this.memoryFallback.findIndex(candidate => candidate.id === entry.id);
        if (index < 0) return;
        try {
            const queue = this.readQueueStrict(this.queuePath);
            if (!queue.some(candidate => candidate.id === entry.id)) {
                queue.push(entry);
                this.writeQueue(queue);
            }
            this.memoryFallback.splice(index, 1);
            console.log(`[worker] CALLBACK_QUEUE_PROMOTED Đã chuyển callback ${entry.id} từ RAM xuống đĩa`);
        } catch (_) {
            // Vẫn giữ trong RAM và thử lại ở vòng flush sau.
        }
    }

    private readQueue(): QueuedCallback[] {
        try {
            return this.readQueueStrict(this.queuePath);
        } catch (error: any) {
            console.error(`[worker] CALLBACK_QUEUE_UNREADABLE Không đọc được hàng đợi callback`
                + ` (${error?.message || error}) — bỏ qua file hỏng`);
            return [];
        }
    }

    private readQueueStrict(filePath: string): QueuedCallback[] {
        if (!fs.existsSync(filePath)) return [];
        const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
        if (!Array.isArray(parsed)) {
            throw new Error(`Callback queue ${filePath} không phải JSON array`);
        }
        return parsed;
    }

    private writeQueue(queue: QueuedCallback[], filePath = this.queuePath) {
        if (queue.length === 0) {
            if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
            return;
        }
        const dir = path.dirname(filePath);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, {recursive: true});
        // Ghi tạm rồi rename: worker bị kill giữa chừng không để lại file JSON cụt.
        const tmpPath = `${filePath}.tmp`;
        fs.writeFileSync(tmpPath, JSON.stringify(queue, null, 2), "utf8");
        fs.renameSync(tmpPath, filePath);
    }
}
