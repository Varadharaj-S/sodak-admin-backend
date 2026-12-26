// Reliability under load: atomic limits, admission control, worker leases and fencing, fair scheduling, rate-limit policy.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { startHarness } from '../test-support/harness.mjs';
import { QueueTimeoutError, Semaphore } from '../src/utils/semaphore.js';

const REDIS = process.env.TEST_REDIS_URL || '';
const h = await startHarness({
  MAX_PENDING_PER_USER: '3', RUN_MAX_INFLIGHT: '3', RUN_MAX_PER_USER: '1', LOGIN_MAX_FAILURES: '100', LOGIN_ACCOUNT_LIMIT_15M: '10',
  CONTEST_PRIORITY_BOOST_SECONDS: '30', ...(REDIS ? { REDIS_URL: REDIS } : {}),
}, { worker: false }); // no background worker: these tests drive the queue by hand
const { call, newUser, query, submissionRepository: repo, submissionService, withTransaction } = h;
after(() => h.stop());

const SLOW = 'import time\ntime.sleep(1.0)\nn=int(input())\nprint("Even" if n%2==0 else "Odd")';
const FAST = 'n=int(input())\nprint("Even" if n%2==0 else "Odd")';
const C = '/api/v1/contests';
const THREE = [['contest-sum-of-digits', 100], ['contest-rotate-array', 150], ['contest-gcd-of-array', 250]];
const body = (code) => ({ languageId: 1, sourceCode: code });

async function liveContest(name, { end = '2 hours', reg = ['-1 day', '1 hour'] } = {}) {
  const author = (await query(`SELECT user_id FROM users WHERE email = 'author@sodak.dev'`)).rows[0].user_id;
  const cid = (await query(
    `INSERT INTO contests (contest_name, author_id, registration_start, registration_end, start_time, end_time, status)
     VALUES ($1,$2, NOW() + $3::interval, NOW() + $4::interval, NOW() - interval '30 minutes', NOW() + $5::interval, 'RUNNING') RETURNING contest_id`,
    [name, author, reg[0], reg[1], end],
  )).rows[0].contest_id;
  let order = 1;
  for (const [slug, points] of THREE) await query('INSERT INTO contest_problems (contest_id, problem_id, problem_order, points) SELECT $1, problem_id, $3, $4 FROM problems WHERE slug = $2', [cid, slug, order++, points]);
  return cid;
}
const practiceSubmit = async (u, code = FAST) => {
  const run = await call('POST', '/api/v1/problems/even-or-odd/run', { token: u.token, body: body(code) });
  const sub = await call('POST', '/api/v1/problems/even-or-odd/submissions', { token: u.token, body: { ...body(code), verifiedRunId: run.json.runId } });
  assert.equal(sub.status, 202, JSON.stringify(sub.json));
  return sub.json.submissionId;
};

describe('semaphore', () => {
  it('serves official submissions before interactive runs, and lets a run give up waiting', async () => {
    const sem = new Semaphore(1);
    const hold = await sem.acquire(); // occupy the only slot
    const order = [];
    const run = sem.run(async () => order.push('run'), { priority: 1 });
    const submit = sem.run(async () => order.push('submit'), { priority: 0 });
    hold();
    await Promise.all([run, submit]);
    assert.deepEqual(order, ['submit', 'run']);
    const busy = await sem.acquire();
    await assert.rejects(sem.run(async () => {}, { priority: 1, maxWaitMs: 50 }), QueueTimeoutError);
    assert.equal(sem.queued, 0); // the timed-out waiter removed itself
    busy();
  });
});

describe('Run admission control', () => {
  it('never admits more than RUN_MAX_INFLIGHT simultaneous runs, however they arrive', async () => {
    const users = await Promise.all(Array.from({ length: 8 }, (_, i) => newUser('adm' + i)));
    const res = await Promise.all(users.map((u) => call('POST', '/api/v1/problems/even-or-odd/run', { token: u.token, body: body(SLOW) })));
    const ok = res.filter((r) => r.status === 200).length, busy = res.filter((r) => r.status === 503);
    assert.equal(ok, 3); assert.equal(busy.length, 5);
    assert.equal(busy[0].json.error.code, 'SERVICE_BUSY'); assert.ok(busy[0].headers.get('retry-after'));
    const after = await call('POST', '/api/v1/problems/even-or-odd/run', { token: users[0].token, body: body(FAST) });
    assert.equal(after.status, 200); // capacity is released afterwards
  });
  it('allows one simultaneous Run per candidate (double clicks do not pile up)', async () => {
    const u = await newUser('dbl');
    const res = await Promise.all([1, 2, 3].map(() => call('POST', '/api/v1/problems/even-or-odd/run', { token: u.token, body: body(SLOW) })));
    assert.deepEqual(res.map((r) => r.status).sort(), [200, 429, 429]);
    assert.equal(res.find((r) => r.status === 429).json.error.code, 'RUN_IN_PROGRESS');
  });
});

