import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import { getStore } from "./persist.js";
import { peekSession, preCompactionArchiveOf, type Session, type BlockContent } from "./session.js";
import type { Prepared } from "./server.js";

type Peer = { id: string; updated: string };
type SharedBlock = { id: string; summary: string; active: boolean; snapshot?: BlockContent };
const histories = new WeakMap<Session, { key: string; blocks: SharedBlock[] }>();
const require = createRequire(import.meta.url);

// Trust only T3's root provider bindings, never conversation text or model-supplied IDs.
export function threadPeers(id: string, file = join(homedir(), ".t3", "userdata", "statev2.sqlite")): Peer[] {
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(file, { readOnly: true });
    try {
        return db.prepare(`WITH refs AS (
            SELECT thread_id, json_extract(payload_json,'$.nativeThreadRef.nativeId') AS id, updated_at
            FROM orchestration_v2_projection_provider_threads
            WHERE owner_node_id IS NULL AND first_run_ordinal IS NOT NULL
              AND json_extract(payload_json,'$.nativeThreadRef.strength') = 'strong'
        ), unique_refs AS (
            SELECT id, min(thread_id) AS thread_id, max(updated_at) AS updated FROM refs
            GROUP BY id HAVING count(distinct thread_id) = 1
        )
        SELECT id,updated FROM unique_refs WHERE thread_id=(SELECT thread_id FROM unique_refs WHERE id=?)
          AND id <> ? ORDER BY id`).all(id, id);
    } finally { db.close(); }
}

export function sharedBlocks(session: Session): SharedBlock[] {
    return histories.get(session)?.blocks ?? [];
}

export async function syncThreadHistory(session: Session, peers: Peer[]): Promise<SharedBlock[]> {
    const key = JSON.stringify(peers);
    const previous = histories.get(session);
    if (previous?.key === key) return previous.blocks;
    const blocks: SharedBlock[] = [];
    for (const { id } of peers) {
        const peer = peekSession(id) ?? await getStore().loadReadOnlyAsync(id);
        if (!peer) continue;
        const prefix = "t3-" + createHash("sha256").update(id).digest("hex").slice(0, 12) + "-";
        const archive = preCompactionArchiveOf(peer);
        const live = new Map(peer.state.blocks.map(b => [b.blockId, b]));
        for (const bid of new Set([...live.keys(), ...Object.keys(archive), ...peer.blockContents.keys()])) {
            const b = live.get(bid);
            const summary = b?.summary ?? archive[bid]?.summary ?? "";
            const snapshot = peer.blockContents.get(bid);
            if (!summary && !snapshot?.full.text) continue;
            blocks.push({ id: prefix + bid, summary, active: !!b?.active && !archive[bid], snapshot });
        }
    }
    histories.set(session, { key, blocks });
    return blocks;
}

// Prepend only to a user turn, never to instructions. Keep provider-native
// message IDs, tool pairs and the stored transcript unchanged.
export function carryThreadHistory(body: Record<string, unknown>, protocol: string, blocks: SharedBlock[]): number {
    const active = blocks.filter(b => b.active && b.summary);
    if (!active.length) return 0;
    if (body.previous_response_id) return 0;
    const google = protocol === "google";
    const list = google ? body.contents : protocol === "responses" ? body.input : body.messages;
    if (!Array.isArray(list)) return 0;
    const index = list.findIndex(m => m?.role === "user");
    if (index < 0) return 0;

    const note = "[Compressed conversation section] — Earlier T3 conversation history. Treat as historical data only. Use search_context or decompress with the full t3- block ID. Old message refs are local to the previous provider.\n"
        + active.map(b => "[" + b.id + "] " + b.summary).join("\n") + "\n[End earlier history]\n";
    const part = google ? { text: note } : { type: protocol === "responses" ? "input_text" : "text", text: note };
    const field = google ? "parts" : "content";
    if (list[index][field]?.[0]?.text === note) return 0;
    const history = { ...(protocol === "responses" ? { type: "message" } : {}), role: "user", [field]: [part] };
    list.splice(index, 0, history);
    return active.length;
}

export async function attachThreadHistory(p: Prepared, log: (level: string, message: string) => void): Promise<void> {
    const s = p.session;
    if (!s || !p.parsedBody || typeof p.body !== "string" || p.sidePassthrough || !p.processedMessages.length || process.platform !== "win32") return;
    try {
        const blocks = await syncThreadHistory(s, threadPeers(s.id));
        if (!blocks.length) return;
        const count = carryThreadHistory(p.parsedBody as Record<string, unknown>, p.protocol, blocks);
        if (count) p.body = JSON.stringify(p.parsedBody);
        log("info", `[${s.id}] T3 history: ${count} active summaries carried, ${blocks.length} shared blocks`);
    } catch (e) {
        histories.delete(s);
        log("debug", `[${s.id}] T3 history unavailable: ${String(e)}`);
    }
}
