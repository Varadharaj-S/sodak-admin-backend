// Requirement 8: queue backpressure and execution-capacity monitoring.
import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { startHarness } from '../test-support/harness.mjs';

const h = await startHarness({ QUEUE_SHED_PRACTICE_DEPTH: '5', QUEUE_MAX_DEPTH: '8', MAX_PENDING_PER_USER: '50', METRICS_TOKEN: 'bp-metrics-token', USER_LIMIT_PER_MIN: '100000', REGISTER_IP_LIMIT_HOUR: '100000', IP_LIMIT_PER_MIN: '100000' }, { worker: false });
const { call, newUser, query } = h;
after(() => h.stop());
const GOOD = 'n=int(input())\nprint("Even" if n%2==0 else "Odd")';
const SUM = 'print(sum(int(c) for c in input().strip()))';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const metrics = async () => (await fetch(`${h.base}/metrics`, { headers: { authorization: 'Bearer bp-metrics-token' } })).text();
const gauge = (text, name, labels = '') => Number(new RegExp(`^${name}${labels.replace(/[{}"]/g, (c) => `\\${c}`)} ([0-9.e+-]+)$`, 'm').exec(text)?.[1] ?? NaN);

describe('queue backpressure', () => {
  let cid, contestUsers = [];
  it('practice submissions are accepted up to QUEUE_SHED_PRACTICE_DEPTH, then refused with 503 + Retry-After and nothing is stored', async () => {
    const users = await Promise.all(Array.from({ length: 7 }, () => newUser('bp')));
    const runs = await Promise.all(users.map((u) => call('POST', '/api/v1/problems/even-or-odd/run', { token: u.token, body: { languageId: 1, sourceCode: GOOD } })));
    const out = [];
    for (let i = 0; i < 7; i++) { out.push(await call('POST', '/api/v1/problems/even-or-odd/submissions', { token: users[i].token, headers: { 'idempotency-key': `bp-${i}-${Date.now()}-k` }, body: { languageId: 1, sourceCode: GOOD, verifiedRunId: runs[i].json.runId } })); }
    assert.deepEqual(out.map((r) => r.status), [202, 202, 202, 202, 202, 503, 503], 'the 6th and 7th are shed');
    const shed = out[5]; assert.equal(shed.json.error.code, 'SERVICE_BUSY'); assert.ok(Number(shed.headers.get('retry-after')) >= 5);
    assert.equal((await query(`SELECT COUNT(*)::int AS n FROM submissions WHERE execution_status = 'QUEUED'`)).rows[0].n, 5, 'a shed submission is never stored');
  });

  it('an idempotent replay of an ALREADY ACCEPTED submission is never shed', async () => {
    const u = await newUser('bpr'); const run = (await call('POST', '/api/v1/problems/even-or-odd/run', { token: u.token, body: { languageId: 1, sourceCode: GOOD } })).json.runId;
    await query(`UPDATE submissions SET execution_status = 'COMPLETED', verdict = 'ACCEPTED', locked_by = NULL`);   // empty the queue, take one real submission
    h.submissionRepository._depth = null; await wait(10);
    const key = `replay-${Date.now()}-key`;
    const first = await call('POST', '/api/v1/problems/even-or-odd/submissions', { token: u.token, headers: { 'idempotency-key': key }, body: { languageId: 1, sourceCode: GOOD, verifiedRunId: run } });
    assert.equal(first.status, 202);
    for (let i = 0; i < 6; i++) await query(`INSERT INTO submissions (problem_id, candidate_id, language_id, verified_run_id, source_code, source_hash, execution_status, submitted_at)
      SELECT problem_id, candidate_id, language_id, verified_run_id, source_code, source_hash, 'QUEUED', NOW() FROM submissions WHERE submission_id = $1`, [first.json.submissionId]);
    h.submissionRepository._depth = null;
    const replay = await call('POST', '/api/v1/problems/even-or-odd/submissions', { token: u.token, headers: { 'idempotency-key': key }, body: { languageId: 1, sourceCode: GOOD, verifiedRunId: run } });
    assert.equal(replay.status, 202); assert.equal(replay.headers.get('idempotent-replayed'), 'true');
    assert.equal(replay.json.submissionId, first.json.submissionId);
  });

  it('contest submissions are shed LAST: still accepted above the practice limit, refused only at QUEUE_MAX_DEPTH', async () => {
    const author = (await query(`SELECT user_id FROM users WHERE email = 'author@sodak.dev'`)).rows[0].user_id;
    cid = (await query(`INSERT INTO contests (contest_name, author_id, registration_start, registration_end, start_time, end_time, status)
      VALUES ('bp', $1, NOW() - interval '1 day', NOW() + interval '1 hour', NOW() - interval '5 minutes', NOW() + interval '2 hours', 'RUNNING') RETURNING contest_id`, [author])).rows[0].contest_id;
    await query(`INSERT INTO contest_problems (contest_id, problem_id, problem_order, points) SELECT $1, problem_id, 1, 100 FROM problems WHERE slug = 'contest-sum-of-digits'`, [cid]);
    contestUsers = await Promise.all(Array.from({ length: 4 }, () => newUser('bpc')));
    for (const u of contestUsers) await call('POST', `/api/v1/contests/${cid}/registrations`, { token: u.token });
    const runs = await Promise.all(contestUsers.map((u) => call('POST', `/api/v1/contests/${cid}/problems/contest-sum-of-digits/run`, { token: u.token, body: { languageId: 1, sourceCode: SUM } })));
    const depth = (await query(`SELECT COUNT(*)::int AS n FROM submissions WHERE execution_status = 'QUEUED'`)).rows[0].n;   // 8 from the previous test
    assert.ok(depth >= 5 && depth < 8, `queue is above the practice limit and below the hard limit (${depth})`);
    h.submissionRepository._depth = null;
    const res = [];
    for (let i = 0; i < 4; i++) res.push(await call('POST', `/api/v1/contests/${cid}/problems/contest-sum-of-digits/submissions`, { token: contestUsers[i].token, headers: { 'idempotency-key': `c-${i}-${Date.now()}-k` }, body: { languageId: 1, sourceCode: SUM, verifiedRunId: runs[i].json.runId } }));
    assert.equal(res[0].status, 202, 'a contest submission is accepted although practice would be shed');
    assert.ok(res.some((r) => r.status === 503), `and once the queue reaches QUEUE_MAX_DEPTH even contest submissions get 503: ${res.map((r) => r.status)}`);
  });

  it('draining the queue restores service by itself (no restart, no manual reset)', async () => {
    await query(`UPDATE submissions SET execution_status = 'COMPLETED', verdict = 'ACCEPTED' WHERE execution_status = 'QUEUED'`);
    await wait(1100);   // the depth is cached for 1 s
    const u = await newUser('bpd'); const run = (await call('POST', '/api/v1/problems/even-or-odd/run', { token: u.token, body: { languageId: 1, sourceCode: GOOD } })).json.runId;
    assert.equal((await call('POST', '/api/v1/problems/even-or-odd/submissions', { token: u.token, body: { languageId: 1, sourceCode: GOOD, verifiedRunId: run } })).status, 202);
  });
});

