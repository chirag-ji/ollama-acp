export type OllamaToolCall = { function: { name: string; arguments: Record<string, unknown> } };

export type OllamaMessage = {
    role: "system" | "user" | "assistant" | "tool";
    content?: string;
    tool_calls?: OllamaToolCall[];
    tool_name?: string;
};

export type OllamaTool = {
    type: "function";
    function: {
        name: string;
        description: string;
        parameters: Record<string, unknown>;
    };
};

export type OllamaChunk = {
    error?: string;
    message?: {
        role?: string;
        content?: string;
        thinking?: string;
        tool_calls?: OllamaToolCall[];
    };
    prompt_eval_count?: number;
    done?: boolean;
    done_reason?: string;
};

export type OllamaResponse = {
    message: {
        role: "assistant";
        content: string;
        thinking?: string;
        tool_calls?: OllamaToolCall[];
    };
    done: boolean;
    done_reason?: string;
    prompt_eval_count?: number;
};

function log(...args: unknown[]): void {
    const msg = args.map(a => (typeof a === "string" ? a : JSON.stringify(a))).join(" ");
    process.stderr.write(`[ollama] ${msg}\n`);
}

function normalizeHost(host?: string): string | undefined {
    if (!host) return undefined;
    const trimmed = host.trim();
    if (!trimmed) return undefined;
    return /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
}

export type ModelCapabilities = {
    capabilities: string[];
    template?: string;
    details?: Record<string, unknown>;
    maxContext?: number;
};

export type ServerHealth = {
    ok: boolean;
    url: string;
    error?: string;
    checkedAt?: string;
};

function extractMaxContext(modelInfo?: Record<string, unknown>): number | undefined {
    if (!modelInfo) return undefined;
    const lengths = Object.entries(modelInfo)
        .filter(([key, value]) => key.endsWith(".context_length") && typeof value === "number")
        .map(([, value]) => value as number);
    if (lengths.length === 0) return undefined;
    return lengths.length === 1 ? lengths[0] : Math.max(...lengths);
}

function authErrorHint(status: number): string {
    if (status === 401 || status === 403) {
        return "Server rejected authentication. Run 'ollama-acp --setup' to configure an API key, or unset OLLAMA_API_KEY for a local Ollama server that requires no auth.";
    }
    return "";
}

export class OllamaClient {
    private baseUrl: string;
    private model: string;
    private thinking: boolean;
    private numCtx: number;
    private apiKey?: string;
    private readonly cachedCapabilities: Map<string, ModelCapabilities> = new Map();
    private reachable: boolean = true;
    private lastError?: string;
    private lastCheckedAt?: string;
    private lastModels: string[] = [];

    constructor(
        baseUrl?: string,
        model?: string,
        thinking?: boolean,
        numCtx?: number,
        apiKey?: string,
    ) {
        this.baseUrl = baseUrl ?? process.env.OLLAMA_BASE_URL ?? process.env.OLLAMA_URL ?? normalizeHost(process.env.OLLAMA_HOST) ?? "http://127.0.0.1:11434";
        this.model = model ?? process.env.OLLAMA_MODEL ?? "qwen3-coder";
        this.thinking = thinking ?? process.env.OLLAMA_THINK !== "false";
        this.numCtx = numCtx ?? 32768;
        this.apiKey = (apiKey ?? process.env.OLLAMA_API_KEY)?.trim() || undefined;
    }

    getApiKey(): string | undefined {
        return this.apiKey;
    }

    setApiKey(apiKey: string | undefined): void {
        this.apiKey = apiKey;
    }

    isReachable(): boolean {
        return this.reachable;
    }

    getHealth(): ServerHealth {
        return {
            ok: this.reachable,
            url: this.baseUrl,
            error: this.lastError,
            checkedAt: this.lastCheckedAt
        };
    }

    private recordFailure(err: unknown): void {
        if (err instanceof Error && err.name === "AbortError") return;
        this.reachable = false;
        this.lastError = err instanceof Error ? err.message : String(err);
        this.lastCheckedAt = new Date().toISOString();
    }

    private recordSuccess(): void {
        this.reachable = true;
        this.lastError = undefined;
        this.lastCheckedAt = new Date().toISOString();
    }

