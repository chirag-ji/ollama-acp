import * as acp from "@agentclientprotocol/sdk";
import type {Session} from "./session.js";
import {randomUUID} from "node:crypto";

export async function bounded<T>(request: Promise<T>, signal?: AbortSignal, ms = 120000): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    let cancel: () => void;
    const deadline = new Promise<never>((_, reject) => {
        cancel = () => reject(signal?.reason);
        if (signal?.aborted) return cancel();
        signal?.addEventListener("abort", cancel, {once: true});
        timer = setTimeout(() => reject(new Error("IDE request timed out")), ms);
    });
    try {
        return await Promise.race([request, deadline]);
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", cancel!);
    }
}

export async function authorize(
    session: Session,
    client: acp.AgentContext,
    kind: "edit" | "execute",
    title: string,
    location?: string,
    toolCallId: string = randomUUID()
): Promise<boolean> {
    const mode = session.permissionMode[kind];
    if (mode !== "prompt") return mode === "allow";

    const result = await bounded(client.request(acp.methods.client.session.requestPermission, {
        sessionId: session.id,
        toolCall: {
            toolCallId,
            title,
            kind,
            status: "pending",
            locations: location ? [{path: location}] : []
        },
        options: [
            {optionId: "allow_once", kind: "allow_once", name: "Allow once"},
            {optionId: "allow_always", kind: "allow_always", name: "Allow always"},
            {optionId: "reject_once", kind: "reject_once", name: "Reject"},
            {optionId: "reject_always", kind: "reject_always", name: "Reject always"}
        ]
    }), session.abort?.signal, 300_000);
    if (result.outcome.outcome === "cancelled") return false;
    const {optionId} = result.outcome;
    if (optionId === "allow_always") session.permissionMode[kind] = "allow";
    if (optionId === "reject_always") session.permissionMode[kind] = "deny";
    return optionId === "allow_once" || optionId === "allow_always";
}
