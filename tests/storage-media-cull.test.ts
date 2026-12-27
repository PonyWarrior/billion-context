import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { splitMediaContent, isMediaPlaceholder } from "../src/storage/identity.js";
import { planIngest, type LegacySessionLike } from "../src/storage/ingest.js";
import { UnifiedStore } from "../src/storage/store.js";
import { messageImageBytes } from "../src/image-restore.js";
import { resolveMediaCullConfig } from "../src/knobs.js";

test("splitMediaContent extracts Google inlineData.data and Anthropic source.data into CAS", () => {
    const blob = "A".repeat(4096);
    const googleMsg = JSON.stringify({
        id: "h_g1",
        role: "tool",
        contentType: "tool-result",
        rawGoogleParts: [
            {
                functionResponse: {
                    name: "read_file",
                    parts: [{ inlineData: { mimeType: "video/mp4", data: blob } }],
                },
            },
            { inlineData: { mimeType: "image/png", data: blob } },
        ],
    });
    const gSplit = splitMediaContent(googleMsg);
    assert.equal(gSplit.media.length, 1, "identical inlineData blobs deduplicate to 1 CAS entry");
    assert.equal(gSplit.media[0]!.bytes, blob);
    assert.ok(!gSplit.content.includes(blob), "raw base64 removed from stored content");
    assert.ok(gSplit.content.includes(`"data":"{$media:${gSplit.media[0]!.hash}}"`));

    const anthropicMsg = JSON.stringify({
        id: "h_a1",
        role: "tool",
        contentType: "tool-result",
        rawAnthropicBlock: {
            type: "tool_result",
            content: [
                { type: "image", source: { type: "base64", media_type: "image/png", data: blob } },
            ],
        },
    });
    const aSplit = splitMediaContent(anthropicMsg);
    assert.equal(aSplit.media.length, 1);
    assert.equal(aSplit.media[0]!.hash, gSplit.media[0]!.hash, "same bytes share CAS hash across protocols");
    assert.ok(!aSplit.content.includes(blob));

    const gResplit = splitMediaContent(gSplit.content);
    assert.equal(gResplit.content, gSplit.content);
    assert.equal(gResplit.media.length, 0);
});