describe('capacity monitoring (what Prometheus scrapes)', () => {
  it('exposes queue depth, oldest waiting age, shed counts, Run admission, Judge0 slots and DB connections', async () => {
    const { registerCapacityMetrics } = await import('../src/monitoring/capacity.js');
    registerCapacityMetrics({});
    await query(`UPDATE submissions SET submitted_at = NOW() - INTERVAL '90 seconds', execution_status = 'QUEUED', retry_at = NULL, locked_by = NULL WHERE submission_id = (SELECT MAX(submission_id) FROM submissions)`);
    await wait(2100);
    const m = await metrics();
    assert.ok(gauge(m, 'submission_queue_depth') >= 1, 'queue depth');
    assert.ok(gauge(m, 'submission_queue_oldest_age_seconds') >= 85, `oldest waiting age ${gauge(m, 'submission_queue_oldest_age_seconds')}`);
    assert.ok(gauge(m, 'submission_backpressure_rejected_total', '{kind="practice"}') >= 2, 'practice submissions shed counter');
    assert.ok(gauge(m, 'submission_backpressure_rejected_total', '{kind="contest"}') >= 1, 'contest submissions shed counter');
    for (const name of ['run_admission_inflight{scope="local"}', 'run_admission_limit{scope="global"}', 'judge0_slots_limit{scope="local"}', 'judge0_slots_waiting', 'redis_up', 'submission_processing']) assert.ok(m.includes(name) || m.includes(name.split('{')[0]), `${name} is exported`);
  });
  it('the alert rules file is valid YAML and covers every capacity signal', async () => {
    const YAML = (await import('yaml')).default; const fs = await import('node:fs');
    const doc = YAML.parse(fs.readFileSync('deploy/prometheus-alerts.yml', 'utf8'));
    const rules = doc.groups.flatMap((g) => g.rules);
    assert.ok(rules.length >= 10 && rules.every((r) => r.alert && r.expr && r.for && r.annotations?.summary));
    const exprs = rules.map((r) => r.expr).join('\n');
    for (const metric of ['submission_queue_oldest_age_seconds', 'submission_queue_depth', 'judge0_slots_in_use', 'redis_up', 'db_pool_connections', 'db_server_connections', 'submission_backpressure_rejected_total', 'run_admission_rejected_total', 'worker_lease_events_total']) assert.ok(exprs.includes(metric), `no alert uses ${metric}`);
  });
});
