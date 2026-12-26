// k6 load test for a live contest.  Prepare data first:  DATABASE_URL=... node scripts/prepare-loadtest.mjs 1000
//   k6 run -e BASE_URL=http://localhost:3000 -e CONTEST_ID=<id> -e PROFILE=smoke loadtest/contest.k6.js     (20 users, 30 s: checks the script)
//   k6 run -e BASE_URL=... -e CONTEST_ID=<id> -e PROFILE=full  loadtest/contest.k6.js                        (ramps to 1,000 users)
//   k6 run -e BASE_URL=... -e CONTEST_ID=<id> -e PROFILE=soak  loadtest/contest.k6.js                        (1,000 users for 30 minutes)
//   SYNCHRONIZED (the real "contest starts now" moment): every user signs in and registers BEFORE the start, then ALL of them
//   open the problems in the same second and ALL press Run and Submit in the same second:
//     node scripts/prepare-loadtest.mjs 1000 --starts-in 240        (a contest that starts in 4 minutes; logins spread over SPREAD seconds)
//     k6 run -e BASE_URL=... -e CONTEST_ID=<id> -e PROFILE=sync -e USERS=1000 -e SPREAD=60 -e SUBMIT_AFTER=15 loadtest/contest.k6.js
// Run k6 from a separate machine. When all virtual users come from ONE machine, also start the API with a high IP_LIMIT_PER_MIN.
import { check, sleep } from 'k6';
import http from 'k6/http';
import { SharedArray } from 'k6/data';
import { Counter, Trend } from 'k6/metrics';

// TOKENS_FILE (JSON array of access tokens, see scripts/issue-loadtest-tokens.mjs) skips the sign-in step in PROFILE=sync. Use it ONLY when the machine
// cannot absorb 1,000 scrypt sign-ins (each costs ~100+ ms of CPU): it then measures the contest-start burst, not the sign-in phase.
const TOKENS = __ENV.TOKENS_FILE ? new SharedArray('tokens', () => JSON.parse(open(__ENV.TOKENS_FILE))) : null;
const BASE = __ENV.BASE_URL || 'http://localhost:3000';
const CID = __ENV.CONTEST_ID;
const PROFILE = __ENV.PROFILE || 'smoke';
const api = `${BASE}/api/v1`;

const overview = new Trend('contest_overview_ms', true);
const board = new Trend('leaderboard_ms', true);
const judged = new Trend('time_to_verdict_ms', true);
const lost = new Counter('lost_submissions');
const firstProblem = new Trend('first_problem_ms', true);   // opening the problem list + one problem at the moment the contest starts
const submitAccepted = new Trend('submit_accepted_ms', true);
const backpressure = new Counter('backpressure_responses'); // designed 429/503 answers when capacity is busy: not failures, but should stay rare
const wrongVerdict = new Counter('unexpected_verdicts');

const stages = {
  smoke: [{ duration: '10s', target: 20 }, { duration: '20s', target: 20 }],
  full: [
    { duration: '2m', target: 100 }, { duration: '2m', target: 250 }, { duration: '2m', target: 500 }, { duration: '2m', target: 750 },
    { duration: '2m', target: 1000 }, { duration: '5m', target: 1000 }, { duration: '1m', target: 0 },
  ],
  soak: [{ duration: '5m', target: 1000 }, { duration: '30m', target: 1000 }, { duration: '2m', target: 0 }],
  spike: [{ duration: '10s', target: 1000 }, { duration: '3m', target: 1000 }, { duration: '30s', target: 0 }],
}[PROFILE];

const USERS = Number(__ENV.USERS || 1000);
const thresholds = {
  http_req_failed: ['rate<0.001'],                 // 99.9% of requests succeed (409 on register and 429/503 backpressure are declared expected below)
  backpressure_responses: ['count<200'],           // adjust for your capacity; a few are normal, thousands mean add workers/Judge0 capacity
  contest_overview_ms: ['p(95)<500'],
  leaderboard_ms: ['p(95)<1000'],
  lost_submissions: ['count==0'],
  unexpected_verdicts: ['count==0'],
};
export const options = PROFILE === 'sync'
  ? {
      // one iteration per user, all users alive at once: a true simultaneous start
      scenarios: { sync: { executor: 'per-vu-iterations', vus: USERS, iterations: 1, maxDuration: __ENV.MAX_DURATION || '20m' } },
      thresholds: { ...thresholds, first_problem_ms: ['p(95)<3000'], submit_accepted_ms: ['p(95)<2000'] },
    }
  : { stages, thresholds };

