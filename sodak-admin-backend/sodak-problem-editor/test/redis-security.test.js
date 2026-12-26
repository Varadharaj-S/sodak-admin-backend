// Requirement 11: when Redis dies, authentication and submission endpoints must stay PROTECTED (not fail open) and stay AVAILABLE.
// A real Redis process is started, the real app runs against it, then Redis is killed with SIGKILL and the API is attacked.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { after, describe, it } from 'node:test';

const HAVE_REDIS = spawnSync('redis-server', ['--version']).status === 0;
const PORT = 6392;
let redisProc;
const startRedis = async () => {
  redisProc = spawn('redis-server', ['--port', String(PORT), '--save', '', '--appendonly', 'no'], { stdio: 'ignore' });
  const { default: Redis } = await import('ioredis');
  for (let i = 0; i < 50; i++) { const c = new Redis(`redis://127.0.0.1:${PORT}`, { lazyConnect: true, retryStrategy: () => null, maxRetriesPerRequest: 0 }); try { await c.connect(); await c.ping(); await c.quit(); return; } catch { c.disconnect(); await new Promise((r) => setTimeout(r, 100)); } }
  throw new Error('redis did not start');
};
const killRedis = async () => { redisProc?.kill('SIGKILL'); await new Promise((r) => setTimeout(r, 400)); };

let h;
if (HAVE_REDIS) {
  await startRedis();
  const { startHarness } = await import('../test-support/harness.mjs');
  h = await startHarness({
    REDIS_URL: `redis://127.0.0.1:${PORT}`, TRUST_PROXY: '1',          // tests pick their "client address" with X-Forwarded-For
    LOGIN_ACCOUNT_LIMIT_15M: '6', LOGIN_IP_LIMIT_15M: '15', REGISTER_IP_LIMIT_HOUR: '8', LOGIN_MAX_FAILURES: '1000',
    MAX_PENDING_PER_USER: '50', RUN_GLOBAL_MAX_INFLIGHT: '4', REPLICA_COUNT_HINT: '2',
  }, { worker: false });
}
after(async () => { await h?.stop(); redisProc?.kill('SIGKILL'); });

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let ipn = 0;
const ip = () => ({ 'x-forwarded-for': `10.20.${Math.floor(++ipn / 250)}.${ipn % 250}` });
const mkUser = async () => {
  const email = `sec${++ipn}.${Date.now()}@test.dev`;
  const r = await h.call('POST', '/api/v1/auth/register', { headers: ip(), body: { email, password: 'password123', firstName: 'S', lastName: 'T' } });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  return { token: r.json.accessToken, email, userId: r.json.user.userId };
};
const PY = 'print(input())';
const slowRun = (token, ms) => h.call('POST', '/api/v1/problems/even-or-odd/run', { token, body: { languageId: 1, sourceCode: `# MOCK_DELAY_MS=${ms}\n${PY}`, customInput: '5' } });

