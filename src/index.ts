#!/usr/bin/env node
import * as acp from "@agentclientprotocol/sdk";
import {ndJsonStream} from "@agentclientprotocol/sdk";
import {AGENT_NAME, AGENT_VERSION, PACKAGE_NAME} from "./identity.js";
import {OllamaClient} from "./ollama.js";
import {randomUUID} from "node:crypto";
import {realpathSync, readFileSync, writeFileSync, existsSync, mkdirSync, appendFileSync} from "node:fs";
import {join} from "node:path";
import {homedir} from "node:os";
import {fileURLToPath} from "node:url";
import * as readline from "node:readline";
import {Readable, Writable} from "node:stream";
import {SessionStore} from "./session-store.js";
import type {Mode, Session} from "./session.js";
import {createTurnRunner} from "./turn.js";
import type {ToolName} from "./tool-definitions.js";
import {invokeTool, type Tool, type ToolContext} from "./tool-context.js";
import {readFileTool, writeFileTool, editFileTool} from "./file-tools.js";
import {runCommand} from "./command.js";
import {
    listDirSync, searchFilesSync, searchContentSync, type FileChangeTracker
} from "./workspace.js";

export {snapshotFiles, diffSnapshots, mergeFileChanges} from "./workspace.js";
export {compressMessages, estimateMessagesTokens, shouldCompressMessages} from "./context.js";
export {readWorkspaceFile, writeWorkspaceFile} from "./file-tools.js";

export {AGENT_NAME};
export const CONFIG_DIR_NAME = ".ollama-acp";

const CONFIG_DIR = join(homedir(), CONFIG_DIR_NAME);
const STATE_FILE = join(CONFIG_DIR, "state.json");
const LOG_FILE = join(CONFIG_DIR, "agent.log");
const RUNTIME_FILE = join(CONFIG_DIR, "runtime.json");

function log(...args: unknown[]): void {
    try {
        if (!existsSync(CONFIG_DIR)) mkdirSync(CONFIG_DIR, {recursive: true});
        const ts = new Date().toISOString();
        const msg = args.map(a => (typeof a === "string" ? a : JSON.stringify(a, null, 2))).join(" ");
        appendFileSync(LOG_FILE, `[${ts}] ${msg}\n`);
    } catch (err) {
        process.stderr.write(`[log error] ${err instanceof Error ? err.message : String(err)}\n`);
    }
}

type RuntimeInfo = {
    pid?: number;
    startedAt?: string;
    endedAt?: string;
    lastStatus?: "running" | "clean" | "unclean";
    reason?: string;
};

function readRuntime(): RuntimeInfo {
    try {
        if (existsSync(RUNTIME_FILE)) return JSON.parse(readFileSync(RUNTIME_FILE, "utf-8"));
    } catch {
    }
    return {};
}

function writeRuntime(info: RuntimeInfo): void {
    try {
        if (!existsSync(CONFIG_DIR)) mkdirSync(CONFIG_DIR, {recursive: true});
        writeFileSync(RUNTIME_FILE, JSON.stringify(info, null, 2));
    } catch (err) {
        process.stderr.write(`[runtime write error] ${err instanceof Error ? err.message : String(err)}\n`);
    }
}

function readLastLogLines(n: number): string[] {
    try {
        if (!existsSync(LOG_FILE)) return [];
        return readFileSync(LOG_FILE, "utf-8").split("\n").filter(Boolean).slice(-n);
    } catch {
        return [];
    }
}

type State = {
    model?: string;
    thinking?: boolean;
    contextSize?: number;
    urls?: string[];
    activeUrl?: string;
    apiKey?: string
};

const CONTEXT_SIZES = [4096, 8192, 16384, 32768, 65536, 131072];

const CONTEXT_SIZE_LABELS: Record<string, string> = {
    "4096": "Very small",
    "8192": "Small",
    "16384": "Medium",
    "32768": "Large",
    "65536": "Very large",
    "131072": "Extra large"
};

function formatContextSize(size: number): string {
    const k = size % 1024 === 0 ? `${size / 1024}k` : String(size);
    const label = CONTEXT_SIZE_LABELS[String(size)];
    return label ? `${label} (${k})` : k;
}

