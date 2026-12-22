import {readFileSync, writeFileSync} from "node:fs";

const manifest = new URL("../registry/ollama-acp/agent.json", import.meta.url);
const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const agent = JSON.parse(readFileSync(manifest, "utf8"));
const spec = `${pkg.name}@${pkg.version}`;

if (process.argv.includes("--sync")) {
    agent.version = pkg.version;
    agent.distribution.npx.package = spec;
    writeFileSync(manifest, JSON.stringify(agent, null, 2) + "\n");
}

if (agent.version !== pkg.version || agent.distribution.npx.package !== spec) {
    throw new Error(`Expected ${spec} in the ACP registry entry. Run npm run registry:sync.`);
}
