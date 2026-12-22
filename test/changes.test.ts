import type {AgentContext, SessionUpdate} from "@agentclientprotocol/sdk";
import {mkdtempSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, expect, it, vi} from "vitest";
import type {Session} from "../src/session.js";
import {createTurnRunner} from "../src/turn.js";
import {editFileTool, writeFileTool} from "../src/file-tools.js";
import {runCommand} from "../src/command.js";
import type {OllamaToolCall} from "../src/ollama.js";

let cwd: string;
afterEach(() => rmSync(cwd, {recursive: true, force: true}));

function setup() {
    cwd = mkdtempSync(join(tmpdir(), "acp-diffs-"));
    const updates: SessionUpdate[] = [];
    const session: Session = {
        cwd, id: "test", messages: [], mode: "agent", fileCapabilities: {},
        permissionMode: {edit: "allow", execute: "allow"}
    };
    const request = vi.fn();
    const client = {
        request,
        notify: async (_method: string, params: {update: SessionUpdate}) => updates.push(params.update)
    } as unknown as AgentContext;
    async function run(...calls: OllamaToolCall[]) {
        const chat = vi.fn()
            .mockResolvedValueOnce({message: {content: "", tool_calls: calls}})
            .mockResolvedValueOnce({message: {content: "Done."}});
        const runner = createTurnRunner({
            ollama: {chat, getNumCtx: () => 32768, summarize: vi.fn(), getHealth: vi.fn()},
            lookupTool: name => {
                if (name === "run_command") return {kind: "execute", run: runCommand};
                return {kind: "edit", run: name === "write_file" ? writeFileTool : editFileTool};
            },
            emitConfigUpdate: vi.fn(), log: vi.fn()
        });
        await runner(session, client, "Change files");
        const tools = updates.filter(u => u.sessionUpdate === "tool_call_update");
        const messages = updates.filter(u => u.sessionUpdate === "agent_message_chunk");
        return {tools, summary: JSON.stringify(messages)};
    }
    return {session, request, run};
}

const write = (content: string) => ({function: {name: "write_file", arguments: {path: "a.txt", content}}});
const edit = (old_string: string, new_string: string) => ({
    function: {name: "edit_file", arguments: {path: "a.txt", old_string, new_string}}
});

it("reports each successful diff with a location and one net creation", async () => {
    const {run, session, request} = setup();
    session.permissionMode.edit = "prompt";
    request.mockResolvedValue({outcome: {outcome: "selected", optionId: "allow_always"}});
    const path = join(cwd, "a.txt");
    const {tools, summary} = await run(write("first"), edit("first", "next"), write("next"));
    expect(request.mock.calls[0][1].toolCall.toolCallId).toBe(tools[0].toolCallId);
    expect(tools[0].locations).toEqual([{path}]);
    expect(tools[0].content?.[0]).toEqual({type: "diff", path, oldText: null, newText: "first"});
    expect(tools[1].content?.[0]).toEqual({type: "diff", path, oldText: "first", newText: "next"});
    expect(tools[2].content?.some(c => c.type === "diff")).toBe(false);
    expect(summary).toContain("- Created `a.txt`");
    expect(summary).not.toContain("Modified");
});

it("uses the IDE buffer for overwrites and excludes reverted edits and unrelated writes", async () => {
    const {run, session, request} = setup();
    writeFileSync(join(cwd, "a.txt"), "saved");
    session.fileCapabilities = {readTextFile: true, writeTextFile: true};
    let buffer = "unsaved";
    request.mockImplementation(async (method, params) => {
        if (method === "fs/read_text_file") return {content: buffer};
        writeFileSync(join(cwd, "unrelated"), "external change");
        buffer = params.content;
        return {};
    });
    const {tools, summary} = await run(write("new"), edit("new", "unsaved"));
    expect(tools[0].content?.[0]).toMatchObject({oldText: "unsaved", newText: "new"});
    expect(summary).not.toContain("File changes");
});

it("does not publish a diff when the IDE rejects a write", async () => {
    const {run, session, request} = setup();
    session.fileCapabilities = {writeTextFile: true};
    request.mockRejectedValue(new Error("Permission denied"));
    const {tools, summary} = await run(write("bad"));
    expect(tools[0].status).toBe("failed");
    expect(tools[0].content?.some(c => c.type === "diff")).toBe(false);
    expect(summary).not.toContain("File changes");
});

it("tracks command locations and removes temporary files from the final summary", async () => {
    const {run, request} = setup();
    const path = join(cwd, "b.txt");
    request.mockImplementation(async method => {
        if (method === "terminal/create") {
            rmSync(join(cwd, "a.txt"));
            writeFileSync(path, "kept");
            return {terminalId: "t"};
        }
        return {exitCode: 0, output: ""};
    });
    const {tools, summary} = await run(write("temporary"), {function: {name: "run_command", arguments: {command: "test"}}});
    expect(tools[1].locations).toContainEqual({path});
    expect(summary).toContain("Created `b.txt`");
    expect(summary).not.toContain("a.txt");
});
