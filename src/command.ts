import * as acp from "@agentclientprotocol/sdk";
import {authorize, bounded} from "./requests.js";
import {reportChange, type ToolContext} from "./tool-context.js";
import {diffSnapshots, snapshotFiles} from "./workspace.js";
import {execFile} from "node:child_process";

function localExec(command: string, args: string[], cwd: string, signal?: AbortSignal): Promise<string> {
    return new Promise((resolve) => {
        const timeoutMs = 120_000;
        const child = execFile(command, args, {
            cwd,
            signal,
            timeout: timeoutMs,
            maxBuffer: 5 * 1024 * 1024
        }, (error, stdout, stderr) => {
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

export async function runCommand(context: ToolContext): Promise<string> {
    const {session, client, args} = context;
    const command = String(args.command);
    const rawArgs = Array.isArray(args.args) ? args.args.map(String) : [];
    const cwd = typeof args.cwd === "string" ? args.cwd : session.cwd;

    if (session.mode === "plan") {
        // Plan mode only permits explicitly read-only commands.
        const readOnly = /^(?:rg|grep|find|ls|pwd|cat|head|tail|sed)\b/i.test(command)
            || /^git\s+(?:status|diff|log|show|branch)/i.test(command)
            || /^(?:npm|pnpm|yarn)\s+(?:list|outdated)/i.test(command)
            || /^mvn\s+help:/i.test(command);
        if (!readOnly) return "DENIED: command is not read-only in plan mode.";
    }

    if (session.mode === "agent") {
        const title = `Run: ${command} ${rawArgs.join(" ")}`;
        if (!await authorize(session, client, "execute", title, undefined, context.toolCallId)) return "DENIED by user.";
    }

    const before = snapshotFiles(session.cwd);
    try {
        return await executeCommand(context, command, rawArgs, cwd);
    } finally {
        // A command can change files even when it fails or is cancelled.
        for (const change of diffSnapshots(before, snapshotFiles(session.cwd))) {
            reportChange(context, change);
        }
    }
}

async function executeCommand({session, client}: ToolContext, command: string, rawArgs: string[], cwd: string) {
    const sessionId = session.id;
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
