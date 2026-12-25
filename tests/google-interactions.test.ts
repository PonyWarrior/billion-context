import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { defaultConfig } from "acp-kernel";
import { googleToCore, coreToGoogle, type GoogleRequestBody } from "acp-kernel/wire";
import { startServer } from "../src/server.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { listSessions } from "../src/session.ts";
import type { ProxyOptions } from "../src/config.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { isModelApiUrl } from "../src/agent/native-intercept.ts";
import {
    interactionsResponseToGoogleJson,
    interactionsUsage,
    isInteractionsPath,
    isInteractionsRequest,
    unwrapInteractions,
    wrapInteractions,
} from "../src/google-interactions.ts";

// Google Interactions API dialect (OpenCode's google-ai-plan provider): the
// request is translated onto the google lane and back, the response is relayed
// verbatim with usage sniffed.

const SIG_THOUGHT = "sig-thought-AAAA";
const SIG_CALL = "sig-call-BBBB";

const filler = (label: string): string => `${label}: ` + "the quick brown fox jumps over the lazy dog. ".repeat(12);

/** One tool round in OpenCode's step shape. */
function toolRound(i: number): unknown[] {
    return [
        { type: "user_input", content: [{ type: "text", text: filler(`user turn ${i}`) }] },
        { type: "thought", signature: `${SIG_THOUGHT}-${i}`, summary: [{ type: "text", text: `thinking about turn ${i}` }] },
        { type: "model_output", content: [{ type: "text", text: filler(`assistant preface ${i}`) }] },
        { type: "function_call", id: `call_${i}`, name: "read", arguments: { path: `/tmp/file${i}.txt` }, signature: `${SIG_CALL}-${i}` },
        { type: "function_result", call_id: `call_${i}`, name: "read", result: [{ type: "text", text: filler(`file ${i} contents`) }] },
        { type: "model_output", content: [{ type: "text", text: filler(`assistant answer ${i}`) }] },
    ];
}

function requestBody(input: unknown[]): Record<string, unknown> {
    return {
        model: "gemini-test",
        input,
        stream: true,
        store: false,
        system_instruction: "you are a test assistant",
        tools: [{ type: "function", name: "read", description: "read a file", parameters: { type: "object", properties: { path: { type: "string" } } } }],
        generation_config: { max_output_tokens: 4096, temperature: 0.3, thinking_level: "high", thinking_summaries: "auto" },
    };
}

test("interactions: path and eligibility classification", () => {
    assert.ok(isInteractionsPath("/bili/https://generativelanguage.googleapis.com/v1beta/interactions"));
    assert.ok(isInteractionsPath("/v1beta/interactions:createPerUserQuota?alt=sse"));
    assert.ok(!isInteractionsPath("/v1beta/models/gemini-test:streamGenerateContent"));
    assert.ok(!isInteractionsPath("/v1beta/interactions/abc123"));
    const p = "/v1beta/interactions";
    assert.ok(isInteractionsRequest(p, requestBody(toolRound(1))));
    assert.ok(!isInteractionsRequest(p, { ...requestBody(toolRound(1)), store: true }), "server-stored interactions pass through");
    assert.ok(!isInteractionsRequest(p, { ...requestBody(toolRound(1)), previous_interaction_id: "ix_1" }));
    assert.ok(!isInteractionsRequest(p, { ...requestBody(toolRound(1)), continuation_token: "tok" }));
    assert.ok(!isInteractionsRequest(p, { model: "m", input: "plain string" }));
    // The client-side claim (OpenCode plugin fetch hook) takes both path forms
    // and keeps the classic Gemini ones.
    assert.ok(isModelApiUrl("https://generativelanguage.googleapis.com/v1beta/interactions"));
    assert.ok(isModelApiUrl("https://generativelanguage.googleapis.com/v1beta/interactions:createPerUserQuota"));
    assert.ok(isModelApiUrl("https://generativelanguage.googleapis.com/v1beta/models/gemini-test:streamGenerateContent"));
    assert.ok(!isModelApiUrl("https://generativelanguage.googleapis.com/v1beta/interactions/abc123"));
});