describe('atomic submission admission', () => {
  it('never exceeds the pending limit when many submits arrive at the same instant', async () => {
    const u = await newUser('pend');
    const run = await call('POST', '/api/v1/problems/even-or-odd/run', { token: u.token, body: body(FAST) });
    for (let round = 0; round < 2; round++) {
      await query(`UPDATE submissions SET execution_status = 'COMPLETED' WHERE candidate_id = $1`, [u.userId]); // reset between rounds
      const res = await Promise.all(Array.from({ length: 9 }, () => call('POST', '/api/v1/problems/even-or-odd/submissions', { token: u.token, body: { ...body(FAST), verifiedRunId: run.json.runId } })));
      assert.equal(res.filter((r) => r.status === 202).length, 3, `round ${round}: ${res.map((r) => r.status)}`);
      assert.equal(res.filter((r) => r.json?.error?.code === 'TOO_MANY_PENDING').length, 6);
    }
  });
  it('returns the original submission for a repeated Idempotency-Key even when sent simultaneously', async () => {
    const u = await newUser('idem');
    const run = await call('POST', '/api/v1/problems/even-or-odd/run', { token: u.token, body: body(FAST) });
    const res = await Promise.all(Array.from({ length: 6 }, () => call('POST', '/api/v1/problems/even-or-odd/submissions', { token: u.token, body: { ...body(FAST), verifiedRunId: run.json.runId }, headers: { 'idempotency-key': 'same-key-0001' } })));
    assert.equal(new Set(res.map((r) => r.json.submissionId)).size, 1);
    assert.equal((await query(`SELECT COUNT(*)::int AS n FROM submissions WHERE candidate_id = $1`, [u.userId])).rows[0].n, 1);
  });
  it('enforces the contest deadline at the moment the database accepts the submission', async () => {
    const cid = await liveContest('Ends soon', { end: '2 seconds', reg: ['-1 day', '1 second'] });
    const u = await newUser('late');
    await call('POST', `${C}/${cid}/registrations`, { token: u.token });
    const run = await call('POST', `${C}/${cid}/problems/contest-sum-of-digits/run`, { token: u.token, body: body('print(sum(int(c) for c in input().strip()))') });
    assert.equal(run.json.passedAllSamples, true);
    const problem = (await query(`SELECT * FROM problems WHERE slug = 'contest-sum-of-digits'`)).rows[0];
    const user = { userId: u.userId, roles: ['CANDIDATE'] };
    const args = [user, 'contest-sum-of-digits', { ...body('print(sum(int(c) for c in input().strip()))'), verifiedRunId: run.json.runId }, undefined, { contestId: cid, problem }];
    await new Promise((r) => setTimeout(r, 2600)); // the contest is over now
    // Skip the API pre-check on purpose: the persistence layer alone must refuse it.
    await assert.rejects(submissionService.submit(...args), (e) => e.code === 'CONTEST_NOT_RUNNING');
    assert.equal((await query(`SELECT COUNT(*)::int AS n FROM submissions WHERE candidate_id = $1`, [u.userId])).rows[0].n, 0);
  });
  it('stores contest submissions with the same clock reading used for the deadline check', async () => {
    const cid = await liveContest('Clock'); const u = await newUser('clock');
    await call('POST', `${C}/${cid}/registrations`, { token: u.token });
    const code = 'print(sum(int(c) for c in input().strip()))';
    const run = await call('POST', `${C}/${cid}/problems/contest-sum-of-digits/run`, { token: u.token, body: body(code) });
    const sub = await call('POST', `${C}/${cid}/problems/contest-sum-of-digits/submissions`, { token: u.token, body: { ...body(code), verifiedRunId: run.json.runId } });
    assert.equal(sub.status, 202);
    const row = (await query(`SELECT s.submitted_at <= c.end_time AND s.submitted_at >= c.start_time AS inside FROM submissions s JOIN contests c USING (contest_id) WHERE s.submission_id = $1`, [sub.json.submissionId])).rows[0];
    assert.equal(row.inside, true);
  });
});

