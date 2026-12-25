import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createCore, defaultConfig } from "acp-kernel";
import { getSession } from "../src/session.ts";
import { _setStoreForTest, SessionStore } from "../src/persist.ts";
import { executeProxyTool } from "../src/loop/core.ts";
import { carryThreadHistory, syncThreadHistory, threadPeers } from "../src/t3-history.ts";

test("T3 links only unique, strong, root bindings from the same thread", () => {
    const dir = mkdtempSync(join(tmpdir(), "bili-t3-"));
    const file = join(dir, "test.db");
    const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");
    const db = new DatabaseSync(file);
    try {
        db.exec("create table orchestration_v2_projection_provider_threads(thread_id, payload_json, updated_at, owner_node_id, first_run_ordinal)");
        const add = (thread: string, nativeId: string, strength = "strong", owner: string | null = null) =>
            db.prepare("insert into orchestration_v2_projection_provider_threads values(?,?,1,?,1)").run(thread, JSON.stringify({ nativeThreadRef: { nativeId, strength } }), owner);
        add("A", "neon");
        add("A", "astra");
        add("A", "weak", "weak");
        add("A", "child", "strong", "node");
        add("B", "other");
        assert.deepEqual(threadPeers("neon", file).map(p => p.id), ["astra"]);
        assert.deepEqual(threadPeers("astra", file).map(p => p.id), ["neon"]);
        add("B", "neon");
        assert.deepEqual(threadPeers("astra", file), []);
        assert.deepEqual(threadPeers("neon", file), []);
    } finally {
        db.close();
        rmSync(dir, { recursive: true });
    }
});

test("shared history survives both directions, local IDs and archives remain distinct", async () => {
    _setStoreForTest(new SessionStore({ enabled: false }));
    const a = getSession("t3-test-A"), b = getSession("t3-test-B");
    for (const s of [a, b]) {
        s.state.blocks.push({ blockId: "b1", active: true, summary: s.id, effectiveMessageIds: [], directBlockIds: [], tier: 1 } as never);
        s.blockContents.set("b1", { one: null, full: { text: s.id + " needle", count: 1 } });
    }
    a.blockContents.set("b2", { one: null, full: { text: "retiredneedle", count: 1 } });
    const blocks = await syncThreadHistory(b, [{id: a.id, updated: "1"}]);
    const ctx = { session: b, core: createCore(), config: defaultConfig(258400), messages: [], log: () => {} };
    for (const protocol of ["google", "responses", "anthropic", "openai"]) {
        const key = protocol === "google" ? "contents" : protocol === "responses" ? "input" : "messages";
        const body = { [key]: [{role:"user", content:"here", parts:[{text:"here"}]}] };
        assert.equal(carryThreadHistory(body, protocol, blocks), 1);
        assert.equal(carryThreadHistory(body, protocol, blocks), 0);
        assert.ok(JSON.stringify(body).includes(a.id));
        assert.ok(!JSON.stringify(body).includes("retiredneedle"));
    }
    const result = executeProxyTool("search_context", {query:"needle"}, ctx).text;
    for (const block of blocks) {
        assert.ok(result.includes(block.id));
        assert.ok(executeProxyTool("decompress", {blockId:block.id}, ctx).text.endsWith(block.snapshot!.full.text));
    }
    assert.equal(b.state.blocks[0]!.summary, b.id);
    assert.equal((await syncThreadHistory(a, [{id:b.id, updated:"2"}]))[0]!.summary, b.id);
    await syncThreadHistory(b, []);
    assert.equal(executeProxyTool("decompress", {blockId:blocks[0]!.id}, ctx).outcome, "failure");
});
