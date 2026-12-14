// Google Interactions API dialect (`POST …/v1beta/interactions`, and the
// `…/interactions:createPerUserQuota` form OpenCode's google-ai-plan provider
// rewrites it to). Host-side dialect boundary, same idea as v1internal.ts: the
// request is translated to a standard GenerateContent-shaped body at ingress so
// the whole existing google lane (kernel codec, prepareGoogle, storage, nudges)
// runs unchanged, and translated back at the egress seam. The translation rides
// the v1Meta plumbing (wrapV1Internal dispatches on IX_META_KEY).
//
//   request { model, input: Step[], system_instruction: string, tools,
//             generation_config: { max_output_tokens, … }, stream, store, … }
//
// shortcut: plugin lanes only — the response is relayed to the client verbatim
// with usage sniffed (pipeInteractionsVerbatim), so the proxy-mode tool loop and
// the render-tag echo strip do not run on this dialect. Upgrade by translating
// response frames if a non-plugin Interactions client ever needs compression.

import type { ServerResponse } from "node:http";

export const IX_META_KEY = "__biliInteractions";

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => v !== null && typeof v === "object" && !Array.isArray(v);

export function isInteractionsPath(urlPath: string): boolean {
    const p = urlPath.split("?", 2)[0]!.replace(/\/+$/, "");
    return p.endsWith("/interactions") || p.endsWith("/interactions:createPerUserQuota");
}

/** A stateless full-history request the google lane can own. Server-stored or
 *  resumed interactions (store:true, previous_interaction_id, continuation_token)
 *  carry no complete history, so they stay a verbatim relay. */
export function isInteractionsRequest(urlPath: string, parsed: unknown): boolean {
    if (!isInteractionsPath(urlPath) || !isObj(parsed)) return false;
    if (!Array.isArray(parsed.input) || parsed.input.length === 0) return false;
    if (parsed.store === true) return false;
    if (parsed.previous_interaction_id != null || parsed.continuation_token != null) return false;
    const sys = parsed.system_instruction;
    return sys === undefined || sys === null || typeof sys === "string";
}

export function isInteractionsMeta(meta: Obj | undefined): boolean {
    return meta !== undefined && IX_META_KEY in meta;
}

function extrasOf(o: Obj, known: readonly string[]): Obj | undefined {
    let out: Obj | undefined;
    for (const k of Object.keys(o)) {
        if (known.includes(k)) continue;
        (out ??= {})[k] = o[k];
    }
    return out;
}

const MEDIA_TYPES = ["image", "audio", "video", "document"];

function mediaTypeOf(mime: unknown): string {
    const m = typeof mime === "string" ? mime : "";
    return m.startsWith("image/") ? "image" : m.startsWith("audio/") ? "audio" : m.startsWith("video/") ? "video" : "document";
}

/** Interactions content part → google part. Anything not representable
 *  field-by-field rides opaque in `ixPart`. */
function partToGoogle(part: unknown): Obj {
    if (!isObj(part)) return { ixPart: part };
    if (part.type === "text" && typeof part.text === "string") {
        const extra = extrasOf(part, ["type", "text"]);
        return extra ? { text: part.text, ixExtra: extra } : { text: part.text };
    }
    if (typeof part.type === "string" && MEDIA_TYPES.includes(part.type) && typeof part.mime_type === "string" && extrasOf(part, ["type", "data", "uri", "mime_type"]) === undefined) {
        const typed = mediaTypeOf(part.mime_type) === part.type ? {} : { ixType: part.type };
        if (typeof part.data === "string" && part.uri === undefined) return { inlineData: { mimeType: part.mime_type, data: part.data }, ...typed };
        if (typeof part.uri === "string" && part.data === undefined) return { fileData: { fileUri: part.uri, mimeType: part.mime_type }, ...typed };
    }
    return { ixPart: part };
}

