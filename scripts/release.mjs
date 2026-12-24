import {execFileSync} from "node:child_process";
import {createHash} from "node:crypto";
import {appendFileSync, readFileSync} from "node:fs";
import {setTimeout as sleep} from "node:timers/promises";
import {pathToFileURL} from "node:url";

const registry = "https://registry.npmjs.org/ollama-acp";

function parts(version) {
    if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`Expected a stable version, got ${version}`);
    return version.split(".").map(Number);
}

export function compare(a, b) {
    const left = parts(a);
    const right = parts(b);
    return left[0] - right[0] || left[1] - right[1] || left[2] - right[2];
}

export function releaseVersion(tag, latest, sha) {
    const version = tag.replace(/^v/, "");
    const order = compare(version, latest.version);
    if (parts(version).join(".") !== version) throw new Error("Invalid release tag");
    if (order < 0) throw new Error("A newer release is already live");
    if (order === 0 && latest.releaseCommit !== sha) {
        throw new Error("This version was published from a different commit");
    }
    return version;
}

export async function latestPackage() {
    const response = await fetch(`${registry}/latest`, {signal: AbortSignal.timeout(15000)});
    if (!response.ok) throw new Error(`npm metadata request failed: ${response.status}`);
    return response.json();
}

async function prepare() {
    const {GITHUB_SHA: sha, GITHUB_OUTPUT: output, GITHUB_REF_NAME: tag} = process.env;
    if (!sha || !output || !tag || process.env.GITHUB_REF_TYPE !== "tag") throw new Error("Release preparation requires a GitHub Actions checkout");
    const latest = await latestPackage();
    const version = releaseVersion(tag, latest, sha);
    const pkg = JSON.parse(readFileSync("package.json", "utf8"));
    const published = latest.releaseCommit;
    if (published && published !== sha) {
        if (!/^[a-f0-9]{40}$/.test(published)) throw new Error("Invalid published commit");
        // A delayed job or old rerun must not publish older code over a newer release.
        execFileSync("git", ["merge-base", "--is-ancestor", published, sha]);
    }

    if (version !== pkg.version) {
        execFileSync("npm", ["version", version, "--no-git-tag-version", "--ignore-scripts"], {stdio: "inherit"});
    }
    execFileSync("npm", ["pkg", "set", `releaseCommit=${sha}`]);
    execFileSync(process.execPath, ["scripts/registry.mjs", "--sync"]);
    appendFileSync(output, `version=${version}\n`);
    console.log(`ollama-acp@${version} for ${sha}${latest.version === version ? " (already published)" : ""}`);
}

async function publish(version) {
    parts(version);
    // A retry of just this job may follow a successful upload and a failed verification.
    const latest = await latestPackage();
    if (latest.version !== version) {
        if (compare(latest.version, version) > 0) throw new Error("A newer release is already live");
        execFileSync("npm", ["publish", `./ollama-acp-${version}.tgz`, "--access", "public", "--ignore-scripts"],
            {stdio: "inherit"});
    }
    await verify(version);
}

async function verify(version) {
    parts(version);
    const tarball = readFileSync(`ollama-acp-${version}.tgz`);
    const integrity = "sha512-" + createHash("sha512").update(tarball).digest("base64");
    for (let attempt = 0; attempt < 40; attempt++) {
        const latest = await latestPackage();
        if (compare(latest.version, version) > 0) throw new Error("A newer release is already live");
        if (latest.version === version) {
            if (latest.releaseCommit !== process.env.GITHUB_SHA || latest.dist.integrity !== integrity) {
                throw new Error("The published package differs from this build");
            }
            const response = await fetch(`${registry}/-/ollama-acp-${version}.tgz`, {signal: AbortSignal.timeout(30000)});
            if (response.ok && tarball.equals(Buffer.from(await response.arrayBuffer()))) {
                console.log(`Verified public download for ollama-acp@${version}`);
                return;
            }
        }
        await sleep(15000);
    }
    throw new Error("Timed out waiting for the public npm download");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const [, , command, version] = process.argv;
    if (command === "prepare") await prepare();
    else if (command === "publish") await publish(version);
    else throw new Error("Expected prepare or publish");
}