const DEFAULT_URL = "http://127.0.0.1:11434";
const ADD_URL_OPTION = "__acp_add_url__";

let supportsElicitationForm = false;
let fileCapabilities: acp.FileSystemCapabilities | undefined;
let clientName = "unknown";

function normalizeUrl(raw: string): string {
    const trimmed = raw.trim();
    if (!trimmed) return "";
    return /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
}

function loadState(): State {
    try {
        if (existsSync(STATE_FILE)) {
            return JSON.parse(readFileSync(STATE_FILE, "utf-8"));
        }
    } catch {
    }
    return {};
}

function saveState(state: State): void {
    try {
        if (!existsSync(CONFIG_DIR)) {
            mkdirSync(CONFIG_DIR, {recursive: true});
        }
        writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
    } catch {
    }
}

function persistSettings(urls = currentUrls(), activeUrl = currentActiveUrl()): void {
    saveState({
        model: ollama.getModel(),
        thinking: ollama.isThinking(),
        contextSize: ollama.getNumCtx(),
        apiKey: ollama.getApiKey(),
        urls,
        activeUrl
    });
}

function activateUrl(urls: string[], activeUrl: string): void {
    ollama.setBaseUrl(activeUrl);
    ollama.invalidateCapabilities();
    persistSettings(urls, activeUrl);
}

function ensureUrls(state: State): string[] {
    if (!state.urls || state.urls.length === 0) {
        return [DEFAULT_URL];
    }
    return state.urls;
}

function getActiveUrl(state: State): string {
    const urls = ensureUrls(state);
    if (state.activeUrl && urls.includes(state.activeUrl)) {
        return state.activeUrl;
    }
    return urls[0];
}

const savedState = loadState();
const initialActiveUrl = getActiveUrl(savedState);
const ollama = new OllamaClient(initialActiveUrl, savedState.model, savedState.thinking, savedState.contextSize, savedState.apiKey);

const sessions = new Map<string, Session>();

const HEALTH_POLL_INTERVAL_MS = 4000;
let healthMonitorStarted = false;

function startHealthMonitor(): void {
    if (healthMonitorStarted) return;
    healthMonitorStarted = true;
    setInterval(async () => {
        if (ollama.isReachable()) return;
        const ok = await ollama.probe();
        if (!ok) return;
        log("connection", "server reachable again at", ollama.getBaseUrl());
        ollama.invalidateCapabilities();
        for (const session of sessions.values()) {
            if (!session.client) continue;
            try {
                await emitConfigUpdate(session.client, session.id);
            } catch (err) {
                log("health monitor emitConfigUpdate failed:", err);
            }
        }
    }, HEALTH_POLL_INTERVAL_MS).unref();
}

async function retryConnection(): Promise<boolean> {
    const ok = await ollama.probe();
    log("connection", "retry:", ok ? "reachable" : "still unreachable", "error:", ollama.getHealth().error ?? "(none)");
    if (ok) {
        ollama.invalidateCapabilities();
    }
    return ok;
}

async function probeAndBroadcast(client: acp.AgentContext, sessionId: string): Promise<void> {
    const ok = await ollama.probe();
    if (ok) {
        ollama.invalidateCapabilities();
        await ollama.listModels().catch((err) => {
            log("probeAndBroadcast listModels failed:", err);
            return [];
        });
    }
    await emitConfigUpdate(client, sessionId);
}

export function textFromPrompt(prompt: acp.PromptRequest["prompt"]): string {
    return prompt
        .map(p => {
            if (p.type === "text") {
                return p.text;
            }
            if (p.type === "resource") {
                const res = p.resource;
                if (res && typeof res === "object") {
                    const uri = res.uri ?? "";
                    const text = "text" in res ? res.text : "";
                    return `[File: ${uri}]\n${text}`;
                }
            }
            if (p.type === "resource_link") {
                const uri = p.uri ?? "";
                const name = p.name ?? "";
                return `[File: ${name} (${uri})]`;
            }
            return "";
        })
        .filter(Boolean)
        .join("\n");
}

function modeState(mode: Mode): acp.SessionModeState {
    return {
        currentModeId: mode,
        availableModes: [
            {
                id: "agent",
                name: "Agent",
                description: "Autonomous coding mode: inspect, edit, run commands, test, and iterate."
            },
            {
                id: "plan",
                name: "Plan",
                description: "Read-only planning mode. The agent can inspect the workspace and propose changes without modifying files."
            }
        ]
    };
}

