import crypto from 'node:crypto';
import { guardFor } from '../config/redis.js';
import { leaseEventsTotal, leasesHeld } from '../config/metrics.js';
import { QueueTimeoutError, Semaphore } from './semaphore.js';

// Execution slots shared by every API and worker replica, so Judge0 sees a bounded number of concurrent batches no matter how
// many replicas exist (a per-process semaphore alone allows replicas x limit).
//
// Layers, outermost first:
//   1. a per-process Semaphore (localLimit): orders this process's waiters by priority, then first come first served, and stops
//      one process from taking all the cluster's capacity;
//   2. a Redis LEASE (globalLimit): one atomic script purges expired leases, counts, and adds ours. A Run (priority > 0)
//      may only use globalLimit - submissionReserve slots, so interactive Runs can never starve official submissions;
//   3. Redis not usable (unreachable, breaker open, command timeouts, rejected commands): never unbounded. This process takes a
//      STRICTER local share (fallbackLimit = its 1/replicaHint share of the global limit) until Redis returns. Leases this process
//      still holds count against that share.
//
// LEASE LIFECYCLE (every transition is counted in judge0_lease_events_total):
//   acquired -> renewed (every leaseMs/3) ... -> released                         normal
//                      \-> renew_failed (Redis timeout/disconnect/rejection)  the lease is only trusted until `validUntil`, which is
//                                                                              computed from when the LAST SUCCESSFUL renewal was SENT
//                      \-> renew_zero   Redis answers "no such lease" (it expired or was evicted: ownership is gone)  -> lost
//                      \-> expired      validUntil passed without a successful renewal (exact timer, not the next tick)  -> lost
// A lease that is lost aborts lease.signal with SlotLeaseLostError at that instant. Callers (the Judge0 adapter) pass the signal to
// their work, so a batch NEVER keeps running on a capacity reservation the cluster no longer counts. (Judge0 itself may finish the
// batch it already received; that work cannot be recalled, which is why the safety margin below exists.)
//
// IDEMPOTENCE: one permit id per acquire() call, reused by every retry, and the acquire script returns success without counting
// again when the id already exists, so a retry after a lost reply cannot take two slots. release() may be called any number of times.
const ACQUIRE = `
local t = redis.call('TIME'); local now = t[1] * 1000 + math.floor(t[2] / 1000)
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now)
if redis.call('ZSCORE', KEYS[1], ARGV[1]) then
  redis.call('ZADD', KEYS[1], now + tonumber(ARGV[2]), ARGV[1]); redis.call('PEXPIRE', KEYS[1], ARGV[2])
  return {1, redis.call('ZCARD', KEYS[1])}
end
local n = redis.call('ZCARD', KEYS[1])
if n >= tonumber(ARGV[3]) then return {0, n} end
redis.call('ZADD', KEYS[1], now + tonumber(ARGV[2]), ARGV[1]); redis.call('PEXPIRE', KEYS[1], ARGV[2])
return {1, n + 1}`;
// Renew ONLY an existing lease. Returns 0 when it is gone: it must never be silently re-created (that would hide a lost reservation
// and could exceed the global limit).
const RENEW = `
local t = redis.call('TIME'); local now = t[1] * 1000 + math.floor(t[2] / 1000)
if redis.call('ZSCORE', KEYS[1], ARGV[1]) then redis.call('ZADD', KEYS[1], now + tonumber(ARGV[2]), ARGV[1]); redis.call('PEXPIRE', KEYS[1], ARGV[2]); return 1 end
return 0`;

export const SLOTS_KEY = 'exec:judge0:slots';
// Lease scores are Redis-clock milliseconds, so "now" must come from Redis too (the app hosts' clocks may differ).
export const redisNow = async (redis) => { const [s, us] = await redis.time(); return Number(s) * 1000 + Math.floor(Number(us) / 1000); };

export class SlotLeaseLostError extends Error {
  constructor(reason) { super(`Judge0 capacity reservation lost (${reason})`); this.name = 'SlotLeaseLostError'; this.code = 'LEASE_LOST'; this.reason = reason; }
}

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  const t = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); reject(signal.reason); }, { once: true });
});
const ev = (event) => leaseEventsTotal.inc({ event });

// One cluster-wide capacity reservation held by this process.
export class Lease {
  state = 'held';            // held | lost | released
  lostReason = null;
  renewFailures = 0;
  constructor(id, validUntil) { this.id = id; this.validUntil = validUntil; this.ctrl = new AbortController(); this.acquiredAt = Date.now(); }
  get signal() { return this.ctrl.signal; }
}