test("interactions: request translates to the google shape and back byte-identically", () => {
    const body = requestBody([
        ...toolRound(1),
        { type: "user_input", content: [{ type: "text", text: "look at this" }, { type: "image", data: "aGVsbG8=", mime_type: "image/png" }] },
        { type: "function_call", id: "call_x", name: "read", arguments: {}, signature: "skip_thought_signature_validator" },
        { type: "function_result", call_id: "call_x", name: "read", result: "plain string result", is_error: true },
        { type: "function_call", id: "call_y", name: "read", arguments: { a: 1 } },
        { type: "function_result", call_id: "call_y", result: { ok: true } },
        { type: "thought", signature: "sig-only" },
        { type: "model_output", content: [{ type: "text", text: "done" }] },
    ]);
    const { inner, meta, model, stream } = unwrapInteractions(body);
    assert.equal(model, "gemini-test");
    assert.equal(stream, true);
    assert.deepEqual(inner.systemInstruction, { parts: [{ text: "you are a test assistant" }] });
    assert.deepEqual(inner.generationConfig, { maxOutputTokens: 4096 });
    const contents = inner.contents as { role: string; parts: Record<string, unknown>[] }[];
    assert.deepEqual(contents.map((c) => c.role), ["user", "model", "user", "model", "user", "model", "user", "model", "user", "model"], "steps group into alternating contents");
    assert.equal(contents[1]!.parts[0]!.thoughtSignature, `${SIG_THOUGHT}-1`);
    assert.deepEqual((inner.tools as Record<string, unknown>[])[0], { functionDeclarations: [{ name: "read", description: "read a file", parameters: { type: "object", properties: { path: { type: "string" } } } }] });
    assert.ok(JSON.stringify(wrapInteractions(inner, meta)) === JSON.stringify(body), "untouched history must round-trip byte-identically");
});

test("interactions: signatures and tool pairing survive the kernel codec", () => {
    const body = requestBody([...toolRound(1), ...toolRound(2), { type: "user_input", content: [{ type: "text", text: "next" }] }]);
    const { inner, meta } = unwrapInteractions(body);
    const { msgs } = googleToCore(inner as GoogleRequestBody);
    const call = msgs.find((m) => m.contentType === "tool-call" && m.toolCallId === "call_2");
    assert.equal(call?.googleThoughtSignature, `${SIG_CALL}-2`, "the function_call signature rides the core");
    assert.ok(msgs.some((m) => m.contentType === "tool-result" && m.toolCallId === "call_2"), "the result pairs by call id");
    assert.equal(msgs.find((m) => m.contentType === "reasoning")?.googleThoughtSignature, `${SIG_THOUGHT}-1`);
    const rebuilt = wrapInteractions({ ...inner, contents: coreToGoogle(msgs) }, meta);
    const steps = rebuilt.input as Record<string, unknown>[];
    // The google lane merges a model run and orders it thought 竊・text 竊・calls;
    // every step survives with its signature and each call is directly
    // followed by its result.
    assert.equal(steps.length, (body.input as unknown[]).length);
    for (const i of [1, 2]) {
        const at = steps.findIndex((s) => s.type === "function_call" && s.id === `call_${i}`);
        assert.equal(steps[at]!.signature, `${SIG_CALL}-${i}`);
        assert.deepEqual(steps[at]!.arguments, { path: `/tmp/file${i}.txt` });
        assert.equal(steps[at + 1]!.type, "function_result");
        assert.equal(steps[at + 1]!.call_id, `call_${i}`);
        assert.deepEqual(steps[at + 1]!.result, [{ type: "text", text: filler(`file ${i} contents`) }]);
        assert.ok(steps.some((s) => s.type === "thought" && s.signature === `${SIG_THOUGHT}-${i}`));
    }
    assert.equal(rebuilt.system_instruction, "you are a test assistant");
    assert.deepEqual(rebuilt.generation_config, body.generation_config);
    assert.deepEqual(rebuilt.tools, body.tools);
    assert.equal(rebuilt.store, false);
});

