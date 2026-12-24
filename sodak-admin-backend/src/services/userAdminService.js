const { query } = require('../config/db');
const ApiError = require('../utils/ApiError');
const audit = require('./auditService');
const bus = require('./eventBus');
const regions = require('./regionService');
const { revokeAllTokens } = require('./authService');
const { assertCanManageStudent } = require('./scopeService');
const { isSuperAdmin } = require('../middleware/auth');

async function approve(client, actor, userId) {
  const target = await assertCanManageStudent(client, actor, userId);
  if (target.account_status !== 'PENDING') throw ApiError.conflict(`Only PENDING users can be approved (current: ${target.account_status})`);

  await query(
    `UPDATE users SET account_status = 'ACTIVE', approved_by = $2, approved_at = NOW(),
            rejected_by = NULL, rejected_at = NULL, rejection_reason = NULL, updated_at = NOW()
      WHERE user_id = $1`, [userId, actor.id], client);
  await audit.record(client, actor.id, 'USER_APPROVED', 'USER', userId, { email: target.email });
  await bus.publish('user.approved', { client, userId });
  return { userId, accountStatus: 'ACTIVE' };
}

async function reject(client, actor, userId, reason) {
  const target = await assertCanManageStudent(client, actor, userId);
  if (target.account_status !== 'PENDING') throw ApiError.conflict(`Only PENDING users can be rejected (current: ${target.account_status})`);

  await query(
    `UPDATE users SET account_status = 'DISABLED', rejected_by = $2, rejected_at = NOW(),
            rejection_reason = $3, updated_at = NOW() WHERE user_id = $1`, [userId, actor.id, reason], client);
  await revokeAllTokens(client, userId);
  await audit.record(client, actor.id, 'USER_REJECTED', 'USER', userId, { email: target.email, reason });
  await bus.publish('user.rejected', { client, userId, reason });
  return { userId, accountStatus: 'DISABLED' };
}

/** POST /admin/users/:userId - re-activate a DISABLED student; the super admin may also place them in a region. */
async function activate(client, actor, userId, { regionId } = {}) {
  if (regionId !== undefined && !isSuperAdmin(actor)) {
    throw ApiError.forbidden('Only the super admin can change a student\'s region');
  }
  const target = await assertCanManageStudent(client, actor, userId);
  if (target.account_status === 'PENDING') throw ApiError.conflict('PENDING users must be approved via /approve');

  if (target.account_status === 'DISABLED') {
    await query(
      `UPDATE users SET account_status = 'ACTIVE', approved_by = $2, approved_at = NOW(),
              rejected_by = NULL, rejected_at = NULL, rejection_reason = NULL, updated_at = NOW()
        WHERE user_id = $1`, [userId, actor.id], client);
    await audit.record(client, actor.id, 'USER_ACTIVATED', 'USER', userId, { email: target.email });
  }
  if (regionId !== undefined) await regions.moveStudent(client, actor, userId, regionId);
  return { userId, accountStatus: 'ACTIVE' };
}

/** DELETE /admin/users/:userId - soft disable + token revocation; history rows stay intact. */
async function disable(client, actor, userId, { removeFromRegion = false } = {}) {
  if (removeFromRegion && !isSuperAdmin(actor)) throw ApiError.forbidden('Only the super admin can remove a student from a region');
  const target = await assertCanManageStudent(client, actor, userId);
  if (target.account_status === 'DISABLED') throw ApiError.conflict('User is already DISABLED');

  await query(`UPDATE users SET account_status = 'DISABLED', updated_at = NOW() WHERE user_id = $1`, [userId], client);
  await revokeAllTokens(client, userId);
  await audit.record(client, actor.id, 'USER_DISABLED', 'USER', userId, { email: target.email, removeFromRegion });
  if (removeFromRegion) await regions.moveStudent(client, actor, userId, null);
  return { userId, accountStatus: 'DISABLED' };
}

module.exports = { approve, reject, activate, disable };
