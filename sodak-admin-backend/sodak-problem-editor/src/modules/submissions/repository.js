import { query, withTransaction } from '../../config/db.js';
import { candidateLockKey, LOCK_SQL } from '../../utils/locks.js';

const COLS_PER_RESULT = 8;

export const submissionRepository = {
  async insertRun(r) {
    const { rows } = await query(
      `INSERT INTO submission_runs (candidate_id, problem_id, language_id, source_code, source_hash, custom_input,
                                    execution_status, passed_all_samples, stdout, stderr, contest_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING run_id`,
      [r.candidateId, r.problemId, r.languageId, r.sourceCode, r.sourceHash, r.customInput ?? null,
        r.executionStatus, r.passedAllSamples, r.stdout ?? null, r.stderr ?? null, r.contestId ?? null],
    );
    return rows[0].run_id;
  },

  // Enqueue, atomically. Inside ONE transaction, serialised per candidate by an advisory lock, we check
  //   1. the Idempotency-Key (a retry returns the original submission),
  //   2. the contest deadline, using the database clock at the moment of acceptance (contest submissions),
  //   3. the pending-submissions limit,
  // and then insert. Two simultaneous requests can therefore never both slip past the limit or the deadline.
  // Returns { id } | { prior } | { reject: 'CONTEST_CLOSED' | 'TOO_MANY_PENDING' }.
  async enqueueAtomic(s, { maxPending }) {
    return withTransaction(async (q) => {
      await q(LOCK_SQL, [candidateLockKey(s.candidateId)]);
      if (s.idempotencyKey) {
        const prior = await q('SELECT submission_id, problem_id, source_hash FROM submissions WHERE candidate_id = $1 AND idempotency_key = $2', [s.candidateId, s.idempotencyKey]);
        if (prior.rows[0]) return { prior: prior.rows[0] };
      }
      const pending = await q(`SELECT COUNT(*)::int AS n FROM submissions WHERE candidate_id = $1 AND execution_status IN ('QUEUED','PROCESSING')`, [s.candidateId]);
      if (pending.rows[0].n >= maxPending) return { reject: 'TOO_MANY_PENDING' };

      const cols = '(problem_id, candidate_id, language_id, verified_run_id, source_code, source_hash, execution_status, idempotency_key, contest_id, submitted_at)';
      const vals = [s.problemId, s.candidateId, s.languageId, s.verifiedRunId, s.sourceCode, s.sourceHash, s.idempotencyKey ?? null];
      if (s.contestId == null) {
        const r = await q(`INSERT INTO submissions ${cols} VALUES ($1,$2,$3,$4,$5,$6,'QUEUED',$7,NULL,clock_timestamp()) RETURNING submission_id`, vals);
        return { id: r.rows[0].submission_id };
      }
      // The deadline check and the stored submitted_at use the same clock reading, so an accepted submission always counts.
      const r = await q(
        `WITH t AS (SELECT clock_timestamp() AS now)
         INSERT INTO submissions ${cols}
         SELECT $1,$2,$3,$4,$5,$6,'QUEUED',$7,$8, t.now
           FROM t
          WHERE EXISTS (SELECT 1 FROM contests c JOIN contest_registrations r ON r.contest_id = c.contest_id
                         WHERE c.contest_id = $8 AND r.candidate_id = $2 AND r.status = 'REGISTERED' AND r.finished_at IS NULL
                           AND c.status IN ('SCHEDULED','RUNNING') AND t.now >= c.start_time AND t.now <= c.end_time)
         RETURNING submission_id`,
        [...vals, s.contestId],
      );
      return r.rows[0] ? { id: r.rows[0].submission_id } : { reject: 'CONTEST_CLOSED' };
    });
  },

  async findByIdempotencyKey(candidateId, key) {
    const { rows } = await query('SELECT submission_id, problem_id, source_hash FROM submissions WHERE candidate_id = $1 AND idempotency_key = $2', [candidateId, key]);
    return rows[0];
  },

  async countPending(candidateId) {
    const { rows } = await query(`SELECT COUNT(*)::int AS n FROM submissions WHERE candidate_id = $1 AND execution_status IN ('QUEUED','PROCESSING')`, [candidateId]);
    return rows[0].n;
  },

  // A worker claims the next ready job and takes a lease on it. SKIP LOCKED lets many workers pull without blocking.
  // Fair scheduling: a contest job is ordered as if it had been submitted `boost` seconds earlier, so contests go first,
  // but a practice job that has already waited longer than that is served before newer contest jobs (nobody starves).
  async claimNext(workerId, leaseSeconds, boostSeconds) {
    const { rows } = await query(
      `UPDATE submissions SET execution_status = 'PROCESSING', started_at = NOW(), attempts = attempts + 1,
              locked_by = $1, heartbeat_at = NOW(), lease_expires_at = NOW() + make_interval(secs => $2::int)
        WHERE submission_id = (
          SELECT submission_id FROM submissions
           WHERE execution_status = 'QUEUED' AND (retry_at IS NULL OR retry_at <= NOW())
           ORDER BY submitted_at - CASE WHEN contest_id IS NOT NULL THEN make_interval(secs => $3::int) ELSE INTERVAL '0' END, submission_id
           FOR UPDATE SKIP LOCKED LIMIT 1)
        RETURNING submission_id, problem_id, candidate_id, language_id, contest_id, source_code, attempts, submitted_at, started_at`,
      [workerId, leaseSeconds, boostSeconds],
    );
    return rows[0];
  },

  // Renews the lease. false = the lease was lost (the job was taken over), so this worker must stop and save nothing.
  async heartbeat(id, workerId, leaseSeconds) {
    const { rowCount } = await query(
      `UPDATE submissions SET heartbeat_at = NOW(), lease_expires_at = NOW() + make_interval(secs => $3::int)
        WHERE submission_id = $1 AND locked_by = $2 AND execution_status = 'PROCESSING'`,
      [id, workerId, leaseSeconds],
    );
    return rowCount > 0;
  },

  // Fencing: only the current lease owner may save results. Locks the row for the rest of the transaction.
  async lockForFinish(q, id, workerId) {
    const { rowCount } = await q(
      `SELECT 1 FROM submissions WHERE submission_id = $1 AND locked_by = $2 AND execution_status = 'PROCESSING' FOR UPDATE`,
      [id, workerId],
    );
    return rowCount > 0;
  },

  async requeue(id, workerId, delaySeconds) {
    await query(
      `UPDATE submissions SET execution_status = 'QUEUED', locked_by = NULL, lease_expires_at = NULL, retry_at = NOW() + make_interval(secs => $3::int)
        WHERE submission_id = $1 AND locked_by = $2 AND execution_status = 'PROCESSING'`,
      [id, workerId, delaySeconds],
    );
  },

  // Crash recovery. Only jobs whose lease has really expired (no heartbeat) are touched. A job that keeps killing its
  // worker is failed after maxAttempts instead of being retried forever.
  async reapExpired(maxAttempts) {
    const failed = await query(
      `UPDATE submissions SET execution_status = 'FAILED', verdict = 'INTERNAL_ERROR', score = 0, completed_at = NOW(), locked_by = NULL, lease_expires_at = NULL
        WHERE execution_status = 'PROCESSING' AND lease_expires_at < NOW() AND attempts >= $1
        RETURNING submission_id, candidate_id, problem_id, contest_id`,
      [maxAttempts],
    );
    const requeued = await query(
      `UPDATE submissions SET execution_status = 'QUEUED', locked_by = NULL, lease_expires_at = NULL, retry_at = NULL
        WHERE execution_status = 'PROCESSING' AND lease_expires_at < NOW() AND attempts < $1
        RETURNING submission_id`,
      [maxAttempts],
    );
    return { failed: failed.rows, requeued: requeued.rows.map((r) => r.submission_id) };
  },

  // Graceful shutdown: hand unfinished jobs back immediately (and do not count this as a failed attempt).
  async releaseAll(workerId) {
    const { rowCount } = await query(
      `UPDATE submissions SET execution_status = 'QUEUED', locked_by = NULL, lease_expires_at = NULL, attempts = GREATEST(attempts - 1, 0)
        WHERE locked_by = $1 AND execution_status = 'PROCESSING'`,
      [workerId],
    );
    return rowCount;
  },

  async queueDepth() {
    const { rows } = await query(`SELECT COUNT(*)::int AS n FROM submissions WHERE execution_status = 'QUEUED'`);
    return rows[0].n;
  },

  // Backpressure check on the hot path: at most one COUNT per process per `ttlMs`, however many submits arrive.
  // On a database error the last known value is used, so a failing count can never block or admit a flood by itself.
  async queueDepthCached(ttlMs = 1000) {
    const now = Date.now();
    if (this._depth && now - this._depth.at < ttlMs) return this._depth.value;
    if (!this._depthLoad) {
      this._depthLoad = this.queueDepth()
        .then((value) => { this._depth = { value, at: Date.now() }; return value; })
        .catch(() => this._depth?.value ?? 0)
        .finally(() => { this._depthLoad = null; });
    }
    return this._depthLoad;
  },

  // Called after a submission was accepted so the cached depth never lags behind this process's own enqueues.
  noteEnqueued() { if (this._depth) this._depth.value++; },

  // Everything the capacity dashboards and alerts need, in one round trip.
  async queueStats() {
    const { rows } = await query(
      `SELECT COUNT(*) FILTER (WHERE execution_status = 'QUEUED')::int AS queued,
              COUNT(*) FILTER (WHERE execution_status = 'PROCESSING')::int AS processing,
              COALESCE(EXTRACT(EPOCH FROM (clock_timestamp() - MIN(submitted_at) FILTER (WHERE execution_status = 'QUEUED' AND (retry_at IS NULL OR retry_at <= clock_timestamp())))), 0)::float8 AS oldest_age
         FROM submissions WHERE execution_status IN ('QUEUED', 'PROCESSING')`,
    );
    return { queued: rows[0].queued, processing: rows[0].processing, oldestAgeSeconds: rows[0].oldest_age };
  },

  // One multi-row INSERT for all testcase results (1 round trip instead of one per testcase).
  async insertResults(q, submissionId, problemId, results) {
    for (let i = 0; i < results.length; i += 500) {
      const chunk = results.slice(i, i + 500);
      const params = [];
      const values = chunk.map((r, j) => {
        const b = j * COLS_PER_RESULT;
        params.push(submissionId, problemId, r.testcaseId, r.status, r.timeMs, r.memoryKb, r.actualOutput, r.errorMessage);
        return `($${b + 1},$${b + 2},$${b + 3},$${b + 4},$${b + 5},$${b + 6},$${b + 7},$${b + 8})`;
      });
      await q(
        `INSERT INTO submission_testcase_results (submission_id, problem_id, testcase_id, status, execution_time_ms, memory_used_kb, actual_output, error_message)
         VALUES ${values.join(',')}
         ON CONFLICT (submission_id, testcase_id) DO NOTHING`,
        params,
      );
    }
  },

  async finish(q, id, f) {
    await q(
      `UPDATE submissions SET execution_status = $2, verdict = $3, score = $4, execution_time_ms = $5,
              memory_used_kb = $6, compile_output = $7, completed_at = NOW(), locked_by = NULL, lease_expires_at = NULL WHERE submission_id = $1`,
      [id, f.executionStatus, f.verdict, f.score, f.timeMs, f.memoryKb, f.compileOutput ?? null],
    );
  },

  // Keyset pagination: newest first, resume after the last id seen.
  async listForProblem(candidateId, problemId, cursor, limit) {
    const { rows } = await query(
      `SELECT s.submission_id, s.verdict, s.score::float8 AS score, s.execution_time_ms, s.submitted_at,
              s.execution_status, l.language_name, l.version
         FROM submissions s JOIN languages l ON l.language_id = s.language_id
        WHERE s.candidate_id = $1 AND s.problem_id = $2 AND s.contest_id IS NULL AND ($3::bigint IS NULL OR s.submission_id < $3)
        ORDER BY s.submission_id DESC LIMIT $4`,
      [candidateId, problemId, cursor, limit],
    );
    return rows;
  },

  async findById(id) {
    const { rows } = await query(
      `SELECT s.*, s.score::float8 AS score_num, l.language_name, l.version, p.slug, p.title, p.max_score
         FROM submissions s JOIN languages l ON l.language_id = s.language_id JOIN problems p ON p.problem_id = s.problem_id
        WHERE s.submission_id = $1`,
      [id],
    );
    return rows[0];
  },

  async resultsOf(submissionId) {
    const { rows } = await query(
      `SELECT r.testcase_id, r.status, r.execution_time_ms, r.actual_output, r.error_message,
              t.is_hidden, t.input_data, t.expected_output, t.execution_order
         FROM submission_testcase_results r JOIN testcases t ON t.testcase_id = r.testcase_id
        WHERE r.submission_id = $1 ORDER BY t.execution_order`,
      [submissionId],
    );
    return rows;
  },
};
