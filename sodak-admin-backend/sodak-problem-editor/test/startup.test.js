// Process start-up behaviour that only shows when the real server entry point runs.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { after, describe, it } from 'node:test';

const HAVE_REDIS = spawnSync('redis-server', ['--version']).status === 0;
const procs = [];
after(() => procs.forEach((p) => p.kill('SIGKILL')));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const get = (url, opts) => fetch(url, { signal: AbortSignal.timeout(3000), ...opts }).then((r) => r.status).catch(() => 0);

function server(port, env) {
  const p = spawn('node', ['src/server.js'], { env: { ...process.env, ROLE: 'api', PORT: String(port), PGLITE_DIR: 'memory://', LOG_LEVEL: 'error', JUDGE0_URL: 'http://127.0.0.1:1', JWT_SECRET: 'startup-test-secret-startup-test-secret', ...env }, stdio: ['ignore', 'ignore', 'pipe'] });
  p.err = ''; p.stderr.on('data', (d) => { p.err += d; });
  procs.push(p);
  return p;
}
async function until(fn, ms) { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await wait(200); } return false; }

describe('start-up', { skip: !HAVE_REDIS }, () => {
  it('starts and serves while Redis is down, then starts using Redis when it comes up (no restart needed)', async () => {
    const REDIS_PORT = 6393, PORT = 3191;
    const api = server(PORT, { REDIS_URL: `redis://127.0.0.1:${REDIS_PORT}` }); // nothing is listening there yet
    assert.ok(await until(async () => (await get(`http://127.0.0.1:${PORT}/api/v1/health/live`)) === 200, 25000), `API did not come up: ${api.err.slice(0, 300)}`);
    assert.equal(api.exitCode, null, 'the process must stay alive');
    const reg = await fetch(`http://127.0.0.1:${PORT}/api/v1/auth/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'st@test.dev', password: 'password123', firstName: 'S', lastName: 'T' }) });
    assert.equal(reg.status, 201); // rate limiting fails open, so requests still work

    const redis = spawn('redis-server', ['--port', String(REDIS_PORT), '--save', '', '--appendonly', 'no'], { stdio: 'ignore' }); procs.push(redis);
    const { default: Redis } = await import('ioredis');
    const rc = new Redis(`redis://127.0.0.1:${REDIS_PORT}`, { retryStrategy: () => 300 });
    let shared = false;
    for (let i = 0; i < 50 && !shared; i++) {
      await get(`http://127.0.0.1:${PORT}/api/v1/tags`);
      shared = (await rc.keys('rl:*').catch(() => [])).length > 0;
      if (!shared) await wait(300);
    }
    rc.disconnect();
    assert.ok(shared, 'rate-limit counters are written to Redis after it came up');
    assert.equal(api.exitCode, null);
    assert.ok(!/unhandled|FATAL|uncaught/i.test(api.err), api.err.slice(0, 300));
  });

  it('a worker process does not load the web application', async () => {
    const w = spawn('node', ['src/server.js'], { env: { ...process.env, ROLE: 'worker', PGLITE_DIR: 'memory://', LOG_LEVEL: 'error', JUDGE0_URL: 'http://127.0.0.1:1', JWT_SECRET: 'startup-test-secret-startup-test-secret', REDIS_URL: 'redis://127.0.0.1:1' }, stdio: ['ignore', 'pipe', 'pipe'] });
    procs.push(w); let out = ''; w.stdout.on('data', (d) => { out += d; }); let err = ''; w.stderr.on('data', (d) => { err += d; });
    assert.ok(await until(async () => /Sodak \[worker\]/.test(out), 25000), `worker did not start: ${err.slice(0, 300)}`);
    await wait(1500);
    assert.equal(w.exitCode, null, 'a worker with Redis unreachable must not crash');
    assert.ok(!/express|helmet|rate-limit/i.test(err));
  });
});
