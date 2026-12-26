import { env } from '../config/env.js';
import { redis, redisGuard } from '../config/redis.js';
import { rateStoreFallback } from '../config/metrics.js';

// Rate-limit counters in Redis, shared by every API server: one round trip per request (INCR, expiry on the first hit, remaining time).
//
// FAIL-CLOSED CONTRACT. Whenever the Redis command does not succeed (not connected, circuit breaker open, command TIMEOUT while the
// client still says "ready", rejected with OOM/READONLY, connection dropped mid-command) the request is counted in process memory
// instead, and the count is scaled by REPLICA_COUNT_HINT before it is compared with the limit. That is exactly "this replica's share
// of the limit" (limit / N), so N replicas together cannot exceed the intended limit, and the request that suffered the failure is
// judged by the strict limit as well. No code path in this file returns a count that could let a request through unchecked.
// (The Lua command is not retried: INCR is not idempotent, and a retry could only make the count stricter, never looser.)
const RL_HIT = {
  numberOfKeys: 1,
  lua: `local c = redis.call('INCR', KEYS[1])
        if c == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end
        return {c, redis.call('PTTL', KEYS[1])}`,
};
redis?.defineCommand('rlHit', RL_HIT);

// Fixed-window counters in memory (same algorithm as the Redis script). A periodic sweep keeps the map small.
export class MemoryWindows {
  constructor() { this.map = new Map(); this.sweeper = setInterval(() => this.sweep(), 30_000); this.sweeper.unref(); }
  hit(key, windowMs) {
    const now = Date.now();
    let e = this.map.get(key);
    if (!e || e.reset <= now) { e = { hits: 0, reset: now + windowMs }; this.map.set(key, e); }
    e.hits++;
    return { totalHits: e.hits, resetTime: new Date(e.reset) };
  }
  decrement(key) { const e = this.map.get(key); if (e && e.hits > 0) e.hits--; }
  reset(key) { this.map.delete(key); }
  sweep() { const now = Date.now(); for (const [k, e] of this.map) if (e.reset <= now) this.map.delete(k); }
}

export class RedisRateStore {
  // guard/replicaHint are injectable for tests; production uses the shared guard and REPLICA_COUNT_HINT.
  constructor(prefix, { guard = redisGuard, replicaHint = env.replicaHint } = {}) {
    if (guard?.client && !guard.client.rlHit) guard.client.defineCommand('rlHit', RL_HIT);
    this.prefix = `rl:${prefix}:`; this.name = prefix; this.guard = guard; this.hint = Math.max(1, replicaHint); this.local = new MemoryWindows();
  }
  init(options) { this.windowMs = options.windowMs; }
  // true while counts come from process memory (informational: the strictness is applied inside increment())
  degraded() { return !this.guard?.available; }

  async increment(key) {
    if (this.guard) {
      try {
        const [hits, ttl] = await this.guard.call((c) => c.rlHit(this.prefix + key, this.windowMs), { retries: 0, label: 'rate-limit' });
        return { totalHits: Number(hits), resetTime: new Date(Date.now() + (Number(ttl) > 0 ? Number(ttl) : this.windowMs)) };
      } catch { /* any failure: strict local count, below */ }
    }
    rateStoreFallback.inc({ limiter: this.name });
    const r = this.local.hit(key, this.windowMs);
    return { totalHits: Math.ceil(r.totalHits * this.hint), resetTime: r.resetTime };
  }
  async decrement(key) {
    this.local.decrement(key);   // harmless when the hit was counted in Redis; required when it was counted locally
    if (this.guard?.available) await this.guard.call((c) => c.decr(this.prefix + key), { retries: 0 }).catch(() => {});
  }
  async resetKey(key) {
    this.local.reset(key);
    if (this.guard?.available) await this.guard.call((c) => c.del(this.prefix + key), { retries: 0 }).catch(() => {});
  }
}
