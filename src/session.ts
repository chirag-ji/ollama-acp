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
