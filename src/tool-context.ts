import type {Session} from "./session.js";
import type {AgentContext, ToolKind} from "@agentclientprotocol/sdk";
import type {FileChangeTracker} from "./workspace.js";

export type ToolContext = {
    session: Session;
    client: AgentContext;
    args: Record<string, unknown>;
    tracker?: FileChangeTracker;
};

export type Tool = {
    kind: ToolKind;
    run: (context: ToolContext) => string | Promise<string>;
};

export function invokeTool(tool: Tool | undefined, name: string, context: ToolContext) {
    context.session.abort?.signal.throwIfAborted();
    return tool ? tool.run(context) : `Unknown tool: ${name}`;
}
