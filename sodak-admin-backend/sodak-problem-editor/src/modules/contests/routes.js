import { Router } from 'express';
import { z } from 'zod';
import { requireAuth, requireRole } from '../../middleware/auth.js';
import { runLimiter, submitLimiter } from '../../middleware/limits.js';
import { validate } from '../../middleware/validate.js';
import { badRequest } from '../../utils/errors.js';
import { contestService } from './service.js';

const router = Router();
const candidate = requireRole('CANDIDATE');

const idParam = z.object({ contestId: z.coerce.number().int().positive() });
const slugParams = idParam.extend({ slug: z.string().regex(/^[a-z0-9-]{1,180}$/, 'Invalid problem slug') });
const listQuery = z.object({
  status: z.enum(['SCHEDULED', 'RUNNING', 'COMPLETED']).optional(),
  cursor: z.string().regex(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z_\d+$/, 'Invalid cursor').optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});
const boardQuery = z.object({
  cursor: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
const runBody = z.object({ languageId: z.coerce.number().int().positive(), sourceCode: z.string(), customInput: z.string().nullish() });
const submitBody = z.object({ languageId: z.coerce.number().int().positive(), sourceCode: z.string(), verifiedRunId: z.coerce.number().int().positive() });

// 1. GET /api/v1/contests            (public; adds isRegistered when signed in)
router.get('/contests', validate(listQuery, 'query'), async (req, res) => {
  res.json(await contestService.list(req.valid.query, req.user?.userId ?? 0));
});

// 2. GET /api/v1/contests/:contestId
router.get('/contests/:contestId', requireAuth, validate(idParam, 'params'), async (req, res) => {
  res.json(await contestService.get(req.user, req.valid.params.contestId));
});

// 3. POST /api/v1/contests/:contestId/registrations
router.post('/contests/:contestId/registrations', requireAuth, candidate, validate(idParam, 'params'), async (req, res) => {
  res.status(201).json(await contestService.register(req.user, req.valid.params.contestId));
});

// 4. DELETE /api/v1/contests/:contestId/registrations/me
router.delete('/contests/:contestId/registrations/me', requireAuth, candidate, validate(idParam, 'params'), async (req, res) => {
  res.json(await contestService.cancelRegistration(req.user, req.valid.params.contestId));
});

// 5. GET /api/v1/contests/:contestId/problems
router.get('/contests/:contestId/problems', requireAuth, candidate, validate(idParam, 'params'), async (req, res) => {
  res.json(await contestService.listProblems(req.user, req.valid.params.contestId));
});

// 6. GET /api/v1/contests/:contestId/problems/:slug
router.get('/contests/:contestId/problems/:slug', requireAuth, candidate, validate(slugParams, 'params'), async (req, res) => {
  res.json(await contestService.getProblem(req.user, req.valid.params.contestId, req.valid.params.slug));
});

// 7. GET /api/v1/contests/:contestId/me/status
router.get('/contests/:contestId/me/status', requireAuth, candidate, validate(idParam, 'params'), async (req, res) => {
  res.json(await contestService.myStatus(req.user, req.valid.params.contestId));
});

// 8. POST /api/v1/contests/:contestId/problems/:slug/run
router.post('/contests/:contestId/problems/:slug/run', requireAuth, candidate, runLimiter, validate(slugParams, 'params'), validate(runBody), async (req, res) => {
  res.json(await contestService.run(req.user, req.valid.params.contestId, req.valid.params.slug, req.valid.body));
});

// 9. POST /api/v1/contests/:contestId/problems/:slug/submissions   -> 202, judged in the background; standings update when judged
router.post('/contests/:contestId/problems/:slug/submissions', requireAuth, candidate, submitLimiter, validate(slugParams, 'params'), validate(submitBody), async (req, res) => {
  const key = req.get('Idempotency-Key');
  if (key !== undefined && !/^[\w-]{8,80}$/.test(key)) throw badRequest('INVALID_IDEMPOTENCY_KEY', 'Idempotency-Key must be 8 to 80 letters, digits, "-" or "_"');
  const out = await contestService.submit(req.user, req.valid.params.contestId, req.valid.params.slug, req.valid.body, key);
  res.status(202).set('Location', out.statusUrl);
  if (out.replayed) res.set('Idempotent-Replayed', 'true');
  res.json({ submissionId: out.submissionId, executionStatus: out.executionStatus, statusUrl: out.statusUrl });
});

// 10. GET /api/v1/contests/:contestId/leaderboard?cursor=&limit=
router.get('/contests/:contestId/leaderboard', requireAuth, validate(idParam, 'params'), validate(boardQuery, 'query'), async (req, res) => {
  res.json(await contestService.leaderboard(req.user, req.valid.params.contestId, req.valid.query));
});

// 11. GET /api/v1/contests/:contestId/leaderboard/me
router.get('/contests/:contestId/leaderboard/me', requireAuth, candidate, validate(idParam, 'params'), async (req, res) => {
  res.json(await contestService.myRank(req.user, req.valid.params.contestId));
});

// 12. POST /api/v1/contests/:contestId/finish   (personal early exit, GAP-02)
router.post('/contests/:contestId/finish', requireAuth, candidate, validate(idParam, 'params'), async (req, res) => {
  res.json(await contestService.finish(req.user, req.valid.params.contestId));
});

export default router;