function partFromGoogle(part: Obj): unknown {
    if ("ixPart" in part) return part.ixPart;
    if (typeof part.text === "string") return { type: "text", text: part.text, ...(isObj(part.ixExtra) ? part.ixExtra : {}) };
    const inline = part.inlineData;
    if (isObj(inline)) return { type: typeof part.ixType === "string" ? part.ixType : mediaTypeOf(inline.mimeType), data: inline.data, mime_type: inline.mimeType };
    const file = part.fileData;
    if (isObj(file)) return { type: typeof part.ixType === "string" ? part.ixType : mediaTypeOf(file.mimeType), uri: file.fileUri, mime_type: file.mimeType };
    return undefined;
}

const summaryText = (summary: unknown): string =>
    Array.isArray(summary) ? summary.map((s) => (isObj(s) && typeof s.text === "string" ? s.text : "")).join("\n") : "";

/** One step → the google parts it contributes, plus which side it sits on.
 *  `ixStart` marks a step's first content part so adjacent same-type steps keep
 *  their boundary on the way back. */
function stepToGoogle(step: unknown, callNames: Map<string, string>): { model: boolean; parts: Obj[] } {
    if (!isObj(step)) return { model: false, parts: [{ ixStep: step }] };
    const type = step.type;
    if ((type === "user_input" || type === "model_output") && Array.isArray(step.content) && step.content.length > 0 && extrasOf(step, ["type", "content"]) === undefined) {
        const parts = step.content.map(partToGoogle);
        parts[0] = { ...parts[0], ixStart: true };
        return { model: type === "model_output", parts };
    }
    if (type === "thought" && extrasOf(step, ["type", "signature", "summary"]) === undefined && (step.summary === undefined || Array.isArray(step.summary))) {
        return {
            model: true,
            parts: [{
                text: summaryText(step.summary),
                thought: true,
                ...(typeof step.signature === "string" ? { thoughtSignature: step.signature } : {}),
                // The summary's exact shape (absent / several entries) is not
                // recoverable from the joined text alone.
                ...(Array.isArray(step.summary) && step.summary.length === 1 ? {} : { ixSummary: step.summary ?? null }),
            }],
        };
    }
    if (type === "function_call" && typeof step.name === "string") {
        if (typeof step.id === "string") callNames.set(step.id, step.name);
        const extra = extrasOf(step, ["type", "id", "name", "arguments", "signature"]);
        return {
            model: true,
            parts: [{
                functionCall: { name: step.name, args: step.arguments ?? {}, ...(typeof step.id === "string" ? { id: step.id } : {}) },
                ...(typeof step.signature === "string" ? { thoughtSignature: step.signature } : {}),
                ...(extra ? { ixExtra: extra } : {}),
            }],
        };
    }
    if (type === "function_result" && typeof step.call_id === "string") {
        const r = step.result;
        const ix: Obj = {};
        let response: unknown;
        if (typeof r === "string") {
            response = { output: r };
            ix.form = "string";
        } else if (Array.isArray(r)) {
            response = { output: r.map((p) => (isObj(p) && typeof p.text === "string" ? p.text : "")).join("\n") };
            ix.form = "parts";
            ix.parts = r;
        } else if (isObj(r)) {
            response = r;
        } else {
            response = {};
            ix.form = "raw";
            ix.raw = r;
        }
        if (typeof step.name !== "string") ix.noName = true;
        if (step.is_error !== undefined) ix.isError = step.is_error;
        const extra = extrasOf(step, ["type", "call_id", "name", "result", "is_error"]);
        if (extra) ix.extra = extra;
        return {
            model: false,
            parts: [{
                // The google codec drops a functionResponse without a string name.
                functionResponse: { name: typeof step.name === "string" ? step.name : callNames.get(step.call_id) ?? "unknown", response, id: step.call_id },
                ...(Object.keys(ix).length > 0 ? { ixResult: ix } : {}),
            }],
        };
    }
    // system_input and unknown step types: opaque, user side.
    return { model: false, parts: [{ ixStep: step }] };
}

function stepsToContents(input: unknown[]): Obj[] {
    const contents: Obj[] = [];
    const callNames = new Map<string, string>();
    let cur: { model: boolean; parts: Obj[] } | undefined;
    for (const step of input) {
        const g = stepToGoogle(step, callNames);
        if (cur && cur.model === g.model) cur.parts.push(...g.parts);
        else contents.push({ role: g.model ? "model" : "user", parts: (cur = { model: g.model, parts: [...g.parts] }).parts });
    }
    return contents;
}

