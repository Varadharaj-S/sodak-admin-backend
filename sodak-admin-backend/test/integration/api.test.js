// Integration test: runs the real app against a real PostgreSQL database.
// Needs TEST_DATABASE_URL (a throw-away database - its public schema is DROPPED and re-created).
// Safety: requires explicit opt-in via ALLOW_DESTRUCTIVE_TEST_DB, TEST_DATABASE_NAME, TEST_DATABASE_HOST, TEST_DATABASE_PORT, TEST_DATABASE_USER.

if (process.env.NODE_ENV !== 'test') {
  console.error('FATAL: Integration tests require NODE_ENV=test. Refusing to run.');
  process.exit(1);
}

if (!process.env.TEST_DATABASE_URL) {
  console.error(
    'FATAL: TEST_DATABASE_URL is required. This suite drops and recreates the public schema.\n' +
    'Set TEST_DATABASE_URL to a disposable test database. Example:\n' +
    '  TEST_DATABASE_URL=postgres://postgres:pass@localhost:5432/sodak_test'
  );
  process.exit(1);
}

if (process.env.ALLOW_DESTRUCTIVE_TEST_DB !== 'true') {
  console.error(
    'FATAL: ALLOW_DESTRUCTIVE_TEST_DB=true is required.\n' +
    'This suite performs DROP SCHEMA public CASCADE. Set the variable to confirm you authorise destructive operations.'
  );
  process.exit(1);
}

if (!process.env.TEST_DATABASE_NAME) {
  console.error('FATAL: TEST_DATABASE_NAME is required (e.g. TEST_DATABASE_NAME=sodak_test). Must match the database in TEST_DATABASE_URL.');
  process.exit(1);
}

if (!process.env.TEST_DATABASE_HOST) {
  console.error('FATAL: TEST_DATABASE_HOST is required (e.g. TEST_DATABASE_HOST=localhost). Must match the host in TEST_DATABASE_URL.');
  process.exit(1);
}

if (!process.env.TEST_DATABASE_PORT) {
  console.error('FATAL: TEST_DATABASE_PORT is required (e.g. TEST_DATABASE_PORT=5432). Must match the port in TEST_DATABASE_URL.');
  process.exit(1);
}

if (!process.env.TEST_DATABASE_USER) {
  console.error('FATAL: TEST_DATABASE_USER is required (e.g. TEST_DATABASE_USER=postgres). Must match the user in TEST_DATABASE_URL.');
  process.exit(1);
}

const FORBIDDEN_DB_NAMES = ['sodak', 'sodak_production', 'sodak_prod', 'production', 'prod', 'postgres', 'defaultdb', 'main', 'master', 'live', 'staging', 'stage'];
const FORBIDDEN_HOSTS = ['production', 'prod'];
const APPROVED_DB = process.env.TEST_DATABASE_NAME.toLowerCase();
const APPROVED_HOST = process.env.TEST_DATABASE_HOST.toLowerCase();
const APPROVED_PORT = Number(process.env.TEST_DATABASE_PORT);
const APPROVED_USER = process.env.TEST_DATABASE_USER.toLowerCase();

if (FORBIDDEN_DB_NAMES.includes(APPROVED_DB)) {
  console.error(`FATAL: TEST_DATABASE_NAME "${APPROVED_DB}" is a production-like name. Refusing to run.`);
  process.exit(1);
}
if (FORBIDDEN_HOSTS.some((h) => APPROVED_HOST.includes(h))) {
  console.error(`FATAL: TEST_DATABASE_HOST "${APPROVED_HOST}" looks like a production host. Refusing to run.`);
  process.exit(1);
}
if (!Number.isInteger(APPROVED_PORT) || APPROVED_PORT < 1 || APPROVED_PORT > 65535) {
  console.error(`FATAL: TEST_DATABASE_PORT must be a valid port number (1-65535). Got: ${process.env.TEST_DATABASE_PORT}`);
  process.exit(1);
}

