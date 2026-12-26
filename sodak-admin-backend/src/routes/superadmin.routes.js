const router = require('express').Router();
const { z } = require('zod');
const { withTx } = require('../config/db');
const { asyncHandler, validate, pathId, intQuery, paging } = require('../utils/http');
const { authenticate, requireAnyRole } = require('../middleware/auth');
const ApiError = require('../utils/ApiError');
const sa = require('../services/superAdminService');
const regions = require('../services/regionService');
const directory = require('../services/directoryService');
const authorAssets = require('../services/authorAssetService');
const exporter = require('../services/exportService');
const audit = require('../services/auditService');

router.use(authenticate, requireAnyRole('SUPERADMIN'));

const regionIds = z.array(z.number().int().positive()).max(50).optional();
const createAdminSchema = z.object({
  email: z.string().email().max(255),
  password: z.string().min(12).max(128),
  regionIds,
});
const promoteSchema = z.object({ regionIds }).default({});
const authorSchema = z.object({
  firstName: z.string().trim().min(1).max(100).optional(),
  lastName: z.string().trim().min(1).max(100).optional(),
}).default({});
const regionCreateSchema = z.object({
  code: z.string().trim().regex(/^[A-Za-z0-9_-]{2,40}$/, 'code must be 2-40 chars: letters, digits, _ or -'),
  name: z.string().trim().min(2).max(150),
});
const regionUpdateSchema = z.object({
  name: z.string().trim().min(2).max(150).optional(),
  status: z.enum(['ACTIVE', 'INACTIVE']).optional(),
}).refine((v) => v.name || v.status, 'Provide name and/or status');
const moveSchema = z.object({ regionId: z.number().int().positive().nullable() });

/* ------------------------------ Admins ------------------------------ */

router.post('/admins', validate(createAdminSchema), asyncHandler(async (req, res) => {
  res.status(201).json(await withTx((c) => sa.createAdmin(c, req.user, req.body)));
}));

router.post('/admins/:userId', validate(promoteSchema), asyncHandler(async (req, res) => {
  const out = await withTx((c) => sa.assignAdminRole(c, req.user, pathId(req, 'userId'), req.body.regionIds));
  res.status(201).json(out);
}));

router.delete('/admins/:userId', asyncHandler(async (req, res) => {
  res.json(await withTx((c) => sa.revokeAdminRole(c, req.user, pathId(req, 'userId'))));
}));

router.get('/admins', asyncHandler(async (req, res) => {
  res.json(await directory.listByRole('ADMIN', paging(req.query)));
}));

router.get('/admins/:adminId/regions', asyncHandler(async (req, res) => {
  const adminId = pathId(req, 'adminId');
  await sa.assertHasRole(null, adminId, 'ADMIN');
  res.json(await regions.listRegions(null, { adminId }));
}));

router.get('/admins/:adminId/users', asyncHandler(async (req, res) => {
  const adminId = pathId(req, 'adminId');
  await sa.assertHasRole(null, adminId, 'ADMIN');
  const { status, q } = req.query;
  res.json(await directory.listStudents(
    { adminId, status, q, regionId: intQuery(req.query, 'regionId'), includeDeleted: req.query.includeDeleted === 'true' },
    paging(req.query)));
}));

/* ----------------------- Students (read-only) ----------------------- */

const STATUSES = ['ACTIVE', 'DISABLED', 'PENDING'];

router.get('/students', asyncHandler(async (req, res) => {
  const { status, q } = req.query;
  if (status && !STATUSES.includes(status)) throw ApiError.badRequest(`status must be one of ${STATUSES.join(', ')}`);
  res.json(await directory.listStudents({
    adminId: intQuery(req.query, 'adminId'),
    status, q,
    regionId: intQuery(req.query, 'regionId'),
    includeDeleted: req.query.includeDeleted === 'true',
    unassigned: req.query.unassigned === 'true',
  }, paging(req.query)));
}));

/* ------------------------------ Authors ------------------------------ */

router.post('/authors/:userId', validate(authorSchema), asyncHandler(async (req, res) => {
  res.status(201).json(await withTx((c) => sa.assignAuthorRole(c, req.user, pathId(req, 'userId'), req.body)));
}));

router.delete('/authors/:userId', asyncHandler(async (req, res) => {
  res.json(await withTx((c) => sa.revokeAuthorRole(c, req.user, pathId(req, 'userId'))));
}));

