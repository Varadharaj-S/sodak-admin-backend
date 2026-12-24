const { query } = require('../config/db');
const ApiError = require('../utils/ApiError');
const audit = require('./auditService');
const regions = require('./regionService');
const { createStaffAccount, addRole } = require('./accountService');
const { rolesOf } = require('./scopeService');

async function loadUser(client, userId) {
  const { rows } = await query('SELECT user_id, email, account_status, deleted_at FROM users WHERE user_id = $1', [userId], client);
  if (!rows[0] || rows[0].deleted_at) throw ApiError.notFound('User not found');
  return rows[0];
}

async function attachRegions(client, actor, adminId, regionIds = []) {
  for (const regionId of regionIds) await regions.assignAdmin(client, actor, regionId, adminId);
}

/** Create a brand-new admin account (ACTIVE, ADMIN role only) and optionally give it regions. */
async function createAdmin(client, actor, { email, password, regionIds }) {
  const acc = await createStaffAccount(client, { email, password, role: 'ADMIN', createdBy: actor.id });
  await audit.record(client, actor.id, 'ADMIN_CREATED', 'USER', acc.user_id, { email: acc.email });
  await attachRegions(client, actor, acc.user_id, regionIds);
  return { userId: acc.user_id, email: acc.email, regionIds: regionIds || [] };
}

/** POST /superadmin/admins/:userId - promote an existing ACTIVE account to ADMIN. */
async function assignAdminRole(client, actor, userId, regionIds) {
  const user = await loadUser(client, userId);
  const roles = await rolesOf(client, userId);
  if (roles.includes('SUPERADMIN')) throw ApiError.forbidden('The super admin account cannot be changed');
  if (roles.includes('ADMIN')) throw ApiError.conflict('User is already an ADMIN');
  if (user.account_status !== 'ACTIVE') throw ApiError.conflict('Only ACTIVE accounts can be promoted to ADMIN');

  await addRole(client, userId, 'ADMIN', actor.id);
  // an admin must not also sit in another admin's student cohort
  await query('UPDATE admin_user_assignments SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL', [userId], client);
  await audit.record(client, actor.id, 'ADMIN_ROLE_ASSIGNED', 'USER', userId, { email: user.email });
  await attachRegions(client, actor, userId, regionIds);
  return { userId, email: user.email, regionIds: regionIds || [] };
}

/** DELETE /superadmin/admins/:userId - revoke ADMIN, free their regions, close their cohort rows. */
async function revokeAdminRole(client, actor, userId) {
  const user = await loadUser(client, userId);
  const roles = await rolesOf(client, userId);
  if (roles.includes('SUPERADMIN')) throw ApiError.forbidden('The super admin account cannot be changed');
  if (!roles.includes('ADMIN')) throw ApiError.conflict('User is not an ADMIN');

  await query(
    `DELETE FROM user_roles WHERE user_id = $1 AND role_id = (SELECT role_id FROM roles WHERE role_name = 'ADMIN')`,
    [userId], client);
  const freed = await query(
    'UPDATE admin_regions SET revoked_at = NOW() WHERE admin_id = $1 AND revoked_at IS NULL RETURNING region_id', [userId], client);
  const cohort = await query(
    'UPDATE admin_user_assignments SET revoked_at = NOW() WHERE admin_id = $1 AND revoked_at IS NULL', [userId], client);

  await audit.record(client, actor.id, 'ADMIN_ROLE_REVOKED', 'USER', userId, {
    email: user.email, freedRegionIds: freed.rows.map((r) => r.region_id), unassignedStudents: cohort.rowCount,
  });
  return { userId, freedRegionIds: freed.rows.map((r) => r.region_id), unassignedStudents: cohort.rowCount };
}

/** POST /superadmin/authors/:userId - atomic role grant + author_profiles initialisation. */
async function assignAuthorRole(client, actor, userId, { firstName, lastName } = {}) {
  const user = await loadUser(client, userId);
  const roles = await rolesOf(client, userId);
  if (roles.includes('AUTHOR')) throw ApiError.conflict('User is already an AUTHOR');
  if (user.account_status !== 'ACTIVE') throw ApiError.conflict('Only ACTIVE accounts can be promoted to AUTHOR');

  const existing = await query('SELECT 1 FROM author_profiles WHERE user_id = $1', [userId], client);
  if (!existing.rowCount) {
    const cp = await query('SELECT first_name, last_name FROM candidate_profiles WHERE user_id = $1', [userId], client);
    const fn = firstName || (cp.rows[0] && cp.rows[0].first_name);
    const ln = lastName || (cp.rows[0] && cp.rows[0].last_name);
    if (!fn || !ln) throw ApiError.badRequest('firstName and lastName are required: this user has no candidate profile to copy from');
    await query('INSERT INTO author_profiles (user_id, first_name, last_name) VALUES ($1, $2, $3)', [userId, fn, ln], client);
  }
  await addRole(client, userId, 'AUTHOR', actor.id);
  await audit.record(client, actor.id, 'AUTHOR_ROLE_ASSIGNED', 'USER', userId, { email: user.email });
  return { userId, email: user.email };
}

/** DELETE /superadmin/authors/:userId - authored problems and tracks are preserved (RESTRICT policy). */
async function revokeAuthorRole(client, actor, userId) {
  const user = await loadUser(client, userId);
  const { rowCount } = await query(
    `DELETE FROM user_roles WHERE user_id = $1 AND role_id = (SELECT role_id FROM roles WHERE role_name = 'AUTHOR')`,
    [userId], client);
  if (!rowCount) throw ApiError.conflict('User is not an AUTHOR');
  await audit.record(client, actor.id, 'AUTHOR_ROLE_REVOKED', 'USER', userId, { email: user.email });
  return { userId };
}

async function assertHasRole(client, userId, roleName) {
  const roles = await rolesOf(client, userId);
  if (!roles.includes(roleName)) throw ApiError.notFound(`${roleName} not found`);
}

module.exports = { createAdmin, assignAdminRole, revokeAdminRole, assignAuthorRole, revokeAuthorRole, assertHasRole };