try {
  const dbUrl = new URL(process.env.TEST_DATABASE_URL);
  const dbName = dbUrl.pathname.replace(/^\//, '').toLowerCase();
  const dbHost = dbUrl.hostname.toLowerCase();
  const dbPort = Number(dbUrl.port || 5432);
  const dbUser = (dbUrl.username || '').toLowerCase();
  if (FORBIDDEN_DB_NAMES.includes(dbName)) {
    console.error(`FATAL: TEST_DATABASE_URL points to database "${dbName}" which looks like a production database. Refusing to run.`);
    process.exit(1);
  }
  if (FORBIDDEN_HOSTS.some((h) => dbHost.includes(h))) {
    console.error(`FATAL: TEST_DATABASE_URL host "${dbHost}" looks like a production host. Refusing to run.`);
    process.exit(1);
  }
  if (dbName !== APPROVED_DB) {
    console.error(`FATAL: TEST_DATABASE_URL database "${dbName}" does not match TEST_DATABASE_NAME "${APPROVED_DB}".`);
    process.exit(1);
  }
  if (dbHost !== APPROVED_HOST) {
    console.error(`FATAL: TEST_DATABASE_URL host "${dbHost}" does not match TEST_DATABASE_HOST "${APPROVED_HOST}".`);
    process.exit(1);
  }
  if (dbPort !== APPROVED_PORT) {
    console.error(`FATAL: TEST_DATABASE_URL port "${dbPort}" does not match TEST_DATABASE_PORT "${APPROVED_PORT}".`);
    process.exit(1);
  }
  if (dbUser !== APPROVED_USER) {
    console.error(`FATAL: TEST_DATABASE_URL user "${dbUser}" does not match TEST_DATABASE_USER "${APPROVED_USER}".`);
    process.exit(1);
  }
  console.log(`Integration tests targeting approved disposable database: ${dbName} on ${dbHost}:${dbPort} (user=${dbUser})`);
} catch {
  console.error('FATAL: TEST_DATABASE_URL is not a valid URL.');
  process.exit(1);
}

process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
process.env.JWT_SECRET = 'test-secret-test-secret-test-secret-123';
process.env.BCRYPT_ROUNDS = '4';
process.env.SUPERADMIN_EMAIL = 'root@sodak.test';
process.env.SUPERADMIN_PASSWORD = 'SuperSecret#12345';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const bcrypt = require('bcryptjs');

const { normalizeIP, resolveHostToIPs } = require('../../src/utils/dbHostVerify');
const { pool, query, withTx } = require('../../src/config/db');
const { createApp } = require('../../src/app');
const { registerListeners } = require('../../src/services/eventBus');
const { ensureSuperAdmin } = require('../../src/services/bootstrapService');
const regionService = require('../../src/services/regionService');

let server; let base;
const T = {}; // shared state between ordered tests

async function api(method, url, { token, body } = {}) {
  const res = await fetch(base + url, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const ct = res.headers.get('content-type') || '';
  const data = ct.includes('json') ? await res.json() : await res.arrayBuffer();
  return { status: res.status, data, headers: res.headers };
}

const login = async (email, password) => (await api('POST', '/api/v1/auth/login', { body: { email, password } })).data.accessToken;

/** Stand-in for the (out of scope) candidate registration flow. */
async function registerStudent(email, first, cityId) {
  return withTx(async (c) => {
    const hash = await bcrypt.hash('StudentPass#123', 4);
    const u = await query(`INSERT INTO users (email, password_hash) VALUES ($1, $2) RETURNING user_id`, [email, hash], c);
    const id = u.rows[0].user_id;
    await query(`INSERT INTO user_roles (user_id, role_id) SELECT $1, role_id FROM roles WHERE role_name='CANDIDATE'`, [id], c);
    await query(`INSERT INTO candidate_profiles (user_id, first_name, last_name, city_id) VALUES ($1, $2, 'Test', $3)`, [id, first, cityId], c);
    await regionService.placeStudentByCity(c, id, cityId);
    return id;
  });
}

before(async () => {
  const info = await pool.query(
    'SELECT current_database() AS db, current_user AS usr, inet_server_addr() AS host, inet_server_port() AS port');
  const { db, usr, host, port } = info.rows[0];

  // Unix socket connections carry no server IP — reject them explicitly.
  if (host === null) {
    throw new Error(
      'FATAL: PostgreSQL is connected via a Unix socket (inet_server_addr() is NULL). ' +
      'Integration tests require a TCP connection with an explicit host.'
    );
  }

  const actualDb = db.toLowerCase();
  const actualIp = normalizeIP(host);
  const actualPort = Number(port || 5432);
  const actualUser = (usr || '').toLowerCase();

  if (FORBIDDEN_DB_NAMES.includes(actualDb)) {
    throw new Error(`FATAL: Connected to database "${db}" which looks like a production database. Aborting before any destructive operation.`);
  }
  if (actualDb !== APPROVED_DB) {
    throw new Error(`FATAL: Connected database "${db}" does not match approved TEST_DATABASE_NAME "${APPROVED_DB}". Aborting.`);
  }
  if (actualPort !== APPROVED_PORT) {
    throw new Error(`FATAL: Connected port "${actualPort}" does not match approved TEST_DATABASE_PORT "${APPROVED_PORT}". Aborting.`);
  }
  if (actualUser !== APPROVED_USER) {
    throw new Error(`FATAL: Connected user "${actualUser}" does not match approved TEST_DATABASE_USER "${APPROVED_USER}". Aborting.`);
  }

  // Resolve the approved hostname to its IP set, then verify the actual server IP is in it.
  const approvedIPs = await resolveHostToIPs(APPROVED_HOST);
  if (FORBIDDEN_HOSTS.some((h) => approvedIPs.some((ip) => ip.includes(h)))) {
    throw new Error(`FATAL: Approved host "${APPROVED_HOST}" resolves to production-like IPs. Aborting.`);
  }
  if (!approvedIPs.includes(actualIp)) {
    throw new Error(
      `FATAL: Connected server IP "${actualIp}" is not in the approved set [${approvedIPs.join(', ')}] ` +
      `for TEST_DATABASE_HOST "${APPROVED_HOST}". Aborting.`
    );
  }

  console.log(`Verified connected database: ${db} (user=${usr}, server=${actualIp}:${actualPort}, approved IPs=[${approvedIPs.join(', ')}]) — matches approved config`);

  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  execFileSync('node', [path.join(__dirname, '..', '..', 'scripts', 'migrate.js')], { env: process.env, stdio: 'pipe' });
  registerListeners();
  await ensureSuperAdmin();
  server = createApp().listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => { server.close(); await pool.end(); });

test('super admin logs in; bad password rejected; protected routes need a token', async () => {
  assert.equal((await api('POST', '/api/v1/auth/login', { body: { email: 'root@sodak.test', password: 'wrong-password' } })).status, 401);
  T.sa = await login('root@sodak.test', 'SuperSecret#12345');
  assert.ok(T.sa);
  assert.equal((await api('GET', '/api/v1/superadmin/admins')).status, 401);
  T.saId = (await api('GET', '/api/v1/auth/me', { token: T.sa })).data.id;
});

test('there can only ever be ONE super admin (database enforced)', async () => {
  const other = await query(`INSERT INTO users (email, password_hash, account_status) VALUES ('x@y.test','h','ACTIVE') RETURNING user_id`);
  await assert.rejects(
    query(`INSERT INTO user_roles (user_id, role_id) SELECT $1, role_id FROM roles WHERE role_name='SUPERADMIN'`, [other.rows[0].user_id]),
    /Only one SUPERADMIN/);
  await assert.rejects(
    query(`DELETE FROM user_roles WHERE user_id = $1`, [T.saId]),
    /cannot be removed/);
  await query('DELETE FROM users WHERE user_id = $1', [other.rows[0].user_id]);
  // ensureSuperAdmin is idempotent
  await ensureSuperAdmin();
  const n = (await query(`SELECT COUNT(*) AS n FROM user_roles ur JOIN roles r USING(role_id) WHERE r.role_name='SUPERADMIN'`)).rows[0].n;
  assert.equal(n, 1);
  // nobody can promote the super admin, and it cannot disable itself
  assert.equal((await api('POST', `/api/v1/superadmin/admins/${T.saId}`, { token: T.sa })).status, 403);
  assert.equal((await api('DELETE', `/api/v1/admin/users/${T.saId}`, { token: T.sa })).status, 403);
});

test('super admin creates regions and several admins, one admin per region', async () => {
  const chn = await api('POST', '/api/v1/superadmin/regions', { token: T.sa, body: { code: 'chn', name: 'Chennai Region' } });
  assert.equal(chn.status, 201);
  assert.equal(chn.data.region_code, 'CHN');
  T.chn = chn.data.region_id;
  T.blr = (await api('POST', '/api/v1/superadmin/regions', { token: T.sa, body: { code: 'BLR', name: 'Bangalore Region' } })).data.region_id;
  assert.equal((await api('POST', '/api/v1/superadmin/regions', { token: T.sa, body: { code: 'CHN', name: 'Dup' } })).status, 409);

  const a1 = await api('POST', '/api/v1/superadmin/admins', { token: T.sa, body: { email: 'admin1@sodak.test', password: 'AdminPass#12345', regionIds: [T.chn] } });
  const a2 = await api('POST', '/api/v1/superadmin/admins', { token: T.sa, body: { email: 'admin2@sodak.test', password: 'AdminPass#12345', regionIds: [T.blr] } });
  assert.equal(a1.status, 201); assert.equal(a2.status, 201);
  T.a1 = a1.data.userId; T.a2 = a2.data.userId;

  // a region has a single active admin: a 2nd admin takes it over (transfer), it is not shared
  const list = await api('GET', '/api/v1/superadmin/admins', { token: T.sa });
  assert.equal(list.data.totalElements, 2);
  const regions = (await api('GET', '/api/v1/superadmin/regions', { token: T.sa })).data;
  assert.equal(regions.find((r) => r.region_id === T.chn).admin_id, T.a1);
  assert.equal(regions.find((r) => r.region_id === T.blr).admin_id, T.a2);

  assert.equal((await api('POST', '/api/v1/superadmin/admins', { token: T.sa, body: { email: 'weak@sodak.test', password: 'short' } })).status, 400);
});

test('students are placed in a region by city and each admin sees only their own region', async () => {
  const country = (await query(`INSERT INTO countries (country_name) VALUES ('India') RETURNING country_id`)).rows[0].country_id;
  T.cityChennai = (await query(`INSERT INTO cities (city_name, country_id) VALUES ('Chennai', $1) RETURNING city_id`, [country])).rows[0].city_id;
  T.cityBlr = (await query(`INSERT INTO cities (city_name, country_id) VALUES ('Bengaluru', $1) RETURNING city_id`, [country])).rows[0].city_id;
  T.cityOther = (await query(`INSERT INTO cities (city_name, country_id) VALUES ('Delhi', $1) RETURNING city_id`, [country])).rows[0].city_id;
  assert.equal((await api('PUT', `/api/v1/superadmin/regions/${T.chn}/cities/${T.cityChennai}`, { token: T.sa })).status, 204);
  assert.equal((await api('PUT', `/api/v1/superadmin/regions/${T.blr}/cities/${T.cityBlr}`, { token: T.sa })).status, 204);

  T.s1 = await registerStudent('s1@stu.test', 'Asha', T.cityChennai);
  T.s2 = await registerStudent('s2@stu.test', 'Bala', T.cityChennai);
  T.s3 = await registerStudent('s3@stu.test', 'Chitra', T.cityBlr);
  T.s4 = await registerStudent('s4@stu.test', 'Dev', T.cityOther); // city with no region

  T.ad1 = await login('admin1@sodak.test', 'AdminPass#12345');
  T.ad2 = await login('admin2@sodak.test', 'AdminPass#12345');

  const mine = await api('GET', '/api/v1/admin/users', { token: T.ad1 });
  assert.deepEqual(mine.data.content.map((u) => u.email).sort(), ['s1@stu.test', 's2@stu.test']);
  const pending = await api('GET', '/api/v1/admin/users/pending', { token: T.ad2 });
  assert.deepEqual(pending.data.content.map((u) => u.email), ['s3@stu.test']);

  // super admin has global oversight — sees everyone (architecture v2.0)
  assert.equal((await api('GET', '/api/v1/admin/users', { token: T.sa })).data.totalElements, 4);
  const un = await api('GET', '/api/v1/admin/users?unassigned=true', { token: T.sa });
  assert.deepEqual(un.data.content.map((u) => u.email), ['s4@stu.test']);
  // super admin can also view via the dedicated superadmin students endpoint
  assert.equal((await api('GET', '/api/v1/superadmin/students', { token: T.sa })).data.totalElements, 4);
  // an admin cannot use the unassigned / adminId switches to widen their view
  assert.equal((await api('GET', '/api/v1/admin/users?unassigned=true', { token: T.ad1 })).data.totalElements, 2);
  assert.equal((await api('GET', `/api/v1/admin/users?adminId=${T.a2}`, { token: T.ad1 })).data.totalElements, 2);

  const viaSuper = await api('GET', `/api/v1/superadmin/admins/${T.a1}/users`, { token: T.sa });
  assert.equal(viaSuper.data.totalElements, 2);
});

test('admin approves / rejects only inside their region, with notifications and audit', async () => {
  // s3 belongs to admin2's region
  assert.equal((await api('POST', `/api/v1/admin/users/${T.s3}/approve`, { token: T.ad1 })).status, 404);

  const ok = await api('POST', `/api/v1/admin/users/${T.s1}/approve`, { token: T.ad1 });
  assert.equal(ok.status, 200); assert.equal(ok.data.accountStatus, 'ACTIVE');
  assert.equal((await api('POST', `/api/v1/admin/users/${T.s1}/approve`, { token: T.ad1 })).status, 409);
  const u = (await query('SELECT approved_by FROM users WHERE user_id=$1', [T.s1])).rows[0];
  assert.equal(u.approved_by, T.a1);
  assert.equal((await query(`SELECT COUNT(*) AS n FROM notifications WHERE user_id=$1 AND type='ACCOUNT_APPROVED'`, [T.s1])).rows[0].n, 1);

  assert.equal((await api('POST', `/api/v1/admin/users/${T.s2}/reject`, { token: T.ad1, body: {} })).status, 400);
  const rej = await api('POST', `/api/v1/admin/users/${T.s2}/reject`, { token: T.ad1, body: { reason: 'Not a student of the partner college' } });
  assert.equal(rej.data.accountStatus, 'DISABLED');
  assert.equal((await api('POST', '/api/v1/auth/login', { body: { email: 's2@stu.test', password: 'StudentPass#123' } })).status, 403);

  // approved student can now log in
  assert.equal((await api('POST', '/api/v1/auth/login', { body: { email: 's1@stu.test', password: 'StudentPass#123' } })).status, 200);

  const logs = await api('GET', '/api/v1/superadmin/audit-logs?action=USER_APPROVED', { token: T.sa });
  assert.equal(logs.data.totalElements, 1);
  assert.equal(logs.data.content[0].actor_user_id, T.a1);
});

test('role walls: admins cannot reach super admin routes, change regions, or touch other admins', async () => {
  assert.equal((await api('GET', '/api/v1/superadmin/admins', { token: T.ad1 })).status, 403);
  assert.equal((await api('POST', '/api/v1/superadmin/regions', { token: T.ad1, body: { code: 'XX', name: 'Nope' } })).status, 403);
  assert.equal((await api('GET', '/api/v1/superadmin/students', { token: T.ad1 })).status, 403);
  assert.equal((await api('POST', `/api/v1/admin/users/${T.s1}`, { token: T.ad1, body: { regionId: T.blr } })).status, 403);
  assert.equal((await api('DELETE', `/api/v1/admin/users/${T.s1}?removeFromRegion=true`, { token: T.ad1 })).status, 403);
  assert.equal((await api('POST', `/api/v1/admin/users/${T.a2}/approve`, { token: T.ad1 })).status, 403); // another admin
  assert.equal((await api('POST', `/api/v1/admin/users/${T.saId}/approve`, { token: T.ad1 })).status, 403);
});

test('super admin moves a student between regions and the cohort follows', async () => {
  assert.equal((await api('PUT', `/api/v1/superadmin/users/${T.s4}/region`, { token: T.sa, body: { regionId: T.blr } })).status, 200);
  const a2 = await api('GET', '/api/v1/admin/users', { token: T.ad2 });
  assert.deepEqual(a2.data.content.map((u) => u.email).sort(), ['s3@stu.test', 's4@stu.test']);

  await api('PUT', `/api/v1/superadmin/users/${T.s4}/region`, { token: T.sa, body: { regionId: T.chn } });
  assert.equal((await api('GET', '/api/v1/admin/users', { token: T.ad2 })).data.totalElements, 1);
  assert.equal((await api('GET', '/api/v1/admin/users', { token: T.ad1 })).data.content.some((u) => u.email === 's4@stu.test'), true);
  // a student never has two active admins
  const dup = await query(`SELECT user_id FROM admin_user_assignments WHERE revoked_at IS NULL GROUP BY user_id HAVING COUNT(*) > 1`);
  assert.equal(dup.rowCount, 0);
});

test('access grants are limited to the admin\'s own students; revoke keeps history', async () => {
  const author = (await query(`INSERT INTO users (email, password_hash, account_status) VALUES ('author@sodak.test','h','ACTIVE') RETURNING user_id`)).rows[0].user_id;
  await query(`INSERT INTO user_roles (user_id, role_id) SELECT $1, role_id FROM roles WHERE role_name='CANDIDATE'`, [author]);
  await query(`INSERT INTO candidate_profiles (user_id, first_name, last_name) VALUES ($1,'Ann','Author')`, [author]);
  T.author = author;
  T.problem = (await query(`INSERT INTO problems (slug,title,description,difficulty,author_id,visibility) VALUES ('two-sum','Two Sum','d','EASY',$1,'RESTRICTED') RETURNING problem_id`, [author])).rows[0].problem_id;
  T.track = (await query(`INSERT INTO tracks (track_name,author_id,visibility) VALUES ('DSA 101',$1,'RESTRICTED') RETURNING track_id`, [author])).rows[0].track_id;

  const g = await api('POST', `/api/v1/admin/users/${T.s1}/access/tracks/${T.track}`, { token: T.ad1, body: { levelAccess: 'SOLVE' } });
  assert.equal(g.status, 201); assert.equal(g.data.level_access, 'SOLVE');
  assert.equal((await api('POST', `/api/v1/admin/users/${T.s1}/access/tracks/${T.track}`, { token: T.ad1 })).status, 409);
  assert.equal((await api('POST', `/api/v1/admin/users/${T.s1}/access/tracks/${T.track}`, { token: T.ad2 })).status, 404); // other region
  assert.equal((await api('POST', `/api/v1/admin/users/${T.s1}/access/tracks/99999`, { token: T.ad1 })).status, 404);
  assert.equal((await api('POST', `/api/v1/admin/users/${T.s1}/access/problems/${T.problem}`, { token: T.ad1, body: { expiresAt: '2000-01-01T00:00:00Z' } })).status, 400);
  assert.equal((await api('POST', `/api/v1/admin/users/${T.s1}/access/problems/${T.problem}`, { token: T.ad1 })).status, 201);

  assert.equal((await api('DELETE', `/api/v1/admin/users/${T.s1}/access/tracks/${T.track}`, { token: T.ad1 })).status, 200);
  assert.equal((await api('DELETE', `/api/v1/admin/users/${T.s1}/access/tracks/${T.track}`, { token: T.ad1 })).status, 404);
  const hist = await query('SELECT revoked_at FROM candidate_track_access WHERE candidate_id=$1', [T.s1]);
  assert.equal(hist.rowCount, 1); assert.ok(hist.rows[0].revoked_at); // row kept, not deleted
});

test('disable revokes tokens; re-activate restores access', async () => {
  const tok = await api('POST', '/api/v1/auth/login', { body: { email: 's1@stu.test', password: 'StudentPass#123' } });
  assert.equal((await api('DELETE', `/api/v1/admin/users/${T.s1}`, { token: T.ad1 })).data.accountStatus, 'DISABLED');
  assert.equal((await api('POST', '/api/v1/auth/refresh', { body: { refreshToken: tok.data.refreshToken } })).status, 401);
  assert.equal((await api('POST', `/api/v1/admin/users/${T.s1}`, { token: T.ad1 })).data.accountStatus, 'ACTIVE');
  assert.equal((await api('POST', '/api/v1/auth/login', { body: { email: 's1@stu.test', password: 'StudentPass#123' } })).status, 200);
});

test('transferring a region moves its students to the new admin', async () => {
  const r = await api('PUT', `/api/v1/superadmin/regions/${T.blr}/admin/${T.a1}`, { token: T.sa });
  assert.equal(r.status, 200); assert.equal(r.data.admin_id, T.a1);
  assert.equal((await api('GET', '/api/v1/admin/users', { token: T.ad2 })).data.totalElements, 0);
  assert.equal((await api('GET', '/api/v1/admin/users', { token: T.ad1 })).data.totalElements, 4); // s1,s2(disabled),s4 + s3
  assert.equal((await api('PUT', `/api/v1/superadmin/regions/${T.blr}/admin/${T.saId}`, { token: T.sa })).status, 400);
});

test('revoking an admin frees regions, unassigns students and kills their access at once', async () => {
  const r = await api('DELETE', `/api/v1/superadmin/admins/${T.a1}`, { token: T.sa });
  assert.equal(r.status, 200);
  assert.deepEqual(r.data.freedRegionIds.sort(), [T.chn, T.blr].sort());
  assert.ok(r.data.unassignedStudents >= 3);
  // same still-valid JWT is now refused: roles are re-read from the DB on every request
  assert.equal((await api('GET', '/api/v1/admin/users', { token: T.ad1 })).status, 403);
  // region can be handed to the other admin and the cohort is rebuilt
  await api('PUT', `/api/v1/superadmin/regions/${T.chn}/admin/${T.a2}`, { token: T.sa });
  assert.equal((await api('GET', '/api/v1/admin/users', { token: T.ad2 })).data.totalElements, 3);
  assert.equal((await api('POST', `/api/v1/superadmin/regions/${T.chn}/sync`, { token: T.sa })).data.added, 0);
});

test('authors: assign, list assets, revoke keeps their work', async () => {
  const a = await api('POST', `/api/v1/superadmin/authors/${T.author}`, { token: T.sa, body: {} });
  assert.equal(a.status, 201);
  assert.equal((await api('POST', `/api/v1/superadmin/authors/${T.author}`, { token: T.sa, body: {} })).status, 409);
  const probs = await api('GET', `/api/v1/superadmin/authors/${T.author}/problems`, { token: T.sa });
  assert.equal(probs.data.content[0].slug, 'two-sum');
  assert.equal((await api('GET', `/api/v1/superadmin/authors/${T.author}/tracks`, { token: T.sa })).data.content[0].track_name, 'DSA 101');
  assert.equal((await api('GET', '/api/v1/superadmin/authors', { token: T.sa })).data.totalElements, 1);
  assert.equal((await api('DELETE', `/api/v1/superadmin/authors/${T.author}`, { token: T.sa })).status, 200);
  assert.equal((await query('SELECT COUNT(*) AS n FROM problems WHERE author_id=$1', [T.author])).rows[0].n, 1);
});

test('college performance export streams a real .xlsx', async () => {
  const col = (await query(`INSERT INTO colleges (college_name, domain) VALUES ('Sodak Institute','sodak.edu') RETURNING college_id`)).rows[0].college_id;
  await query(`INSERT INTO college_memberships (college_id, user_id) VALUES ($1,$2)`, [col, T.s1]);
  const res = await api('GET', `/api/v1/superadmin/colleges/${col}/performance/export`, { token: T.sa });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /spreadsheetml/);
  assert.equal(Buffer.from(res.data).subarray(0, 2).toString(), 'PK');
  assert.equal((await api('GET', '/api/v1/superadmin/colleges/9999/performance/export', { token: T.sa })).status, 404);
});

test('malformed query parameters are rejected with 400, never a 500', async () => {
  for (const url of [
    '/api/v1/admin/users?regionId=abc', '/api/v1/admin/users?status=BOGUS', '/api/v1/admin/users?adminId=1;drop',
    '/api/v1/superadmin/audit-logs?actorId=zzz', '/api/v1/superadmin/admins/abc/users', '/api/v1/admin/users?regionId=99999999999999999999',
  ]) {
    const r = await api('GET', url, { token: T.sa });
    assert.equal(r.status, 400, `${url} -> ${r.status}`);
  }
  assert.equal((await api('GET', '/api/v1/admin/users?q=%27%3B%20DROP%20TABLE%20users%3B--', { token: T.sa })).status, 200);
  assert.equal((await api('GET', '/api/v1/admin/users?page=-5&size=100000', { token: T.sa })).status, 200);
  assert.equal((await query(`SELECT to_regclass('public.users') AS t`)).rows[0].t, 'users');
});

test('malformed JSON and oversized bodies are handled', async () => {
  const bad = await fetch(base + '/api/v1/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{not json' });
  assert.equal(bad.status, 400);
  const big = await fetch(base + '/api/v1/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'a@b.co', password: 'x'.repeat(200000) }) });
  assert.ok([400, 413].includes(big.status), `oversized body -> ${big.status}`);
  assert.equal((await api('GET', '/api/v1/nope', { token: T.sa })).status, 404);
});

/* ======================= hardening: security, concurrency, scale ======================= */

test('refresh-token rotation: reuse is refused, parallel refreshes yield exactly one winner, logout revokes', async () => {
  const first = (await api('POST', '/api/v1/auth/login', { body: { email: 's1@stu.test', password: 'StudentPass#123' } })).data;
  const second = await api('POST', '/api/v1/auth/refresh', { body: { refreshToken: first.refreshToken } });
  assert.equal(second.status, 200);
  assert.equal((await api('POST', '/api/v1/auth/refresh', { body: { refreshToken: first.refreshToken } })).status, 401, 'old token is dead after rotation');

  const parallel = await Promise.all(Array.from({ length: 6 }, () =>
    api('POST', '/api/v1/auth/refresh', { body: { refreshToken: second.data.refreshToken } })));
  assert.equal(parallel.filter((r) => r.status === 200).length, 1, 'only one concurrent refresh may succeed');

  const t = (await api('POST', '/api/v1/auth/login', { body: { email: 's1@stu.test', password: 'StudentPass#123' } })).data;
  assert.equal((await api('POST', '/api/v1/auth/logout', { token: t.accessToken, body: { refreshToken: t.refreshToken } })).status, 204);
  assert.equal((await api('POST', '/api/v1/auth/refresh', { body: { refreshToken: t.refreshToken } })).status, 401);
});

test('JWT attacks: forged role claim, wrong secret, missing issuer/audience and disabled-after-issue are all refused', async () => {
  const jwt = require('jsonwebtoken');
  const forged = jwt.sign({ roles: ['SUPERADMIN'] }, 'attacker-secret-attacker-secret-1234567', { subject: String(T.s1) });
  assert.equal((await api('GET', '/api/v1/superadmin/admins', { token: forged })).status, 401);
  // token without issuer/audience is rejected even with the correct secret
  const noIssuer = jwt.sign({ roles: ['SUPERADMIN'] }, process.env.JWT_SECRET, { subject: String(T.s1) });
  assert.equal((await api('GET', '/api/v1/superadmin/admins', { token: noIssuer })).status, 401, 'missing issuer/audience -> 401');
  // correctly signed token of a STUDENT that claims SUPERADMIN: DB roles win
  const lying = jwt.sign({ roles: ['SUPERADMIN'] }, process.env.JWT_SECRET, {
    subject: String(T.s1), issuer: 'sodak-admin-backend', audience: 'sodak-platform',
  });
  assert.equal((await api('GET', '/api/v1/superadmin/admins', { token: lying })).status, 403);
  // admin disabled directly in the DB: the still-valid token stops working immediately
  const tmp = await api('POST', '/api/v1/superadmin/admins', { token: T.sa, body: { email: 'tmpadmin@sodak.test', password: 'AdminPass#12345' } });
  const tok = await login('tmpadmin@sodak.test', 'AdminPass#12345');
  assert.equal((await api('GET', '/api/v1/admin/users', { token: tok })).status, 200);
  await query(`UPDATE users SET account_status='DISABLED' WHERE user_id=$1`, [tmp.data.userId]);
  assert.equal((await api('GET', '/api/v1/admin/users', { token: tok })).status, 401);
});

test('RACE: concurrent approvals of the same student produce exactly one approval', async () => {
  const id = await registerStudent('race@stu.test', 'Race', T.cityChennai); // lands in CHN -> admin2
  const res = await Promise.all(Array.from({ length: 8 }, () => api('POST', `/api/v1/admin/users/${id}/approve`, { token: T.ad2 })));
  const codes = res.map((r) => r.status).sort();
  assert.equal(res.filter((r) => r.status === 200).length, 1, `statuses: ${codes}`);
  assert.ok(res.filter((r) => r.status !== 200).every((r) => r.status === 409), `statuses: ${codes}`);
  assert.equal((await query(`SELECT COUNT(*) AS n FROM audit_logs WHERE action='USER_APPROVED' AND target_id=$1`, [String(id)])).rows[0].n, 1, 'one audit row');
  assert.equal((await query(`SELECT COUNT(*) AS n FROM notifications WHERE user_id=$1 AND type='ACCOUNT_APPROVED'`, [id])).rows[0].n, 1, 'one notification');
});

test('RACE: two admins grabbing the same region at once leave exactly one owner and a consistent cohort', async () => {
  const reg = (await api('POST', '/api/v1/superadmin/regions', { token: T.sa, body: { code: 'DEL', name: 'Delhi Region' } })).data.region_id;
  const mk = async (n) => (await api('POST', '/api/v1/superadmin/admins', { token: T.sa, body: { email: `race${n}@sodak.test`, password: 'AdminPass#12345' } })).data.userId;
  const [x, y] = [await mk(1), await mk(2)];
  const sid = await registerStudent('del1@stu.test', 'Del', T.cityOther);
  await api('PUT', `/api/v1/superadmin/users/${sid}/region`, { token: T.sa, body: { regionId: reg } });

  const res = await Promise.all([x, y, x, y].map((a) => api('PUT', `/api/v1/superadmin/regions/${reg}/admin/${a}`, { token: T.sa })));
  assert.ok(res.every((r) => [200, 409].includes(r.status)), `no 500s allowed, got ${res.map((r) => r.status)}`);
  assert.equal((await query('SELECT COUNT(*) AS n FROM admin_regions WHERE region_id=$1 AND revoked_at IS NULL', [reg])).rows[0].n, 1);
  assert.equal((await query('SELECT COUNT(*) AS n FROM admin_user_assignments WHERE user_id=$1 AND revoked_at IS NULL', [sid])).rows[0].n, 1);
  const owner = (await query('SELECT admin_id FROM admin_regions WHERE region_id=$1 AND revoked_at IS NULL', [reg])).rows[0].admin_id;
  const cohort = (await query('SELECT admin_id FROM admin_user_assignments WHERE user_id=$1 AND revoked_at IS NULL', [sid])).rows[0].admin_id;
  assert.equal(cohort, owner, 'the student belongs to the admin that owns the region');
  T.delRegion = reg;
});

test('region lifecycle: rename, deactivate blocks new use, unassign, city unmap, admin self-service views', async () => {
  const patched = await api('PATCH', `/api/v1/superadmin/regions/${T.delRegion}`, { token: T.sa, body: { name: 'Delhi NCR', status: 'INACTIVE' } });
  assert.equal(patched.data.region_name, 'Delhi NCR'); assert.equal(patched.data.status, 'INACTIVE');
  assert.equal((await api('PATCH', `/api/v1/superadmin/regions/${T.delRegion}`, { token: T.sa, body: {} })).status, 400);
  assert.equal((await api('PUT', `/api/v1/superadmin/users/${T.s3}/region`, { token: T.sa, body: { regionId: T.delRegion } })).status, 409);
  assert.equal((await api('PATCH', '/api/v1/superadmin/regions/99999', { token: T.sa, body: { name: 'zz' } })).status, 404);

  const un = await api('DELETE', `/api/v1/superadmin/regions/${T.delRegion}/admin`, { token: T.sa });
  assert.equal(un.status, 200); assert.equal(un.data.admin_id, null);
  assert.equal((await api('DELETE', `/api/v1/superadmin/regions/${T.delRegion}/admin`, { token: T.sa })).status, 409);
  assert.equal((await query('SELECT COUNT(*) AS n FROM admin_user_assignments WHERE region_id=$1 AND revoked_at IS NULL', [T.delRegion])).rows[0].n, 0);

  assert.equal((await api('DELETE', `/api/v1/superadmin/regions/${T.chn}/cities/${T.cityBlr}`, { token: T.sa })).status, 404);
  assert.equal((await api('DELETE', `/api/v1/superadmin/regions/${T.blr}/cities/${T.cityBlr}`, { token: T.sa })).status, 204);

  const mine = await api('GET', '/api/v1/admin/regions', { token: T.ad2 });
  assert.ok(mine.data.length >= 1 && mine.data.every((r) => r.admin_id === T.a2), 'an admin only sees regions they own');
  assert.ok((await api('GET', '/api/v1/admin/regions', { token: T.sa })).data.length >= 3);
  assert.equal((await api('GET', `/api/v1/superadmin/admins/${T.a2}/regions`, { token: T.sa })).status, 200);
  assert.equal((await api('GET', `/api/v1/superadmin/admins/${T.s1}/regions`, { token: T.sa })).status, 404, 'a student id is not an admin id');
});

test('account rules: duplicate admin email 409; promote an existing student with a region in one call', async () => {
  assert.equal((await api('POST', '/api/v1/superadmin/admins', { token: T.sa, body: { email: 'ADMIN2@sodak.test', password: 'AdminPass#12345' } })).status, 409, 'email is case-insensitive');
  const reg = (await api('POST', '/api/v1/superadmin/regions', { token: T.sa, body: { code: 'MUM', name: 'Mumbai Region' } })).data.region_id;
  const sid = await registerStudent('promo@stu.test', 'Promo', T.cityOther);
  await query(`UPDATE users SET account_status='ACTIVE' WHERE user_id=$1`, [sid]);
  const r = await api('POST', `/api/v1/superadmin/admins/${sid}`, { token: T.sa, body: { regionIds: [reg] } });
  assert.equal(r.status, 201);
  const roles = (await api('GET', '/api/v1/auth/me', { token: await login('promo@stu.test', 'StudentPass#123') })).data.roles;
  assert.ok(roles.includes('ADMIN'));
  // a promoted student can no longer be managed as a student
  assert.equal((await api('POST', `/api/v1/admin/users/${sid}/approve`, { token: T.sa })).status, 403);
});

test('SCALE: a 5,000-student region lists, filters and pages quickly', async () => {
  const reg = (await api('POST', '/api/v1/superadmin/regions', { token: T.sa, body: { code: 'BIG', name: 'Big Region' } })).data.region_id;
  const adm = (await api('POST', '/api/v1/superadmin/admins', { token: T.sa, body: { email: 'bigadmin@sodak.test', password: 'AdminPass#12345', regionIds: [reg] } })).data.userId;
  const hash = await bcrypt.hash('x', 4);
  await withTx(async (c) => {
    await query(`INSERT INTO users (email, password_hash, account_status)
                 SELECT 'bulk' || g || '@stu.test', $1, CASE WHEN g % 5 = 0 THEN 'PENDING' ELSE 'ACTIVE' END FROM generate_series(1, 5000) g`, [hash], c);
    await query(`INSERT INTO user_roles (user_id, role_id) SELECT user_id, (SELECT role_id FROM roles WHERE role_name='CANDIDATE') FROM users WHERE email LIKE 'bulk%'`, [], c);
    await query(`INSERT INTO candidate_profiles (user_id, first_name, last_name, region_id) SELECT user_id, 'Bulk', email, $1 FROM users WHERE email LIKE 'bulk%'`, [reg], c);
  });
  const t0 = Date.now();
  const sync = await api('POST', `/api/v1/superadmin/regions/${reg}/sync`, { token: T.sa });
  const syncMs = Date.now() - t0;
  assert.equal(sync.data.added, 5000);

  const tok = await login('bigadmin@sodak.test', 'AdminPass#12345');
  const timed = async (url) => { const s = Date.now(); const r = await api('GET', url, { token: tok }); return { r, ms: Date.now() - s }; };
  const list = await timed('/api/v1/admin/users?size=100&page=7');
  const pend = await timed('/api/v1/admin/users/pending?size=50');
  const search = await timed('/api/v1/admin/users?q=bulk4999');
  assert.equal(list.r.data.totalElements, 5000); assert.equal(list.r.data.content.length, 100);
  assert.equal(pend.r.data.totalElements, 1000);
  assert.equal(search.r.data.totalElements, 1);
  console.log(`# perf: sync(5000)=${syncMs}ms list=${list.ms}ms pending=${pend.ms}ms search=${search.ms}ms`);
  for (const [name, ms] of [['sync', syncMs], ['list', list.ms], ['pending', pend.ms], ['search', search.ms]]) assert.ok(ms < 1500, `${name} took ${ms}ms`);
  // sync is idempotent
  assert.equal((await api('POST', `/api/v1/superadmin/regions/${reg}/sync`, { token: T.sa })).data.added, 0);
});

/* ======================= new feature tests ======================= */

test('logout-all revokes every active refresh token', async () => {
  const a = (await api('POST', '/api/v1/auth/login', { body: { email: 's1@stu.test', password: 'StudentPass#123' } })).data;
  const b = (await api('POST', '/api/v1/auth/login', { body: { email: 's1@stu.test', password: 'StudentPass#123' } })).data;
  const r = await api('POST', '/api/v1/auth/logout-all', { token: a.accessToken });
  assert.equal(r.status, 200);
  assert.ok(r.data.revokedCount >= 2);
  assert.equal((await api('POST', '/api/v1/auth/refresh', { body: { refreshToken: a.refreshToken } })).status, 401);
  assert.equal((await api('POST', '/api/v1/auth/refresh', { body: { refreshToken: b.refreshToken } })).status, 401);
});

test('CORS: preflight returns expected headers', async () => {
  const res = await fetch(base + '/api/v1/auth/login', { method: 'OPTIONS' });
  assert.equal(res.status, 204);
  assert.ok(res.headers.get('access-control-allow-origin'));
  assert.ok(res.headers.get('access-control-allow-methods'));
});

test('request-id: every response includes X-Request-Id', async () => {
  const res = await fetch(base + '/actuator/health');
  assert.ok(res.headers.get('x-request-id'));
});

test('health check returns UP when the database is reachable', async () => {
  const res = await api('GET', '/actuator/health');
  assert.equal(res.status, 200);
  assert.equal(res.data.status, 'UP');
});

/* ======================= Phase 2 tests ======================= */

test('request-id: malicious X-Request-Id is replaced, valid one is forwarded', async () => {
  const bad = await fetch(base + '/actuator/health', { headers: { 'x-request-id': '<script>alert(1)</script>' } });
  const id = bad.headers.get('x-request-id');
  assert.ok(id);
  assert.ok(!id.includes('<script>'), 'dangerous request ID must be rejected');

  const good = await fetch(base + '/actuator/health', { headers: { 'x-request-id': 'abc-123/test:ok' } });
  assert.equal(good.headers.get('x-request-id'), 'abc-123/test:ok');
});

test('session versioning: logout-all invalidates existing access tokens', async () => {
  const login1 = (await api('POST', '/api/v1/auth/login', { body: { email: 's1@stu.test', password: 'StudentPass#123' } })).data;
  assert.equal((await api('GET', '/api/v1/auth/me', { token: login1.accessToken })).status, 200);
  await api('POST', '/api/v1/auth/logout-all', { token: login1.accessToken });
  const check = await api('GET', '/api/v1/auth/me', { token: login1.accessToken });
  assert.equal(check.status, 401, 'access token must be rejected after logout-all due to session version bump');
  const login2 = (await api('POST', '/api/v1/auth/login', { body: { email: 's1@stu.test', password: 'StudentPass#123' } })).data;
  assert.equal((await api('GET', '/api/v1/auth/me', { token: login2.accessToken })).status, 200, 'fresh login works after logout-all');
});

test('refresh-token family revocation is committed even when the error is thrown', async () => {
  const login1 = (await api('POST', '/api/v1/auth/login', { body: { email: 's1@stu.test', password: 'StudentPass#123' } })).data;
  const rotated = (await api('POST', '/api/v1/auth/refresh', { body: { refreshToken: login1.refreshToken } })).data;
  assert.ok(rotated.refreshToken);
  const reuse = await api('POST', '/api/v1/auth/refresh', { body: { refreshToken: login1.refreshToken } });
  assert.equal(reuse.status, 401, 'reuse of old token is rejected');
  const secondReuse = await api('POST', '/api/v1/auth/refresh', { body: { refreshToken: rotated.refreshToken } });
  assert.equal(secondReuse.status, 401, 'entire family is dead after reuse — the revocation was committed, not rolled back');
});

test('audit_logs are immutable: UPDATE and DELETE are blocked by trigger', async () => {
  const logs = await query('SELECT log_id FROM audit_logs LIMIT 1');
  if (logs.rows[0]) {
    await assert.rejects(
      query('UPDATE audit_logs SET action = $1 WHERE log_id = $2', ['TAMPERED', logs.rows[0].log_id]),
      /immutable/, 'UPDATE on audit_logs must be rejected');
    await assert.rejects(
      query('DELETE FROM audit_logs WHERE log_id = $1', [logs.rows[0].log_id]),
      /immutable/, 'DELETE on audit_logs must be rejected');
  }
});

/* ======================= Phase 3: RBAC hierarchy ======================= */

test('RBAC: cross-region IDOR — admin is cohort-scoped, SA has global access (architecture v2.0)', async () => {
  // Re-assign admin1 for this test: give them CHN back
  await api('PUT', `/api/v1/superadmin/regions/${T.chn}/admin/${T.a1}`, { token: T.sa });
  const a1Tok = await login('admin1@sodak.test', 'AdminPass#12345');

  // admin1 cannot approve s3 (admin2's region) — cohort isolation
  const approve = await api('POST', `/api/v1/admin/users/${T.s3}/approve`, { token: a1Tok });
  assert.equal(approve.status, 404, 'cross-region approve must be 404 (no probing)');

  // admin1 cannot disable s3
  const dis = await api('DELETE', `/api/v1/admin/users/${T.s3}`, { token: a1Tok });
  assert.equal(dis.status, 404, 'cross-region disable must be 404');

  // admin1 cannot grant access to s3
  if (T.track) {
    const grant = await api('POST', `/api/v1/admin/users/${T.s3}/access/tracks/${T.track}`, { token: a1Tok });
    assert.equal(grant.status, 404, 'cross-region access grant must be 404');
  }

  // but super admin CAN access any student globally (architecture v2.0)
  const saApprove = await api('POST', `/api/v1/admin/users/${T.s3}/approve`, { token: T.sa });
  assert.ok([200, 409].includes(saApprove.status), 'SA has global student access — no cohort restriction');
});

test('RBAC: forged region/role in request body is ignored — the server derives identity from the token', async () => {
  const a1Tok = await login('admin1@sodak.test', 'AdminPass#12345');
  // even if admin sends adminId of another admin, they only see their own students
  const mine = await api('GET', `/api/v1/admin/users?adminId=${T.a2}`, { token: a1Tok });
  const ownStudents = await api('GET', '/api/v1/admin/users', { token: a1Tok });
  assert.equal(mine.data.totalElements, ownStudents.data.totalElements, 'adminId parameter is ignored for non-SA');
});

test('RBAC: Super Admin global student view via /superadmin/students works correctly', async () => {
  const all = await api('GET', '/api/v1/superadmin/students', { token: T.sa });
  assert.ok(all.data.totalElements > 0, 'SA can view all students via superadmin endpoint');
  // filter by region
  const byRegion = await api('GET', `/api/v1/superadmin/students?regionId=${T.chn}`, { token: T.sa });
  assert.ok(byRegion.data.totalElements > 0);
  assert.ok(byRegion.data.totalElements <= all.data.totalElements);
  // admin cannot access superadmin students endpoint
  assert.equal((await api('GET', '/api/v1/superadmin/students', { token: T.ad2 })).status, 403);
});
