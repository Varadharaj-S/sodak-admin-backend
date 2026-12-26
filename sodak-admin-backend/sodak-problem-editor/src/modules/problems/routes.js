import { Router } from 'express';
import { z } from 'zod';
import { requireAuth } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { problemService } from './service.js';

const router = Router();

const listQuery = z.object({
  difficulty: z.enum(['EASY', 'MEDIUM', 'HARD']).optional(),
  tag: z.string().trim().max(100).optional(),
  company: z.string().trim().max(150).optional(),
  search: z.string().trim().max(100).optional(),
  cursor: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});
const slugParam = z.object({ slug: z.string().regex(/^[a-z0-9-]{1,180}$/, 'Invalid problem slug') });
const languageBody = z.object({ languageId: z.coerce.number().int().positive() });

// GET /api/v1/problems  (public; adds progress when signed in)
router.get('/problems', validate(listQuery, 'query'), async (req, res) => {
  res.json(await problemService.list(req.valid.query, req.user?.userId ?? 0));
});

// GET /api/v1/problems/:slug
router.get('/problems/:slug', validate(slugParam, 'params'), async (req, res) => {
  res.json(await problemService.getBySlug(req.valid.params.slug, req.user?.userId ?? 0));
});

// PUT /api/v1/me/problems/:slug/language
router.put('/me/problems/:slug/language', requireAuth, validate(slugParam, 'params'), validate(languageBody), async (req, res) => {
  res.json(await problemService.setPreferredLanguage(req.valid.params.slug, req.user.userId, req.valid.body.languageId));
});

export default router;
