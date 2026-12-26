// Priority 3: failure injection against a REAL Redis, with real faults:
//   hang while the client still says "ready"  -> CLIENT PAUSE <ms> WRITE   (commands are accepted but not answered)
//   command rejection                          -> CONFIG SET maxmemory 1     (writes fail with "OOM command not allowed")
//   disconnection                              -> CLIENT KILL TYPE normal
// A private redis-server is started on its own port (CLIENT PAUSE would disturb other test files sharing a Redis).
// Part 1 here is in-process; part 2 (test/redis-failure-processes.test.js) uses separate OS processes.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { after, afterEach, before, describe, it } from 'node:test';
import Redis from 'ioredis';
import { RedisGuard, RedisUnavailableError } from '../src/config/redis.js';
import { registry } from '../src/config/metrics.js';
import { RunAdmission } from '../src/execution/admission.js';
import { SharedCache } from '../src/utils/sharedCache.js';
import { DistributedSlots, SlotLeaseLostError } from '../src/utils/distributedSlots.js';
import { RedisRateStore } from '../src/utils/redisRateStore.js';

const HAVE = spawnSync('redis-server', ['--version']).status === 0;
const PORT = 6394, URL = `redis://127.0.0.1:${PORT}`;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let proc, admin; const clients = [];

const until = async (fn, ms = 5000, step = 25) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await wait(step); } return false; };
// a client + guard with fast, test-sized timings
const mk = async (opts = {}) => {
  const client = new Redis(URL, { maxRetriesPerRequest: 1, enableOfflineQueue: false, retryStrategy: (n) => Math.min(n * 100, 400), lazyConnect: false });
  clients.push(client);
  await until(() => client.status === 'ready');
  const guard = new RedisGuard(client, { commandTimeoutMs: 250, threshold: 2, cooldownMs: 300, maxCooldownMs: 1000, retries: 1, ...opts });
  return { client, guard };
};
const pause = (ms) => admin.client('PAUSE', ms, 'WRITE');       // hangs write commands and scripts; reads (and this admin's reads) still answer
const killConnections = () => admin.client('KILL', 'TYPE', 'normal');
const oom = (on) => admin.config('SET', 'maxmemory', on ? '1' : '0');
const event = async (name) => (await registry.getSingleMetric('judge0_lease_events_total').get()).values.find((v) => v.labels.event === name)?.value ?? 0;
// An admin WRITE only completes once every CLIENT PAUSE is over: use it to wait for the fault to end (a pause that is still active would poison the next test)
const settle = async () => { await admin.set('settle', '1'); await oom(false); };
const slots = async (o = {}) => { const { client, guard } = await mk(o.guard); return { client, guard, s: new DistributedSlots({ redis: client, guard, key: `f:slots:${Math.random()}`, localLimit: 4, globalLimit: 4, leaseMs: 5000, replicaHint: 1, ...o.slots }) }; };

before(async () => {
  if (!HAVE) return;
  proc = spawn('redis-server', ['--port', String(PORT), '--save', '', '--appendonly', 'no'], { stdio: 'ignore' });
  admin = new Redis(URL, { retryStrategy: () => 200 });
  assert.ok(await until(() => admin.status === 'ready', 8000), 'private redis started');
});
afterEach(async () => { if (admin) await settle(); });
after(async () => { try { await oom(false); } catch { /* */ } clients.forEach((c) => c.disconnect()); admin?.disconnect(); proc?.kill('SIGKILL'); });

