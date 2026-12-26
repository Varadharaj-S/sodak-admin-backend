const h = require('./helpers');
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const bus = require('../../src/services/eventBus');
const userAdmin = require('../../src/services/userAdminService');
const regions = require('../../src/services/regionService');
const sa = require('../../src/services/superAdminService');
const access = require('../../src/services/accessService');
const directory = require('../../src/services/directoryService');
const bootstrap = require('../../src/services/bootstrapService');
const audit = require('../../src/services/auditService');
const { collegePerformanceWorkbook } = require('../../src/services/exportService');

const ADMIN = { id: 10, email: 'a@x', roles: ['ADMIN'] };
const SUPER = { id: 1, email: 's@x', roles: ['SUPERADMIN'] };
const code = async (p) => { try { await p; return 200; } catch (e) { return e.status || e.message; } };
beforeEach(() => h.reset());

/** Script a student that the actor is allowed to manage. */
const managedStudent = (status = 'ACTIVE', extra = []) => h.script([
  [/FROM users WHERE user_id/, h.result([{ user_id: 50, email: 'st@x', account_status: status, deleted_at: null }])],
  [/FROM user_roles ur JOIN roles/, h.result([{ role_name: 'CANDIDATE' }])],
  [/FROM admin_user_assignments WHERE admin_id/, h.result([{ x: 1 }])],
  ...extra,
]);

test('eventBus: handlers run in subscription order and are awaited', async () => {
  const order = [];
  bus.subscribe('t.evt', async () => { await new Promise((r) => setTimeout(r, 5)); order.push('first'); });
  bus.subscribe('t.evt', () => order.push('second'));
  await bus.publish('t.evt', {});
  assert.deepEqual(order, ['first', 'second']);
  await bus.publish('nobody.listens', {}); // no throw
});

test('eventBus: registered listeners create notifications inside the caller transaction', async () => {
  bus.registerListeners();
  await bus.publish('user.approved', { client: h.client, userId: 5 });
  await bus.publish('user.rejected', { client: h.client, userId: 5, reason: 'bad docs' });
  const inserts = h.calls.filter((c) => /INSERT INTO notifications/.test(c.sql));
  assert.equal(inserts.length, 2);
  assert.deepEqual(inserts.map((i) => i.params[3]), ['ACCOUNT_APPROVED', 'ACCOUNT_REJECTED']);
  assert.match(inserts[1].params[2], /bad docs/);
});

test('audit.record writes a row with JSON details', async () => {
  await audit.record(h.client, 3, 'X', 'USER', 9, { a: 1 });
  assert.deepEqual(h.calls[0].params, [3, 'X', 'USER', '9', '{"a":1}']);
  await audit.record(h.client, 3, 'Y', 'USER', 9);
  assert.equal(h.calls[1].params[4], null);
});

/* --------------------------- userAdminService --------------------------- */

test('approve: only PENDING users; stamps approver; notifies; audits', async () => {
  managedStudent('ACTIVE');
  assert.equal(await code(userAdmin.approve(h.client, ADMIN, 50)), 409);
  managedStudent('DISABLED');
  assert.equal(await code(userAdmin.approve(h.client, ADMIN, 50)), 409);

  managedStudent('PENDING');
  const out = await userAdmin.approve(h.client, ADMIN, 50);
  assert.equal(out.accountStatus, 'ACTIVE');
  const upd = h.calls.find((c) => /SET account_status = 'ACTIVE'/.test(c.sql));
  assert.deepEqual(upd.params, [50, 10], 'approved_by must be the authenticated actor');
  assert.match(upd.sql, /rejection_reason = NULL/, 'old rejection data is cleared');
  assert.ok(h.usedSql(/INSERT INTO audit_logs/));
});

test('reject: PENDING only, revokes refresh tokens, stores reason', async () => {
  managedStudent('ACTIVE');
  assert.equal(await code(userAdmin.reject(h.client, ADMIN, 50, 'no')), 409);
  managedStudent('PENDING');
  await userAdmin.reject(h.client, ADMIN, 50, 'Not a partner-college student');
  const upd = h.calls.find((c) => /rejected_by = \$2/.test(c.sql));
  assert.deepEqual(upd.params, [50, 10, 'Not a partner-college student']);
  assert.ok(h.usedSql(/UPDATE refresh_tokens SET revoked_at/), 'rejected user loses sessions');
});

test('activate: PENDING must use /approve; plain admin may not change region (checked before touching the DB)', async () => {
  managedStudent('PENDING');
  assert.equal(await code(userAdmin.activate(h.client, ADMIN, 50)), 409);
  h.reset();
  assert.equal(await code(userAdmin.activate(h.client, ADMIN, 50, { regionId: 3 })), 403);
  assert.equal(h.calls.length, 0, 'forbidden before any query ran');
  managedStudent('ACTIVE');
  assert.equal((await userAdmin.activate(h.client, ADMIN, 50)).accountStatus, 'ACTIVE', 'activating an ACTIVE user is idempotent');
  assert.equal(h.usedSql(/SET account_status = 'ACTIVE'/), false);
});