test("UnifiedStore hydrates inlineData/source.data byte-identically and culls folded/aged media safely", () => {
    const dir = mkdtempSync(join(tmpdir(), "bili-media-cull-"));
    const dbPath = join(dir, "index.db");
    const store = UnifiedStore.open(dbPath);
    try {
        const videoBlob = "V".repeat(80_000);
        const sharedImgBlob = "S".repeat(80_000);
        const liveOnlyBlob = "L".repeat(80_000);

        const m0 = {
            id: "h_vid",
            role: "tool",
            contentType: "tool-result",
            text: "video",
            rawGoogleParts: [{ functionResponse: { name: "read_file", parts: [{ inlineData: { mimeType: "video/mp4", data: videoBlob } }] } }],
        };
        const m1 = {
            id: "h_img_folded",
            role: "user",
            contentType: "text",
            text: "[image]",
            imagePart: true,
            imageMediaType: "image/png",
            imageBase64: sharedImgBlob,
            rawGoogleParts: [{ inlineData: { mimeType: "image/png", data: sharedImgBlob } }],
        };
        const m2 = {
            id: "h_img_live_shared",
            role: "tool",
            contentType: "tool-result",
            text: "img",
            rawAnthropicBlock: {
                type: "tool_result",
                content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: sharedImgBlob } }],
            },
        };
        const m3 = {
            id: "h_img_live_only",
            role: "tool",
            contentType: "tool-result",
            text: "img2",
            rawAnthropicBlock: {
                type: "tool_result",
                content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: liveOnlyBlob } }],
            },
        };

        const now = Date.now();
        const plan = planIngest({
            id: "sess-cull",
            createdAt: now,
            lastSeen: now,
            meta: { protocol: "google" },
            stats: {},
            metadata: {},
            state: {
                blocks: [
                    {
                        blockId: "b1",
                        tier: 1,
                        startId: "m00001",
                        endId: "m00002",
                        effectiveMessageIds: ["h_vid", "h_img_folded"],
                        coveredRealHistoryIds: ["h_vid", "h_img_folded"],
                        summary: "folded video and image",
                        originalTokens: 1000,
                        summaryTokens: 20,
                        createdAt: now,
                        active: true,
                    },
                ],
                nextBlockId: 2,
                nextRunId: 1,
                messageRefs: {
                    byRaw: { h_vid: "m00001", h_img_folded: "m00002", h_img_live_shared: "m00003", h_img_live_only: "m00004" },
                    byRef: { m00001: "h_vid", m00002: "h_img_folded", m00003: "h_img_live_shared", m00004: "h_img_live_only" },
                },
            },
            blockContents: new Map(),
            lastMessages: [m0, m1, m2, m3],
            lastMessagesFolded: false,
        } as unknown as LegacySessionLike);
        store.ingestSession(plan);

        // Pre-cull hydration is byte-identical.
        const before = store.getMessages("sess-cull");
        assert.equal(JSON.parse(before[0]!.content).rawGoogleParts[0].functionResponse.parts[0].inlineData.data, videoBlob);
        assert.equal(JSON.parse(before[1]!.content).rawGoogleParts[0].inlineData.data, sharedImgBlob);
        assert.equal(JSON.parse(before[1]!.content).imageBase64, sharedImgBlob);
        assert.equal(JSON.parse(before[2]!.content).rawAnthropicBlock.content[0].source.data, sharedImgBlob);
        assert.equal(JSON.parse(before[3]!.content).rawAnthropicBlock.content[0].source.data, liveOnlyBlob);
        assert.equal(store.mediaRefCount(videoBlob), 1);
        assert.equal(store.mediaRefCount(sharedImgBlob), 2);
        assert.equal(store.mediaRefCount(liveOnlyBlob), 1);

        // Cull folded media (>= 64KB).
        const res = store.cullMedia({ cullFolded: true, maxAgeDays: 7, minBytes: 65536, now });
        assert.equal(res.culledLinks, 2, "seq 0 (video) and seq 1 (folded shared image) detached");
        assert.equal(res.contentRowsDeleted, 1, "only unshared video blob deleted; shared blob kept for live seq 2");
        assert.equal(res.bytesFreed, 80_000);
        assert.equal(store.mediaRefCount(videoBlob), 0);
        assert.equal(store.mediaRefCount(sharedImgBlob), 1, "live seq 2 still pins shared blob");
        assert.equal(store.mediaRefCount(liveOnlyBlob), 1, "live seq 3 untouched");

        // Hydrating culled seq 0 returns valid JSON with placeholder; messageImageBytes skips it.
        const after = store.getMessages("sess-cull");
        const parsed0 = JSON.parse(after[0]!.content) as {
            rawGoogleParts: [{ functionResponse: { parts: [{ inlineData: { data: string } }] } }];
        };
        assert.ok(isMediaPlaceholder(parsed0.rawGoogleParts[0].functionResponse.parts[0].inlineData.data));
        assert.deepEqual(messageImageBytes(parsed0 as never), []);
        // Live messages still hydrate verbatim.
        assert.equal(JSON.parse(after[2]!.content).rawAnthropicBlock.content[0].source.data, sharedImgBlob);
        assert.equal(JSON.parse(after[3]!.content).rawAnthropicBlock.content[0].source.data, liveOnlyBlob);

        // gc({ mediaCull: { enabled: true } }) runs age culling too.
        const gcRes = store.gc({
            archiveAfterDays: 0,
            archiveDir: join(dir, "archive"),
            now: now + 10 * 86_400_000,
            mediaCull: { enabled: true, cullFolded: false, maxAgeDays: 7, minBytes: 65536 },
        });
        assert.equal(gcRes.contentRowsDeleted, 2, "both remaining aged blobs freed");
        assert.equal(store.mediaRefCount(sharedImgBlob), 0);
        assert.equal(store.mediaRefCount(liveOnlyBlob), 0);
    } finally {
        store.close();
        rmSync(dir, { recursive: true, force: true });
    }
});

test("resolveMediaCullConfig defaults disabled and respects env + file config", () => {
    assert.deepEqual(resolveMediaCullConfig({}, undefined), {
        enabled: false,
        cullFolded: true,
        maxAgeDays: 7,
        minBytes: 65536,
    });
    assert.deepEqual(
        resolveMediaCullConfig({ BILI_STORAGE_MEDIA_CULL: "1" }, { maxAgeDays: 3, minBytes: 1024, cullFolded: false }),
        { enabled: true, cullFolded: false, maxAgeDays: 3, minBytes: 1024 },
    );
});
