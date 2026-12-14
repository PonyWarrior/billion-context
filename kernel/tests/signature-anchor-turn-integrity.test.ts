import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createCore } from "../src/compress.js";
import { createInitialState } from "../src/state.js";
import { defaultConfig } from "../src/config.js";
import { buildCompressibleRanges } from "../src/recommend.js";
import { computeIntegrityWithdrawals } from "../src/turn-integrity.js";
import { prune } from "../src/prune.js";
import { coreToGoogle } from "../src/wire/google.js";
import type {
  CompressionBlock,
  CompressionState,
  Config,
  CoreMessage,
} from "../src/types.js";

// Gemini validates that the FIRST functionCall part of a model turn carries a
// thoughtSignature. In a parallel tool-call turn [signed_call_1, unsigned_call_2,
// result_1, result_2], folding signed_call_1 + result_1 while unsigned_call_2 +
// result_2 stay visible (e.g. straddling the protected recent-message zone)
// orphans the signature and causes HTTP 400 "Function call is missing a
// thought_signature in functionCall parts".

type SigMessage = CoreMessage & {
  googleThoughtSignature?: string;
  thinkingSignature?: string;
  rawGoogleParts?: Array<Record<string, unknown>>;
};

function user(id: string, text?: string): SigMessage {
  return {
    id,
    role: "user",
    contentType: "text",
    text: text ?? `user-${id} ` + "u".repeat(200),
  };
}

function assistantText(
  id: string,
  opts?: { googleThoughtSignature?: string; rawSig?: string },
): SigMessage {
  const msg: SigMessage = {
    id,
    role: "assistant",
    contentType: "text",
    text: `text-${id} ` + "a".repeat(200),
  };
  if (opts?.googleThoughtSignature) {
    msg.googleThoughtSignature = opts.googleThoughtSignature;
  }
  if (opts?.rawSig) {
    msg.rawGoogleParts = [{ thoughtSignature: opts.rawSig }];
  }
  return msg;
}

function toolCall(
  id: string,
  callId: string,
  opts?: {
    toolName?: string;
    googleThoughtSignature?: string;
    thinkingSignature?: string;
  },
): SigMessage {
  const msg: SigMessage = {
    id,
    role: "assistant",
    contentType: "tool-call",
    toolName: opts?.toolName ?? "run_command",
    toolCallId: callId,
    text: JSON.stringify({ cmd: `echo ${callId}` }),
  };
  if (opts?.googleThoughtSignature) {
    msg.googleThoughtSignature = opts.googleThoughtSignature;
    msg.rawGoogleParts = [
      {
        functionCall: {
          name: msg.toolName,
          args: { cmd: `echo ${callId}` },
          id: callId,
        },
        thoughtSignature: opts.googleThoughtSignature,
      },
    ];
  }
  if (opts?.thinkingSignature) {
    msg.thinkingSignature = opts.thinkingSignature;
  }
  return msg;
}

function toolResult(
  id: string,
  callId: string,
  toolName = "run_command",
): SigMessage {
  return {
    id,
    role: "tool",
    contentType: "tool-result",
    toolName,
    toolCallId: callId,
    text: JSON.stringify({ output: `ok-${callId} ` + "r".repeat(200) }),
  };
}

function firstFunctionCallsByModelTurn(
  messages: CoreMessage[],
): Array<{ name?: string; id?: string; thoughtSignature?: string }> {
  const contents = coreToGoogle(messages);
  const out: Array<{ name?: string; id?: string; thoughtSignature?: string }> =
    [];
  for (const content of contents) {
    if (content.role !== "model") continue;
    const firstCall = content.parts.find(
      (p) => (p as { functionCall?: unknown }).functionCall !== undefined,
    ) as
      | {
          functionCall?: { name?: string; id?: string };
          thoughtSignature?: string;
        }
      | undefined;
    if (firstCall?.functionCall) {
      out.push({
        name: firstCall.functionCall.name,
        id: firstCall.functionCall.id,
        thoughtSignature: firstCall.thoughtSignature,
      });
    }
  }
  return out;
}

const countTokens = (t: string) => Math.ceil(t.length / 4);

