// What a worker does when it can no longer be sure it owns a job (lease taken over, or heartbeats failing).
import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { startHarness } from '../test-support/harness.mjs';

const h = await startHarness({ LEASE_SECONDS: '6', MAX_ATTEMPTS: '3', WORKER_POLL_MS: '300' }); // heartbeat every 2 s
const { call, newUser, query, worker } = h;
const { submissionRepository: repo } = h;
after(() => h.stop());

// Runs instantly on the samples; Judge0 (the mock) takes `seconds` longer on the hidden testcases.
const slow = (seconds) => `n=int(input())\nprint("Even" if n%2==0 else "Odd")\n# MOCK_DELAY_MS=${seconds * 1000}`;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function submit(user, code) {
  const run = await call('POST', '/api/v1/problems/even-or-odd/run', { token: user.token, body: { languageId: 1, sourceCode: code } });
  const sub = await call('POST', '/api/v1/problems/even-or-odd/submissions', { token: user.token, body: { languageId: 1, sourceCode: code, verifiedRunId: run.json.runId } });
  assert.equal(sub.status, 202, JSON.stringify(sub.json));
  return sub.json.submissionId;
}
const row = async (id) => (await query('SELECT execution_status, locked_by, attempts, verdict FROM submissions WHERE submission_id = $1', [id])).rows[0];
const untilActive = async (n, ms) => { const end = Date.now() + ms; while (worker.active !== n && Date.now() < end) await wait(50); return worker.active === n; };

describe('worker after a heartbeat problem', () => {
  it('stops judging as soon as the lease is taken over, and saves nothing', async () => {
    const u = await newUser('steal');
    const id = await submit(u, slow(6));
    assert.ok(await untilActive(1, 4000), 'worker should have claimed the job');
    await wait(300);
    const t0 = Date.now();
    await query(`UPDATE submissions SET locked_by = 'another-worker' WHERE submission_id = $1`, [id]); // someone else now owns it
    assert.ok(await untilActive(0, 5000), 'worker should stop');
    const stoppedAfter = Date.now() - t0;
    assert.ok(stoppedAfter < 4500, `stopped after ${stoppedAfter} ms, long before the 6 s job would have ended`);
    const r = await row(id);
    assert.equal(r.locked_by, 'another-worker'); assert.equal(r.execution_status, 'PROCESSING'); // untouched
    assert.equal((await query('SELECT COUNT(*)::int AS n FROM submission_testcase_results WHERE submission_id = $1', [id])).rows[0].n, 0);
    await query(`UPDATE submissions SET execution_status = 'COMPLETED' WHERE submission_id = $1`, [id]); // clean up for the next test
  });

  it('gives up when heartbeats keep failing, hands the job back, and a healthy heartbeat then completes it exactly once', async () => {
    const real = repo.heartbeat;
    const u = await newUser('blip');
    const id = await submit(u, slow(5));
    assert.ok(await untilActive(1, 4000));
    repo.heartbeat = async () => { throw new Error('database unreachable'); }; // simulate a database outage seen by the heartbeat only
    const t0 = Date.now();
    assert.ok(await untilActive(0, 9000), 'worker should self-fence');
    const after = Date.now() - t0;
    repo.heartbeat = real; // the outage is over
    assert.ok(after < 5500, `self-fenced after ${after} ms (60% of the 6 s lease is 3.6 s)`);
    // The job went back to the queue (or is already being re-judged) and finishes correctly, once.
    const end = Date.now() + 25000; let r;
    do { await wait(300); r = await row(id); } while (r.execution_status !== 'COMPLETED' && Date.now() < end);
    assert.equal(r.verdict, 'ACCEPTED'); assert.equal(r.attempts, 2);
    assert.equal((await query('SELECT COUNT(*)::int AS n FROM submission_testcase_results WHERE submission_id = $1', [id])).rows[0].n, 6);
  });
});
