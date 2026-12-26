import { env } from '../../config/env.js';
import { backpressureRejected } from '../../config/metrics.js';
import { eventBus } from '../../events/eventBus.js';
import { runAdmission } from '../../execution/admission.js';
import { getExecutor } from '../../execution/executionFactory.js';
import { chain, codeValid, customInputValid, languageAllowed, problemAvailable, verifiedRun } from '../../validators/submissionChain.js';
import { AppError, conflict, forbidden, notFound, tooMany, unavailable } from '../../utils/errors.js';
import { KeysetIterator } from '../../utils/keysetIterator.js';
import { contestRepository } from '../contests/repository.js';
import { stateOf } from '../contests/contestState.js';
import { problemRepository } from '../problems/repository.js';
import { evaluate } from './judge.js';
import { submissionRepository as repo } from './repository.js';

const runChain = chain(problemAvailable, languageAllowed, codeValid, customInputValid);
const submitChain = chain(problemAvailable, languageAllowed, codeValid, verifiedRun);
const TERMINAL = new Set(['COMPLETED', 'FAILED']);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const statusUrl = (id) => `/api/v1/submissions/${id}`;

function toView(sub, rows) {
  const done = TERMINAL.has(sub.execution_status);
  return {
    submissionId: sub.submission_id,
    contestId: sub.contest_id ?? null,
    problemSlug: sub.slug,
    problemTitle: sub.title,
    maxScore: sub.max_score,
    language: { languageId: sub.language_id, name: sub.language_name, version: sub.version },
    executionStatus: sub.execution_status, // QUEUED -> PROCESSING -> COMPLETED | FAILED
    verdict: sub.verdict,
    score: sub.score_num ?? sub.score,
    executionTimeMs: sub.execution_time_ms,
    memoryUsedKb: sub.memory_used_kb,
    compileOutput: sub.compile_output,
    submittedAt: sub.submitted_at,
    sourceCode: sub.source_code,
    results: done ? rows.map((r, i) => (r.is_hidden
      ? { testcaseId: r.testcase_id, order: i + 1, hidden: true, status: r.status, timeMs: r.execution_time_ms }
      : { testcaseId: r.testcase_id, order: i + 1, hidden: false, status: r.status, timeMs: r.execution_time_ms,
          input: r.input_data, expectedOutput: r.expected_output, actualOutput: r.actual_output, stderr: r.error_message })) : [],
  };
}

const RUN_PRIORITY = { priority: 1, maxWaitMs: env.runQueueTimeoutMs }; // interactive runs wait behind official submissions

// The database refused a contest submission (deadline passed, or the candidate finished). Say which.
async function contestClosedError(user, contestId) {
  const [contest, reg] = await Promise.all([contestRepository.findById(contestId), contestRepository.findRegistration(contestId, user.userId)]);
  if (reg?.finished_at) return conflict('CONTEST_FINISHED', 'You finished this contest, so you can no longer submit code.');
  if (contest && stateOf(contest, contest.db_now).name === 'SCHEDULED') return conflict('CONTEST_NOT_STARTED', 'The contest has not started yet.');
  return conflict('CONTEST_NOT_RUNNING', 'The contest ended before your submission could be accepted.');
}

function replay(prior, problemId, sourceHash) {
  if (prior.problem_id !== problemId || prior.source_hash !== sourceHash) {
    throw new AppError(422, 'IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was already used for a different submission.');
  }
  return { submissionId: prior.submission_id, executionStatus: 'QUEUED', statusUrl: statusUrl(prior.submission_id), replayed: true };
}

async function runInner(user, slug, { languageId, sourceCode, customInput }, contest) {
    const ctx = await runChain({ user, slug, languageId, sourceCode, customInput, problem: contest?.problem, contestId: contest?.contestId ?? null });
    const { problem, language, sourceHash } = ctx;
    const base = { candidateId: user.userId, problemId: problem.problem_id, languageId: language.languageId, sourceCode, sourceHash, contestId: contest?.contestId ?? null };

    if (customInput != null) {
      const ev = await evaluate(problem, language, sourceCode, [{ input_data: customInput, expected_output: '', marks: 0 }], RUN_PRIORITY);
      const c = ev.cases[0];
      const failed = !ev.compileError && c.status === 'INTERNAL_ERROR';
      const runId = await repo.insertRun({ ...base, customInput, executionStatus: failed ? 'FAILED' : 'COMPLETED', passedAllSamples: false,
        stdout: c?.stdout, stderr: ev.compileError ?? c?.stderr });
      return {
        runId, mode: 'CUSTOM', executionStatus: failed ? 'FAILED' : 'COMPLETED', passedAllSamples: false,
        compileError: ev.compileError ?? null,
        custom: c ? { status: c.status === 'PASSED' || c.status === 'WRONG_ANSWER' ? 'OK' : c.status, stdout: c.stdout, stderr: c.stderr, timeMs: c.timeMs } : null,
      };
    }

    const samples = await problemRepository.samplesOf(problem.problem_id);
    const ev = await evaluate(problem, language, sourceCode, samples.map((s) => ({ ...s, marks: 0 })), RUN_PRIORITY);
    const passedAll = !ev.compileError && ev.cases.length > 0 && ev.cases.every((c) => c.status === 'PASSED');
    const failed = ev.cases.some((c) => c.status === 'INTERNAL_ERROR');
    const executionStatus = failed ? 'FAILED' : 'COMPLETED';
    const runId = await repo.insertRun({ ...base, executionStatus, passedAllSamples: passedAll, stderr: ev.compileError ?? ev.cases.find((c) => c.stderr)?.stderr });
    return {
      runId, mode: 'SAMPLES', executionStatus, passedAllSamples: passedAll, compileError: ev.compileError ?? null,
      results: ev.cases.map((c) => ({
        testcaseId: c.tc.testcase_id, input: c.tc.input_data, expectedOutput: c.tc.expected_output,
        actualOutput: c.stdout, stderr: c.stderr, status: c.status, passed: c.status === 'PASSED', timeMs: c.timeMs,
      })),
    };
  }