describe('Redis killed mid-contest: nothing fails open', { skip: !HAVE_REDIS }, () => {
  let alice, bob, carol, runOk;
  it('setup: Redis is up and limits are being counted there', async () => {
    [alice, bob, carol] = [await mkUser(), await mkUser(), await mkUser()];
    const good = 'n=int(input())\nprint("Even" if n%2==0 else "Odd")';
    runOk = (await h.call('POST', '/api/v1/problems/even-or-odd/run', { token: bob.token, body: { languageId: 1, sourceCode: good } })).json;
    assert.equal(runOk.passedAllSamples, true);
    const { redis } = await import('../src/config/redis.js');
    assert.ok((await redis.keys('rl:*')).length > 0, 'rate-limit counters are in Redis while it is up');
    await killRedis();
    assert.notEqual((await import('../src/config/redis.js')).redisState(), 'up');
  });

  it('brute force on one account is stopped after the limit (the old code let it continue forever)', async () => {
    const h1 = ip(); const t0 = Date.now(); const codes = [];
    for (let i = 0; i < 14; i++) codes.push((await h.call('POST', '/api/v1/auth/login', { headers: h1, body: { email: alice.email, password: `wrong-${i}-password` } })).status);
    assert.ok(codes.every((c) => c === 401 || c === 429), `unexpected statuses ${codes}`);
    // limit is 6 per 15 min for the fleet; with REPLICA_COUNT_HINT=2 each replica enforces its half (3), so two replicas together stay within 6
    assert.equal(codes.slice(0, 3).filter((c) => c === 401).length, 3, `the first 3 attempts are counted normally: ${codes}`);
    assert.ok(codes.slice(3).every((c) => c === 429), `attempts beyond this replica's share must be refused: ${codes}`);
    assert.ok(Date.now() - t0 < 14 * 2500, 'and each answer comes quickly');
  });

  it('a correct password is still refused while that account is being brute-forced (limit holds), but another account signs in fine', async () => {
    const h1 = ip();
    for (let i = 0; i < 4; i++) await h.call('POST', '/api/v1/auth/login', { headers: h1, body: { email: carol.email, password: `bad${i}bad${i}` } });
    assert.equal((await h.call('POST', '/api/v1/auth/login', { headers: h1, body: { email: carol.email, password: 'password123' } })).status, 429);
    assert.equal((await h.call('POST', '/api/v1/auth/login', { headers: ip(), body: { email: bob.email, password: 'password123' } })).status, 200, 'other accounts are unaffected');
  });

  it('credential stuffing from one address across many accounts is stopped by the per-address limit', async () => {
    const h1 = ip(); const codes = [];
    for (let i = 0; i < 24; i++) codes.push((await h.call('POST', '/api/v1/auth/login', { headers: h1, body: { email: `nobody${i}@test.dev`, password: 'password123' } })).status);
    assert.ok(codes.filter((c) => c === 429).length >= 8, `expected >= 8 refusals after the 15-request limit: ${codes}`);
    assert.ok(codes.every((c) => c === 401 || c === 429));
  });

  it('refresh-token guessing is limited the same way', async () => {
    const h1 = ip(); const codes = [];
    for (let i = 0; i < 24; i++) codes.push((await h.call('POST', '/api/v1/auth/refresh', { headers: h1, body: { refreshToken: `guess-${i}-xxxxxxxxxxxxxxxx` } })).status);
    assert.ok(codes.filter((c) => c === 429).length >= 8, `${codes}`);
  });

  it('mass account registration from one address is stopped', async () => {
    const h1 = ip(); const codes = [];
    for (let i = 0; i < 14; i++) codes.push((await h.call('POST', '/api/v1/auth/register', { headers: h1, body: { email: `flood${i}.${Date.now()}@test.dev`, password: 'password123', firstName: 'F', lastName: 'L' } })).status);
    assert.equal(codes.filter((c) => c === 201).length, 4, `exactly this replica's half of the 8/hour limit is allowed: ${codes}`);
    assert.ok(codes.slice(4).every((c) => c === 429), `${codes}`);
  });

  it('Run abuse by one candidate is limited per minute', async () => {
    const codes = [];
    for (let i = 0; i < 34; i++) codes.push((await h.call('POST', '/api/v1/problems/even-or-odd/run', { token: alice.token, body: { languageId: 1, sourceCode: PY, customInput: String(i) } })).status);
    assert.ok(codes.filter((c) => c === 200).length <= 30, `${codes}`);
    assert.ok(codes.filter((c) => c === 429).length >= 4, `runs beyond 30/minute must be refused: ${codes}`);
  });

  it('Submit abuse by one candidate is limited per minute (20 fleet-wide, so 10 per replica in outage mode)', async () => {
    const codes = [];
    const good = 'n=int(input())\nprint("Even" if n%2==0 else "Odd")';
    for (let i = 0; i < 25; i++) codes.push((await h.call('POST', '/api/v1/problems/even-or-odd/submissions', { token: bob.token, body: { languageId: 1, sourceCode: good, verifiedRunId: runOk.runId }, headers: { 'idempotency-key': `sec-${i}-${Date.now()}-abc` } })).status);
    assert.equal(codes.filter((c) => c === 202).length, 10, `${codes}`);
    assert.ok(codes.slice(10).every((c) => c === 429), `${codes}`);
  });

  it('forged, tampered, expired and alg:none tokens are still rejected; protected routes still need a token', async () => {
    const jwt = (await import('jsonwebtoken')).default;
    const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const forged = jwt.sign({ roles: ['ADMIN'] }, 'not-the-secret-not-the-secret-12345', { algorithm: 'HS256', subject: '1', issuer: 'sodak-api', audience: 'sodak-web' });
    const none = `${b64({ alg: 'none', typ: 'JWT' })}.${b64({ sub: '1', roles: ['ADMIN'], iss: 'sodak-api', aud: 'sodak-web' })}.`;
    const expired = jwt.sign({ roles: ['CANDIDATE'] }, process.env.JWT_SECRET || 'dev-only-secret-change-me-dev-only-secret', { algorithm: 'HS256', subject: String(alice.userId), issuer: 'sodak-api', audience: 'sodak-web', expiresIn: -60 });
    for (const [name, token] of [['wrong secret', forged], ['alg none', none], ['expired', expired], ['garbage', 'abc.def.ghi'], ['truncated', `${alice.token.slice(0, -6)}AAAAAA`]]) {
      const r = await h.call('GET', '/api/v1/me', { token });
      assert.equal(r.status, 401, `${name}: ${r.status}`);
    }
    assert.equal((await h.call('GET', '/api/v1/me')).status, 401);
    assert.equal((await h.call('POST', '/api/v1/problems/even-or-odd/run', { body: { languageId: 1, sourceCode: PY } })).status, 401);
    assert.equal((await h.call('GET', '/api/v1/me', { token: alice.token })).status, 200, 'a genuine token works without Redis');
  });

  it('Run capacity is a STRICT local share (4 global / 2 replicas = 2 here), never unbounded', async () => {
    const users = [await mkUser(), await mkUser(), await mkUser(), await mkUser(), await mkUser(), await mkUser()];
    const res = await Promise.all(users.map((u) => slowRun(u.token, 1500)));
    const ok = res.filter((r) => r.status === 200).length, busy = res.filter((r) => r.status === 503);
    assert.equal(ok, 2, `exactly this replica's share may run: ${res.map((r) => r.status)}`);
    assert.equal(busy.length, 4);
    assert.ok(busy.every((r) => r.json.error.code === 'SERVICE_BUSY' && r.headers.get('retry-after')), 'refusals are well-formed 503 + Retry-After');
  });

  it('a candidate cannot start more than one run at once in outage mode (per-user share)', async () => {
    const u = await mkUser();
    const res = await Promise.all([slowRun(u.token, 800), slowRun(u.token, 800), slowRun(u.token, 800)]);
    assert.equal(res.filter((r) => r.status === 200).length, 1, `${res.map((r) => r.status)}`);
    assert.ok(res.filter((r) => r.status === 429).every((r) => r.json.error.code === 'RUN_IN_PROGRESS'));
  });

  it('reads stay available and quick (leaderboard, catalog, health report degraded Redis honestly)', async () => {
    const t0 = Date.now();
    assert.equal((await h.call('GET', '/api/v1/problems?limit=5', { token: alice.token })).status, 200);
    assert.equal((await h.call('GET', '/api/v1/contests', { token: alice.token })).status, 200);
    assert.ok(Date.now() - t0 < 2500);
    const health = await h.call('GET', '/api/v1/health');
    assert.equal(health.status, 200); assert.equal(health.json.redis, 'degraded');
  });

  it('when Redis returns, the shared limits resume without a restart, and admission permits appear in Redis again', async () => {
    await startRedis();
    const u = await mkUser();
    const { redis } = await import('../src/config/redis.js');
    let up = false; for (let i = 0; i < 60 && !up; i++) { await h.call('GET', '/api/v1/tags'); up = redis.status === 'ready'; if (!up) await wait(250); }
    assert.ok(up, 'ioredis reconnected');
    const running = slowRun(u.token, 1200);
    await wait(500);
    assert.ok((await redis.zcard('adm:run:global')) >= 1, 'the run holds a cluster-wide permit again');
    assert.equal((await running).status, 200);
    await wait(150);
    assert.equal(await redis.zcard('adm:run:global'), 0, 'and released it');
    assert.ok((await redis.keys('rl:*')).length > 0, 'rate-limit counters are back in Redis');
    assert.equal((await h.call('GET', '/api/v1/health')).json.redis, 'up');
  });
});