async function emitConfigUpdate(client: acp.AgentContext, sessionId: string, options?: acp.SessionConfigOption[]) {
    try {
        const opts = options ?? await configOptions();
        await client.notify(acp.methods.client.session.update, {
            sessionId,
            update: {sessionUpdate: "config_option_update", configOptions: opts}
        });
    } catch (err) {
        log("emitConfigUpdate failed:", err);
    }
}

async function promptForUrl(client: acp.AgentContext, sessionId: string): Promise<string | null> {
    if (!supportsElicitationForm) {
        throw acp.RequestError.invalidParams(
            undefined,
            `This client (${clientName}) does not support interactive input. Ask the agent in chat instead, e.g.: "add url http://127.0.0.1:11434"`
        );
    }
    try {
        const result = await client.request(acp.methods.client.elicitation.create, {
            mode: "form",
            sessionId,
            message: "Enter the base URL of the Ollama server you want to connect to.",
            requestedSchema: {
                type: "object",
                properties: {
                    url: {
                        type: "string",
                        title: "Ollama URL",
                        description: "e.g. http://127.0.0.1:11434 or https://ollama.example.com",
                        format: "uri",
                        default: DEFAULT_URL
                    }
                },
                required: ["url"]
            }
        });
        if (result.action === "accept" && result.content && typeof result.content.url === "string") {
            return normalizeUrl(result.content.url) || null;
        }
        log("promptForUrl: not accepted:", JSON.stringify(result));
        return null;
    } catch (err) {
        log("promptForUrl failed:", err);
        throw acp.RequestError.invalidParams(
            undefined,
            `Unable to collect a URL from this client (${clientName}). Ask the agent in chat instead, e.g.: "add url http://127.0.0.1:11434"`
        );
    }
}

async function addUrl({client, session, args}: ToolContext): Promise<string> {
    const rawUrl = String(args.url).trim();
    if (!rawUrl) return "Error: URL cannot be empty.";
    const url = normalizeUrl(rawUrl);
    const urls = currentUrls();
    if (urls.includes(url)) return `URL ${url} already exists. Current URLs: ${urls.join(", ")}`;
    urls.push(url);
    activateUrl(urls, url);
    await emitConfigUpdate(client, session.id);
    return `Added ${url}. It is now the active URL. All saved URLs: ${urls.join(", ")}`;
}

async function removeUrl({client, session, args}: ToolContext): Promise<string> {
    const rawUrl = String(args.url).trim();
    if (!rawUrl) return "Error: URL cannot be empty.";
    const url = normalizeUrl(rawUrl);
    const urls = currentUrls();
    if (!urls.includes(url)) return `URL ${url} not found. Current URLs: ${urls.join(", ")}`;
    if (urls.length === 1) return "Error: cannot remove the last URL. Add another URL first.";
    const updated = urls.filter(u => u !== url);
    const activeUrl = currentActiveUrl();
    let newActive = activeUrl;
    if (activeUrl === url) {
        newActive = updated[0];
        ollama.setBaseUrl(newActive);
        ollama.invalidateCapabilities();
    }
    persistSettings(updated, newActive);
    await emitConfigUpdate(client, session.id);
    return `Removed ${url}. Active URL: ${newActive}. Remaining URLs: ${updated.join(", ")}`;
}

async function listUrls(): Promise<string> {
    const urls = currentUrls();
    const active = currentActiveUrl();
    const lines = urls.map(u => u === active ? `${u} (active)` : u);
    return `Saved URLs:\n${lines.join("\n")}`;
}

const handlers: Record<ToolName, Tool> = {
    read_file: {kind: "read", run: readFileTool},
    write_file: {kind: "edit", run: writeFileTool},
    edit_file: {kind: "edit", run: editFileTool},
    run_command: {kind: "execute", run: runCommand},
    add_url: {kind: "edit", run: addUrl},
    remove_url: {kind: "edit", run: removeUrl},
    list_urls: {kind: "read", run: listUrls},
    list_directory: {kind: "read", run: ({args}) => listDirSync(String(args.path), optionalString(args.pattern))},
    search_files: {kind: "read", run: ({session, args}) => searchFilesSync(session.cwd, String(args.pattern))},
    search_content: {
        kind: "read", run: ({session, args}) =>
            searchContentSync(optionalString(args.path) ?? session.cwd, String(args.query), optionalString(args.pattern))
    }
};

