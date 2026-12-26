// Priority 3, part 2: failure injection with SEPARATE OS PROCESSES (replicas with their own event loop, Redis connection and breaker).
// A private Redis is started; faults are real (CLIENT PAUSE WRITE = hang while "ready", CLIENT KILL = disconnect storm, kill -9 = crashed worker).
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { after, afterEach, before, describe, it } from 'node:test';
import Redis from 'ioredis';

const HAVE = spawnSync('redis-server', ['--version']).status === 0;
const PG = process.env.TEST_DATABASE_URL || '';
const PORT = 6395, URL = `redis://127.0.0.1:${PORT}`;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 8000, step = 50) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await wait(step); } return false; };
let proc, admin, h;
const FAST = { REDIS_URL: URL, REDIS_COMMAND_TIMEOUT_MS: '300', REDIS_BREAKER_THRESHOLD: '2', REDIS_BREAKER_COOLDOWN_MS: '500', REDIS_RETRIES: '1', LOG_LEVEL: 'silent' };
const settle = async () => { await admin.set('settle', '1'); };
const pause = (ms) => admin.client('PAUSE', ms, 'WRITE');

if (HAVE) {
  proc = spawn('redis-server', ['--port', String(PORT), '--save', '', '--appendonly', 'no'], { stdio: 'ignore' });
  admin = new Redis(URL, { retryStrategy: () => 200 });
  await until(() => admin.status === 'ready', 8000);
  const { startHarness } = await import('../test-support/harness.mjs');
  h = await startHarness({ ...FAST, TRUST_PROXY: '1', LOGIN_ACCOUNT_LIMIT_15M: '6', LOGIN_IP_LIMIT_15M: '100000', REGISTER_IP_LIMIT_HOUR: '100000', IP_LIMIT_PER_MIN: '100000', LOGIN_MAX_FAILURES: '1000', REPLICA_COUNT_HINT: '2', USER_LIMIT_PER_MIN: '100000' }, { worker: false });
}
afterEach(async () => { if (admin) await settle(); });
after(async () => { await h?.stop(); admin?.disconnect(); proc?.kill('SIGKILL'); });

const mockStats = async (path = '/__stats') => (await fetch(`${process.env.JUDGE0_URL}${path}`, { method: path === '/__reset' ? 'POST' : 'GET', headers: { 'x-auth-token': 'test-token' } })).json();

// Runs `count` replica processes of `script`; resolves to their JSON reports once all exited. `during(startAt)` runs alongside (fault injection).
async function replicas(script, count, env, during) {
  const startAt = Date.now() + 1800;
  const kids = Array.from({ length: count }, (_, i) => new Promise((resolve, reject) => {
    const p = spawn('node', [script], { env: { ...process.env, ...env, REPLICA: `r${i}`, START_AT: String(startAt), PGLITE_DIR: 'memory://' }, stdio: ['ignore', 'pipe', 'inherit'] });
    let out = ''; p.stdout.on('data', (d) => { out += d; });
    p.on('close', (code) => (code === 0 ? resolve(JSON.parse(out.trim().split('\n').at(-1))) : reject(new Error(`${script} exited ${code}: ${out}`))));
  }));
  const fault = during ? during(startAt) : null;
  const reports = await Promise.all(kids); await fault;
  return reports;
}

