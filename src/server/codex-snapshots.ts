import { snapshotKind } from "./host-snapshots.js";
import type { ResponseInputItem } from "acp-kernel/wire";

// Codex appends full snapshots alongside incremental instructions. Only the
// newest snapshot of each kind describes the current environment.
export function pruneCodexSnapshots(input: ResponseInputItem[], codexHost: boolean): ResponseInputItem[] {
    let skills = false;
    let commands = false;
    const kept: ResponseInputItem[] = [];
    for (let i = input.length - 1; i >= 0; i--) {
        const item = input[i]!;
        if (item.type !== "message" || item.role !== "developer" || !Array.isArray(item.content)) {
            kept.push(item);
            continue;
        }
        // T3 can supply its own user-agent. Codex labels each harness part on the wire.
        const meta = item.internal_chat_message_metadata_passthrough as Record<string, unknown> | undefined;
        const kinds = meta?.content_item_kinds;
        const details = meta?.content_item_metadata;
        if (!codexHost && !Array.isArray(kinds)) {
            kept.push(item);
            continue;
        }
        const content = item.content;
        const indexes = content.map((_, index) => index);
        for (let j = content.length - 1; j >= 0; j--) {
            const part = content[j];
            if (part?.type !== "input_text" || typeof part.text !== "string") continue;
            const kind = snapshotKind(part.text);
            if (!kind || (!codexHost && (!Array.isArray(kinds) || kinds[j] !== kind))) continue;
            if (kind === "exec.command_sessions") {
                if (commands) indexes.splice(j, 1);
                commands = true;
            } else {
                if (skills) indexes.splice(j, 1);
                skills = true;
            }
        }
        if (indexes.length === content.length) kept.push(item);
        else if (indexes.length) {
            const updated: ResponseInputItem = { ...item, content: indexes.map(j => content[j]) };
            if (meta) updated.internal_chat_message_metadata_passthrough = {
                ...meta,
                ...(Array.isArray(kinds) && { content_item_kinds: indexes.map(j => kinds[j]) }),
                ...(Array.isArray(details) && { content_item_metadata: indexes.map(j => details[j]) }),
            };
            kept.push(updated);
        }
    }
    return kept.reverse();
}