const isSystemInput = (v: unknown): boolean => isObj(v) && v.type === "system_input";
const bridgeModel = (): Obj => ({ type: "model_output", content: [{ type: "text", text: "\u2026" }] });
const bridgeUser = (): Obj => ({ type: "user_input", content: [{ type: "text", text: "Continue." }] });

function contentsToSteps(contents: unknown[]): unknown[] {
    const steps: unknown[] = [];
    for (const content of contents) {
        if (!isObj(content) || !Array.isArray(content.parts)) continue;
        const model = content.role === "model";
        // A user run's function results lead: the google lane orders plain text
        // BEFORE functionResponse parts (#3159), but a user_input between a
        // function_call and its function_result is not a valid step sequence.
        // system_input steps are collected separately because googleToCore puts
        // leading non-text parts into `leftover` AFTER text parts, whereas the
        // Interactions API requires system_input directly before user_input and
        // never in the same turn as function_result.
        const results: unknown[] = [];
        const sysInputs: unknown[] = [];
        const body: unknown[] = [];
        let open: unknown[] | undefined;
        for (const part of content.parts as unknown[]) {
            if (!isObj(part)) continue;
            if ("ixStep" in part) {
                if (!model && isSystemInput(part.ixStep)) {
                    sysInputs.push(part.ixStep);
                } else {
                    open = undefined;
                    body.push(part.ixStep);
                }
                continue;
            }
            const fc = part.functionCall;
            if (isObj(fc)) {
                open = undefined;
                body.push({
                    type: "function_call",
                    ...(typeof fc.id === "string" ? { id: fc.id } : {}),
                    name: fc.name,
                    arguments: fc.args ?? {},
                    ...(typeof part.thoughtSignature === "string" ? { signature: part.thoughtSignature } : {}),
                    ...(isObj(part.ixExtra) ? part.ixExtra : {}),
                });
                continue;
            }
            const fr = part.functionResponse;
            if (isObj(fr)) {
                open = undefined;
                const ix = isObj(part.ixResult) ? part.ixResult : {};
                const response = fr.response;
                const result = ix.form === "parts" ? ix.parts
                    : ix.form === "raw" ? ix.raw
                    : ix.form === "string" && isObj(response) ? response.output
                    : response;
                results.push({
                    type: "function_result",
                    call_id: fr.id,
                    ...(ix.noName === true ? {} : { name: fr.name }),
                    result,
                    ...(ix.isError !== undefined ? { is_error: ix.isError } : {}),
                    ...(isObj(ix.extra) ? ix.extra : {}),
                });
                continue;
            }
            if (part.thought === true && typeof part.text === "string") {
                open = undefined;
                const summary = "ixSummary" in part && summaryText(part.ixSummary) === part.text
                    ? part.ixSummary ?? undefined
                    : [{ type: "text", text: part.text }];
                body.push({
                    type: "thought",
                    ...(typeof part.thoughtSignature === "string" ? { signature: part.thoughtSignature } : {}),
                    ...(summary !== undefined ? { summary } : {}),
                });
                continue;
            }
            const p = partFromGoogle(part);
            if (p === undefined) continue;
            if (open === undefined || part.ixStart === true) {
                open = [];
                body.push({ type: model ? "model_output" : "user_input", content: open });
            }
            open.push(p);
        }
        if (results.length > 0) steps.push(...results);
        if (sysInputs.length > 0) {
            const prev = steps.at(-1);
            if (isObj(prev) && prev.type === "function_result") steps.push(bridgeModel());
            for (let i = 0; i < sysInputs.length; i++) {
                steps.push(sysInputs[i]);
                if (i < sysInputs.length - 1) steps.push(bridgeUser(), bridgeModel());
            }
            if (body.length === 0 || !isObj(body[0]) || body[0].type !== "user_input") {
                steps.push(bridgeUser());
            }
        }
        if (body.length > 0) steps.push(...body);
    }
    return steps;
}