router.get('/authors', asyncHandler(async (req, res) => {
  res.json(await directory.listByRole('AUTHOR', paging(req.query)));
}));

router.get('/authors/:authorId/problems', asyncHandler(async (req, res) => {
  const authorId = pathId(req, 'authorId');
  await sa.assertHasRole(null, authorId, 'AUTHOR');
  res.json(await authorAssets.listAuthored('problems', authorId, paging(req.query)));
}));

router.get('/authors/:authorId/tracks', asyncHandler(async (req, res) => {
  const authorId = pathId(req, 'authorId');
  await sa.assertHasRole(null, authorId, 'AUTHOR');
  res.json(await authorAssets.listAuthored('tracks', authorId, paging(req.query)));
}));

/* ------------------------------ Regions ------------------------------ */

router.post('/regions', validate(regionCreateSchema), asyncHandler(async (req, res) => {
  res.status(201).json(await withTx((c) => regions.createRegion(c, req.user, req.body)));
}));

router.get('/regions', asyncHandler(async (_req, res) => res.json(await regions.listRegions(null))));

router.get('/regions/:regionId', asyncHandler(async (req, res) => {
  res.json(await regions.getRegion(null, pathId(req, 'regionId')));
}));

router.patch('/regions/:regionId', validate(regionUpdateSchema), asyncHandler(async (req, res) => {
  res.json(await withTx((c) => regions.updateRegion(c, req.user, pathId(req, 'regionId'), req.body)));
}));

/** Put an admin in charge of a region (transfers control if another admin held it). */
router.put('/regions/:regionId/admin/:adminId', asyncHandler(async (req, res) => {
  res.json(await withTx((c) => regions.assignAdmin(c, req.user, pathId(req, 'regionId'), pathId(req, 'adminId'))));
}));

router.delete('/regions/:regionId/admin', asyncHandler(async (req, res) => {
  res.json(await withTx((c) => regions.unassignAdmin(c, req.user, pathId(req, 'regionId'))));
}));

router.post('/regions/:regionId/sync', asyncHandler(async (req, res) => {
  res.json(await withTx((c) => regions.resync(c, req.user, pathId(req, 'regionId'))));
}));

router.put('/regions/:regionId/cities/:cityId', asyncHandler(async (req, res) => {
  await withTx((c) => regions.setCityRegion(c, req.user, pathId(req, 'regionId'), pathId(req, 'cityId')));
  res.status(204).end();
}));

router.delete('/regions/:regionId/cities/:cityId', asyncHandler(async (req, res) => {
  await withTx((c) => regions.clearCityRegion(c, req.user, pathId(req, 'regionId'), pathId(req, 'cityId')));
  res.status(204).end();
}));

/** Move a student to another region (or out of every region with regionId = null). */
router.put('/users/:userId/region', validate(moveSchema), asyncHandler(async (req, res) => {
  res.json(await withTx((c) => regions.moveStudent(c, req.user, pathId(req, 'userId'), req.body.regionId)));
}));

/* ------------------------- Reports and audit ------------------------- */

router.get('/colleges/:collegeId/performance/export', asyncHandler(async (req, res) => {
  const collegeId = pathId(req, 'collegeId');
  const { workbook, collegeName, rowCount } = await exporter.collegePerformanceWorkbook(collegeId);
  await withTx((c) => audit.record(c, req.user.id, 'COLLEGE_PERFORMANCE_EXPORTED', 'COLLEGE', collegeId, { rowCount }));

  const safe = collegeName.replace(/[^A-Za-z0-9_-]+/g, '_');
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="college-${collegeId}-${safe}-performance.xlsx"`);
  await workbook.xlsx.write(res);
  res.end();
}));

router.get('/audit-logs', asyncHandler(async (req, res) => {
  const { action, targetType } = req.query;
  const targetId = req.query.targetId;
  if (targetId !== undefined && targetId !== '' && !/^[A-Za-z0-9:_-]{1,255}$/.test(targetId)) {
    throw ApiError.badRequest('targetId must be alphanumeric (max 255 chars)');
  }
  res.json(await directory.listAuditLogs(
    { action, targetType, actorId: intQuery(req.query, 'actorId'), targetId: targetId || undefined }, paging(req.query)));
}));

module.exports = router;
