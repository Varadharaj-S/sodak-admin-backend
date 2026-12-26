// Checks a load balancer in front of several API replicas.   node scripts/verify-lb.mjs --url http://localhost:3000
//   (default)      spreads 60 requests and shows which replica answered (needs the X-Upstream header: see deploy/nginx.conf)
//   --watch 20     sends ~20 requests/second for 20 seconds and reports every failure. Kill or restart a replica DURING the run:
//                  docker compose stop api   (one replica) / docker kill <container>.  Healthy output: 0 failures.
const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : d; };
const URL_ = arg('url', 'http://localhost:3000').replace(/\/$/, '');
const WATCH = Number(arg('watch', 0));
const HEADER = arg('header', 'x-upstream');
const hit = async () => {
  try { const r = await fetch(`${URL_}/api/v1/health/live`, { signal: AbortSignal.timeout(8000) }); return { status: r.status, upstream: r.headers.get(HEADER) }; }
  catch (e) { return { status: 0, error: e.cause?.code || e.name }; }
};

if (!WATCH) {
  const res = await Promise.all(Array.from({ length: 60 }, hit));
  const by = {}; res.forEach((r) => { const k = r.status === 200 ? (r.upstream ?? 'unknown (header not exposed)') : `status ${r.status} ${r.error ?? ''}`; by[k] = (by[k] || 0) + 1; });
  console.log(`60 requests through ${URL_}:`); Object.entries(by).forEach(([k, v]) => console.log(`  ${String(v).padStart(3)}  ${k}`));
  const replicas = Object.keys(by).filter((k) => !k.startsWith('status') && !k.startsWith('unknown')).length;
  console.log(replicas > 1 ? `OK: traffic is spread over ${replicas} replicas` : replicas === 1 ? 'WARNING: only one replica answered' : 'Could not identify replicas (expose X-Upstream in nginx while testing)');
  process.exit(replicas > 1 || by['unknown (header not exposed)'] ? 0 : 1);
}
console.log(`Sending ~20 requests/second for ${WATCH} s. Kill or restart a replica now...`);
const failures = {}; let total = 0; const end = Date.now() + WATCH * 1000;
while (Date.now() < end) {
  const tick = Date.now();
  await Promise.all(Array.from({ length: 4 }, async () => { const r = await hit(); total++; if (r.status !== 200) { const k = `${r.status} ${r.error ?? ''}`.trim(); failures[k] = (failures[k] || 0) + 1; } }));
  await new Promise((r) => setTimeout(r, Math.max(0, 200 - (Date.now() - tick))));
}
const failed = Object.values(failures).reduce((a, b) => a + b, 0);
console.log(`${total} requests, ${failed} failed ${failed ? JSON.stringify(failures) : ''}`);
process.exit(failed ? 1 : 0);
