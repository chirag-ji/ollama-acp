import {afterEach, describe, expect, it, vi} from "vitest";
import {mkdtempSync, rmSync, symlinkSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import type {AgentContext} from "@agentclientprotocol/sdk";
import {OllamaClient} from "../src/ollama.js";
import {executeTool, runAgentTurn, readWorkspaceFile, writeWorkspaceFile} from "../src/index.js";

vi.mock("node:fs", async importOriginal => ({
    ...await importOriginal<typeof import("node:fs")>(),
    appendFileSync: vi.fn()
}));

afterEach(() => { vi.unstubAllGlobals(); });

describe("stream completion", () => {
    function chat(body: string) {
        vi.stubGlobal("fetch", async () => new Response(body));
        return new OllamaClient().chat([], []);
    }

    it("keeps separate reads and handles a final line without a newline", async () => {
        const calls = ["a", "b"].map(path => ({function: {name: "read_file", arguments: {path}}}));
        const result = await chat(JSON.stringify({message: {tool_calls: calls}, done: true}));
        expect(result.message.tool_calls).toEqual(calls);
    });

    it("rejects unfinished streams and server errors", async () => {
        await expect(chat('{"message":{"content":"partial"}}\n')).rejects.toThrow(/Incomplete/);
        await expect(chat('{"error":"model failed"}')).rejects.toThrow("model failed");
        await expect(chat('broken\n{"done":true}')).rejects.toThrow(SyntaxError);
    });

    it("finishes on done even if the HTTP body stays open", async () => {
        const body = new ReadableStream({start(c) {
            c.enqueue(new TextEncoder().encode('{"done":true,"done_reason":"length"}\n'));
        }});
        vi.stubGlobal("fetch", async () => new Response(body));
        expect((await new OllamaClient().chat([], [])).done_reason).toBe("length");
    });
});

it("uses workspace disk for missing IDE methods, respecting ranges, permissions and symlinks", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "agent-workspace-"));
    const session = {cwd, id: "test", mode: "agent", messages: [], permissionMode: {edit: "allow", execute: "prompt"}} as const;
    const state = {...session, messages: []};
    const path = join(cwd, "dir", "file");
    const client = {request: async () => {throw new Error("Must be implemented by client when advertising fs.readTextFile capability")}} as unknown as AgentContext;
    try {
        await writeWorkspaceFile(state, client, path, "one\ntwo\nthree");
        expect((await readWorkspaceFile(state, client, path, 2, 1)).content).toBe("two");
        symlinkSync(cwd, join(cwd, "link"));
        await expect(readWorkspaceFile(state, client, join(cwd, "link/dir/file"))).rejects.toThrow();
        await expect(readWorkspaceFile(state, client, join(cwd, "../outside"))).rejects.toThrow();
        const denied = {request: async () => {throw new Error("Permission denied")}} as unknown as AgentContext;
        await expect(writeWorkspaceFile(state, denied, path, "bad")).rejects.toThrow("Permission denied");
        const abort = new AbortController();
        const stalled = {request: () => new Promise(() => {})} as unknown as AgentContext;
        const pending = readWorkspaceFile({...state, abort}, stalled, path);
        abort.abort();
        await expect(pending).rejects.toMatchObject({name: "AbortError"});
    } finally {
        rmSync(cwd, {recursive: true, force: true});
    }
});

it("resumes a turn after a dropped stream without replaying a completed read", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "agent-turn-"));
    const request = vi.fn(async () => ({content: "x".repeat(2000000)}));
    const client = {request, notify: vi.fn()} as unknown as AgentContext;
    const call = {function: {name: "read_file", arguments: {path: "example"}}};
    const responses = [
        JSON.stringify({message: {tool_calls: [call]}, done: true}),
        JSON.stringify({message: {tool_calls: [call]}, done: false}),
        JSON.stringify({message: {content: "Finished"}, done: true})
    ];
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => new Response(responses.shift()));
    vi.stubGlobal("fetch", fetchMock);
    try {
        const stop = await runAgentTurn({
            id: "test", cwd, mode: "agent", messages: [],
            permissionMode: {edit: "prompt", execute: "prompt"}
        }, client, "Read example");
        expect(stop).toBe("end_turn");
        expect(request).toHaveBeenCalledTimes(1);
        expect(fetchMock).toHaveBeenCalledTimes(3);
        const body = fetchMock.mock.calls[2][1].body as string;
        expect(body).toBe(fetchMock.mock.calls[1][1].body);
        expect(body.length).toBeLessThan(100000);
        expect(JSON.parse(body).messages.at(-1).content).toContain("Output truncated");
    } finally {
        rmSync(cwd, {recursive: true, force: true});
    }
});

