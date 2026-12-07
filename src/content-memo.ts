/** Content-keyed memo for per-message hashes that every request recomputes
 *  over the (mostly unchanged) whole history. Keys are the exact input
 *  strings (namespace + key), so a stale value can never be served; bounded
 *  by two generations of ~`genChars` key chars each (old generation is
 *  promoted on hit, dropped wholesale on rotation). */
export class ContentMemo<V> {
    private cur = new Map<string, Map<string, V>>();
    private prev = new Map<string, Map<string, V>>();
    private chars = 0;
    constructor(private readonly genChars = 32 * 1024 * 1024) {}

    get(ns: string, key: string, compute: () => V): V {
        const hit = this.cur.get(ns)?.get(key);
        if (hit !== undefined) return hit;
        const old = this.prev.get(ns)?.get(key);
        const v = old !== undefined ? old : compute();
        let m = this.cur.get(ns);
        if (m === undefined) this.cur.set(ns, (m = new Map()));
        m.set(key, v);
        this.chars += key.length + ns.length;
        if (this.chars > this.genChars) {
            this.prev = this.cur;
            this.cur = new Map();
            this.chars = 0;
        }
        return v;
    }
}