function optionalString(value: unknown): string | undefined {
    return typeof value === "string" ? value : undefined;
}

function lookupTool(name: string) {
    return Object.hasOwn(handlers, name) ? handlers[name as ToolName] : undefined;
}

export async function executeTool(
    session: Session,
    client: acp.AgentContext,
    _sessionId: string,
    name: string,
    args: Record<string, unknown>,
    tracker?: FileChangeTracker
): Promise<string> {
    return invokeTool(lookupTool(name), name, {session, client, args, tracker});
}

export const runAgentTurn = createTurnRunner({ollama, lookupTool, emitConfigUpdate, log, checkpoint: saveSession});

const app = acp.agent({name: AGENT_NAME});

async function applySetup(url: string, apiKey: string): Promise<void> {
    const state = loadState();
    const normalized = normalizeUrl(url) || DEFAULT_URL;
    const urls = state.urls && state.urls.length > 0 ? state.urls : [DEFAULT_URL];
    if (!urls.includes(normalized)) urls.push(normalized);

    const cleanedApiKey = apiKey.trim() || undefined;
    const newState: State = {
        model: state.model,
        thinking: state.thinking,
        contextSize: state.contextSize,
        urls,
        activeUrl: normalized,
        apiKey: cleanedApiKey
    };
    saveState(newState);

    process.stderr.write(`\nSaved to ${STATE_FILE}\n`);
    process.stderr.write(`  URL: ${normalized}\n`);
    process.stderr.write(`  API key: ${cleanedApiKey ? "(set)" : "(none)"}\n`);
    process.stderr.write("\nSetup complete. You can now use this agent with your IDE.\n\n");
}

async function runSetup(): Promise<void> {
    process.stderr.write(`\n=== ${AGENT_NAME} — Setup ===\n\n`);

    if (process.stdin.isTTY) {
        const rl = readline.createInterface({input: process.stdin, output: process.stderr});
        try {
            const question = (q: string): Promise<string> => new Promise(resolve => rl.question(q, resolve));
            const url = await question(`Ollama server URL [${DEFAULT_URL}]: `);
            const apiKey = await question("API key (leave empty for local Ollama, no auth): ");
            await applySetup(url, apiKey);
        } finally {
            rl.close();
        }
        return;
    }

    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    const input = Buffer.concat(chunks).toString("utf-8");
    const lines = input.split("\n");
    const url = lines[0]?.trim() ?? "";
    const apiKey = lines[1]?.trim() ?? "";
    await applySetup(url, apiKey);
}

let shutdownStatus: "clean" | "unclean" = "clean";
let shutdownReason: string | undefined;

function initLifecycle(): void {
    const prev = readRuntime();
    if (prev.lastStatus === "unclean" || prev.lastStatus === "running") {
        const endedWhy = prev.lastStatus === "running"
            ? "it ended without a clean shutdown — it was likely killed or crashed"
            : (prev.reason ?? "it ended uncleanly");
        const msg = `Previous agent process (PID ${prev.pid ?? "unknown"}, started ${prev.startedAt ?? "unknown"}) — ${endedWhy}.`;
        log("lifecycle", msg);
        process.stderr.write(`[${AGENT_NAME}] ${msg}\n`);
    }

    log("lifecycle started", "pid:", process.pid);
    writeRuntime({pid: process.pid, startedAt: new Date().toISOString(), lastStatus: "running"});

    process.on("uncaughtException", (err) => {
        shutdownStatus = "unclean";
        shutdownReason = `crash: ${err instanceof Error ? err.stack ?? err.message : String(err)}`;
        log("lifecycle", shutdownReason);
        process.exit(1);
    });

    process.on("unhandledRejection", (reason) => {
        log("lifecycle unhandledRejection:", reason);
    });

    for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
        process.on(sig, () => {
            shutdownStatus = "unclean";
            shutdownReason = `terminated by ${sig}`;
            log("lifecycle", shutdownReason);
            process.exit(0);
        });
    }

    process.on("exit", () => {
        const ended = {endedAt: new Date().toISOString()};
        if (shutdownStatus === "unclean") {
            writeRuntime({...readRuntime(), ...ended, lastStatus: "unclean", reason: shutdownReason});
        } else {
            writeRuntime({...readRuntime(), ...ended, lastStatus: "clean"});
        }
    });
}