test('disable: revokes tokens, refuses double-disable, removeFromRegion is super-admin only', async () => {
  assert.equal(await code(userAdmin.disable(h.client, ADMIN, 50, { removeFromRegion: true })), 403);
  managedStudent('DISABLED');
  assert.equal(await code(userAdmin.disable(h.client, ADMIN, 50)), 409);
  managedStudent('ACTIVE');
  await userAdmin.disable(h.client, ADMIN, 50);
  assert.ok(h.usedSql(/SET account_status = 'DISABLED'/) && h.usedSql(/UPDATE refresh_tokens/));
  assert.equal(h.usedSql(/DELETE FROM users/), false, 'soft disable only: history is never deleted');
});

/* ----------------------------- regionService ----------------------------- */

const regionRow = (o = {}) => h.result([{ region_id: 2, region_code: 'BLR', region_name: 'Bangalore', status: 'ACTIVE', ...o }]);

test('assignAdmin: validates region status, admin role, super admin, admin status', async () => {
  h.script([[/FROM regions WHERE region_id/, h.result([])]]);
  assert.equal(await code(regions.assignAdmin(h.client, SUPER, 2, 7)), 404);
  h.script([[/FROM regions WHERE region_id/, regionRow({ status: 'INACTIVE' })]]);
  assert.equal(await code(regions.assignAdmin(h.client, SUPER, 2, 7)), 409);

  const base = (roles, st = 'ACTIVE', del = null) => h.script([
    [/FROM regions WHERE region_id/, regionRow()],
    [/SELECT account_status, deleted_at FROM users/, h.result([{ account_status: st, deleted_at: del }])],
    [/FROM user_roles ur JOIN roles/, h.result(roles.map((r) => ({ role_name: r })))],
  ]);
  base(['CANDIDATE']); assert.equal(await code(regions.assignAdmin(h.client, SUPER, 2, 7)), 400, 'not an admin');
  base(['ADMIN', 'SUPERADMIN']); assert.equal(await code(regions.assignAdmin(h.client, SUPER, 2, 7)), 400, 'super admin owns no region');
  base(['ADMIN'], 'DISABLED'); assert.equal(await code(regions.assignAdmin(h.client, SUPER, 2, 7)), 409);
  base(['ADMIN'], 'ACTIVE', new Date()); assert.equal(await code(regions.assignAdmin(h.client, SUPER, 2, 7)), 404);
});

test('assignAdmin: same admin again is a no-op (no revoke, no insert)', async () => {
  h.script([
    [/FROM regions WHERE region_id/, regionRow()],
    [/SELECT account_status, deleted_at FROM users/, h.result([{ account_status: 'ACTIVE', deleted_at: null }])],
    [/FROM user_roles ur JOIN roles/, h.result([{ role_name: 'ADMIN' }])],
    [/SELECT admin_id FROM admin_regions/, h.result([{ admin_id: 7 }])],
    [/FROM regions r\s+LEFT JOIN admin_regions/, regionRow({ admin_id: 7 })],
  ]);
  await regions.assignAdmin(h.client, SUPER, 2, 7);
  assert.equal(h.usedSql(/INSERT INTO admin_regions/), false);
  assert.equal(h.usedSql(/UPDATE admin_regions SET revoked_at/), false);
});

test('assignAdmin: transfer revokes the old admin row first, then inserts, then re-syncs the cohort', async () => {
  h.script([
    [/FROM regions WHERE region_id/, regionRow()],
    [/SELECT account_status, deleted_at FROM users/, h.result([{ account_status: 'ACTIVE', deleted_at: null }])],
    [/FROM user_roles ur JOIN roles/, h.result([{ role_name: 'ADMIN' }])],
    [/SELECT admin_id FROM admin_regions/, h.result([{ admin_id: 99 }])],
    [/FROM regions r\s+LEFT JOIN admin_regions/, regionRow({ admin_id: 7 })],
  ]);
  await regions.assignAdmin(h.client, SUPER, 2, 7);
  const log = h.sqlLog();
  const iRevoke = log.findIndex((s) => /UPDATE admin_regions SET revoked_at/.test(s));
  const iInsert = log.findIndex((s) => /INSERT INTO admin_regions/.test(s));
  const iSync = log.findIndex((s) => /INSERT INTO admin_user_assignments/.test(s));
  assert.ok(iRevoke >= 0 && iRevoke < iInsert && iInsert < iSync, `order was ${[iRevoke, iInsert, iSync]}`);
  const aud = h.calls.find((c) => /INSERT INTO audit_logs/.test(c.sql));
  assert.match(aud.params[4], /"previousAdminId":99/);
});