    private async fetchModels(timeoutMs: number): Promise<string[]> {
        const url = this.baseUrl;
        try {
            const res = await fetch(`${url}/api/tags`, {
                headers: this.headers(), signal: AbortSignal.timeout(timeoutMs)
            });
            if (!res.ok) throw new Error(`Ollama /api/tags failed: ${res.status}. ${authErrorHint(res.status)}`);
            const data = await res.json() as {models?: {name: string}[]} | {name: string}[];
            const models = Array.isArray(data) ? data : data?.models;
            if (!Array.isArray(models) || models.some(model => typeof model?.name !== "string")) {
                throw new Error("Invalid Ollama model list");
            }
            if (url !== this.baseUrl) throw new Error("Ollama server changed during discovery");
            this.lastModels = models.map(model => model.name);
            this.recordSuccess();
            return this.lastModels;
        } catch (err) {
            if (url === this.baseUrl) this.recordFailure(err);
            throw err;
        }
    }

    async probe(timeoutMs = 3000): Promise<boolean> {
        try {
            await this.fetchModels(timeoutMs);
            return true;
        } catch {
            return false;
        }
    }

    private headers(): Record<string, string> {
        const h: Record<string, string> = {"content-type": "application/json"};
        if (this.apiKey) h["authorization"] = `Bearer ${this.apiKey}`;
        return h;
    }

    getModel(): string {
        return this.model;
    }

    getBaseUrl(): string {
        return this.baseUrl;
    }

    isThinking(): boolean {
        return this.thinking;
    }

    getNumCtx(): number {
        return this.numCtx;
    }

    setBaseUrl(url: string): void {
        if (url === this.baseUrl) return;
        this.lastModels = [];
        this.cachedCapabilities.clear();
        this.baseUrl = url;
    }

    setModel(model: string): void {
        this.model = model;
    }

    setThinking(thinking: boolean): void {
        this.thinking = thinking;
    }

    setNumCtx(numCtx: number): void {
        this.numCtx = numCtx;
    }

    async getModelCapabilities(model?: string): Promise<ModelCapabilities> {
        const url = this.baseUrl;
        const target = model ?? this.model;
        const cached = this.cachedCapabilities.get(target);
        if (cached) return cached;

        let res: Response;
        try {
            res = await fetch(`${url}/api/show`, {
                method: "POST",
                headers: this.headers(),
                signal: AbortSignal.timeout(10000),
                body: JSON.stringify({model: target})
            });
        } catch (err) {
            if (url === this.baseUrl) this.recordFailure(err);
            throw err;
        }
        if (url !== this.baseUrl) throw new Error("Ollama server changed during discovery");
        if (!res.ok) {
            const error = new Error(`Ollama /api/show failed: ${res.status}. ${authErrorHint(res.status)}`);
            if (res.status === 401 || res.status === 403 || res.status >= 500) this.recordFailure(error);
            throw error;
        }
        const json = await res.json() as {
            capabilities?: string[];
            template?: string;
            details?: Record<string, unknown>;
            model_info?: Record<string, unknown>;
        };
        const result: ModelCapabilities = {
            capabilities: json.capabilities ?? [],
            template: json.template,
            details: json.details,
            maxContext: extractMaxContext(json.model_info)
        };
        if (url !== this.baseUrl) throw new Error("Ollama server changed during discovery");
        this.recordSuccess();
        this.cachedCapabilities.set(target, result);
        return result;
    }

    invalidateCapabilities(model?: string): void {
        const target = model ?? this.model;
        this.cachedCapabilities.delete(target);
    }

    async listModels(): Promise<string[]> {
        try {
            return await this.fetchModels(10000);
        } catch (err) {
            if (err instanceof TypeError || (err instanceof Error && err.name === "TimeoutError")) {
                return this.lastModels;
            }
            throw err;
        }
    }

    private async postChat(messages: OllamaMessage[], tools: OllamaTool[], think: boolean, signal?: AbortSignal): Promise<Response> {
        let res: Response;
        try {
            res = await fetch(`${this.baseUrl}/api/chat`, {
                method: "POST",
                headers: this.headers(),
                body: JSON.stringify({
                    model: this.model,
                    messages,
                    tools,
                    stream: true,
                    think,
                    options: {num_ctx: this.numCtx}
                }),
                signal
            });
        } catch (err) {
            this.recordFailure(err);
            throw err;
        }
        this.recordSuccess();
        return res;
    }