describe("signature-anchor turn integrity (INV3)", () => {
  it("withdraws the whole turn when a signed parallel tool-call folds while an unsigned sibling stays visible", () => {
    const messages: SigMessage[] = [
      user("u1"),
      toolCall("c1", "call-1", { googleThoughtSignature: "SIG_TURN_1" }),
      toolCall("c2", "call-2"),
      toolResult("r1", "call-1"),
      toolResult("r2", "call-2"),
    ];

    const res = computeIntegrityWithdrawals(messages, new Set(["c1", "r1"]));
    assert.equal(res.splitTurnCount, 1);
    assert.equal(res.splitPairCount, 0);
    assert.deepEqual(
      [...res.withdrawn].sort(),
      ["c1", "c2", "r1", "r2"],
      "all members of the split signed parallel turn must be withdrawn",
    );
  });

  it("withdraws the turn when a standalone rawGoogleParts thoughtSignature anchor folds while an unsigned call survives", () => {
    const messages: SigMessage[] = [
      user("u1"),
      assistantText("sig-only", { rawSig: "SIG_RAW_ONLY" }),
      toolCall("c1", "call-1"),
      toolResult("r1", "call-1"),
    ];

    const res = computeIntegrityWithdrawals(messages, new Set(["sig-only"]));
    assert.equal(res.splitTurnCount, 1);
    assert.ok(res.withdrawn.has("sig-only"));
    assert.ok(res.withdrawn.has("c1"));
  });

  it("allows folding when all parallel calls fold together or when the call is standalone", () => {
    const parallel: SigMessage[] = [
      user("u1"),
      toolCall("c1", "call-1", { googleThoughtSignature: "SIG_1" }),
      toolCall("c2", "call-2"),
      toolResult("r1", "call-1"),
      toolResult("r2", "call-2"),
    ];
    assert.equal(
      computeIntegrityWithdrawals(
        parallel,
        new Set(["c1", "c2", "r1", "r2"]),
      ).withdrawn.size,
      0,
    );

    const standalone: SigMessage[] = [
      user("u1"),
      toolCall("c1", "call-1", { googleThoughtSignature: "SIG_SOLO" }),
      toolResult("r1", "call-1"),
    ];
    assert.equal(
      computeIntegrityWithdrawals(standalone, new Set(["c1", "r1"])).withdrawn
        .size,
      0,
    );
  });

  it("allows keeping the signed anchor while folding an unsigned sibling, and later folds the anchor when the sibling is covered (invisible)", () => {
    const messages: SigMessage[] = [
      user("u1"),
      toolCall("c1", "call-1", { googleThoughtSignature: "SIG_1" }),
      toolCall("c2", "call-2"),
      toolResult("r1", "call-1"),
      toolResult("r2", "call-2"),
    ];

    // Folding only the unsigned trailing sibling leaves the signed anchor leading.
    assert.equal(
      computeIntegrityWithdrawals(messages, new Set(["c2", "r2"])).withdrawn
        .size,
      0,
    );

    // Later, once c2+r2 are already covered (invisibleIds), c1+r1 can fold cleanly
    // without leaving permanent residue (#5531 invariant).
    assert.equal(
      computeIntegrityWithdrawals(
        messages,
        new Set(["c1", "r1"]),
        undefined,
        new Set(["c2", "r2"]),
      ).withdrawn.size,
      0,
    );
  });

  it("recommend and applyCompression never split a signed parallel call across the protected recent-zone boundary", () => {
    const core = createCore();
    const messages: SigMessage[] = [
      user("u1"), // m00001
      assistantText("t1"), // m00002
      toolCall("old-c", "call-old", { googleThoughtSignature: "SIG_OLD" }), // m00003
      toolResult("old-r", "call-old"), // m00004
      assistantText("t2"), // m00005
      // Parallel turn straddling preserveRecentMessages = 2 (c2 and r2 fall in
      // the recent/protected zone while c1 and r1 sit outside or adjacent).
      toolCall("c1", "call-1", { googleThoughtSignature: "SIG_PARALLEL" }), // m00006
      toolCall("c2", "call-2"), // m00007
      toolResult("r1", "call-1"), // m00008
      toolResult("r2", "call-2"), // m00009
    ];

    const cfg: Config = {
      ...defaultConfig(150000),
      preserveRecentMessages: 2,
      preserveRecentTokens: 0,
      compress: {
        ...defaultConfig(150000).compress,
        minCompressRange: 1,
        minSummaryLength: 1,
      },
    };

    const turn = core.processTurn({
      messages,
      state: createInitialState(),
      config: cfg,
      tokenCount: countTokens,
    });

    // 1. Recommend must NOT advertise c1 (m00006) or r1 (m00008) as compressible
    // when sibling c2 (m00007) and r2 (m00009) are in the protected zone.
    const { compressible: ranges } = buildCompressibleRanges(
      messages,
      turn.state,
      cfg,
      new Set(["m00007", "m00009"]),
      countTokens,
    );
    const advertisedRefs = new Set<string>();
    for (const r of ranges) {
      for (let i = r.startIndex; i <= r.endIndex; i++) {
        const ref = turn.state.messageRefs.byRaw[messages[i]!.id];
        if (ref) advertisedRefs.add(ref);
      }
    }
    assert.ok(
      !advertisedRefs.has("m00006"),
      "signed anchor m00006 must not be advertised while sibling m00007 is protected",
    );
    assert.ok(
      !advertisedRefs.has("m00008"),
      "paired result m00008 must not be advertised as a splinter range",
    );

    // 2. Even if the model explicitly targets m00002..m00006 (exact f49c78d3 shape),
    // applyCompression withdraws c1 and r1 so the parallel turn stays intact.
    const applied = core.applyCompression({
      state: turn.state,
      messages,
      config: cfg,
      protectedMessageIds: new Set(["m00007", "m00009"]),
      ranges: [
        {
          startRef: "m00002",
          endRef: "m00006",
          summary: "Summary of earlier exploration " + "s".repeat(100),
        },
      ],
    });
    const activeBlocks = applied.state.blocks.filter((b) => b.active);
    assert.equal(activeBlocks.length, 1);
    const b1 = activeBlocks[0]!;
    assert.ok(
      !b1.effectiveMessageIds.includes("c1"),
      "signed anchor c1 must be withdrawn from the block",
    );
    assert.ok(
      !b1.effectiveMessageIds.includes("r1"),
      "c1's result r1 must be withdrawn from the block",
    );
    assert.ok(b1.effectiveMessageIds.includes("old-c"));
    assert.ok(b1.effectiveMessageIds.includes("old-r"));

    // 3. Targeting ONLY the split turn (m00006..m00006) creates no block and
    // degrades/warns about splitting the turn rather than committing an orphan.
    const solo = core.applyCompression({
      state: turn.state,
      messages,
      config: cfg,
      protectedMessageIds: new Set(["m00007", "m00009"]),
      ranges: [
        {
          startRef: "m00006",
          endRef: "m00006",
          summary: "Attempt to fold only the signed half " + "s".repeat(100),
        },
      ],
    });
    assert.equal(solo.result.blocksCreated, 0);
    assert.equal(solo.state.blocks.filter((b) => b.active).length, 0);
    const messagesOut = [...solo.result.errors, ...solo.result.warnings];
    assert.ok(
      messagesOut.some((m) => /split that turn/i.test(m)),
      `expected split-turn error/warning, got: ${JSON.stringify(messagesOut)}`,
    );

    // 4. Rebuilt Google wire keeps thoughtSignature on the first functionCall.
    const pruned = prune(messages, applied.state);
    const firstCalls = firstFunctionCallsByModelTurn(pruned);
    assert.equal(firstCalls.length, 1);
    assert.equal(firstCalls[0]!.id, "call-1");
    assert.equal(firstCalls[0]!.thoughtSignature, "SIG_PARALLEL");
  });

  it("prune rescues a pre-existing split block's covered signature anchor until its unsigned sibling is also covered", () => {
    const messages: SigMessage[] = [
      user("u1"),
      toolCall("old-c", "call-old", { googleThoughtSignature: "SIG_OLD" }),
      toolResult("old-r", "call-old"),
      toolCall("c1", "call-1", { googleThoughtSignature: "SIG_RESCUE" }),
      toolCall("c2", "call-2"),
      toolResult("r1", "call-1"),
      toolResult("r2", "call-2"),
    ];

    // Simulate a pre-existing poisoned block (like b4 in f49c78d3) that already
    // covered old-c, old-r, c1, and r1 while leaving c2 and r2 uncovered.
    const poisonedBlock: CompressionBlock = {
      blockId: "b4",
      runId: "r4",
      tier: 1,
      summary: "Pre-existing block summary",
      directMessageIds: ["old-c", "old-r", "c1", "r1"],
      effectiveMessageIds: ["old-c", "old-r", "c1", "r1"],
      directBlockIds: [],
      createdAt: 1000,
      survivedCount: 0,
      generation: "young",
      active: true,
    };
    const poisonedState: CompressionState = {
      ...createInitialState(),
      blocks: [poisonedBlock],
    };

    const pruned = prune(messages, poisonedState);
    const prunedIds = pruned.map((m) => m.id);
    assert.ok(!prunedIds.includes("old-c"), "earlier non-split turn still prunes");
    assert.ok(!prunedIds.includes("old-r"), "earlier non-split result still prunes");
    assert.ok(prunedIds.includes("c1"), "covered signed anchor is rescued");
    assert.ok(prunedIds.includes("r1"), "signed anchor's result is rescued");
    assert.ok(prunedIds.includes("c2"), "unsigned sibling stays visible");
    assert.ok(prunedIds.includes("r2"), "unsigned sibling's result stays visible");

    const firstCalls = firstFunctionCallsByModelTurn(pruned);
    assert.equal(firstCalls.length, 1);
    assert.equal(firstCalls[0]!.id, "call-1");
    assert.equal(firstCalls[0]!.thoughtSignature, "SIG_RESCUE");

    // Once c2 and r2 are also covered, rescue no longer triggers and all 4 prune.
    const closedState: CompressionState = {
      ...createInitialState(),
      blocks: [
        {
          ...poisonedBlock,
          directMessageIds: ["old-c", "old-r", "c1", "c2", "r1", "r2"],
          effectiveMessageIds: ["old-c", "old-r", "c1", "c2", "r1", "r2"],
        },
      ],
    };
    const closedPruned = prune(messages, closedState);
    const closedIds = closedPruned.map((m) => m.id);
    assert.ok(!closedIds.includes("c1"));
    assert.ok(!closedIds.includes("c2"));
    assert.ok(!closedIds.includes("r1"));
    assert.ok(!closedIds.includes("r2"));
  });
});
