import * as acp from "@agentclientprotocol/sdk";
import type {Session} from "./session.js";
import {authorize, bounded} from "./requests.js";
import {reportChange, type ToolContext} from "./tool-context.js";
import {existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync} from "node:fs";
import {dirname, isAbsolute, join, relative, resolve, sep} from "node:path";
import {fileURLToPath} from "node:url";

// Only use disk when the IDE explicitly lacks the operation. An ambiguous
// failure (including a timeout) may mean the IDE already applied a write.
async function fileOperation<T>(
    session: Session,
    path: string,
    method: "readTextFile" | "writeTextFile",
    request: () => Promise<T>,
    local: () => T
): Promise<T> {
    const signal = session.abort?.signal;
    signal?.throwIfAborted();
    const {fileCapabilities} = session;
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
    assertLocalPath(session.cwd, path);
    return local();
}

function assertLocalPath(cwd: string, path: string): void {
    const rel = relative(cwd, path);
    if (!rel || rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) {
        throw new Error("Local file access requires a path inside the workspace");
    }
    let current = cwd;
    for (const part of rel.split(sep)) {
        current = join(current, part);
        const stat = lstatSync(current, {throwIfNoEntry: false});
        if (stat?.isSymbolicLink() || (stat && !stat.isDirectory() && !stat.isFile())) {
            throw new Error("Local file access cannot follow symlinks or open special files");
        }
    }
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

export async function readFileTool({session, client, args}: ToolContext): Promise<string> {
    const path = workspacePath(session.cwd, args.path);
    const line = typeof args.line === "number" ? args.line : undefined;
    const limit = typeof args.limit === "number" ? args.limit : undefined;
    const response = await readWorkspaceFile(session, client, path, line, limit);
    return response.content;
}

async function applyWrite(context: ToolContext, path: string, oldText: string | null, newText: string) {
    if (oldText === newText) return false;
    await writeWorkspaceFile(context.session, context.client, path, newText, oldText ?? undefined);
    reportChange(context, {path, change: oldText === null ? "created" : "modified", oldText, newText});
    return true;
}

export async function writeFileTool(context: ToolContext): Promise<string> {
    const {session, client, args, tracker} = context;
    if (session.mode === "plan") return "DENIED: plan mode is read-only.";
    const path = workspacePath(session.cwd, args.path);
    if (typeof args.content !== "string") return "Error: write_file requires string content.";
    const content = args.content;
    if (!await authorize(session, client, "edit", `Write ${path}`, path, context.toolCallId)) return "DENIED by user.";
    // A previous IDE write may still be buffered and absent from disk.
    const prior = tracker?.get(path);
    const exists = existsSync(path) || (prior && prior.kind !== "deleted");
    const original = exists ? (await readWorkspaceFile(session, client, path)).content : null;
    if (!await applyWrite(context, path, original, content)) return `Unchanged ${path}`;
    return `Wrote ${path}`;
}

export async function editFileTool(context: ToolContext): Promise<string> {
    const {session, client, args} = context;
    if (session.mode === "plan") return "DENIED: plan mode is read-only.";
    const path = workspacePath(session.cwd, args.path);
    if (typeof args.old_string !== "string" || typeof args.new_string !== "string") {
        return "Error: edit_file requires both old_string and new_string as strings.";
    }
    const replaceAll = args.all === true;
    if (!args.old_string) return "Error: old_string cannot be empty.";
    if (!await authorize(session, client, "edit", `Edit ${path}`, path, context.toolCallId)) return "DENIED by user.";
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
    if (!await applyWrite(context, path, content, updated)) return `Unchanged ${path}`;
    return `Edited ${path} (${count} occurrence${count > 1 ? "s" : ""} replaced)`;
}
