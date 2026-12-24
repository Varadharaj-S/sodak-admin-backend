const router = require('express').Router();
const { z } = require('zod');
const { withTx } = require('../config/db');
const { asyncHandler, validate, pathId, intQuery, paging } = require('../utils/http');
const { authenticate, requireAnyRole, isSuperAdmin } = require('../middleware/auth');
const ApiError = require('../utils/ApiError');
const users = require('../services/userAdminService');
const access = require('../services/accessService');
const directory = require('../services/directoryService');
const regions = require('../services/regionService');

router.use(authenticate, requireAnyRole('ADMIN', 'SUPERADMIN'));

const STATUSES = ['ACTIVE', 'DISABLED', 'PENDING'];
const rejectSchema = z.object({ reason: z.string().trim().min(3, 'a rejection reason is mandatory').max(1000) });
const activateSchema = z.object({ regionId: z.number().int().positive().nullable().optional() }).default({});
const trackGrantSchema = z.object({
  levelAccess: z.enum(['VIEW', 'SOLVE', 'FULL']).optional(),
  expiresAt: z.string().datetime().optional(),
}).default({});
const problemGrantSchema = z.object({ expiresAt: z.string().datetime().optional() }).default({});

/** Admin: always limited to their own cohort. Super admin: everything, optionally narrowed with ?adminId=. */
function scopeFilter(req) {
  if (isSuperAdmin(req.user)) return { adminId: intQuery(req.query, 'adminId') };
  return { adminId: req.user.id };
}

function listFilters(req, extra = {}) {
  const { status, q } = req.query;
  if (status && !STATUSES.includes(status)) throw ApiError.badRequest(`status must be one of ${STATUSES.join(', ')}`);
  return {
    ...scopeFilter(req),
    status, q,
    regionId: intQuery(req.query, 'regionId'),
    includeDeleted: req.query.includeDeleted === 'true',
    // "unassigned" (students that belong to no region yet) is the super admin's work queue
    unassigned: isSuperAdmin(req.user) && req.query.unassigned === 'true',
    ...extra,
  };
}

/** Regions the caller controls (all regions for the super admin). */
router.get('/regions', asyncHandler(async (req, res) => {
  res.json(await regions.listRegions(null, isSuperAdmin(req.user) ? {} : { adminId: req.user.id }));
}));

router.get('/users', asyncHandler(async (req, res) => {
  res.json(await directory.listStudents(listFilters(req), paging(req.query)));
}));

router.get('/users/pending', asyncHandler(async (req, res) => {
  res.json(await directory.listStudents(listFilters(req, { status: 'PENDING' }), paging(req.query)));
}));

router.post('/users/:userId/approve', asyncHandler(async (req, res) => {
  res.json(await withTx((c) => users.approve(c, req.user, pathId(req, 'userId'))));
}));

router.post('/users/:userId/reject', validate(rejectSchema), asyncHandler(async (req, res) => {
  res.json(await withTx((c) => users.reject(c, req.user, pathId(req, 'userId'), req.body.reason)));
}));

router.post('/users/:userId', validate(activateSchema), asyncHandler(async (req, res) => {
  res.json(await withTx((c) => users.activate(c, req.user, pathId(req, 'userId'), req.body)));
}));

router.delete('/users/:userId', asyncHandler(async (req, res) => {
  const removeFromRegion = req.query.removeFromRegion === 'true';
  res.json(await withTx((c) => users.disable(c, req.user, pathId(req, 'userId'), { removeFromRegion })));
}));

/* --------------------------- Access grants --------------------------- */

router.post('/users/:userId/access/tracks/:trackId', validate(trackGrantSchema), asyncHandler(async (req, res) => {
  const out = await withTx((c) => access.grant(c, req.user, 'track', pathId(req, 'userId'), pathId(req, 'trackId'), req.body));
  res.status(201).json(out);
}));

router.delete('/users/:userId/access/tracks/:trackId', asyncHandler(async (req, res) => {
  res.json(await withTx((c) => access.revoke(c, req.user, 'track', pathId(req, 'userId'), pathId(req, 'trackId'))));
}));

router.post('/users/:userId/access/problems/:problemId', validate(problemGrantSchema), asyncHandler(async (req, res) => {
  const out = await withTx((c) => access.grant(c, req.user, 'problem', pathId(req, 'userId'), pathId(req, 'problemId'), req.body));
  res.status(201).json(out);
}));

router.delete('/users/:userId/access/problems/:problemId', asyncHandler(async (req, res) => {
  res.json(await withTx((c) => access.revoke(c, req.user, 'problem', pathId(req, 'userId'), pathId(req, 'problemId'))));
}));

module.exports = router;
