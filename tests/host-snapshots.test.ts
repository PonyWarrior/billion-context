import test from "node:test";
import assert from "node:assert/strict";
import { pruneHostSnapshots } from "../src/server/host-snapshots.ts";

const old = "<command_sessions>running 42</command_sessions>";
const now = "<command_sessions>none</command_sessions>";
const skills = (s: string) => `<skills_instructions>\n### Available skills\n${s}\n</skills_instructions>`;
test("Antigravity keeps current catalogs, other instructions, signed parts and user history", () => {
    const parts = [{ text: skills("old") }, { text: old }, { text: old, thoughtSignature: "sig" },
        { text: "keep" }, { text: skills("new") }, { text: now }];
    const body = { systemInstruction: { parts }, contents: [{ role: "user", parts: [{ text: old }] }] };
    pruneHostSnapshots(body, "google");
    assert.deepEqual(body.systemInstruction.parts, parts.slice(2));
    assert.equal(body.contents[0]!.parts[0]!.text, old);
});
test("OpenCode keeps user, tool, deltas and mixed content across a switch", () => {
    const messages = [{ role: "system", content: old },
        { role: "developer", content: [{ type: "text", text: skills("old") }, { type: "text", text: "keep" }] },
        { role: "tool", content: old }, { role: "user", content: old },
        { role: "system", content: "<tools>Added deferred tool namespaces</tools>" },
        { role: "system", content: skills("new") }, { role: "system", content: now }];
    const body = { messages };
    pruneHostSnapshots(body, "openai");
    pruneHostSnapshots(body, "openai");
    assert.deepEqual(body.messages, [{ role: "developer", content: [{ type: "text", text: "keep" }] }, ...messages.slice(2)]);
});

test("switching A to B to A retains the final catalog at its original position", () => {
    const parts = [skills("A"), skills("B"), "other", skills("A")].map(text => ({ text }));
    const body = { systemInstruction: { parts } };
    pruneHostSnapshots(body, "google");
    assert.deepEqual(body.systemInstruction.parts, parts.slice(2));
});
