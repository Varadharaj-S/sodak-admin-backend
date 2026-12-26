// Measures what YOUR Judge0 can do, independent of this app. Run it on the real server before a contest.
//   node scripts/judge0-capacity.mjs --url http://localhost:2358 --token <AUTHN_TOKEN> --lang python --executions 200 --levels 1,2,4,8,16
// For each concurrency level it sends batches of 20 executions in parallel and reports executions/second, batch latency and
// refusals (HTTP 503/429 = Judge0's own queue is full). Pick the level where executions/second stops growing: more than that only adds waiting.
const arg = (name, d) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : d; };
const URL_ = (arg('url', process.env.JUDGE0_URL || 'http://localhost:2358')).replace(/\/$/, '');
const TOKEN = arg('token', process.env.JUDGE0_AUTH_TOKEN || '');
const TOTAL = Number(arg('executions', 200));
const LEVELS = arg('levels', '1,2,4,8').split(',').map(Number);
const PROGRAMS = {
  python: { id: 71, code: 'print(sum(i * i for i in range(200000)))' },
  javascript: { id: 63, code: 'let s=0;for(let i=0;i<2e6;i++)s+=i*i;console.log(s)' },
  cpp: { id: 54, code: '#include <iostream>\nint main(){long long s=0;for(long long i=0;i<200000;i++)s+=i*i;std::cout<<s;}' },
  java: { id: 62, code: 'public class Main{public static void main(String[] a){long s=0;for(long i=0;i<200000;i++)s+=i*i;System.out.println(s);}}' },
};
const lang = arg('lang', 'python');
const prog = PROGRAMS[lang];
if (!prog) { console.error(`--lang must be one of ${Object.keys(PROGRAMS).join(', ')}`); process.exit(1); }
const b64 = (s) => Buffer.from(s).toString('base64');
const headers = { 'Content-Type': 'application/json', ...(TOKEN ? { 'X-Auth-Token': TOKEN } : {}) };
const pct = (a, p) => [...a].sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor(a.length * p))];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function batch(n) {
  const started = performance.now();
  const res = await fetch(`${URL_}/submissions/batch?base64_encoded=true`, {
    method: 'POST', headers, body: JSON.stringify({ submissions: Array.from({ length: n }, () => ({ language_id: prog.id, source_code: b64(prog.code), stdin: b64(''), cpu_time_limit: 5, wall_time_limit: 10, memory_limit: 262144 })) }),
  });
  if (res.status === 503 || res.status === 429) return { refused: n, ms: performance.now() - started };
  if (!res.ok) throw new Error(`Judge0 answered ${res.status}: ${(await res.text()).slice(0, 150)}`);
  const tokens = (await res.json()).map((t) => t.token);
  const statuses = {};
  for (;;) {
    const poll = await fetch(`${URL_}/submissions/batch?base64_encoded=true&tokens=${tokens.join(',')}&fields=token,status`, { headers });
    const subs = (await poll.json()).submissions;
    if (subs.every((s) => s.status.id > 2)) { subs.forEach((s) => { statuses[s.status.description] = (statuses[s.status.description] || 0) + 1; }); break; }
    await sleep(150);
  }
  return { done: n, statuses, ms: performance.now() - started };
}

console.log(`Judge0 ${URL_}  language=${lang}  ${TOTAL} executions per level, batches of 20\n`);
console.log('concurrency | executions/s | batch p50 | batch p95 | batch max | refused | statuses');
let best = { rate: 0 };
for (const level of LEVELS) {
  const batches = Math.ceil(TOTAL / 20); let next = 0; const lat = []; let refused = 0; let done = 0; const statuses = {};
  const t0 = performance.now();
  await Promise.all(Array.from({ length: level }, async () => {
    while (next++ < batches) {
      const r = await batch(20);
      if (r.refused) { refused += r.refused; await sleep(500); continue; }
      lat.push(r.ms); done += r.done; Object.entries(r.statuses).forEach(([k, v]) => { statuses[k] = (statuses[k] || 0) + v; });
    }
  }));
  const secs = (performance.now() - t0) / 1000; const rate = done / secs;
  if (rate > best.rate) best = { rate, level };
  console.log(`${String(level).padStart(11)} | ${rate.toFixed(1).padStart(12)} | ${(pct(lat, 0.5) || 0).toFixed(0).padStart(7)}ms | ${(pct(lat, 0.95) || 0).toFixed(0).padStart(7)}ms | ${(Math.max(0, ...lat)).toFixed(0).padStart(7)}ms | ${String(refused).padStart(7)} | ${JSON.stringify(statuses)}`);
}
console.log(`\nBest: ${best.rate.toFixed(1)} executions/s at concurrency ${best.level}.`);
console.log('Planning: one submission runs (number of testcases) executions. A problem with 10 testcases means about ' + (best.rate / 10).toFixed(1) + ' submissions/second.');
console.log(`Set JUDGE0_MAX_PARALLEL_BATCHES (per API/worker process) so that processes x that value is about ${best.level}, and size WORKER_CONCURRENCY to match.`);
console.log('If "refused" is not 0, raise Judge0\'s queue limit (see its docs) or add Judge0 workers; this backend retries refused work later with a delay.');
