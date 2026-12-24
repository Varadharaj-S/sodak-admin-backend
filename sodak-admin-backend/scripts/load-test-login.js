// Login load test: seeds N throw-away students, logs them all in against a RUNNING server, reports latency, cleans up.
//   node scripts/load-test-login.js --users=1000 --concurrency=1000
//   --concurrency=1000 means everybody logs in at the same instant (worst case burst); use 100 for a steadier load.
//   --keep=true leaves the seeded users in the database.
require('dotenv').config();
const bcrypt = require('bcryptjs');
const { Pool } = require('pg');

const args = Object.fromEntries(process.argv.slice(2).map((a) => a.replace(/^--/, '').split('=')));
const USERS = Number(args.users || 1000);
const CONC = Math.min(Number(args.concurrency || USERS), USERS);
const BASE = args.base || `http://localhost:${process.env.PORT || 8080}`;
const ROUNDS = Number(process.env.BCRYPT_ROUNDS || 12);
const PASSWORD = 'LoadTest#12345';
const KEEP = args.keep === 'true';
const emailOf = (i) => `loadtest${i}@load.test`;

const pct = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
const fmt = (ms) => `${Math.round(ms)} ms`;

async function seed(pool) {
  const hash = bcrypt.hashSync(PASSWORD, ROUNDS); // same cost as real users, so the timing is realistic
  await pool.query(`DELETE FROM refresh_tokens WHERE user_id IN (SELECT user_id FROM users WHERE email LIKE 'loadtest%@load.test')`);
  await pool.query(`DELETE FROM user_roles WHERE user_id IN (SELECT user_id FROM users WHERE email LIKE 'loadtest%@load.test')`);
  await pool.query(`DELETE FROM users WHERE email LIKE 'loadtest%@load.test'`);
  await pool.query(
    `INSERT INTO users (email, password_hash, account_status)
     SELECT 'loadtest' || g || '@load.test', $1, 'ACTIVE' FROM generate_series(1, $2::int) g`, [hash, USERS]);
  await pool.query(
    `INSERT INTO user_roles (user_id, role_id)
     SELECT u.user_id, r.role_id FROM users u, roles r WHERE u.email LIKE 'loadtest%@load.test' AND r.role_name = 'CANDIDATE'`);
}

async function cleanup(pool) {
  await pool.query(`DELETE FROM refresh_tokens WHERE user_id IN (SELECT user_id FROM users WHERE email LIKE 'loadtest%@load.test')`);
  await pool.query(`DELETE FROM user_roles WHERE user_id IN (SELECT user_id FROM users WHERE email LIKE 'loadtest%@load.test')`);
  await pool.query(`DELETE FROM users WHERE email LIKE 'loadtest%@load.test'`);
}

/** Run `total` jobs with at most `limit` in flight. */
async function pool_(total, limit, job) {
  let next = 0;
  await Promise.all(Array.from({ length: limit }, async () => {
    while (next < total) { const i = next++; await job(i); }
  }));
}

function report(title, lat, failures, wallMs) {
  const s = [...lat].sort((a, b) => a - b);
  console.log(`\n== ${title} ==`);
  console.log(`requests     : ${lat.length + failures.length}   ok: ${lat.length}   failed: ${failures.length}`);
  console.log(`wall time    : ${(wallMs / 1000).toFixed(1)} s   throughput: ${(lat.length / (wallMs / 1000)).toFixed(1)} req/s`);
  if (s.length) console.log(`latency      : min ${fmt(s[0])}  p50 ${fmt(pct(s, 50))}  p95 ${fmt(pct(s, 95))}  p99 ${fmt(pct(s, 99))}  max ${fmt(s[s.length - 1])}`);
  const byReason = {};
  failures.forEach((f) => { byReason[f] = (byReason[f] || 0) + 1; });
  Object.entries(byReason).forEach(([k, v]) => console.log(`  failure x${v}: ${k}`));
}

async function main() {
  const db = new Pool({ connectionString: process.env.DATABASE_URL });
  try {
    const health = await fetch(`${BASE}/actuator/health`).catch(() => null);
    if (!health || !health.ok) throw new Error(`Server not reachable at ${BASE}. Start it first with: npm start`);

    console.log(`Seeding ${USERS} users (bcrypt cost ${ROUNDS}) ...`);
    await seed(db);
    console.log(`Logging in ${USERS} users, ${CONC} at a time against ${BASE}`);

    // responsiveness probe: while everyone logs in, ping /actuator/health every 200 ms. A blocked event loop shows up here.
    const probe = []; let probing = true;
    const prober = (async () => {
      while (probing) {
        const s0 = performance.now();
        try { await fetch(`${BASE}/actuator/health`); probe.push(performance.now() - s0); } catch { probe.push(Infinity); }
        await new Promise((r) => setTimeout(r, 200));
      }
    })();

    // phase 1: login
    const tokens = new Array(USERS); const lat = []; const fails = [];
    const t0 = performance.now();
    await pool_(USERS, CONC, async (i) => {
      const s = performance.now();
      try {
        const res = await fetch(`${BASE}/api/v1/auth/login`, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ email: emailOf(i + 1), password: PASSWORD }),
        });
        if (!res.ok) { fails.push(`HTTP ${res.status}`); return; }
        tokens[i] = (await res.json()).accessToken;
        lat.push(performance.now() - s);
      } catch (e) { fails.push(e.cause?.code || e.message); }
    });
    report(`LOGIN (${USERS} users, concurrency ${CONC})`, lat, fails, performance.now() - t0);
    probing = false; await prober;
    const ps = probe.filter(Number.isFinite).sort((a, b) => a - b);
    console.log(`server health ping DURING the login burst: ${ps.length} pings, p50 ${fmt(pct(ps, 50))}, worst ${fmt(ps[ps.length - 1])}  (lower = server stayed responsive)`);

    // phase 2: every logged-in user calls an authenticated endpoint (JWT check + DB role lookup per request)
    const ok = tokens.filter(Boolean);
    const lat2 = []; const fails2 = [];
    const t1 = performance.now();
    await pool_(ok.length, Math.min(CONC, ok.length), async (i) => {
      const s = performance.now();
      try {
        const res = await fetch(`${BASE}/api/v1/auth/me`, { headers: { authorization: `Bearer ${ok[i]}` } });
        if (!res.ok) { fails2.push(`HTTP ${res.status}`); return; }
        await res.json(); lat2.push(performance.now() - s);
      } catch (e) { fails2.push(e.cause?.code || e.message); }
    });
    report(`AUTHENTICATED CALL /auth/me (${ok.length} users)`, lat2, fails2, performance.now() - t1);

    const pass = fails.length === 0 && fails2.length === 0;
    console.log(`\nRESULT: ${pass ? 'PASS - all logins succeeded' : 'FAIL - see failures above'}`);
    process.exitCode = pass ? 0 : 1;
  } finally {
    if (!KEEP) { await cleanup(db).catch((e) => console.error('cleanup failed:', e.message)); }
    await db.end();
  }
}

main().catch((e) => { console.error(e.message); process.exit(1); });