describe('worker leases and fencing', () => {
  let id;
  before(async () => {
    await query(`UPDATE submissions SET execution_status = 'COMPLETED' WHERE execution_status IN ('QUEUED','PROCESSING')`); // clean slate
    id = await practiceSubmit(await newUser('lease'));
  });
  const state = async () => (await query('SELECT execution_status, locked_by, attempts FROM submissions WHERE submission_id = $1', [id])).rows[0];
  const claimOurs = async (worker) => repo.claimNext(worker, 60, 30);

  it('a worker owns the job while its lease is valid and renews it with heartbeats', async () => {
    const a = await claimOurs('worker-A');
    assert.equal(a.submission_id, id); assert.equal((await state()).locked_by, 'worker-A');
    const before = (await query('SELECT lease_expires_at FROM submissions WHERE submission_id = $1', [id])).rows[0].lease_expires_at;
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(await repo.heartbeat(id, 'worker-A', 120), true);
    const renewed = (await query('SELECT lease_expires_at FROM submissions WHERE submission_id = $1', [id])).rows[0].lease_expires_at;
    assert.ok(new Date(renewed) > new Date(before));
    assert.equal(await repo.heartbeat(id, 'worker-B', 120), false); // somebody else cannot renew it
  });
  it('does NOT take over a job whose worker is slow but still sending heartbeats', async () => {
    const { requeued, failed } = await repo.reapExpired(3);
    assert.ok(!requeued.includes(id) && !failed.some((f) => f.submission_id === id));
    assert.equal((await state()).execution_status, 'PROCESSING');
  });
  it('recovers a job only after its lease expired, and the old worker can no longer save a result (fencing)', async () => {
    await query(`UPDATE submissions SET lease_expires_at = NOW() - interval '1 second' WHERE submission_id = $1`, [id]); // worker A "died"
    const { requeued } = await repo.reapExpired(3);
    assert.ok(requeued.includes(id)); assert.equal((await state()).execution_status, 'QUEUED');
    const b = await claimOurs('worker-B'); assert.equal(b.attempts, 2);
    // worker A wakes up late and tries to save its result:
    const aSaved = await withTransaction((q) => repo.lockForFinish(q, id, 'worker-A'));
    assert.equal(aSaved, false);
    // worker B, the real owner, can:
    const tc = (await query('SELECT testcase_id FROM testcases WHERE problem_id = $1 LIMIT 1', [b.problem_id])).rows[0].testcase_id;
    const result = [{ testcaseId: tc, status: 'PASSED', timeMs: 1, memoryKb: 1, actualOutput: 'x', errorMessage: null }];
    const bSaved = await withTransaction(async (q) => {
      if (!(await repo.lockForFinish(q, id, 'worker-B'))) return false;
      await repo.insertResults(q, id, b.problem_id, result);
      await repo.finish(q, id, { executionStatus: 'COMPLETED', verdict: 'ACCEPTED', score: 100, timeMs: 1, memoryKb: 1 });
      return true;
    });
    assert.equal(bSaved, true);
    assert.equal((await state()).execution_status, 'COMPLETED');
    // saving the same result again is harmless (idempotent insert)
    await withTransaction((q) => repo.insertResults(q, id, b.problem_id, result));
    assert.equal((await query('SELECT COUNT(*)::int AS n FROM submission_testcase_results WHERE submission_id = $1', [id])).rows[0].n, 1);
  });
  it('fails a job that keeps killing its workers instead of retrying forever, and returns jobs on graceful shutdown', async () => {
    const id2 = await practiceSubmit(await newUser('crash'));
    await query(`UPDATE submissions SET execution_status = 'PROCESSING', locked_by = 'dead', attempts = 3, lease_expires_at = NOW() - interval '1 second' WHERE submission_id = $1`, [id2]);
    const { failed } = await repo.reapExpired(3);
    assert.ok(failed.some((f) => f.submission_id === id2));
    const row = (await query('SELECT execution_status, verdict FROM submissions WHERE submission_id = $1', [id2])).rows[0];
    assert.deepEqual([row.execution_status, row.verdict], ['FAILED', 'INTERNAL_ERROR']);
    const id3 = await practiceSubmit(await newUser('stop'));
    await query(`UPDATE submissions SET execution_status = 'PROCESSING', locked_by = 'worker-Z', attempts = 1 WHERE submission_id = $1`, [id3]);
    assert.ok(await repo.releaseAll('worker-Z') >= 1);
    assert.deepEqual((await query('SELECT execution_status, attempts FROM submissions WHERE submission_id = $1', [id3])).rows[0], { execution_status: 'QUEUED', attempts: 0 });
  });
});

