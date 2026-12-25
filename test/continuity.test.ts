import {afterEach, expect, it, vi} from "vitest";
import {randomUUID} from "node:crypto";
import {mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import type {AgentContext} from "@agentclientprotocol/sdk";
import {OllamaClient} from "../src/ollama.js";
import type {Session} from "../src/session.js";
import {SessionStore} from "../src/session-store.js";
import {createTurnRunner} from "../src/turn.js";

afterEach(() => vi.unstubAllGlobals());

function setup(run: () => string, count: number, checkpoint?: (s: Session) => void) {
    const session: Session = {
        id: randomUUID(), cwd: tmpdir(), mode: "agent", messages: [], transcript: [],
        abort: new AbortController(), permissionMode: {edit: "prompt", execute: "prompt"}
    };
    const calls = Array.from({length: count}, () => ({function: {name: "edit_file", arguments: {path: "file"}}}));
    const chat = vi.fn().mockResolvedValue({message: {content: "", tool_calls: calls}});
    const notify = vi.fn();
    const client = {notify} as unknown as AgentContext;
    const turn = createTurnRunner({
        ollama: {chat, getNumCtx: () => 32768, summarize: vi.fn(), getHealth: vi.fn()},
        lookupTool: () => ({kind: "edit", run}),
        log: vi.fn(), emitConfigUpdate: vi.fn(), checkpoint
    });
    return {session, chat, notify, start: () => turn(session, client, "Edit the file")};
}

it("preserves a completed result on disconnect without executing the remaining calls", async () => {
    const directory = mkdtempSync(join(tmpdir(), "acp-checkpoint-"));
    const store = new SessionStore(directory);
    const run = vi.fn(() => "Updated file");
    const {session, notify, start} = setup(run, 2, s => store.save(s));
    notify.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("IDE closed"));
    try {
        await expect(start()).rejects.toThrow("IDE closed");
        const state = store.read(session.id)!;
        expect(run).toHaveBeenCalledTimes(1);
        expect(state.transcript?.[0].prompt).toBe("Edit the file");
        expect(state.messages.slice(-2)).toEqual([
            {role: "tool", tool_name: "edit_file", content: "Updated file"},
            {role: "tool", tool_name: "edit_file", content: expect.stringContaining("Verify")}
        ]);
    } finally {
        rmSync(directory, {recursive: true, force: true});
    }
});

it("completes the protocol history when a multi-tool step is cancelled", async () => {
    const run = vi.fn(() => {
        session.abort?.abort();
        return "done";
    });
    const {session, start} = setup(run, 2);
    expect(await start()).toBe("cancelled");
    expect(run).toHaveBeenCalledTimes(1);
    expect(session.messages.at(-1)?.content).toContain("Interrupted");
});

it("breaks an identical tool failure loop and explains why", async () => {
    const {chat, session, start} = setup(() => "Error: no match", 1);
    await start();
    expect(chat).toHaveBeenCalledTimes(3);
    expect(session.transcript?.[0].answer).toContain("three identical failures");
});

it("resets failure counting after progress", async () => {
    const run = vi.fn(() => "Error: no match").mockReturnValueOnce("Error: no match").mockReturnValueOnce("updated");
    const {start} = setup(run, 1);
    await start();
    expect(run).toHaveBeenCalledTimes(5);
});

it("rejects unauthorized and malformed model discovery and recovers on a valid response", async () => {
    const client = new OllamaClient();
    vi.stubGlobal("fetch", vi.fn()
        .mockResolvedValueOnce(Response.json({error: "denied"}, {status: 401}))
        .mockResolvedValueOnce(Response.json({error: "invalid"}))
        .mockResolvedValueOnce(Response.json({models: []})));
    expect(await client.probe()).toBe(false);
    expect(client.getHealth().error).toContain("401");
    expect(await client.probe()).toBe(false);
    expect(await client.probe()).toBe(true);
    expect(client.getHealth().error).toBeUndefined();
});

it("does not carry cached models or capabilities to a different server", async () => {
    const client = new OllamaClient("http://first");
    vi.stubGlobal("fetch", vi.fn()
        .mockResolvedValueOnce(Response.json({models: [{name: "private"}]}))
        .mockResolvedValueOnce(Response.json({capabilities: ["thinking"]}))
        .mockRejectedValueOnce(new TypeError("fetch failed"))
        .mockResolvedValueOnce(Response.json({capabilities: []})));
    expect(await client.listModels()).toEqual(["private"]);
    await client.getModelCapabilities();
    client.setBaseUrl("http://second");
    expect(await client.listModels()).toEqual([]);
    expect((await client.getModelCapabilities()).capabilities).toEqual([]);
});