export class DistributedSlots {
  constructor({ redis, guard, key = SLOTS_KEY, localLimit, globalLimit, submissionReserve = 0, leaseMs = 60_000, replicaHint = 1, onWait, renewEveryMs } = {}) {
    this.redis = redis; this.guard = guard ?? guardFor(redis);
    this.key = key; this.globalLimit = globalLimit; this.submissionReserve = submissionReserve; this.leaseMs = leaseMs;
    // How long before the Redis-side expiry we stop trusting a lease: covers clock-free network delay between "sent" and "applied".
    this.safetyMs = Math.min(5_000, Math.max(50, Math.floor(leaseMs / 6)));
    this.renewEveryMs = renewEveryMs ?? Math.max(50, Math.floor(leaseMs / 3));
    // FAIR SHARE: a process never runs more than global/replicas batches at once, even while Redis is healthy. Then the strict local
    // share used during a Redis failure equals what the process may already hold, so (leases held + fallback permits) summed over
    // all replicas can never exceed the global limit, not even in the moment of transition. At the default sizing (16 / 4 replicas = 4)
    // this equals JUDGE0_MAX_PARALLEL_BATCHES and costs nothing. (A share below 1 is rounded up to 1: keep globalLimit >= replicas.)
    this.share = Math.max(1, Math.floor(globalLimit / replicaHint));
    this.localLimit = Math.min(localLimit, this.share);
    this.local = new Semaphore(this.localLimit);
    this.fallbackLimit = this.localLimit;
    this.fallbackActive = 0;
    this.leases = new Set();
    this.onWait = onWait;
    if (redis && !redis.slotAcquire) {
      redis.defineCommand('slotAcquire', { numberOfKeys: 1, lua: ACQUIRE });
      redis.defineCommand('slotRenew', { numberOfKeys: 1, lua: RENEW });
    }
    this.guard?.on('degraded', () => ev('redis_down'));
    this.guard?.on('recovered', () => { ev('redis_recovered'); this.#renewAll(); });   // do not wait for the next tick: find out NOW what survived
  }

  get queued() { return this.local.queued; }
  get active() { return this.local.active; }
  get heldGlobal() { return this.leases.size; }
  get redisUsable() { return Boolean(this.guard?.available); }

  // Resolves to release(). release.signal aborts (SlotLeaseLostError) if the global reservation is lost; release.kind is 'global' | 'local'.
  // Rejects with QueueTimeoutError after maxWaitMs, or with signal.reason when aborted.
  async acquire({ priority = 0, maxWaitMs = 0, signal } = {}) {
    const started = Date.now();
    const deadline = maxWaitMs > 0 ? started + maxWaitMs : Infinity;
    const releaseLocal = await this.local.acquire({ priority, maxWaitMs, signal });
    try {
      const permit = await this.#acquireShared(priority, deadline, signal);
      this.onWait?.(priority, (Date.now() - started) / 1000, 'acquired');
      let released = false;
      const release = () => {
        if (released) return; released = true;       // idempotent: safe from finally blocks, error paths and timers alike
        permit.release();
        releaseLocal();
      };
      release.signal = permit.signal; release.kind = permit.kind; release.lease = permit.lease ?? null;
      return release;
    } catch (err) {
      releaseLocal();
      this.onWait?.(priority, (Date.now() - started) / 1000, err instanceof QueueTimeoutError ? 'timeout' : 'aborted');
      throw err;
    }
  }

  // task receives the lease's abort signal (undefined for a local fallback permit).
  async run(task, opts) {
    const release = await this.acquire(opts);
    try { return await task(release.signal); } finally { release(); }
  }

  async #acquireShared(priority, deadline, signal) {
    const id = `${process.pid}-${crypto.randomUUID()}`;       // ONE id for every attempt of this acquire(): retries cannot take a second slot
    let maybeCreated = false;                                  // a timed-out attempt may have succeeded server-side
    try {
      for (let attempt = 0; ; attempt++) {
        signal?.throwIfAborted();
        if (this.guard) {
          const limit = priority > 0 ? Math.max(1, this.globalLimit - this.submissionReserve) : this.globalLimit;
          const sentAt = Date.now();
          try {
            const [ok] = await this.guard.call((c) => c.slotAcquire(this.key, id, this.leaseMs, limit), { label: 'slot-acquire' });
            maybeCreated = false;                               // a definite answer: the idempotent script would have said "1" had our id existed
            if (ok === 1) return this.#newGlobalLease(id, sentAt);
          } catch (e) {
            // A command that was never SENT (breaker open, not connected) cannot have created anything; one that was sent and got
            // no answer (timeout, dropped connection) may have.
            maybeCreated = maybeCreated || !['circuit_open', 'disconnected', 'not_configured'].includes(e?.reason);
            /* fall through to the strict local path below */
          }
        }
        if (!this.redisUsable && this.fallbackActive + this.leases.size < this.fallbackLimit) {
          if (maybeCreated) this.#releaseRemote(id);           // do not leave a possibly-created slot behind while we run on the local share
          maybeCreated = false;
          this.fallbackActive++; ev('fallback_acquired');
          let done = false;
          return { kind: 'local', signal: undefined, release: () => { if (!done) { done = true; this.fallbackActive--; } } };
        }
        if (Date.now() >= deadline) throw new QueueTimeoutError();
        await sleep(Math.min(40 + attempt * 10, 150) + Math.random() * 40, signal);
      }
    } catch (err) {
      if (maybeCreated) this.#releaseRemote(id);               // waiting was abandoned while a timed-out attempt may have created the lease
      throw err;
    }
  }

  #releaseRemote(id) {
    const send = (c) => c.zrem(this.key, id);
    this.guard?.call(send, { retries: 0 }).catch(() => { ev('release_deferred'); this.guard.defer(send, this.leaseMs); });   // else the lease just expires
  }

