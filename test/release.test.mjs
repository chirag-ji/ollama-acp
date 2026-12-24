import {describe, expect, it, vi} from "vitest";
import {readFileSync} from "node:fs";
import {releaseVersion} from "../scripts/release.mjs";
import {syncRegistry} from "../scripts/registry-pr.mjs";

const agent = JSON.parse(readFileSync("registry/ollama-acp/agent.json", "utf8"));
const {version} = agent;
const fork = "chirag-ji/registry";
const upstream = "agentclientprotocol/registry";
const branch = "add-ollama-acp";
const pr = {
    number: 906, head: {ref: branch, repo: {full_name: fork}},
    title: "Add Ollama Agent via npm", html_url: "pr-url",
    body: "Keep this note. [ollama-acp@0.0.1](https://www.npmjs.com/package/ollama-acp/v/0.0.1)"
};
const old = {...agent, version: "0.0.1", distribution: {npx: {package: "ollama-acp@0.0.1"}}};
const file = value => ({sha: "file", content: Buffer.from(JSON.stringify(value)).toString("base64")});

describe("GitHub release tags", () => {
    const latest = {version: "0.1.9", releaseCommit: "previous"};

    it.each(["v1.2.3", "1.2.3"])("uses the exact version from %s", tag => {
        expect(releaseVersion(tag, latest, "current")).toBe("1.2.3");
    });

    it.each(["v0.1.8", "v1.0.0-beta", "v01.2.3", "main", "v1.2"])("rejects %s", tag => {
        expect(() => releaseVersion(tag, latest, "current")).toThrow();
    });

    it("allows retries of the same version only for the same commit", () => {
        expect(releaseVersion("v0.1.9", latest, "previous")).toBe("0.1.9");
        expect(() => releaseVersion("v0.1.9", latest, "current")).toThrow("different commit");
    });
});

describe("registry synchronization", () => {
    it("updates the existing PR and preserves review edits", async () => {
        const request = vi.fn().mockResolvedValueOnce([pr])
            .mockResolvedValueOnce(file({...old, description: "reviewed"}));
        expect(await syncRegistry(version, request)).toBe(pr.html_url);
        const [, method, change] = request.mock.calls[2];
        expect(method).toBe("PUT");
        expect(change).toMatchObject({branch, sha: "file"});
        expect(JSON.parse(Buffer.from(change.content, "base64").toString())).toEqual({...agent, description: "reviewed"});
        expect(request.mock.calls[3]).toEqual([`${upstream}/pulls/906`, "PATCH", {
            title: pr.title, body: pr.body.replaceAll("0.0.1", version)
        }]);
    });

    it("does not write on a repeated sync or edit someone else's branch", async () => {
        const other = {...pr, head: {ref: branch, repo: {full_name: "other/registry"}}};
        const request = vi.fn().mockResolvedValueOnce([other, {...pr, body: "Reviewed"}]).mockResolvedValueOnce(file(agent));
        await syncRegistry(version, request);
        expect(request).toHaveBeenCalledTimes(2);
        expect(request.mock.calls[1][0]).toBe(`${fork}/contents/ollama-acp/agent.json?ref=${branch}`);
    });

    it("never downgrades an open registry submission", async () => {
        const request = vi.fn().mockResolvedValueOnce([pr]).mockResolvedValueOnce(file({...agent, version: "999.0.0"}));
        await expect(syncRegistry(version, request)).rejects.toThrow("downgrade");
        expect(request).toHaveBeenCalledTimes(2);
    });

    it.each([true, false])("opens a PR based on upstream main, existing listing = %s", async exists => {
        const request = vi.fn().mockResolvedValueOnce([])
            .mockResolvedValueOnce({sha: "main", commit: {tree: {sha: "tree"}}})
            .mockResolvedValueOnce(exists ? file(old) : null)
            .mockResolvedValueOnce([]).mockResolvedValueOnce({sha: "newtree"})
            .mockResolvedValueOnce({sha: "commit"}).mockResolvedValueOnce({})
            .mockResolvedValueOnce(file(agent)).mockResolvedValueOnce({html_url: "new-pr"});
        expect(await syncRegistry(version, request)).toBe("new-pr");
        const tree = request.mock.calls[4][2];
        expect(tree.base_tree).toBe("tree");
        expect(tree.tree).toHaveLength(exists ? 1 : 3);
        expect(request.mock.calls[5][2].parents).toEqual(["main"]);
        expect(request.mock.calls[8]).toEqual([`${upstream}/pulls`, "POST", expect.objectContaining({
            base: "main", head: `chirag-ji:ollama-acp-v${version}`
        })]);
    });

    it("skips a redundant PR after upstream has updated the pin", async () => {
        const request = vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce({sha: "main"}).mockResolvedValueOnce(file(agent));
        await syncRegistry(version, request);
        expect(request).toHaveBeenCalledTimes(3);
    });
});
