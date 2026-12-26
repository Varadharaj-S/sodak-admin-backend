const h = require('./helpers');
const { test, beforeEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcryptjs');
const ApiError = require('../../src/utils/ApiError');
const scope = require('../../src/services/scopeService');
const { authenticate, requireAnyRole, isSuperAdmin } = require('../../src/middleware/auth');
const authService = require('../../src/services/authService');
const passwords = require('../../src/utils/password');
const tokens = require('../../src/utils/tokens');

const ADMIN = { id: 10, email: 'a@x', roles: ['ADMIN'] };
const SUPER = { id: 1, email: 's@x', roles: ['SUPERADMIN'] };
beforeEach(() => h.reset());

const target = (over = {}) => ({ user_id: 50, email: 'st@x', account_status: 'ACTIVE', deleted_at: null, ...over });
const status = async (p) => { try { await p; return 200; } catch (e) { return e.status; } };

test('scope: unknown / deleted target -> 404', async () => {
  h.script([[/FROM users WHERE user_id/, h.result([])]]);
  assert.equal(await status(scope.assertCanManageStudent(h.client, ADMIN, 50)), 404);
  h.script([[/FROM users WHERE user_id/, h.result([target({ deleted_at: new Date() })])]]);
  assert.equal(await status(scope.assertCanManageStudent(h.client, ADMIN, 50)), 404);
});

test('scope: nobody can act on their own account', async () => {
  h.script([[/FROM users WHERE user_id/, h.result([target({ user_id: 10 })])]]);
  assert.equal(await status(scope.assertCanManageStudent(h.client, ADMIN, 10)), 403);
});

test('scope: admin and super admin accounts are never valid student targets', async () => {
  for (const role of ['ADMIN', 'SUPERADMIN']) {
    h.script([[/FROM users WHERE user_id/, h.result([target()])], [/FROM user_roles ur JOIN roles/, h.result([{ role_name: role }])]]);
    assert.equal(await status(scope.assertCanManageStudent(h.client, SUPER, 50)), 403, `${role} target, even for the super admin`);
  }
});

test('scope: admin needs an ACTIVE cohort row; otherwise the student looks non-existent (404, no probing)', async () => {
  h.script([[/FROM users WHERE user_id/, h.result([target()])], [/FROM user_roles ur JOIN roles/, h.result([{ role_name: 'CANDIDATE' }])],
            [/FROM admin_user_assignments/, h.result([], 0)]]);
  assert.equal(await status(scope.assertCanManageStudent(h.client, ADMIN, 50)), 404);

  h.script([[/FROM users WHERE user_id/, h.result([target()])], [/FROM user_roles ur JOIN roles/, h.result([{ role_name: 'CANDIDATE' }])],
            [/FROM admin_user_assignments/, h.result([{ '?column?': 1 }])]]);
  assert.equal((await scope.assertCanManageStudent(h.client, ADMIN, 50)).user_id, 50);
  const q = h.calls.find((c) => /FROM admin_user_assignments/.test(c.sql));
  assert.match(q.sql, /revoked_at IS NULL/, 'revoked cohort rows must not grant access');
  assert.deepEqual(q.params, [10, 50]);
});

test('scope: super admin has global student access (architecture v2.0)', async () => {
  h.script([[/FROM users WHERE user_id/, h.result([target()])], [/FROM user_roles ur JOIN roles/, h.result([{ role_name: 'CANDIDATE' }])]]);
  await scope.assertCanManageStudent(h.client, SUPER, 50);
  assert.equal(h.usedSql(/FROM admin_user_assignments/), false, 'super admin skips cohort lookup — global oversight');
});

test('superAdminId throws when the bootstrap has not run', async () => {
  await assert.rejects(scope.superAdminId(h.client), /No SUPERADMIN/);
});

/* ------------------------------ middleware ------------------------------ */

const mkReq = (token) => ({ headers: token ? { authorization: `Bearer ${token}` } : {} });
async function auth(req) { let e; await authenticate(req, {}, (x) => { e = x; }); return e; }

test('authenticate: missing / malformed / bad tokens -> 401', async () => {
  assert.equal((await auth(mkReq())).status, 401);
  assert.equal((await auth({ headers: { authorization: 'Basic abc' } })).status, 401);
  assert.equal((await auth(mkReq('garbage'))).status, 401);
});

test('authenticate: roles and status come from the DB, not the token', async () => {
  const forged = tokens.signAccessToken({ user_id: 7, email: 'x@y' }, ['SUPERADMIN']); // token CLAIMS superadmin
  h.script([[/FROM users u/, h.result([{ user_id: 7, email: 'x@y', account_status: 'ACTIVE', deleted_at: null, roles: ['CANDIDATE'] }])]]);
  const req = mkReq(forged);
  assert.equal(await auth(req), undefined);
  assert.deepEqual(req.user.roles, ['CANDIDATE'], 'claimed SUPERADMIN role in the JWT must be ignored');
});

test('authenticate: disabled, pending, deleted or vanished accounts are refused with a still-valid token', async () => {
  const t = tokens.signAccessToken({ user_id: 7, email: 'x@y' }, ['ADMIN']);
  for (const row of [
    { user_id: 7, account_status: 'DISABLED', deleted_at: null, roles: ['ADMIN'] },
    { user_id: 7, account_status: 'PENDING', deleted_at: null, roles: ['ADMIN'] },
    { user_id: 7, account_status: 'ACTIVE', deleted_at: new Date(), roles: ['ADMIN'] },
  ]) {
    h.script([[/FROM users u/, h.result([row])]]);
    assert.equal((await auth(mkReq(t))).status, 401, JSON.stringify(row));
  }
  h.script([[/FROM users u/, h.result([])]]);
  assert.equal((await auth(mkReq(t))).status, 401);
});

test('requireAnyRole / isSuperAdmin', () => {
  const run = (user, ...roles) => { let e; requireAnyRole(...roles)({ user }, {}, (x) => { e = x; }); return e; };
  assert.equal(run(ADMIN, 'ADMIN', 'SUPERADMIN'), undefined);
  assert.equal(run(ADMIN, 'SUPERADMIN').status, 403);
  assert.equal(run({ roles: [] }, 'ADMIN').status, 403);
  assert.equal(run(undefined, 'ADMIN').status, 403);
  assert.equal(isSuperAdmin(SUPER), true); assert.equal(isSuperAdmin(ADMIN), false);
});

/* ------------------------------ authService ------------------------------ */

test('login: unknown email still burns a bcrypt compare at the REAL cost factor (no user-enumeration timing leak)', async () => {
  const spy = mock.method(passwords, 'compare', async () => false);
  try {
    h.script([[/SELECT \* FROM users WHERE email/, h.result([])]]);
    await assert.rejects(authService.login('ghost@x.co', 'whatever-123'), (e) => e.status === 401);
    assert.equal(spy.mock.callCount(), 1, 'compare must run even when the user does not exist');
    const usedHash = spy.mock.calls[0].arguments[1];
    assert.equal(passwords.getRounds(usedHash), Number(process.env.BCRYPT_ROUNDS), 'dummy hash cost must equal the cost of real hashes');
  } finally { spy.mock.restore(); }
});

test('login: wrong password and unknown user give the SAME error', async () => {
  const hash = bcrypt.hashSync('right-password', 4);
  h.script([[/SELECT \* FROM users WHERE email/, h.result([{ user_id: 1, email: 'a@x', password_hash: hash, account_status: 'ACTIVE', deleted_at: null }])]]);
  const a = await authService.login('a@x', 'wrong').catch((e) => e);
  h.script([[/SELECT \* FROM users WHERE email/, h.result([])]]);
  const b = await authService.login('b@x', 'wrong').catch((e) => e);
  assert.equal(a.status, 401); assert.equal(a.message, b.message);
});

test('login: PENDING and DISABLED accounts get 403 only AFTER the password is proven; deleted gets 401', async () => {
  const hash = bcrypt.hashSync('pw-correct-1', 4);
  const user = (o) => h.result([{ user_id: 1, email: 'a@x', password_hash: hash, account_status: 'ACTIVE', deleted_at: null, ...o }]);
  h.script([[/SELECT \* FROM users WHERE email/, user({ account_status: 'PENDING' })]]);
  assert.equal((await authService.login('a@x', 'pw-correct-1').catch((e) => e)).status, 403);
  assert.equal((await authService.login('a@x', 'bad').catch((e) => e)).status, 401, 'wrong password on a PENDING account must not reveal its status');
  h.script([[/SELECT \* FROM users WHERE email/, user({ account_status: 'DISABLED' })]]);
  assert.equal((await authService.login('a@x', 'pw-correct-1').catch((e) => e)).status, 403);
  h.script([[/SELECT \* FROM users WHERE email/, user({ deleted_at: new Date() })]]);
  assert.equal((await authService.login('a@x', 'pw-correct-1').catch((e) => e)).status, 401);
});

test('login: success issues a hashed refresh token with a family_id and normalises the email', async () => {
  const hash = bcrypt.hashSync('pw-correct-1', 4);
  h.script([[/SELECT \* FROM users WHERE email/, h.result([{ user_id: 1, email: 'a@x', password_hash: hash, account_status: 'ACTIVE', deleted_at: null }])],
            [/FROM user_roles ur JOIN roles/, h.result([{ role_name: 'ADMIN' }])]]);
  const out = await authService.login('  A@X ', 'pw-correct-1');
  assert.deepEqual(h.calls[0].params, ['a@x']);
  const ins = h.calls.find((c) => /INSERT INTO refresh_tokens/.test(c.sql));
  assert.match(ins.params[1], /^[0-9a-f]{64}$/); assert.notEqual(ins.params[1], out.refreshToken);
  assert.equal(ins.params[1], ins.params[2], 'login creates a new family (family_id = token_hash)');
  assert.deepEqual(out.roles, ['ADMIN']);
});

test('refresh: unknown token -> 401', async () => {
  h.script([[/SELECT family_id FROM refresh_tokens WHERE token_hash/, h.result([])]]);
  assert.equal((await authService.refresh('x'.repeat(43)).catch((e) => e)).status, 401);
});

test('refresh: reused token triggers family revocation', async () => {
  const revokeCalled = { value: false };
  h.script([
    [/SELECT family_id FROM refresh_tokens WHERE token_hash/, h.result([{ family_id: 'fam-123' }])],
    [/SELECT 1 FROM refresh_tokens WHERE family_id.*ORDER BY token_hash FOR UPDATE/, h.result([{}, {}])],
    [/SELECT user_id, revoked_at, expires_at FROM refresh_tokens WHERE token_hash/,
      h.result([{ user_id: 1, revoked_at: new Date(), expires_at: new Date(Date.now() + 86400000) }])],
    [/UPDATE refresh_tokens SET revoked_at.*WHERE family_id/, (sql, params) => {
      revokeCalled.value = true;
      assert.deepEqual(params, ['fam-123']);
      return h.result([], 3);
    }],
  ]);
  assert.equal((await authService.refresh('stolen'.repeat(8)).catch((e) => e)).status, 401);
  assert.equal(revokeCalled.value, true, 'entire family must be revoked');
  assert.ok(h.usedSql(/WHERE family_id = \$1 AND revoked_at IS NULL/));
});

test('refresh: family revocation commits via return (not throw) so withTx does not rollback', async () => {
  h.script([
    [/SELECT family_id FROM refresh_tokens WHERE token_hash/, h.result([{ family_id: 'fam-reuse' }])],
    [/SELECT 1 FROM refresh_tokens WHERE family_id.*ORDER BY token_hash FOR UPDATE/, h.result([{}])],
    [/SELECT user_id, revoked_at, expires_at FROM refresh_tokens WHERE token_hash/,
      h.result([{ user_id: 1, revoked_at: new Date(), expires_at: new Date(Date.now() + 86400000) }])],
    [/UPDATE refresh_tokens SET revoked_at.*WHERE family_id/, h.result([], 5)],
  ]);
  const err = await authService.refresh('reused'.repeat(8)).catch((e) => e);
  assert.equal(err.status, 401);
  assert.ok(h.usedSql(/UPDATE refresh_tokens SET revoked_at.*WHERE family_id/),
    'revocation query ran to completion inside committed transaction');
});

test('refresh: a token whose owner was disabled meanwhile is refused', async () => {
  h.script([
    [/SELECT family_id FROM refresh_tokens WHERE token_hash/, h.result([{ family_id: 'fam-dis' }])],
    [/SELECT 1 FROM refresh_tokens WHERE family_id.*ORDER BY token_hash FOR UPDATE/, h.result([{}])],
    [/SELECT user_id, revoked_at, expires_at FROM refresh_tokens WHERE token_hash/,
      h.result([{ user_id: 3, revoked_at: null, expires_at: new Date(Date.now() + 86400000) }])],
    [/UPDATE refresh_tokens SET revoked_at.*WHERE token_hash/, h.result([], 1)],
    [/SELECT \* FROM users WHERE user_id/, h.result([{ user_id: 3, account_status: 'DISABLED', deleted_at: null }])],
  ]);
  assert.equal((await authService.refresh('y'.repeat(43)).catch((e) => e)).status, 401);
});

test('password hashing (regression, found by the 1000-user load test): in-flight hashes are capped so the libuv pool is never saturated', async () => {
  const hash = bcrypt.hashSync('pw', 4);
  const N = 12;
  const jobs = Array.from({ length: N }, () => passwords.compare('pw', hash));
  assert.equal(passwords.queued(), N - passwords.limit, 'everything above the cap waits in JS, not in the thread pool');
  assert.ok(passwords.limit >= 1);
  const results = await Promise.all(jobs);
  assert.ok(results.every((r) => r === true), 'every queued compare still completes correctly');
  assert.equal(passwords.queued(), 0);
  // the limiter must also survive a failing job and keep serving
  await assert.rejects(passwords.compare(undefined, undefined));
  assert.equal(await passwords.compare('pw', hash), true);
});

test('logout: revokes the specific refresh token for the user; leaves other tokens intact', async () => {
  const hash = bcrypt.hashSync('pw', 4);
  h.script([[/SELECT \* FROM users WHERE email/, h.result([{ user_id: 1, email: 'a@x', password_hash: hash, account_status: 'ACTIVE', deleted_at: null }])],
            [/FROM user_roles ur JOIN roles/, h.result([{ role_name: 'ADMIN' }])],
            [/INSERT INTO refresh_tokens/, h.result([])], [/INSERT INTO refresh_tokens/, h.result([])]]);
  h.script([[/UPDATE refresh_tokens SET revoked_at = NOW\(\)\s+WHERE token_hash = \$1 AND user_id = \$2/, h.result([], 1)]]);
  await authService.logout(1, 'raw-token-to-revoke-123456789012345678901');
  const upd = h.calls.find((c) => /UPDATE refresh_tokens SET revoked_at/.test(c.sql) && c.params[1] === 1);
  assert.ok(upd, 'logout must issue a targeted revocation query');
  assert.match(upd.sql, /WHERE token_hash = \$1 AND user_id = \$2 AND revoked_at IS NULL/, 'only the matching token is revoked');
});

test('logoutAll: revokes every active token and bumps session_version to invalidate outstanding JWTs', async () => {
  h.script([
    [/UPDATE refresh_tokens SET revoked_at = NOW\(\) WHERE user_id = \$1 AND revoked_at IS NULL/, h.result([], 3)],
    [/UPDATE users SET session_version/, h.result([], 1)],
  ]);
  const result = await authService.logoutAll(5);
  assert.equal(result.revokedCount, 3);
  assert.ok(h.usedSql(/session_version = session_version \+ 1/), 'session version must be incremented');
});

test('authenticate: token with sv below current session_version is refused (logout-all)', async () => {
  const t = tokens.signAccessToken({ user_id: 7, email: 'x@y' }, ['ADMIN']);
  h.script([[/FROM users u/, h.result([{ user_id: 7, email: 'x@y', account_status: 'ACTIVE', deleted_at: null, roles: ['ADMIN'], session_version: 2 }])]]);
  assert.equal((await auth(mkReq(t))).status, 401, 'stale sv must be refused after logoutAll bumps session_version');
});

test('refresh: expired token triggers family revocation like reuse detection', async () => {
  h.script([
    [/SELECT family_id FROM refresh_tokens WHERE token_hash/, h.result([{ family_id: 'fam-exp' }])],
    [/SELECT 1 FROM refresh_tokens WHERE family_id.*ORDER BY token_hash FOR UPDATE/, h.result([{}])],
    [/SELECT user_id, revoked_at, expires_at FROM refresh_tokens WHERE token_hash/,
      h.result([{ user_id: 1, revoked_at: null, expires_at: new Date(Date.now() - 1000) }])],
    [/UPDATE refresh_tokens SET revoked_at.*WHERE family_id/, h.result([], 1)],
  ]);
  assert.equal((await authService.refresh('exp-token'.repeat(5)).catch((e) => e)).status, 401);
  assert.ok(h.usedSql(/UPDATE refresh_tokens SET revoked_at.*WHERE family_id/), 'expired token must trigger family revocation');
});

test('refresh: success issues a new access/refresh pair with the original family_id', async () => {
  h.script([
    [/SELECT family_id FROM refresh_tokens WHERE token_hash/, h.result([{ family_id: 'fam-ok' }])],
    [/SELECT 1 FROM refresh_tokens WHERE family_id.*ORDER BY token_hash FOR UPDATE/, h.result([{}])],
    [/SELECT user_id, revoked_at, expires_at FROM refresh_tokens WHERE token_hash/,
      h.result([{ user_id: 2, revoked_at: null, expires_at: new Date(Date.now() + 86400000) }])],
    [/UPDATE refresh_tokens SET revoked_at.*WHERE token_hash/, h.result([], 1)],
    [/SELECT \* FROM users WHERE user_id/, h.result([{ user_id: 2, email: 'u@x', account_status: 'ACTIVE', deleted_at: null }])],
    [/FROM user_roles ur JOIN roles/, h.result([{ role_name: 'CANDIDATE' }])],
    [/INSERT INTO refresh_tokens/, h.result([])],
  ]);
  const out = await authService.refresh('valid-token'.repeat(5));
  assert.ok(out.accessToken, 'must return accessToken');
  assert.ok(out.refreshToken, 'must return refreshToken');
  const ins = h.calls.find((c) => /INSERT INTO refresh_tokens/.test(c.sql));
  assert.equal(ins.params[2], 'fam-ok', 'new token must preserve the original family_id');
});

test('isSuperAdmin returns false for user with empty roles array', () => {
  assert.equal(isSuperAdmin({ roles: [] }), false);
});

test('scope: allowDeleted=true returns a soft-deleted target without throwing', async () => {
  h.script([
    [/FROM users WHERE user_id/, h.result([target({ deleted_at: new Date() })])],
    [/FROM user_roles ur JOIN roles/, h.result([{ role_name: 'CANDIDATE' }])],
  ]);
  const result = await scope.assertCanManageStudent(h.client, SUPER, 50, { allowDeleted: true });
  assert.equal(result.user_id, 50, 'deleted target is returned when allowDeleted=true');
});
