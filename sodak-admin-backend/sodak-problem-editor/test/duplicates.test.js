// Requirement 12: concurrent submissions and duplicate results. Three competing workers, 24 candidates, real PostgreSQL when
// TEST_DATABASE_URL is set (the guarantees below rest on SKIP LOCKED, row locks and unique constraints, which PGlite also has).
import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { startHarness } from '../test-support/harness.mjs';

const h = await startHarness({ MAX_PENDING_PER_USER: '6', WORKER_CONCURRENCY: '2', WORKER_POLL_MS: '200', USER_LIMIT_PER_MIN: '100000', IP_LIMIT_PER_MIN: '100000', REGISTER_IP_LIMIT_HOUR: '100000' }, { worker: false });
const { call, newUser, query, submissionRepository: repo, withTransaction } = h;
const { SubmissionWorker } = await import('../src/workers/submissionWorker.js');
const { problemRepository } = await import('../src/modules/problems/repository.js');
const workers = [];
after(async () => { await Promise.all(workers.map((w) => w.stop(1000))); await h.stop(); });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const GOOD = 'n=int(input())\nprint("Even" if n%2==0 else "Odd")';
const mockStats = async () => (await fetch(`${process.env.JUDGE0_URL}/__stats`, { headers: { 'x-auth-token': 'test-token' } })).json();
const prob = (await query(`SELECT problem_id FROM problems WHERE slug = 'even-or-odd'`)).rows[0].problem_id;
const NCASES = (await problemRepository.allTestcases(prob)).length;
const verifiedRun = async (u, code = GOOD) => (await call('POST', '/api/v1/problems/even-or-odd/run', { token: u.token, body: { languageId: 1, sourceCode: code } })).json.runId;
const submit = (u, runId, key, code = GOOD) => call('POST', '/api/v1/problems/even-or-odd/submissions', { token: u.token, headers: key ? { 'idempotency-key': key } : {}, body: { languageId: 1, sourceCode: code, verifiedRunId: runId } });
const open = async () => (await query(`SELECT COUNT(*)::int AS n FROM submissions WHERE execution_status IN ('QUEUED','PROCESSING')`)).rows[0].n;

describe('concurrent submissions', () => {
  it('one Idempotency-Key sent 18 times at once (the per-minute submit limit is 20) creates exactly one submission', async () => {
    const u = await newUser('idem'); const runId = await verifiedRun(u);
    const res = await Promise.all(Array.from({ length: 18 }, () => submit(u, runId, 'same-key-for-everyone-1')));
    assert.ok(res.every((r) => r.status === 202), JSON.stringify(res.map((r) => r.status)));
    assert.equal(new Set(res.map((r) => r.json.submissionId)).size, 1, 'every response names the same submission');
    assert.equal(res.filter((r) => r.headers.get('idempotent-replayed') === 'true').length, 17);
    assert.equal((await query('SELECT COUNT(*)::int AS n FROM submissions WHERE candidate_id = $1', [u.userId])).rows[0].n, 1);
  });

  it('the same key reused for DIFFERENT code is refused, never silently merged', async () => {
    const u = await newUser('idem2'); const r1 = await verifiedRun(u); const r2 = await verifiedRun(u, `${GOOD}\n# other`);
    assert.equal((await submit(u, r1, 'reused-key-12345')).status, 202);
    const clash = await submit(u, r2, 'reused-key-12345', `${GOOD}\n# other`);
    assert.equal(clash.status, 422); assert.equal(clash.json.error.code, 'IDEMPOTENCY_KEY_REUSED');
  });

  it('20 simultaneous submits (distinct keys) by one candidate: exactly MAX_PENDING are accepted, the rest are refused', async () => {
    const u = await newUser('cap'); const runId = await verifiedRun(u);
    const res = await Promise.all(Array.from({ length: 20 }, (_, i) => submit(u, runId, `cap-key-${i}-${Date.now()}`)));
    assert.equal(res.filter((r) => r.status === 202).length, 6, JSON.stringify(res.map((r) => r.status)));
    assert.ok(res.filter((r) => r.status !== 202).every((r) => r.status === 429 && r.json.error.code === 'TOO_MANY_PENDING'));
    assert.equal((await query('SELECT COUNT(*)::int AS n FROM submissions WHERE candidate_id = $1', [u.userId])).rows[0].n, 6);
  });
});