function printStatus(): void {
    const r = readRuntime();
    const lines: string[] = [`${AGENT_NAME} status:`];
    if (r.pid) {
        let alive = false;
        try {
            process.kill(r.pid, 0);
            alive = true;
        } catch {
        }
        lines.push(`  Agent process PID: ${r.pid} — ${alive ? "ALIVE" : "not running"}`);
        if (r.startedAt) lines.push(`  Started: ${r.startedAt}`);
    } else {
        lines.push("  No agent instance has been recorded yet.");
    }
    const statusText: Record<NonNullable<RuntimeInfo["lastStatus"]>, string> = {
        running: "running (or killed/crashed without a clean shutdown — no clean exit was recorded)",
        clean: "clean",
        unclean: "unclean"
    };
    lines.push(`  Last exit: ${r.lastStatus ? statusText[r.lastStatus] : "unknown"}${r.reason ? ` — ${r.reason}` : ""}`);
    if (r.endedAt) lines.push(`  Ended: ${r.endedAt}`);
    lines.push(`  Config dir: ${CONFIG_DIR}`);
    lines.push(`  Log file: ${LOG_FILE}`);
    const lastLogs = readLastLogLines(5);
    if (lastLogs.length) {
        lines.push("  Last log lines:");
        lines.push(...lastLogs.map(l => `    ${l}`));
    }
    console.log(lines.join("\n"));
}

function printHelp(): void {
    console.log(`${AGENT_NAME} — local coding agent for JetBrains IDEs backed by Ollama.

Usage:
  ${PACKAGE_NAME}                 Start the ACP agent (talks ACP JSON-RPC over stdin/stdout).
  ${PACKAGE_NAME} --setup         Run interactive setup to configure the Ollama server URL and optional API key.
  ${PACKAGE_NAME} --status        Show whether the agent is running and how the previous run ended (clean vs killed/crashed).
  ${PACKAGE_NAME} --help          Show this help.

Termination / crash detection:
  - SIGTERM, SIGINT, SIGHUP are logged and recorded as an "unclean" exit.
  - SIGKILL (kill -9) and crashes cannot be caught; the next run detects the missing clean exit and reports it in the log and on stderr.
  - Run '${PACKAGE_NAME} --status' anytime to see the last recorded run and its exit state.

State:
  Config: ${CONFIG_DIR}
  Log:    ${LOG_FILE}`);
}

app.onRequest("initialize", (ctx) => {
    log("initialize", "client:", JSON.stringify(ctx.params?.clientInfo));
    const caps = ctx.params?.clientCapabilities;
    fileCapabilities = caps?.fs ?? {};
    supportsElicitationForm = Boolean(caps?.elicitation?.form);
    clientName = ctx.params?.clientInfo?.name ?? "unknown";
    return {
        protocolVersion: acp.PROTOCOL_VERSION,
        agentInfo: {name: PACKAGE_NAME, title: AGENT_NAME, version: AGENT_VERSION},
        agentCapabilities: {
            loadSession: true,
            sessionCapabilities: {resume: {}},
            promptCapabilities: {image: false, audio: false, embeddedContext: true}
        },
        authMethods: [{
            id: "ollama-acp-setup",
            name: `Set up ${AGENT_NAME}`,
            description: "Run an interactive setup to configure the Ollama server URL and an optional API key for authenticated/remote servers.",
            type: "terminal",
            args: ["--setup"]
        }]
    };
});

function currentUrls(): string[] {
    return ensureUrls(loadState());
}

function currentActiveUrl(): string {
    return getActiveUrl(loadState());
}