describe('concurrent fallback requests across replicas (separate processes, Redis hung)', { skip: !HAVE }, () => {
  it('three replicas hanging on Redis together admit at most the GLOBAL limit: each only its 1/3 share', async () => {
    const reports = await replicas('test-support/replica-admission.mjs', 3,
      { ...FAST, RUN_MAX_INFLIGHT: '1000', RUN_MAX_PER_USER: '3', RUN_GLOBAL_MAX_INFLIGHT: '9', REPLICA_COUNT_HINT: '3', HOLD_MS: '250', ATTEMPTS: '60', USERS: 'distinct', SPREAD_MS: '1200', RUN_PERMIT_SECONDS: '30' },
      async (startAt) => { await wait(startAt - Date.now() + 100); await pause(5000); });   // Redis stops answering just as the replicas start
    for (const r of reports) { assert.ok(!r.other, JSON.stringify(r)); assert.ok(r.peakHeld <= 3, `replica ${r.replica} held ${r.peakHeld} at once (share 3)`); }
    const sumPeaks = reports.reduce((n, r) => n + r.peakHeld, 0);
    const granted = reports.reduce((n, r) => n + r.granted, 0), busy = reports.reduce((n, r) => n + r.busy, 0);
    assert.ok(sumPeaks <= 9, `the replicas together can never hold more than the global limit: ${sumPeaks} > 9`);
    assert.equal(granted + busy + reports.reduce((n, r) => n + r.perUser, 0), 180, 'every attempt received a definite answer');
    assert.ok(granted > 0 && busy > 0, `capacity was limited but not shut: granted ${granted}, refused ${busy}`);
    console.log(`      Redis hung: 3 replicas, peaks ${reports.map((r) => r.peakHeld)} (sum ${sumPeaks} <= 9), ${granted} admitted, ${busy} refused`);
  });
});

describe('Judge0 capacity across replicas while Redis fails (separate processes, mock Judge0)', { skip: !HAVE }, () => {
  const env = { ...FAST, JUDGE0_URL: '', JUDGE0_AUTH_TOKEN: 'test-token', JUDGE0_GLOBAL_MAX_BATCHES: '6', JUDGE0_MAX_PARALLEL_BATCHES: '6', JUDGE0_SUBMISSION_RESERVED_BATCHES: '0', EXECUTION_REPLICA_HINT: '3', BATCHES: '12', DELAY_MS: '300', JUDGE0_SLOT_LEASE_SECONDS: '10' };
  const total = (reports) => reports.reduce((m, x) => { for (const [k, v] of Object.entries(x.tally)) m[k] = (m[k] || 0) + v; return m; }, {});

  it('Redis hangs for 3 s while 36 batches run: Judge0 never sees more than the global limit and every batch completes', async () => {
    await admin.flushall(); await mockStats('/__reset');
    const reports = await replicas('test-support/replica-judge0.mjs', 3, { ...env, JUDGE0_URL: process.env.JUDGE0_URL },
      async (startAt) => { await wait(startAt - Date.now() + 250); await pause(3000); });
    const s = await mockStats(); const t = total(reports);
    assert.equal(t.OK, 36, JSON.stringify(t)); assert.equal(s.batches, 36);
    assert.ok(s.peakInflightBatches <= 6, `Judge0 saw ${s.peakInflightBatches} concurrent batches, global limit is 6`);
    assert.ok(s.peakInflightBatches >= 4, `the limit must be exercised (peak ${s.peakInflightBatches})`);
    console.log(`      Redis hung 3 s: Judge0 peak ${s.peakInflightBatches}/6 concurrent batches, 36/36 completed`);
  });

  it('a disconnect storm (all connections killed every 250 ms) never pushes Judge0 past the limit, and no batch is lost', async () => {
    await admin.flushall(); await mockStats('/__reset');
    const reports = await replicas('test-support/replica-judge0.mjs', 3, { ...env, JUDGE0_URL: process.env.JUDGE0_URL },
      async (startAt) => { await wait(startAt - Date.now()); for (let i = 0; i < 16; i++) { await admin.client('KILL', 'TYPE', 'normal').catch(() => {}); await wait(250); } });
    const s = await mockStats(); const t = total(reports);
    assert.equal(t.OK, 36, JSON.stringify(t));
    assert.ok(s.peakInflightBatches <= 6, `Judge0 saw ${s.peakInflightBatches} concurrent batches, global limit is 6`);
    console.log(`      disconnect storm: Judge0 peak ${s.peakInflightBatches}/6, 36/36 completed`);
  });
});