describe('RedisGuard: a hung or rejecting Redis is detected even though the client says "ready"', { skip: !HAVE }, () => {
  it('command timeout while the client reports ready: bounded wait, then DEGRADED, then instant refusals, then automatic recovery', async () => {
    const { client, guard } = await mk(); const events = [];
    guard.on('degraded', () => events.push('degraded')); guard.on('recovered', () => events.push('recovered'));
    await pause(2200);
    const t0 = Date.now();
    const e1 = await guard.call((c) => c.incr('t1')).catch((e) => e);
    assert.ok(e1 instanceof RedisUnavailableError); assert.equal(e1.reason, 'timeout');
    assert.ok(Date.now() - t0 < 1000, `bounded: ${Date.now() - t0} ms for 1 try + 1 retry at 250 ms each`);
    assert.equal(client.status, 'ready', 'the client itself still believes everything is fine');
    assert.equal(guard.state, 'degraded'); assert.equal(guard.breaker.state, 'open');
    const t1 = Date.now(); const e2 = await guard.call((c) => c.incr('t1')).catch((e) => e);
    assert.equal(e2.reason, 'circuit_open'); assert.ok(Date.now() - t1 < 40, 'with the breaker open nobody waits for a timeout any more');
    assert.ok(await until(() => guard.state === 'up', 6000), 'the background probe closes the breaker once Redis answers again, with no traffic needed');
    assert.deepEqual(events, ['degraded', 'recovered']);
    assert.equal(await guard.call((c) => c.get('nothing')), null);
  });

  it('command rejection (OOM): not retried, counted, breaker opens, and closes again when writes work', async () => {
    const { guard } = await mk();
    await oom(true);
    try {
      const e1 = await guard.call((c) => c.incr('t2')).catch((e) => e);
      assert.equal(e1.reason, 'rejected'); assert.match(e1.cause.message, /OOM/);
      await guard.call((c) => c.incr('t2')).catch(() => {});
      assert.equal(guard.state, 'degraded');
      // PING would still work here; the probe must be a WRITE or the breaker would close while every write still fails
      await wait(700);
      assert.equal(guard.state, 'degraded', 'still degraded while writes are rejected, although Redis answers PING');
    } finally { await oom(false); }
    assert.ok(await until(() => guard.state === 'up', 6000), 'recovers after the rejection stops');
  });

  it('bounded retries: an idempotent command is retried once with the same arguments, a rejection is never retried', async () => {
    const { guard } = await mk({ threshold: 50 });
    let sent = 0; await pause(500);
    const r = await guard.call((c) => { sent++; return c.incr('t3'); }).catch((e) => e);
    assert.equal(r.reason, 'timeout'); assert.equal(sent, 2, '1 try + 1 retry, never more');
    await wait(450);
    await oom(true);
    try { sent = 0; await guard.call((c) => { sent++; return c.incr('t3'); }).catch(() => {}); assert.equal(sent, 1, 'a rejected command is not repeated'); } finally { await oom(false); }
  });
});

describe('rate limiting fails CLOSED after a command timeout (client still "ready")', { skip: !HAVE }, () => {
  it('every request, including the one that suffered the timeout, is judged by the strict per-replica share', async () => {
    const { client, guard } = await mk();
    const store = new RedisRateStore('f3', { guard, replicaHint: 2 }); store.init({ windowMs: 60_000 });
    const LIMIT = 10;                                              // fleet-wide limit; this replica's share is 5
    await pause(2500);
    const hits = []; const t0 = Date.now();
    for (let i = 0; i < 12; i++) hits.push((await store.increment('client-a')).totalHits);
    assert.equal(client.status, 'ready');
    assert.equal(hits[0], 2, 'the request that hit the timeout was counted locally and scaled by 2: it is judged strictly too');
    assert.equal(hits.filter((h) => h <= LIMIT).length, 5, `exactly limit/replicas = 5 requests pass, never more: ${hits}`);
    assert.ok(Date.now() - t0 < 1200, `only the first ${2} requests waited for a timeout (${Date.now() - t0} ms in total)`);
    assert.ok(await until(() => guard.state === 'up', 6000));
    const after = await store.increment('client-a');
    assert.ok(after.totalHits <= 3, `counting resumed in Redis (it saw only the queued, executed hits): ${after.totalHits}`);
    assert.ok((await admin.keys('rl:f3:*')).length === 1, 'the shared counter is back in Redis');
  });

  it('a rejected command (OOM) also falls back to the strict share', async () => {
    const { guard } = await mk();
    const store = new RedisRateStore('f3b', { guard, replicaHint: 3 }); store.init({ windowMs: 60_000 });
    await oom(true);
    try {
      const hits = []; for (let i = 0; i < 9; i++) hits.push((await store.increment('x')).totalHits);
      assert.equal(hits.filter((h) => h <= 9).length, 3, `limit 9 / 3 replicas = 3: ${hits}`);
    } finally { await oom(false); }
  });
});

