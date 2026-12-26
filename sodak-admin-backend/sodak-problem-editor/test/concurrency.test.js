// Races around contest registration, cancel, finish and submit. Run on real PostgreSQL too:  TEST_DATABASE_URL=postgres://...
import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { startHarness } from '../test-support/harness.mjs';

const h = await startHarness({ MAX_PENDING_PER_USER: '50' }, { worker: false });
const { call, newUser, query, withTransaction } = h;
const { contestRepository } = await import('../src/modules/contests/repository.js');
after(() => h.stop());

const C = '/api/v1/contests';
const THREE = [['contest-sum-of-digits', 100], ['contest-rotate-array', 150], ['contest-gcd-of-array', 250]];
const GOOD_SUM = 'print(sum(int(c) for c in input().strip()))';

async function contest(name, { reg = ['-1 day', '1 hour'], start = '-30 minutes', end = '2 hours', status = 'RUNNING' } = {}) {
  const author = (await query(`SELECT user_id FROM users WHERE email = 'author@sodak.dev'`)).rows[0].user_id;
  const cid = (await query(
    `INSERT INTO contests (contest_name, author_id, registration_start, registration_end, start_time, end_time, status)
     VALUES ($1,$2, NOW() + $3::interval, NOW() + $4::interval, NOW() + $5::interval, NOW() + $6::interval, $7) RETURNING contest_id`,
    [name, author, reg[0], reg[1], start, end, status])).rows[0].contest_id;
  let order = 1;
  for (const [slug, points] of THREE) await query('INSERT INTO contest_problems (contest_id, problem_id, problem_order, points) SELECT $1, problem_id, $3, $4 FROM problems WHERE slug = $2', [cid, slug, order++, points]);
  return cid;
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

describe('registration races', () => {
  it('registers a candidate exactly once even if the button is pressed 20 times at the same instant', async () => {
    const cid = await contest('Double click'); const u = await newUser();
    const res = await Promise.all(Array.from({ length: 20 }, () => call('POST', `${C}/${cid}/registrations`, { token: u.token })));
    assert.equal(res.filter((r) => r.status === 201).length, 1);
    assert.ok(res.filter((r) => r.status !== 201).every((r) => r.json.error.code === 'ALREADY_REGISTERED'));
    assert.equal((await query('SELECT COUNT(*)::int AS n FROM contest_registrations WHERE contest_id = $1 AND candidate_id = $2', [cid, u.userId])).rows[0].n, 1);
    assert.equal((await query('SELECT COUNT(*)::int AS n FROM contest_standings WHERE contest_id = $1 AND candidate_id = $2', [cid, u.userId])).rows[0].n, 1);
  });
  it('refuses a registration that reaches the database after the registration deadline', async () => {
    const cid = await contest('Reg deadline', { reg: ['-1 day', '1500 milliseconds'] }); const u = await newUser();
    await wait(1900); // the deadline has passed; skip the API pre-check on purpose: the persistence layer alone must refuse
    const out = await contestRepository.register(cid, u.userId);
    assert.equal(out?.reject, 'REGISTRATION_CLOSED');
    assert.equal((await query('SELECT COUNT(*)::int AS n FROM contest_registrations WHERE contest_id = $1', [cid])).rows[0].n, 0);
  });
  it('refuses registration for a contest that was cancelled or ended after the pre-check', async () => {
    const cid = await contest('Cancelled midway'); const u = await newUser();
    await query(`UPDATE contests SET status = 'CANCELLED' WHERE contest_id = $1`, [cid]);
    assert.ok((await contestRepository.register(cid, u.userId))?.reject);
  });
  it('refuses to cancel a registration once the contest has started, even if the pre-check passed earlier', async () => {
    const cid = await contest('Cancel boundary', { reg: ['-1 day', '1 hour'], start: '1500 milliseconds', end: '2 hours', status: 'SCHEDULED' }); const u = await newUser();
    assert.equal((await call('POST', `${C}/${cid}/registrations`, { token: u.token })).status, 201);
    await wait(1900);
    const out = await contestRepository.cancel(cid, u.userId);
    assert.equal(out?.reject, 'CONTEST_STARTED');
    assert.equal((await query('SELECT status FROM contest_registrations WHERE contest_id = $1 AND candidate_id = $2', [cid, u.userId])).rows[0].status, 'REGISTERED');
  });
});

describe('Finish and Submit race', () => {
  it('never accepts a submission after the candidate finished (30 rounds of simultaneous Finish + Submit)', async () => {
    let acceptedBefore = 0, refusedAfter = 0;
    for (let round = 0; round < 30; round++) {
      const cid = await contest(`Finish race ${round}`); const u = await newUser('fin');
      await call('POST', `${C}/${cid}/registrations`, { token: u.token });
      const run = await call('POST', `${C}/${cid}/problems/contest-sum-of-digits/run`, { token: u.token, body: { languageId: 1, sourceCode: GOOD_SUM } });
      const submit = () => call('POST', `${C}/${cid}/problems/contest-sum-of-digits/submissions`, { token: u.token, body: { languageId: 1, sourceCode: GOOD_SUM, verifiedRunId: run.json.runId } });
      const [fin, ...subs] = await Promise.all([call('POST', `${C}/${cid}/finish`, { token: u.token }), submit(), submit(), submit(), submit()]);
      assert.equal(fin.status, 200, JSON.stringify(fin.json));
      const bad = (await query(
        `SELECT s.submission_id FROM submissions s JOIN contest_registrations r ON r.contest_id = s.contest_id AND r.candidate_id = s.candidate_id
          WHERE s.contest_id = $1 AND s.candidate_id = $2 AND s.submitted_at > r.finished_at`, [cid, u.userId])).rows;
      assert.equal(bad.length, 0, `round ${round}: ${bad.length} submission(s) accepted after Finish`);
      acceptedBefore += subs.filter((s) => s.status === 202).length;
      refusedAfter += subs.filter((s) => s.status === 409 && s.json.error.code === 'CONTEST_FINISHED').length;
      assert.ok(subs.every((s) => s.status === 202 || (s.status === 409 && s.json.error.code === 'CONTEST_FINISHED')), JSON.stringify(subs.map((s) => [s.status, s.json?.error?.code])));
    }
    assert.ok(acceptedBefore + refusedAfter === 120);
  });
  it('lets only one of several simultaneous Finish requests succeed', async () => {
    const cid = await contest('Finish twice'); const u = await newUser();
    await call('POST', `${C}/${cid}/registrations`, { token: u.token });
    const res = await Promise.all(Array.from({ length: 8 }, () => call('POST', `${C}/${cid}/finish`, { token: u.token })));
    assert.equal(res.filter((r) => r.status === 200).length, 1);
    assert.ok(res.filter((r) => r.status !== 200).every((r) => r.json.error.code === 'ALREADY_FINISHED'));
  });
  it('Finish waits for the same per-candidate lock that Submit holds (so the two can never interleave)', async () => {
    const cid = await contest('Lock sharing'); const u = await newUser();
    await call('POST', `${C}/${cid}/registrations`, { token: u.token });
    let finished = false;
    await withTransaction(async (q) => {
      await q('SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))', [`submit:${u.userId}`]); // what enqueueAtomic holds while it checks and inserts
      const f = contestRepository.finish(cid, u.userId).then((r) => { finished = true; return r; });
      await wait(400);
      assert.equal(finished, false, 'Finish must wait while a Submit transaction holds the candidate lock');
      globalThis.__pendingFinish = f;
    });
    assert.ok((await globalThis.__pendingFinish).finishedAt);
  });
});