function toolsToGoogle(tools: unknown[]): Obj[] {
    const out: Obj[] = [];
    let decls: Obj[] | undefined;
    for (const tool of tools) {
        if (isObj(tool) && tool.type === "function" && typeof tool.name === "string") {
            const { type: _type, ...decl } = tool;
            if (decls) decls.push(decl);
            else out.push({ functionDeclarations: (decls = [decl]) });
        } else {
            decls = undefined;
            out.push({ ixTool: tool });
        }
    }
    return out;
}

function toolsFromGoogle(tools: unknown[]): unknown[] {
    const out: unknown[] = [];
    for (const tool of tools) {
        if (!isObj(tool)) continue;
        if ("ixTool" in tool) out.push(tool.ixTool);
        else if (Array.isArray(tool.functionDeclarations)) for (const d of tool.functionDeclarations) out.push({ type: "function", ...(d as Obj) });
    }
    return out;
}

/** Interactions request → google-shaped inner body + the meta that restores it. */
export function unwrapInteractions(parsed: Obj): { inner: Obj; meta: Obj; model?: string; stream: boolean } {
    const { input, system_instruction, tools, generation_config, ...top } = parsed;
    const inner: Obj = { contents: stepsToContents(input as unknown[]) };
    if (typeof system_instruction === "string") inner.systemInstruction = { parts: [{ text: system_instruction }] };
    if (Array.isArray(tools)) inner.tools = toolsToGoogle(tools);
    const gen = isObj(generation_config) ? generation_config : undefined;
    if (typeof gen?.max_output_tokens === "number") inner.generationConfig = { maxOutputTokens: gen.max_output_tokens };
    return {
        inner,
        meta: { [IX_META_KEY]: { top, order: Object.keys(parsed), ...(generation_config !== undefined ? { generation_config } : {}) } },
        model: typeof parsed.model === "string" ? parsed.model : undefined,
        stream: parsed.stream === true,
    };
}

/** Google-shaped body (the lane's rebuilt request, or a preflight summary
 *  payload) → Interactions request. */
export function wrapInteractions(inner: Obj, meta: Obj): Obj {
    const ix = meta[IX_META_KEY] as { top: Obj; order: string[]; generation_config?: unknown };
    // Seed the client's own top-level key order so an untouched request
    // re-serializes to the bytes it arrived with (upstream prefix cache).
    const out: Obj = {};
    for (const k of ix.order) out[k] = undefined;
    Object.assign(out, ix.top, { input: contentsToSteps(Array.isArray(inner.contents) ? inner.contents : []) });
    const sys = inner.systemInstruction;
    if (isObj(sys) && Array.isArray(sys.parts)) {
        out.system_instruction = sys.parts.map((p) => (isObj(p) && typeof p.text === "string" ? p.text : "")).filter((t) => t.length > 0).join("\n\n");
    }
    if (Array.isArray(inner.tools)) out.tools = toolsFromGoogle(inner.tools);
    const gen = isObj(ix.generation_config) ? { ...ix.generation_config } : undefined;
    const max = isObj(inner.generationConfig) ? inner.generationConfig.maxOutputTokens : undefined;
    if (typeof max === "number") out.generation_config = { ...gen, max_output_tokens: max };
    else if (gen !== undefined) out.generation_config = gen;
    return out;
}

export type InteractionsUsage = { inputTokens?: number; cachedTokens?: number; outputTokens?: number };

const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

/** Usage of one SSE event or of a non-streaming Interaction body.
 *  `total_input_tokens` includes the cached prefix; thought tokens are billed
 *  on top of the output tokens. */
export function interactionsUsage(obj: Obj): InteractionsUsage | undefined {
    const holder = isObj(obj.interaction) ? obj.interaction : obj;
    const u = isObj(holder.usage) ? holder.usage : isObj(obj.usage) ? obj.usage : undefined;
    if (!u) return undefined;
    const out = num(u.total_output_tokens);
    const thought = num(u.total_thought_tokens);
    const sample: InteractionsUsage = {
        inputTokens: num(u.total_input_tokens),
        cachedTokens: num(u.total_cached_tokens),
        outputTokens: out === undefined && thought === undefined ? undefined : (out ?? 0) + (thought ?? 0),
    };
    return sample.inputTokens === undefined && sample.outputTokens === undefined ? undefined : sample;
}

