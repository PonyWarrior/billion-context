/** Replays per-turn saves of a REAL stored session against a COPY of index.db.
 *  Run: node --max-old-space-size=16384 --import ./tests/preload-test-env.mjs --import tsx scripts/bench-real-session-save.ts <sessionsDir> <sessionIdPrefix> [turns=25]
 *  Each turn appends 2 synthetic messages to the raw tail and calls UnifiedShadow.record (the production save entry). */
import { performance } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";
import type { CoreMessage } from "acp-kernel";
import { UnifiedShadow } from "../src/storage/shadow.ts";
import type { LegacySessionLike } from "../src/storage/ingest.ts";

const [dir, prefix, turnsArg] = process.argv.slice(2);
const turns = Number(turnsArg ?? 25);
process.env.BILI_STORAGE_UNIFIED = "sqlite";

const probe = new DatabaseSync(`${dir}/index.db`, { readOnly: true });
const row = probe.prepare("SELECT session_id FROM sessions WHERE session_id LIKE ? AND status = 'active'").get(`${prefix}%`) as { session_id: string } | undefined;
probe.close();
if (!row) throw new Error(`no active session ${prefix}*`);
const id = row.session_id;

const shadow = UnifiedShadow.maybeOpen(dir, process.env, (r) => r as LegacySessionLike);
if (!shadow) throw new Error("shadow did not open");
let t = performance.now();
const view = shadow.viewFor(id);
if (!view) throw new Error("viewFor returned null");
console.log(JSON.stringify({ id, loadMs: Math.round(performance.now() - t), tail: view.lastMessages?.length, blocks: view.state.blocks.length, refs: Object.keys(view.state.messageRefs.byRaw).length, ccr: view.contentStore ? Object.keys(view.contentStore.byRef).length : 0 }));

// BENCH_PRAGMA="PRAGMA x=y;...": applied to the store connection. COMMIT time is accumulated per turn.
const sdb = (shadow as unknown as { sync: { db: { exec(sql: string): void } } }).sync.db;
if (process.env.BENCH_PRAGMA) sdb.exec(process.env.BENCH_PRAGMA);
let commitMs = 0;
const origExec = DatabaseSync.prototype.exec;
DatabaseSync.prototype.exec = function (this: DatabaseSync, sql: string) { if (sql !== "COMMIT") return origExec.call(this, sql); const t0 = performance.now(); origExec.call(this, sql); commitMs += performance.now() - t0; };
// BENCH_STRIP_META=k1,k2: drop these metadata keys before saving (what-if experiment).
for (const k of (process.env.BENCH_STRIP_META ?? "").split(",").filter(Boolean)) delete (view.metadata as Record<string, unknown>)[k];
let tail: CoreMessage[] = [...(view.lastMessages ?? [])];
const times: { turn: number; ms: number; ingests: number; delta: number }[] = [];
// BENCH_PROFILE=<file>: CPU-profile turns 1..N-1 only (skips load + first full ingest).
const profFile = process.env.BENCH_PROFILE;
const { Session } = await import("node:inspector/promises");
const insp = new Session();
for (let i = 0; i < turns; i++) {
    if (profFile && i === 1) { insp.connect(); await insp.post("Profiler.enable"); await insp.post("Profiler.setSamplingInterval", { interval: 200 }); await insp.post("Profiler.start"); }
    const stamp = Date.now();
    tail = [...tail,
        { id: `bench-u-${stamp}-${i}`, role: "user", contentType: "text", text: `bench user turn ${i}` } as CoreMessage,
        { id: `bench-a-${stamp}-${i}`, role: "assistant", contentType: "text", text: `bench assistant reply ${i} `.repeat(20) } as CoreMessage];
    const legacy: LegacySessionLike = { ...view, lastSeen: stamp, lastMessages: tail };
    t = performance.now(); commitMs = 0;
    shadow.record(legacy, { lastMessages: tail, lastMessagesFolded: view.lastMessagesFolded });
    times.push({ turn: i, ms: Math.round(performance.now() - t), commit: Math.round(commitMs), ingests: shadow.stats.ingests, delta: shadow.stats.deltaIngests } as typeof times[number]);
}
console.log(JSON.stringify({ stats: shadow.stats, times }));
if (profFile) {
    const { profile } = await insp.post("Profiler.stop");
    const { writeFileSync } = await import("node:fs");
    writeFileSync(profFile, JSON.stringify(profile));
    // self-time by function, top 30
    const dt = new Map<number, number>();
    for (let k = 0; k < profile.samples!.length; k++) dt.set(profile.samples![k], (dt.get(profile.samples![k]) ?? 0) + (profile.timeDeltas![k] ?? 0));
    const agg = new Map<string, number>();
    let total = 0;
    for (const n of profile.nodes) {
        const us = dt.get(n.id) ?? 0; total += us;
        const cf = n.callFrame; const key = `${cf.functionName || "(anon)"} ${cf.url.split("/").slice(-2).join("/")}:${cf.lineNumber + 1}`;
        agg.set(key, (agg.get(key) ?? 0) + us);
    }
    console.log(`profile total ${(total / 1000).toFixed(0)}ms`);
    for (const [k, us] of [...agg].sort((a, b) => b[1] - a[1]).slice(0, 30)) console.log(`${(us / 1000).toFixed(0).padStart(7)}ms  ${k}`);
}
