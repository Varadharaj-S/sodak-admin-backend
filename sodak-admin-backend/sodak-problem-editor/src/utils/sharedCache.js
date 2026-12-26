import { redisGuard } from '../config/redis.js';
import { TtlCache } from './ttlCache.js';

// Short-lived cache shared by all API servers through Redis. Without Redis (or if it is down) it behaves like the
// in-process TtlCache. Identical simultaneous requests in one process always share a single load.
export class SharedCache {
  constructor({ namespace, ttlMs, guard = redisGuard }) { this.ns = namespace; this.ttlMs = ttlMs; this.guard = guard; this.local = new TtlCache({ ttlMs, max: 500 }); this.inflight = new Map(); }

  async wrap(key, loader, ttlMs = this.ttlMs) {
    if (!this.guard) return this.local.wrap(key, loader, ttlMs);
    const k = `cache:${this.ns}:${key}`;
    if (this.inflight.has(k)) return this.inflight.get(k);
    const p = (async () => {
      try {
        const hit = await this.guard.call((c) => c.get(k), { retries: 0, label: 'cache-get' });   // breaker open = no waiting, straight to the local cache
        if (hit) return JSON.parse(hit);
      } catch { return this.local.wrap(key, loader, ttlMs); }
      const value = await loader();
      this.guard.call((c) => c.set(k, JSON.stringify(value), 'PX', ttlMs), { retries: 0, label: 'cache-set' }).catch(() => {});
      return value;
    })().finally(() => this.inflight.delete(k));
    this.inflight.set(k, p);
    return p;
  }
}
