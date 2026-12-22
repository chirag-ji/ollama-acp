#!/usr/bin/env node
import * as acp from "@agentclientprotocol/sdk";
import {ndJsonStream} from "@agentclientprotocol/sdk";
import {OllamaClient, type OllamaMessage, type OllamaTool, type OllamaResponse, type OllamaChunk} from "./ollama.js";
import {randomUUID} from "node:crypto";
import {lstatSync, readFileSync, writeFileSync, existsSync, mkdirSync, appendFileSync, readdirSync, statSync} from "node:fs";
import {dirname, sep, join, relative, isAbsolute, resolve} from "node:path";
import {homedir} from "node:os";
import {fileURLToPath} from "node:url";
import {Readable, Writable} from "node:stream";
import {execFile} from "node:child_process";
import * as readline from "node:readline";

export const AGENT_NAME = "ollama-acp";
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
    } catch {}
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

type State = { model?: string; thinking?: boolean; contextSize?: number; urls?: string[]; activeUrl?: string; apiKey?: string };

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

const CONTEXT_COMPRESSION_THRESHOLD = 0.8;
const MIN_MESSAGES_BEFORE_COMPRESS = 5;
const KEEP_RECENT_MESSAGES = 8;

let supportsElicitationForm = false;
let fileCapabilities: acp.FileSystemCapabilities | undefined;
let clientName = "unknown";

function normalizeUrl(raw: string): string {
    const trimmed = raw.trim();
    if (!trimmed) return "";
    return /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
}

const SKIP_DIRS = new Set(["node_modules", ".git", ".venv", "__pycache__", "build", "dist", ".idea", "target", ".gradle"]);

function globMatch(name: string, pattern: string): boolean {
    const regex = pattern
        .replace(/[.+^${}()|[\]\\]/g, "\\$&")
        .replace(/\*\*/g, "{{GLOBSTAR}}")
        .replace(/\*/g, "[^/]*")
        .replace(/\?/g, "[^/]")
        .replace(/\{\{GLOBSTAR\}\}/g, ".*");
    return new RegExp(`^${regex}$`, "i").test(name);
}

function listDirSync(dirPath: string, pattern?: string): string {
    const entries = readdirSync(dirPath, {withFileTypes: true});
    const lines: string[] = [];
    for (const entry of entries) {
        if (entry.name.startsWith(".") && !pattern) continue;
        if (pattern && !globMatch(entry.name, pattern)) continue;
        lines.push(entry.isDirectory() ? `${entry.name}/` : entry.name);
    }
    lines.sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
    return lines.length ? lines.join("\n") : "(empty directory)";
}