function connectionConfigOption(): acp.SessionConfigOption | undefined {
    const health = ollama.getHealth();
    if (health.ok) return undefined;
    return {
        id: "ollama_connection",
        type: "select",
        name: "Connection",
        description: `⚠ Ollama server ${health.url} is unreachable${health.error ? ` — ${health.error}` : ""}. Start Ollama, then pick "Retry connection", or just send another message; the agent will retry automatically.`,
        category: "_connection",
        currentValue: "offline",
        options: [
            {value: "offline", name: `⚠ ${AGENT_NAME} offline`},
            {value: "retry_now", name: "Retry connection"}
        ]
    };
}

async function configOptions(models: string[] = []): Promise<acp.SessionConfigOption[]> {
    const currentModel = ollama.getModel();
    const allModels = Array.from(new Set([currentModel, ...models]));
    log("configOptions:", "current:", currentModel, "fromApi:", JSON.stringify(models), "merged:", JSON.stringify(allModels));

    let capabilities: string[] = [];
    let capabilitiesKnown = false;
    let maxContext: number | undefined;
    try {
        const info = await ollama.getModelCapabilities(currentModel);
        capabilities = info.capabilities;
        capabilitiesKnown = true;
        maxContext = typeof info.maxContext === "number" && info.maxContext > 0 ? info.maxContext : undefined;
    } catch {
    }

    const supportsThinking = capabilities.includes("thinking");

    if (capabilitiesKnown && !supportsThinking && ollama.isThinking()) {
        ollama.setThinking(false);
        persistSettings();
    }

    let currentContext = ollama.getNumCtx();
    if (maxContext && currentContext > maxContext) {
        const was = currentContext;
        currentContext = maxContext;
        ollama.setNumCtx(maxContext);
        log("context clamped to model max:", currentModel, maxContext, "was:", was);
        persistSettings();
    }

    const thinkingDescription = supportsThinking
        ? "Enable reasoning tokens (think mode)."
        : "This model does not support thinking. Reasoning tokens are disabled.";

    const urls = currentUrls();
    const activeUrl = currentActiveUrl();

    const contextOptions = CONTEXT_SIZES
        .filter(s => !maxContext || s <= maxContext)
        .map(s => ({value: String(s), name: formatContextSize(s)}));
    if (!contextOptions.some(o => o.value === String(currentContext))) {
        contextOptions.unshift({value: String(currentContext), name: formatContextSize(currentContext)});
    }
    const connection = connectionConfigOption();
    const contextDescription = maxContext
        ? `Number of context tokens (num_ctx) sent to the model per request. This model supports up to ${formatContextSize(maxContext)}.`
        : "Number of context tokens (num_ctx) sent to the model per request.";

    return [
        {
            id: "ollama_model",
            type: "select",
            name: "Ollama Model",
            description: "Model to use for chat completions",
            category: "model",
            currentValue: currentModel,
            options: allModels.map(m => ({value: m, name: m})),
            _meta: {capabilities, maxContext}
        },
        {
            id: "ollama_url",
            type: "select",
            name: "Ollama URL",
            description: "Base URL of the Ollama server. Choose an existing URL, or pick \"Add new URL...\" to enter a new one.",
            currentValue: activeUrl,
            options: [
                ...urls.map(u => ({value: u, name: u})),
                {value: ADD_URL_OPTION, name: "Add new URL..."}
            ]
        },
        ...(connection ? [connection] : []),
        {
            id: "ollama_thinking",
            type: "select",
            name: "Thinking / Reasoning",
            description: thinkingDescription,
            category: "thought_level",
            currentValue: ollama.isThinking() ? "true" : "false",
            options: [
                {value: "true", name: "Enabled"},
                {value: "false", name: "Disabled"}
            ],
            _meta: {capabilities, supported: supportsThinking}
        },
        {
            id: "ollama_context_size",
            type: "select",
            name: "Context Size",
            description: contextDescription,
            category: "context",
            currentValue: String(currentContext),
            options: contextOptions,
            _meta: {maxContext}
        }
    ];
}

function requireSession(sessionId: string): Session {
    const session = sessions.get(sessionId);
    if (!session) throw acp.RequestError.invalidParams(undefined, "Unknown session");
    return session;
}

const sessionStore = new SessionStore(join(CONFIG_DIR, "sessions"));
const historyNotice = "Reconnected without earlier chat history. Please restate any context needed from the previous chat.\n\n";

