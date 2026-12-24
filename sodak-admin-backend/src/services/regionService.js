const { query } = require('../config/db');
const ApiError = require('../utils/ApiError');
const audit = require('./auditService');
const bus = require('./eventBus');
const { rolesOf, superAdminId } = require('./scopeService');

/**
 * Region model
 *   region --(one active admin at a time)--> admin
 *   student (candidate_profiles.region_id) --> region
 * admin_user_assignments (the document's cohort table) is the materialised "admin -> student" list.
 * syncRegion() is the single place that keeps it equal to region membership, so every authorisation
 * check can stay a simple lookup in admin_user_assignments.
 */

async function getRegionOrThrow(client, regionId) {
  const { rows } = await query('SELECT * FROM regions WHERE region_id = $1', [regionId], client);
  if (!rows[0]) throw ApiError.notFound('Region not found');
  return rows[0];
}

async function syncRegion(client, regionId, actorId) {
  // 1) revoke cohort rows of this region that are stale: admin changed, student left, student deleted
  const revoked = await query(
    `UPDATE admin_user_assignments a SET revoked_at = NOW()
      WHERE a.region_id = $1 AND a.revoked_at IS NULL
        AND NOT EXISTS (
          SELECT 1
            FROM admin_regions ar
            JOIN candidate_profiles cp ON cp.user_id = a.user_id
            JOIN users u ON u.user_id = a.user_id
           WHERE ar.region_id = $1 AND ar.revoked_at IS NULL AND ar.admin_id = a.admin_id
             AND cp.region_id = $1 AND u.deleted_at IS NULL)`,
    [regionId], client);

  // 2) add missing cohort rows for every student of the region
  const added = await query(
    `INSERT INTO admin_user_assignments (admin_id, user_id, assigned_by, region_id)
     SELECT ar.admin_id, cp.user_id, $2, $1
       FROM admin_regions ar
       JOIN candidate_profiles cp ON cp.region_id = ar.region_id
       JOIN users u ON u.user_id = cp.user_id
      WHERE ar.region_id = $1 AND ar.revoked_at IS NULL AND u.deleted_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM admin_user_assignments x
                         WHERE x.admin_id = ar.admin_id AND x.user_id = cp.user_id AND x.revoked_at IS NULL)`,
    [regionId, actorId], client);

  return { revoked: revoked.rowCount, added: added.rowCount };
}

async function createRegion(client, actor, { code, name }) {
  const { rows } = await query(
    `INSERT INTO regions (region_code, region_name, created_by) VALUES ($1, $2, $3) RETURNING *`,
    [code.toUpperCase(), name.trim(), actor.id], client);
  await audit.record(client, actor.id, 'REGION_CREATED', 'REGION', rows[0].region_id, { code: rows[0].region_code, name: rows[0].region_name });
  return rows[0];
}

async function updateRegion(client, actor, regionId, { name, status }) {
  await getRegionOrThrow(client, regionId);
  const { rows } = await query(
    `UPDATE regions SET region_name = COALESCE($2, region_name), status = COALESCE($3, status), updated_at = NOW()
      WHERE region_id = $1 RETURNING *`,
    [regionId, name ? name.trim() : null, status || null], client);
  await audit.record(client, actor.id, 'REGION_UPDATED', 'REGION', regionId, { name, status });
  return rows[0];
}

const REGION_SELECT = `
  SELECT r.region_id, r.region_code, r.region_name, r.status, r.created_at,
         ar.admin_id, au.email AS admin_email,
         (SELECT COUNT(*) FROM candidate_profiles cp WHERE cp.region_id = r.region_id) AS student_count
    FROM regions r
    LEFT JOIN admin_regions ar ON ar.region_id = r.region_id AND ar.revoked_at IS NULL
    LEFT JOIN users au ON au.user_id = ar.admin_id`;

async function listRegions(client, { adminId } = {}) {
  const { rows } = adminId
    ? await query(`${REGION_SELECT} WHERE ar.admin_id = $1 ORDER BY r.region_name`, [adminId], client)
    : await query(`${REGION_SELECT} ORDER BY r.region_name`, [], client);
  return rows;
}

async function getRegion(client, regionId) {
  const { rows } = await query(`${REGION_SELECT} WHERE r.region_id = $1`, [regionId], client);
  if (!rows[0]) throw ApiError.notFound('Region not found');
  return rows[0];
}