describe('three workers competing for 72+ submissions', () => {
  it('judges every submission exactly once: no double claim, no double execution, no duplicate or missing results', async () => {
    const users = await Promise.all(Array.from({ length: 24 }, (_, i) => newUser(`w${i}`)));
    const runs = await Promise.all(users.map((u) => verifiedRun(u)));
    // 24 candidates x 3 simultaneous submissions. Workers are not running yet, so everything queues at once and then all three workers race.
    const created = await Promise.all(users.flatMap((u, i) => [0, 1, 2].map((k) => submit(u, runs[i], `dup-${i}-${k}-${Date.now()}`))));
    assert.ok(created.every((r) => r.status === 202), JSON.stringify(created.filter((r) => r.status !== 202).map((r) => [r.status, r.json])));
    const ids = created.map((r) => r.json.submissionId);
    assert.equal(new Set(ids).size, 72);

    // submissions left queued by the earlier tests of this file are judged too, so count ALL waiting work
    const allIds = (await query(`SELECT submission_id FROM submissions WHERE execution_status = 'QUEUED'`)).rows.map((r) => r.submission_id);
    assert.ok(allIds.length >= 72);
    await fetch(`${process.env.JUDGE0_URL}/__reset`, { method: 'POST', headers: { 'x-auth-token': 'test-token' } });
    const before = await mockStats(); assert.equal(before.batches, 0);
    const claims = new Map(); const claimedBy = new Map();
    const original = repo.claimNext.bind(repo);
    repo.claimNext = async (workerId, ...rest) => { const job = await original(workerId, ...rest); if (job) { claims.set(job.submission_id, (claims.get(job.submission_id) ?? 0) + 1); claimedBy.set(workerId, (claimedBy.get(workerId) ?? 0) + 1); } return job; };
    for (let i = 0; i < 3; i++) { const w = new SubmissionWorker(); w.start(); workers.push(w); }

    const N = allIds.length;
    const end = Date.now() + 200_000; while ((await query(`SELECT COUNT(*)::int AS n FROM submissions WHERE submission_id = ANY($1) AND execution_status IN ('QUEUED','PROCESSING')`, [allIds])).rows[0].n > 0 && Date.now() < end) await wait(300);
    repo.claimNext = original;

    const subs = (await query(`SELECT submission_id, execution_status, verdict, attempts, locked_by, lease_expires_at FROM submissions WHERE submission_id = ANY($1)`, [allIds])).rows;
    assert.equal(subs.length, N);
    assert.ok(subs.every((s) => s.execution_status === 'COMPLETED' && s.verdict === 'ACCEPTED'), JSON.stringify(subs.filter((s) => s.verdict !== 'ACCEPTED').slice(0, 3)));
    assert.ok(subs.every((s) => s.attempts === 1), 'no submission needed (or got) a second attempt');
    assert.ok(subs.every((s) => s.locked_by === null && s.lease_expires_at === null), 'no lease left behind');
    assert.ok(allIds.every((id) => claims.get(id) === 1), `every submission was claimed exactly once: ${[...claims].filter(([, n]) => n !== 1).slice(0, 3)}`);
    assert.ok(claimedBy.size >= 2, `the work really was shared between workers: ${JSON.stringify([...claimedBy.values()])}`);

    const per = (await query(`SELECT submission_id, COUNT(*)::int AS n, COUNT(DISTINCT testcase_id)::int AS d FROM submission_testcase_results WHERE submission_id = ANY($1) GROUP BY 1`, [allIds])).rows;
    assert.equal(per.length, N, 'every submission has results');
    assert.ok(per.every((p) => p.n === NCASES && p.d === NCASES), `each submission has exactly ${NCASES} results, one per testcase`);

    const stats = await mockStats();
    assert.equal(stats.batches, N * Math.ceil(NCASES / 20), `Judge0 executed each submission once (${stats.batches} batches)`);
    assert.equal(stats.executions, N * NCASES);
    console.log(`      ${N} submissions, 3 workers (${[...claimedBy.values()].join('/')} jobs each), ${stats.executions} executions, 0 duplicates`);
  });

  it('never exposes hidden testcases through the submission result', async () => {
    const u = await newUser('hid'); const runId = await verifiedRun(u);
    const id = (await submit(u, runId, `hid-${Date.now()}-key`)).json.submissionId;
    const r = (await call('GET', `/api/v1/submissions/${id}?wait=20`, { token: u.token })).json;
    assert.equal(r.executionStatus, 'COMPLETED');
    const hidden = r.results.filter((x) => x.hidden);
    assert.ok(hidden.length > 0, 'the problem has hidden testcases');
    for (const x of hidden) assert.deepEqual(Object.keys(x).sort(), ['hidden', 'order', 'status', 'testcaseId', 'timeMs'], 'a hidden case reveals only its verdict');
    const hiddenInputs = (await query('SELECT input_data, expected_output FROM testcases WHERE problem_id = $1 AND is_hidden', [prob])).rows;
    const blob = JSON.stringify(r);
    for (const t of hiddenInputs) assert.ok(!blob.includes(`"expectedOutput":${JSON.stringify(t.expected_output)}`) || !r.results.some((x) => x.hidden && x.expectedOutput === t.expected_output));
  });
});