function saveSession(session: Session) {
    if (sessions.get(session.id) !== session) return;
    try {
        sessionStore.save(session);
    } catch (error) {
        log("Session save failed", session.id, String(error));
    }
}

// Android Studio can restore multiple chats at startup. Share model discovery
// and let the IDE finish reconnecting even when Ollama is offline.
let pendingConfig: Promise<acp.SessionConfigOption[]> | undefined;

function discoverConfig() {
    pendingConfig ??= ollama.listModels()
        .catch(() => [])
        .then(configOptions)
        .finally(() => { pendingConfig = undefined; });
    return pendingConfig;
}

async function refreshRestoredSession(session: Session, client: acp.AgentContext) {
    try {
        const options = await discoverConfig();
        if (sessions.get(session.id) === session) await emitConfigUpdate(client, session.id, options);
    } catch (error) {
        log("Restored session config failed", session.id, String(error));
    }
}

async function replayText(client: acp.AgentContext, sessionId: string,
                          sessionUpdate: "user_message_chunk" | "agent_message_chunk", text: string) {
    // Embedded files can make one saved prompt much larger than a normal chat message.
    const chunkSize = 8192;
    for (let start = 0; start < text.length;) {
        let end = Math.min(start + chunkSize, text.length);
        if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end--;
        await client.notify(acp.methods.client.session.update, {
            sessionId, update: {sessionUpdate, content: {type: "text", text: text.slice(start, end)}}
        });
        start = end;
        if (start < text.length) await new Promise<void>(resolve => setImmediate(resolve));
    }
}

async function openSession(client: acp.AgentContext, cwd: string, id: string, action: "new" | "load" | "resume") {
    const active = sessions.get(id);
    if (active?.abort) throw acp.RequestError.invalidParams(undefined, "Session has an active prompt");
    let saved: ReturnType<SessionStore["read"]>;
    try {
        saved = active ?? (action === "new" ? undefined : sessionStore.read(id));
    } catch (error) {
        log("Session read failed", String(error));
        throw acp.RequestError.invalidParams(undefined, "Cannot read saved session");
    }
    if (saved && saved.cwd !== cwd) {
        throw acp.RequestError.invalidParams(undefined, "Session belongs to a different workspace");
    }
    const session: Session = {
        id, cwd, client, fileCapabilities,
        mode: saved?.mode ?? "agent",
        messages: saved?.messages ?? [],
        transcript: saved?.transcript ?? [],
        lastPromptTokens: saved?.lastPromptTokens,
        missingHistory: saved?.missingHistory ?? (!saved && action !== "new"),
        permissionMode: {edit: "prompt", execute: "prompt"}
    };
    log("session/" + action, id, "client:", clientName, "history available:", !session.missingHistory);
    if (action === "load") {
        for (const {prompt, answer} of session.transcript ?? []) {
            await replayText(client, id, "user_message_chunk", prompt);
            await replayText(client, id, "agent_message_chunk", answer);
        }
    }
    sessions.set(id, session);
    if (!saved) saveSession(session);
    const modes = modeState(session.mode);
    if (action === "new") return {modes, configOptions: await discoverConfig()};
    setImmediate(() => void refreshRestoredSession(session, client));
    return {modes};
}

app.onRequest("session/new", async ({client, params}) => {
    const sessionId = randomUUID();
    return {sessionId, ...await openSession(client, params.cwd, sessionId, "new")};
});

app.onRequest("session/load", ({client, params}) =>
    openSession(client, params.cwd, params.sessionId, "load"));

app.onRequest("session/resume", ({client, params}) =>
    openSession(client, params.cwd, params.sessionId, "resume"));

