import type {Session} from "../src/session.js";
import * as acp from "@agentclientprotocol/sdk";
import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import {Readable} from "node:stream";
import {fileURLToPath} from "node:url";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, beforeEach, expect, it, vi} from "vitest";

// Capture the real agent so the SDK can connect to it without starting a subprocess.
vi.mock("@agentclientprotocol/sdk", async importOriginal => {
    const sdk = await importOriginal<typeof acp>();
    return {...sdk, agent: vi.fn(sdk.agent)};
});

let home: string;
let config: string;
beforeEach(() => {
    vi.resetModules();
    home = mkdtempSync(join(tmpdir(), "acp-config-"));
    config = join(home, ".ollama-acp");
    mkdirSync(config);
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    vi.stubEnv("OLLAMA_API_KEY", "");
});

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    rmSync(home, {recursive: true, force: true});
});

function state() {
    return JSON.parse(readFileSync(join(config, "state.json"), "utf8"));
}

type SetOption = (configId: string, value: string) => Promise<acp.SetSessionConfigOptionResponse>;

async function withSession(client: acp.ClientApp, check: (set: SetOption) => Promise<void>) {
    await import("../src/index.js");
    const agent = vi.mocked(acp.agent).mock.results.at(-1)!.value;
    await client.connectWith(agent, async ctx => {
        await ctx.request("initialize", {
            protocolVersion: acp.PROTOCOL_VERSION,
            clientCapabilities: {elicitation: {form: {}}}
        });
        const {sessionId} = await ctx.request("session/new", {cwd: home, mcpServers: []});
        await check((configId, value) => ctx.request("session/set_config_option", {sessionId, configId, value}));
    });
}

function mockServer() {
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
        if (url.endsWith("/api/tags")) return Response.json({models: [{name: "basic"}]});
        const {model} = JSON.parse(String(init?.body));
        return Response.json({capabilities: model === "basic" ? [] : ["thinking"]});
    });
    vi.stubGlobal("fetch", fetch);
    return fetch;
}

it("persists model settings and disables thinking for unsupported models", async () => {
    mockServer();
    await withSession(acp.client(), async set => {
        await set("ollama_model", "reasoner");
        await set("ollama_thinking", "true");
        await set("ollama_context_size", "8192");
        expect(state()).toMatchObject({model: "reasoner", thinking: true, contextSize: 8192});
        await set("ollama_model", "basic");
        expect(state()).toMatchObject({model: "basic", thinking: false, contextSize: 8192});
    });
});

it("adds and reselects URLs without duplicates and rejects unknown servers", async () => {
    mockServer();
    const client = acp.client();
    const local = "http://127.0.0.1:11434";
    const remote = "http://server.test:11434";
    const replies = ["server.test:11434", remote];
    client.onRequest("elicitation/create", () => {
        const url = replies.shift();
        if (!url) return {action: "cancel"};
        return {action: "accept", content: {url}};
    });
    await withSession(client, async set => {
        await expect(set("ollama_url", remote)).rejects.toThrow(/Unknown URL/);
        await set("ollama_url", "__acp_add_url__");
        expect(state().activeUrl).toBe(remote);
        await set("ollama_url", "__acp_add_url__");
        await set("ollama_url", local);
        await set("ollama_url", "__acp_add_url__");
        expect(state()).toMatchObject({urls: [local, remote], activeUrl: local});
    });
});

it("reports a failed connection and clears the warning after retry", async () => {
    const fetch = mockServer();
    await withSession(acp.client(), async set => {
        fetch.mockRejectedValue(new Error("server offline"));
        const offline = await set("ollama_model", "offline-model");
        expect(offline.configOptions).toContainEqual(expect.objectContaining({
            id: "ollama_connection", description: expect.stringContaining("server offline")
        }));
        fetch.mockRejectedValue(new Error(""));
        const silent = await set("ollama_connection", "retry_now");
        const warning = silent.configOptions.find(o => o.id === "ollama_connection");
        expect(warning?.description).toContain("is unreachable. Start Ollama");
        mockServer();
        const online = await set("ollama_connection", "retry_now");
        expect(online.configOptions.some(o => o.id === "ollama_connection")).toBe(false);
    });
});

it("marks only the active server in the list_urls tool result", async () => {
    const urls = ["http://localhost:11434", "https://server.test"];
    writeFileSync(join(config, "state.json"), JSON.stringify({urls, activeUrl: urls[1]}));
    const {executeTool} = await import("../src/index.js");
    const session: Session = {
        id: "test", cwd: home, mode: "plan", messages: [],
        permissionMode: {edit: "deny", execute: "deny"}
    };
    const result = await executeTool(session, {} as acp.AgentContext, session.id, "list_urls", {});
    expect(result.split("\n")).toEqual(["Saved URLs:", urls[0], urls[1] + " (active)"]);
});

async function runCli(flag: string, stdin: Readable = Readable.from([])) {
    const original = process.argv;
    const exit = vi.spyOn(process, "exit").mockReturnValue(undefined as never);
    const output = vi.spyOn(console, "log").mockImplementation(() => {});
    const errors = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    vi.spyOn(process, "stdin", "get").mockReturnValue(stdin as typeof process.stdin);
    try {
        process.argv = [process.execPath, fileURLToPath(new URL("../src/index.ts", import.meta.url)), flag];
        await import("../src/index.js");
        return {exit, output, errors};
    } finally {
        process.argv = original;
    }
}

it("saves piped setup credentials without printing the key", async () => {
    const {exit, errors} = await runCli("--setup", Readable.from([Buffer.from("server.test\nexample-key\n")]));
    expect(exit).toHaveBeenCalledWith(0);
    expect(state()).toMatchObject({activeUrl: "http://server.test", apiKey: "example-key"});
    expect(errors.mock.calls.flat().join("")).not.toContain("example-key");
});

it("accepts the default server in interactive setup", async () => {
    const input = Object.assign(new Readable({read() {}}), {isTTY: true});
    const setup = runCli("--setup", input);
    await vi.waitFor(() => expect(input.listenerCount("data")).toBeGreaterThan(0));
    input.push("\n");
    await new Promise(resolve => setImmediate(resolve));
    input.push("\n");
    const {exit} = await setup;
    expect(exit).toHaveBeenCalledWith(0);
    expect(state().activeUrl).toBe("http://127.0.0.1:11434");
});

it("reports setup input failures without writing incomplete settings", async () => {
    const input = new Readable({read() { this.destroy(new Error("input closed")); }});
    const {exit, errors} = await runCli("--setup", input);
    expect(exit).toHaveBeenCalledWith(1);
    expect(errors).toHaveBeenCalledWith(expect.stringContaining("Setup failed: input closed"));
    expect(state).toThrow(/ENOENT/);
});

it("shows the recorded exit reason and only the five most recent log entries", async () => {
    writeFileSync(join(config, "runtime.json"), JSON.stringify({lastStatus: "clean", reason: "shutdown"}));
    writeFileSync(join(config, "agent.log"), "oldest\na\nb\nc\nd\nnewest\n");
    const {output} = await runCli("--status");
    const text = output.mock.calls[0][0];
    expect(text).toContain("Last exit: clean — shutdown");
    expect(text).toContain(join(config, "agent.log"));
    expect(text).toContain("newest");
    expect(text).not.toContain("oldest");
});

it("shows unknown status on first launch", async () => {
    const {output} = await runCli("--status");
    expect(output).toHaveBeenCalledWith(expect.stringContaining("Last exit: unknown"));
});
