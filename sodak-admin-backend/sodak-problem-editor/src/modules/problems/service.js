import { PlatformMetadataFactory } from '../../metadata/platformMetadataFactory.js';
import { KeysetIterator } from '../../utils/keysetIterator.js';
import { TtlCache } from '../../utils/ttlCache.js';
import { badRequest, notFound } from '../../utils/errors.js';
import { problemRepository as repo } from './repository.js';
import { ProblemSpec } from './problemSpec.js';

// Short-lived caches. Problem content only changes through author tools, which should call problemCache.clear().
export const problemCache = new TtlCache({ ttlMs: 30_000, max: 500 });
const countCache = new TtlCache({ ttlMs: 15_000, max: 500 });

export const problemService = {
  // Every catalog list goes through the keyset iterator: hasNext()/next() over lazily fetched pages.
  async list({ difficulty, tag, company, search, cursor, limit }, viewerId = 0) {
    const spec = new ProblemSpec(viewerId).difficulty(difficulty).tag(tag).company(company).search(search);
    const it = new KeysetIterator((after, size) => repo.findPage(spec, after ?? 0, size), {
      cursorOf: (p) => p.problemId, pageSize: limit, cursor,
    });
    const countKey = `${viewerId}|${difficulty ?? ''}|${tag ?? ''}|${company ?? ''}|${search ?? ''}`;
    const [page, total] = await Promise.all([it.page(limit), countCache.wrap(countKey, () => repo.count(spec))]);
    return { items: page.items, total, nextCursor: page.nextCursor };
  },

  async getBySlug(slug, viewerId = 0) {
    const p = await repo.findVisibleBySlug(slug, viewerId);
    if (!p) throw notFound('Problem not found');
    return this.detailOf(p, viewerId);
  },

  // Statement, samples and languages for an already-authorised problem row (practice and contest pages share this).
  async detailOf(p, viewerId = 0) {
    const [content, preferred] = await Promise.all([
      problemCache.wrap(`detail:${p.problem_id}`, async () => {
        const [tags, companies, languageIds, samples] = await Promise.all([
          repo.tagsOf(p.problem_id), repo.companiesOf(p.problem_id), repo.languageIdsOf(p.problem_id), repo.samplesOf(p.problem_id),
        ]);
        return { tags, companies, languageIds, samples };
      }),
      viewerId ? repo.preferredLanguage(viewerId, p.problem_id) : null,
    ]);
    const languages = content.languageIds.map((id) => PlatformMetadataFactory.getLanguage(id)).filter((l) => l?.isActive)
      .map((l) => ({ languageId: l.languageId, name: l.name, version: l.version }));
    return {
      problemId: p.problem_id, slug: p.slug, title: p.title, description: p.description, constraints: p.constraints,
      difficulty: p.difficulty, maxScore: p.max_score, timeLimitMs: p.time_limit_ms, memoryLimitMb: p.memory_limit_mb,
      tags: content.tags, companies: content.companies, languages, preferredLanguageId: preferred,
      samples: content.samples.map((s) => ({ testcaseId: s.testcase_id, input: s.input_data, expectedOutput: s.expected_output })),
    };
  },

  async setPreferredLanguage(slug, userId, languageId) {
    const p = await repo.findVisibleBySlug(slug, userId);
    if (!p) throw notFound('Problem not found');
    const lang = PlatformMetadataFactory.getLanguage(languageId);
    if (!lang?.isActive || !(await repo.isLanguageAllowed(p.problem_id, languageId))) {
      throw badRequest('LANGUAGE_NOT_ALLOWED', 'This language is not allowed for this problem');
    }
    await repo.savePreferredLanguage(userId, p.problem_id, languageId);
    return { languageId };
  },
};