test('syncRegion: stale rows are revoked before missing rows are added, and it never duplicates active rows', async () => {
  h.script([[/UPDATE admin_user_assignments/, h.result([], 2)], [/INSERT INTO admin_user_assignments/, h.result([], 5)]]);
  const r = await regions.syncRegion(h.client, 2, 1);
  assert.deepEqual(r, { revoked: 2, added: 5 });
  const ins = h.calls.find((c) => /INSERT INTO admin_user_assignments/.test(c.sql));
  assert.match(ins.sql, /NOT EXISTS \(SELECT 1 FROM admin_user_assignments x/);
  assert.match(ins.sql, /u\.deleted_at IS NULL/, 'soft-deleted students are not assigned');
});

test('unassignAdmin: 409 when the region has no admin', async () => {
  h.script([[/FROM regions WHERE region_id/, regionRow()], [/UPDATE admin_regions SET revoked_at/, h.result([], 0)]]);
  assert.equal(await code(regions.unassignAdmin(h.client, SUPER, 2)), 409);
});

test('moveStudent: requires a candidate profile, a non-staff user, and an ACTIVE region', async () => {
  h.script([[/FROM candidate_profiles WHERE user_id/, h.result([])]]);
  assert.equal(await code(regions.moveStudent(h.client, SUPER, 5, 2)), 404);
  h.script([[/FROM candidate_profiles WHERE user_id/, h.result([{ region_id: null }])], [/FROM user_roles ur JOIN roles/, h.result([{ role_name: 'ADMIN' }])]]);
  assert.equal(await code(regions.moveStudent(h.client, SUPER, 5, 2)), 400);
  h.script([[/FROM candidate_profiles WHERE user_id/, h.result([{ region_id: null }])], [/FROM user_roles ur JOIN roles/, h.result([{ role_name: 'CANDIDATE' }])],
            [/FROM regions WHERE region_id/, regionRow({ status: 'INACTIVE' })]]);
  assert.equal(await code(regions.moveStudent(h.client, SUPER, 5, 2)), 409);
});

test('moveStudent(null) removes the student from every region without syncing a region', async () => {
  h.script([[/FROM candidate_profiles WHERE user_id/, h.result([{ region_id: 2 }])], [/FROM user_roles ur JOIN roles/, h.result([{ role_name: 'CANDIDATE' }])]]);
  const out = await regions.moveStudent(h.client, SUPER, 5, null);
  assert.deepEqual(out, { userId: 5, regionId: null, previousRegionId: 2 });
  assert.equal(h.usedSql(/INSERT INTO admin_user_assignments/), false);
  assert.ok(h.usedSql(/revoked_at = NOW\(\) WHERE user_id = \$1 AND revoked_at IS NULL AND region_id IS NOT NULL/));
});

test('placeStudentByCity: no city or unmapped city -> student stays unassigned (no writes)', async () => {
  assert.equal(await regions.placeStudentByCity(h.client, 5, null), null);
  h.script([[/SELECT region_id FROM cities/, h.result([{ region_id: null }])]]);
  assert.equal(await regions.placeStudentByCity(h.client, 5, 3), null);
  assert.equal(h.usedSql(/UPDATE candidate_profiles/), false);
});

test('city mapping: unknown city -> 404; clearing a city of another region -> 404', async () => {
  h.script([[/FROM regions WHERE region_id/, regionRow()], [/UPDATE cities SET region_id = \$1/, h.result([], 0)]]);
  assert.equal(await code(regions.setCityRegion(h.client, SUPER, 2, 99)), 404);
  h.script([[/UPDATE cities SET region_id = NULL/, h.result([], 0)]]);
  assert.equal(await code(regions.clearCityRegion(h.client, SUPER, 2, 99)), 404);
});

/* ---------------------------- superAdminService ---------------------------- */

const userRow = (o = {}) => h.result([{ user_id: 9, email: 'u@x', account_status: 'ACTIVE', deleted_at: null, ...o }]);
const withRoles = (roles, o) => h.script([[/SELECT user_id, email, account_status, deleted_at FROM users/, userRow(o)],
  [/FROM user_roles ur JOIN roles/, h.result(roles.map((r) => ({ role_name: r })))]]);

test('promote to ADMIN: super admin protected, duplicate refused, only ACTIVE accounts', async () => {
  withRoles(['SUPERADMIN']); assert.equal(await code(sa.assignAdminRole(h.client, SUPER, 9)), 403);
  withRoles(['ADMIN']); assert.equal(await code(sa.assignAdminRole(h.client, SUPER, 9)), 409);
  withRoles(['CANDIDATE'], { account_status: 'PENDING' }); assert.equal(await code(sa.assignAdminRole(h.client, SUPER, 9)), 409);
  withRoles(['CANDIDATE'], { deleted_at: new Date() }); assert.equal(await code(sa.assignAdminRole(h.client, SUPER, 9)), 404);
  h.script([[/SELECT user_id, email, account_status, deleted_at FROM users/, h.result([])]]);
  assert.equal(await code(sa.assignAdminRole(h.client, SUPER, 9)), 404);
});

test('promote to ADMIN: grants the role and removes the user from any admin cohort', async () => {
  withRoles(['CANDIDATE']);
  await sa.assignAdminRole(h.client, SUPER, 9, []);
  assert.ok(h.usedSql(/INSERT INTO user_roles/) && h.usedSql(/UPDATE admin_user_assignments SET revoked_at = NOW\(\) WHERE user_id/));
});

test('revoke ADMIN: super admin protected, non-admin refused, reports freed regions and orphaned students', async () => {
  withRoles(['SUPERADMIN']); assert.equal(await code(sa.revokeAdminRole(h.client, SUPER, 9)), 403);
  withRoles(['CANDIDATE']); assert.equal(await code(sa.revokeAdminRole(h.client, SUPER, 9)), 409);
  withRoles(['ADMIN']);
  h.script([[/SELECT user_id, email, account_status, deleted_at FROM users/, userRow()], [/FROM user_roles ur JOIN roles/, h.result([{ role_name: 'ADMIN' }])],
            [/UPDATE admin_regions SET revoked_at/, h.result([{ region_id: 1 }, { region_id: 4 }])],
            [/UPDATE admin_user_assignments SET revoked_at/, h.result([], 12)]]);
  assert.deepEqual(await sa.revokeAdminRole(h.client, SUPER, 9), { userId: 9, freedRegionIds: [1, 4], unassignedStudents: 12 });
});

test('assign AUTHOR: needs names when there is no candidate profile to copy from', async () => {
  withRoles(['CANDIDATE']);
  assert.equal(await code(sa.assignAuthorRole(h.client, SUPER, 9, {})), 400);
  withRoles(['AUTHOR']); assert.equal(await code(sa.assignAuthorRole(h.client, SUPER, 9, {})), 409);
  h.script([[/SELECT user_id, email, account_status, deleted_at FROM users/, userRow()], [/FROM user_roles ur JOIN roles/, h.result([{ role_name: 'CANDIDATE' }])],
            [/SELECT first_name, last_name FROM candidate_profiles/, h.result([{ first_name: 'Ann', last_name: 'Lee' }])]]);
  await sa.assignAuthorRole(h.client, SUPER, 9, {});
  assert.deepEqual(h.calls.find((c) => /INSERT INTO author_profiles/.test(c.sql)).params, [9, 'Ann', 'Lee']);
});

test('revoke AUTHOR never deletes authored content', async () => {
  h.script([[/SELECT user_id, email, account_status, deleted_at FROM users/, userRow()], [/DELETE FROM user_roles/, h.result([], 1)]]);
  await sa.revokeAuthorRole(h.client, SUPER, 9);
  assert.equal(h.usedSql(/DELETE FROM (problems|tracks|author_profiles)/), false);
  h.script([[/SELECT user_id, email, account_status, deleted_at FROM users/, userRow()], [/DELETE FROM user_roles/, h.result([], 0)]]);
  assert.equal(await code(sa.revokeAuthorRole(h.client, SUPER, 9)), 409);
});

test('assertHasRole: 404 when the user lacks the role', async () => {
  h.script([[/FROM user_roles ur JOIN roles/, h.result([{ role_name: 'CANDIDATE' }])]]);
  assert.equal(await code(sa.assertHasRole(null, 5, 'ADMIN')), 404);
  await sa.assertHasRole(null, 5, 'CANDIDATE');
});

/* ------------------------------ accessService ------------------------------ */

test('access grant: ACTIVE students only, resource must exist, no overlapping active grant, future expiry', async () => {
  managedStudent('DISABLED'); assert.equal(await code(access.grant(h.client, ADMIN, 'track', 50, 3)), 409);
  managedStudent('ACTIVE', [[/FROM tracks WHERE track_id/, h.result([], 0)]]);
  assert.equal(await code(access.grant(h.client, ADMIN, 'track', 50, 3)), 404);
  managedStudent('ACTIVE', [[/FROM problems WHERE problem_id/, h.result([{ x: 1 }])]]);
  assert.equal(await code(access.grant(h.client, ADMIN, 'problem', 50, 3, { expiresAt: '2001-01-01T00:00:00Z' })), 400);
  managedStudent('ACTIVE', [[/FROM problems WHERE problem_id/, h.result([{ x: 1 }])], [/FROM candidate_problem_access/, h.result([{ x: 1 }])]]);
  assert.equal(await code(access.grant(h.client, ADMIN, 'problem', 50, 3)), 409);
});

test('access grant: track grants default to FULL, store granter, and revoke keeps the row', async () => {
  managedStudent('ACTIVE', [[/FROM tracks WHERE track_id/, h.result([{ x: 1 }])], [/FROM candidate_track_access/, h.result([], 0)],
                            [/SELECT policy_id FROM access_policies/, h.result([{ policy_id: 2 }])], [/INSERT INTO candidate_track_access/, h.result([{ access_id: 1 }])]]);
  await access.grant(h.client, ADMIN, 'track', 50, 3);
  const ins = h.calls.find((c) => /INSERT INTO candidate_track_access/.test(c.sql));
  assert.deepEqual(ins.params, [50, 3, 2, 10, null, 'FULL']);

  managedStudent('ACTIVE', [[/UPDATE candidate_problem_access SET revoked_at/, h.result([], 1)]]);
  await access.revoke(h.client, ADMIN, 'problem', 50, 3);
  assert.equal(h.usedSql(/DELETE FROM candidate_/), false);
  managedStudent('ACTIVE', [[/UPDATE candidate_problem_access SET revoked_at/, h.result([], 0)]]);
  assert.equal(await code(access.revoke(h.client, ADMIN, 'problem', 50, 3)), 404);
});

/* ----------------------------- directoryService ----------------------------- */

test('listStudents: every filter value is a bind parameter, never concatenated into SQL', async () => {
  h.script([[/COUNT\(\*\)/, h.result([{ n: 0 }])]]);
  const evil = "x'; DROP TABLE users; --";
  await directory.listStudents({ adminId: 10, status: 'PENDING', regionId: 2, q: evil, includeDeleted: false, unassigned: false }, { page: 0, size: 20, offset: 0 });
  for (const c of h.calls) assert.equal(/DROP TABLE|PENDING/.test(c.sql), false, c.sql);
  const q = h.calls[0];
  assert.ok(q.params.includes('PENDING') && q.params.includes(10) && q.params.includes(2));
  assert.ok(q.params.some((p) => typeof p === 'string' && p.includes('drop table users')), 'search text travels as a parameter (lower-cased)');
});

test('listStudents: admins/super admins are excluded from the student list; deleted hidden unless asked', async () => {
  h.script([[/COUNT\(\*\)/, h.result([{ n: 0 }])]]);
  await directory.listStudents({}, { page: 0, size: 20, offset: 0 });
  assert.match(h.calls[0].sql, /r\.role_name IN \('ADMIN','SUPERADMIN'\)/);
  assert.match(h.calls[0].sql, /u\.deleted_at IS NULL/);
  h.reset(); h.script([[/COUNT\(\*\)/, h.result([{ n: 0 }])]]);
  await directory.listStudents({ includeDeleted: true }, { page: 0, size: 20, offset: 0 });
  assert.equal(/u\.deleted_at IS NULL/.test(h.calls[0].sql), false);
});

test('listAuditLogs and listByRole build the expected filters', async () => {
  h.script([[/COUNT\(\*\)/, h.result([{ n: 0 }])]]);
  await directory.listAuditLogs({ action: 'USER_APPROVED', targetType: 'USER', actorId: 3, targetId: 9 }, { page: 0, size: 5, offset: 0 });
  assert.deepEqual(h.calls[0].params, ['USER_APPROVED', 'USER', 3, '9']);
  h.script([[/COUNT\(\*\)/, h.result([{ n: 0 }])]]);
  const page = await directory.listByRole('ADMIN', { page: 1, size: 5, offset: 5 });
  assert.equal(page.page, 1);
  assert.deepEqual(h.calls[1].params, ['ADMIN', 5, 5], 'LIMIT/OFFSET are bind parameters');
});

/* -------------------------------- bootstrap -------------------------------- */

test('bootstrap: does nothing when a super admin already exists (idempotent)', async () => {
  h.script([[/r\.role_name = 'SUPERADMIN'/, h.result([{ x: 1 }])]]);
  await bootstrap.ensureSuperAdmin();
  assert.equal(h.usedSql(/INSERT INTO users/), false);
});

test('bootstrap: creates exactly one ACTIVE super admin with a bcrypt hash, never the plain password', async () => {
  h.script([[/r\.role_name = 'SUPERADMIN'/, h.result([], 0)], [/SELECT 1 FROM users WHERE email/, h.result([], 0)],
            [/INSERT INTO users/, h.result([{ user_id: 1, email: 'root@unit.test' }])]]);
  await bootstrap.ensureSuperAdmin();
  const ins = h.calls.find((c) => /INSERT INTO users/.test(c.sql));
  assert.equal(ins.params[0], 'root@unit.test');
  assert.match(ins.params[1], /^\$2[aby]\$06\$/); assert.notEqual(ins.params[1], process.env.SUPERADMIN_PASSWORD);
  assert.equal(h.calls.filter((c) => /INSERT INTO user_roles/.test(c.sql)).length, 1);
});

test('bootstrap: refuses to create a super admin from a weak or missing password', async () => {
  const env = require('../../src/config/env');
  const old = env.superAdminPassword; env.superAdminPassword = 'short';
  h.script([[/r\.role_name = 'SUPERADMIN'/, h.result([], 0)]]);
  const warn = console.warn; console.warn = () => {};
  await bootstrap.ensureSuperAdmin();
  console.warn = warn; env.superAdminPassword = old;
  assert.equal(h.usedSql(/INSERT INTO users/), false);
});

/* ---------------------------------- export ---------------------------------- */

/* ---------------------------------- export security ---------------------------------- */

test('export: formula injection characters are prefixed with a single quote', () => {
  const { sanitizeCell } = require('../../src/services/exportService');
  assert.equal(sanitizeCell('=CMD()'), "'=CMD()");
  assert.equal(sanitizeCell('+SUM(A1)'), "'+SUM(A1)");
  assert.equal(sanitizeCell('-1+2'), "'-1+2");
  assert.equal(sanitizeCell('@mention'), "'@mention");
  assert.equal(sanitizeCell('normal text'), 'normal text');
  assert.equal(sanitizeCell(42), 42);
  assert.equal(sanitizeCell(null), null);
});

test('college export: 404 for unknown college; otherwise a workbook with one row per member', async () => {
  h.script([[/FROM colleges WHERE college_id/, h.result([])]]);
  assert.equal(await code(collegePerformanceWorkbook(9)), 404);
  h.script([[/FROM colleges WHERE college_id/, h.result([{ college_id: 1, college_name: 'Sodak Institute' }])],
            [/FROM college_memberships cm/, h.result([{ user_id: 1, email: 'a@x', first_name: 'A', last_name: 'B', membership_status: 'ACTIVE',
              total_submissions: 4, solved_problems: 2, contests_played: 1, contest_score: '55.50' }])]]);
  const { workbook, rowCount } = await collegePerformanceWorkbook(1);
  assert.equal(rowCount, 1);
  const ws = workbook.getWorksheet('Performance');
  assert.equal(ws.rowCount, 2); assert.equal(ws.getRow(2).getCell('contest_score').value, 55.5);
  assert.equal(typeof ws.getRow(2).getCell('contest_score').value, 'number', 'scores are numeric, not strings');
});

/* ---------------------- regionService additional ---------------------- */

test('createRegion: uppercases code, trims name, records audit', async () => {
  h.script([[/INSERT INTO regions/, h.result([{ region_id: 3, region_code: 'BLR', region_name: 'Bangalore' }])],
            [/INSERT INTO audit_logs/, h.result([], 1)]]);
  const r = await regions.createRegion(h.client, SUPER, { code: 'blr', name: '  Bangalore  ' });
  const ins = h.calls.find((c) => /INSERT INTO regions/.test(c.sql));
  assert.equal(ins.params[0], 'BLR', 'code is uppercased');
  assert.equal(ins.params[1], 'Bangalore', 'name is trimmed');
  assert.equal(r.region_code, 'BLR');
});

test('updateRegion: 404 for unknown region; updates name and status selectively', async () => {
  h.script([[/FROM regions WHERE region_id/, h.result([])]]);
  assert.equal(await code(regions.updateRegion(h.client, SUPER, 99, { name: 'New' })), 404);
  h.script([[/FROM regions WHERE region_id/, regionRow()],
            [/UPDATE regions SET region_name/, h.result([{ region_id: 2, region_code: 'BLR', region_name: 'New', status: 'ACTIVE' }])],
            [/INSERT INTO audit_logs/, h.result([], 1)]]);
  const updated = await regions.updateRegion(h.client, SUPER, 2, { name: 'New', status: 'INACTIVE' });
  assert.equal(updated.region_name, 'New');
});

test('listRegions: returns all regions without filter; with adminId filters by that admin', async () => {
  h.script([[/SELECT r\.region_id/, h.result([{ region_id: 1 }, { region_id: 2 }])]]);
  const all = await regions.listRegions(h.client);
  assert.equal(all.length, 2);
  h.reset(); h.script([[/SELECT r\.region_id/, h.result([{ region_id: 1 }])]]);
  const mine = await regions.listRegions(h.client, { adminId: 10 });
  assert.equal(mine.length, 1);
  const q = h.calls[0];
  assert.ok(q.params.includes(10), 'adminId is a bind parameter');
});

test('getRegion: returns region row; 404 for unknown id', async () => {
  h.script([[/SELECT r\.region_id/, h.result([{ region_id: 2, region_name: 'Bangalore' }])]]);
  const r = await regions.getRegion(h.client, 2);
  assert.equal(r.region_name, 'Bangalore');
  h.reset(); h.script([[/SELECT r\.region_id/, h.result([])]]);
  assert.equal(await code(regions.getRegion(h.client, 99)), 404);
});

/* -------------------- accountService -------------------- */

const { createStaffAccount, normaliseEmail } = require('../../src/services/accountService');

test('normaliseEmail: trims whitespace and lowercases', () => {
  assert.equal(normaliseEmail('  Admin@X.COM  '), 'admin@x.com');
  assert.equal(normaliseEmail('a@b.com'), 'a@b.com');
});

test('createStaffAccount: hashes password, inserts ACTIVE account, adds role', async () => {
  h.script([[/SELECT 1 FROM users WHERE email/, h.result([], 0)],
            [/INSERT INTO users/, h.result([{ user_id: 7, email: 'newadmin@x.com' }])],
            [/INSERT INTO user_roles/, h.result([], 1)]]);
  const out = await createStaffAccount(h.client, { email: 'newadmin@x.com', password: 'Admin#12345', role: 'ADMIN', createdBy: 1 });
  assert.equal(out.email, 'newadmin@x.com');
  const ins = h.calls.find((c) => /INSERT INTO users/.test(c.sql));
  assert.match(ins.params[1], /^\$2[aby]\$/, 'password is bcrypt-hashed, never stored plain');
  assert.ok(h.usedSql(/INSERT INTO user_roles/));
});

test('createStaffAccount: rejects duplicate email with 409', async () => {
  h.script([[/SELECT 1 FROM users WHERE email/, h.result([{ x: 1 }], 1)]]);
  assert.equal(await code(createStaffAccount(h.client, { email: 'dup@x.com', password: 'Admin#12345', role: 'ADMIN', createdBy: 1 })), 409);
});

/* -------------------- authorAssetService -------------------- */

const { listAuthored } = require('../../src/services/authorAssetService');

test('authorAssetService: lists authored problems paged with correct bind parameters', async () => {
  h.script([[/COUNT\(\*\)/, h.result([{ n: '5' }])], [/FROM problems WHERE author_id/, h.result([{ problem_id: 1 }])]]);
  const page = await listAuthored('problems', 3, { page: 0, size: 10, offset: 0 });
  assert.equal(Number(page.totalElements), 5);
  const q = h.calls[0];
  assert.ok(q.params.includes(3), 'authorId must be a bind parameter');
});

test('authorAssetService: lists authored tracks paged', async () => {
  h.script([[/COUNT\(\*\)/, h.result([{ n: '2' }])], [/FROM tracks WHERE author_id/, h.result([{ track_id: 1 }])]]);
  const page = await listAuthored('tracks', 3, { page: 0, size: 10, offset: 0 });
  assert.equal(Number(page.totalElements), 2);
});

/* -------------------- directoryService additional -------------------- */

test('listStudents: unassigned=true excludes students who are already in a region', async () => {
  h.script([[/COUNT\(\*\)/, h.result([{ n: 0 }])]]);
  await directory.listStudents({ unassigned: true }, { page: 0, size: 20, offset: 0 });
  assert.match(h.calls[0].sql, /cp\.region_id IS NULL/, 'unassigned filter restricts to region-less candidates');
});

test('listAuditLogs: empty filter returns all logs without undefined bind params', async () => {
  h.script([[/COUNT\(\*\)/, h.result([{ n: 0 }])]]);
  await directory.listAuditLogs({}, { page: 0, size: 20, offset: 0 });
  const q = h.calls[0];
  assert.equal(q.params.filter((p) => p === undefined).length, 0, 'no undefined bind parameters');
});

test('listStudents: pagination metadata is returned accurately', async () => {
  h.script([[/COUNT\(\*\)/, h.result([{ n: '50' }])], [/SELECT u\.user_id/, h.result([])]]);
  const page = await directory.listStudents({}, { page: 2, size: 20, offset: 40 });
  assert.equal(page.page, 2);
  assert.equal(page.size, 20);
  assert.equal(Number(page.totalElements), 50);
  assert.equal(page.totalPages, 3);
});

test('resync: 404 for unknown region; returns sync summary with revoked and added counts', async () => {
  h.script([[/FROM regions WHERE region_id/, h.result([])]]);
  assert.equal(await code(regions.resync(h.client, SUPER, 99)), 404);
  h.reset();
  h.script([[/FROM regions WHERE region_id/, regionRow()],
            [/UPDATE admin_user_assignments/, h.result([], 1)],
            [/INSERT INTO admin_user_assignments/, h.result([], 3)],
            [/INSERT INTO audit_logs/, h.result([], 1)]]);
  const r = await regions.resync(h.client, SUPER, 2);
  assert.deepEqual(r, { revoked: 1, added: 3 });
});

test('listByRole: CANDIDATE returns student-only accounts with LIMIT/OFFSET as bind params', async () => {
  h.script([[/COUNT\(\*\)/, h.result([{ n: '7' }])], [/SELECT u\.user_id/, h.result([])]]);
  const page = await directory.listByRole('CANDIDATE', { page: 0, size: 10, offset: 0 });
  assert.equal(Number(page.totalElements), 7);
  const q = h.calls[1];
  assert.deepEqual(q.params, ['CANDIDATE', 10, 0], 'LIMIT and OFFSET are bind parameters');
});

test('assign AUTHOR: refuses non-ACTIVE account with 409', async () => {
  withRoles(['CANDIDATE'], { account_status: 'DISABLED' });
  assert.equal(await code(sa.assignAuthorRole(h.client, SUPER, 9, { firstName: 'A', lastName: 'B' })), 409);
  withRoles(['CANDIDATE'], { account_status: 'PENDING' });
  assert.equal(await code(sa.assignAuthorRole(h.client, SUPER, 9, { firstName: 'A', lastName: 'B' })), 409);
});

test('createAdmin: creates an ACTIVE admin account and returns userId and email', async () => {
  h.script([
    [/SELECT 1 FROM users WHERE email/, h.result([], 0)],
    [/INSERT INTO users/, h.result([{ user_id: 7, email: 'newadmin2@x.com' }])],
    [/INSERT INTO user_roles/, h.result([], 1)],
    [/INSERT INTO audit_logs/, h.result([], 1)],
  ]);
  const out = await sa.createAdmin(h.client, SUPER, { email: 'newadmin2@x.com', password: 'Admin#12345', regionIds: [] });
  assert.equal(out.email, 'newadmin2@x.com');
  assert.equal(out.userId, 7);
  assert.ok(h.usedSql(/INSERT INTO users/), 'must create a users row');
  assert.ok(h.usedSql(/INSERT INTO user_roles/), 'must assign a role');
});

test('accessService: track grant with VIEW level stores VIEW instead of FULL', async () => {
  managedStudent('ACTIVE', [
    [/FROM tracks WHERE track_id/, h.result([{ x: 1 }])],
    [/FROM candidate_track_access/, h.result([], 0)],
    [/SELECT policy_id FROM access_policies/, h.result([{ policy_id: 2 }])],
    [/INSERT INTO candidate_track_access/, h.result([{ access_id: 2 }])],
  ]);
  await access.grant(h.client, ADMIN, 'track', 50, 3, { levelAccess: 'VIEW' });
  const ins = h.calls.find((c) => /INSERT INTO candidate_track_access/.test(c.sql));
  assert.equal(ins.params[5], 'VIEW', 'VIEW level must be stored instead of FULL');
});

test('region: syncRegion reports zero revoked and zero added when cohort is already consistent', async () => {
  h.script([[/UPDATE admin_user_assignments/, h.result([], 0)], [/INSERT INTO admin_user_assignments/, h.result([], 0)]]);
  const r = await regions.syncRegion(h.client, 2, 1);
  assert.deepEqual(r, { revoked: 0, added: 0 });
});

test('listStudents: search query is lowercased for case-insensitive LIKE matching', async () => {
  h.script([[/COUNT\(\*\)/, h.result([{ n: 0 }])]]);
  await directory.listStudents({ q: 'Alice' }, { page: 0, size: 20, offset: 0 });
  const q = h.calls[0];
  assert.ok(q.params.some((p) => typeof p === 'string' && p.includes('alice')), 'search term must be lowercased');
  assert.ok(!q.params.some((p) => typeof p === 'string' && p.includes('Alice')), 'mixed-case term must not appear as-is');
});

test('accessService: grant with future expiresAt passes the value through as a bind parameter', async () => {
  const future = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
  managedStudent('ACTIVE', [
    [/FROM problems WHERE problem_id/, h.result([{ x: 1 }])],
    [/FROM candidate_problem_access/, h.result([], 0)],
    [/SELECT policy_id FROM access_policies/, h.result([{ policy_id: 1 }])],
    [/INSERT INTO candidate_problem_access/, h.result([{ access_id: 3 }])],
  ]);
  await access.grant(h.client, ADMIN, 'problem', 50, 3, { expiresAt: future });
  const ins = h.calls.find((c) => /INSERT INTO candidate_problem_access/.test(c.sql));
  assert.equal(ins.params[4], future, 'future expiresAt must be passed as a bind parameter');
});