export const submissionService = {
  // Sample run: small and interactive, so it runs inside the request, but only if there is execution capacity.
  // contest = { contestId, problem } when called from a contest (already authorised and window-checked by the contest service).
  async run(user, slug, body, contest = null) {
    if (!getExecutor().healthy) throw unavailable('The code runner (Judge0) is not reachable right now. Try again shortly.', 10);
    const release = await runAdmission.acquire(user.userId); // per-process check is synchronous, then one atomic Redis step: neither can be overshot by simultaneous requests
    try {
      return await runInner(user, slug, body, contest);
    } finally {
      release();
    }
  },

  // Official submit: validate, save as QUEUED, answer immediately. A worker judges it in the background.
  async submit(user, slug, { languageId, sourceCode, verifiedRunId }, idempotencyKey, contest = null) {
    const ctx = await submitChain({ user, slug, languageId, sourceCode, verifiedRunId, problem: contest?.problem, contestId: contest?.contestId ?? null });
    const { problem, language, sourceHash } = ctx;

    // Backpressure: when judging cannot keep up, refuse early and cheaply (503 + Retry-After) instead of letting the queue grow
    // without bound. Contest submissions are shed last: practice submits stop at QUEUE_SHED_PRACTICE_DEPTH, everything at QUEUE_MAX_DEPTH.
    // A retry of an already accepted submission (same Idempotency-Key) is never refused: enqueueAtomic answers it from the database.
    const depth = await repo.queueDepthCached();
    const limit = contest ? env.queueMaxDepth : env.queueShedPracticeDepth;
    if (depth >= limit && !(idempotencyKey && await repo.findByIdempotencyKey(user.userId, idempotencyKey))) {
      backpressureRejected.inc({ kind: contest ? 'contest' : 'practice' });
      throw unavailable('Judging is very busy right now. Your code was not submitted. Please retry shortly.', Math.min(60, 5 + Math.floor((depth - limit) / 100)));
    }

    const out = await repo.enqueueAtomic(
      { problemId: problem.problem_id, candidateId: user.userId, languageId: language.languageId, verifiedRunId, sourceCode, sourceHash, idempotencyKey, contestId: contest?.contestId ?? null },
      { maxPending: env.maxPendingPerUser },
    );
    if (out.prior) return replay(out.prior, problem.problem_id, sourceHash);
    if (out.reject === 'TOO_MANY_PENDING') throw tooMany('TOO_MANY_PENDING', `You already have ${env.maxPendingPerUser} submissions waiting. Wait for one to finish.`, 5);
    if (out.reject === 'CONTEST_CLOSED') throw await contestClosedError(user, contest.contestId);
    const id = out.id;
    repo.noteEnqueued();
    eventBus.emit('submission.queued', { submissionId: id });
    return { submissionId: id, executionStatus: 'QUEUED', statusUrl: statusUrl(id), replayed: false };
  },

  async listForProblem(user, slug, { cursor, limit }) {
    const problem = await problemRepository.findVisibleBySlug(slug, user.userId);
    if (!problem) throw notFound('Problem not found');
    const it = new KeysetIterator((after, size) => repo.listForProblem(user.userId, problem.problem_id, after, size), {
      cursorOf: (r) => r.submission_id, pageSize: limit, cursor,
    });
    const page = await it.page(limit);
    return {
      items: page.items.map((r) => ({
        submissionId: r.submission_id, verdict: r.verdict, score: r.score, executionTimeMs: r.execution_time_ms,
        executionStatus: r.execution_status, language: `${r.language_name} ${r.version}`, submittedAt: r.submitted_at,
      })),
      nextCursor: page.nextCursor,
    };
  },

  // waitSeconds > 0 turns this into a long poll: it answers as soon as judging finishes, or after the timeout.
  async get(user, submissionId, waitSeconds = 0) {
    const deadline = Date.now() + waitSeconds * 1000;
    let wake;
    const onDone = (e) => { if (e.submissionId === submissionId) wake?.(); };
    if (waitSeconds > 0) eventBus.on('submission.completed', onDone);
    try {
      for (;;) {
        const sub = await repo.findById(submissionId);
        if (!sub) throw notFound('Submission not found');
        if (sub.candidate_id !== user.userId) throw forbidden('This submission belongs to another user');
        if (TERMINAL.has(sub.execution_status) || Date.now() >= deadline) return toView(sub, TERMINAL.has(sub.execution_status) ? await repo.resultsOf(submissionId) : []);
        // wake on the completion event, or re-check every 1.5 s (covers completions handled by another server instance)
        await Promise.race([new Promise((r) => { wake = r; }), sleep(Math.min(1500, deadline - Date.now()))]);
      }
    } finally {
      eventBus.off('submission.completed', onDone);
    }
  },
};