describe('fencing: a worker that lost its lease can never write results', () => {
  it('two workers finishing the same submission at the same instant: only the lease owner writes, results are not duplicated', async () => {
    await Promise.all(workers.map((w) => w.stop(500))); workers.length = 0;   // the real workers must not touch this one: it is handled by hand
    const u = await newUser('fence'); const runId = await verifiedRun(u);
    const id = (await submit(u, runId, `fence-${Date.now()}-key`)).json.submissionId;
    // take it as worker A, let A's lease expire, and let B take it over
    const a = await repo.claimNext('worker-A', 60, 0); assert.equal(a.submission_id, id);
    await query(`UPDATE submissions SET lease_expires_at = NOW() - INTERVAL '1 second' WHERE submission_id = $1`, [id]);
    assert.equal((await repo.reapExpired(3)).requeued.length, 1);
    const b = await repo.claimNext('worker-B', 60, 0); assert.equal(b.submission_id, id);
    const tcs = await problemRepository.allTestcases(prob);
    const results = tcs.map((t) => ({ testcaseId: t.testcase_id, status: 'PASSED', timeMs: 1, memoryKb: 1, actualOutput: t.expected_output, errorMessage: null }));
    const finishAs = (worker) => withTransaction(async (q) => {
      if (!(await repo.lockForFinish(q, id, worker))) return `${worker}:fenced`;
      await repo.insertResults(q, id, prob, results);
      await repo.insertResults(q, id, prob, results);                       // a repeated insert must change nothing
      await repo.finish(q, id, { executionStatus: 'COMPLETED', verdict: 'ACCEPTED', score: 100, timeMs: 1, memoryKb: 1 });
      return `${worker}:saved`;
    });
    const out = await Promise.all([finishAs('worker-A'), finishAs('worker-B'), finishAs('worker-A'), finishAs('worker-B')]);
    assert.deepEqual(out.filter((o) => o.endsWith(':saved')), ['worker-B:saved'], JSON.stringify(out));
    assert.equal(out.filter((o) => o === 'worker-A:fenced').length, 2);
    const n = (await query('SELECT COUNT(*)::int AS n FROM submission_testcase_results WHERE submission_id = $1', [id])).rows[0].n;
    assert.equal(n, NCASES);
  });
});