const SUM = 'print(sum(int(c) for c in input().strip()))';
// Expected non-2xx answers: registering twice is 409, and a busy runner answers 429/503 on purpose.
const EXPECT_REGISTER = { responseCallback: http.expectedStatuses(201, 409) };
const EXPECT_EXEC = { responseCallback: http.expectedStatuses(200, 202, 429, 503) };
const withCb = (params, cb) => ({ ...params, ...cb });
const j = (token) => ({ headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` } });

export default function () {
  if (PROFILE === 'sync') return syncFlow();
  const n = ((__VU - 1) % 100000) + 1;
  const email = `load${String(n).padStart(5, '0')}@loadtest.dev`;

  // 1) sign in (1,000 people at the same moment)
  const login = http.post(`${api}/auth/login`, JSON.stringify({ email, password: 'LoadTest#2026' }), { headers: { 'Content-Type': 'application/json' } });
  if (!check(login, { 'login 200': (r) => r.status === 200 })) { sleep(5); return; }
  const token = login.json('accessToken');

  // 2) contest lobby: overview, then register (409 ALREADY_REGISTERED is fine on later iterations)
  const o = http.get(`${api}/contests/${CID}`, j(token)); overview.add(o.timings.duration);
  check(o, { 'overview 200': (r) => r.status === 200 });
  const reg = http.post(`${api}/contests/${CID}/registrations`, null, withCb(j(token), EXPECT_REGISTER));
  check(reg, { 'register 201 or 409': (r) => r.status === 201 || r.status === 409 });

  // 3) arena: problems once, one problem page, then work
  check(http.get(`${api}/contests/${CID}/problems`, j(token)), { 'problems 200': (r) => r.status === 200 });
  check(http.get(`${api}/contests/${CID}/problems/contest-sum-of-digits`, j(token)), { 'problem 200': (r) => r.status === 200 });

  for (let round = 0; round < 3; round++) {
    const run = http.post(`${api}/contests/${CID}/problems/contest-sum-of-digits/run`, JSON.stringify({ languageId: 1, sourceCode: SUM + `\n# ${__VU}-${round}` }), withCb(j(token), EXPECT_EXEC));
    // 429/503 are the designed answers when capacity is busy: back off like a real client would
    if (run.status === 429 || run.status === 503) { backpressure.add(1); sleep(Number(run.headers['Retry-After'] || 3)); continue; }
    if (!check(run, { 'run 200': (r) => r.status === 200 && r.json('passedAllSamples') === true })) continue;

    const code = SUM + `\n# ${__VU}-${round}`;
    const t0 = Date.now();
    const sub = http.post(`${api}/contests/${CID}/problems/contest-sum-of-digits/submissions`, JSON.stringify({ languageId: 1, sourceCode: code, verifiedRunId: run.json('runId') }),
      { headers: { ...j(token).headers, 'Idempotency-Key': `k6-${__VU}-${__ITER}-${round}-${Date.now()}` }, ...EXPECT_EXEC });
    if (sub.status === 429 || sub.status === 503) { backpressure.add(1); sleep(Number(sub.headers['Retry-After'] || 5)); continue; }
    if (!check(sub, { 'submit 202': (r) => r.status === 202 })) { lost.add(1); continue; }

    // 4) poll the verdict with the long-poll endpoint: one request per wait, not one per second
    let verdict = null;
    for (let i = 0; i < 6 && !verdict; i++) {
      const s = http.get(`${api}/submissions/${sub.json('submissionId')}?wait=20`, j(token));
      if (s.status === 200 && ['COMPLETED', 'FAILED'].includes(s.json('executionStatus'))) verdict = s.json('verdict');
    }
    if (!verdict) lost.add(1); else { judged.add(Date.now() - t0); if (verdict !== 'ACCEPTED') wrongVerdict.add(1); }

    // 5) leaderboard every few seconds, not every second
    const lb = http.get(`${api}/contests/${CID}/leaderboard?limit=50`, j(token)); board.add(lb.timings.duration);
    check(lb, { 'leaderboard 200': (r) => r.status === 200 });
    check(http.get(`${api}/contests/${CID}/leaderboard/me`, j(token)), { 'my rank 200': (r) => r.status === 200 });
    sleep(5 + Math.random() * 5);
  }
  sleep(2);
}

// ---------------------------------------------------------------------------------------------------------------------
// Synchronized profile: the behaviour of a real contest start.
const SPREAD = Number(__ENV.SPREAD || 30);               // seconds over which the users sign in (before the contest)
const SUBMIT_AFTER = Number(__ENV.SUBMIT_AFTER || 10);   // everybody presses Run + Submit this many seconds after the start