describe('API: rate-limit fallback after a Redis command timeout (client still "ready")', { skip: !HAVE }, () => {
  it('brute force during a hang is stopped at this replica\'s share (6 / 2 = 3), health reports degraded, and the shared limit returns by itself', async () => {
    const { redis, redisState } = await import('../src/config/redis.js');
    const email = `ft${Date.now()}@test.dev`;
    assert.equal((await h.call('POST', '/api/v1/auth/register', { headers: { 'x-forwarded-for': '10.5.0.1' }, body: { email, password: 'password123', firstName: 'F', lastName: 'T' } })).status, 201);
    await pause(4500);
    const codes = []; const t0 = Date.now();
    for (let i = 0; i < 9; i++) codes.push((await h.call('POST', '/api/v1/auth/login', { headers: { 'x-forwarded-for': '10.5.0.2' }, body: { email, password: `wrong-${i}-password` } })).status);
    assert.equal(redis.status, 'ready', 'the client never noticed anything: only the command timeouts reveal the problem');
    assert.deepEqual(codes.slice(0, 3), [401, 401, 401]); assert.ok(codes.slice(3).every((c) => c === 429), `${codes}`);
    assert.ok(Date.now() - t0 < 3000, `bounded: ${Date.now() - t0} ms`);
    assert.equal(redisState(), 'degraded'); assert.equal((await h.call('GET', '/api/v1/health')).json.redis, 'degraded');
    assert.equal((await h.call('GET', '/api/v1/me')).status, 401, 'unauthenticated access is still refused');
    await settle();
    assert.ok(await until(async () => (await h.call('GET', '/api/v1/health')).json.redis === 'up', 8000), 'recovered without a restart');
    const keysBefore = (await admin.keys('rl:login-acct:*')).length;
    await h.call('POST', '/api/v1/auth/login', { headers: { 'x-forwarded-for': '10.5.0.3' }, body: { email, password: 'wrong-again-password' } });
    assert.ok((await admin.keys('rl:login-acct:*')).length > keysBefore, 'counting is back in Redis');
  });
});

