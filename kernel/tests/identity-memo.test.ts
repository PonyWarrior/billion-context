import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  deriveCanonicalMessageId,
  canonicalToolArgs,
  imageMediaFingerprint,
  __setMessageIdSaltForTests,
} from "../src/wire/identity.js";

const raw = (seed: string) => "h_" + createHash("sha256").update(seed, "utf8").digest("hex").slice(0, 16);

test("memoized ids equal the direct sha256 derivation, on miss and on hit", () => {
  for (let pass = 0; pass < 2; pass++) {
    assert.equal(deriveCanonicalMessageId("user", "text", "hi"), raw("user|text|||hi"));
    assert.equal(deriveCanonicalMessageId("tool", "tool-result", "hi", { toolName: "bash" }), raw("tool|tool-result||bash|hi"));
    assert.equal(deriveCanonicalMessageId("user", "text", "[image]", { mediaFingerprint: "ab" }), raw("user|text|||[image]|ab"));
    // signature-only thinking: untyped undefined text keeps the legacy "undefined" seed
    assert.equal(deriveCanonicalMessageId("assistant", "reasoning", undefined as unknown as string), raw("assistant|reasoning|||undefined"));
    assert.equal(canonicalToolArgs('{"b":1, "a":2}'), '{"a":2,"b":1}');
    assert.equal(imageMediaFingerprint("aGVsbG8="), raw("aGVsbG8=").slice(2));
  }
  // same text under different toolNames is memoized separately
  assert.equal(deriveCanonicalMessageId("tool", "tool-result", "x", { toolName: "a" }), raw("tool|tool-result||a|x"));
  assert.equal(deriveCanonicalMessageId("tool", "tool-result", "x", { toolName: "b" }), raw("tool|tool-result||b|x"));
});

test("salt change is never served from the memo", () => {
  const before = deriveCanonicalMessageId("user", "text", "same");
  __setMessageIdSaltForTests("s1");
  try {
    assert.equal(deriveCanonicalMessageId("user", "text", "same"), raw("s1|user|text|||same"));
  } finally {
    __setMessageIdSaltForTests(null);
  }
  assert.equal(deriveCanonicalMessageId("user", "text", "same"), before);
});
