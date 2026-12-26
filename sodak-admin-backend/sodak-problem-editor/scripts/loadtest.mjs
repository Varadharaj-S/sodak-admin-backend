// Usage: node scripts/loadtest.mjs http://localhost:3000
// Measures catalog latency under concurrency, plus submit latency and time-to-verdict.
// Works against both the old synchronous API (201 with verdict) and the new queued API (202).
const base = process.argv[2] || 'http://localhost:3000';
const B = `${base}/api/v1`;
const pct = (arr, p) => [...arr].sort((a, b) => a - b)[Math.min(arr.length - 1, Math.floor(arr.length * p))];
const ms = (n) => `${n.toFixed(0)} ms`;
const call = async (method, path, { token, body } = {}) => {
  const res = await fetch(B + path, { method, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, json: await res.json().catch(() => null) };
};

const { json: login } = await call('POST', '/auth/login', { body: { email: 'demo@sodak.dev', password: 'demo12345' } });
const token = login.accessToken;

// 1) catalog under concurrency
const lat = []; let next = 0; const TOTAL = 300, CONC = 30;
const t0 = performance.now();
await Promise.all(Array.from({ length: CONC }, async () => {
  while (next++ < TOTAL) { const t = performance.now(); await call('GET', '/problems?limit=12', { token }); lat.push(performance.now() - t); }
}));
const secs = (performance.now() - t0) / 1000;
console.log(`catalog  ${TOTAL} requests, ${CONC} at once: ${(TOTAL / secs).toFixed(0)} req/s, p50 ${ms(pct(lat, 0.5))}, p95 ${ms(pct(lat, 0.95))}`);

// 2) submit: a solution that takes ~150 ms per testcase (sleep) on a problem with 6 testcases
const slow = 'import time\ntime.sleep(0.15)\nn=int(input())\nprint("Even" if n%2==0 else "Odd")';
const langs = (await call('GET', '/languages')).json.items; const py = langs.find((l) => l.name === 'Python').languageId;
const apiMs = [], verdictMs = [];
for (let i = 0; i < 5; i++) {
  const run = await call('POST', '/problems/even-or-odd/run', { token, body: { languageId: py, sourceCode: slow + `\n# v${i}` } });
  const t = performance.now();
  const sub = await call('POST', '/problems/even-or-odd/submissions', { token, body: { languageId: py, sourceCode: slow + `\n# v${i}`, verifiedRunId: run.json.runId } });
  apiMs.push(performance.now() - t);
  let verdict = sub.json.verdict;
  while (!verdict) {
    const r = await call('GET', `/submissions/${sub.json.submissionId}?wait=20`, { token });
    if (r.json.executionStatus === 'COMPLETED' || r.json.executionStatus === 'FAILED') verdict = r.json.verdict;
  }
  verdictMs.push(performance.now() - t);
  if (verdict !== 'ACCEPTED') console.log('unexpected verdict', verdict);
}
console.log(`submit   API answers in median ${ms(pct(apiMs, 0.5))};  verdict ready after median ${ms(pct(verdictMs, 0.5))}   (6 testcases x ~150 ms each)`);

// 3) many users submitting at the same time: how long until the API answers?
const users = await Promise.all(Array.from({ length: 8 }, async (_, i) => {
  const email = `load${Date.now()}${i}@test.dev`;
  const r = await call('POST', '/auth/register', { body: { email, password: 'password123', firstName: 'L', lastName: String(i) } });
  const code = slow + `\n# u${i}`;
  const run = await call('POST', '/problems/even-or-odd/run', { token: r.json.accessToken, body: { languageId: py, sourceCode: code } });
  return { token: r.json.accessToken, code, runId: run.json.runId };
}));
const t1 = performance.now();
const answered = await Promise.all(users.map(async (u) => {
  const t = performance.now();
  const sub = await call('POST', '/problems/even-or-odd/submissions', { token: u.token, body: { languageId: py, sourceCode: u.code, verifiedRunId: u.runId } });
  const api = performance.now() - t;
  for (;;) { const r = await call('GET', `/submissions/${sub.json.submissionId}?wait=20`, { token: u.token }); if (['COMPLETED', 'FAILED'].includes(r.json.executionStatus) || r.json.verdict) return { api, total: performance.now() - t }; }
}));
console.log(`burst    8 users submit together: API answers p95 ${ms(pct(answered.map((a) => a.api), 0.95))}; last verdict after ${ms(Math.max(...answered.map((a) => a.total)))}`);
