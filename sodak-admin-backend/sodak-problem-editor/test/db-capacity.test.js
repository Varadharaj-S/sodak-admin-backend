// Requirement 7: database connection capacity across ALL replicas. The arithmetic is unit tested; the claims it rests on
// (a pool never exceeds its size, start-up refuses an impossible fleet) are measured against real PostgreSQL.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { after, describe, it } from 'node:test';
import pg from 'pg';
import { connectionBudget, evaluateCapacity, projectedConnections } from '../src/config/dbCapacity.js';

const PG = process.env.TEST_DATABASE_URL || '';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const procs = []; after(() => procs.forEach((p) => p.kill('SIGKILL')));

describe('connection budget arithmetic', () => {
  it('subtracts reserved connections, deploy headroom and operator/job connections from max_connections', () => {
    assert.deepEqual(connectionBudget({ maxConnections: 100, reserved: 3, headroomPct: 10, external: 6 }), { maxConnections: 100, reserved: 3, headroom: 10, external: 6, allowed: 81 });
  });
  it('multiplies replicas by the pool size of each role', () => {
    const p = projectedConnections({ api: 3, worker: 4, scheduler: 1, pools: { api: 15, worker: 7, scheduler: 3 } });
    assert.equal(p.total, 3 * 15 + 4 * 7 + 3);
  });
  it('accepts a fleet that fits and rejects one that does not', () => {
    const pools = { api: 15, worker: 7, scheduler: 3 };
    assert.equal(evaluateCapacity({ maxConnections: 100, reserved: 3, replicas: { api: 3, worker: 3, scheduler: 1, pools } }).ok, true);
    const bad = evaluateCapacity({ maxConnections: 100, reserved: 3, replicas: { api: 6, worker: 3, scheduler: 1, pools } });
    assert.equal(bad.ok, false); assert.match(bad.message, /6 api x 15/);
  });
  it('an undeclared fleet is reported as "not proven", never as OK', () => {
    const r = evaluateCapacity({ maxConnections: 100, reserved: 3, replicas: {} });
    assert.equal(r.declared, false); assert.match(r.message, /cannot be proven/);
  });
});

describe('check-db-capacity CLI (pre-deploy gate)', () => {
  const run = (...a) => spawnSync('node', ['scripts/check-db-capacity.mjs', ...a], { env: { ...process.env, DATABASE_URL: '', LOG_LEVEL: 'silent' }, encoding: 'utf8' });
  it('exits 0 when the fleet fits, 1 when it does not, 1 when nothing is declared', () => {
    assert.equal(run('--api', '3', '--worker', '3', '--scheduler', '1', '--max-connections', '100').status, 0);
    const over = run('--api', '8', '--worker', '6', '--scheduler', '1', '--max-connections', '100'); assert.equal(over.status, 1); assert.match(over.stdout, /FAIL/);
    assert.equal(run('--max-connections', '100').status, 1);
  });
});

describe('against real PostgreSQL', { skip: !PG }, () => {
  const env = (extra) => ({ ...process.env, DATABASE_URL: PG, LOG_LEVEL: 'error', SEED: 'false', JUDGE0_URL: 'http://127.0.0.1:1', JWT_SECRET: 'capacity-test-secret-capacity-test-secret', REDIS_URL: '', ...extra });
  const start = (port, extra) => { const p = spawn('node', ['src/server.js'], { env: env({ ROLE: 'api', PORT: String(port), ...extra }), stdio: ['ignore', 'pipe', 'pipe'] }); p.err = ''; p.stderr.on('data', (d) => { p.err += d; }); p.stdout.on('data', (d) => { p.err += d; }); procs.push(p); return p; };
  const live = async (port) => { for (let i = 0; i < 80; i++) { try { if ((await fetch(`http://127.0.0.1:${port}/api/v1/health/live`)).status === 200) return true; } catch { /* not yet */ } await wait(250); } return false; };

  it('production REFUSES TO START when the declared fleet cannot fit in max_connections', async () => {
    const p = start(3171, { NODE_ENV: 'production', TRUST_PROXY: '1', EXPECTED_API_REPLICAS: '40', EXPECTED_WORKER_REPLICAS: '10' });
    for (let i = 0; i < 80 && p.exitCode === null; i++) await wait(250);
    assert.equal(p.exitCode, 1, 'process exited with failure'); assert.match(p.err, /connection budget exceeded.*40 api x 15/s);
  });

  it('production starts when the declared fleet fits', async () => {
    const p = start(3172, { NODE_ENV: 'production', TRUST_PROXY: '1', EXPECTED_API_REPLICAS: '2', EXPECTED_WORKER_REPLICAS: '2', EXPECTED_SCHEDULER_REPLICAS: '1' });
    assert.ok(await live(3172), p.err); assert.equal(p.exitCode, null);
  });

  it('MEASURED: 3 API replicas under 300 simultaneous requests each never hold more connections than pool size x replicas', async () => {
    procs.forEach((p) => p.kill('SIGKILL')); procs.length = 0; await wait(1500);   // earlier servers must not be counted
    const ports = [3173, 3174, 3175];
    ports.forEach((port) => start(port, { DB_POOL_MAX: '6' }));
    for (const port of ports) assert.ok(await live(port));
    const probe = new pg.Client({ connectionString: PG }); await probe.connect();
    let peak = 0, stop = false;
    const sampler = (async () => { while (!stop) { peak = Math.max(peak, (await probe.query(`SELECT COUNT(*)::int AS n FROM pg_stat_activity WHERE application_name = 'sodak-api'`)).rows[0].n); await wait(5); } })();
    const burst = ports.flatMap((port) => Array.from({ length: 300 }, () => fetch(`http://127.0.0.1:${port}/api/v1/health`).then((r) => r.status, () => 0)));
    const codes = await Promise.all(burst); stop = true; await sampler;
    assert.ok(codes.every((c) => c === 200 || c === 503), `unexpected: ${[...new Set(codes)]}`);
    assert.ok(codes.filter((c) => c === 200).length >= 880, 'the pool queues requests instead of failing them');
    assert.ok(peak <= 3 * 6, `PostgreSQL saw ${peak} connections from 3 replicas with pool 6 (limit 18)`);
    assert.ok(peak >= 6, `the burst must really use the pools (peak ${peak})`);
    console.log(`      3 replicas x pool 6 under 900 requests: PostgreSQL saw at most ${peak} connections (limit 18)`);
    await probe.end();
  });
});
