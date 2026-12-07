/** End-to-end request-pipeline bench: real proxy (in-process startServer) on a COPY of a sessions dir,
 *  fake Anthropic upstream, real-size request body replayed for N turns.
 *  Run (env must point every root at bench dirs — set by scripts/bench-proxy.ps1):
 *    node --max-old-space-size=16384 --import tsx scripts/bench-proxy-request.ts <body.json> <sessionId> <turns> <out.json>
 *  Prints per-turn client ms + proxy "local=" ms (parsed from bili.log) + sha256 of each upstream body. */
import http from "node:http";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";
import { once } from "node:events";
import { performance } from "node:perf_hooks";

const [bodyFile, sid, turnsArg, outFile] = process.argv.slice(2);
const turns = Number(turnsArg ?? 8);
const UP_PORT = Number(process.env.BENCH_UPSTREAM_PORT ?? 18911);

const upstreamHashes: string[] = [];
const upstream = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
        const buf = Buffer.concat(chunks);
        if (req.url?.includes("/v1/messages") && !req.url.includes("count_tokens")) upstreamHashes.push(`${buf.length}:${createHash("sha256").update(buf).digest("hex").slice(0, 16)}`);
        if (process.env.BENCH_DUMP_DIR) writeFileSync(path.join(process.env.BENCH_DUMP_DIR, `up-${upstreamHashes.length}.json`), buf);
        const n = upstreamHashes.length;
        res.writeHead(200, { "content-type": "text/event-stream" });
        const ev = (type: string, data: unknown) => res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
        ev("message_start", { type: "message_start", message: { id: `msg_bench_${n}`, type: "message", role: "assistant", model: "claude-opus-5-5", content: [], stop_reason: null, usage: { input_tokens: 10, cache_read_input_tokens: 180000, cache_creation_input_tokens: 100, output_tokens: 1 } } });
        ev("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
        ev("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: `ok ${n}` } });
        ev("content_block_stop", { type: "content_block_stop", index: 0 });
        ev("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } });
        ev("message_stop", { type: "message_stop" });
        res.end();
    });
});
upstream.listen(UP_PORT, "127.0.0.1");
await once(upstream, "listening");

const { loadOptions } = await import("../src/config.ts");
const { startServer } = await import("../src/server.ts");
const opts = loadOptions(process.env);
const proxyPort = Number(process.env.BENCH_PROXY_PORT ?? 18920);
opts.port = proxyPort;
const proxy = await startServer(opts);
// startServer resolves before the port claim binds the socket
if (!proxy.listening) await once(proxy, "listening");
console.log(`proxy listening on ${proxyPort}`);

const logFile = path.join(process.env.XDG_STATE_HOME!, "billion-context", "bili.log");
const localMsRe = /request: (\d+) msgs, inbound=[^,]+, outbound=[^,]+, local=(\d+)ms/g;
function localTimes(): number[] {
    if (!existsSync(logFile)) return [];
    return [...readFileSync(logFile, "utf8").matchAll(localMsRe)].filter((m) => Number(m[1]) > 1000).map((m) => Number(m[2]));
}

const body = JSON.parse(readFileSync(bodyFile, "utf8")) as { messages: { role: string; content: unknown }[] };
const rows: { turn: number; clientMs: number; status: number }[] = [];
// BENCH_PROFILE=<file>: CPU-profile turns 1..N-1 (skips the cold first turn)
const { Session } = await import("node:inspector/promises");
const insp = new Session();
for (let i = 0; i < turns; i++) {
    if (process.env.BENCH_PROFILE && i === 1) { insp.connect(); await insp.post("Profiler.enable"); await insp.post("Profiler.setSamplingInterval", { interval: 250 }); await insp.post("Profiler.start"); }
    if (i > 0) {
        body.messages.push({ role: "assistant", content: [{ type: "text", text: `ok ${i}` }] });
        body.messages.push({ role: "user", content: [{ type: "text", text: `bench turn ${i}: continue` }] });
    }
    const buf = Buffer.from(JSON.stringify(body));
    const t = performance.now();
    const status = await new Promise<number>((resolve, reject) => {
        const req = http.request({
            host: "127.0.0.1", port: proxyPort, method: "POST",
            path: `/bili/http://127.0.0.1:${UP_PORT}/v1/messages`,
            headers: { "content-type": "application/json", "content-length": buf.length, "x-acp-session": sid, "anthropic-version": "2023-06-01", "x-api-key": "bench" },
        }, (res) => { res.resume(); res.on("end", () => resolve(res.statusCode ?? 0)); });
        req.on("error", reject);
        req.end(buf);
    });
    rows.push({ turn: i, clientMs: Math.round(performance.now() - t), status });
    console.log(JSON.stringify(rows[rows.length - 1]));
    await new Promise((r) => setImmediate(r));
}
// let post-response work (saves) settle before reading the log
await new Promise((r) => setTimeout(r, 3000));
if (process.env.BENCH_PROFILE) { const { profile } = await insp.post("Profiler.stop"); writeFileSync(process.env.BENCH_PROFILE, JSON.stringify(profile)); }
const local = localTimes();
const result = { rows, local, upstreamHashes };
writeFileSync(outFile, JSON.stringify(result, null, 1));
console.log(JSON.stringify(result));
process.exit(0);