describe('Run admission under Redis timeouts', { skip: !HAVE }, () => {
  it('requests during a hang are limited to this replica\'s share, and possibly-created permits are cleaned up afterwards', async () => {
    const { client, guard } = await mk({ threshold: 2 });
    const adm = new RunAdmission({ redis: client, guard, config: { globalMax: 4, perUser: 2, localMax: 100, replicaHint: 2, permitMs: 20_000 } });
    assert.equal(adm.cfg.localMax, 2, 'fair share = 4 / 2 replicas');
    await pause(1800);
    const res = await Promise.allSettled(['a', 'b', 'c', 'd', 'e', 'f'].map((u) => adm.acquire(u)));
    const ok = res.filter((r) => r.status === 'fulfilled'), bad = res.filter((r) => r.status === 'rejected');
    assert.ok(ok.length <= 2, `at most the share (2) admitted: ${ok.length}`); assert.ok(ok.length >= 1);
    assert.ok(bad.every((r) => r.reason.status === 503 && r.reason.code === 'SERVICE_BUSY' && r.reason.headers['Retry-After']), 'refusals are well formed');
    ok.forEach((r) => r.value());
    await settle();                                           // wait until the pause is over: only then do the queued scripts run and create the permits
    // the paused acquire scripts executed once the pause ended and created permits nobody will use: they must be released, not wait for the 20 s TTL
    assert.ok(await until(async () => (await admin.zcard('adm:run:global')) === 0, 6000), `leaked permits: ${await admin.zcard('adm:run:global')}`);
  });
});

