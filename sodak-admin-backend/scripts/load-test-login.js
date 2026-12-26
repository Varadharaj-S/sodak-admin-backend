// Login load test: seeds N throw-away students, logs them all in against a RUNNING server, reports latency, cleans up.
//   LOAD_TEST_ALLOW_DESTRUCTIVE=true node scripts/load-test-login.js --users=1000 --concurrency=1000
require('dotenv').config();
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { Pool } = require('pg');
const { normalizeIP, resolveHostToIPs } = require('../src/utils/dbHostVerify');

const args = Object.fromEntries(process.argv.slice(2).map((a) => a.replace(/^--/, '').split('=')));

const MAX_USERS = 10_000;
const MAX_CONCURRENCY = 2000;
const USERS = Number(args.users || 1000);
const CONC_RAW = Number(args.concurrency || USERS);
const BASE = args.base || `http://localhost:${process.env.PORT || 8080}`;
const ROUNDS = Number(process.env.BCRYPT_ROUNDS || 12);
const PASSWORD = 'LoadTest#12345';
const KEEP = args.keep === 'true';

if (!Number.isFinite(USERS) || USERS < 1 || USERS > MAX_USERS || !Number.isInteger(USERS)) {
  console.error(`FATAL: --users must be an integer between 1 and ${MAX_USERS}. Got: ${args.users}`);
  process.exit(1);
}
const CONC = Math.min(Math.max(1, CONC_RAW), USERS, MAX_CONCURRENCY);
if (!Number.isFinite(CONC_RAW) || CONC_RAW < 1 || !Number.isInteger(CONC_RAW)) {
  console.error(`FATAL: --concurrency must be a positive integer. Got: ${args.concurrency}`);
  process.exit(1);
}
if (!Number.isFinite(ROUNDS) || ROUNDS < 4 || ROUNDS > 31 || !Number.isInteger(ROUNDS)) {
  console.error(`FATAL: BCRYPT_ROUNDS must be an integer between 4 and 31. Got: ${process.env.BCRYPT_ROUNDS}`);
  process.exit(1);
}

if (process.env.LOAD_TEST_ALLOW_DESTRUCTIVE !== 'true') {
  console.error(
    'FATAL: Load test creates and deletes database records.\n' +
    'Set LOAD_TEST_ALLOW_DESTRUCTIVE=true to confirm you understand this is a destructive operation.'
  );
  process.exit(1);
}

const dbUrl = process.env.LOAD_TEST_DATABASE_URL;
if (!dbUrl) {
  console.error('FATAL: LOAD_TEST_DATABASE_URL is required. Do not use DATABASE_URL — the load test must use a dedicated URL.');
  process.exit(1);
}

if (!process.env.LOAD_TEST_DATABASE_NAME) {
  console.error('FATAL: LOAD_TEST_DATABASE_NAME is required (e.g. LOAD_TEST_DATABASE_NAME=sodak_loadtest). Must match the database in LOAD_TEST_DATABASE_URL.');
  process.exit(1);
}
if (!process.env.LOAD_TEST_DATABASE_HOST) {
  console.error('FATAL: LOAD_TEST_DATABASE_HOST is required (e.g. LOAD_TEST_DATABASE_HOST=localhost). Must match the host in LOAD_TEST_DATABASE_URL.');
  process.exit(1);
}
if (!process.env.LOAD_TEST_DATABASE_PORT) {
  console.error('FATAL: LOAD_TEST_DATABASE_PORT is required (e.g. LOAD_TEST_DATABASE_PORT=5432). Must match the port in LOAD_TEST_DATABASE_URL.');
  process.exit(1);
}
if (!process.env.LOAD_TEST_DATABASE_USER) {
  console.error('FATAL: LOAD_TEST_DATABASE_USER is required (e.g. LOAD_TEST_DATABASE_USER=test_user). Must match the user in LOAD_TEST_DATABASE_URL.');
  process.exit(1);
}

const FORBIDDEN_DB_NAMES = ['sodak', 'sodak_production', 'sodak_prod', 'production', 'prod', 'postgres', 'defaultdb', 'main', 'master', 'live', 'staging', 'stage'];
const FORBIDDEN_HOSTS = ['production', 'prod'];
const APPROVED_DB = process.env.LOAD_TEST_DATABASE_NAME.toLowerCase();
const APPROVED_HOST = process.env.LOAD_TEST_DATABASE_HOST.toLowerCase();
const APPROVED_PORT = Number(process.env.LOAD_TEST_DATABASE_PORT);
const APPROVED_USER = process.env.LOAD_TEST_DATABASE_USER.toLowerCase();

