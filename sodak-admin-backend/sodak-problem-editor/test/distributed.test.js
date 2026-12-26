// Requirements 1, 2, 9, 10: Run admission and Judge0 execution capacity are coordinated across SEPARATE PROCESSES through Redis.
// Needs a real Redis (TEST_REDIS_URL) and the Judge0 mock; the replicas are real child processes, not objects in this process.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { after, before, describe, it } from 'node:test';
import Redis from 'ioredis';

const REDIS = process.env.TEST_REDIS_URL || '';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let r, mock, mockUrl;
const connect = async () => { const c = new Redis(REDIS); while (c.status !== 'ready') await wait(10); return c; }; // a replica only uses Redis once connected (until then it enforces its strict local limit)
const J = async (path) => (await fetch(mockUrl + path, { method: path === '/__reset' ? 'POST' : 'GET', headers: { 'x-auth-token': 'test-token' } })).json();

// Runs `count` replica processes with the same script and env; resolves to their JSON reports. `sample()` runs while they work.
async function replicas(script, count, env, sample) {
  const startAt = Date.now() + 1500;
  const kids = Array.from({ length: count }, (_, i) => new Promise((resolve, reject) => {
    const p = spawn('node', [script], { env: { ...process.env, ...env, REPLICA: `r${i}`, START_AT: String(startAt), LOG_LEVEL: 'silent', PGLITE_DIR: 'memory://' }, stdio: ['ignore', 'pipe', 'inherit'] });
    let out = ''; p.stdout.on('data', (d) => { out += d; });
    p.on('close', (code) => (code === 0 ? resolve(JSON.parse(out.trim().split('\n').at(-1))) : reject(new Error(`${script} exited ${code}: ${out}`))));
  }));
  const sampling = sample ? (async () => { const seen = []; const end = Date.now() + 60_000; let done = false; Promise.all(kids).finally(() => { done = true; }); while (!done && Date.now() < end) { seen.push(await sample()); await wait(4); } return seen; })() : null;
  const reports = await Promise.all(kids);
  return { reports, samples: sampling ? await sampling : [] };
}

before(async () => {
  if (!REDIS) return;
  r = new Redis(REDIS);
  mock = spawn('node', ['test-support/mock-judge0.mjs', '0', 'test-token'], { stdio: ['ignore', 'pipe', 'inherit'] });
  mockUrl = `http://127.0.0.1:${await new Promise((res) => mock.stdout.once('data', (d) => res(String(d).match(/PORT=(\d+)/)[1])))}`;
});
after(async () => { mock?.kill(); await r?.quit(); });

describe('distributed Run admission (separate processes, real Redis)', { skip: !REDIS }, () => {
  const base = { REDIS_URL: REDIS, RUN_MAX_INFLIGHT: '1000', RUN_MAX_PER_USER: '2', RUN_GLOBAL_MAX_INFLIGHT: '10', HOLD_MS: '60', ATTEMPTS: '80', USERS: 'distinct' };

  it('never lets 4 replicas hold more than the GLOBAL limit at once, while still admitting work', async () => {
    await r.flushall();
    const { reports, samples } = await replicas('test-support/replica-admission.mjs', 4, base, () => r.zcard('adm:run:global'));
    const granted = reports.reduce((n, x) => n + x.granted, 0), busy = reports.reduce((n, x) => n + x.busy, 0);
    const peak = Math.max(...samples);
    assert.ok(reports.every((x) => !x.other), JSON.stringify(reports));
    assert.equal(granted + busy, 4 * 80, 'every attempt got a definite answer');
    assert.ok(peak <= 10, `Redis held ${peak} permits at once, limit is 10`);
    assert.ok(peak >= 8, `the test must actually reach the limit (peak ${peak})`);
    assert.ok(busy > 0, 'with 320 attempts against 10 slots some must be refused');
    assert.ok(granted > 40, `admission must still make progress (granted ${granted})`);
    assert.equal(await r.zcard('adm:run:global'), 0, 'every permit was released');
    console.log(`      4 replicas x 80 attempts: peak ${peak}/10 held, ${granted} admitted, ${busy} refused`);
  });

  it('enforces the per-candidate limit across replicas: one candidate cannot multiply it by reaching different servers', async () => {
    await r.flushall();
    const { reports, samples } = await replicas('test-support/replica-admission.mjs', 3, { ...base, USERS: 'same', ATTEMPTS: '30', HOLD_MS: '120', SPREAD_MS: '600' }, () => r.zcard('adm:run:user:shared-user'));
    assert.ok(Math.max(...samples) <= 2, `one candidate held ${Math.max(...samples)} permits at once, limit is 2`);
    assert.ok(reports.reduce((n, x) => n + x.perUser, 0) > 0, 'extra attempts were refused with RUN_IN_PROGRESS');
    assert.ok(reports.reduce((n, x) => n + x.granted, 0) > 0);
  });

  it('frees the permits of a replica that crashed (they expire by themselves)', async () => {
    await r.flushall();
    const { RunAdmission } = await import('../src/execution/admission.js');
    const crashed = new RunAdmission({ redis: await connect(), config: { globalMax: 3, perUser: 5, localMax: 100, permitMs: 600 } });
    for (let i = 0; i < 3; i++) await crashed.acquire(`ghost${i}`); // never released: the replica "dies" here
    const survivor = new RunAdmission({ redis: await connect(), config: { globalMax: 3, perUser: 5, localMax: 100, permitMs: 600 } });
    await assert.rejects(survivor.acquire('alive'), (e) => e.status === 503, 'capacity is full while the ghosts hold it');
    await wait(900);
    const release = await survivor.acquire('alive');
    release();
    crashed.redis.disconnect(); survivor.redis.disconnect();
  });

  it('release is idempotent and a double release cannot free someone else\'s permit', async () => {
    await r.flushall();
    const { RunAdmission } = await import('../src/execution/admission.js');
    const a = new RunAdmission({ redis: await connect(), config: { globalMax: 2, perUser: 5, localMax: 100 } });
    const rel1 = await a.acquire('u1'); const rel2 = await a.acquire('u2');
    rel1(); rel1(); rel1();
    await wait(80);
    assert.equal(await r.zcard('adm:run:global'), 1, 'u2 still holds its permit');
    await assert.doesNotReject(a.acquire('u3'));
    await assert.rejects(a.acquire('u4'), (e) => e.status === 503);
    rel2(); a.redis.disconnect();
  });
});