test("interactions: system_input stays directly before user_input and never with function_result", () => {
    const assertSystemInputValid = (steps: Record<string, unknown>[], label: string): void => {
        for (let i = 0; i < steps.length; i++) {
            if (steps[i]!.type !== "system_input") continue;
            assert.equal(steps[i + 1]?.type, "user_input", `${label}: system_input at ${i} must come directly before user_input (got ${String(steps[i + 1]?.type)})`);
            assert.notEqual(steps[i - 1]?.type, "function_result", `${label}: system_input at ${i} must not follow function_result`);
        }
    };

    // 1. Standard system_input + user_input AND OpenCode's Vt sequence after tool result.
    const sys1 = { type: "system_input", content: [{ type: "text", text: "Catalog changed." }], removed_tools: [{ type: "function", name: "tui" }] };
    const sys2 = { type: "system_input", content: [{ type: "text", text: "New tools added." }] };
    const body = requestBody([
        sys1,
        { type: "user_input", content: [{ type: "text", text: "hello" }] },
        { type: "function_call", id: "c1", name: "read", arguments: { path: "a" }, signature: SIG_CALL },
        { type: "function_result", call_id: "c1", name: "read", result: [{ type: "text", text: "ok" }] },
        { type: "model_output", content: [{ type: "text", text: "\u2026" }] },
        sys2,
        { type: "user_input", content: [{ type: "text", text: "Continue." }] },
    ]);
    const { inner, meta } = unwrapInteractions(body);
    const { msgs } = googleToCore(inner as GoogleRequestBody);
    const rebuilt = wrapInteractions({ ...inner, contents: coreToGoogle(msgs) }, meta);
    const steps = rebuilt.input as Record<string, unknown>[];
    assertSystemInputValid(steps, "normal kernel round-trip");
    assert.equal(JSON.stringify(steps), JSON.stringify(body.input), "system_input round-trips in exact position");

    // 2. Folded bridge: function_result + system_input + user_input in the same user content.
    const merged = wrapInteractions({
        ...inner,
        contents: [
            { role: "model", parts: [{ functionCall: { id: "c1", name: "read", args: {} }, thoughtSignature: SIG_CALL }] },
            { role: "user", parts: [{ functionResponse: { id: "c1", name: "read", response: { output: "ok" } } }, { text: "after", ixStart: true }, { ixStep: sys1 }] },
        ],
    }, meta);
    const mergedSteps = merged.input as Record<string, unknown>[];
    assertSystemInputValid(mergedSteps, "merged with function_result");
    assert.deepEqual(mergedSteps.map((s) => s.type), ["function_call", "function_result", "model_output", "system_input", "user_input"]);

    // 3. Orphaned system_input (no user_input) and adjacent system_inputs.
    const multi = wrapInteractions({
        ...inner,
        contents: [
            { role: "user", parts: [{ ixStep: sys1 }, { ixStep: sys2 }] },
        ],
    }, meta);
    const multiSteps = multi.input as Record<string, unknown>[];
    assertSystemInputValid(multiSteps, "two adjacent system_inputs with no user_input");
    assert.deepEqual(multiSteps.map((s) => s.type), ["system_input", "user_input", "model_output", "system_input", "user_input"]);
});

