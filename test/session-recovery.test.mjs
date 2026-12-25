import {expect, it} from "vitest";
import {spawn} from "node:child_process";
import {randomUUID} from "node:crypto";
import {once} from "node:events";
import {mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync} from "node:fs";
import {createServer} from "node:http";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createInterface} from "node:readline";

async function launch(home) {
    const child = spawn(process.execPath, ["dist/index.js"], {env: {...process.env, HOME: home}});
    const lines = createInterface({input: child.stdout})[Symbol.asyncIterator]();
    let id = 0;
    const updates = [];
    async function request(method, params) {
        child.stdin.write(JSON.stringify({jsonrpc: "2.0", id: ++id, method, params}) + "\n");
        while (true) {
            const {value, done} = await lines.next();
            if (done) throw new Error("Agent exited before responding");
            const packet = JSON.parse(value);
            if (packet.id === id) {
                if (packet.error) throw new Error(JSON.stringify(packet.error));
                return packet.result;
            }
            if (packet.params?.update?.content) updates.push(packet.params.update.content.text);
        }
    }
    async function stop() {
        if (child.exitCode !== null || child.signalCode) return;
        const exited = once(child, "exit");
        child.kill("SIGKILL");
        await exited;
    }
    try {
        const init = await request("initialize", {protocolVersion: 1, clientCapabilities: {}, clientInfo: {name: "air-plugin:studio", version: "test"}});
        expect(init.agentCapabilities).toMatchObject({loadSession: true, sessionCapabilities: {resume: {}}});
        return {request, updates, stop};
    } catch (error) {
        await stop();
        throw error;
    }
}

it("restores model context after restart and replays visible history only on load", async () => {
    const home = mkdtempSync(join(tmpdir(), "ollama-reconnect-"));
    const config = join(home, ".ollama-acp");
    const chats = [];
    let offline = false;
    const server = createServer(async (req, res) => {
        if (offline && req.url !== "/api/chat") return;
        if (req.url !== "/api/chat") return res.end(JSON.stringify({models: [], capabilities: []}));
        let data = "";
        for await (const part of req) data += part;
        chats.push(JSON.parse(data).messages);
        res.end(JSON.stringify({message: {role: "assistant", content: "answer"}, done: true}) + "\n");
    });
    let agent;
    try {
        server.listen(0, "127.0.0.1");
        await once(server, "listening");
        mkdirSync(config);
        const urls = ["http://127.0.0.1:" + server.address().port];
        writeFileSync(join(config, "state.json"), JSON.stringify({urls}));
        const workspace = {cwd: home, mcpServers: []};
        agent = await launch(home);
        const {sessionId} = await agent.request("session/new", workspace);
        const params = {...workspace, sessionId};
        await agent.request("session/set_mode", {sessionId, modeId: "plan"});
        const prompt = text => ({sessionId, prompt: [{type: "text", text}]});
        const first = "a".repeat(8191) + "🚀test";
        await agent.request("session/prompt", prompt(first));
        await agent.stop();
        expect(statSync(join(config, "sessions", sessionId + ".json")).mode & 0o077).toBe(0);

        agent = await launch(home);
        await expect(agent.request("session/load", {...params, cwd: tmpdir()})).rejects.toThrow();
        await expect(agent.request("session/load", {...params, sessionId: "../state"})).rejects.toThrow();
        offline = true;
        const loaded = await agent.request("session/load", params);
        expect(loaded.modes.currentModeId).toBe("plan");
        expect(agent.updates).toEqual(["a".repeat(8191), "🚀test", "answer"]);
        await agent.stop();

        agent = await launch(home);
        await agent.request("session/resume", params);
        expect(agent.updates).toEqual([]);
        await agent.request("session/prompt", prompt("second"));
        expect(chats.at(-1).slice(1).map(m => m.content)).toEqual([first, "answer", "second"]);

        const legacy = randomUUID();
        await agent.request("session/resume", {...workspace, sessionId: legacy});
        await agent.request("session/prompt", {...prompt("fresh"), sessionId: legacy});
        expect(agent.updates.join("")).toContain("without earlier chat history");
        expect(chats.at(-1).slice(1).map(m => m.content)).toEqual(["fresh"]);
    } finally {
        await agent?.stop();
        server.close();
        server.closeAllConnections();
        rmSync(home, {recursive: true, force: true});
    }
}, 15000);