describe('DistributedSlots lease safety', { skip: !HAVE }, () => {
  it('Redis disconnected while a slot is being acquired: no hang, the strict local share is used, nothing is left behind in Redis', async () => {
    const { client, s, guard } = await slots({ slots: { globalLimit: 4, localLimit: 4 } });
    await killConnections();
    const t0 = Date.now();
    const release = await s.acquire({ maxWaitMs: 2000 });
    assert.ok(Date.now() - t0 < 400, `answered promptly while disconnected (${Date.now() - t0} ms)`);
    assert.equal(release.kind, 'local', 'no global lease can be held without Redis: the strict local share is used');
    assert.equal(release.signal, undefined);
    release(); release();
    assert.equal(s.fallbackActive, 0, 'released exactly once');
    assert.ok(await until(() => client.status === 'ready', 4000));
    const again = await s.acquire(); assert.equal(again.kind, 'global', `back on the shared limit after reconnecting (guard ${guard.state}/${guard.breaker.state} avail=${guard.available} status=${client.status} fb=${s.fallbackActive} leases=${s.leases.size})`); again();
    assert.ok(await until(async () => (await admin.zcard(s.key)) === 0, 3000));
  });

  it('a timed-out acquire that actually executed is retried with the SAME id: one slot, never two', async () => {
    const { s } = await slots({ guard: { threshold: 50 }, slots: { globalLimit: 4 } });
    await pause(400);                                       // attempt 1 times out at 250 ms but executes when the pause ends; the retry carries the same id
    const release = await s.acquire({ maxWaitMs: 3000 });
    assert.equal(release.kind, 'global');
    await wait(500);
    assert.equal(await admin.zcard(s.key), 1, 'exactly one member: the retry did not take a second slot');
    release();
    assert.ok(await until(async () => (await admin.zcard(s.key)) === 0, 3000));
  });

  it('acquire abandoned during a hang does not leak the slot the timed-out command created', async () => {
    const { s } = await slots({ guard: { threshold: 50 }, slots: { globalLimit: 4, leaseMs: 60_000 } });
    await pause(1500);
    await assert.rejects(s.acquire({ maxWaitMs: 300 }), /Timed out/);
    await settle();
    assert.ok(await until(async () => (await admin.zcard(s.key)) === 0, 6000), 'the possibly-created lease is removed once Redis answers (its TTL is 60 s: waiting for it would hide the leak)');
  });

  it('Redis disconnected during lease renewal: a short outage does not lose the lease, renewal resumes after reconnecting', async () => {
    const { client, s } = await slots({ slots: { leaseMs: 3000, renewEveryMs: 100 } });
    const renewedBefore = await event('renewed');
    const release = await s.acquire(); assert.equal(release.kind, 'global');
    await killConnections();
    assert.ok(await until(() => client.status === 'ready', 4000));
    assert.ok(await until(async () => (await event('renewed')) > renewedBefore + 2, 3000), 'renewals continue after the reconnect');
    assert.equal(release.lease.state, 'held'); assert.equal(release.signal.aborted, false);
    release();
  });

  it('renewal returns ZERO (the lease is gone from Redis): the lease is declared lost at once, the work is aborted, nothing is re-created', async () => {
    const { s } = await slots({ slots: { leaseMs: 3000, renewEveryMs: 100 } });
    const zeroBefore = await event('renew_zero');
    const release = await s.acquire(); const id = release.lease.id;
    assert.equal(await admin.zrem(s.key, id), 1, 'another actor (eviction, manual cleanup, expiry) removed our lease');
    assert.ok(await until(() => release.signal.aborted, 2000), 'abort signal fired');
    assert.ok(release.signal.reason instanceof SlotLeaseLostError); assert.equal(release.signal.reason.reason, 'not_found_in_redis');
    assert.equal(release.lease.state, 'lost');
    assert.equal((await event('renew_zero')) - zeroBefore, 1);
    await wait(400);
    assert.equal(await admin.zcard(s.key), 0, 'a lost lease is NOT silently re-created');
    release(); release(); release();
    assert.equal(s.leases.size, 0); assert.equal(s.local.active, 0, 'local capacity freed exactly once');
  });

  it('lease expires during execution (renewals time out): the running work is aborted at the expiry instant, not left running', async () => {
    const { s } = await slots({ guard: { threshold: 100 }, slots: { leaseMs: 900, renewEveryMs: 300 } });
    const release = await s.acquire(); const t0 = Date.now();
    const work = new Promise((resolve, reject) => { release.signal.addEventListener('abort', () => reject(release.signal.reason), { once: true }); setTimeout(() => resolve('finished silently'), 6000); });
    await pause(4000);                                       // renewals can neither be sent nor answered
    const err = await work.catch((e) => e);
    const took = Date.now() - t0;
    assert.ok(err instanceof SlotLeaseLostError, `got: ${err}`); assert.equal(err.reason, 'expired_unrenewed');
    assert.ok(took >= 600 && took <= 1100, `aborted when the lease stopped being trustworthy (${took} ms; lease 900 ms - 150 ms safety)`);
    assert.equal(release.lease.state, 'lost');
    release();
    await wait(4200);                                        // the queued renewals now run: they must find nothing and create nothing
    assert.equal(await admin.zcard(s.key), 0);
  });

  it('Redis recovery: leases that survived an outage are renewed immediately, new acquires use the shared limit again', async () => {
    const { guard, s } = await slots({ guard: { threshold: 2 }, slots: { leaseMs: 8000, renewEveryMs: 400 } });
    const release = await s.acquire(); assert.equal(release.kind, 'global');
    const renewedBefore = await event('renewed');
    await pause(1500);
    assert.ok(await until(() => guard.state === 'degraded', 3000));
    const during = await s.acquire(); assert.equal(during.kind, 'local', 'strict local share while degraded'); during();
    assert.ok(await until(() => guard.state === 'up', 6000), 'recovered');
    assert.ok(await until(async () => (await event('renewed')) > renewedBefore, 2000), 'recovery triggers an immediate renewal');
    assert.equal(release.lease.state, 'held'); assert.equal(release.signal.aborted, false);
    const after = await s.acquire(); assert.equal(after.kind, 'global'); after(); release();
    assert.ok(await until(async () => (await admin.zcard(s.key)) === 0, 3000));
  });

  it('fair share: a process never holds more than global/replicas leases, so fallback permits plus leases cannot exceed the global limit', async () => {
    const { s } = await slots({ slots: { globalLimit: 6, localLimit: 6, replicaHint: 3 } });
    assert.equal(s.localLimit, 2); assert.equal(s.fallbackLimit, 2);
    const held = await Promise.all([s.acquire(), s.acquire()]);
    await assert.rejects(s.acquire({ maxWaitMs: 150 }), /Timed out/);
    held.forEach((r) => r());
  });
});

describe('shared cache during a Redis hang', { skip: !HAVE }, () => {
  it('keeps answering from the loader, pays the timeout only until the breaker opens, and shares the cache again after recovery', async () => {
    const { guard } = await mk({ retries: 0 });
    const cache = new SharedCache({ namespace: 'f-cache', ttlMs: 5000, guard });
    let loads = 0; const loader = async () => { loads++; return { n: loads }; };
    await pause(2000);
    const times = [];
    for (let i = 0; i < 6; i++) { const t0 = Date.now(); const v = await cache.wrap(`k${i}`, loader); times.push(Date.now() - t0); assert.ok(v.n >= 1, 'a correct value is always returned'); }
    assert.ok(times.slice(2).every((t) => t < 60), `after the breaker opened nobody waits: ${times}`);
    assert.equal(loads, 6);
    await settle();
    assert.ok(await until(() => guard.state === 'up', 6000));
    await cache.wrap('shared', loader); assert.ok(await until(async () => (await admin.get('cache:f-cache:shared')) !== null, 2000), 'cached in Redis again');
  });
});