test("interactions: usage and summary-text extraction", () => {
    assert.deepEqual(
        interactionsUsage({ event_type: "interaction.completed", interaction: { id: "ix", status: "completed", usage: { total_input_tokens: 1200, total_cached_tokens: 800, total_output_tokens: 40, total_thought_tokens: 10, total_tokens: 1250 } } }),
        { inputTokens: 1200, cachedTokens: 800, outputTokens: 50 },
    );
    assert.deepEqual(interactionsUsage({ event_type: "interaction.status_update", usage: { total_input_tokens: 7 } }), { inputTokens: 7, cachedTokens: undefined, outputTokens: undefined });
    assert.equal(interactionsUsage({ event_type: "step.delta", delta: { type: "text", text: "x" } }), undefined);
    const sse = [
        { event_type: "interaction.created", interaction: { id: "ix" } },
        { event_type: "step.start", index: 0, step: { type: "thought" } },
        { event_type: "step.delta", index: 0, delta: { type: "thought_summary", content: { text: "hidden" } } },
        { event_type: "step.start", index: 1, step: { type: "model_output" } },
        { event_type: "step.delta", index: 1, delta: { type: "text", text: "the " } },
        { event_type: "step.delta", index: 1, delta: { type: "text", text: "summary" } },
        { event_type: "interaction.completed", interaction: { id: "ix", status: "completed" } },
    ].map((e) => `event: ${e.event_type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
    assert.deepEqual(JSON.parse(interactionsResponseToGoogleJson(sse)), { candidates: [{ content: { role: "model", parts: [{ text: "the summary" }] }, finishReason: "STOP" }] });
    const json = JSON.stringify({ id: "ix", status: "completed", steps: [{ type: "model_output", content: [{ type: "text", text: "json summary" }] }] });
    assert.equal(JSON.parse(interactionsResponseToGoogleJson(json)).candidates[0].content.parts[0].text, "json summary");
    const err = JSON.stringify({ error: { code: 429, message: "quota" } });
    assert.equal(interactionsResponseToGoogleJson(err), err, "an error body is left for the caller's own diagnosis");
});

// ---------------------------------------------------------------------------
// End to end against a mock Interactions upstream.
// ---------------------------------------------------------------------------

const USAGE = { total_input_tokens: 4321, total_cached_tokens: 1000, total_output_tokens: 30, total_thought_tokens: 12, total_tokens: 4363 };

function replySse(text: string): string {
    const events = [
        { event_type: "interaction.created", interaction: { id: "ix_test" } },
        { event_type: "step.start", index: 0, step: { type: "model_output" } },
        { event_type: "step.delta", index: 0, delta: { type: "text", text } },
        { event_type: "step.stop", index: 0 },
        { event_type: "interaction.completed", interaction: { id: "ix_test", status: "completed", usage: USAGE } },
    ];
    return events.map((e) => `event: ${e.event_type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
}

type Seen = { url: string; auth: string | undefined; body: Record<string, unknown>; raw: string };

function startMockInteractions(seen: Seen[]): http.Server {
    return http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            const raw = Buffer.concat(chunks).toString("utf8");
            seen.push({ url: req.url ?? "", auth: req.headers.authorization, body: JSON.parse(raw) as Record<string, unknown>, raw });
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.end(replySse(`reply ${seen.length}`));
        });
    }).listen(0, "127.0.0.1");
}

function proxyOptions(upstreamPort: number): ProxyOptions {
    return {
        port: 0, host: "127.0.0.1", upstream: "http://127.0.0.1",
        // The user's real shape: a 1M window with a 20% compression target.
        routes: { [`http://127.0.0.1:${upstreamPort}`]: { models: { "gemini-test": { context: 1_000_000, compress: { maxContextLimit: "20%" } } } } },
        modelContextLimit: 400_000,
        kernelConfig: defaultConfig(400_000, { compress: { minCompressRange: 500, maxSummaryLength: 20000, minSummaryLength: 50 } }),
        compress: { injectTool: true, injectNudge: true },
        promptCache: { routing: "auto" },
        sessionHeader: "x-acp-session",
        log: false, debug: false, passthrough: false, autoUpdate: false,
        mitm: { enabled: false, domains: [] },
        compat: { roles: {} }, streamErrorShape: "protocol", passthroughSource: null, autoRestartOnUpdate: false, updateTag: "latest", advisoryCheck: false, releaseNotesCheck: false,
    } as ProxyOptions;
}

