import { Router } from 'express';
import { z } from 'zod';
import { query } from '../../config/db.js';
import { PlatformMetadataFactory } from '../../metadata/platformMetadataFactory.js';
import { validate } from '../../middleware/validate.js';
import { notFound } from '../../utils/errors.js';
import { TtlCache } from '../../utils/ttlCache.js';
import { problemService } from '../problems/service.js';

const router = Router();
const cache = new TtlCache({ ttlMs: 60_000 });
// Lookups rarely change: let browsers and proxies reuse them for a minute (Express adds an ETag, so revalidation is a cheap 304).
const publicCache = (_req, res, next) => { res.set('Cache-Control', 'public, max-age=60'); next(); };
router.use(['/languages', '/tags', '/companies'], publicCache);
const publicVisible = `p.status = 'PUBLISHED' AND p.visibility = 'PUBLIC'`;

// GET /api/v1/languages  (from the shared Flyweight metadata, no DB hit)
router.get('/languages', (_req, res) => {
  res.json({ items: PlatformMetadataFactory.activeLanguages().map(({ languageId, name, version }) => ({ languageId, name, version })) });
});

// GET /api/v1/tags
router.get('/tags', async (_req, res) => {
  const { rows } = await cache.wrap('tags', () => query(
    `SELECT t.tag_id, t.tag_name, COUNT(p.problem_id)::int AS problem_count
       FROM tags t LEFT JOIN problem_tags pt ON pt.tag_id = t.tag_id
       LEFT JOIN problems p ON p.problem_id = pt.problem_id AND ${publicVisible}
      GROUP BY t.tag_id, t.tag_name ORDER BY t.tag_name`,
  ));
  res.json({ items: rows.map((r) => ({ tagId: r.tag_id, name: r.tag_name, problemCount: r.problem_count })) });
});

// GET /api/v1/companies
router.get('/companies', async (_req, res) => {
  const { rows } = await cache.wrap('companies', () => query(
    `SELECT c.company_id, c.company_name, c.slug, COUNT(p.problem_id)::int AS problem_count
       FROM companies c LEFT JOIN problem_companies pc ON pc.company_id = c.company_id
       LEFT JOIN problems p ON p.problem_id = pc.problem_id AND ${publicVisible}
      WHERE c.status = 'ACTIVE' GROUP BY c.company_id, c.company_name, c.slug ORDER BY c.company_name`,
  ));
  res.json({ items: rows.map((r) => ({ companyId: r.company_id, name: r.company_name, slug: r.slug, problemCount: r.problem_count })) });
});

// GET /api/v1/companies/:slug/problems
const listQuery = z.object({
  difficulty: z.enum(['EASY', 'MEDIUM', 'HARD']).optional(),
  cursor: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});
router.get('/companies/:slug/problems', validate(listQuery, 'query'), async (req, res) => {
  const known = await cache.wrap(`company:${req.params.slug}`, async () => (await query(`SELECT 1 FROM companies WHERE slug = $1 AND status = 'ACTIVE'`, [req.params.slug])).rowCount > 0);
  if (!known) throw notFound('Company not found');
  res.json(await problemService.list({ ...req.valid.query, company: req.params.slug }, req.user?.userId ?? 0));
});

export default router;
