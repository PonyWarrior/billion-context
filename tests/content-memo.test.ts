import { test } from "node:test";
import assert from "node:assert/strict";
import { ContentMemo } from "../src/content-memo.ts";

test("ContentMemo: hits per (ns,key), separates namespaces, survives one rotation, bounded", () => {
    const memo = new ContentMemo<string>(10);
    let calls = 0;
    const f = (v: string) => () => { calls++; return v; };
    assert.equal(memo.get("a", "xy", f("1")), "1");
    assert.equal(memo.get("a", "xy", f("other")), "1");
    assert.equal(memo.get("b", "xy", f("2")), "2"); // other namespace: no aliasing
    assert.equal(calls, 2);
    memo.get("a", "0123456789", f("big")); // crosses the cap → rotation
    assert.equal(memo.get("a", "xy", f("again")), "1"); // promoted from the old generation
    assert.equal(calls, 3);
    memo.get("c", "0123456789", f("r1"));
    memo.get("c", "abcdefghij", f("r2")); // two more rotations drop old entries
    memo.get("d", "abcdefghij", f("r3"));
    assert.equal(memo.get("b", "xy", f("fresh")), "fresh");
});
