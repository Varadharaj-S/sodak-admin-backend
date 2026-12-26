import { Router } from 'express';
import { z } from 'zod';
import { requireAuth, requireRole } from '../../middleware/auth.js';
import { runLimiter, submitLimiter } from '../../middleware/limits.js';
import { validate } from '../../middleware/validate.js';
import { badRequest } from '../../utils/errors.js';
import { submissionService } from './service.js';

const router = Router();
const slugParam = z.object({ slug: z.string().regex(/^[a-z0-9-]{1,180}$/, 'Invalid problem slug') });
const idParam = z.object({ submissionId: z.coerce.number().int().positive() });
const runBody = z.object({
  languageId: z.coerce.number().int().positive(),
  sourceCode: z.string(),
  customInput: z.string().nullish(),
});
const submitBody = z.object({
  languageId: z.coerce.number().int().positive(),
  sourceCode: z.string(),
  verifiedRunId: z.coerce.number().int().positive(),
});
const listQuery = z.object({
  cursor: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});
const getQuery = z.object({ wait: z.coerce.number().int().min(0).max(25).default(0) });

const canCode = requireRole('CANDIDATE', 'AUTHOR', 'ADMIN');

// POST /api/v1/problems/:slug/run   (synchronous, small)
router.post('/problems/:slug/run', requireAuth, canCode, runLimiter, validate(slugParam, 'params'), validate(runBody), async (req, res) => {
  res.json(await submissionService.run(req.user, req.valid.params.slug, req.valid.body));
});

// POST /api/v1/problems/:slug/submissions   -> 202 Accepted, judged in the background.
// Optional header Idempotency-Key makes retries safe (same key = same submission, never a duplicate).
router.post('/problems/:slug/submissions', requireAuth, canCode, submitLimiter, validate(slugParam, 'params'), validate(submitBody), async (req, res) => {
  const key = req.get('Idempotency-Key');
  if (key !== undefined && !/^[\w-]{8,80}$/.test(key)) throw badRequest('INVALID_IDEMPOTENCY_KEY', 'Idempotency-Key must be 8 to 80 letters, digits, "-" or "_"');
  const out = await submissionService.submit(req.user, req.valid.params.slug, req.valid.body, key);
  res.status(202).set('Location', out.statusUrl);
  if (out.replayed) res.set('Idempotent-Replayed', 'true');
  res.json({ submissionId: out.submissionId, executionStatus: out.executionStatus, statusUrl: out.statusUrl });
});

// GET /api/v1/problems/:slug/submissions?cursor=&limit=
router.get('/problems/:slug/submissions', requireAuth, validate(slugParam, 'params'), validate(listQuery, 'query'), async (req, res) => {
  res.json(await submissionService.listForProblem(req.user, req.valid.params.slug, req.valid.query));
});

// GET /api/v1/submissions/:submissionId?wait=20   (wait = long poll, up to 25 s)
router.get('/submissions/:submissionId', requireAuth, validate(idParam, 'params'), validate(getQuery, 'query'), async (req, res) => {
  res.json(await submissionService.get(req.user, req.valid.params.submissionId, req.valid.query.wait));
});

export default router;
