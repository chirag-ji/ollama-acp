import {createHash} from "node:crypto";
import {type Dirent, readdirSync, readFileSync, statSync} from "node:fs";
import {join, relative} from "node:path";

const SKIP_DIRS = new Set(["node_modules", ".git", ".venv", "__pycache__", "build", "dist", ".idea", "target", ".gradle"]);

function globMatch(name: string, pattern: string): boolean {
    const regex = pattern
        .replace(/[.+^${}()|[\]\\]/g, String.raw`\$&`)
        .replaceAll("**", "{{GLOBSTAR}}")
        .replaceAll("*", "[^/]*")
        .replaceAll("?", "[^/]")
        .replaceAll("{{GLOBSTAR}}", ".*");
    return new RegExp(`^${regex}$`, "i").test(name);
}

export function listDirSync(dirPath: string, pattern?: string): string {
    const entries = readdirSync(dirPath, {withFileTypes: true});
    const lines: string[] = [];
    for (const entry of entries) {
        if (entry.name.startsWith(".") && !pattern) continue;
        if (pattern && !globMatch(entry.name, pattern)) continue;
        lines.push(entry.isDirectory() ? `${entry.name}/` : entry.name);
    }
    lines.sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
    return lines.length ? lines.join("\n") : "(empty directory)";
}

const SEARCH_LIMIT = 100;

function* walkWorkspace(dir: string): Generator<{ path: string; entry: Dirent }> {
    let entries: Dirent[];
    try {
        entries = readdirSync(dir, {withFileTypes: true});
    } catch {
        return; // Skip directories that disappeared or cannot be read.
    }
    for (const entry of entries) {
        if (SKIP_DIRS.has(entry.name)) continue;
        const path = join(dir, entry.name);
        if (entry.isDirectory()) yield* walkWorkspace(path);
        else yield {path, entry};
    }
}

export function searchFilesSync(root: string, pattern: string): string {
    const results: string[] = [];
    for (const {path, entry} of walkWorkspace(root)) {
        if (globMatch(entry.name, pattern) || globMatch(relative(root, path), pattern)) {
            results.push(path);
            if (results.length === SEARCH_LIMIT) break;
        }
    }
    return results.length ? results.join("\n") : "(no matching files)";
}

function readLines(path: string): string[] {
    try {
        return readFileSync(path, "utf8").split("\n");
    } catch {
        return [];
    }
}

function searchRegex(query: string): RegExp {
    try {
        return new RegExp(query, "i");
    } catch {
        return new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`), "i");
    }
}

export function searchContentSync(root: string, query: string, filePattern?: string): string {
    const results: string[] = [];
    const regex = searchRegex(query);
    for (const {path, entry} of walkWorkspace(root)) {
        if (!entry.isFile()) continue;
        if (filePattern && filePattern !== "*" && !globMatch(entry.name, filePattern)) continue;
        for (const [index, line] of readLines(path).entries()) {
            if (regex.test(line)) results.push(`${path}:${index + 1}:${line}`);
            if (results.length === SEARCH_LIMIT) return results.join("\n");
        }
    }
    return results.length ? results.join("\n") : "(no matches found)";
}

export type FileChange = { path: string; change: "created" | "modified" | "deleted" };
export type FileChangeTracker = Map<string, {
    path: string;
    kind: FileChange["change"];
    originalHash?: string;
}>;

export type RecordedChange = FileChange & { oldText?: string | null; newText?: string };

function fingerprint(text: string): string {
    return createHash("sha256").update(text).digest("hex");
}

// Fold each operation into a net change without retaining entire files in memory.
export function recordChange(tracker: FileChangeTracker, change: RecordedChange): void {
    const {path, oldText, newText} = change;
    const prior = tracker.get(path);
    const created = prior ? prior.kind === "created" : change.change === "created";
    let originalHash = prior?.originalHash;
    if (!prior && typeof oldText === "string") originalHash = fingerprint(oldText);
    if ((created && change.change === "deleted") ||
        (originalHash && newText !== undefined && fingerprint(newText) === originalHash)) {
        tracker.delete(path);
        return;
    }
    let kind: FileChange["change"] = created ? "created" : "modified";
    if (change.change === "deleted") kind = "deleted";
    tracker.set(path, {path, kind, originalHash});
}

export function snapshotFiles(root: string): Map<string, string> {
    const snapshot = new Map<string, string>();
    for (const {path, entry} of walkWorkspace(root)) {
        if (!entry.isFile()) continue;
        try {
            const {size, mtimeMs} = statSync(path);
            snapshot.set(path, `${size}:${mtimeMs}`);
        } catch {
            // Files may disappear between enumeration and stat.
        }
    }
    return snapshot;
}

export function diffSnapshots(before: Map<string, string>, after: Map<string, string>): FileChange[] {
    const changes: FileChange[] = [];
    for (const [path, sig] of after) {
        const prev = before.get(path);
        if (prev === undefined) changes.push({path, change: "created"});
        else if (prev !== sig) changes.push({path, change: "modified"});
    }
    for (const path of before.keys()) {
        if (!after.has(path)) changes.push({path, change: "deleted"});
    }
    return changes;
}

export function mergeFileChanges(snapshotChanges: FileChange[], tracker: FileChangeTracker | undefined): FileChange[] {
    const byPath = new Map<string, FileChange>();
    for (const c of snapshotChanges) byPath.set(c.path, c);
    for (const t of tracker?.values() ?? []) {
        const existing = byPath.get(t.path);
        if (!existing) byPath.set(t.path, {path: t.path, change: t.kind});
        else if (existing.change === "modified" && t.kind === "created") byPath.set(t.path, {
            path: t.path,
            change: "created"
        });
    }
    return [...byPath.values()];
}
