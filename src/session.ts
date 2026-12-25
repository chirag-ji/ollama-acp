import type * as acp from "@agentclientprotocol/sdk";
import type {OllamaMessage} from "./ollama.js";

export type Mode = "agent" | "plan";

export type Session = {
    id: string;
    cwd: string;
    mode: Mode;
    messages: OllamaMessage[];
    transcript?: {prompt: string; answer: string}[];
    missingHistory?: boolean;
    abort?: AbortController;
    fileCapabilities?: acp.FileSystemCapabilities;
    client?: acp.AgentContext;
    lastPromptTokens?: number;
    permissionMode: Record<"edit" | "execute", "prompt" | "allow" | "deny">;
};

// A stopped process may have run the first outstanding call before saving its result.
// Complete the protocol history without replaying any side effects.
export function reconcileInterruptedTools(messages: OllamaMessage[]): void {
    let index = messages.length - 1;
    while (messages[index]?.role === "tool") index--;
    const assistant = messages[index];
    if (assistant?.role !== "assistant" || !assistant.tool_calls) return;
    const completed = messages.length - index - 1;
    for (const call of assistant.tool_calls.slice(completed)) {
        messages.push({
            role: "tool",
            tool_name: call.function.name,
            content: "Interrupted before a result was recorded. Verify the current state before retrying."
        });
    }
}
