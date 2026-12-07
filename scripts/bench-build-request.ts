/** Rebuilds a real-size Anthropic /v1/messages body from a stored session (READ-ONLY on the db).
 *  Run: node --import tsx scripts/bench-build-request.ts <index.db> <sessionId> <out.json>
 *  Live rows by seq → core messages → coreToAnthropic. Raw system rows (rawAnthropicMessage) become
 *  the top-level system; a minimal tools list is synthesized. */
import { DatabaseSync } from "node:sqlite";
import { writeFileSync } from "node:fs";
import { coreToAnthropic, anthropicToCore, type BiliMessage } from "acp-kernel/wire";

const [dbPath, sid, out] = process.argv.slice(2);
const db = new DatabaseSync(dbPath, { readOnly: true });
const rows = db.prepare(
    "SELECT m.seq, m.msg_id, c.bytes FROM messages m JOIN content c ON c.hash = m.content_hash WHERE m.session_id = ? AND m.retired_at IS NULL ORDER BY m.seq",
).all(sid) as { seq: number; msg_id: string; bytes: Uint8Array }[];
const dec = new TextDecoder();
const msgs: BiliMessage[] = [];
for (const r of rows) {
    const m = JSON.parse(dec.decode(r.bytes)) as BiliMessage;
    msgs.push(m);
}
// in-message system rows (rawAnthropicMessage) stay in place, as the client sent them
const sys = msgs.filter((m) => m.role === "system" && !m.rawAnthropicMessage);
const conv = msgs.filter((m) => m.role !== "system" || m.rawAnthropicMessage);
const wire = coreToAnthropic(conv);
// trailing message must be user for a valid request
while (wire.length && wire[wire.length - 1].role !== "user") wire.pop();
const systemText = sys.map((m) => m.text ?? "").filter(Boolean).join("\n\n") || "You are a helpful assistant.";
const toolNames = new Set<string>();
for (const m of conv) if (m.contentType === "tool-call" && typeof (m as { toolName?: string }).toolName === "string") toolNames.add((m as { toolName: string }).toolName);
const body = {
    model: "claude-opus-5-5",
    max_tokens: 32000,
    stream: true,
    system: [{ type: "text", text: systemText }],
    tools: [...toolNames].map((name) => ({ name, description: `tool ${name}`, input_schema: { type: "object", properties: {}, additionalProperties: true } })),
    messages: wire,
};
const flat = anthropicToCore(body as never);
const json = JSON.stringify(body);
writeFileSync(out, json);
console.log(JSON.stringify({ rows: rows.length, sys: sys.length, wireMsgs: wire.length, tools: toolNames.size, coreMsgs: (flat as { messages?: unknown[] }).messages?.length, bytes: json.length }));