describe('fair scheduling between contests and practice', () => {
  it('serves contest jobs first, but never starves practice jobs that have waited longer', async () => {
    await query(`UPDATE submissions SET execution_status = 'COMPLETED' WHERE execution_status IN ('QUEUED','PROCESSING')`); // clean slate
    const [pu, cu] = await Promise.all([newUser('prac'), newUser('cont')]);
    const cid = await liveContest('Fair'); await call('POST', `${C}/${cid}/registrations`, { token: cu.token });
    const code = 'print(sum(int(c) for c in input().strip()))';
    const run = await call('POST', `${C}/${cid}/problems/contest-sum-of-digits/run`, { token: cu.token, body: body(code) });
    const practiceId = await practiceSubmit(pu);
    const contestId = (await call('POST', `${C}/${cid}/problems/contest-sum-of-digits/submissions`, { token: cu.token, body: { ...body(code), verifiedRunId: run.json.runId } })).json.submissionId;
    // practice arrived first (a moment earlier), but the contest job is boosted
    const first = await repo.claimNext('w', 60, 30);
    assert.equal(first.submission_id, contestId);
    await repo.requeue(contestId, 'w', 0);
    // now the practice job has waited 90 s: it outranks a brand new contest job
    await query(`UPDATE submissions SET submitted_at = NOW() - interval '90 seconds' WHERE submission_id = $1`, [practiceId]);
    const second = await repo.claimNext('w', 60, 30);
    assert.equal(second.submission_id, practiceId);
  });
});

describe('rate limit policy', () => {
  it('limits failed logins per ACCOUNT, so one account cannot be guessed but classmates on the same IP are unaffected', async () => {
    const victim = await newUser('victim'); const mate = await newUser('mate');
    const attempt = (email, password) => call('POST', '/api/v1/auth/login', { body: { email, password } });
    for (let i = 0; i < 10; i++) assert.equal((await attempt(victim.email, 'wrong-password')).status, 401);
    const blocked = await attempt(victim.email, 'wrong-password');
    assert.equal(blocked.status, 429); assert.equal(blocked.json.error.code, 'RATE_LIMITED');
    assert.equal((await attempt(mate.email, 'password123')).status, 200); // same IP, different account
  });
  it('does not count successful logins against the account limit', async () => {
    const u = await newUser('ok');
    for (let i = 0; i < 12; i++) assert.equal((await call('POST', '/api/v1/auth/login', { body: { email: u.email, password: 'password123' } })).status, 200);
  });
});

describe('Judge0 adapter', () => {
  it('runs more than 20 testcases (several batches in parallel) and keeps the results in order', async () => {
    const inputs = Array.from({ length: 47 }, (_, i) => `case-${i}\n`);
    const out = await h.getExecutor().executeMany({ judge0LanguageId: 71, sourceCode: 'print(input())', inputs, timeLimitMs: 2000 });
    assert.equal(out.results.length, 47);
    out.results.forEach((r, i) => assert.equal(r.stdout.trim(), `case-${i}`));
  });
});

describe('shared state across API servers (needs TEST_REDIS_URL)', { skip: !REDIS }, () => {
  it('shares rate-limit counters, so adding API servers does not multiply the limit', async () => {
    const { default: Redis } = await import('ioredis'); const rc = new Redis(REDIS); await rc.flushdb(); await rc.quit();
    const second = h.startServer();
    try {
      const u = await newUser('shared');
      const hit = (b) => fetch(`${b}/api/v1/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: u.email, password: 'nope-nope' }) }).then((r) => r.status);
      const codes = [];
      for (let i = 0; i < 6; i++) { codes.push(await hit(h.base)); codes.push(await hit(second.base)); } // 12 attempts alternating between two servers
      assert.equal(codes.filter((c) => c === 401).length, 10); // the 10-attempt limit holds across both servers
      assert.equal(codes.filter((c) => c === 429).length, 2);
    } finally { second.srv.close(); }
  });
  it('shares the leaderboard cache between servers', async () => {
    const cid = await liveContest('Shared board'); const u = await newUser('board');
    await call('POST', `${C}/${cid}/registrations`, { token: u.token });
    const second = h.startServer();
    try {
      const get = (b) => fetch(`${b}${C}/${cid}/leaderboard?limit=5`, { headers: { authorization: `Bearer ${u.token}` } }).then((r) => r.json());
      const a = await get(h.base);
      await query('UPDATE contest_standings SET total_score = 321 WHERE contest_id = $1', [cid]);
      const b = await get(second.base); // different server, but the page was cached by the first one
      assert.deepEqual(b.items.map((x) => x.totalScore), a.items.map((x) => x.totalScore));
      await new Promise((r) => setTimeout(r, 2300));
      assert.equal((await get(second.base)).items[0].totalScore, 321);
    } finally { second.srv.close(); }
  });
});
