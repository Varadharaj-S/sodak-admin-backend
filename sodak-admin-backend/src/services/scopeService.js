const { query } = require('../config/db');
const ApiError = require('../utils/ApiError');
const { isSuperAdmin } = require('../middleware/auth');

async function rolesOf(client, userId) {
  const { rows } = await query(
    `SELECT r.role_name FROM user_roles ur JOIN roles r ON r.role_id = ur.role_id WHERE ur.user_id = $1`,
    [userId], client);
  return rows.map((r) => r.role_name);
}

/**
 * Second authorisation gate (Proxy pattern, Module F): decides whether THIS admin may act on THIS student.
 *  - SUPERADMIN: any candidate account.
 *  - ADMIN: only students with an active row in admin_user_assignments, which region membership keeps in sync.
 * Admin / super admin accounts are never valid targets of the student endpoints.
 * Returns the target user row.
 */
async function assertCanManageStudent(client, actor, targetUserId, { allowDeleted = false } = {}) {
  const { rows } = await query(
    // FOR UPDATE: lock the student's row until the caller's transaction ends, so two admins (or two clicks)
    // cannot both pass the status check and both apply approve / reject / disable / grant.
    `SELECT user_id, email, account_status, deleted_at FROM users WHERE user_id = $1 FOR UPDATE`, [targetUserId], client);
  const target = rows[0];
  if (!target || (!allowDeleted && target.deleted_at)) throw ApiError.notFound('User not found');

  if (target.user_id === actor.id) throw ApiError.forbidden('You cannot perform this action on your own account');

  const targetRoles = await rolesOf(client, target.user_id);
  if (targetRoles.includes('ADMIN') || targetRoles.includes('SUPERADMIN')) {
    throw ApiError.forbidden('Admin accounts are managed through the super admin endpoints');
  }

  if (!isSuperAdmin(actor)) {
    const { rowCount } = await query(
      `SELECT 1 FROM admin_user_assignments WHERE admin_id = $1 AND user_id = $2 AND revoked_at IS NULL`,
      [actor.id, target.user_id], client);
    // 404 rather than 403 so an admin cannot probe which user ids exist in other regions
    if (!rowCount) throw ApiError.notFound('User not found in your regions');
  }
  return target;
}

async function superAdminId(client) {
  const { rows } = await query(
    `SELECT ur.user_id FROM user_roles ur JOIN roles r ON r.role_id = ur.role_id WHERE r.role_name = 'SUPERADMIN'`,
    [], client);
  if (!rows[0]) throw new Error('No SUPERADMIN account exists; run the bootstrap first');
  return rows[0].user_id;
}

module.exports = { assertCanManageStudent, rolesOf, superAdminId };
