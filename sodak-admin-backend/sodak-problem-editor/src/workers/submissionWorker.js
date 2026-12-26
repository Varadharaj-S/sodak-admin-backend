import crypto from 'node:crypto';
import os from 'node:os';
import { env } from '../config/env.js';
import { query, withTransaction } from '../config/db.js';
import { logger } from '../config/logger.js';
import { judgeDuration, leaseEvents, queueWait } from '../config/metrics.js';
import { eventBus } from '../events/eventBus.js';
import { getExecutor } from '../execution/executionFactory.js';
import { PlatformMetadataFactory } from '../metadata/platformMetadataFactory.js';
import { buildOutcome, evaluate, maxAttempts, retryDelaySeconds } from '../modules/submissions/judge.js';
import { submissionRepository as repo } from '../modules/submissions/repository.js';
import { problemRepository } from '../modules/problems/repository.js';
import { contestRepository } from '../modules/contests/repository.js';

class LeaseLostError extends Error {}
const SELF_FENCE_FRACTION = 0.6; // give up when no heartbeat has succeeded for this share of the lease

// Database-backed job queue with leases. A worker owns a PROCESSING job only while it keeps renewing the lease
// (heartbeat). If a worker dies, its lease expires and the job goes back to the queue. If a worker is merely slow,
// it keeps its lease, so the job is not handed to a second worker. Saving a result is fenced: only the current lease
// owner may do it, so a duplicate run can never overwrite results or standings.
export class SubmissionWorker {
  id = `${os.hostname()}-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
  active = 0;
  running = false;
  pumping = false;

  start() {
    this.running = true;
    this.onQueued = () => this.#pump();
    eventBus.on('submission.queued', this.onQueued);
    this.poll = setInterval(() => this.#pump(), env.workerPollMs); // also picks up retries and jobs queued by other servers
    this.reaper = setInterval(() => this.#reap(), Math.max(5000, (env.leaseSeconds * 1000) / 4));
    this.reaper.unref();
    this.#reap().then(() => this.#pump());
    logger.info({ workerId: this.id, concurrency: env.workerConcurrency, leaseSeconds: env.leaseSeconds }, 'submission worker started');
  }

  async stop(graceMs = 20_000) {
    this.running = false;
    clearInterval(this.poll); clearInterval(this.reaper);
    if (this.onQueued) eventBus.off('submission.queued', this.onQueued);
    const end = Date.now() + graceMs;
    while (this.active > 0 && Date.now() < end) await new Promise((r) => setTimeout(r, 100));
    // Anything still running is handed straight back to the queue instead of waiting for its lease to expire.
    const released = await repo.releaseAll(this.id).catch(() => 0);
    if (released) logger.warn({ released }, 'returned unfinished submissions to the queue');
  }

  async #reap() {
    try {
      const { failed, requeued } = await repo.reapExpired(maxAttempts());
      if (requeued.length) { leaseEvents.inc({ event: 'expired_requeued' }, requeued.length); logger.warn({ requeued: requeued.length }, 'requeued submissions whose worker stopped sending heartbeats'); }
      for (const f of failed) {
        leaseEvents.inc({ event: 'expired_failed' });
        logger.error({ submissionId: f.submission_id }, 'submission failed after repeated worker crashes');
        eventBus.emit('submission.completed', { submissionId: f.submission_id, candidateId: f.candidate_id, problemId: f.problem_id, verdict: 'INTERNAL_ERROR', score: 0 });
      }
    } catch (err) { logger.error({ err }, 'lease reaper failed'); }
  }

  async #pump() {
    // While Judge0 is down, jobs simply stay QUEUED (no attempts are used up) and resume when it is back.
    if (this.pumping || !this.running || !getExecutor().healthy) return;
    this.pumping = true;
    try {
      while (this.running && this.active < env.workerConcurrency) {
        const job = await repo.claimNext(this.id, env.leaseSeconds, env.contestPriorityBoostSeconds);
        if (!job) break;
        this.active++;
        this.#process(job)
          .catch((err) => logger.error({ err, submissionId: job.submission_id }, 'worker crashed on job'))
          .finally(() => { this.active--; this.#pump(); });
      }
    } catch (err) {
      logger.error({ err }, 'could not claim a submission');
    } finally {
      this.pumping = false;
    }
  }

  async #process(job) {
    const log = logger.child({ submissionId: job.submission_id, attempt: job.attempts, workerId: this.id });
    const started = performance.now();
    queueWait.observe(Math.max(0, (new Date(job.started_at) - new Date(job.submitted_at)) / 1000));

    // Keep the lease alive while judging, and STOP judging if we cannot keep it:
    //  - heartbeat says the job is not ours any more (lease expired and taken over)  -> cancel at once, save nothing
    //  - heartbeats keep failing (database unreachable) for 60% of the lease          -> we can no longer prove ownership,
    //    so cancel, and hand the job back (best effort). The reaper recovers it if even that fails.
    // Cancelling stops all polling and queueing for Judge0, so a lost job does not keep using Judge0 capacity.
    const abort = new AbortController();
    let leaseLost = false;
    let lastOk = Date.now();
    const leaseMs = env.leaseSeconds * 1000;
    const beat = setInterval(async () => {
      try {
        if (await repo.heartbeat(job.submission_id, this.id, env.leaseSeconds)) { lastOk = Date.now(); return; }
        leaseLost = true; leaseEvents.inc({ event: 'lost' });
        log.warn('lease lost: another worker owns this submission now, cancelling');
        abort.abort(new Error('lease lost'));
      } catch (err) {
        log.warn({ err: err.message, sinceLastOkMs: Date.now() - lastOk }, 'heartbeat failed');
        if (Date.now() - lastOk > leaseMs * SELF_FENCE_FRACTION && !abort.signal.aborted) {
          leaseEvents.inc({ event: 'self_fenced' });
          log.error('cannot confirm the lease any more, cancelling and giving the job back');
          abort.abort(new Error('heartbeat failing'));
        }
      }
    }, leaseMs / 3);
    beat.unref();

    try {
      const problem = await problemRepository.findById(job.problem_id);
      const language = PlatformMetadataFactory.getLanguage(job.language_id);
      const testcases = await problemRepository.allTestcases(job.problem_id);
      const ev = await evaluate(problem, language, job.source_code, testcases, { signal: abort.signal });
      if (leaseLost) return;
      const { fin, results } = buildOutcome(problem, ev);

      // The judge could not run the code (runner down, etc). Not the candidate's fault: try again later.
      if (fin.verdict === 'INTERNAL_ERROR' && job.attempts < maxAttempts()) {
        const delay = retryDelaySeconds(job.attempts);
        log.warn({ delay }, 'judge failed, retrying');
        await repo.requeue(job.submission_id, this.id, delay);
        return;
      }
      // Results, verdict and (for contests) the standing are saved together or not at all, and only by the lease owner.
      await withTransaction(async (q) => {
        if (!(await repo.lockForFinish(q, job.submission_id, this.id))) throw new LeaseLostError();
        if (job.contest_id) await contestRepository.lockRegistration(q, job.contest_id, job.candidate_id);
        if (results.length) await repo.insertResults(q, job.submission_id, job.problem_id, results);
        await repo.finish(q, job.submission_id, fin);
        if (job.contest_id && fin.executionStatus === 'COMPLETED') await contestRepository.recomputeStanding(q, job.contest_id, job.candidate_id);
      });
      judgeDuration.observe({ verdict: fin.verdict }, (performance.now() - started) / 1000);
      eventBus.emit('submission.completed', { submissionId: job.submission_id, candidateId: job.candidate_id, problemId: job.problem_id, verdict: fin.verdict, score: fin.score });
    } catch (err) {
      if (abort.signal.aborted) { // cancelled by our own heartbeat logic
        // Still ours (heartbeats failed, but nobody took it)? Give it back after a short pause, unless it already used all its attempts:
        // then it stays PROCESSING and the reaper fails it once the lease expires. The requeue is fenced, so it is harmless if we lost it.
        if (!leaseLost && job.attempts < maxAttempts()) await repo.requeue(job.submission_id, this.id, Math.min(retryDelaySeconds(job.attempts), 5)).catch(() => {});
        return;
      }
      if (err instanceof LeaseLostError) { leaseEvents.inc({ event: 'fenced' }); log.warn('discarded result: this worker no longer owns the submission'); return; }
      log.error({ err }, 'judging failed');
      if (leaseLost) return;
      if (job.attempts < maxAttempts()) {
        await repo.requeue(job.submission_id, this.id, retryDelaySeconds(job.attempts));
      } else {
        const done = await withTransaction(async (q) => {
          if (!(await repo.lockForFinish(q, job.submission_id, this.id))) return false;
          await repo.finish(q, job.submission_id, { executionStatus: 'FAILED', verdict: 'INTERNAL_ERROR', score: 0, timeMs: null, memoryKb: null });
          return true;
        });
        if (done) eventBus.emit('submission.completed', { submissionId: job.submission_id, candidateId: job.candidate_id, problemId: job.problem_id, verdict: 'INTERNAL_ERROR', score: 0 });
      }
    } finally {
      clearInterval(beat);
    }
  }
}

export async function purgeExpiredTokens() {
  const { rowCount } = await query(`DELETE FROM refresh_tokens WHERE expires_at < NOW() - INTERVAL '1 day' OR revoked_at < NOW() - INTERVAL '30 days'`);
  if (rowCount) logger.info({ purged: rowCount }, 'purged old refresh tokens');
}