describe('worker recovery without exceeding Judge0 capacity (separate worker processes, real PostgreSQL)', { skip: !HAVE || !PG }, () => {
  it('3 workers, one killed with kill -9 mid-run, Redis hung for 3 s: every submission is judged exactly once and Judge0 never exceeds the global limit', async () => {
    const N = 30, GOOD = 'n=int(input())\nprint("Even" if n%2==0 else "Odd")\n# MOCK_DELAY_MS=1200';
    const [{ problemRepository }] = await Promise.all([import('../src/modules/problems/repository.js')]);
    const prob = (await h.query(`SELECT problem_id FROM problems WHERE slug = 'even-or-odd'`)).rows[0].problem_id;
    const NCASES = (await problemRepository.allTestcases(prob)).length;
    const users = [];                                                  // registered a few at a time: each one costs a password hash
    for (let i = 0; i < N; i += 3) users.push(...await Promise.all([0, 1, 2].map(async (k) => {
      const email = `wr${i + k}.${Date.now()}@test.dev`;
      const r = await h.call('POST', '/api/v1/auth/register', { headers: { 'x-forwarded-for': `10.6.0.${i + k}` }, body: { email, password: 'password123', firstName: 'W', lastName: 'R' } });
      assert.equal(r.status, 201, JSON.stringify(r.json)); return { token: r.json.accessToken, userId: r.json.user.userId };
    })));
    const runs = await Promise.all(users.map((u) => h.call('POST', '/api/v1/problems/even-or-odd/run', { token: u.token, body: { languageId: 1, sourceCode: GOOD } })));
    assert.ok(runs.every((r) => r.status === 200 && r.json.passedAllSamples), JSON.stringify(runs.filter((r) => r.status !== 200).map((r) => r.json)));
    const subs = await Promise.all(users.map((u, i) => h.call('POST', '/api/v1/problems/even-or-odd/submissions', { token: u.token, body: { languageId: 1, sourceCode: GOOD, verifiedRunId: runs[i].json.runId } })));
    assert.ok(subs.every((r) => r.status === 202), JSON.stringify(subs.filter((r) => r.status !== 202).map((r) => r.json)));
    const ids = subs.map((r) => r.json.submissionId);
    await admin.flushall(); await mockStats('/__reset');

    const workerEnv = { ...process.env, ...FAST, ROLE: 'worker', DATABASE_URL: PG, SEED: 'false', WORKER_CONCURRENCY: '3', WORKER_POLL_MS: '200', LEASE_SECONDS: '6',
      JUDGE0_GLOBAL_MAX_BATCHES: '6', JUDGE0_MAX_PARALLEL_BATCHES: '6', JUDGE0_SUBMISSION_RESERVED_BATCHES: '0', EXECUTION_REPLICA_HINT: '3', JUDGE0_SLOT_LEASE_SECONDS: '10', PGLITE_DIR: '' };
    const workers = Array.from({ length: 3 }, () => spawn('node', ['src/server.js'], { env: workerEnv, stdio: 'ignore' }));
    try {
      assert.ok(await until(async () => (await mockStats()).batches >= 3, 30_000), 'workers started judging');
      workers[0].kill('SIGKILL');                                       // a worker crashes mid-run holding capacity leases and claimed submissions
      await pause(3000);                                                // and Redis hangs at the same time
      const open = () => h.query(`SELECT COUNT(*)::int AS n FROM submissions WHERE submission_id = ANY($1) AND execution_status <> 'COMPLETED'`, [ids]);
      assert.ok(await until(async () => (await open()).rows[0].n === 0, 150_000, 500), `submissions still open: ${(await open()).rows[0].n}`);

      const rows = (await h.query(`SELECT execution_status, verdict, attempts, locked_by FROM submissions WHERE submission_id = ANY($1)`, [ids])).rows;
      assert.ok(rows.every((r) => r.execution_status === 'COMPLETED' && r.verdict === 'ACCEPTED' && r.locked_by === null), JSON.stringify(rows.filter((r) => r.verdict !== 'ACCEPTED')));
      const per = (await h.query(`SELECT submission_id, COUNT(*)::int AS n, COUNT(DISTINCT testcase_id)::int AS d FROM submission_testcase_results WHERE submission_id = ANY($1) GROUP BY 1`, [ids])).rows;
      assert.equal(per.length, N); assert.ok(per.every((p) => p.n === NCASES && p.d === NCASES), 'exactly one result per testcase, no duplicates, none missing');
      const s = await mockStats();
      assert.ok(s.peakInflightBatches <= 6, `Judge0 saw ${s.peakInflightBatches} concurrent batches, global limit is 6`);
      assert.ok(s.batches >= N && s.batches <= N + 6, `${s.batches} batches for ${N} submissions: only the killed worker's in-flight ones may be repeated`);
      assert.ok(await until(async () => (await admin.zcard('exec:judge0:slots')) === 0, 15_000), 'the dead worker\'s leases expired; nothing leaked');
      console.log(`      ${N} submissions, worker killed + Redis hung: Judge0 peak ${s.peakInflightBatches}/6, ${s.batches} batches, ${rows.filter((r) => r.attempts > 1).length} recovered after a crash`);
    } finally { workers.forEach((w) => w.kill('SIGKILL')); }
  });
});

