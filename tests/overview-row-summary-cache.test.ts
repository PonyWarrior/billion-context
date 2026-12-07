import test from "node:test";
import assert from "node:assert/strict";
import { _setStoreForTest } from "../src/persist.ts";
import { buildSessionList } from "../src/web/sessions-data.ts";

// The overview's per-session row-summary cache must re-derive whenever the row changes.
test("overview row-summary cache: unchanged rows reuse, changed rows re-derive", async () => {
    const row = (requests: number, metadata: Record<string, unknown>) => ({
        sessionId: "s1", title: "T", hostTitle: undefined, label: undefined, protocol: "openai", origin: undefined, status: "active",
        updatedAt: 1000, statsJson: JSON.stringify({ requests, contextTokens: 5 }), metadataJson: JSON.stringify(metadata),
        blocks: 0, firstTopic: null, firstSummary: null, activeCompressedTokens: 0, egressRecords: 0,
    });
    let current = row(3, { lastModel: "m-a" });
    _setStoreForTest({ webSummaryBaseline: () => "authoritative", unifiedWebSummaries: () => [current], setSessionCommitListener() {} } as never);
    const a = (await buildSessionList()).find((s) => s.id === "s1");
    const b = (await buildSessionList()).find((s) => s.id === "s1");
    assert.equal(a, b, "unchanged row served from cache");
    current = row(4, { lastModel: "m-a" });
    assert.equal((await buildSessionList()).find((s) => s.id === "s1")?.requests, 4, "stats change re-derives");
    current = row(4, { lastModel: "m-bb" });
    assert.equal((await buildSessionList()).find((s) => s.id === "s1")?.model, "m-bb", "metadata change re-derives");
});
