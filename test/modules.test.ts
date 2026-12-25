import type {AgentContext} from "@agentclientprotocol/sdk";
import {mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, expect, it, vi} from "vitest";
import {runCommand} from "../src/command.js";
import {compressContext} from "../src/context.js";
import type {OllamaClient} from "../src/ollama.js";
import {authorize} from "../src/requests.js";
import type {Session} from "../src/session.js";
import {createTurnRunner} from "../src/turn.js";
import {recordChange, type FileChangeTracker, searchContentSync, searchFilesSync, snapshotFiles} from "../src/workspace.js";

vi.mock("node:fs", async importOriginal => {
    const fs = await importOriginal<typeof import("node:fs")>();
    return {...fs, readFileSync: vi.fn(fs.readFileSync)};
});

function newSession(cwd: string): Session {
    return {
        id: "test", cwd, mode: "agent", messages: [],
        permissionMode: {edit: "prompt", execute: "prompt"}
    };
}

const workspaces: string[] = [];
function workspace() {
    const root = mkdtempSync(join(tmpdir(), "acp-module-"));
    workspaces.push(root);
    return root;
}

afterEach(() => {
    vi.unstubAllEnvs();
    for (const path of workspaces.splice(0)) rmSync(path, {recursive: true, force: true});
});

it("shares traversal exclusions across search and change tracking", () => {
    const cwd = workspace();
    for (const folder of ["src", "node_modules"]) {
        mkdirSync(join(cwd, folder));
        writeFileSync(join(cwd, folder, "test.ts"), "abc\n[");
    }
    const file = join(cwd, "src", "test.ts");
    expect(searchFilesSync(cwd, "src/*.ts")).toBe(file);
    expect(searchContentSync(cwd, "[", "*.ts")).toBe(`${file}:2:[`);
    expect([...snapshotFiles(cwd).keys()]).toEqual([file]);
});

it("keeps remembered permission decisions scoped to the session and operation", async () => {
    const session = newSession(".");
    const request = vi.fn()
        .mockResolvedValueOnce({outcome: {outcome: "selected", optionId: "allow_always"}})
        .mockResolvedValueOnce({outcome: {outcome: "selected", optionId: "reject_always"}})
        .mockResolvedValueOnce({outcome: {outcome: "cancelled"}});
    const client = {request} as unknown as AgentContext;
    expect(await authorize(session, client, "edit", "Write")).toBe(true);
    expect(await authorize(session, client, "execute", "Run")).toBe(false);
    expect(await authorize(session, client, "edit", "Edit")).toBe(true);
    expect(await authorize(session, client, "execute", "Run")).toBe(false);
    expect(await authorize(newSession("."), client, "edit", "Write")).toBe(false);
    expect(request).toHaveBeenCalledTimes(3);
});

it("limits retries for empty responses without calling tools", async () => {
    const chat = vi.fn().mockResolvedValue({done: true, message: {role: "assistant", content: ""}});
    const lookupTool = vi.fn();
    const run = createTurnRunner({
        ollama: {chat, getNumCtx: () => 32768, summarize: vi.fn(), getHealth: vi.fn()},
        lookupTool, emitConfigUpdate: vi.fn(), log: vi.fn()
    });
    const client = {notify: vi.fn()} as unknown as AgentContext;
    expect(await run(newSession(workspace()), client, "Test")).toBe("max_tokens");
    expect(chat).toHaveBeenCalledTimes(3);
    expect(lookupTool).not.toHaveBeenCalled();
});

it("skips a file that becomes unreadable during a search", () => {
    const root = workspace();
    writeFileSync(join(root, "gone.txt"), "needle");
    writeFileSync(join(root, "other.txt"), "needle");
    vi.mocked(readFileSync).mockImplementationOnce(() => { throw new Error("file disappeared"); });
    const result = searchContentSync(root, "NEEDLE");
    expect(result.split("\n")).toHaveLength(1);
    expect(result).toMatch(/\.txt:1:needle$/);
});

it("tracks deletion of an existing file after an edit", () => {
    const tracker: FileChangeTracker = new Map();
    recordChange(tracker, {path: "a", change: "modified", oldText: "before", newText: "after"});
    recordChange(tracker, {path: "a", change: "deleted"});
    expect(tracker.get("a")?.kind).toBe("deleted");
});

it.each(["ls", "git status", "npm list", "pnpm outdated", "yarn list", "mvn help:describe"])(
    "allows %s through the ACP terminal in plan mode", async command => {
        const session = newSession(workspace());
        session.mode = "plan";
        const request = vi.fn()
            .mockResolvedValueOnce({terminalId: "t"})
            .mockResolvedValueOnce({exitCode: 0})
            .mockResolvedValueOnce({output: "ok"})
            .mockResolvedValueOnce({});
        const client = {request} as unknown as AgentContext;
        const result = await runCommand({client, session, args: {command}});
        expect(JSON.parse(result)).toEqual({exitCode: 0, output: "ok"});
        expect(request.mock.calls[0][1]).toMatchObject({command, cwd: session.cwd});
    }
);