// Retries like a real client: on 429/503 wait for Retry-After (plus jitter) and try again.
function withBackoff(send, attempts = 8) {
  for (let i = 0; i < attempts; i++) {
    const r = send();
    if (r.status !== 429 && r.status !== 503) return r;
    backpressure.add(1);
    sleep(Number(r.headers['Retry-After'] || 2) + Math.random());
  }
  return null;
}

function syncFlow() {
  const email = `load${String(((__VU - 1) % 100000) + 1).padStart(5, '0')}@loadtest.dev`;
  let token;
  if (TOKENS) token = TOKENS[(__VU - 1) % TOKENS.length];               // tokens issued beforehand
  else {
    sleep(Math.random() * SPREAD);                                       // sign-ins spread over SPREAD seconds
    const login = http.post(`${api}/auth/login`, JSON.stringify({ email, password: 'LoadTest#2026' }), { headers: { 'Content-Type': 'application/json' } });
    if (!check(login, { 'login 200': (r) => r.status === 200 })) return;
    token = login.json('accessToken');
  }

  const o = http.get(`${api}/contests/${CID}`, j(token)); overview.add(o.timings.duration);
  if (!check(o, { 'overview 200': (r) => r.status === 200 })) return;
  const startMs = Date.parse(o.json('startTime'));
  const clockOffset = Date.parse(o.json('serverTime')) - Date.now();      // server clock minus this machine's clock
  const serverNow = () => Date.now() + clockOffset;
  check(http.post(`${api}/contests/${CID}/registrations`, null, withCb(j(token), EXPECT_REGISTER)), { 'register 201 or 409': (r) => r.status === 201 || r.status === 409 });

  // wait in the lobby like a browser would: look again every second or two (with jitter, so the polls are not synchronized)
  while (serverNow() < startMs) {
    sleep(1 + Math.random());
    if (startMs - serverNow() > 5000) { const lobby = http.get(`${api}/contests/${CID}`, j(token)); overview.add(lobby.timings.duration); }
  }

  // THE START: every user opens the problem list and the first problem at the same moment
  const t0 = Date.now();
  const list = http.get(`${api}/contests/${CID}/problems`, j(token));
  const page = http.get(`${api}/contests/${CID}/problems/contest-sum-of-digits`, j(token));
  firstProblem.add(Date.now() - t0);
  if (!check(list, { 'problems 200': (r) => r.status === 200 }) || !check(page, { 'problem 200': (r) => r.status === 200 })) return;

  // THE BURST: everybody presses Run, then Submit, at the same second
  while (serverNow() < startMs + SUBMIT_AFTER * 1000) sleep(0.05);
  const code = SUM + `\n# sync ${__VU}`;
  const run = withBackoff(() => http.post(`${api}/contests/${CID}/problems/contest-sum-of-digits/run`, JSON.stringify({ languageId: 1, sourceCode: code }), withCb(j(token), EXPECT_EXEC)));
  if (!run || !check(run, { 'run 200': (r) => r.status === 200 && r.json('passedAllSamples') === true })) { lost.add(1); return; }
  const t1 = Date.now();
  const sub = withBackoff(() => http.post(`${api}/contests/${CID}/problems/contest-sum-of-digits/submissions`, JSON.stringify({ languageId: 1, sourceCode: code, verifiedRunId: run.json('runId') }),
    { headers: { ...j(token).headers, 'Idempotency-Key': `sync-${__VU}-${Date.now()}` }, ...EXPECT_EXEC }));
  if (!sub || !check(sub, { 'submit 202': (r) => r.status === 202 })) { lost.add(1); return; }
  submitAccepted.add(Date.now() - t1);
  let verdict = null;
  for (let i = 0; i < 12 && !verdict; i++) {
    const s = http.get(`${api}/submissions/${sub.json('submissionId')}?wait=20`, j(token));
    if (s.status === 200 && ['COMPLETED', 'FAILED'].includes(s.json('executionStatus'))) verdict = s.json('verdict');
  }
  if (!verdict) lost.add(1); else { judged.add(Date.now() - t1); if (verdict !== 'ACCEPTED') wrongVerdict.add(1); }
  const lb = http.get(`${api}/contests/${CID}/leaderboard?limit=50`, j(token)); board.add(lb.timings.duration);
  check(lb, { 'leaderboard 200': (r) => r.status === 200 });
  check(http.get(`${api}/contests/${CID}/leaderboard/me`, j(token)), { 'my rank 200': (r) => r.status === 200 });
}