/** `data:` payloads of an SSE text, parsed (unparseable ones skipped). */
function sseObjects(text: string): Obj[] {
    const out: Obj[] = [];
    for (const line of text.split(/\r?\n/)) {
        if (!line.startsWith("data:")) continue;
        try {
            const o: unknown = JSON.parse(line.slice(5).trim());
            if (isObj(o)) out.push(o);
        } catch { /* keep-alive / [DONE] */ }
    }
    return out;
}

/** An Interactions reply (SSE text or JSON body) → a GenerateContentResponse
 *  JSON string carrying its visible text, so the google lane's own summary
 *  readers apply. Non-Interactions text is returned unchanged. */
export function interactionsResponseToGoogleJson(text: string): string {
    let visible = "";
    let seen = false;
    const fromSteps = (steps: unknown): void => {
        if (!Array.isArray(steps)) return;
        for (const s of steps) {
            if (!isObj(s) || s.type !== "model_output" || !Array.isArray(s.content)) continue;
            for (const p of s.content) if (isObj(p) && typeof p.text === "string") visible += p.text;
        }
    };
    let json: unknown;
    try { json = JSON.parse(text); } catch { json = undefined; }
    if (isObj(json)) {
        if (json.error !== undefined && json.steps === undefined && json.outputs === undefined) return text;
        seen = true;
        fromSteps(json.steps ?? json.outputs);
    } else {
        for (const ev of sseObjects(text)) {
            if (typeof ev.event_type !== "string") continue;
            seen = true;
            const delta = ev.delta;
            if (ev.event_type === "step.delta" && isObj(delta) && delta.type === "text" && typeof delta.text === "string") visible += delta.text;
        }
    }
    if (!seen) return text;
    return JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: visible }] }, finishReason: "STOP" }] });
}

/** Plugin-lane response relay: bytes pass through untouched (the client's own
 *  loop reads the events), usage is sniffed on the side. */
export async function pipeInteractionsVerbatim(
    stream: ReadableStream<Uint8Array>,
    res: ServerResponse,
    onUsage: (usage: InteractionsUsage) => void,
): Promise<void> {
    const reader = stream.getReader();
    const decoder = new TextDecoder("utf-8");
    let buf = "";
    let sse = false;
    const acc: InteractionsUsage = {};
    const note = (o: Obj): void => {
        const u = interactionsUsage(o);
        if (!u) return;
        if (u.inputTokens !== undefined) acc.inputTokens = u.inputTokens;
        if (u.cachedTokens !== undefined) acc.cachedTokens = u.cachedTokens;
        if (u.outputTokens !== undefined) acc.outputTokens = u.outputTokens;
    };
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (res.destroyed || res.writableEnded) break;
            if (!res.write(value)) {
                await new Promise<void>((resolve) => {
                    const onDone = (): void => { res.off("drain", onDone); res.off("close", onDone); resolve(); };
                    res.once("drain", onDone);
                    res.once("close", onDone);
                });
            }
            buf += decoder.decode(value, { stream: true });
            let idx: number;
            while ((idx = buf.indexOf("\n")) >= 0) {
                const line = buf.slice(0, idx);
                buf = buf.slice(idx + 1);
                if (!line.startsWith("data:")) continue;
                sse = true;
                for (const o of sseObjects(line)) note(o);
            }
        }
        if (!sse) {
            // A non-streaming Interaction body is one JSON document.
            try {
                const o: unknown = JSON.parse(buf + decoder.decode());
                if (isObj(o)) note(o);
            } catch { /* not JSON — nothing to read */ }
        }
    } catch {
        // Upstream cut mid-stream: the client sees the truncated stream as-is.
    } finally {
        reader.releaseLock();
        if (acc.inputTokens !== undefined || acc.outputTokens !== undefined) onUsage(acc);
        if (!res.writableEnded) res.end();
    }
}