describe('a lost capacity reservation is handled end to end (adapter -> worker)', { skip: !HAVE }, () => {
  it('the adapter aborts every chunk of the batch and reports a retryable 503 (never a verdict)', async () => {
    const { Judge0Adapter } = await import('../src/execution/judge0Adapter.js');
    const { DistributedSlots } = await import('../src/utils/distributedSlots.js');
    const { RedisGuard } = await import('../src/config/redis.js');
    const client = new Redis(URL, { maxRetriesPerRequest: 1, enableOfflineQueue: false, retryStrategy: (n) => Math.min(n * 100, 400) });
    await until(() => client.status === 'ready');
    const guard = new RedisGuard(client, { commandTimeoutMs: 250, threshold: 100, retries: 1 });
    const slots = new DistributedSlots({ redis: client, guard, key: 'adapter:slots', localLimit: 4, globalLimit: 4, leaseMs: 900, replicaHint: 1 });
    const adapter = new Judge0Adapter({ slots });
    const inputs = Array.from({ length: 45 }, (_, i) => String(i + 100));          // 45 testcases = 3 chunks of at most 20
    const t0 = Date.now();
    const running = adapter.executeMany({ judge0LanguageId: 71, sourceCode: '# MOCK_DELAY_MS=5000\nprint(input())', inputs }).catch((e) => e);
    await wait(250); await pause(4000);                                              // renewals can no longer be answered
    const err = await running;
    assert.equal(err.status, 503); assert.equal(err.code, 'SERVICE_BUSY'); assert.ok(err.headers['Retry-After']);
    assert.ok(Date.now() - t0 < 2500, `all chunks stopped when the reservation was lost, not after the 5 s batch (${Date.now() - t0} ms)`);
    assert.equal(slots.leases.size, 0, 'every lease was released'); assert.equal(slots.local.active, 0, 'every local slot was released');
    await settle();
    assert.ok(await until(async () => (await admin.zcard('adapter:slots')) === 0, 6000));
    slots.close(); client.disconnect();
  });

  it('a worker whose reservation is lost hands the submission back (not failed) and it is judged exactly once after Redis returns', async () => {
    if (!PG) return;                                                                 // needs the shared real database
    const SRC = 'n=int(input())\nprint("Even" if n%2==0 else "Odd")\n# MOCK_DELAY_MS=6000';
    const { problemRepository } = await import('../src/modules/problems/repository.js');
    const prob = (await h.query(`SELECT problem_id FROM problems WHERE slug = 'even-or-odd'`)).rows[0].problem_id;
    const NCASES = (await problemRepository.allTestcases(prob)).length;
    const email = `lost${Date.now()}@test.dev`;
    const reg = await h.call('POST', '/api/v1/auth/register', { headers: { 'x-forwarded-for': '10.7.0.1' }, body: { email, password: 'password123', firstName: 'L', lastName: 'L' } });
    const token = reg.json.accessToken;
    const run = await h.call('POST', '/api/v1/problems/even-or-odd/run', { token, body: { languageId: 1, sourceCode: SRC } });
    const sub = await h.call('POST', '/api/v1/problems/even-or-odd/submissions', { token, body: { languageId: 1, sourceCode: SRC, verifiedRunId: run.json.runId } });
    assert.equal(sub.status, 202, JSON.stringify(sub.json)); const id = sub.json.submissionId;
    await admin.flushall(); await mockStats('/__reset');
    const worker = spawn('node', ['src/server.js'], { stdio: 'ignore', env: { ...process.env, ...FAST, ROLE: 'worker', DATABASE_URL: PG, SEED: 'false', WORKER_POLL_MS: '200', LEASE_SECONDS: '30', JUDGE0_GLOBAL_MAX_BATCHES: '4', JUDGE0_MAX_PARALLEL_BATCHES: '4', EXECUTION_REPLICA_HINT: '1', JUDGE0_SLOT_LEASE_SECONDS: '2', PGLITE_DIR: '' } });
    try {
      assert.ok(await until(async () => (await mockStats()).batches >= 1, 30_000), 'the worker started judging');
      await pause(5000);                                                             // its 2 s capacity lease cannot be renewed
      const state = () => h.query('SELECT execution_status, verdict, attempts FROM submissions WHERE submission_id = $1', [id]).then((r) => r.rows[0]);
      assert.ok(await until(async () => (await state()).attempts >= 2, 30_000, 200), 'the submission was handed back and claimed again');
      const mid = await h.query(`SELECT COUNT(*)::int AS n FROM submissions WHERE submission_id = $1 AND verdict = 'INTERNAL_ERROR'`, [id]);
      assert.equal(mid.rows[0].n, 0, 'a lost reservation is infrastructure trouble: it never becomes a verdict for the candidate');
      assert.ok(await until(async () => (await state()).execution_status === 'COMPLETED', 60_000, 300), JSON.stringify(await state()));
      const fin = await state(); assert.equal(fin.verdict, 'ACCEPTED'); assert.equal(fin.attempts, 2);
      const n = (await h.query('SELECT COUNT(*)::int AS n FROM submission_testcase_results WHERE submission_id = $1', [id])).rows[0].n;
      assert.equal(n, NCASES, 'exactly one result per testcase');
      const s = await mockStats(); assert.equal(s.batches, 2, 'the aborted batch plus exactly one retry'); assert.ok(s.peakInflightBatches <= 4);
    } finally { worker.kill('SIGKILL'); }
  });
});