it("rejects a write command in plan mode before creating a terminal", async () => {
    const session = newSession(workspace());
    session.mode = "plan";
    const request = vi.fn();
    const client = {request} as unknown as AgentContext;
    expect(await runCommand({client, session, args: {command: "npm install"}})).toMatch(/^DENIED/);
    expect(request).not.toHaveBeenCalled();
});

it("summarizes earlier calls and their results together and preserves recent messages", async () => {
    const session = newSession(workspace());
    const recent = Array.from({length: 8}, (_, i) => ({role: "user" as const, content: String(i)}));
    session.messages = [
        {role: "system", content: "instructions"},
        {role: "user", content: "inspect files"},
        {role: "assistant", tool_calls: [
            {function: {name: "read_file", arguments: {path: "a"}}},
            // Older histories can omit arguments for parameterless calls.
            JSON.parse('{"function":{"name":"list_urls"}}')
        ]},
        {role: "tool", tool_name: "read_file", content: "contents"},
        {role: "tool"},
        ...recent
    ];
    const summarize = vi.fn<OllamaClient["summarize"]>().mockResolvedValue("inspected files");
    expect(await compressContext({summarize, getNumCtx: () => 32768}, session)).toBe(true);
    const body = summarize.mock.calls[0][0][1].content;
    expect(body).toContain('[tool calls] read_file({"path":"a"}); list_urls({})');
    expect(body).toContain("[tool result for read_file]\ncontents");
    expect(body).toContain("[tool result]\n");
    expect(session.messages[1].content).toContain("inspected files");
    expect(session.messages.slice(2)).toEqual(recent);
});

it.each(["before request", "during request", "before tool batch"])(
    "does not execute pending tools when cancelled %s", async phase => {
        const session = newSession(workspace());
        const controller = new AbortController();
        session.abort = controller;
        if (phase === "before request") controller.abort();
        const chat = vi.fn().mockImplementation(() => {
            if (phase === "during request") controller.abort();
            return {message: {content: "", tool_calls: [{function: {name: "write_file", arguments: {}}}]}};
        });
        const lookupTool = vi.fn();
        const run = createTurnRunner({
            ollama: {chat, getNumCtx: () => 32768, summarize: vi.fn(), getHealth: vi.fn()},
            lookupTool, emitConfigUpdate: vi.fn(), log: vi.fn(),
            checkpoint: current => {
                if (phase === "before tool batch" && current.messages.at(-1)?.tool_calls) controller.abort();
            }
        });
        const client = {notify: vi.fn()} as unknown as AgentContext;
        expect(await run(session, client, "test")).toBe("cancelled");
        expect(chat).toHaveBeenCalledTimes(phase === "before request" ? 0 : 1);
        expect(lookupTool).not.toHaveBeenCalled();
    }
);

function turnFixture() {
    const session = newSession(workspace());
    const chat = vi.fn<OllamaClient["chat"]>();
    const notify = vi.fn();
    const emitConfigUpdate = vi.fn();
    const run = createTurnRunner({
        ollama: {
            chat, getNumCtx: () => 32768, summarize: vi.fn(),
            getHealth: () => ({ok: false, url: "http://localhost:11434"})
        },
        lookupTool: vi.fn(), emitConfigUpdate, log: vi.fn()
    });
    const client = {notify} as unknown as AgentContext;
    return {session, chat, notify, emitConfigUpdate, start: () => run(session, client, "test")};
}

it("reports connection loss and refreshes the session settings", async () => {
    const {session, chat, notify, emitConfigUpdate, start} = turnFixture();
    session.abort = new AbortController();
    chat.mockRejectedValue("connection closed");
    expect(await start()).toBe("end_turn");
    expect(emitConfigUpdate).toHaveBeenCalledWith(expect.anything(), session.id);
    expect(notify).toHaveBeenCalledWith("session/update", expect.objectContaining({
        update: expect.objectContaining({
            content: expect.objectContaining({text: expect.stringContaining("http://localhost:11434 is unreachable")})
        })
    }));
});

it("treats a cancelled model request as cancellation without connection warnings", async () => {
    const {session, chat, emitConfigUpdate, start} = turnFixture();
    const controller = new AbortController();
    session.abort = controller;
    chat.mockImplementationOnce(() => {
        controller.abort();
        return Promise.reject(controller.signal.reason);
    });
    expect(await start()).toBe("cancelled");
    expect(emitConfigUpdate).not.toHaveBeenCalled();
});

it("retains partial output when a truncated response reaches the step limit", async () => {
    vi.stubEnv("MAX_AGENT_STEPS", "1");
    const {session, chat, start} = turnFixture();
    chat.mockResolvedValue({done: true, done_reason: "length", message: {role: "assistant", content: "partial"}});
    expect(await start()).toBe("max_turn_requests");
    expect(chat).toHaveBeenCalledTimes(1);
    expect(session.messages).toContainEqual({role: "assistant", content: "partial"});
});
