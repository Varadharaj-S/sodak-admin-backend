// Redis is an optimisation, not a dependency: if it dies during a contest the API must keep answering, and re-attach when it returns.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { after, describe, it } from 'node:test';

const HAVE_REDIS = spawnSync('redis-server', ['--version']).status === 0;
const PORT = 6391;
let redisProc;
const startRedis = async () => {
  redisProc = spawn('redis-server', ['--port', String(PORT), '--save', '', '--appendonly', 'no'], { stdio: 'ignore' });
  const { default: Redis } = await import('ioredis');
  for (let i = 0; i < 50; i++) {
    const c = new Redis(`redis://127.0.0.1:${PORT}`, { lazyConnect: true, retryStrategy: () => null, maxRetriesPerRequest: 0 });
    try { await c.connect(); await c.ping(); await c.quit(); return; } catch { c.disconnect(); await new Promise((r) => setTimeout(r, 100)); }
  }
  throw new Error('redis did not start');
};
const stopRedis = async () => { redisProc?.kill('SIGKILL'); await new Promise((r) => setTimeout(r, 300)); };

let h;
if (HAVE_REDIS) {
  await startRedis();
  const { startHarness } = await import('../test-support/harness.mjs');
  h = await startHarness({ REDIS_URL: `redis://127.0.0.1:${PORT}` }, { worker: false });
}
after(async () => { await h?.stop(); await stopRedis(); });

describe('Redis outage', { skip: !HAVE_REDIS }, () => {
  const C = '/api/v1/contests';
  const keys = async (pattern) => { const { default: Redis } = await import('ioredis'); const c = new Redis(`redis://127.0.0.1:${PORT}`); const k = await c.keys(pattern); await c.quit(); return k; };
  const timed = async (fn) => { const t = Date.now(); const r = await fn(); return [r, Date.now() - t]; };

  it('uses Redis while it is up', async () => {
    const u = await h.newUser('redisok');
    const cid = (await h.query(`SELECT contest_id FROM contests WHERE contest_name = 'Weekly Warm-up'`)).rows[0].contest_id;
    await h.call('POST', `${C}/${cid}/registrations`, { token: u.token });
    assert.equal((await h.call('GET', `${C}/${cid}/leaderboard`, { token: u.token })).status, 200);
    assert.ok((await keys('rl:*')).length > 0, 'rate-limit counters are in Redis');
    assert.ok((await keys('cache:leaderboard:*')).length > 0, 'the leaderboard page is cached in Redis');
  });

  it('keeps serving every kind of request, quickly and without errors, when Redis is killed', async () => {
    const u = await h.newUser('redisdown');
    const cid = (await h.query(`SELECT contest_id FROM contests WHERE contest_name = 'Weekly Warm-up'`)).rows[0].contest_id;
    await h.call('POST', `${C}/${cid}/registrations`, { token: u.token });
    await stopRedis(); // Redis dies in the middle of the contest
    const checks = [
      ['login', () => h.call('POST', '/api/v1/auth/login', { body: { email: u.email, password: 'password123' } })],
      ['overview', () => h.call('GET', `${C}/${cid}`, { token: u.token })],
      ['leaderboard', () => h.call('GET', `${C}/${cid}/leaderboard`, { token: u.token })],
      ['problems', () => h.call('GET', `${C}/${cid}/problems`, { token: u.token })],
      ['run (rate limited)', () => h.call('POST', `${C}/${cid}/problems/contest-sum-of-digits/run`, { token: u.token, body: { languageId: 1, sourceCode: 'print(sum(int(c) for c in input().strip()))' } })],
    ];
    for (const [name, fn] of checks) {
      const [r, ms] = await timed(fn);
      assert.equal(r.status, 200, `${name}: ${r.status} ${JSON.stringify(r.json)}`);
      assert.ok(ms < 2500, `${name} took ${ms} ms: a dead Redis must not slow requests down`);
    }
  });

  it('re-attaches by itself when Redis comes back', async () => {
    await startRedis();
    const u = await h.newUser('redisback');
    let found = false;
    for (let i = 0; i < 40 && !found; i++) { // ioredis reconnects with a growing delay
      await h.call('POST', '/api/v1/auth/login', { body: { email: u.email, password: 'wrong-password-x' } });
      found = (await keys('rl:*')).length > 0;
      if (!found) await new Promise((r) => setTimeout(r, 250));
    }
    assert.ok(found, 'rate-limit counters are being written to Redis again');
  });
});