if (FORBIDDEN_DB_NAMES.includes(APPROVED_DB)) {
  console.error(`FATAL: LOAD_TEST_DATABASE_NAME "${APPROVED_DB}" is a production-like name. Refusing to run.`);
  process.exit(1);
}
if (FORBIDDEN_HOSTS.some((h) => APPROVED_HOST.includes(h))) {
  console.error(`FATAL: LOAD_TEST_DATABASE_HOST "${APPROVED_HOST}" looks like a production host. Refusing to run.`);
  process.exit(1);
}
if (!Number.isInteger(APPROVED_PORT) || APPROVED_PORT < 1 || APPROVED_PORT > 65535) {
  console.error(`FATAL: LOAD_TEST_DATABASE_PORT must be a valid port number (1-65535). Got: ${process.env.LOAD_TEST_DATABASE_PORT}`);
  process.exit(1);
}

try {
  const parsed = new URL(dbUrl);
  const dbName = parsed.pathname.replace(/^\//, '').toLowerCase();
  const dbHost = parsed.hostname.toLowerCase();
  const dbPort = Number(parsed.port || 5432);
  if (FORBIDDEN_DB_NAMES.includes(dbName)) {
    console.error(`FATAL: LOAD_TEST_DATABASE_URL points to database "${dbName}" which looks like a production database. Refusing to run.`);
    process.exit(1);
  }
  if (FORBIDDEN_HOSTS.some((h) => dbHost.includes(h))) {
    console.error(`FATAL: LOAD_TEST_DATABASE_URL host "${dbHost}" looks like a production host. Refusing to run.`);
    process.exit(1);
  }
  if (dbName !== APPROVED_DB) {
    console.error(`FATAL: LOAD_TEST_DATABASE_URL database "${dbName}" does not match LOAD_TEST_DATABASE_NAME "${APPROVED_DB}".`);
    process.exit(1);
  }
  if (dbHost !== APPROVED_HOST) {
    console.error(`FATAL: LOAD_TEST_DATABASE_URL host "${dbHost}" does not match LOAD_TEST_DATABASE_HOST "${APPROVED_HOST}".`);
    process.exit(1);
  }
  if (dbPort !== APPROVED_PORT) {
    console.error(`FATAL: LOAD_TEST_DATABASE_URL port "${dbPort}" does not match LOAD_TEST_DATABASE_PORT "${APPROVED_PORT}".`);
    process.exit(1);
  }
  const dbUser = (parsed.username || '').toLowerCase();
  if (dbUser !== APPROVED_USER) {
    console.error(`FATAL: LOAD_TEST_DATABASE_URL user "${dbUser}" does not match LOAD_TEST_DATABASE_USER "${APPROVED_USER}".`);
    process.exit(1);
  }
} catch {
  console.error('FATAL: LOAD_TEST_DATABASE_URL must be a valid PostgreSQL connection URL (postgres://...).');
  process.exit(1);
}

const RUN_ID = crypto.randomBytes(4).toString('hex');
const emailOf = (i) => `lt_${RUN_ID}_${i}@load.test`;

const pct = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
const fmt = (ms) => `${Math.round(ms)} ms`;

async function verifyDatabase(pool) {
  const { rows } = await pool.query(
    'SELECT current_database() AS db, current_user AS usr, inet_server_addr() AS host, inet_server_port() AS port'
  );
  const { db, usr, host, port } = rows[0];

  // Unix socket connections have no server IP — reject them explicitly.
  if (host === null) {
    throw new Error(
      'FATAL: PostgreSQL is connected via a Unix socket (inet_server_addr() is NULL). ' +
      'Load test requires a TCP connection with an explicit host.'
    );
  }

  const actualDb = db.toLowerCase();
  const actualIp = normalizeIP(host);
  const actualPort = Number(port || 5432);
  const actualUser = (usr || '').toLowerCase();

  if (actualUser !== APPROVED_USER) {
    throw new Error(`FATAL: Connected user "${actualUser}" does not match LOAD_TEST_DATABASE_USER "${APPROVED_USER}". Aborting.`);
  }
  if (FORBIDDEN_DB_NAMES.includes(actualDb)) {
    throw new Error(`FATAL: Connected to database "${db}" which is a production-like name. Aborting.`);
  }
  if (actualDb !== APPROVED_DB) {
    throw new Error(`FATAL: Connected database "${db}" does not match LOAD_TEST_DATABASE_NAME "${APPROVED_DB}". Aborting.`);
  }
  if (actualPort !== APPROVED_PORT) {
    throw new Error(`FATAL: Connected port "${actualPort}" does not match LOAD_TEST_DATABASE_PORT "${APPROVED_PORT}". Aborting.`);
  }

  // Resolve the approved hostname to its IP set, then verify the actual server IP is in it.
  const approvedIPs = await resolveHostToIPs(APPROVED_HOST);
  if (FORBIDDEN_HOSTS.some((h) => approvedIPs.some((ip) => ip.includes(h)))) {
    throw new Error(`FATAL: Approved host "${APPROVED_HOST}" resolves to production-like IPs. Aborting.`);
  }
  if (!approvedIPs.includes(actualIp)) {
    throw new Error(
      `FATAL: Connected server IP "${actualIp}" is not in the approved set [${approvedIPs.join(', ')}] ` +
      `for LOAD_TEST_DATABASE_HOST "${APPROVED_HOST}". Aborting.`
    );
  }

  console.log(`Verified database: ${db} (user=${usr}, server=${actualIp}:${actualPort}, approved IPs=[${approvedIPs.join(', ')}]) — matches approved config`);
}

async function seed(pool) {
  const hash = bcrypt.hashSync(PASSWORD, ROUNDS);
  await pool.query(
    `INSERT INTO users (email, password_hash, account_status)
     SELECT $1 || g || $2, $3, 'ACTIVE' FROM generate_series(1, $4::int) g`,
    [`lt_${RUN_ID}_`, '@load.test', hash, USERS]);
  await pool.query(
    `INSERT INTO user_roles (user_id, role_id)
     SELECT u.user_id, r.role_id FROM users u, roles r WHERE u.email LIKE $1 AND r.role_name = 'CANDIDATE'`,
    [`lt_${RUN_ID}_%@load.test`]);
}

async function cleanup(pool) {
  const pattern = `lt_${RUN_ID}_%@load.test`;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const del1 = await client.query(`DELETE FROM refresh_tokens WHERE user_id IN (SELECT user_id FROM users WHERE email LIKE $1)`, [pattern]);
    const del2 = await client.query(`DELETE FROM user_roles WHERE user_id IN (SELECT user_id FROM users WHERE email LIKE $1)`, [pattern]);
    const del3 = await client.query(`DELETE FROM users WHERE email LIKE $1`, [pattern]);
    await client.query('COMMIT');
    console.log(`Cleanup [run ${RUN_ID}]: ${del3.rowCount} users, ${del2.rowCount} roles, ${del1.rowCount} tokens deleted`);
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    console.error(`Cleanup FAILED [run ${RUN_ID}]: ${e.message}`);
    process.exitCode = 2;
  } finally {
    client.release();
  }
}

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
  console.log(`Load test run: ${RUN_ID} | users: ${USERS} | concurrency: ${CONC} | bcrypt rounds: ${ROUNDS}`);
  const db = new Pool({ connectionString: dbUrl });
  try {
    await verifyDatabase(db);

    const readyUrl = `${BASE}/actuator/health/ready`;
    const ready = await fetch(readyUrl).catch(() => null);
    if (!ready || !ready.ok) throw new Error(`Server readiness check failed at ${readyUrl}. Start the server first with: npm start`);
    console.log('Server readiness confirmed via /actuator/health/ready');

    console.log(`Seeding ${USERS} users (bcrypt cost ${ROUNDS}, run ${RUN_ID}) ...`);
    await seed(db);
    console.log(`Logging in ${USERS} users, ${CONC} at a time against ${BASE}`);

    const probe = []; let probing = true;
    const prober = (async () => {
      while (probing) {
        const s0 = performance.now();
        try { await fetch(readyUrl); probe.push(performance.now() - s0); } catch { probe.push(Infinity); }
        await new Promise((r) => setTimeout(r, 200));
      }
    })();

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
    console.log(`server readiness ping DURING the login burst: ${ps.length} pings, p50 ${fmt(pct(ps, 50))}, worst ${fmt(ps[ps.length - 1])}  (lower = server stayed responsive)`);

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
    if (!KEEP) { await cleanup(db); }
    await db.end();
  }
}

main().catch((e) => { console.error(e.message); process.exit(1); });
