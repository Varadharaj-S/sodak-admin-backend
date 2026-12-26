import { query } from '../config/db.js';
import { PlatformMetadataFactory } from '../metadata/platformMetadataFactory.js';
import { problemRepository } from '../modules/problems/repository.js';
import { badRequest, conflict, notFound } from '../utils/errors.js';
import { sha256 } from '../utils/hash.js';

// Chain of Responsibility: each handler checks one rule and enriches ctx, or throws.
export const chain = (...handlers) => async (ctx) => {
  for (const handler of handlers) await handler(ctx);
  return ctx;
};

export const problemAvailable = async (ctx) => {
  if (ctx.problem) return; // contest flows load the problem themselves (membership in the contest authorises it)
  const problem = await problemRepository.findVisibleBySlug(ctx.slug, ctx.user.userId);
  if (!problem) throw notFound('Problem not found');
  ctx.problem = problem;
};

export const languageAllowed = async (ctx) => {
  const language = PlatformMetadataFactory.getLanguage(ctx.languageId);
  if (!language || !language.isActive) throw badRequest('LANGUAGE_NOT_SUPPORTED', 'This language is not available');
  const allowed = await problemRepository.isLanguageAllowed(ctx.problem.problem_id, language.languageId);
  if (!allowed) throw badRequest('LANGUAGE_NOT_ALLOWED', 'This language is not allowed for this problem');
  ctx.language = language;
};

export const codeValid = async (ctx) => {
  if (typeof ctx.sourceCode !== 'string' || !ctx.sourceCode.trim()) throw badRequest('EMPTY_CODE', 'Write some code first');
  if (Buffer.byteLength(ctx.sourceCode) > 64 * 1024) throw badRequest('CODE_TOO_LARGE', 'Code is larger than 64 KB');
  ctx.sourceHash = sha256(ctx.sourceCode);
};

export const customInputValid = async (ctx) => {
  if (ctx.customInput != null && Buffer.byteLength(ctx.customInput) > 10 * 1024) {
    throw badRequest('INPUT_TOO_LARGE', 'Custom input is larger than 10 KB');
  }
};

// Submit gate (GAP-07): the code must match a run that passed every sample testcase, made in the same context
// (a practice run cannot unlock a contest submission, and a run from one contest cannot unlock another).
export const verifiedRun = async (ctx) => {
  const { rows } = await query(
    `SELECT run_id FROM submission_runs
      WHERE run_id = $1 AND candidate_id = $2 AND problem_id = $3 AND language_id = $4
        AND source_hash = $5 AND passed_all_samples = TRUE AND contest_id IS NOT DISTINCT FROM $6::bigint`,
    [ctx.verifiedRunId, ctx.user.userId, ctx.problem.problem_id, ctx.language.languageId, ctx.sourceHash, ctx.contestId ?? null],
  );
  if (!rows.length) {
    throw conflict('RUN_REQUIRED', 'Run this exact code and pass all sample testcases before submitting.');
  }
};
