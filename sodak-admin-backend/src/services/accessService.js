const { query } = require('../config/db');
const ApiError = require('../utils/ApiError');
const audit = require('./auditService');
const bus = require('./eventBus');
const { assertCanManageStudent } = require('./scopeService');

const RES = {
  problem: { table: 'candidate_problem_access', fk: 'problem_id', policy: 'PROBLEM_ACCESS', exists: 'SELECT 1 FROM problems WHERE problem_id = $1' },
  track:   { table: 'candidate_track_access',   fk: 'track_id',   policy: 'TRACK_ACCESS',   exists: 'SELECT 1 FROM tracks WHERE track_id = $1' },
};

async function grant(client, actor, kind, userId, resourceId, { levelAccess, expiresAt } = {}) {
  const r = RES[kind];
  const target = await assertCanManageStudent(client, actor, userId);
  if (target.account_status !== 'ACTIVE') throw ApiError.conflict('Access can only be granted to ACTIVE students');
  if (!(await query(r.exists, [resourceId], client)).rowCount) throw ApiError.notFound(`${kind} not found`);
  if (expiresAt && new Date(expiresAt) <= new Date()) throw ApiError.badRequest('expiresAt must be in the future');

  const active = await query(
    `SELECT 1 FROM ${r.table}
      WHERE candidate_id = $1 AND ${r.fk} = $2 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > NOW())`,
    [userId, resourceId], client);
  if (active.rowCount) throw ApiError.conflict('An active grant already exists');

  const policy = await query('SELECT policy_id FROM access_policies WHERE policy_name = $1', [r.policy], client);
  const cols = ['candidate_id', r.fk, 'policy_id', 'granted_by', 'expires_at'];
  const vals = [userId, resourceId, policy.rows[0].policy_id, actor.id, expiresAt || null];
  if (kind === 'track') { cols.push('level_access'); vals.push(levelAccess || 'FULL'); }

  const { rows } = await query(
    `INSERT INTO ${r.table} (${cols.join(', ')}) VALUES (${vals.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING *`,
    vals, client);
  await audit.record(client, actor.id, `${kind.toUpperCase()}_ACCESS_GRANTED`, 'USER', userId,
    { [r.fk]: resourceId, levelAccess: kind === 'track' ? (levelAccess || 'FULL') : undefined, expiresAt: expiresAt || null });
  await bus.publish('access.granted', { client, userId, resource: kind });
  return rows[0];
}

/** Revocation keeps the row (sets revoked_at) so grant history is never lost. */
async function revoke(client, actor, kind, userId, resourceId) {
  const r = RES[kind];
  await assertCanManageStudent(client, actor, userId);
  const { rowCount } = await query(
    `UPDATE ${r.table} SET revoked_at = NOW() WHERE candidate_id = $1 AND ${r.fk} = $2 AND revoked_at IS NULL`,
    [userId, resourceId], client);
  if (!rowCount) throw ApiError.notFound('No active grant found');
  await audit.record(client, actor.id, `${kind.toUpperCase()}_ACCESS_REVOKED`, 'USER', userId, { [r.fk]: resourceId });
  return { userId, [r.fk]: resourceId, revoked: true };
}

module.exports = { grant, revoke };