describe("file tool requests", () => {
    const session = {
        id: "test", cwd: "/project", mode: "agent" as const, messages: [],
        permissionMode: {edit: "allow" as const, execute: "prompt" as const}
    };

    it("resolves paths for IDE reads, writes and edits and preserves CRLF and literal dollar signs", async () => {
        const request = vi.fn(async () => ({content: "first\r\nsecond\r\n"}));
        const client = {request} as unknown as AgentContext;
        await executeTool(session, client, "test", "read_file", {path: "my file"});
        await executeTool(session, client, "test", "write_file", {path: "my file", content: "text"});
        await executeTool(session, client, "test", "edit_file", {
            path: "file:///project/my%20file", old_string: "first\nsecond", new_string: "$&\nlast"
        });
        expect(request).toHaveBeenCalledTimes(4);
        for (let i = 1; i <= 4; i++) {
            expect(request).toHaveBeenNthCalledWith(i, expect.any(String), expect.objectContaining({path: "/project/my file"}));
        }
        expect(request).toHaveBeenLastCalledWith("fs/write_text_file", expect.objectContaining({content: "$&\r\nlast\r\n"}));
    });

    it("rejects missing content and suggests a fresh read for stale edits without writing", async () => {
        const request = vi.fn(async () => ({content: "  current line"}));
        const client = {request} as unknown as AgentContext;
        expect(await executeTool(session, client, "test", "write_file", {path: "a"})).toMatch(/^Error/);
        expect(await executeTool(session, client, "test", "edit_file", {
            path: "a", old_string: "    current line", new_string: ""
        })).toContain("read_file with line=1");
        expect(request).toHaveBeenCalledTimes(1);
    });
});

describe("Ollama tool parser recovery", () => {
    const error = JSON.stringify({error: "expected 'call:' prefix"});
    const call = {function: {name: "write_file", arguments: {path: "result.txt", content: "ok"}}};

    function setup(responses: Response[]) {
        const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => {
            const response = responses.shift();
            if (!response) throw new Error("Unexpected extra retry");
            return response;
        });
        vi.stubGlobal("fetch", fetchMock);
        const request = vi.fn(async () => ({}));
        const notify = vi.fn();
        const client = {request, notify} as unknown as AgentContext;
        const cwd = mkdtempSync(join(tmpdir(), "acp-parser-"));
        const run = runAgentTurn({
            id: "test", cwd, mode: "agent", messages: [],
            permissionMode: {edit: "allow", execute: "prompt"}
        }, client, "Write result.txt").finally(() => rmSync(cwd, {recursive: true, force: true}));
        return {run, request, notify, fetchMock};
    }

    it("recovers from streamed and HTTP errors without replaying writes or executing partial calls", async () => {
        const {run, request, fetchMock} = setup([
            new Response(JSON.stringify({message: {tool_calls: [call]}, done: true})),
            new Response(JSON.stringify({message: {tool_calls: [call]}, done: false}) + "\n" + error),
            new Response(error, {status: 500}),
            new Response(JSON.stringify({message: {content: "Finished"}, done: true}))
        ]);
        expect(await run).toBe("end_turn");
        expect(request).toHaveBeenCalledTimes(1);
        expect(fetchMock).toHaveBeenCalledTimes(4);
        const bodies = fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init.body)));
        for (const retry of bodies.slice(2)) {
            expect(retry.messages[0].content).toContain("call:");
            expect(retry.messages.slice(1)).toEqual(bodies[1].messages.slice(1));
            expect(retry.messages.at(-1).role).toBe("tool");
            expect(retry.tools).toEqual(bodies[1].tools);
        }
    });

    const invalidArguments = JSON.stringify({
        error: 'invalid arguments in call to tool "edit_file": invalid character \'"\' after object key:value pair\nrepair failed to produce valid JSON arguments'
    });

    it("regenerates invalid JSON arguments and runs only the corrected edit", async () => {
        const edit = {function: {name: "edit_file", arguments: {
            path: "result.txt", old_string: 'say("old")', new_string: 'say("new")'
        }}};
        const {run, request, fetchMock} = setup([
            new Response(invalidArguments, {status: 500}),
            new Response(JSON.stringify({message: {tool_calls: [call]}, done: false}) + "\n" + invalidArguments),
            new Response(JSON.stringify({message: {tool_calls: [edit]}, done: true})),
            new Response(JSON.stringify({message: {content: "Finished"}, done: true}))
        ]);
        request.mockResolvedValueOnce({content: 'say("old")'});
        expect(await run).toBe("end_turn");
        expect(request).toHaveBeenCalledTimes(2);
        expect(request).toHaveBeenLastCalledWith("fs/write_text_file", expect.objectContaining({content: 'say("new")'}));
        const bodies = fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init.body)));
        for (const retry of bodies.slice(1, 3)) {
            expect(retry.messages[0].content).toContain("JSON");
            expect(retry.messages.slice(1)).toEqual(bodies[0].messages.slice(1));
        }
        expect(bodies[3].messages[0]).toEqual(bodies[0].messages[0]);
    });

    it.each([error, invalidArguments])("stops after two unsuccessful retries for %s", async failure => {
        const {run, notify, fetchMock} = setup(Array.from({length: 3}, () => new Response(failure, {status: 500})));
        await run;
        expect(fetchMock).toHaveBeenCalledTimes(3);
        expect(JSON.stringify(notify.mock.calls)).toContain("task is incomplete");
    });

    it("does not retry unrelated server errors", async () => {
        const {run, fetchMock} = setup([new Response("unrelated error", {status: 500})]);
        await run;
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });
});
