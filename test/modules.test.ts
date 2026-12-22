import type {AgentContext} from "@agentclientprotocol/sdk";
import {mkdtempSync, mkdirSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, expect, it, vi} from "vitest";
import {authorize} from "../src/requests.js";
import type {Session} from "../src/session.js";
import {createTurnRunner} from "../src/turn.js";
import {searchContentSync, searchFilesSync, snapshotFiles} from "../src/workspace.js";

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
