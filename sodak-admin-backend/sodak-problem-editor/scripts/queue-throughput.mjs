// End-to-end submission queue test against a RUNNING deployment: sign in N users, each runs and submits, then wait for every verdict.
//   node scripts/queue-throughput.mjs --base http://localhost:3000 --users 100 --contest <id>      (users from: node scripts/prepare-loadtest.mjs 100)
// Reports how fast the API accepts, how long submissions wait and take (queue + judging), and the drain rate in verdicts/second.
const arg = (name, d) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : d; };
const BASE = arg('base', 'http://localhost:3000').replace(/\/$/, '');
const N = Number(arg('users', 50));
const CONTEST = arg('contest', '');
const PER_USER = Number(arg('per-user', 1));
const api = `${BASE}/api/v1`;
const pct = (a, p) => [...a].sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor(a.length * p))] ?? 0;
const call = async (method, path, { token, body, headers = {} } = {}) => {
  const res = await fetch(api + path, { method, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, json: await res.json().catch(() => null), headers: res.headers };
};
const slug = CONTEST ? 'contest-sum-of-digits' : 'even-or-odd';
const prefix = CONTEST ? `/contests/${CONTEST}/problems/${slug}` : `/problems/${slug}`;
const code = (i) => (CONTEST ? 'print(sum(int(c) for c in input().strip()))' : 'n=int(input())\nprint("Even" if n%2==0 else "Odd")') + `\n# user ${i} ${Date.now()}`;

console.log(`${N} users x ${PER_USER} submission(s) to ${CONTEST ? `contest ${CONTEST}` : 'practice'} at ${BASE}`);
const sessions = [];
for (let i = 0; i < N; i += 10) { // sign in 10 at a time (each login does a deliberate, CPU-heavy password hash)
  await Promise.all(Array.from({ length: Math.min(10, N - i) }, async (_, k) => {
    const n = i + k + 1; const email = `load${String(n).padStart(5, '0')}@loadtest.dev`;
    const r = await call('POST', '/auth/login', { body: { email, password: 'LoadTest#2026' } });
    if (r.status !== 200) throw new Error(`login failed for ${email}: ${r.status} ${JSON.stringify(r.json)}`);
    if (CONTEST) await call('POST', `/contests/${CONTEST}/registrations`, { token: r.json.accessToken });
    sessions.push({ n, token: r.json.accessToken });
  }));
}
// every user passes the sample run first (that is required before submitting)
const prepared = await Promise.all(sessions.map(async (s) => {
  const code0 = code(s.n); const run = await call('POST', `${prefix}/run`, { token: s.token, body: { languageId: 1, sourceCode: code0 } });
  return run.status === 200 && run.json.passedAllSamples ? { ...s, code: code0, runId: run.json.runId } : null;
}));
const ready = prepared.filter(Boolean);
console.log(`${ready.length}/${N} users passed their sample run (${N - ready.length} skipped: busy or failed)`);

const accept = [], verdict = [], refused = {}; let ok = 0, wrong = 0, lost = 0; const pending = []; const t0 = performance.now();
const peak = { queued: 0 }; const sampler = setInterval(async () => { const h = await call('GET', '/health/ready'); peak.queued = Math.max(peak.queued, h.json?.queued ?? 0); }, 500);
await Promise.all(ready.map(async (s) => {
  for (let k = 0; k < PER_USER; k++) {
    const t = performance.now();
    const sub = await call('POST', `${prefix}/submissions`, { token: s.token, body: { languageId: 1, sourceCode: s.code, verifiedRunId: s.runId }, headers: { 'Idempotency-Key': `qt-${s.n}-${k}-${Date.now()}` } });
    accept.push(performance.now() - t);
    if (sub.status !== 202) { refused[`${sub.status} ${sub.json?.error?.code ?? ''}`] = (refused[`${sub.status} ${sub.json?.error?.code ?? ''}`] || 0) + 1; continue; }
    pending.push((async () => {
      for (let i = 0; i < 12; i++) {
        const r = await call('GET', `/submissions/${sub.json.submissionId}?wait=20`, { token: s.token });
        if (['COMPLETED', 'FAILED'].includes(r.json?.executionStatus)) { verdict.push(performance.now() - t); r.json.verdict === 'ACCEPTED' ? ok++ : wrong++; return; }
      }
      lost++;
    })());
  }
}));
const acceptedAt = (performance.now() - t0) / 1000;
await Promise.all(pending);
clearInterval(sampler);
const total = (performance.now() - t0) / 1000;
console.log(`\nAPI accepts:       p50 ${pct(accept, 0.5).toFixed(0)} ms, p95 ${pct(accept, 0.95).toFixed(0)} ms (all accepted within ${acceptedAt.toFixed(1)} s)`);
console.log(`Time to verdict:   p50 ${pct(verdict, 0.5).toFixed(0)} ms, p95 ${pct(verdict, 0.95).toFixed(0)} ms, max ${Math.max(0, ...verdict).toFixed(0)} ms   (queue wait + judging)`);
console.log(`Drain throughput:  ${(verdict.length / total).toFixed(2)} verdicts/second over ${total.toFixed(1)} s`);
console.log(`Peak queue depth:  ${peak.queued}`);
console.log(`Outcomes:          ACCEPTED ${ok}, other verdicts ${wrong}, never finished ${lost}, refused ${JSON.stringify(refused)}`);
if (lost || wrong) { console.log('PROBLEM: some submissions were lost or judged wrongly'); process.exit(2); }