  #newGlobalLease(id, sentAt) {
    const lease = new Lease(id, sentAt + this.leaseMs - this.safetyMs);
    this.leases.add(lease); leasesHeld.set(this.leases.size); ev('acquired');
    this.#armExpiry(lease);
    this.#ensureRenewer();
    return {
      kind: 'global', lease, signal: lease.signal,
      release: () => {
        if (lease.state === 'released') return;
        lease.state = 'released';
        clearTimeout(lease.expiryTimer);
        this.leases.delete(lease); leasesHeld.set(this.leases.size); ev('released');
        this.#releaseRemote(lease.id);                         // also after a loss: removing a missing member is harmless
      },
    };
  }

  // Exact expiry: the lease is declared lost the moment validUntil passes without a successful renewal, not at the next tick.
  #armExpiry(lease) {
    clearTimeout(lease.expiryTimer);
    lease.expiryTimer = setTimeout(() => this.#lose(lease, 'expired_unrenewed', 'expired'), Math.max(0, lease.validUntil - Date.now()));
    lease.expiryTimer.unref?.();
  }

  #lose(lease, reason, eventName) {
    if (lease.state !== 'held') return;
    lease.state = 'lost'; lease.lostReason = reason; clearTimeout(lease.expiryTimer);
    ev(eventName); ev('lost');
    lease.ctrl.abort(new SlotLeaseLostError(reason));          // the work holding this reservation stops now
  }

  #ensureRenewer() {
    if (this.renewer) return;
    this.renewer = setInterval(() => { if (!this.leases.size) { clearInterval(this.renewer); this.renewer = null; return; } this.#renewAll(); }, this.renewEveryMs);
    this.renewer.unref?.();
  }

  #renewAll() { for (const lease of [...this.leases]) this.#renew(lease); }

  async #renew(lease) {
    if (lease.state !== 'held' || lease.renewing) return;
    lease.renewing = true;
    const sentAt = Date.now();
    try {
      const r = await this.guard.call((c) => c.slotRenew(this.key, lease.id, this.leaseMs), { label: 'slot-renew' });
      if (lease.state !== 'held') return;
      if (r === 1) { lease.renewFailures = 0; lease.validUntil = sentAt + this.leaseMs - this.safetyMs; this.#armExpiry(lease); ev('renewed'); }
      else this.#lose(lease, 'not_found_in_redis', 'renew_zero');      // ownership is gone: stop, never re-create silently
    } catch {
      lease.renewFailures++; ev('renew_failed');                       // validUntil is NOT extended: the exact expiry timer decides
    } finally { lease.renewing = false; }
  }

  // Slots held across the whole cluster right now (null when Redis is not usable).
  async globalInUse() {
    if (!this.guard) return null;
    try { return await this.guard.call(async (c) => c.zcount(this.key, await redisNow(c), '+inf'), { retries: 0 }); } catch { return null; }
  }

  close() { clearInterval(this.renewer); this.renewer = null; for (const l of this.leases) clearTimeout(l.expiryTimer); }
}
