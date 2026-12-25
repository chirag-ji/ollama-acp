import type {Session} from "./session.js";
import type {OllamaClient, OllamaMessage} from "./ollama.js";

type Summarizer = Pick<OllamaClient, "getNumCtx" | "summarize">;

const CONTEXT_COMPRESSION_THRESHOLD = 0.8;
const MIN_MESSAGES_BEFORE_COMPRESS = 5;
const KEEP_RECENT_MESSAGES = 8;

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
            const tool = m.tool_name ? ` for ${m.tool_name}` : "";
            return `[tool result${tool}]\n${m.content ?? ""}`;
        }
        const content = m.content ?? "";
        const descriptions = m.tool_calls?.map(tc =>
            `${tc.function.name}(${JSON.stringify(tc.function.arguments ?? {})})`);
        const calls = descriptions?.length ? `\n[tool calls] ${descriptions.join("; ")}` : "";
        return `[${m.role}]\n${content}${calls}`.trim();
    }).join("\n\n---\n\n");
}

const SUMMARIZE_SYSTEM = "You are the context-compaction assistant for a coding agent. A user and a coding agent have been working together, and the conversation must be compressed so work can continue inside a smaller context window.\n\nProduce a concise but information-dense summary that preserves:\n- the user's overall goal and the current task\n- what has already been done and any decisions made\n- important codebase facts: file paths, symbols, configs, and command outputs that still matter\n- errors, failed attempts, and why they failed\n- open questions and the next step to take\n\nDo not quote tool calls verbatim. Do not add commentary or a preamble. Output only the summary text.";

async function summarizeMessages(ollama: Summarizer, msgs: OllamaMessage[], signal?: AbortSignal): Promise<string> {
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

export async function compressContext(ollama: Summarizer, session: Session, signal?: AbortSignal, log: (...args: unknown[]) => void = () => {
}): Promise<boolean> {
    const messages = session.messages;
    let cut = Math.max(1, messages.length - KEEP_RECENT_MESSAGES);
    // Leave space for the summary and the next generation. Keep each
    // assistant tool request together with all of its results.
    const budget = ollama.getNumCtx() * 0.5;
    while (cut < messages.length - 1 && estimateMessagesTokens(messages.slice(cut)) > budget) cut++;
    while (cut > 1 && messages[cut]?.role === "tool") cut--;
    if (cut <= 1) return false;
    const older = session.messages.slice(1, cut);
    const summary = await summarizeMessages(ollama, older, signal);
    session.messages = compressMessages(session.messages, summary, messages.length - cut);
    session.lastPromptTokens = undefined;
    log("context compressed", session.id, "messages:", older.length, "->", 1, "summary tokens ~", estimateMessagesTokens([{
        role: "system",
        content: summary || ""
    }]));
    return summary.trim().length > 0;
}
