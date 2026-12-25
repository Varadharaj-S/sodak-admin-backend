const { query } = require('../config/db');
const { pageOf } = require('../utils/http');

/**
 * Read-side queries (Repository role). Filters are appended only when supplied, and every value
 * goes through a bind parameter.
 */
async function listStudents({ adminId, status, regionId, q, includeDeleted, unassigned }, { page, size, offset }) {
  const params = [];
  const where = [
    `EXISTS (SELECT 1 FROM user_roles ur JOIN roles r ON r.role_id = ur.role_id
              WHERE ur.user_id = u.user_id AND r.role_name = 'CANDIDATE')`,
    `NOT EXISTS (SELECT 1 FROM user_roles ur JOIN roles r ON r.role_id = ur.role_id
                 WHERE ur.user_id = u.user_id AND r.role_name IN ('ADMIN','SUPERADMIN'))`,
  ];
  const add = (sql, value) => { params.push(value); where.push(sql.replace('?', `$${params.length}`)); };

  if (!includeDeleted) where.push('u.deleted_at IS NULL');
  if (status) add('u.account_status = ?', status);
  if (regionId) add('cp.region_id = ?', regionId);
  if (unassigned) where.push('cp.region_id IS NULL');
  if (adminId) {
    add(`EXISTS (SELECT 1 FROM admin_user_assignments a
                  WHERE a.user_id = u.user_id AND a.admin_id = ? AND a.revoked_at IS NULL)`, adminId);
  }
  if (q) {
    params.push(`%${q.toLowerCase()}%`);
    const i = params.length;
    where.push(`(LOWER(u.email) LIKE $${i} OR LOWER(COALESCE(cp.first_name,'') || ' ' || COALESCE(cp.last_name,'')) LIKE $${i})`);
  }

  const from = `FROM users u
                LEFT JOIN candidate_profiles cp ON cp.user_id = u.user_id
                LEFT JOIN regions rg ON rg.region_id = cp.region_id
                WHERE ${where.join(' AND ')}`;

  const total = (await query(`SELECT COUNT(*) AS n ${from}`, params)).rows[0].n;
  const limitIdx = params.length + 1;
  const offsetIdx = params.length + 2;
  const { rows } = await query(
    `SELECT u.user_id, u.email, u.account_status, cp.first_name, cp.last_name,
            cp.region_id, rg.region_name, u.created_at, u.deleted_at, u.approved_at, u.rejected_at, u.rejection_reason,
            (SELECT a.admin_id FROM admin_user_assignments a
              WHERE a.user_id = u.user_id AND a.revoked_at IS NULL LIMIT 1) AS assigned_admin_id
       ${from}
      ORDER BY u.created_at DESC, u.user_id DESC
      LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
    [...params, size, offset]);
  return pageOf(rows, page, size, total);
}

async function listByRole(roleName, { page, size, offset }) {
  const base = `FROM users u
                JOIN user_roles ur ON ur.user_id = u.user_id
                JOIN roles r ON r.role_id = ur.role_id AND r.role_name = $1
               WHERE u.deleted_at IS NULL`;
  const total = (await query(`SELECT COUNT(*) AS n ${base}`, [roleName])).rows[0].n;

  const extra = roleName === 'ADMIN'
    ? `COALESCE((SELECT json_agg(json_build_object('regionId', rg.region_id, 'regionCode', rg.region_code, 'regionName', rg.region_name)
                              ORDER BY rg.region_name)
                   FROM admin_regions ar JOIN regions rg ON rg.region_id = ar.region_id
                  WHERE ar.admin_id = u.user_id AND ar.revoked_at IS NULL), '[]'::json) AS regions,
       (SELECT COUNT(*) FROM admin_user_assignments a WHERE a.admin_id = u.user_id AND a.revoked_at IS NULL) AS student_count`
    : `(SELECT first_name FROM author_profiles ap WHERE ap.user_id = u.user_id) AS first_name,
       (SELECT last_name  FROM author_profiles ap WHERE ap.user_id = u.user_id) AS last_name`;

  const { rows } = await query(
    `SELECT u.user_id, u.email, u.account_status, u.created_at, ur.assigned_at, ${extra}
       ${base} ORDER BY u.user_id LIMIT $2 OFFSET $3`,
    [roleName, size, offset]);
  return pageOf(rows, page, size, total);
}

async function listAuditLogs({ action, targetType, actorId, targetId }, { page, size, offset }) {
  const params = [];
  const where = [];
  const add = (sql, v) => { params.push(v); where.push(sql.replace('?', `$${params.length}`)); };
  if (action) add('al.action = ?', action);
  if (targetType) add('al.target_type = ?', targetType);
  if (actorId) add('al.actor_user_id = ?', actorId);
  if (targetId) add('al.target_id = ?', String(targetId));
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';

  const total = (await query(`SELECT COUNT(*) AS n FROM audit_logs al ${w}`, params)).rows[0].n;
  const limitIdx = params.length + 1;
  const offsetIdx = params.length + 2;
  const { rows } = await query(
    `SELECT al.audit_id, al.actor_user_id, au.email AS actor_email, al.action, al.target_type, al.target_id, al.details, al.created_at
       FROM audit_logs al JOIN users au ON au.user_id = al.actor_user_id
       ${w} ORDER BY al.created_at DESC, al.audit_id DESC LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
    [...params, size, offset]);
  return pageOf(rows, page, size, total);
}

module.exports = { listStudents, listByRole, listAuditLogs };