    async summarize(messages: OllamaMessage[], signal?: AbortSignal): Promise<string> {
        const timeout = AbortSignal.timeout(180000);
        signal = signal ? AbortSignal.any([signal, timeout]) : timeout;
        let res: Response;
        try {
            res = await fetch(`${this.baseUrl}/api/chat`, {
                method: "POST",
                headers: this.headers(),
                body: JSON.stringify({
                    model: this.model,
                    messages,
                    stream: false,
                    think: false,
                    options: {num_ctx: this.numCtx, num_predict: 2048}
                }),
                signal
            });
        } catch (err) {
            this.recordFailure(err);
            throw err;
        }
        this.recordSuccess();
        if (!res.ok) {
            const body = await res.text();
            throw new Error(`Ollama /api/chat (summarize) failed: ${res.status} ${body} ${authErrorHint(res.status)}`);
        }
        const json = await res.json() as { message?: { content?: string } };
        return json.message?.content ?? "";
    }

    private async readChatStream(
        res: Response,
        onChunk?: (chunk: OllamaChunk) => void | Promise<void>,
        signal?: AbortSignal
    ): Promise<OllamaResponse> {
        if (!res.body) throw new Error("Ollama /api/chat returned no body");
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        let content = "";
        let thinking = "";
        let complete = false;
        let reason: string | undefined;
        const toolCalls: OllamaToolCall[] = [];
        let promptEvalCount: number | undefined;

        const processLine = async (line: string): Promise<void> => {
            const trimmed = line.trim();
            if (!trimmed) return;
            const chunk: OllamaChunk = JSON.parse(trimmed);
            if (chunk.error) throw new Error(chunk.error);
            complete = chunk.done === true;
            reason = chunk.done_reason ?? reason;
            if (chunk.message?.content) content += chunk.message.content;
            if (chunk.message?.thinking) thinking += chunk.message.thinking;
            const incoming = chunk.message?.tool_calls ?? [];
            for (const call of incoming) {
                const previous = toolCalls.at(-1);
                // Some servers send an empty placeholder before the arguments.
                if (incoming.length === 1 && previous?.function.name === call.function.name &&
                    !Object.keys(previous.function.arguments).length && Object.keys(call.function.arguments).length) {
                    toolCalls.pop();
                }
                toolCalls.push(call);
            }
            if (typeof chunk.prompt_eval_count === "number") promptEvalCount = chunk.prompt_eval_count;
            if (onChunk) {
                try {
                    await onChunk(chunk);
                } catch (err) {
                    log("onChunk error:", err);
                }
            }
        };

        try {
            while (!complete) {
                signal?.throwIfAborted();
                const {done, value} = await reader.read();
                buffer += decoder.decode(value, {stream: !done});
                const lines = buffer.split("\n");
                buffer = done ? "" : lines.pop()!;
                for (const line of lines) {
                    await processLine(line);
                    if (complete) break;
                }
                if (done) break;
            }
            signal?.throwIfAborted();
            if (!complete) throw new Error("Incomplete Ollama stream");
        } finally {
            void reader.cancel().catch(() => undefined);
        }

        return {
            message: {
                role: "assistant",
                content,
                thinking: thinking || undefined,
                tool_calls: toolCalls.length ? toolCalls : undefined
            },
            done: true,
            done_reason: reason,
            prompt_eval_count: promptEvalCount
        };
    }

    async chat(
        messages: OllamaMessage[],
        tools: OllamaTool[],
        onChunk?: (chunk: OllamaChunk) => void | Promise<void>,
        signal?: AbortSignal
    ): Promise<OllamaResponse> {
        const idle = new AbortController();
        const timer = setTimeout(() => idle.abort(new Error("Ollama idle timeout")), 180000);
        const combined = signal ? AbortSignal.any([signal, idle.signal]) : idle.signal;
        try {
            return await this.chatOnce(messages, tools, chunk => {
                timer.refresh();
                return onChunk?.(chunk);
            }, combined);
        } finally {
            clearTimeout(timer);
        }
    }

    private async chatOnce(messages: OllamaMessage[], tools: OllamaTool[],
                           onChunk: (chunk: OllamaChunk) => void | Promise<void>, signal: AbortSignal): Promise<OllamaResponse> {
        let res = await this.postChat(messages, tools, this.thinking, signal);
        if (!res.ok) {
            const body = await res.text();
            if (this.thinking && body.toLowerCase().includes("thinking")) {
                log("thinking not supported, retrying without think flag");
                this.thinking = false;
                res = await this.postChat(messages, tools, false, signal);
                if (!res.ok) {
                    const retryBody = await res.text();
                    throw new Error(`Ollama /api/chat failed: ${res.status} ${retryBody} ${authErrorHint(res.status)}`);
                }
            } else {
                throw new Error(`Ollama /api/chat failed: ${res.status} ${body} ${authErrorHint(res.status)}`);
            }
        }
        return this.readChatStream(res, onChunk, signal);
    }
}