function searchFilesSync(root: string, pattern: string): string {
    const results: string[] = [];
    function walk(dir: string) {
        if (results.length >= 100) return;
        let entries;
        try { entries = readdirSync(dir, {withFileTypes: true}); } catch { return; }
        for (const entry of entries) {
            if (results.length >= 100) return;
            if (SKIP_DIRS.has(entry.name)) continue;
            const full = join(dir, entry.name);
            if (entry.isDirectory()) {
                walk(full);
            } else if (globMatch(entry.name, pattern) || globMatch(full.replace(root, "").replace(/^\//, ""), pattern)) {
                results.push(full);
            }
        }
    }
    walk(root);
    return results.length ? results.join("\n") : "(no matching files)";
}

function searchContentSync(searchPath: string, query: string, filePattern?: string): string {
    const results: string[] = [];
    let regex: RegExp;
    try { regex = new RegExp(query, "gi"); } catch { regex = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi"); }
    function walk(dir: string) {
        if (results.length >= 100) return;
        let entries;
        try { entries = readdirSync(dir, {withFileTypes: true}); } catch { return; }
        for (const entry of entries) {
            if (results.length >= 100) return;
            if (SKIP_DIRS.has(entry.name)) continue;
            const full = join(dir, entry.name);
            if (entry.isDirectory()) {
                walk(full);
            } else if (filePattern && filePattern !== "*" && !globMatch(entry.name, filePattern)) {
                continue;
            } else if (entry.isFile()) {
                try {
                    const content = readFileSync(full, "utf-8");
                    const lines = content.split("\n");
                    for (let i = 0; i < lines.length; i++) {
                        if (results.length >= 100) return;
                        regex.lastIndex = 0;
                        if (regex.test(lines[i])) {
                            results.push(`${full}:${i + 1}:${lines[i]}`);
                        }
                    }
                } catch {}
            }
        }
    }
    walk(searchPath);
    return results.length ? results.join("\n") : "(no matches found)";
}

type FileChange = {path: string; change: "created" | "modified" | "deleted"};
type FileChangeTracker = Map<string, {path: string; kind: "created" | "modified"}>;

export function snapshotFiles(root: string): Map<string, string> {
    const snap = new Map<string, string>();
    function walk(dir: string): void {
        let entries;
        try { entries = readdirSync(dir, {withFileTypes: true}); } catch { return; }
        for (const entry of entries) {
            if (SKIP_DIRS.has(entry.name)) continue;
            const full = join(dir, entry.name);
            if (entry.isDirectory()) {
                walk(full);
            } else if (entry.isFile()) {
                try {
                    const st = statSync(full);
                    snap.set(full, `${st.size}:${st.mtimeMs}`);
                } catch {}
            }
        }
    }
    walk(root);
    return snap;
}

export function diffSnapshots(before: Map<string, string>, after: Map<string, string>): FileChange[] {
    const changes: FileChange[] = [];
    for (const [path, sig] of after) {
        const prev = before.get(path);
        if (prev === undefined) changes.push({path, change: "created"});
        else if (prev !== sig) changes.push({path, change: "modified"});
    }
    for (const path of before.keys()) {
        if (!after.has(path)) changes.push({path, change: "deleted"});
    }
    return changes;
}

export function mergeFileChanges(snapshotChanges: FileChange[], tracker: FileChangeTracker | undefined): FileChange[] {
    const byPath = new Map<string, FileChange>();
    for (const c of snapshotChanges) byPath.set(c.path, c);
    for (const t of tracker?.values() ?? []) {
        const existing = byPath.get(t.path);
        if (!existing) byPath.set(t.path, {path: t.path, change: t.kind});
        else if (existing.change === "modified" && t.kind === "created") byPath.set(t.path, {path: t.path, change: "created"});
    }
    return [...byPath.values()];
}

export function estimateMessagesTokens(messages: OllamaMessage[]): number {
    let chars = 0;
    for (const m of messages) {
        chars += m.content?.length ?? 0;
        for (const tc of m.tool_calls ?? []) {
            chars += JSON.stringify(tc.function.arguments ?? {}).length;
        }
    }
    return Math.ceil(chars / 4);
}

export function shouldCompressMessages(messages: OllamaMessage[], numCtx: number, lastPromptTokens?: number): boolean {
    if (messages.length < MIN_MESSAGES_BEFORE_COMPRESS) return false;
    const tokens = Math.max(lastPromptTokens ?? 0, estimateMessagesTokens(messages));
    return tokens > Math.floor(numCtx * CONTEXT_COMPRESSION_THRESHOLD);
}

export function compressMessages(messages: OllamaMessage[], summary: string, keepRecent: number = KEEP_RECENT_MESSAGES): OllamaMessage[] {
    const trimmed = (summary ?? "").trim();
    if (!trimmed || messages.length === 0) return messages;
    const keep = Math.min(keepRecent, Math.max(0, messages.length - 2));
    const cut = messages.length - keep;
    if (cut <= 1) return messages;
    const system = messages[0];
    const recent = messages.slice(cut);
    return [
        system,
        {role: "system", content: `[Summary of earlier conversation]\n${trimmed}`},
        ...recent
    ];
}

function renderMessagesForSummary(msgs: OllamaMessage[]): string {
    return msgs.map((m) => {
        if (m.role === "tool") {
            return `[tool result${m.tool_name ? ` for ${m.tool_name}` : ""}]\n${m.content ?? ""}`;
        }
        const content = m.content ?? "";
        const calls = m.tool_calls?.length
            ? `\n[tool calls] ${m.tool_calls.map(tc => `${tc.function.name}(${JSON.stringify(tc.function.arguments ?? {})})`).join("; ")}`
            : "";
        return `[${m.role}]\n${content}${calls}`.trim();
    }).join("\n\n---\n\n");
}

const SUMMARIZE_SYSTEM = "You are the context-compaction assistant for a coding agent. A user and a coding agent have been working together, and the conversation must be compressed so work can continue inside a smaller context window.\n\nProduce a concise but information-dense summary that preserves:\n- the user's overall goal and the current task\n- what has already been done and any decisions made\n- important codebase facts: file paths, symbols, configs, and command outputs that still matter\n- errors, failed attempts, and why they failed\n- open questions and the next step to take\n\nDo not quote tool calls verbatim. Do not add commentary or a preamble. Output only the summary text.";

async function summarizeMessages(msgs: OllamaMessage[], signal?: AbortSignal): Promise<string> {
    const segmentBudget = Math.max(1024, Math.floor(ollama.getNumCtx() * 0.5));
    const segments: OllamaMessage[][] = [];
    let current: OllamaMessage[] = [];
    let currentTokens = 0;
    for (const m of msgs) {
        const tokens = estimateMessagesTokens([m]) + 8;
        if (current.length && currentTokens + tokens > segmentBudget) {
            segments.push(current);
            current = [];
            currentTokens = 0;
        }
        current.push(m);
        currentTokens += tokens;
    }
    if (current.length) segments.push(current);

    let rolling = "";
    for (const segment of segments) {
        const body = rolling
            ? `Previous summary:\n${rolling}\n\nNext part of the conversation to fold in:\n${renderMessagesForSummary(segment)}`
            : renderMessagesForSummary(segment);
        const prompt: OllamaMessage[] = [
            {role: "system", content: SUMMARIZE_SYSTEM},
            {role: "user", content: body}
        ];
        const next = (await ollama.summarize(prompt, signal)).trim();
        if (!next) return "";
        rolling = next;
    }
    return rolling;
}

async function compressContext(session: Session, signal?: AbortSignal): Promise<boolean> {
    const messages = session.messages;
    let cut = Math.max(1, messages.length - KEEP_RECENT_MESSAGES);
    // Leave space for the summary and the next generation. Keep each
    // assistant tool request together with all of its results.
    const budget = ollama.getNumCtx() * 0.5;
    while (cut < messages.length - 1 && estimateMessagesTokens(messages.slice(cut)) > budget) cut++;
    while (cut > 1 && messages[cut]?.role === "tool") cut--;
    if (cut <= 1) return false;
    const older = session.messages.slice(1, cut);
    const summary = await summarizeMessages(older, signal);
    session.messages = compressMessages(session.messages, summary, messages.length - cut);
    session.lastPromptTokens = undefined;
    log("context compressed", session.id, "messages:", older.length, "->", 1, "summary tokens ~", estimateMessagesTokens([{role: "system", content: summary || ""}]));
    return summary.trim().length > 0;
}

async function emitFileChangesSummary(
    client: acp.AgentContext,
    sessionId: string,
    workspace: string,
    tracker: FileChangeTracker | undefined,
    snapshotChanges: FileChange[]
): Promise<void> {
    const changes = mergeFileChanges(snapshotChanges, tracker);
    if (changes.length === 0) return;
    const order: Record<FileChange["change"], number> = {created: 0, modified: 1, deleted: 2};
    changes.sort((a, b) => order[a.change] - order[b.change] || a.path.localeCompare(b.path));
    const maxShown = 50;
    const shown = changes.slice(0, maxShown);
    const label: Record<FileChange["change"], string> = {created: "A", modified: "M", deleted: "D"};
    const lines = shown.map(c => `${label[c.change]}  ${relative(workspace, c.path) || c.path}`);
    const more = changes.length > maxShown ? `\n… and ${changes.length - maxShown} more` : "";
    const text = `File changes:\n${lines.join("\n")}${more}`;
    try {
        await emitUpdate(client, sessionId, {
            sessionUpdate: "agent_message_chunk",
            content: {type: "text", text}
        });
        log("file_changes_summary", sessionId, `${changes.length} changed files`);
    } catch (err) {
        log("file_changes_summary failed:", sessionId, err);
    }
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

function persistUrlsState(urls: string[], activeUrl: string): void {
    saveState({model: ollama.getModel(), thinking: ollama.isThinking(), contextSize: ollama.getNumCtx(), urls, activeUrl, apiKey: ollama.getApiKey()});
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
const initialUrls = ensureUrls(savedState);
const initialActiveUrl = getActiveUrl(savedState);
const ollama = new OllamaClient(initialActiveUrl, savedState.model, savedState.thinking, savedState.contextSize, savedState.apiKey);

const PROGRESS_HEARTBEAT_MS = Math.max(1000, Number(process.env.OLLAMA_PROGRESS_HEARTBEAT_MS ?? 4000));

function startProgressHeartbeat(client: acp.AgentContext, sessionId: string): ReturnType<typeof setInterval> | undefined {
    const timer = setInterval(async () => {
        try {
            await emitUpdate(client, sessionId, {
                sessionUpdate: "agent_thought_chunk",
                content: {type: "text", text: ""}
            });
        } catch (err) {
            log("progress heartbeat failed:", err);
        }
    }, PROGRESS_HEARTBEAT_MS);
    timer.unref();
    return timer;
}

function stopProgressHeartbeat(timer: ReturnType<typeof setInterval> | undefined): void {
    if (timer === undefined) return;
    clearInterval(timer);
}

type Mode = "agent" | "plan";

type Session = {
    id: string;
    cwd: string;
    mode: Mode;
    messages: OllamaMessage[];
    abort?: AbortController;
    client?: acp.AgentContext;
    lastPromptTokens?: number;
    progressHeartbeat?: ReturnType<typeof setInterval>;
    permissionMode: {edit: "prompt" | "allow" | "deny"; execute: "prompt" | "allow" | "deny"};
};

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
        await ollama.listModels().catch((err) => { log("probeAndBroadcast listModels failed:", err); return []; });
    }
    await emitConfigUpdate(client, sessionId);
}

function localExec(command: string, args: string[], cwd: string, signal?: AbortSignal): Promise<string> {
    return new Promise((resolve) => {
        const timeoutMs = 120_000;
        const child = execFile(command, args, {cwd, signal, timeout: timeoutMs, maxBuffer: 5 * 1024 * 1024}, (error, stdout, stderr) => {
            const exitCode = error ? (error.code ?? 1) : 0;
            const parts: string[] = [];
            if (stdout) parts.push(String(stdout));
            if (stderr) parts.push(String(stderr));
            const output = parts.join("").trim();
            if (error && !stdout && !stderr) {
                resolve(JSON.stringify({exitCode, error: error.message}, null, 2));
            } else {
                resolve(JSON.stringify({exitCode, output}, null, 2));
            }
        });
        child.on("error", (e) => {
            resolve(JSON.stringify({exitCode: -1, error: e.message}, null, 2));
        });
    });
}

const TOOLS: OllamaTool[] = [
    {
        type: "function",
        function: {
            name: "read_file",
            description: "Read a text file from the IntelliJ workspace. Use absolute paths.",
            parameters: {
                type: "object",
                required: ["path"],
                properties: {path: {type: "string"}, line: {type: "integer"}, limit: {type: "integer"}}
            }
        }
    },
    {
        type: "function",
        function: {
            name: "write_file",
            description: "Create or replace a text file in the IntelliJ workspace. Use absolute paths. Prefer edit_file for small changes to existing files.",
            parameters: {
                type: "object",
                required: ["path", "content"],
                properties: {path: {type: "string"}, content: {type: "string"}}
            }
        }
    },
    {
        type: "function",
        function: {
            name: "edit_file",
            description: "Apply a targeted edit to an existing file. Provide the exact old_string to find and the new_string to replace it with. old_string must match exactly (including whitespace and indentation). Prefer this over write_file when modifying existing files — it uses fewer tokens and avoids accidental changes.",
            parameters: {
                type: "object",
                required: ["path", "old_string", "new_string"],
                properties: {
                    path: {type: "string"},
                    old_string: {type: "string", description: "The exact text to find and replace (must match file content exactly)"},
                    new_string: {type: "string", description: "The replacement text"},
                    all: {type: "boolean", description: "If true, replace all occurrences. Default: false (error if multiple matches)."}
                }
            }
        }
    },
    {
        type: "function",
        function: {
            name: "run_command",
            description: "Run a shell command in the IntelliJ workspace. Use for builds, tests, git, grep/rg, package managers, and other development tasks.",
            parameters: {
                type: "object",
                required: ["command"],
                properties: {
                    command: {type: "string"},
                    args: {type: "array", items: {type: "string"}},
                    cwd: {type: "string"}
                }
            }
        }
    },
    {
        type: "function",
        function: {
            name: "add_url",
            description: "Add a new Ollama server URL to the saved list. The URL will be normalized (http:// prepended if no scheme). After adding, it becomes the active URL.",
            parameters: {
                type: "object",
                required: ["url"],
                properties: {url: {type: "string"}}
            }
        }
    },
    {
        type: "function",
        function: {
            name: "remove_url",
            description: "Remove an Ollama server URL from the saved list. Cannot remove the last URL. If the removed URL was active, the first remaining URL becomes active.",
            parameters: {
                type: "object",
                required: ["url"],
                properties: {url: {type: "string"}}
            }
        }
    },
    {
        type: "function",
        function: {
            name: "list_urls",
            description: "List all saved Ollama server URLs and show which one is currently active.",
            parameters: {
                type: "object",
                properties: {}
            }
        }
    },
    {
        type: "function",
        function: {
            name: "list_directory",
            description: "List files and subdirectories in a directory. Use absolute paths. Returns file names with / for directories.",
            parameters: {
                type: "object",
                required: ["path"],
                properties: {
                    path: {type: "string", description: "Absolute path to the directory to list"},
                    pattern: {type: "string", description: "Optional glob pattern to filter results, e.g. '*.ts' or '**/*.java'"}
                }
            }
        }
    },
    {
        type: "function",
        function: {
            name: "search_files",
            description: "Find files by name pattern in the workspace. Returns matching file paths. Use glob patterns like '**/*.ts' or 'src/**/*.java'.",
            parameters: {
                type: "object",
                required: ["pattern"],
                properties: {
                    pattern: {type: "string", description: "Glob pattern to match files, e.g. '**/*.ts' or 'src/**/test*'"}
                }
            }
        }
    },
    {
        type: "function",
        function: {
            name: "search_content",
            description: "Search for text content across files in the workspace. Returns matching lines with file paths and line numbers.",
            parameters: {
                type: "object",
                required: ["query"],
                properties: {
                    query: {type: "string", description: "Text or regex pattern to search for"},
                    path: {type: "string", description: "Optional directory to search within (absolute path)"},
                    pattern: {type: "string", description: "Optional file pattern filter, e.g. '*.ts' or '*.java'"}
                }
            }
        }
    }
];

export function textFromPrompt(prompt: acp.PromptRequest["prompt"]): string {
    return prompt
        .map((p: any) => {
            if (p.type === "text") {
                return p.text;
            }
            if (p.type === "resource") {
                const res = p.resource;
                if (res && typeof res === "object") {
                    const uri = res.uri ?? "";
                    const text = res.text ?? "";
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

function modeState(mode: Mode): any {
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

async function emitUpdate(client: acp.AgentContext, sessionId: string, update: any) {
    await client.notify(acp.methods.client.session.update, {sessionId, update});
}

async function emitConfigUpdate(client: acp.AgentContext, sessionId: string, models: string[] = []) {
    try {
        const opts = await configOptions(models);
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

async function bounded<T>(request: Promise<T>, signal?: AbortSignal, ms = 120000): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    let cancel: () => void;
    const deadline = new Promise<never>((_, reject) => {
        cancel = () => reject(signal?.reason);
        if (signal?.aborted) return cancel();
        signal?.addEventListener("abort", cancel, {once: true});
        timer = setTimeout(() => reject(new Error("IDE request timed out")), ms);
    });
    try {
        return await Promise.race([request, deadline]);
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", cancel!);
    }
}

// Only use disk when the IDE explicitly lacks the operation. An ambiguous
// failure (including a timeout) may mean the IDE already applied a write.
async function fileOperation<T>(session: Session, path: string, method: "readTextFile" | "writeTextFile", request: () => Promise<T>, local: () => T): Promise<T> {
    const signal = session.abort?.signal;
    signal?.throwIfAborted();
    if (fileCapabilities === undefined || fileCapabilities[method]) {
        try {
            return await bounded(request(), signal);
        } catch (error) {
            signal?.throwIfAborted();
            const unavailable = error instanceof Error && (
                ("code" in error && error.code === -32601) ||
                /Must be implemented by client when advertising fs\.|^Method not found$/i.test(error.message)
            );
            if (!unavailable) throw error;
        }
    }
    const rel = relative(session.cwd, path);
    if (!rel || rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) {
        throw new Error("Local file access requires a path inside the workspace");
    }
    let current = session.cwd;
    for (const part of rel.split(sep)) {
        current = join(current, part);
        const stat = lstatSync(current, {throwIfNoEntry: false});
        if (stat?.isSymbolicLink() || (stat && !stat.isDirectory() && !stat.isFile())) {
            throw new Error("Local file access cannot follow symlinks or open special files");
        }
    }
    return local();
}

export function readWorkspaceFile(session: Session, client: acp.AgentContext, path: string, line?: number, limit?: number) {
    return fileOperation(session, path, "readTextFile", () => client.request(acp.methods.client.fs.readTextFile, {
        sessionId: session.id, path, line, limit
    }), () => {
        const content = readFileSync(path, "utf8");
        const start = Math.max(0, (line ?? 1) - 1);
        return {content: content.split("\n").slice(start, limit == null ? undefined : start + limit).join("\n")};
    });
}

export function writeWorkspaceFile(session: Session, client: acp.AgentContext, path: string, content: string, original?: string) {
    return fileOperation(session, path, "writeTextFile", () => client.request(acp.methods.client.fs.writeTextFile, {
        sessionId: session.id, path, content
    }), () => {
        if (original !== undefined && readFileSync(path, "utf8") !== original) {
            throw new Error("Saved file differs from the text read for this edit. Reread the file before retrying.");
        }
        mkdirSync(dirname(path), {recursive: true});
        writeFileSync(path, content);
        return {};
    });
}

async function requestPermission(
    client: acp.AgentContext,
    sessionId: string,
    title: string,
    kind: "edit" | "execute",
    location?: string
): Promise<{allowed: boolean; remember: "allow" | "deny" | undefined}> {
    const result = await bounded(client.request(acp.methods.client.session.requestPermission, {
        sessionId,
        toolCall: {
            toolCallId: randomUUID(),
            title,
            kind,
            status: "pending",
            locations: location ? [{path: location}] : []
        },
        options: [
            {optionId: "allow_once", kind: "allow_once", name: "Allow once"},
            {optionId: "allow_always", kind: "allow_always", name: "Allow always"},
            {optionId: "reject_once", kind: "reject_once", name: "Reject"},
            {optionId: "reject_always", kind: "reject_always", name: "Reject always"}
        ]
    }), sessions.get(sessionId)?.abort?.signal, 300000);
    if (result.outcome.outcome === "cancelled") return {allowed: false, remember: undefined};
    switch (result.outcome.optionId) {
        case "allow_always":
            return {allowed: true, remember: "allow"};
        case "reject_always":
            return {allowed: false, remember: "deny"};
        case "allow_once":
            return {allowed: true, remember: undefined};
        default:
            return {allowed: false, remember: undefined};
    }
}

function permissionCheck(session: Session, kind: "edit" | "execute"): "allowed" | "denied" | "ask" {
    const mode = session.permissionMode[kind];
    if (mode === "allow") return "allowed";
    if (mode === "deny") return "denied";
    return "ask";
}

function workspacePath(cwd: string, value: unknown): string {
    if (typeof value !== "string" || !value.trim() || value.includes("\0")) throw new Error("Expected a non-empty file path");
    if (/^file:/i.test(value)) return fileURLToPath(value);
    if (/^[a-z]+:\/\//i.test(value)) throw new Error("Expected a local file path or file URL");
    return resolve(cwd, value);
}

function editMiss(path: string, content: string, oldString: string): string {
    const lines = content.split("\n");
    const anchor = oldString.split("\n").map(line => line.trim()).sort((a, b) => b.length - a.length)[0];
    const index = anchor ? lines.findIndex(line => line.includes(anchor)) : -1;
    const hint = index < 0 ? "Use search_content to locate the current text" :
        `Use read_file with line=${Math.max(1, index - 5)} and limit=20 to inspect the match near line ${index + 1}`;
    return `Error: old_string not found in ${path}. ${hint}, then retry with a unique exact snippet including indentation.`;
}

export async function executeTool(
    session: Session,
    client: acp.AgentContext,
    sessionId: string,
    name: string,
    args: Record<string, unknown>,
    tracker?: FileChangeTracker
): Promise<string> {
    session.abort?.signal.throwIfAborted();
    if (name === "read_file") {
        const path = workspacePath(session.cwd, args.path);
        const line = typeof args.line === "number" ? args.line : undefined;
        const limit = typeof args.limit === "number" ? args.limit : undefined;
        const response = await readWorkspaceFile(session, client, path, line, limit);
        return response.content;
    }

    if (name === "write_file") {
        if (session.mode === "plan") return "DENIED: plan mode is read-only.";
        const path = workspacePath(session.cwd, args.path);
        if (typeof args.content !== "string") return "Error: write_file requires string content.";
        const content = args.content;
        const existed = existsSync(path);
        const check = permissionCheck(session, "edit");
        if (check === "denied") return "DENIED by user.";
        if (check === "ask") {
            const outcome = await requestPermission(client, sessionId, `Write ${path}`, "edit", path);
            if (outcome.remember === "deny") session.permissionMode.edit = "deny";
            if (outcome.remember === "allow") session.permissionMode.edit = "allow";
            if (!outcome.allowed) return "DENIED by user.";
        }
        await writeWorkspaceFile(session, client, path, content);
        if (tracker && !tracker.has(path)) tracker.set(path, {path, kind: existed ? "modified" : "created"});
        return `Wrote ${path}`;
    }

    if (name === "edit_file") {
        if (session.mode === "plan") return "DENIED: plan mode is read-only.";
        const path = workspacePath(session.cwd, args.path);
        if (typeof args.old_string !== "string" || typeof args.new_string !== "string") {
            return "Error: edit_file requires both old_string and new_string as strings.";
        }
        const replaceAll = args.all === true;
        if (!args.old_string) return "Error: old_string cannot be empty.";
        const check = permissionCheck(session, "edit");
        if (check === "denied") return "DENIED by user.";
        if (check === "ask") {
            const outcome = await requestPermission(client, sessionId, `Edit ${path}`, "edit", path);
            if (outcome.remember === "deny") session.permissionMode.edit = "deny";
            if (outcome.remember === "allow") session.permissionMode.edit = "allow";
            if (!outcome.allowed) return "DENIED by user.";
        }
        const response = await readWorkspaceFile(session, client, path);
        const content: string = response.content;
        const newline = content.includes("\r\n") ? "\r\n" : "\n";
        const oldString = args.old_string.replace(/\r?\n/g, newline);
        const newString = args.new_string.replace(/\r?\n/g, newline);
        let count = 0;
        let idx = 0;
        while ((idx = content.indexOf(oldString, idx)) !== -1) {
            count++;
            idx += oldString.length;
        }
        if (count === 0) return editMiss(path, content, oldString);
        if (count > 1 && !replaceAll) return `Error: old_string found ${count} times in ${path}. Provide a longer unique string, or set all=true to replace all occurrences.`;
        const updated = replaceAll ? content.split(oldString).join(newString) : content.replace(oldString, () => newString);
        await writeWorkspaceFile(session, client, path, updated, content);
        if (tracker && !tracker.has(path)) tracker.set(path, {path, kind: "modified"});
        return `Edited ${path} (${count} occurrence${count > 1 ? "s" : ""} replaced)`;
    }

    if (name === "run_command") {
        const command = String(args.command);
        const rawArgs = Array.isArray(args.args) ? args.args.map(String) : [];
        const cwd = typeof args.cwd === "string" ? args.cwd : session.cwd;

        if (session.mode === "plan") {
            // Plan mode only permits explicitly read-only commands.
            const readOnly = /^(git\s+(status|diff|log|show|branch)|rg\b|grep\b|find\b|ls\b|pwd\b|cat\b|head\b|tail\b|sed\b|npm\s+(list|outdated)|pnpm\s+(list|outdated)|yarn\s+(list|outdated)|mvn\s+help:)/i.test(command);
            if (!readOnly) return "DENIED: command is not read-only in plan mode.";
        }

        if (session.mode === "agent") {
            const check = permissionCheck(session, "execute");
            if (check === "denied") return "DENIED by user.";
            if (check === "ask") {
                const outcome = await requestPermission(client, sessionId, `Run: ${command} ${rawArgs.join(" ")}`, "execute");
                if (outcome.remember === "deny") session.permissionMode.execute = "deny";
                if (outcome.remember === "allow") session.permissionMode.execute = "allow";
                if (!outcome.allowed) return "DENIED by user.";
            }
        }

        const signal = session.abort?.signal;
        signal?.throwIfAborted();
        const terminal = acp.methods.client.terminal;
        let created;
        try {
            created = await bounded(client.request(terminal.create, {
                sessionId, command, args: rawArgs, cwd, outputByteLimit: 200000
            }), signal);
        } catch (err) {
            signal?.throwIfAborted();
            if (err instanceof Error && /not available|not supported|must be implemented|method not found/i.test(err.message)) {
                return localExec(command, rawArgs, cwd, signal);
            }
            throw err;
        }
        const params = {sessionId, terminalId: created.terminalId};
        try {
            const waited = await bounded(client.request<acp.WaitForTerminalExitResponse>(terminal.waitForExit, params), signal);
            const output = await bounded(client.request<acp.TerminalOutputResponse>(terminal.output, params), signal);
            return JSON.stringify({...waited, output: output.output}, null, 2);
        } finally {
            await bounded(client.request(terminal.release, params), undefined, 5000).catch(() => undefined);
        }
    }

    if (name === "add_url") {
        const rawUrl = String(args.url).trim();
        if (!rawUrl) return "Error: URL cannot be empty.";
        const url = normalizeUrl(rawUrl);
        const urls = currentUrls();
        if (urls.includes(url)) return `URL ${url} already exists. Current URLs: ${urls.join(", ")}`;
        urls.push(url);
        ollama.setBaseUrl(url);
        ollama.invalidateCapabilities();
        persistUrlsState(urls, url);
        await emitConfigUpdate(client, sessionId);
        return `Added ${url}. It is now the active URL. All saved URLs: ${urls.join(", ")}`;
    }

    if (name === "remove_url") {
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
        persistUrlsState(updated, newActive);
        await emitConfigUpdate(client, sessionId);
        return `Removed ${url}. Active URL: ${newActive}. Remaining URLs: ${updated.join(", ")}`;
    }

    if (name === "list_urls") {
        const urls = currentUrls();
        const active = currentActiveUrl();
        const lines = urls.map(u => u === active ? `${u} (active)` : u);
        return `Saved URLs:\n${lines.join("\n")}`;
    }

    if (name === "list_directory") {
        const path = String(args.path);
        const pattern = typeof args.pattern === "string" ? args.pattern : undefined;
        try {
            return listDirSync(path, pattern);
        } catch (err) {
            return `Tool error: ${err instanceof Error ? err.message : String(err)}`;
        }
    }

    if (name === "search_files") {
        const pattern = String(args.pattern);
        try {
            return searchFilesSync(session.cwd, pattern);
        } catch (err) {
            return `Tool error: ${err instanceof Error ? err.message : String(err)}`;
        }
    }

    if (name === "search_content") {
        const query = String(args.query);
        const searchPath = typeof args.path === "string" ? args.path : session.cwd;
        const filePattern = typeof args.pattern === "string" ? args.pattern : undefined;
        try {
            return searchContentSync(searchPath, query, filePattern);
        } catch (err) {
            return `Tool error: ${err instanceof Error ? err.message : String(err)}`;
        }
    }

    return `Unknown tool: ${name}`;
}

export async function runAgentTurn(session: Session, client: acp.AgentContext, userText: string): Promise<acp.StopReason> {
    const system = [
        "You are Ollama ACP, a local autonomous coding agent running inside IntelliJ IDEA.",
        "You are not a chat-only assistant. You can inspect files, modify files, run commands, run tests/builds, and iterate.",
        `Workspace: ${session.cwd}`,
        `Mode: ${session.mode}`,
        session.mode === "plan"
            ? "PLAN MODE: do not modify files or run mutating commands. Inspect and produce a concrete implementation plan."
            : "AGENT MODE: autonomously work toward the user's goal. Inspect first, make focused edits, run relevant checks, fix failures, and summarize the result.",
        "CRITICAL WORKFLOW: Before making any changes, explore the workspace thoroughly. Use list_directory and search_files to understand the project structure. Use search_content to find all usages of functions/classes you plan to modify. Use read_file to read related files that might need updates. Never assume file contents — always read them first.",
        "When modifying a file, check for imports, usages, tests, and related code that may also need changes. Use search_content to find all references before editing.",
        "EDITING RULES: To change an existing file, use edit_file with the exact old_string you want to replace and the replacement new_string. This avoids rewriting the whole file. old_string must match the file exactly — copy it from what you read, including indentation. If old_string appears more than once, make it longer until unique, or set all=true. Use write_file only to create a new file or to replace an entire file's content.",
        "Prefer small, verifiable changes. Never invent file contents when you can read them.",
        "Use tools instead of merely telling the user what they could do.",
        "URL management: the \"Ollama URL\" dropdown in the IDE config UI has an \"Add new URL...\" entry that lets the user type a new server URL directly. You can also use list_urls to show saved URLs, add_url to add a server URL, remove_url to remove one. When the user asks to connect/switch to an Ollama server or mentions a URL, prefer list_urls/add_url."
    ].join("\n");

    if (session.messages.length === 0) session.messages.push({role: "system", content: system});
    session.messages.push({role: "user", content: userText});

    const before = snapshotFiles(session.cwd);
    const tracker: FileChangeTracker = new Map();
    session.progressHeartbeat = startProgressHeartbeat(client, session.id);
    const finish = async (reason: acp.StopReason): Promise<acp.StopReason> => {
        stopProgressHeartbeat(session.progressHeartbeat);
        session.progressHeartbeat = undefined;
        await emitFileChangesSummary(client, session.id, session.cwd, tracker, diffSnapshots(before, snapshotFiles(session.cwd)));
        return reason;
    };

    const maxSteps = Number(process.env.MAX_AGENT_STEPS ?? 200);
    let retries = 0;
    for (let step = 0; step < maxSteps; step++) {
        if (session.abort?.signal.aborted) return finish("cancelled");

        let response: OllamaResponse;
        try {
            if (shouldCompressMessages(session.messages, ollama.getNumCtx(), session.lastPromptTokens)) {
                await emitUpdate(client, session.id, {
                    sessionUpdate: "agent_thought_chunk",
                    content: {type: "text", text: "Summarizing earlier work to free up context."}
                });
                await compressContext(session, session.abort?.signal);
            }
            const emitChunk = async (chunk: OllamaChunk): Promise<void> => {
                if (chunk.message?.thinking) {
                    await emitUpdate(client, session.id, {
                        sessionUpdate: "agent_thought_chunk",
                        content: {type: "text", text: chunk.message.thinking}
                    });
                }
                if (chunk.message?.content) {
                    await emitUpdate(client, session.id, {
                        sessionUpdate: "agent_message_chunk",
                        content: {type: "text", text: chunk.message.content}
                    });
                }
            };
            response = await ollama.chat(session.messages, TOOLS, emitChunk, session.abort?.signal);
        } catch (err) {
            if (session.abort?.signal.aborted) return finish("cancelled");
            const msg = err instanceof Error ? err.message : String(err);
            log("ollama.chat error", session.id, msg);
            if (retries < 2 && /fetch failed|terminated|Incomplete Ollama stream|idle timeout|failed: 50[234]/i.test(msg)) {
                retries++;
                await emitUpdate(client, session.id, {
                    sessionUpdate: "agent_thought_chunk",
                    content: {type: "text", text: "Ollama was interrupted. Retrying the current step."}
                });
                continue;
            }
            const health = ollama.getHealth();
            const errorText = health.ok
                ? `[Ollama error] ${msg}`
                : `[Ollama error] ${msg}\nOllama server ${health.url} is unreachable. Start Ollama, then open the agent's Connection setting and pick "Retry connection" — or just send another message; the agent will retry automatically.`;
            await emitUpdate(client, session.id, {
                sessionUpdate: "agent_message_chunk",
                content: {type: "text", text: errorText}
            });
            if (!health.ok) await emitConfigUpdate(client, session.id);
            return finish("end_turn");
        }
        const assistant = response.message;
        session.lastPromptTokens = response.prompt_eval_count;
        log("ollama response", session.id, "step:", step + 1, "tool_calls:", assistant.tool_calls?.length ?? 0, "content:", (assistant.content ?? "").slice(0, 200));
        if (session.abort?.signal.aborted) return finish("cancelled");
        if (response.done_reason === "length" || (!assistant.tool_calls?.length && !assistant.content.trim())) {
            if (retries++ < 2) {
                if (assistant.content.trim()) session.messages.push({role: "assistant", content: assistant.content});
                session.messages.push({role: "user", content: "Continue the unfinished task from the last result. Use tools as needed and provide a final answer."});
                continue;
            }
            await emitUpdate(client, session.id, {
                sessionUpdate: "agent_message_chunk",
                content: {type: "text", text: "Ollama repeatedly returned an empty or truncated response. The task is incomplete."}
            });
            return finish("max_tokens");
        }
        retries = 0;
        session.messages.push({
            role: "assistant",
            content: assistant.content,
            ...(assistant.tool_calls?.length ? {tool_calls: assistant.tool_calls} : {})
        });

        const calls = assistant.tool_calls ?? [];
        if (calls.length === 0) return finish("end_turn");

        const resultLimit = Math.max(512, Math.floor(ollama.getNumCtx() / calls.length));
        for (const call of calls) {
            if (session.abort?.signal.aborted) return finish("cancelled");
            const id = randomUUID();
            const title = `${call.function.name}`;
            await emitUpdate(client, session.id, {
                sessionUpdate: "tool_call",
                toolCallId: id,
                title,
                kind: call.function.name === "read_file" || call.function.name === "list_urls" || call.function.name === "list_directory" || call.function.name === "search_files" || call.function.name === "search_content" ? "read" : call.function.name === "write_file" || call.function.name === "edit_file" || call.function.name === "add_url" || call.function.name === "remove_url" ? "edit" : "execute",
                status: "in_progress",
                rawInput: call.function.arguments
            });

            let result: string;
            try {
                log("tool_call", session.id, call.function.name, JSON.stringify(call.function.arguments).slice(0, 300));
                result = await executeTool(session, client, session.id, call.function.name, call.function.arguments, tracker);
            } catch (error) {
                result = `Tool error: ${error instanceof Error ? error.message : String(error)}`;
                log("tool_error", session.id, call.function.name, result);
            }
            if (result.length > resultLimit) {
                result = result.slice(0, resultLimit) + "\n[Output truncated. Request a smaller range or narrow the query.]";
            }
            log("tool_result", session.id, call.function.name, result.slice(0, 300));

            await emitUpdate(client, session.id, {
                sessionUpdate: "tool_call_update",
                toolCallId: id,
                status: result.startsWith("Error:") || result.startsWith("Tool error:") || result.startsWith("DENIED") ? "failed" : "completed",
                content: [{type: "content", content: {type: "text", text: result.slice(0, 12000)}}]
            });

            session.messages.push({
                role: "tool",
                tool_name: call.function.name,
                content: result
            });
        }
    }

    await emitUpdate(client, session.id, {
        sessionUpdate: "agent_message_chunk",
        content: {type: "text", text: `Reached the maximum of ${maxSteps} agent steps. Send another message to continue, or stop if the task is complete.`}
    });
    return finish("max_turn_requests");
}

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
    process.stderr.write("\n=== Ollama ACP — Setup ===\n\n");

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
        try { process.kill(r.pid, 0); alive = true; } catch {}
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
    console.log(`Ollama ACP — local coding agent for JetBrains IDEs backed by Ollama.

Usage:
  ${AGENT_NAME}                 Start the ACP agent (talks ACP JSON-RPC over stdin/stdout).
  ${AGENT_NAME} --setup         Run interactive setup to configure the Ollama server URL and optional API key.
  ${AGENT_NAME} --status        Show whether the agent is running and how the previous run ended (clean vs killed/crashed).
  ${AGENT_NAME} --help          Show this help.

Termination / crash detection:
  - SIGTERM, SIGINT, SIGHUP are logged and recorded as an "unclean" exit.
  - SIGKILL (kill -9) and crashes cannot be caught; the next run detects the missing clean exit and reports it in the log and on stderr.
  - Run '${AGENT_NAME} --status' anytime to see the last recorded run and its exit state.

State:
  Config: ${CONFIG_DIR}
  Log:    ${LOG_FILE}`);
}

app.onRequest("initialize", (ctx: any) => {
    log("initialize", "client:", JSON.stringify(ctx.params?.clientInfo));
    const caps = ctx.params?.clientCapabilities;
    fileCapabilities = caps?.fs ?? {};
    supportsElicitationForm = Boolean(caps?.elicitation?.form);
    clientName = ctx.params?.clientInfo?.name ?? "unknown";
    return {
        protocolVersion: acp.PROTOCOL_VERSION,
        agentCapabilities: {
            loadSession: false,
            promptCapabilities: {image: false, audio: false, embeddedContext: true}
        },
        authMethods: [{
            id: "ollama-acp-setup",
            name: "Set up Ollama connection",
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

function connectionConfigOption(): any | undefined {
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
            {value: "offline", name: "⚠ Ollama ACP offline"},
            {value: "retry_now", name: "Retry connection"}
        ]
    };
}

async function configOptions(models: string[] = []): Promise<any[]> {
    const currentModel = ollama.getModel();
    const allModels = Array.from(new Set([currentModel, ...models]));
    log("configOptions:", "current:", currentModel, "fromApi:", JSON.stringify(models), "merged:", JSON.stringify(allModels));

    let capabilities: string[] = [];
    let maxContext: number | undefined;
    try {
        const info = await ollama.getModelCapabilities(currentModel);
        capabilities = info.capabilities;
        maxContext = typeof info.maxContext === "number" && info.maxContext > 0 ? info.maxContext : undefined;
    } catch {
    }

    const supportsThinking = capabilities.includes("thinking");

    if (!supportsThinking && ollama.isThinking()) {
        ollama.setThinking(false);
        saveState({
            model: currentModel,
            thinking: false,
            contextSize: ollama.getNumCtx(),
            urls: currentUrls(),
            activeUrl: currentActiveUrl(),
            apiKey: ollama.getApiKey()
        });
    }

    let currentContext = ollama.getNumCtx();
    if (maxContext && currentContext > maxContext) {
        const was = currentContext;
        currentContext = maxContext;
        ollama.setNumCtx(maxContext);
        log("context clamped to model max:", currentModel, maxContext, "was:", was);
        saveState({
            model: currentModel,
            thinking: ollama.isThinking(),
            contextSize: currentContext,
            urls: currentUrls(),
            activeUrl: currentActiveUrl(),
            apiKey: ollama.getApiKey()
        });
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
        ...(connectionConfigOption() ? [connectionConfigOption()] : []),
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

app.onRequest("session/new", async (ctx: any) => {
    const id = randomUUID();
    log("session/new", id, "cwd:", ctx.params.cwd);
    const models = await ollama.listModels().catch((err) => { log("listModels failed:", err); return []; });
    log("session/new models:", JSON.stringify(models), "current:", ollama.getModel());
    const session: Session = {
        id,
        cwd: ctx.params.cwd,
        mode: "agent",
        messages: [],
        permissionMode: {edit: "prompt", execute: "prompt"},
        client: ctx.client
    };
    sessions.set(id, session);
    return {
        sessionId: id,
        modes: modeState(session.mode),
        configOptions: await configOptions(models)
    };
});

app.onRequest("session/set_config_option", async (ctx: any) => {
    const session = sessions.get(ctx.params.sessionId);
    if (!session) throw acp.RequestError.invalidParams(undefined, "Unknown session");
    if (ctx.params.configId === "ollama_url" && typeof ctx.params.value === "string") {
        const urls = currentUrls();
        if (ctx.params.value === ADD_URL_OPTION) {
            const newUrl = await promptForUrl(ctx.client, ctx.params.sessionId);
            if (newUrl) {
                const updated = urls.includes(newUrl) ? urls : [...urls, newUrl];
                ollama.setBaseUrl(newUrl);
                ollama.invalidateCapabilities();
                persistUrlsState(updated, newUrl);
                log("set_config_option added url:", newUrl);
            }
        } else if (!urls.includes(ctx.params.value)) {
            throw acp.RequestError.invalidParams(undefined, "Unknown URL. Use add_url to add new URLs.");
        } else {
            ollama.setBaseUrl(ctx.params.value);
            ollama.invalidateCapabilities();
            persistUrlsState(urls, ctx.params.value);
        }
        void probeAndBroadcast(ctx.client, ctx.params.sessionId);
    }
    if (ctx.params.configId === "ollama_connection" && ctx.params.value === "retry_now") {
        await retryConnection();
    }
    if (ctx.params.configId === "ollama_model" && typeof ctx.params.value === "string") {
        ollama.setModel(ctx.params.value);
        ollama.invalidateCapabilities(ctx.params.value);
        let thinking = ollama.isThinking();
        try {
            const info = await ollama.getModelCapabilities(ctx.params.value);
            if (thinking && !info.capabilities.includes("thinking")) {
                thinking = false;
                ollama.setThinking(false);
            }
        } catch {}
        saveState({model: ctx.params.value, thinking, contextSize: ollama.getNumCtx(), urls: currentUrls(), activeUrl: currentActiveUrl(), apiKey: ollama.getApiKey()});
    }
    if (ctx.params.configId === "ollama_thinking" && typeof ctx.params.value === "string") {
        const thinking = ctx.params.value === "true";
        ollama.setThinking(thinking);
        saveState({model: ollama.getModel(), thinking, urls: currentUrls(), activeUrl: currentActiveUrl(), apiKey: ollama.getApiKey()});
    }
    if (ctx.params.configId === "ollama_context_size" && typeof ctx.params.value === "string") {
        const contextSize = Number(ctx.params.value);
        ollama.setNumCtx(contextSize);
        saveState({model: ollama.getModel(), thinking: ollama.isThinking(), contextSize, urls: currentUrls(), activeUrl: currentActiveUrl(), apiKey: ollama.getApiKey()});
    }
    const models = await ollama.listModels().catch((err) => { log("listModels failed on config change:", err); return []; });
    log("set_config_option models:", JSON.stringify(models));
    const opts = await configOptions(models);
    await emitConfigUpdate(ctx.client, ctx.params.sessionId, models);
    return {configOptions: opts};
});

app.onRequest("session/set_mode", (ctx: any) => {
    const session = sessions.get(ctx.params.sessionId);
    if (!session) throw acp.RequestError.invalidParams(undefined, "Unknown session");
    const next = ctx.params.modeId as Mode;
    if (next !== "agent" && next !== "plan") throw acp.RequestError.invalidParams(undefined, "Unknown mode");
    session.mode = next;
    return {};
});

app.onRequest("session/prompt", async (ctx: any) => {
    const session = sessions.get(ctx.params.sessionId);
    if (!session) throw acp.RequestError.invalidParams(undefined, "Unknown session");
    if (session.abort) throw acp.RequestError.invalidParams(undefined, "Session already has an active prompt");
    session.abort = new AbortController();
    try {
        const text = textFromPrompt(ctx.params.prompt);
        if (!text.trim()) throw acp.RequestError.invalidParams(undefined, "Empty prompt");
        log("session/prompt", session.id, "mode:", session.mode, "text:", text.slice(0, 200));
        const stopReason = await runAgentTurn(session, ctx.client, text);
        log("session/prompt done", session.id, "stopReason:", stopReason);
        return {stopReason};
    } catch (err) {
        log("session/prompt error", session.id, err);
        throw err;
    } finally {
        stopProgressHeartbeat(session.progressHeartbeat);
        session.progressHeartbeat = undefined;
        session.abort = undefined;
    }
});

app.onNotification("session/cancel", (ctx: any) => {
    log("session/cancel", ctx.params.sessionId);
    sessions.get(ctx.params.sessionId)?.abort?.abort();
});

const argSet = new Set(process.argv.slice(2));
const isMain = Boolean(process.argv[1]) && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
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