/** Put an admin in charge of a region. If another admin held it, control is transferred atomically. */
async function assignAdmin(client, actor, regionId, adminId) {
  const region = await getRegionOrThrow(client, regionId);
  if (region.status !== 'ACTIVE') throw ApiError.conflict('Region is INACTIVE');

  const u = await query('SELECT account_status, deleted_at FROM users WHERE user_id = $1', [adminId], client);
  if (!u.rows[0] || u.rows[0].deleted_at) throw ApiError.notFound('Admin not found');
  const roles = await rolesOf(client, adminId);
  if (!roles.includes('ADMIN')) throw ApiError.badRequest('User does not hold the ADMIN role');
  if (roles.includes('SUPERADMIN')) throw ApiError.badRequest('The super admin does not own regions');
  if (u.rows[0].account_status !== 'ACTIVE') throw ApiError.conflict('Admin account is not ACTIVE');

  const current = await query(
    'SELECT admin_id FROM admin_regions WHERE region_id = $1 AND revoked_at IS NULL', [regionId], client);
  const previousAdminId = current.rows[0] ? current.rows[0].admin_id : null;
  if (previousAdminId === adminId) return getRegion(client, regionId); // idempotent

  if (previousAdminId) {
    await query('UPDATE admin_regions SET revoked_at = NOW() WHERE region_id = $1 AND revoked_at IS NULL', [regionId], client);
  }
  await query('INSERT INTO admin_regions (admin_id, region_id, assigned_by) VALUES ($1, $2, $3)', [adminId, regionId, actor.id], client);
  const sync = await syncRegion(client, regionId, actor.id);
  await audit.record(client, actor.id, 'REGION_ADMIN_ASSIGNED', 'REGION', regionId, { adminId, previousAdminId, ...sync });
  return getRegion(client, regionId);
}

async function unassignAdmin(client, actor, regionId) {
  await getRegionOrThrow(client, regionId);
  const { rows } = await query(
    'UPDATE admin_regions SET revoked_at = NOW() WHERE region_id = $1 AND revoked_at IS NULL RETURNING admin_id', [regionId], client);
  if (!rows[0]) throw ApiError.conflict('Region has no admin assigned');
  const sync = await syncRegion(client, regionId, actor.id);
  await audit.record(client, actor.id, 'REGION_ADMIN_UNASSIGNED', 'REGION', regionId, { adminId: rows[0].admin_id, ...sync });
  return getRegion(client, regionId);
}

async function resync(client, actor, regionId) {
  await getRegionOrThrow(client, regionId);
  const result = await syncRegion(client, regionId, actor.id);
  await audit.record(client, actor.id, 'REGION_RESYNCED', 'REGION', regionId, result);
  return result;
}

async function setCityRegion(client, actor, regionId, cityId) {
  await getRegionOrThrow(client, regionId);
  const { rowCount } = await query('UPDATE cities SET region_id = $1 WHERE city_id = $2', [regionId, cityId], client);
  if (!rowCount) throw ApiError.notFound('City not found');
  await audit.record(client, actor.id, 'CITY_REGION_SET', 'CITY', cityId, { regionId });
}

async function clearCityRegion(client, actor, regionId, cityId) {
  const { rowCount } = await query(
    'UPDATE cities SET region_id = NULL WHERE city_id = $1 AND region_id = $2', [cityId, regionId], client);
  if (!rowCount) throw ApiError.notFound('City is not mapped to this region');
  await audit.record(client, actor.id, 'CITY_REGION_CLEARED', 'CITY', cityId, { regionId });
}

/** Place a student in a region (or remove with regionId = null). Only the super admin can call this via the API. */
async function moveStudent(client, actor, userId, regionId) {
  const profile = await query('SELECT region_id FROM candidate_profiles WHERE user_id = $1', [userId], client);
  if (!profile.rows[0]) throw ApiError.notFound('Candidate profile not found');
  const roles = await rolesOf(client, userId);
  if (roles.includes('ADMIN') || roles.includes('SUPERADMIN')) throw ApiError.badRequest('Only students can be placed in a region');

  let region = null;
  if (regionId !== null) {
    region = await getRegionOrThrow(client, regionId);
    if (region.status !== 'ACTIVE') throw ApiError.conflict('Region is INACTIVE');
  }
  const previousRegionId = profile.rows[0].region_id;

  await query('UPDATE candidate_profiles SET region_id = $2 WHERE user_id = $1', [userId, regionId], client);
  await query(
    `UPDATE admin_user_assignments SET revoked_at = NOW()
      WHERE user_id = $1 AND revoked_at IS NULL AND region_id IS NOT NULL`, [userId], client);
  if (regionId !== null) await syncRegion(client, regionId, actor.id);

  await audit.record(client, actor.id, 'STUDENT_REGION_CHANGED', 'USER', userId, { previousRegionId, regionId });
  await bus.publish('student.region_changed', { client, userId, regionName: region ? region.region_name : null });
  return { userId, regionId, previousRegionId };
}

/**
 * Hook for the registration flow (outside this module): call it right after inserting the
 * candidate_profiles row. A new student lands in the region mapped to their city and therefore
 * appears in that region's admin's PENDING list.
 */
async function placeStudentByCity(client, userId, cityId) {
  if (!cityId) return null;
  const { rows } = await query('SELECT region_id FROM cities WHERE city_id = $1', [cityId], client);
  if (!rows[0] || !rows[0].region_id) return null;
  const actor = { id: await superAdminId(client) };
  return moveStudent(client, actor, userId, rows[0].region_id);
}

module.exports = {
  createRegion, updateRegion, listRegions, getRegion, assignAdmin, unassignAdmin,
  resync, setCityRegion, clearCityRegion, moveStudent, placeStudentByCity, syncRegion,
};
