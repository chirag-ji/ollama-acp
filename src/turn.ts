import {AGENT_NAME} from "./identity.js";
import * as acp from "@agentclientprotocol/sdk";
import {randomUUID} from "node:crypto";
import {relative} from "node:path";
import type {OllamaClient, OllamaMessage, OllamaResponse, OllamaToolCall} from "./ollama.js";
import {reconcileInterruptedTools, type Session} from "./session.js";
import {invokeTool, type Tool} from "./tool-context.js";
import {compressContext, shouldCompressMessages} from "./context.js";
import {TOOLS} from "./tool-definitions.js";
import type {FileChange, FileChangeTracker, RecordedChange} from "./workspace.js";

type Logger = (...args: unknown[]) => void;
type TurnDependencies = {
    ollama: Pick<OllamaClient, "chat" | "getNumCtx" | "summarize" | "getHealth">;
    lookupTool: (name: string) => Tool | undefined;
    emitConfigUpdate: (client: acp.AgentContext, sessionId: string) => Promise<void>;
    log: Logger;
    checkpoint?: (session: Session) => void;
};

const MAX_RETRIES = 2;

function systemPrompt(session: Session): string {
    return [
        `You are ${AGENT_NAME}, a local autonomous coding agent connected to an ACP client.`,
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
}

async function emitUpdate(client: acp.AgentContext, sessionId: string, update: acp.SessionUpdate) {
    await client.notify(acp.methods.client.session.update, {sessionId, update});
}

function emitText(
    client: acp.AgentContext,
    sessionId: string,
    sessionUpdate: "agent_message_chunk" | "agent_thought_chunk",
    text: string
) {
    return emitUpdate(client, sessionId, {sessionUpdate, content: {type: "text", text}});
}

async function emitAnswer(client: acp.AgentContext, session: Session, text: string) {
    const turn = session.transcript?.at(-1);
    if (turn) turn.answer += text;
    await emitText(client, session.id, "agent_message_chunk", text);
}

async function emitFileChangesSummary(
    log: Logger,
    client: acp.AgentContext,
    session: Session,
    workspace: string,
    tracker: FileChangeTracker
): Promise<void> {
    const changes = Array.from(tracker.values(), ({path, kind}) => ({path, change: kind}));
    if (changes.length === 0) return;
    const order: Record<FileChange["change"], number> = {created: 0, modified: 1, deleted: 2};
    changes.sort((a, b) => order[a.change] - order[b.change] || a.path.localeCompare(b.path));
    const maxShown = 50;
    const shown = changes.slice(0, maxShown);
    const label = {created: "Created", modified: "Modified", deleted: "Deleted"};
    const lines = shown.map(c => `- ${label[c.change]} \`${relative(workspace, c.path) || c.path}\``);
    const more = changes.length > maxShown ? `\n… and ${changes.length - maxShown} more` : "";
    const text = `\n\n**File changes**\n\n${lines.join("\n")}${more}`;
    try {
        await emitAnswer(client, session, text);
        log("file_changes_summary", session.id, `${changes.length} changed files`);
    } catch (err) {
        log("file_changes_summary failed:", session.id, err);
    }
}

const PROGRESS_HEARTBEAT_MS = Math.max(1000, Number(process.env.OLLAMA_PROGRESS_HEARTBEAT_MS ?? 4000));

function startProgressHeartbeat(log: Logger, client: acp.AgentContext, sessionId: string): NodeJS.Timeout {
    const timer = setInterval(async () => {
        try {
            await emitText(client, sessionId, "agent_thought_chunk", "");
        } catch (err) {
            log("progress heartbeat failed:", err);
        }
    }, PROGRESS_HEARTBEAT_MS);
    timer.unref();
    return timer;
}

type ToolRepair = {kind: "prefix" | "arguments"; attempt: number};

function toolParseFailure(message: string): ToolRepair["kind"] | undefined {
    if (/invalid arguments in call to tool|repair failed to produce valid JSON arguments/i.test(message)) return "arguments";
    if (/expected ['"]call:['"] prefix/i.test(message)) return "prefix";
}

// Keep repair instructions out of history and preserve completed tool/result pairs.
function retryMessages(messages: OllamaMessage[], repair?: ToolRepair): OllamaMessage[] {
    if (!repair) return messages;
    const hint = [
        "Continue from the last successful tool result. Do not repeat completed work.",
        repair.kind === "arguments"
            ? "Regenerate one native tool call with a valid JSON object for its arguments. Separate fields with commas and escape quotes, backslashes and newlines inside strings. For edit_file, use a small unique old_string and its exact replacement."
            : "If another action is needed, use one native tool call. Its payload must start with call: followed by the tool name and arguments.",
        "Keep tool syntax out of ordinary text. If finished, answer normally."
    ];
    if (repair.attempt > 1) hint.push("Choose the smallest next step and supply only required arguments.");
    const [system, ...history] = messages;
    return [{...system, content: [system.content, ...hint].join("\n")}, ...history];
}

async function requestModelStep(
    {ollama, log}: TurnDependencies, session: Session, client: acp.AgentContext, repair?: ToolRepair
): Promise<OllamaResponse> {
    const signal = session.abort?.signal;
    if (shouldCompressMessages(session.messages, ollama.getNumCtx(), session.lastPromptTokens)) {
        await emitText(client, session.id, "agent_thought_chunk", "Summarizing earlier work to free up context.");
        await compressContext(ollama, session, signal, log);
    }
    return ollama.chat(retryMessages(session.messages, repair), TOOLS, async ({message}) => {
        if (message?.thinking) {
            await emitText(client, session.id, "agent_thought_chunk", message.thinking);
        }
        if (message?.content) {
            await emitAnswer(client, session, message.content);
        }
    }, signal);
}

async function runToolStep(
    {lookupTool, log, checkpoint}: TurnDependencies,
    session: Session,
    client: acp.AgentContext,
    tracker: FileChangeTracker,
    call: OllamaToolCall,
    resultLimit: number
): Promise<string | undefined> {
    const id = randomUUID();
    const {name, arguments: args} = call.function;
    const tool = lookupTool(name);
    await emitUpdate(client, session.id, {
        sessionUpdate: "tool_call",
        toolCallId: id,
        title: name,
        kind: tool?.kind ?? "execute",
        status: "in_progress",
        rawInput: args
    });

    const changes: RecordedChange[] = [];
    let result: string;
    let failed = !tool;
    try {
        log("tool_call", session.id, name, JSON.stringify(args).slice(0, 300));
        result = await invokeTool(tool, name, {
            session, client, args, tracker, toolCallId: id,
            onChange: change => changes.push(change)
        });
        if (name !== "read_file" && /^(Error:|Tool error:|DENIED)/.test(result)) failed = true;
        if (name === "run_command" && !failed) {
            const exit = JSON.parse(result);
            failed = Boolean(exit.signal || exit.error || (exit.exitCode != null && exit.exitCode !== 0));
        }
    } catch (error) {
        failed = true;
        result = `Tool error: ${error instanceof Error ? error.message : String(error)}`;
        log("tool_error", session.id, name, result);
    }
    if (result.length > resultLimit) {
        result = result.slice(0, resultLimit) + "\n[Output truncated. Request a smaller range or narrow the query.]";
    }
    log("tool_result", session.id, name, result.slice(0, 300));

    // Save results before notifying the IDE, which may disconnect at any point.
    session.messages.push({role: "tool", tool_name: name, content: result});
    checkpoint?.(session);
    const content: acp.ToolCallContent[] = [];
    for (const {path, oldText, newText} of changes) {
        if (newText !== undefined) content.push({type: "diff", path, oldText, newText});
    }
    content.push({type: "content", content: {type: "text", text: result.slice(0, 12000)}});
    await emitUpdate(client, session.id, {
        sessionUpdate: "tool_call_update",
        toolCallId: id,
        status: failed ? "failed" : "completed",
        locations: changes.map(({path}) => ({path})),
        content
    });

    return failed ? JSON.stringify([name, args, result]) : undefined;
}

type RetryState = {retries: number; repair?: ToolRepair};
type FailureStreak = {previousFailure?: string; consecutiveFailures: number};

async function handleModelError(
    {ollama, log, emitConfigUpdate}: TurnDependencies, session: Session, client: acp.AgentContext,
    state: RetryState, err: unknown
): Promise<acp.StopReason | undefined> {
    if (session.abort?.signal.aborted) return "cancelled";
    const msg = err instanceof Error ? err.message : String(err);
    log("ollama.chat error", session.id, msg);
    const failure = toolParseFailure(msg);
    if (failure) {
        if (state.retries >= MAX_RETRIES) {
            await emitAnswer(client, session,
                "Ollama could not parse the model’s tool call after retries. The task is incomplete. " +
                "Try another tool-capable model and ask me to continue from the last successful step.");
            return "end_turn";
        }
        state.retries++;
        state.repair = {kind: failure, attempt: state.retries};
        await emitText(client, session.id, "agent_thought_chunk",
            `Ollama rejected a malformed tool call. Retrying this step (${state.retries}/${MAX_RETRIES}).`);
        return undefined;
    }
    if (state.retries < MAX_RETRIES && /fetch failed|terminated|Incomplete Ollama stream|idle timeout|failed: 50[234]/i.test(msg)) {
        state.retries++;
        await emitText(client, session.id, "agent_thought_chunk", "Ollama was interrupted. Retrying the current step.");
        return undefined;
    }
    const health = ollama.getHealth();
    const errorText = health.ok
        ? `[Ollama error] ${msg}`
        : `[Ollama error] ${msg}\nOllama server ${health.url} is unreachable. Start Ollama, then open the agent's Connection setting and pick "Retry connection" — or just send another message; the agent will retry automatically.`;
    await emitAnswer(client, session, errorText);
    if (!health.ok) await emitConfigUpdate(client, session.id);
    return "end_turn";
}

async function handleIncompleteResponse(
    session: Session, client: acp.AgentContext, state: RetryState, assistant: OllamaResponse["message"]
): Promise<acp.StopReason | undefined> {
    if (state.retries < MAX_RETRIES) {
        state.retries++;
        if (assistant.content.trim()) session.messages.push({role: "assistant", content: assistant.content});
        session.messages.push({
            role: "user",
            content: "Continue the unfinished task from the last result. Use tools as needed and provide a final answer."
        });
        return undefined;
    }
    await emitAnswer(client, session, "Ollama repeatedly returned an empty or truncated response. The task is incomplete.");
    return "max_tokens";
}

async function runToolBatch(
    deps: TurnDependencies, session: Session, client: acp.AgentContext, tracker: FileChangeTracker,
    calls: OllamaToolCall[], state: FailureStreak
): Promise<acp.StopReason | undefined> {
    deps.checkpoint?.(session);
    const resultLimit = Math.max(512, Math.floor(deps.ollama.getNumCtx() / calls.length));
    for (const call of calls) {
        if (session.abort?.signal.aborted) return "cancelled";
        const failure = await runToolStep(deps, session, client, tracker, call, resultLimit);
        if (session.abort?.signal.aborted) return "cancelled";
        state.consecutiveFailures = failure && failure === state.previousFailure ? state.consecutiveFailures + 1 : 1;
        state.previousFailure = failure;
        if (failure && state.consecutiveFailures >= 3) {
            await emitAnswer(client, session,
                `Stopped after three identical failures from ${call.function.name}. Check the last tool result before continuing.`);
            return "end_turn";
        }
    }
    return undefined;
}

async function runStep(
    deps: TurnDependencies, session: Session, client: acp.AgentContext, tracker: FileChangeTracker,
    step: number, retry: RetryState, failures: FailureStreak
): Promise<acp.StopReason | undefined> {
    let response: OllamaResponse;
    try {
        response = await requestModelStep(deps, session, client, retry.repair);
        retry.repair = undefined;
    } catch (err) {
        return handleModelError(deps, session, client, retry, err);
    }
    const assistant = response.message;
    session.lastPromptTokens = response.prompt_eval_count;
    deps.log("ollama response", session.id, "step:", step + 1,
        "tool_calls:", assistant.tool_calls?.length ?? 0, "content:", assistant.content.slice(0, 200));
    if (session.abort?.signal.aborted) return "cancelled";
    if (response.done_reason === "length" || (!assistant.tool_calls?.length && !assistant.content.trim())) {
        return handleIncompleteResponse(session, client, retry, assistant);
    }
    retry.retries = 0;
    session.messages.push({
        role: "assistant",
        content: assistant.content,
        ...(assistant.tool_calls?.length ? {tool_calls: assistant.tool_calls} : {})
    });

    const calls = assistant.tool_calls ?? [];
    if (calls.length === 0) return "end_turn";

    return runToolBatch(deps, session, client, tracker, calls, failures);
}

async function runSteps(
    deps: TurnDependencies, session: Session, client: acp.AgentContext, tracker: FileChangeTracker
): Promise<acp.StopReason> {
    const maxSteps = Number(process.env.MAX_AGENT_STEPS ?? 200);
    const retry: RetryState = {retries: 0};
    const failures: FailureStreak = {consecutiveFailures: 0};
    for (let step = 0; step < maxSteps; step++) {
        if (session.abort?.signal.aborted) return "cancelled";

        const stop = await runStep(deps, session, client, tracker, step, retry, failures);
        if (stop) return stop;
    }

    await emitAnswer(client, session, `Reached the maximum of ${maxSteps} agent steps. Send another message to continue, or stop if the task is complete.`);
    return "max_turn_requests";
}

export function createTurnRunner(deps: TurnDependencies) {
    return async function runAgentTurn(
        session: Session, client: acp.AgentContext, userText: string
    ): Promise<acp.StopReason> {
        session.messages[0] = {role: "system", content: systemPrompt(session)};
        session.transcript?.push({prompt: userText, answer: ""});
        session.messages.push({role: "user", content: userText});

        deps.checkpoint?.(session);
        const tracker: FileChangeTracker = new Map();
        const heartbeat = startProgressHeartbeat(deps.log, client, session.id);
        try {
            return await runSteps(deps, session, client, tracker);
        } finally {
            clearInterval(heartbeat);
            reconcileInterruptedTools(session.messages);
            await emitFileChangesSummary(deps.log, client, session, session.cwd, tracker);
        }
    };
}