test("e2e interactions: plugin lane ingests, relays verbatim, credits usage, folds and rebuilds input", async () => {
    const savedPlane = process.env.BILI_ROLLOUT_EGRESS_PLANE;
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "0";
    _setStoreForTest(new SessionStore({ enabled: false }));
    setRegistryForTest({});
    const seen: Seen[] = [];
    const upstream = startMockInteractions(seen);
    if (!upstream.listening) await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;
    const proxy = await startServer(proxyOptions(upstreamPort));
    if (!proxy.listening) await once(proxy, "listening");
    const proxyPort = (proxy.address() as { port: number }).port;
    const url = `http://127.0.0.1:${proxyPort}/bili/http://127.0.0.1:${upstreamPort}/v1beta/interactions:createPerUserQuota`;
    const conv = "ses_ix_e2e_1";
    const headers = { "content-type": "application/json", authorization: "Bearer plan-token", "x-bili-plugin": "opencode", "x-bili-plugin-conversation": conv };
    const post = async (input: unknown[], extra?: Record<string, unknown>): Promise<string> => {
        const res = await fetch(url, { method: "POST", headers, body: JSON.stringify({ ...requestBody(input), ...extra }) });
        const text = await res.text();
        assert.equal(res.status, 200, text.slice(0, 300));
        return text;
    };

    try {
        const input: unknown[] = [...toolRound(1), ...toolRound(2), ...toolRound(3), { type: "user_input", content: [{ type: "text", text: "and now?" }] }];
        const reply1 = await post(input);
        assert.equal(reply1, replySse("reply 1"), "the response stream reaches the client byte-verbatim");
        const first = seen[0]!;
        assert.equal(first.url, "/v1beta/interactions:createPerUserQuota", "the path is forwarded untouched");
        assert.equal(first.auth, "Bearer plan-token");
        assert.equal(first.body.model, "gemini-test");
        assert.equal(first.body.store, false);
        assert.equal(first.body.stream, true);
        assert.ok(!("contents" in first.body) && !("systemInstruction" in first.body) && !("generationConfig" in first.body), "no google-shaped field leaks upstream");
        assert.ok(!first.raw.includes("ixStart") && !first.raw.includes("ixResult"), "no translation marker leaks upstream");
        assert.equal(typeof first.body.system_instruction, "string");
        assert.ok((first.body.system_instruction as string).includes("you are a test assistant"));
        assert.equal((first.body.generation_config as Record<string, unknown>).thinking_level, "high");
        assert.deepEqual((first.body.tools as { name: string }[]).map((t) => t.name), ["read"], "plugin mode injects no wire tools");
        const steps1 = first.body.input as Record<string, unknown>[];
        for (const i of [1, 2, 3]) {
            const at = steps1.findIndex((s) => s.type === "function_call" && s.id === `call_${i}`);
            assert.equal(steps1[at]!.signature, `${SIG_CALL}-${i}`);
            assert.equal(steps1[at + 1]!.call_id, `call_${i}`);
        }

        const session = listSessions().find((s) => s.meta.protocol === "google");
        assert.ok(session, "an ACP session must exist for the interactions conversation");
        assert.equal(session.stats.lastInputTokens, USAGE.total_input_tokens, "SSE usage must be credited to the session");

        // acp_status over the plugin channel: active session, 20% target of the 1M window.
        const status = await fetch(`http://127.0.0.1:${proxyPort}/__bili/plugin/tool`, {
            method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify({ conversationId: conv, tool: "acp_status", args: {} }),
        });
        const statusJson = (await status.json()) as { ok: boolean; result?: string; error?: string };
        assert.ok(statusJson.ok, `acp_status rejected: ${statusJson.error ?? ""}`);
        assert.match(statusJson.result ?? "", /4321 tok/, `acp_status should report upstream SSE usage: ${statusJson.result ?? ""}`);
        const eff = session.metadata["effectiveConfig"] as { modelContextLimit?: number; bandBaseLimit?: number; nudge?: { maxContextLimitPct?: number } } | undefined;
        assert.equal(eff?.bandBaseLimit ?? eff?.modelContextLimit, 1_000_000, "1M model context window resolved from provider config");
        assert.equal(eff?.nudge?.maxContextLimitPct, 0.2, "compress.maxContextLimit '20%' resolved onto the session");

        // Fold the first tool round (cores m00001..m00006) through the plugin tool channel.
        const SUMMARY = "IX-FOLD-SUMMARY: the first tool round read /tmp/file1.txt and reported its contents back to the user in full detail.";
        const fold = await fetch(`http://127.0.0.1:${proxyPort}/__bili/plugin/tool`, {
            method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify({ conversationId: conv, tool: "compress", args: { content: [{ startId: "m00001", endId: "m00006", topic: "IX-TOPIC", summary: SUMMARY }] } }),
        });
        const foldJson = (await fold.json()) as { ok: boolean; result?: string; error?: string };
        assert.ok(foldJson.ok, `compress rejected: ${fold.status} ${foldJson.error ?? ""}`);
        assert.ok(!foldJson.result?.includes("[Compression FAILED"), `compression failed: ${foldJson.result?.slice(0, 300)}`);

        input.push({ type: "model_output", content: [{ type: "text", text: "reply 1" }] }, { type: "user_input", content: [{ type: "text", text: "continue" }] });
        await post(input);
        const second = seen[1]!;
        const steps2 = second.body.input as Record<string, unknown>[];
        assert.ok(second.raw.includes("IX-FOLD-SUMMARY"), "the fold summary must reach the upstream in the rebuilt input");
        assert.ok(!second.raw.includes("/tmp/file1.txt\"") && !steps2.some((s) => s.id === "call_1" || s.call_id === "call_1"), "the folded tool round is gone from the rebuilt input");
        assert.ok(steps2.length < input.length, `rebuilt input must be shorter than the client history (${steps2.length} vs ${input.length})`);
        for (const i of [2, 3]) {
            const at = steps2.findIndex((s) => s.type === "function_call" && s.id === `call_${i}`);
            assert.ok(at >= 0, `retained call_${i} survives`);
            assert.equal(steps2[at]!.signature, `${SIG_CALL}-${i}`, "retained call signature intact");
            assert.equal(steps2[at + 1]!.call_id, `call_${i}`);
            assert.ok(steps2.some((s) => s.type === "thought" && s.signature === `${SIG_THOUGHT}-${i}`), "retained thought signature intact");
        }
        const valid = new Set(["user_input", "model_output", "thought", "function_call", "function_result"]);
        assert.ok(steps2.every((s) => valid.has(s.type as string)), "every rebuilt step is a valid Interactions step");
        assert.equal(steps2[0]!.type, "user_input");
        assert.equal(steps2.at(-1)!.type, "user_input");

        // A stateful request is not ours: relayed byte-verbatim, no translation.
        const stateful = { model: "gemini-test", input: [{ type: "user_input", content: [{ type: "text", text: "hi" }] }], stream: true, previous_interaction_id: "ix_prev" };
        const res3 = await fetch(url, { method: "POST", headers, body: JSON.stringify(stateful) });
        assert.equal(await res3.text(), replySse("reply 3"));
        assert.equal(seen[2]!.raw, JSON.stringify(stateful), "previous_interaction_id requests pass through untouched");
    } finally {
        if (savedPlane === undefined) delete process.env.BILI_ROLLOUT_EGRESS_PLANE;
        else process.env.BILI_ROLLOUT_EGRESS_PLANE = savedPlane;
        proxy.close();
        upstream.close();
        await Promise.all([once(proxy, "close"), once(upstream, "close")]);
    }
});
