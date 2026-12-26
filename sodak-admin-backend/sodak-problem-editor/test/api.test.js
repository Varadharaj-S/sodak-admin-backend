// Run with: npm test   (starts the real server in-process on a random port with an in-memory database)
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { spawn } from 'node:child_process';

// The app always talks to Judge0. In tests that is a Judge0-compatible mock (no Docker needed).
const mock = spawn('node', ['test-support/mock-judge0.mjs', '0', 'test-token'], { stdio: ['ignore', 'pipe', 'inherit'] });
const mockPort = await new Promise((resolve) => mock.stdout.once('data', (d) => resolve(String(d).match(/PORT=(\d+)/)[1])));
process.env.JUDGE0_URL = `http://127.0.0.1:${mockPort}`;
process.env.JUDGE0_AUTH_TOKEN = 'test-token';
process.env.PGLITE_DIR = 'memory://';
if (process.env.TEST_DATABASE_URL) process.env.DATABASE_URL = process.env.TEST_DATABASE_URL; // optional: run the same suite against a real PostgreSQL
process.env.LOG_LEVEL = 'silent';
process.env.LOGIN_MAX_FAILURES = '3';
process.env.MAX_PENDING_PER_USER = '2';
process.env.METRICS_TOKEN = 'test-metrics-token';

const { initDb, closeDb } = await import('../src/config/db.js');
const { seedIfEmpty } = await import('../db/seed.js');
const { PlatformMetadataFactory } = await import('../src/metadata/platformMetadataFactory.js');
const { createApp } = await import('../src/app.js');
const { SubmissionWorker } = await import('../src/workers/submissionWorker.js');
const { getExecutor } = await import('../src/execution/executionFactory.js');

