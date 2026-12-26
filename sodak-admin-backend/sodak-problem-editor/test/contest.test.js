// npm test : contest candidate side (12 endpoints), scoring, penalty, ranking, finish, lifecycle.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { startHarness } from '../test-support/harness.mjs';

const h = await startHarness();
const { call, newUser, query } = h;
after(() => h.stop());

const C = '/api/v1/contests';
const SUM = 'contest-sum-of-digits', ROT = 'contest-rotate-array', GCD = 'contest-gcd-of-array';
const THREE = [[SUM, 100], [ROT, 150], [GCD, 250]];
const GOOD_SUM = 'print(sum(int(c) for c in input().strip()))';
// Passes both samples (123 -> 6, 9 -> 9) but is wrong on hidden testcases.
const CHEAT_SUM = 'n = input().strip()\nprint(6 if n == "123" else 9)';
const GOOD_GCD = 'import math\nn = int(input())\nprint(math.gcd(*map(int, input().split())))';

async function makeContest({ name, reg, start, end, status, isPublic = true, picks = THREE }) {
  const author = (await query(`SELECT user_id FROM users WHERE email = 'author@sodak.dev'`)).rows[0].user_id;
  const cid = (await query(
    `INSERT INTO contests (contest_name, author_id, registration_start, registration_end, start_time, end_time, status, is_public)
     VALUES ($1, $2, NOW() + $3::interval, NOW() + $4::interval, NOW() + $5::interval, NOW() + $6::interval, $7, $8) RETURNING contest_id`,
    [name, author, reg[0], reg[1], start, end, status, isPublic],
  )).rows[0].contest_id;
  let order = 1;
  for (const [slug, points] of picks) {
    await query('INSERT INTO contest_problems (contest_id, problem_id, problem_order, points) SELECT $1, problem_id, $3, $4 FROM problems WHERE slug = $2', [cid, slug, order++, points]);
  }
  return cid;
}
const forceRegister = async (cid, userId) => {
  await query('INSERT INTO contest_registrations (contest_id, candidate_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [cid, userId]);
  await query('INSERT INTO contest_standings (contest_id, candidate_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [cid, userId]);
};
const live = (name) => makeContest({ name, reg: ['-1 day', '1 hour'], start: '-30 minutes', end: '2 hours', status: 'RUNNING' });

// run + submit + wait for the verdict
async function solve(user, cid, slug, code, languageId = 1) {
  const run = await call('POST', `${C}/${cid}/problems/${slug}/run`, { token: user.token, body: { languageId, sourceCode: code } });
  assert.equal(run.status, 200, JSON.stringify(run.json));
  const sub = await call('POST', `${C}/${cid}/problems/${slug}/submissions`, { token: user.token, body: { languageId, sourceCode: code, verifiedRunId: run.json.runId } });
  assert.equal(sub.status, 202, JSON.stringify(sub.json));
  return (await call('GET', `/api/v1/submissions/${sub.json.submissionId}?wait=20`, { token: user.token })).json;
}

describe('catalogue and overview', () => {
  let draft, priv, sprint;
  before(async () => {
    draft = await makeContest({ name: 'Draft contest', reg: ['-1 day', '1 hour'], start: '-30 minutes', end: '2 hours', status: 'DRAFT' });
    priv = await makeContest({ name: 'Private contest', reg: ['-1 day', '1 hour'], start: '-30 minutes', end: '2 hours', status: 'RUNNING', isPublic: false });
    sprint = (await query(`SELECT contest_id FROM contests WHERE contest_name = 'Sunday Sprint'`)).rows[0].contest_id;
  });

  it('lists upcoming, live and finished contests, hides drafts and private ones, and filters by status', async () => {
    const all = (await call('GET', `${C}?limit=50`)).json.items;
    const names = all.map((c) => c.name);
    for (const n of ['Weekly Warm-up', 'Sunday Sprint', 'Autumn Cup']) assert.ok(names.includes(n), n);
    assert.ok(!names.includes('Draft contest') && !names.includes('Private contest'));
    const statuses = Object.fromEntries(all.map((c) => [c.name, c.status]));
    assert.deepEqual([statuses['Weekly Warm-up'], statuses['Sunday Sprint'], statuses['Autumn Cup']], ['RUNNING', 'SCHEDULED', 'COMPLETED']);
    const running = (await call('GET', `${C}?status=RUNNING&limit=50`)).json.items;
    assert.ok(running.length >= 1 && running.every((c) => c.status === 'RUNNING'));
    assert.equal((await call('GET', `${C}?status=NOPE`)).status, 400);
  });
  it('pages through the list with a cursor, without gaps or repeats', async () => {
    const seen = []; let cursor; let pages = 0;
    do {
      const r = (await call('GET', `${C}?limit=2${cursor ? `&cursor=${cursor}` : ''}`)).json;
      seen.push(...r.items.map((c) => c.contestId)); cursor = r.nextCursor; pages++;
    } while (cursor && pages < 20);
    assert.equal(new Set(seen).size, seen.length);
    const total = (await call('GET', `${C}?limit=50`)).json.items.length;
    assert.equal(seen.length, total);
    assert.equal((await call('GET', `${C}?cursor=garbage`)).status, 400);
  });
  it('shows an overview with registration state, and 404 for drafts and private contests', async () => {
    const u = await newUser();
    assert.equal((await call('GET', `${C}/${sprint}`)).status, 401);
    const d = (await call('GET', `${C}/${sprint}`, { token: u.token })).json;
    assert.equal(d.status, 'SCHEDULED'); assert.equal(d.isRegistered, false); assert.equal(d.canRegister, true); assert.equal(d.problemCount, 3);
    assert.ok(d.serverTime);
    assert.equal((await call('GET', `${C}/${draft}`, { token: u.token })).status, 404);
    assert.equal((await call('GET', `${C}/${priv}`, { token: u.token })).status, 404);
    assert.equal((await call('GET', `${C}/999999`, { token: u.token })).status, 404);
    assert.equal((await call('GET', `${C}/abc`, { token: u.token })).status, 400);
  });
});

describe('registration', () => {
  it('registers once, cancels before the start, and can register again', async () => {
    const sprint = (await query(`SELECT contest_id FROM contests WHERE contest_name = 'Sunday Sprint'`)).rows[0].contest_id;
    const u = await newUser();
    assert.equal((await call('POST', `${C}/${sprint}/registrations`, { token: u.token })).status, 201);
    assert.equal((await call('POST', `${C}/${sprint}/registrations`, { token: u.token })).json.error.code, 'ALREADY_REGISTERED');
    assert.equal((await call('GET', `${C}/${sprint}`, { token: u.token })).json.isRegistered, true);
    assert.equal((await call('DELETE', `${C}/${sprint}/registrations/me`, { token: u.token })).json.status, 'CANCELLED');
    assert.equal((await call('DELETE', `${C}/${sprint}/registrations/me`, { token: u.token })).json.error.code, 'NOT_REGISTERED');
    assert.equal((await call('POST', `${C}/${sprint}/registrations`, { token: u.token })).status, 201);
  });
  it('cannot cancel once the contest has started', async () => {
    const cid = await live('Cancel too late'); const u = await newUser();
    assert.equal((await call('POST', `${C}/${cid}/registrations`, { token: u.token })).status, 201);
    assert.equal((await call('DELETE', `${C}/${cid}/registrations/me`, { token: u.token })).json.error.code, 'CONTEST_STARTED');
  });
  it('enforces the registration window and refuses finished contests', async () => {
    const u = await newUser();
    const closed = await makeContest({ name: 'Reg closed', reg: ['-1 day', '-10 minutes'], start: '-30 minutes', end: '2 hours', status: 'RUNNING' });
    const early = await makeContest({ name: 'Reg not open', reg: ['1 hour', '2 hours'], start: '3 hours', end: '5 hours', status: 'SCHEDULED' });
    const over = await makeContest({ name: 'Over', reg: ['-3 days', '-2 days'], start: '-2 days', end: '-1 day', status: 'COMPLETED' });
    assert.equal((await call('POST', `${C}/${closed}/registrations`, { token: u.token })).json.error.code, 'REGISTRATION_CLOSED');
    assert.equal((await call('POST', `${C}/${early}/registrations`, { token: u.token })).json.error.code, 'REGISTRATION_NOT_OPEN');
    assert.equal((await call('POST', `${C}/${over}/registrations`, { token: u.token })).json.error.code, 'CONTEST_ENDED');
  });
  it('allows late registration while a running contest still has its window open', async () => {
    const cid = await live('Late join'); const u = await newUser();
    assert.equal((await call('POST', `${C}/${cid}/registrations`, { token: u.token })).status, 201);
  });
});

describe('arena: problems and status', () => {
  let live1, u;
  before(async () => { live1 = await live('Arena'); u = await newUser(); });

  it('needs registration, and the contest to have started', async () => {
    assert.equal((await call('GET', `${C}/${live1}/problems`, { token: u.token })).status, 403);
    const sprint = (await query(`SELECT contest_id FROM contests WHERE contest_name = 'Sunday Sprint'`)).rows[0].contest_id;
    await call('POST', `${C}/${sprint}/registrations`, { token: u.token });
    assert.equal((await call('GET', `${C}/${sprint}/problems`, { token: u.token })).json.error.code, 'CONTEST_NOT_STARTED');
  });
  it('lists ordered problems with contest points and opens one without leaking hidden testcases', async () => {
    await call('POST', `${C}/${live1}/registrations`, { token: u.token });
    const list = (await call('GET', `${C}/${live1}/problems`, { token: u.token })).json;
    assert.deepEqual(list.items.map((p) => [p.order, p.slug, p.points]), [[1, SUM, 100], [2, ROT, 150], [3, GCD, 250]]);
    const p = (await call('GET', `${C}/${live1}/problems/${ROT}`, { token: u.token })).json;
    assert.equal(p.samples.length, 2); assert.equal(p.contest.points, 150); assert.equal(p.contest.canSubmit, true);
    assert.ok(!JSON.stringify(p).includes('"hidden"'));
    assert.equal((await call('GET', `${C}/${live1}/problems/even-or-odd`, { token: u.token })).status, 404); // not part of this contest
    assert.equal((await call('GET', `/api/v1/problems/${ROT}`, { token: u.token })).status, 404); // private: only reachable through the contest
  });
  it('lets registered candidates read the problems of a finished contest', async () => {
    const over = await makeContest({ name: 'Finished readable', reg: ['-3 days', '-2 days'], start: '-2 days', end: '-1 day', status: 'COMPLETED' });
    await forceRegister(over, u.userId);
    assert.equal((await call('GET', `${C}/${over}/problems`, { token: u.token })).json.status, 'COMPLETED');
  });
  it('starts every problem as UNATTEMPTED', async () => {
    const s = (await call('GET', `${C}/${live1}/me/status`, { token: u.token })).json;
    assert.deepEqual(s.problems.map((p) => p.state), ['UNATTEMPTED', 'UNATTEMPTED', 'UNATTEMPTED']);
    assert.equal(s.totalScore, 0);
  });
});

describe('competing, scoring and ranking', () => {
  let cid, a, b, c, d;
  before(async () => {
    cid = await live('Ranking');
    [a, b, c, d] = await Promise.all([newUser('a'), newUser('b'), newUser('c'), newUser('d')]);
    for (const u of [a, b, c, d]) assert.equal((await call('POST', `${C}/${cid}/registrations`, { token: u.token })).status, 201);
  });

  it('judges a contest submission in the background and updates the standing', async () => {
    const sub = await solve(a, cid, SUM, GOOD_SUM);
    assert.equal(sub.verdict, 'ACCEPTED'); assert.equal(sub.contestId, cid);
    const me = (await call('GET', `${C}/${cid}/leaderboard/me`, { token: a.token })).json;
    assert.equal(me.totalScore, 100); assert.equal(me.solvedCount, 1); assert.equal(me.rank, 1);
    assert.ok(me.penaltySeconds >= 1700 && me.penaltySeconds < 1900, `penalty ${me.penaltySeconds}`); // ~30 minutes after the start
    const st = (await call('GET', `${C}/${cid}/me/status`, { token: a.token })).json;
    assert.deepEqual(st.problems.map((p) => p.state), ['SOLVED', 'UNATTEMPTED', 'UNATTEMPTED']);
    assert.equal(st.problems[0].attempts, 1);
  });
  it('adds 20 minutes of penalty for each wrong attempt made before the accepted one', async () => {
    const wrong = await solve(b, cid, SUM, CHEAT_SUM);
    assert.equal(wrong.verdict, 'WRONG_ANSWER');
    const afterWrong = (await call('GET', `${C}/${cid}/leaderboard/me`, { token: b.token })).json;
    assert.equal(afterWrong.solvedCount, 0); assert.equal(afterWrong.penaltySeconds, 0); // unsolved problems add no penalty
    assert.equal((await solve(b, cid, SUM, GOOD_SUM)).verdict, 'ACCEPTED');
    const me = (await call('GET', `${C}/${cid}/leaderboard/me`, { token: b.token })).json;
    assert.equal(me.solvedCount, 1);
    assert.ok(me.penaltySeconds >= 1700 + 1200 && me.penaltySeconds < 1900 + 1200, `penalty ${me.penaltySeconds}`);
  });
  it('ranks by score, then penalty, with tied participants sharing a rank', async () => {
    await solve(c, cid, SUM, GOOD_SUM); await solve(c, cid, GCD, GOOD_GCD); // c: 350 points, 2 solved
    const board = (await call('GET', `${C}/${cid}/leaderboard?limit=10`, { token: d.token })).json;
    const rows = board.items.map((r) => [r.rank, r.totalScore, r.solvedCount]);
    assert.deepEqual(rows, [[1, 350, 2], [2, 100, 1], [3, 100, 1], [4, 0, 0]]); // c, a (earlier), b (wrong attempt), d
    assert.ok(board.items.find((r) => r.isMe)); assert.equal(board.items[3].isMe, true);
    assert.match(board.items[0].name, /^Tester U\.$/); // last name shortened
  });
  it('gives tied zero-score participants the same rank', async () => {
    const e = await newUser('e');
    assert.equal((await call('POST', `${C}/${cid}/registrations`, { token: e.token })).status, 201);
    // Leaderboard pages are cached for 2 s during live contests (by design), so a new participant appears within 2 s.
    const stale = (await call('GET', `${C}/${cid}/leaderboard?limit=10`, { token: e.token })).json.items.length;
    assert.ok(stale === 4 || stale === 5);
    await new Promise((r) => setTimeout(r, 2200));
    const ranks = (await call('GET', `${C}/${cid}/leaderboard?limit=10`, { token: e.token })).json.items.map((r) => r.rank);
    assert.deepEqual(ranks, [1, 2, 3, 4, 4]);
    assert.equal((await call('GET', `${C}/${cid}/leaderboard/me`, { token: e.token })).json.rank, 4);
  });
  it('pages the leaderboard with a cursor', async () => {
    const p1 = (await call('GET', `${C}/${cid}/leaderboard?limit=2`, { token: a.token })).json;
    assert.equal(p1.items.length, 2); assert.ok(p1.nextCursor);
    const p2 = (await call('GET', `${C}/${cid}/leaderboard?limit=2&cursor=${p1.nextCursor}`, { token: a.token })).json;
    assert.equal(p2.items.length, 2);
    assert.ok(p2.items[0].rank >= p1.items[1].rank);
  });
  it('refuses a verified run from another context (practice or a different contest)', async () => {
    const other = await live('Other contest'); await call('POST', `${C}/${other}/registrations`, { token: a.token });
    const run = await call('POST', `${C}/${other}/problems/${ROT}/run`, { token: a.token, body: { languageId: 1, sourceCode: 'print(1)' } });
    const bad = await call('POST', `${C}/${cid}/problems/${ROT}/submissions`, { token: a.token, body: { languageId: 1, sourceCode: 'print(1)', verifiedRunId: run.json.runId } });
    assert.equal(bad.status, 409); assert.equal(bad.json.error.code, 'RUN_REQUIRED');
  });
  it('closes the arena outside the window: before start, after the end', async () => {
    const early = await makeContest({ name: 'Not yet', reg: ['-1 day', '1 hour'], start: '1 hour', end: '3 hours', status: 'SCHEDULED' });
    const over = await makeContest({ name: 'Just ended', reg: ['-3 days', '-2 days'], start: '-2 days', end: '-1 day', status: 'COMPLETED' });
    await call('POST', `${C}/${early}/registrations`, { token: a.token }); await forceRegister(over, a.userId);
    const body = { languageId: 1, sourceCode: GOOD_SUM };
    assert.equal((await call('POST', `${C}/${early}/problems/${SUM}/run`, { token: a.token, body })).json.error.code, 'CONTEST_NOT_STARTED');
    assert.equal((await call('POST', `${C}/${over}/problems/${SUM}/run`, { token: a.token, body })).json.error.code, 'CONTEST_NOT_RUNNING');
    assert.equal((await call('POST', `${C}/${over}/problems/${SUM}/submissions`, { token: a.token, body: { ...body, verifiedRunId: 1 } })).json.error.code, 'CONTEST_NOT_RUNNING');
  });
  it('lets a candidate finish early without affecting anyone else (GAP-02)', async () => {
    const f = await call('POST', `${C}/${cid}/finish`, { token: d.token });
    assert.equal(f.status, 200); assert.ok(f.json.finishedAt);
    assert.equal((await call('POST', `${C}/${cid}/finish`, { token: d.token })).json.error.code, 'ALREADY_FINISHED');
    const body = { languageId: 1, sourceCode: GOOD_SUM };
    assert.equal((await call('POST', `${C}/${cid}/problems/${SUM}/run`, { token: d.token, body })).json.error.code, 'CONTEST_FINISHED');
    assert.equal((await call('POST', `${C}/${cid}/problems/${SUM}/run`, { token: a.token, body })).status, 200); // a is unaffected
    assert.equal((await call('GET', `${C}/${cid}`, { token: a.token })).json.status, 'RUNNING'); // the contest itself is untouched
    assert.equal((await call('GET', `${C}/${cid}`, { token: d.token })).json.hasFinished, true);
    assert.equal((await call('GET', `${C}/${cid}/leaderboard/me`, { token: d.token })).status, 200); // still ranked
  });
  it('cannot finish before the contest runs, or without registering', async () => {
    const sprint = (await query(`SELECT contest_id FROM contests WHERE contest_name = 'Sunday Sprint'`)).rows[0].contest_id;
    const u = await newUser(); await call('POST', `${C}/${sprint}/registrations`, { token: u.token });
    assert.equal((await call('POST', `${C}/${sprint}/finish`, { token: u.token })).json.error.code, 'CONTEST_NOT_RUNNING');
    assert.equal((await call('POST', `${C}/${cid}/finish`, { token: (await newUser()).token })).status, 403);
  });
  it('keeps contest submissions out of the practice history', async () => {
    const hist = await call('GET', `/api/v1/problems/even-or-odd/submissions`, { token: a.token });
    assert.equal(hist.status, 200);
    assert.ok(hist.json.items.every((s) => s.submissionId));
    assert.equal((await query(`SELECT COUNT(*)::int AS n FROM submissions WHERE contest_id IS NOT NULL AND candidate_id = $1`, [a.userId])).rows[0].n >= 1, true);
  });
});

describe('lifecycle', () => {
  it('derives the state from the clock immediately, and the ticker then persists and announces the transitions', async () => {
    const starting = await makeContest({ name: 'Starting', reg: ['-1 day', '30 minutes'], start: '-5 minutes', end: '1 hour', status: 'SCHEDULED' });
    const ending = await makeContest({ name: 'Ending', reg: ['-1 day', '-3 hours'], start: '-3 hours', end: '-1 minute', status: 'RUNNING' });
    const u = await newUser();
    assert.equal((await call('GET', `${C}/${starting}`, { token: u.token })).json.status, 'RUNNING'); // before any tick
    assert.equal((await call('GET', `${C}/${ending}`, { token: u.token })).json.status, 'COMPLETED');
    const events = []; const on = (n) => (e) => events.push([n, e.contestId]);
    const s = on('started'), e = on('ended'); h.eventBus.on('contest.started', s); h.eventBus.on('contest.ended', e);
    const out = await new h.ContestLifecycle().tick();
    h.eventBus.off('contest.started', s); h.eventBus.off('contest.ended', e);
    assert.ok(out.started.includes(starting) && out.ended.includes(ending));
    assert.ok(events.some((x) => x[0] === 'started' && x[1] === starting) && events.some((x) => x[0] === 'ended' && x[1] === ending));
    const rows = (await query('SELECT contest_id, status FROM contests WHERE contest_id = ANY($1)', [[starting, ending]])).rows;
    assert.deepEqual(Object.fromEntries(rows.map((r) => [r.contest_id, r.status])), { [starting]: 'RUNNING', [ending]: 'COMPLETED' });
    assert.deepEqual(await new h.ContestLifecycle().tick(), { started: [], ended: [] }); // idempotent
  });
});
