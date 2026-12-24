import {readFileSync} from "node:fs";
import {pathToFileURL} from "node:url";
import {compare, latestPackage} from "./release.mjs";

const upstream = "agentclientprotocol/registry";
const owner = "chirag-ji";
const fork = `${owner}/registry`;
const path = "ollama-acp/agent.json";
const api = async (route, method = "GET", data) => {
    const token = process.env.ACP_REGISTRY_TOKEN;
    if (!token) throw new Error("Configure the ACP_REGISTRY_TOKEN Actions secret, then rerun the registry job.");
    const response = await fetch(`https://api.github.com/repos/${route}`, {
        method,
        headers: {Authorization: `Bearer ${token}`, "Content-Type": "application/json"},
        body: JSON.stringify(data),
        signal: AbortSignal.timeout(30000)
    });
    if (response.status === 404 && method === "GET" && route.includes("/contents/")) return null;
    if (!response.ok) throw new Error(`GitHub ${method} ${route}: ${response.status} ${(await response.json()).message}`);
    return response.json();
};

async function findOpenPR(request) {
    for (let page = 1; ; page++) {
        const pulls = await request(`${upstream}/pulls?state=open&base=main&per_page=100&page=${page}`);
        const match = pulls.find(({head}) => head.repo?.full_name === fork &&
            /^(add-ollama-acp|ollama-acp-v\d+\.\d+\.\d+)$/.test(head.ref));
        if (match || pulls.length < 100) return match;
    }
}

function manifest(file) {
    return JSON.parse(Buffer.from(file.content, "base64").toString("utf8"));
}

function updateVersion(agent, version) {
    if (agent.id !== "ollama-acp") throw new Error("Unexpected registry entry");
    if (compare(agent.version, version) > 0) throw new Error("Refusing to downgrade a newer registry entry");
    agent.version = version;
    agent.distribution.npx.package = `ollama-acp@${version}`;
    return JSON.stringify(agent, null, 2) + "\n";
}

export async function syncRegistry(version, request = api) {
    const spec = `ollama-acp@${version}`;
    const local = JSON.parse(readFileSync(`registry/${path}`, "utf8"));
    if (local.version !== version || local.distribution.npx.package !== spec) {
        throw new Error("Registry artifact does not match the release");
    }
    const pr = await findOpenPR(request);
    const branch = pr?.head.ref ?? `ollama-acp-v${version}`;
    const message = `Update Ollama Agent to ${version}`;
    const link = `[${spec}](https://www.npmjs.com/package/ollama-acp/v/${version})`;
    const description = `Ollama Agent supports local and remote Ollama servers. This release uses ${link} via npx.`;

    if (!pr) {
        const base = await request(`${upstream}/commits/main`);
        const current = await request(`${upstream}/contents/${path}?ref=${base.sha}`);
        if (current && compare(manifest(current).version, version) >= 0) {
            console.log("The upstream registry is already current.");
            return;
        }
        // Start from upstream main, even when the fork's default branch is stale.
        const refs = await request(`${fork}/git/matching-refs/heads/${branch}`);
        if (!refs.some(entry => entry.ref === `refs/heads/${branch}`)) {
            const files = current ? {"agent.json": updateVersion(manifest(current), version)} :
                Object.fromEntries(["agent.json", "README.md", "icon.svg"].map(name =>
                    [name, readFileSync(`registry/ollama-acp/${name}`, "utf8")]));
            const tree = await request(`${fork}/git/trees`, "POST", {
                base_tree: base.commit.tree.sha,
                tree: Object.entries(files).map(([name, content]) => ({
                    path: `ollama-acp/${name}`, mode: "100644", type: "blob", content
                }))
            });
            const commit = await request(`${fork}/git/commits`, "POST", {
                message, tree: tree.sha, parents: [base.sha]
            });
            await request(`${fork}/git/refs`, "POST", {ref: `refs/heads/${branch}`, sha: commit.sha});
        }
    }

    const entry = await request(`${fork}/contents/${path}?ref=${branch}`);
    if (!entry) throw new Error(`No Ollama Agent manifest on ${branch}`);
    const agent = manifest(entry);
    if (agent.version !== version || agent.distribution.npx.package !== spec) {
        const content = Buffer.from(updateVersion(agent, version)).toString("base64");
        await request(`${fork}/contents/${path}`, "PUT", {branch, message, sha: entry.sha, content});
    }

    if (!pr) {
        const created = await request(`${upstream}/pulls`, "POST", {
            title: message, body: description, head: `${owner}:${branch}`, base: "main"
        });
        return created.html_url;
    }
    const replaceVersion = text => text.replace(/(ollama-acp@|ollama-acp\/v\/|Ollama Agent to )\d+\.\d+\.\d+/g,
        (_, prefix) => prefix + version);
    const title = replaceVersion(pr.title);
    const body = replaceVersion(pr.body ?? "");
    if (title !== pr.title || body !== (pr.body ?? "")) {
        await request(`${upstream}/pulls/${pr.number}`, "PATCH", {title, body});
    }
    return pr.html_url;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const latest = await latestPackage();
    if (latest.version !== process.argv[2] || latest.releaseCommit !== process.env.GITHUB_SHA) {
        throw new Error("Registry sync requires the latest verified npm release");
    }
    const url = await syncRegistry(latest.version);
    if (url) console.log(`Registry PR: ${url}`);
}