describe('Judge0 capacity across API and worker replicas (separate processes, real Redis, mock Judge0)', { skip: !REDIS }, () => {
  const run = (env) => replicas('test-support/replica-judge0.mjs', 3, { JUDGE0_URL: '', JUDGE0_AUTH_TOKEN: 'test-token', BATCHES: '10', DELAY_MS: '300', ...env });

  it('WITHOUT coordination (no Redis) three replicas overrun the Judge0 limit: this is the gap that was fixed', async () => {
    await J('/__reset');
    const { reports } = await run({ JUDGE0_URL: mockUrl, REDIS_URL: '', JUDGE0_MAX_PARALLEL_BATCHES: '4', JUDGE0_GLOBAL_MAX_BATCHES: '4' });
    const peak = (await J('/__stats')).peakInflightBatches;
    assert.ok(reports.every((x) => x.tally.OK === 10), JSON.stringify(reports));
    assert.ok(peak > 4, `uncoordinated peak was ${peak}: three replicas x 4 should exceed the intended 4`);
    console.log(`      uncoordinated: Judge0 saw ${peak} concurrent batches (intended limit 4)`);
  });

  it('WITH Redis coordination Judge0 never sees more than JUDGE0_GLOBAL_MAX_BATCHES concurrent batches, and every batch still completes', async () => {
    await r.flushall(); await J('/__reset');
    const { reports } = await run({ JUDGE0_URL: mockUrl, REDIS_URL: REDIS, JUDGE0_MAX_PARALLEL_BATCHES: '4', JUDGE0_GLOBAL_MAX_BATCHES: '4', JUDGE0_SUBMISSION_RESERVED_BATCHES: '0' });
    const s = await J('/__stats');
    assert.ok(reports.every((x) => x.tally.OK === 10), `all 30 batches must complete: ${JSON.stringify(reports)}`);
    assert.equal(s.batches, 30);
    assert.ok(s.peakInflightBatches <= 4, `Judge0 saw ${s.peakInflightBatches} concurrent batches, limit is 4`);
    assert.ok(s.peakInflightBatches >= 3, `the limit must actually be reached (peak ${s.peakInflightBatches})`);
    assert.equal(await r.zcard('exec:judge0:slots'), 0, 'every slot was released');
    console.log(`      coordinated: Judge0 saw at most ${s.peakInflightBatches} concurrent batches (limit 4), 30/30 completed`);
  });

  it('Runs cannot take the capacity reserved for official submissions', async () => {
    await r.flushall(); await J('/__reset');
    // global 4, 2 reserved: interactive Runs may use at most 2 slots cluster-wide even though nothing else is running
    const { reports } = await run({ JUDGE0_URL: mockUrl, REDIS_URL: REDIS, JUDGE0_MAX_PARALLEL_BATCHES: '4', JUDGE0_GLOBAL_MAX_BATCHES: '4', JUDGE0_SUBMISSION_RESERVED_BATCHES: '2', PRIORITY: '1', BATCHES: '6' });
    const s = await J('/__stats');
    assert.ok(reports.every((x) => x.tally.OK === 6), JSON.stringify(reports));
    assert.ok(s.peakInflightBatches <= 2, `Runs used ${s.peakInflightBatches} slots, only 2 are open to them`);
  });

  it('a Run that cannot get a slot in time is refused (503), not left hanging', async () => {
    await r.flushall(); await J('/__reset');
    const { reports } = await run({ JUDGE0_URL: mockUrl, REDIS_URL: REDIS, JUDGE0_MAX_PARALLEL_BATCHES: '4', JUDGE0_GLOBAL_MAX_BATCHES: '2', JUDGE0_SUBMISSION_RESERVED_BATCHES: '0', PRIORITY: '1', BATCHES: '4', DELAY_MS: '1200', MAX_WAIT_MS: '400' });
    const tally = reports.reduce((m, x) => { for (const [k, v] of Object.entries(x.tally)) m[k] = (m[k] || 0) + v; return m; }, {});
    assert.ok(tally.SERVICE_BUSY > 0, `some Runs must be refused: ${JSON.stringify(tally)}`);
    assert.ok(tally.OK > 0, `and some must run: ${JSON.stringify(tally)}`);
    assert.equal((await J('/__stats')).peakInflightBatches <= 2, true);
  });

  it('a replica that dies holding slots does not leak capacity forever (leases expire)', async () => {
    await r.flushall();
    const { DistributedSlots } = await import('../src/utils/distributedSlots.js');
    const mk = async () => new DistributedSlots({ redis: await connect(), localLimit: 4, globalLimit: 2, leaseMs: 500 });
    const dead = await mk(); await dead.acquire(); await dead.acquire(); // never released, never renewed once we stop the timers
    dead.redis.disconnect();                                      // the replica is gone: its renewal timers cannot reach Redis
    const alive = await mk();
    await assert.rejects(alive.acquire({ maxWaitMs: 200 }), /Timed out/);
    await wait(900);
    const release = await alive.acquire({ maxWaitMs: 500 });
    release(); alive.redis.disconnect();
  });
});
