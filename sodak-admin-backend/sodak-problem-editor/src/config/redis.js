import { EventEmitter } from 'node:events';
import Redis from 'ioredis';
import { env } from './env.js';
import { logger } from './logger.js';
import { redisBreakerState, redisCommandFailures, redisTransitions, redisUp } from './metrics.js';

// Redis is an accelerator for CORRECT SHARING (rate limits, Run admission, Judge0 capacity leases, cache), never a single point of
// failure and never a reason to drop a protection. Every command goes through a RedisGuard, which adds what the raw client lacks:
//
//   * a command timeout of its own, so a hung Redis (CLIENT PAUSE, a frozen process, a saturated network) is detected while the
//     client still reports status "ready" (ioredis only notices a dead socket, not a stalled server);
//   * a circuit breaker: after `threshold` consecutive failures (timeout, rejection such as OOM/READONLY, or disconnect) Redis is
//     DEGRADED: callers get RedisUnavailableError at once (no more waiting) and apply their STRICT local fallback. After a cool-down
//     one probe command is allowed; success closes the breaker, failure re-opens it with a doubled cool-down (bounded);
//   * bounded retries (REDIS_RETRIES, default 1) for IDEMPOTENT commands only: callers pass the same permit id on every attempt;
//   * recovery handling: a background PING probe closes the breaker even when no traffic arrives, and 'recovered' / 'degraded' events
//     let owners react (renew leases, flush deferred releases);
//   * deferred cleanup: a release that could not be sent is retried when Redis returns (the permit's TTL is the backstop).
//
// RULE for callers: a RedisUnavailableError must ALWAYS lead to a STRICTER local limit, never to "allow".
export class RedisUnavailableError extends Error {
  constructor(reason, cause) { super(`redis unavailable (${reason})${cause ? `: ${cause.message}` : ''}`); this.name = 'RedisUnavailableError'; this.code = 'REDIS_UNAVAILABLE'; this.reason = reason; this.cause = cause; }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const classify = (err) => (err?.name === 'ReplyError' ? 'rejected' : /timed out|timeout/i.test(err?.message ?? '') ? 'timeout' : 'connection');

export class CircuitBreaker {
  constructor({ threshold = 3, cooldownMs = 2000, maxCooldownMs = 30000, now = () => Date.now(), onChange = () => {} } = {}) {
    Object.assign(this, { threshold, baseCooldownMs: cooldownMs, maxCooldownMs, now, onChange });
    this.cooldownMs = cooldownMs; this.failures = 0; this.openedAt = 0; this.probing = false; this.mode = 'closed';
  }
  // 'closed' | 'open' (cool-down running) | 'half_open' (cool-down over: one probe may go)
  get state() { return this.mode === 'open' && this.now() - this.openedAt >= this.cooldownMs ? 'half_open' : this.mode === 'open' ? 'open' : this.mode; }
  #set(mode) { const from = this.mode; this.mode = mode; if (from !== mode) this.onChange(from, mode); }
  tryAcquire() {
    if (this.mode === 'closed') return true;
    if (this.state === 'open' || this.probing) return false;
    this.probing = true; return true;                 // the single half-open probe
  }
  success() { this.failures = 0; this.probing = false; this.cooldownMs = this.baseCooldownMs; this.#set('closed'); }
  failure() {
    this.probing = false; this.failures++;
    if (this.mode === 'open') { this.cooldownMs = Math.min(this.cooldownMs * 2, this.maxCooldownMs); this.openedAt = this.now(); return; }   // failed probe
    if (this.failures >= this.threshold) { this.openedAt = this.now(); this.#set('open'); }
  }
  // the connection came back: allow a probe immediately instead of waiting for the cool-down
  probeNow() { if (this.mode === 'open') { this.openedAt = 0; this.probing = false; } }
}

export class RedisGuard extends EventEmitter {
  #degraded = false; #probeTimer = null; #deferred = [];
  constructor(client, opts = {}) {
    super();
    this.client = client;
    this.timeoutMs = opts.commandTimeoutMs ?? env.redisCommandTimeoutMs;
    this.retries = opts.retries ?? env.redisRetries;
    this.breaker = new CircuitBreaker({
      threshold: opts.threshold ?? env.redisBreakerThreshold, cooldownMs: opts.cooldownMs ?? env.redisBreakerCooldownMs, maxCooldownMs: opts.maxCooldownMs ?? env.redisBreakerMaxCooldownMs,
      onChange: (from, to) => { this.#evaluate(`breaker ${from}->${to}`); if (to === 'open') this.#scheduleProbe(); },
    });
    if (client) {
      client.on('ready', () => { this.breaker.probeNow(); this.#evaluate('connection ready'); if (this.breaker.mode === 'open') this.#probe(); });
      for (const ev of ['close', 'end']) client.on(ev, () => this.#evaluate(`connection ${ev}`));
      client.on('error', () => this.#evaluate('connection error'));
    }
  }

  get configured() { return Boolean(this.client); }
  get connected() { return Boolean(this.client) && this.client.status === 'ready'; }
  // May a command be attempted right now? (Callers still handle RedisUnavailableError: this is for state reporting and cheap pre-checks.)
  get available() { return this.connected && this.breaker.state !== 'open'; }
  get state() { return !this.client ? 'off' : this.#degraded ? 'degraded' : 'up'; }

  #evaluate(why) {
    const degraded = Boolean(this.client) && (!this.connected || this.breaker.mode !== 'closed');
    redisBreakerState.set(this.breaker.mode === 'closed' ? 0 : this.breaker.state === 'half_open' ? 1 : 2);
    if (degraded === this.#degraded) return;
    this.#degraded = degraded;
    redisTransitions.inc({ to: degraded ? 'degraded' : 'up' });
    if (degraded) { logger.error({ why }, 'redis DEGRADED: strict per-process limits are enforced until it recovers (nothing fails open)'); this.emit('degraded', why); }
    else { logger.info({ why }, 'redis recovered: shared limits resume'); this.emit('recovered', why); this.#flushDeferred(); }
  }

  // Run fn(client) under the timeout and the breaker. Retries only when allowed and only for timeouts/disconnects, always bounded.
  async call(fn, { retries = this.retries, label = 'command' } = {}) {
    if (!this.client) throw new RedisUnavailableError('not_configured');
    let last;
    for (let attempt = 0; attempt <= retries; attempt++) {
      if (!this.connected) { this.#evaluate('not ready'); throw new RedisUnavailableError('disconnected', last); }
      if (!this.breaker.tryAcquire()) throw new RedisUnavailableError('circuit_open', last);
      try {
        let timer;
        const out = await Promise.race([
          Promise.resolve().then(() => fn(this.client)),
          new Promise((_, rej) => { timer = setTimeout(() => rej(Object.assign(new Error(`${label} timed out after ${this.timeoutMs} ms`), { name: 'TimeoutError' })), this.timeoutMs); }),
        ]).finally(() => clearTimeout(timer));
        this.breaker.success();
        return out;
      } catch (err) {
        last = err;
        redisCommandFailures.inc({ reason: classify(err) });
        this.breaker.failure();
        if (classify(err) === 'rejected' || attempt === retries) break;      // a rejection (OOM, READONLY, script error) will not improve by repeating at once
        await sleep(20 + Math.random() * 40);                                 // bounded jitter, then one more try with the SAME arguments
      }
    }
    throw new RedisUnavailableError(classify(last), last);
  }

  // Cleanup that could not be sent (a release) is retried when Redis returns; `ttlMs` is when it stops mattering (the permit expires by itself).
  defer(fn, ttlMs) {
    if (this.#deferred.length >= 2000) this.#deferred.shift();
    this.#deferred.push({ fn, until: Date.now() + ttlMs });
  }
  get deferredCount() { return this.#deferred.length; }
  async #flushDeferred() {
    const now = Date.now(); const todo = this.#deferred.filter((d) => d.until > now); this.#deferred = [];
    for (const d of todo) { try { await this.call(d.fn, { retries: 0 }); } catch { if (d.until > Date.now()) this.#deferred.push(d); } }
  }

  #scheduleProbe() {
    if (this.#probeTimer) return;
    const wait = Math.max(50, this.breaker.cooldownMs - (Date.now() - this.breaker.openedAt) + 10);
    this.#probeTimer = setTimeout(() => { this.#probeTimer = null; this.#probe(); }, wait);
    this.#probeTimer.unref();
  }
  async #probe() {
    if (this.breaker.mode === 'closed' || !this.connected) { if (this.breaker.mode !== 'closed') this.#scheduleProbe(); return; }
    // a WRITE, not PING: PING keeps working while Redis rejects writes (OOM, READONLY) or while CLIENT PAUSE WRITE stalls them,
    // which would close the breaker while the commands the application needs still fail.
    try { await this.call((c) => c.set('sodak:redis-probe', String(Date.now()), 'PX', 10_000), { retries: 0, label: 'probe' }); } catch { /* breaker re-opened with a longer cool-down */ }
    if (this.breaker.mode !== 'closed') this.#scheduleProbe();
  }
  close() { clearTimeout(this.#probeTimer); this.#probeTimer = null; }
}

const guards = new WeakMap();
// One guard (one breaker) per client, however many components use that client.
export const guardFor = (client) => (client ? (guards.get(client) ?? guards.set(client, new RedisGuard(client)).get(client)) : null);

export const redis = env.redisUrl
  ? new Redis(env.redisUrl, {
    maxRetriesPerRequest: 1, enableOfflineQueue: false, connectTimeout: 3000, commandTimeout: env.redisCommandTimeoutMs,
    retryStrategy: (n) => Math.min(n * 200, 3000),
  })
  : null;
export const redisGuard = guardFor(redis);

// 'off' = no REDIS_URL configured, 'up' = healthy, 'degraded' = unreachable, timing out, rejecting commands or breaker open (strict local limits in force).
export const redisState = () => redisGuard?.state ?? 'off';
export const redisAvailable = () => Boolean(redisGuard?.available);
export const redisDegraded = () => redisState() === 'degraded';
export const redisEvents = redisGuard;   // EventEmitter: 'degraded' | 'recovered'

if (redisGuard) {
  redisUp.collect = function collect() { this.set(redisGuard.state === 'up' ? 1 : 0); };
  redisBreakerState.collect = function collect() { this.set(redisGuard.breaker.mode === 'closed' ? 0 : redisGuard.breaker.state === 'half_open' ? 1 : 2); };
}
export const closeRedis = async () => { redisGuard?.close(); if (redis) await redis.quit().catch(() => redis.disconnect()); };
