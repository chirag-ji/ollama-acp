import type {Session} from "./session.js";
import type {AgentContext, ToolKind} from "@agentclientprotocol/sdk";
import {type FileChangeTracker, recordChange, type RecordedChange} from "./workspace.js";

export type ToolContext = {
    session: Session;
    client: AgentContext;
    args: Record<string, unknown>;
    tracker?: FileChangeTracker;
    toolCallId?: string;
    onChange?: (change: RecordedChange) => void;
};

export function reportChange(context: ToolContext, change: RecordedChange): void {
    if (context.tracker) recordChange(context.tracker, change);
    context.onChange?.(change);
}

export type Tool = {
    kind: ToolKind;
    run: (context: ToolContext) => string | Promise<string>;
};

export function invokeTool(tool: Tool | undefined, name: string, context: ToolContext) {
    context.session.abort?.signal.throwIfAborted();
    return tool ? tool.run(context) : `Unknown tool: ${name}`;
}
