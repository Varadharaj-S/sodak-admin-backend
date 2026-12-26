// Tiny in-memory TTL cache with request coalescing (many simultaneous misses share one load).
export class TtlCache {
  constructor({ ttlMs = 30000, max = 500 } = {}) { this.ttlMs = ttlMs; this.max = max; this.map = new Map(); this.inflight = new Map(); }
  async wrap(key, loader, ttlMs = this.ttlMs) {
    const hit = this.map.get(key);
    if (hit && hit.exp > Date.now()) return hit.value;
    if (this.inflight.has(key)) return this.inflight.get(key);
    const p = loader().then((value) => {
      if (this.map.size >= this.max) this.map.delete(this.map.keys().next().value);
      this.map.set(key, { value, exp: Date.now() + ttlMs });
      return value;
    }).finally(() => this.inflight.delete(key));
    this.inflight.set(key, p);
    return p;
  }
  clear() { this.map.clear(); }
}
