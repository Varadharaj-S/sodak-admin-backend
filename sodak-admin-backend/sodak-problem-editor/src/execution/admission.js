import { admissionRejected, runInflight, runInflightLimit } from '../config/metrics.js';
import { env } from '../config/env.js';
import { guardFor, redis as sharedRedis } from '../config/redis.js';
import { tooMany, unavailable } from '../utils/errors.js';
import crypto from 'node:crypto';
import { redisNow } from '../utils/distributedSlots.js';

// Admission control for interactive Run requests, coordinated across ALL API replicas through Redis.
//
// Three limits, all enforced:
//   1. per process  (RUN_MAX_INFLIGHT, RUN_MAX_PER_USER)   - checked first, synchronously (no await), so concurrent requests in one
//                                                             process can never overshoot it
//   2. cluster-wide (RUN_GLOBAL_MAX_INFLIGHT)              - one atomic Redis script: purge expired permits, check the global and
//                                                             the per-user count, add the permit. The per-user limit is therefore
//                                                             also cluster-wide: a candidate cannot multiply it by hitting different replicas.
//   3. Redis failure                                       - never fails open. If the Redis step does not succeed for ANY reason
//                                                             (unreachable, breaker open, command timeout while the client says "ready",
//                                                             rejected command) the request is judged by this replica's STRICTER share:
//                                                             1/REPLICA_COUNT_HINT of the global budget.
//
// A permit is a sorted-set member scored with its expiry time (Redis clock). A replica that crashes cannot release its permits,
// but they expire by themselves after RUN_PERMIT_SECONDS, so capacity can never leak permanently.
//
// IDEMPOTENT ACQUIRE: the script first checks whether the permit id already exists; if so it only refreshes it and reports success.
// The one bounded retry after a timeout reuses the same id, so "the first attempt actually executed but its reply was lost" can
// never take two permits. When even the retry fails, the possibly-created permit is released as soon as Redis answers again (and
// expires by itself otherwise).
const ACQUIRE = `
local t = redis.call('TIME'); local now = t[1] * 1000 + math.floor(t[2] / 1000)
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now)
redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', now)
local exp = now + tonumber(ARGV[2])
if redis.call('ZSCORE', KEYS[1], ARGV[1]) then
  redis.call('ZADD', KEYS[1], exp, ARGV[1]); redis.call('ZADD', KEYS[2], exp, ARGV[1]); return 0
end
if redis.call('ZCARD', KEYS[1]) >= tonumber(ARGV[3]) then return 1 end
if redis.call('ZCARD', KEYS[2]) >= tonumber(ARGV[4]) then return 2 end
redis.call('ZADD', KEYS[1], exp, ARGV[1]); redis.call('PEXPIRE', KEYS[1], ARGV[2])
redis.call('ZADD', KEYS[2], exp, ARGV[1]); redis.call('PEXPIRE', KEYS[2], ARGV[2])
return 0`;
const RELEASE = `redis.call('ZREM', KEYS[1], ARGV[1]); redis.call('ZREM', KEYS[2], ARGV[1]); return 1`;

export const RUN_GLOBAL_KEY = 'adm:run:global';
export const runUserKey = (userId) => `adm:run:user:${userId}`;

export class RunAdmission {
  inflight = 0;
  perUser = new Map();

  constructor({ redis = sharedRedis, guard, config = {} } = {}) {
    this.redis = redis;
    this.guard = guard ?? guardFor(redis);
    this.cfg = {
      localMax: env.runMaxInflight, perUser: env.runMaxPerUser, globalMax: env.runGlobalMaxInflight,
      permitMs: env.runPermitSeconds * 1000, replicaHint: env.replicaHint, ...config,
    };
    // FAIR SHARE (see DistributedSlots): a replica never admits more than global/replicas Runs at once, so the strict limit used when the
    // Redis step does not succeed equals what it may already hold, and the fleet total cannot exceed the global limit at the moment of transition.
    this.cfg.localMax = Math.max(1, Math.min(this.cfg.localMax, Math.floor(this.cfg.globalMax / this.cfg.replicaHint)));
    // Strict limits used whenever the Redis step does not succeed: this replica's share of the global budget.
    this.cfg.fallbackMax = this.cfg.localMax;
    this.cfg.fallbackPerUser = Math.max(1, Math.floor(this.cfg.perUser / this.cfg.replicaHint));
    if (redis && !redis.runAdmAcquire) {
      redis.defineCommand('runAdmAcquire', { numberOfKeys: 2, lua: ACQUIRE });
      redis.defineCommand('runAdmRelease', { numberOfKeys: 2, lua: RELEASE });
    }
  }

