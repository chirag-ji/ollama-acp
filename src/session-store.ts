import {randomUUID} from "node:crypto";
import {mkdirSync, readFileSync, renameSync, rmSync, writeFileSync} from "node:fs";
import {join} from "node:path";
import {reconcileInterruptedTools, type Session} from "./session.js";

type Snapshot = Pick<Session, "cwd" | "mode" | "messages" | "lastPromptTokens" | "transcript" | "missingHistory">;

export class SessionStore {
    constructor(private readonly directory: string) {}

    private path(id: string): string {
        if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id)) {
            throw new Error("Invalid session ID");
        }
        return join(this.directory, id + ".json");
    }

    read(id: string): Snapshot | undefined {
        let raw: string;
        try {
            raw = readFileSync(this.path(id), "utf8");
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
            throw error;
        }
        const state: Snapshot = JSON.parse(raw);
        if (typeof state?.cwd !== "string" || !["plan", "agent"].includes(state.mode)
            || !Array.isArray(state.messages) || !Array.isArray(state.transcript)
            || !state.transcript.every(turn => typeof turn?.prompt === "string" && typeof turn.answer === "string")
            || !state.messages.every(message => ["system", "assistant", "user", "tool"].includes(message?.role))) {
            throw new Error("Invalid saved session");
        }
        reconcileInterruptedTools(state.messages);
        return state;
    }

    save({id, cwd, mode, messages, lastPromptTokens, transcript, missingHistory}: Session): void {
        const state: Snapshot = {cwd, mode, messages, lastPromptTokens, transcript, missingHistory};
        const file = this.path(id);
        mkdirSync(this.directory, {recursive: true, mode: 0o700});
        const temp = file + "." + randomUUID();
        try {
            writeFileSync(temp, JSON.stringify(state), {mode: 0o600, flag: "wx"});
            renameSync(temp, file);
        } finally {
            rmSync(temp, {force: true});
        }
    }
}
