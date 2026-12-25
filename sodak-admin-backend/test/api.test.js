// HISTORICAL: This file is the original integration test with root-relative imports.
// It has been superseded by test/integration/api.test.js (which has correct paths).
// It is deliberately excluded from "npm test" (the glob matches test/unit/*.test.js
// and test/integration/*.test.js, not test/*.test.js).  Kept for reference only.
process.env.NODE_ENV = 'test';
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL || 'postgres://postgres@localhost:5432/sodak_test';
process.env.JWT_SECRET = 'test-secret-test-secret-test-secret-123';
process.env.BCRYPT_ROUNDS = '4';
process.env.SUPERADMIN_EMAIL = 'root@sodak.test';
process.env.SUPERADMIN_PASSWORD = 'SuperSecret#12345';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const bcrypt = require('bcryptjs');

const { pool, query, withTx } = require('../src/config/db');
const { createApp } = require('../src/app');
const { registerListeners } = require('../src/services/eventBus');
const { ensureSuperAdmin } = require('../src/services/bootstrapService');
const regionService = require('../src/services/regionService');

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
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  execFileSync('node', [path.join(__dirname, '..', 'scripts', 'migrate.js')], { env: process.env, stdio: 'pipe' });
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

  // super admin sees everyone, and the unassigned queue
  assert.equal((await api('GET', '/api/v1/admin/users', { token: T.sa })).data.totalElements, 4);
  const un = await api('GET', '/api/v1/admin/users?unassigned=true', { token: T.sa });
  assert.deepEqual(un.data.content.map((u) => u.email), ['s4@stu.test']);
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