let server, base, worker;
const call = async (method, path, { token, body, headers = {} } = {}) => {
  const res = await fetch(base + path, {
    method, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, headers: res.headers, json: await res.json().catch(() => null) };
};
const register = async (email) => (await call('POST', '/api/v1/auth/register', { body: { email, password: 'password123', firstName: 'T', lastName: 'U' } })).json;
const PY_EVEN = 'n=int(input())\nprint("Even" if n%2==0 else "Odd")';

before(async () => {
  await initDb(); await seedIfEmpty(); await PlatformMetadataFactory.init();
  assert.equal((await getExecutor().check(PlatformMetadataFactory.activeLanguages().map((l) => l.judge0LanguageId))).ok, true);
  worker = new SubmissionWorker(); worker.start();
  server = createApp().listen(0); base = `http://localhost:${server.address().port}`;
});
after(async () => { await worker.stop(2000); server.close(); mock.kill(); await closeDb(); });

describe('auth and JWT', () => {
  it('registers, rejects a duplicate email in any case, and returns a verifiable token', async () => {
    const r = await register('a@test.dev');
    assert.ok(r.accessToken && r.refreshToken);
    const dup = await call('POST', '/api/v1/auth/register', { body: { email: 'A@TEST.dev', password: 'password123', firstName: 'x', lastName: 'y' } });
    assert.equal(dup.status, 409);
    assert.equal((await call('GET', '/api/v1/me', { token: r.accessToken })).json.email, 'a@test.dev');
  });
  it('rejects missing, garbage and tampered tokens', async () => {
    assert.equal((await call('GET', '/api/v1/me')).status, 401);
    assert.equal((await call('GET', '/api/v1/me', { token: 'abc.def.ghi' })).status, 401);
    const { accessToken } = await register('b@test.dev');
    const [h, p, s] = accessToken.split('.');
    const none = `${Buffer.from('{"alg":"none","typ":"JWT"}').toString('base64url')}.${p}.`;
    assert.equal((await call('GET', '/api/v1/me', { token: none })).status, 401);
    assert.equal((await call('GET', '/api/v1/me', { token: `${h}.${p}.${s.slice(0, -2)}xx` })).status, 401);
  });
  it('rotates refresh tokens and kills the family when an old one is replayed', async () => {
    const { refreshToken } = await register('c@test.dev');
    const first = await call('POST', '/api/v1/auth/refresh', { body: { refreshToken } });
    assert.equal(first.status, 200);
    assert.equal((await call('POST', '/api/v1/auth/refresh', { body: { refreshToken } })).status, 401); // reuse
    assert.equal((await call('POST', '/api/v1/auth/refresh', { body: { refreshToken: first.json.refreshToken } })).status, 401); // family revoked
  });
  it('locks an account after repeated wrong passwords', async () => {
    await register('d@test.dev');
    for (let i = 0; i < 3; i++) assert.equal((await call('POST', '/api/v1/auth/login', { body: { email: 'd@test.dev', password: 'wrong-password' } })).status, 401);
    const locked = await call('POST', '/api/v1/auth/login', { body: { email: 'd@test.dev', password: 'password123' } });
    assert.equal(locked.status, 429);
    assert.ok(Number(locked.headers.get('retry-after')) > 0);
  });
});

describe('catalog', () => {
  it('lists with keyset pagination and no duplicates', async () => {
    const seen = new Set(); let cursor = 0; let pages = 0;
    do {
      const r = await call('GET', `/api/v1/problems?limit=3&cursor=${cursor}`);
      r.json.items.forEach((p) => { assert.ok(!seen.has(p.problemId)); seen.add(p.problemId); });
      cursor = r.json.nextCursor; pages++;
    } while (cursor);
    assert.equal(seen.size, 8); assert.equal(pages, 3);
  });
  it('hides hidden testcases from the problem detail', async () => {
    const r = await call('GET', '/api/v1/problems/even-or-odd');
    assert.equal(r.json.samples.length, 2);
    assert.ok(!JSON.stringify(r.json).includes('hidden'));
  });
  it('sends caching headers on lookups and a request id on everything', async () => {
    const r = await call('GET', '/api/v1/tags');
    assert.match(r.headers.get('cache-control'), /max-age=60/);
    assert.ok(r.headers.get('x-request-id'));
  });
});

describe('run, async submit, queue', () => {
  let token, runId;
  before(async () => { token = (await register('e@test.dev')).accessToken; });

  it('refuses to submit without a passing run (409), then accepts with 202 and judges in the background', async () => {
    const body = { languageId: 1, sourceCode: PY_EVEN, verifiedRunId: 999999 };
    assert.equal((await call('POST', '/api/v1/problems/even-or-odd/submissions', { token, body })).status, 409);
    const run = await call('POST', '/api/v1/problems/even-or-odd/run', { token, body: { languageId: 1, sourceCode: PY_EVEN } });
    assert.equal(run.json.passedAllSamples, true); runId = run.json.runId;
    const sub = await call('POST', '/api/v1/problems/even-or-odd/submissions', { token, body: { ...body, verifiedRunId: runId } });
    assert.equal(sub.status, 202);
    assert.match(sub.headers.get('location'), /\/submissions\/\d+$/);
    const done = await call('GET', `/api/v1/submissions/${sub.json.submissionId}?wait=20`, { token });
    assert.equal(done.json.executionStatus, 'COMPLETED');
    assert.equal(done.json.verdict, 'ACCEPTED');
    assert.equal(done.json.results.length, 6);
    assert.equal(done.json.results.filter((r) => r.hidden).length, 4);
    assert.ok(done.json.results.filter((r) => r.hidden).every((r) => !('input' in r) && !('actualOutput' in r)));
  });
  it('is idempotent: the same Idempotency-Key never creates a second submission', async () => {
    const body = { languageId: 1, sourceCode: PY_EVEN, verifiedRunId: runId };
    const h = { 'idempotency-key': 'retry-key-0001' };
    const a = await call('POST', '/api/v1/problems/even-or-odd/submissions', { token, body, headers: h });
    const b = await call('POST', '/api/v1/problems/even-or-odd/submissions', { token, body, headers: h });
    assert.equal(a.json.submissionId, b.json.submissionId);
    assert.equal(b.headers.get('idempotent-replayed'), 'true');
    await call('GET', `/api/v1/submissions/${a.json.submissionId}?wait=20`, { token });
  });
  it('limits how many submissions one user can have waiting', async () => {
    const slow = 'import time\ntime.sleep(0.6)\nn=int(input())\nprint("Even" if n%2==0 else "Odd")';
    const run = await call('POST', '/api/v1/problems/even-or-odd/run', { token, body: { languageId: 1, sourceCode: slow } });
    const codes = [];
    for (let i = 0; i < 4; i++) codes.push((await call('POST', '/api/v1/problems/even-or-odd/submissions', { token, body: { languageId: 1, sourceCode: slow, verifiedRunId: run.json.runId } })).status);
    assert.ok(codes.includes(429), `expected a 429 in ${codes}`);
    await new Promise((r) => setTimeout(r, 4500)); // let the queue drain before the next test
  });
  it("keeps other users' submissions private", async () => {
    const other = (await register('f@test.dev')).accessToken;
    const list = await call('GET', '/api/v1/problems/even-or-odd/submissions', { token });
    const id = list.json.items[0].submissionId;
    assert.equal((await call('GET', `/api/v1/submissions/${id}`, { token: other })).status, 403);
  });
  it('paginates my submissions with a cursor', async () => {
    const p1 = await call('GET', '/api/v1/problems/even-or-odd/submissions?limit=1', { token });
    assert.equal(p1.json.items.length, 1); assert.ok(p1.json.nextCursor);
    const p2 = await call('GET', `/api/v1/problems/even-or-odd/submissions?limit=1&cursor=${p1.json.nextCursor}`, { token });
    assert.ok(p2.json.items[0].submissionId < p1.json.items[0].submissionId);
  });
});

describe('operations', () => {
  it('serves health, and protects /metrics with a token', async () => {
    const h0 = (await call('GET', '/api/v1/health')).json;
    assert.equal(h0.status, 'ok'); assert.equal(h0.judge0.reachable, true);
    assert.equal((await call('GET', '/metrics')).status, 401);
    const m = await fetch(base + '/metrics', { headers: { authorization: 'Bearer test-metrics-token' } });
    const text = await m.text();
    assert.equal(m.status, 200);
    assert.match(text, /http_request_duration_seconds/);
    assert.match(text, /submission_queue_depth/);
  });
  it('reports Judge0 as reachable, then answers 503 (not a crash) when Judge0 goes down', async () => {
    assert.equal((await call('GET', '/api/v1/health')).json.judge0.reachable, true);
    const token = (await register('g@test.dev')).accessToken;
    mock.kill();
    await new Promise((r) => mock.once('exit', r));
    await getExecutor().check();
    const h = await call('GET', '/api/v1/health');
    assert.equal(h.json.status, 'degraded'); assert.equal(h.json.judge0.reachable, false);
    const run = await call('POST', '/api/v1/problems/even-or-odd/run', { token, body: { languageId: 1, sourceCode: PY_EVEN } });
    assert.equal(run.status, 503);
    assert.ok(run.headers.get('retry-after'));
  });
});