app.onRequest("session/set_config_option", async (ctx) => {
    requireSession(ctx.params.sessionId);
    if (ctx.params.configId === "ollama_url" && typeof ctx.params.value === "string") {
        const urls = currentUrls();
        if (ctx.params.value === ADD_URL_OPTION) {
            const newUrl = await promptForUrl(ctx.client, ctx.params.sessionId);
            if (newUrl) {
                const updated = urls.includes(newUrl) ? urls : [...urls, newUrl];
                activateUrl(updated, newUrl);
                log("set_config_option added url:", newUrl);
            }
        } else if (!urls.includes(ctx.params.value)) {
            throw acp.RequestError.invalidParams(undefined, "Unknown URL. Use add_url to add new URLs.");
        } else {
            activateUrl(urls, ctx.params.value);
        }
        void probeAndBroadcast(ctx.client, ctx.params.sessionId);
    }
    if (ctx.params.configId === "ollama_connection" && ctx.params.value === "retry_now") {
        await retryConnection();
    }
    if (ctx.params.configId === "ollama_model" && typeof ctx.params.value === "string") {
        ollama.setModel(ctx.params.value);
        ollama.invalidateCapabilities(ctx.params.value);
        const thinking = ollama.isThinking();
        try {
            const info = await ollama.getModelCapabilities(ctx.params.value);
            if (thinking && !info.capabilities.includes("thinking")) {
                ollama.setThinking(false);
            }
        } catch {
        }
        persistSettings();
    }
    if (ctx.params.configId === "ollama_thinking" && typeof ctx.params.value === "string") {
        const thinking = ctx.params.value === "true";
        ollama.setThinking(thinking);
        persistSettings();
    }
    if (ctx.params.configId === "ollama_context_size" && typeof ctx.params.value === "string") {
        const contextSize = Number(ctx.params.value);
        ollama.setNumCtx(contextSize);
        persistSettings();
    }
    const models = await ollama.listModels().catch((err) => {
        log("listModels failed on config change:", err);
        return [];
    });
    log("set_config_option models:", JSON.stringify(models));
    const opts = await configOptions(models);
    await emitConfigUpdate(ctx.client, ctx.params.sessionId, opts);
    return {configOptions: opts};
});

app.onRequest("session/set_mode", (ctx) => {
    const session = requireSession(ctx.params.sessionId);
    const next = ctx.params.modeId as Mode;
    if (next !== "agent" && next !== "plan") throw acp.RequestError.invalidParams(undefined, "Unknown mode");
    session.mode = next;
    saveSession(session);
    return {};
});

app.onRequest("session/prompt", async (ctx) => {
    const session = requireSession(ctx.params.sessionId);
    if (session.abort) throw acp.RequestError.invalidParams(undefined, "Session already has an active prompt");
    session.abort = new AbortController();
    try {
        const text = textFromPrompt(ctx.params.prompt);
        if (!text.trim()) throw acp.RequestError.invalidParams(undefined, "Empty prompt");
        log("session/prompt", session.id, "mode:", session.mode, "text:", text.slice(0, 200));
        if (session.missingHistory) {
            await ctx.client.notify(acp.methods.client.session.update, {
                sessionId: session.id, update: {sessionUpdate: "agent_message_chunk", content: {type: "text", text: historyNotice}}
            });
            session.missingHistory = false;
        }
        const stopReason = await runAgentTurn(session, ctx.client, text);
        log("session/prompt done", session.id, "stopReason:", stopReason);
        return {stopReason};
    } catch (err) {
        log("session/prompt error", session.id, err);
        throw err;
    } finally {
        session.abort = undefined;
        saveSession(session);
    }
});

app.onNotification("session/cancel", (ctx) => {
    log("session/cancel", ctx.params.sessionId);
    sessions.get(ctx.params.sessionId)?.abort?.abort();
});

const argSet = new Set(process.argv.slice(2));
// npm and npx launch the CLI through a symlink on Unix.
const entry = process.argv[1];
const isMain = entry && existsSync(entry) && realpathSync(entry) === fileURLToPath(import.meta.url);
if (isMain) {
    if (argSet.has("--setup")) {
        runSetup().then(() => process.exit(0)).catch(err => {
            process.stderr.write(`Setup failed: ${err instanceof Error ? err.message : err}\n`);
            process.exit(1);
        });
    } else if (argSet.has("--status")) {
        printStatus();
        process.exit(0);
    } else if (argSet.has("--help") || argSet.has("-h")) {
        printHelp();
        process.exit(0);
    } else {
        initLifecycle();
        startHealthMonitor();
        const input = Writable.toWeb(process.stdout) as unknown as WritableStream<Uint8Array>;
        const output = Readable.toWeb(process.stdin) as unknown as ReadableStream<Uint8Array>;
        const stream = ndJsonStream(input, output);
        app.connect(stream);
    }
}