  // May the shared (Redis) step be attempted right now? false = breaker open / disconnected: strict local limits straight away.
  get redisUsable() { return Boolean(this.guard?.available); }

  #localCheck(userId, max, perUser) {
    if (this.inflight >= max) { admissionRejected.inc({ reason: 'capacity' }); throw unavailable('Execution capacity is busy. Please retry in a few seconds.', 3); }
    if ((this.perUser.get(userId) ?? 0) >= perUser) { admissionRejected.inc({ reason: 'per_user' }); throw tooMany('RUN_IN_PROGRESS', 'You already have runs in progress. Wait for them to finish.', 1); }
  }
  #take(userId) { this.inflight++; this.perUser.set(userId, (this.perUser.get(userId) ?? 0) + 1); }
  #give(userId) {
    this.inflight--;
    const left = (this.perUser.get(userId) ?? 1) - 1;
    if (left > 0) this.perUser.set(userId, left); else this.perUser.delete(userId);
  }
  #releaseRemote(userId, id) {
    const send = (c) => c.runAdmRelease(RUN_GLOBAL_KEY, runUserKey(userId), id);
    this.guard.call(send, { retries: 0 }).catch(() => this.guard.defer(send, this.cfg.permitMs));   // else retried on recovery, else it expires
  }

  // Resolves to release(). Throws 503 SERVICE_BUSY (capacity) or 429 RUN_IN_PROGRESS (per candidate).
  async acquire(userId) {
    const useRedis = this.redisUsable;
    // 1) per-process limit, synchronous: check and increment are one step in Node's single-threaded event loop
    this.#localCheck(userId, useRedis ? this.cfg.localMax : this.cfg.fallbackMax, useRedis ? this.cfg.perUser : this.cfg.fallbackPerUser);
    this.#take(userId);
    let permit = null;

    // 2) cluster-wide limit
    if (useRedis) {
      const id = `${process.pid}-${crypto.randomUUID()}`;
      let verdict;
      try {
        verdict = await this.guard.call((c) => c.runAdmAcquire(RUN_GLOBAL_KEY, runUserKey(userId), id, this.cfg.permitMs, this.cfg.globalMax, this.cfg.perUser), { label: 'run-admission' });
      } catch {
        // The Redis step did not succeed: the permit MAY exist server-side (reply lost). Clean it up when possible, and judge this
        // request by the strict local share. This request is already counted in inflight.
        this.#releaseRemote(userId, id);
        if (this.inflight > this.cfg.fallbackMax || (this.perUser.get(userId) ?? 0) > this.cfg.fallbackPerUser) {
          this.#give(userId); admissionRejected.inc({ reason: 'degraded' });
          throw unavailable('Execution capacity is limited right now. Please retry in a few seconds.', 3);
        }
        verdict = null;
      }
      if (verdict === 1) { this.#give(userId); admissionRejected.inc({ reason: 'capacity' }); throw unavailable('Execution capacity is busy. Please retry in a few seconds.', 3); }
      if (verdict === 2) { this.#give(userId); admissionRejected.inc({ reason: 'per_user' }); throw tooMany('RUN_IN_PROGRESS', 'You already have runs in progress. Wait for them to finish.', 1); }
      if (verdict === 0) permit = id;
    }

    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#give(userId);
      if (permit) this.#releaseRemote(userId, permit);
    };
  }

  // Live numbers for /metrics (global = what Redis currently holds).
  async globalInflight() {
    try { return await this.guard.call(async (c) => c.zcount(RUN_GLOBAL_KEY, await redisNow(c), '+inf'), { retries: 0 }); } catch { return null; }
  }
}
export const runAdmission = new RunAdmission();

runInflight.collect = async function collect() {
  this.set({ scope: 'local' }, runAdmission.inflight);
  const g = runAdmission.guard ? await runAdmission.globalInflight() : null;
  if (g != null) this.set({ scope: 'global' }, g);
};
runInflightLimit.collect = function collect() {
  const usable = runAdmission.redisUsable;
  this.set({ scope: 'local' }, usable ? runAdmission.cfg.localMax : runAdmission.cfg.fallbackMax);
  this.set({ scope: 'global' }, runAdmission.cfg.globalMax);
};
