// Connection pool behaviour on real PostgreSQL (skipped on the embedded database, which has no pool).
//   TEST_DATABASE_URL=postgres://... npm test
import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { startHarness } from '../test-support/harness.mjs';

const REAL = Boolean(process.env.TEST_DATABASE_URL);
const h = await startHarness({ DB_POOL_MAX: '4', DB_STATEMENT_TIMEOUT_MS: '600', SLOW_QUERY_MS: '100000' }, { worker: false });
const { call, newUser, query, withTransaction } = h;
const { poolStats } = await import('../src/config/db.js');
after(() => h.stop());
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const settled = async () => { for (let i = 0; i < 60; i++) { const p = poolStats(); if (p.waiting === 0 && p.total === p.idle) return p; await wait(50); } return poolStats(); };

describe('database pool', { skip: !REAL }, () => {
  it('serves 400 simultaneous requests through a pool of 4 connections: they queue, none fail, none time out', async () => {
    const users = await Promise.all(Array.from({ length: 5 }, () => newUser('pool')));
    const cid = (await query(`SELECT contest_id FROM contests WHERE contest_name = 'Weekly Warm-up'`)).rows[0].contest_id;
    const paths = ['/api/v1/contests', `/api/v1/contests/${cid}`, '/api/v1/problems?limit=12', '/api/v1/tags', `/api/v1/contests/${cid}/leaderboard?limit=20`];
    let peakWaiting = 0, peakTotal = 0;
    const probe = setInterval(() => { const p = poolStats(); peakWaiting = Math.max(peakWaiting, p.waiting); peakTotal = Math.max(peakTotal, p.total); }, 3);
    const t0 = performance.now();
    const res = await Promise.all(Array.from({ length: 400 }, (_, i) => call('GET', paths[i % paths.length], { token: users[i % users.length].token })));
    const ms = performance.now() - t0;
    clearInterval(probe);
    const bad = res.filter((r) => r.status !== 200);
    assert.equal(bad.length, 0, `failed: ${JSON.stringify(bad.slice(0, 2).map((r) => [r.status, r.json]))}`);
    assert.ok(peakTotal <= 4, `pool grew to ${peakTotal}`);
    assert.ok(peakWaiting > 0, 'with 400 requests and 4 connections some requests must have waited');
    assert.ok(ms < 20000, `took ${ms} ms`);
    const p = await settled();
    assert.deepEqual([p.waiting, p.total - p.idle], [0, 0], 'every connection is back in the pool afterwards');
    console.log(`      400 requests in ${ms.toFixed(0)} ms through ${peakTotal} connections, peak ${peakWaiting} waiting`);
  });

  it('does not leak connections when transactions fail, whatever the reason', async () => {
    const outcomes = await Promise.allSettled(Array.from({ length: 80 }, (_, i) => withTransaction(async (q) => {
      await q('SELECT 1');
      if (i % 3 === 0) throw new Error('application error inside the transaction');
      if (i % 3 === 1) await q('SELECT * FROM table_that_does_not_exist'); // database error inside the transaction
      return 'ok';
    })));
    assert.equal(outcomes.filter((o) => o.status === 'fulfilled').length, 26); // i % 3 === 2 for i in 0..79
    const p = await settled();
    assert.deepEqual([p.waiting, p.total - p.idle], [0, 0]);
    assert.equal((await query('SELECT 1 AS ok')).rows[0].ok, 1); // and the pool still works
  });

  it('cancels a query that runs longer than DB_STATEMENT_TIMEOUT_MS and returns the connection', async () => {
    const t0 = Date.now();
    await assert.rejects(query('SELECT pg_sleep(3)'), /statement timeout/i);
    assert.ok(Date.now() - t0 < 2000, 'cancelled long before the 3 seconds');
    const p = await settled();
    assert.deepEqual([p.waiting, p.total - p.idle], [0, 0]);
  });

  it('a stuck transaction holding every connection delays other requests but does not break them', async () => {
    const holders = Array.from({ length: 4 }, () => withTransaction(async (q) => { await q('SELECT 1'); await wait(700); }));
    await wait(50);
    const t0 = Date.now();
    const r = await call('GET', '/api/v1/tags'); // the lookup cache may answer without the database, so also do a real query
    const q = await query('SELECT 1 AS ok');
    assert.equal(r.status, 200); assert.equal(q.rows[0].ok, 1);
    assert.ok(Date.now() - t0 >= 400, 'the real query had to wait for a free connection');
    await Promise.all(holders);
  });
});
