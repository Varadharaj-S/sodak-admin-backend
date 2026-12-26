import { query, withTransaction } from '../../config/db.js';
import { candidateLockKey, LOCK_SQL } from '../../utils/locks.js';
import { EFFECTIVE_STATUS_SQL } from './contestState.js';

// Penalty for each wrong attempt made before a problem is solved (ICPC style): 20 minutes.
export const WRONG_ATTEMPT_PENALTY_SECONDS = 1200;

const RANK_ORDER = 'st.total_score DESC, st.penalty_seconds ASC, st.last_accepted_at ASC NULLS LAST';

const toListItem = (r) => ({
  contestId: r.contest_id, name: r.contest_name, description: r.description, status: r.effective_status,
  registrationStart: r.registration_start, registrationEnd: r.registration_end, startTime: r.start_time, endTime: r.end_time,
  problemCount: r.problem_count, participantCount: r.participant_count, isRegistered: r.reg_status === 'REGISTERED', _cursor: `${r.start_key}_${r.contest_id}`,
});

export const contestRepository = {
  // The row plus the database clock, so every time rule uses one consistent "now".
  async findById(contestId) {
    const { rows } = await query('SELECT c.*, NOW() AS db_now FROM contests c WHERE c.contest_id = $1', [contestId]);
    return rows[0];
  },

  // Page first, then counts and the viewer's registration only for the returned rows.
  async findPage({ viewerId, status }, cursor, limit) {
    const params = [viewerId];
    let cursorSql = '';
    if (cursor) {
      const [key, id] = [cursor.slice(0, cursor.lastIndexOf('_')), cursor.slice(cursor.lastIndexOf('_') + 1)];
      params.push(key, Number(id));
      cursorSql = `AND (c.start_time, c.contest_id) < ($2::timestamptz, $3::bigint)`;
    }
    let statusSql = '';
    if (status) { params.push(status); statusSql = `AND (${EFFECTIVE_STATUS_SQL}) = $${params.length}`; }
    params.push(limit);
    const { rows } = await query(
      `WITH page AS (
         SELECT c.*, (${EFFECTIVE_STATUS_SQL}) AS effective_status,
                to_char(c.start_time AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS start_key
           FROM contests c
          WHERE c.status NOT IN ('DRAFT','CANCELLED')
            AND (c.is_public OR EXISTS (SELECT 1 FROM contest_registrations r WHERE r.contest_id = c.contest_id AND r.candidate_id = $1 AND r.status = 'REGISTERED'))
            ${cursorSql} ${statusSql}
          ORDER BY c.start_time DESC, c.contest_id DESC
          LIMIT $${params.length})
       SELECT page.*,
              (SELECT COUNT(*)::int FROM contest_problems cp WHERE cp.contest_id = page.contest_id) AS problem_count,
              (SELECT COUNT(*)::int FROM contest_registrations r WHERE r.contest_id = page.contest_id AND r.status = 'REGISTERED') AS participant_count,
              (SELECT r.status FROM contest_registrations r WHERE r.contest_id = page.contest_id AND r.candidate_id = $1) AS reg_status
         FROM page ORDER BY page.start_time DESC, page.contest_id DESC`,
      params,
    );
    return rows.map(toListItem);
  },

  async counts(contestId) {
    const { rows } = await query(
      `SELECT (SELECT COUNT(*)::int FROM contest_problems WHERE contest_id = $1) AS problem_count,
              (SELECT COUNT(*)::int FROM contest_registrations WHERE contest_id = $1 AND status = 'REGISTERED') AS participant_count`,
      [contestId],
    );
    return rows[0];
  },

  async findRegistration(contestId, candidateId) {
    const { rows } = await query('SELECT * FROM contest_registrations WHERE contest_id = $1 AND candidate_id = $2', [contestId, candidateId]);
    return rows[0];
  },

  // Register (or re-register after a cancellation). The registration window, the contest status and the
  // "already registered" rule are all checked INSIDE the insert, with the database clock, so a request that was valid when the
  // API looked at it but reaches the database after the deadline is still refused.
  // Returns { registration } or { reject: ALREADY_REGISTERED | REGISTRATION_NOT_OPEN | REGISTRATION_CLOSED | CONTEST_ENDED | NOT_AVAILABLE }.
  async register(contestId, candidateId) {
    return withTransaction(async (q) => {
      const { rows } = await q(
        `WITH t AS (SELECT clock_timestamp() AS now)
         INSERT INTO contest_registrations (contest_id, candidate_id, registered_at)
         SELECT c.contest_id, $2, t.now FROM contests c, t
          WHERE c.contest_id = $1 AND c.status IN ('SCHEDULED', 'RUNNING')
            AND t.now >= c.registration_start AND t.now <= c.registration_end AND t.now < c.end_time
         ON CONFLICT (contest_id, candidate_id)
         DO UPDATE SET status = 'REGISTERED', cancelled_at = NULL, registered_at = EXCLUDED.registered_at
           WHERE contest_registrations.status = 'CANCELLED'
         RETURNING registration_id, status, registered_at`,
        [contestId, candidateId],
      );
      if (rows[0]) {
        await q('INSERT INTO contest_standings (contest_id, candidate_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [contestId, candidateId]);
        return { registration: rows[0] };
      }
      // Refused: say why, using the same transaction so the answer matches what the database just decided.
      const reg = (await q('SELECT status FROM contest_registrations WHERE contest_id = $1 AND candidate_id = $2', [contestId, candidateId])).rows[0];
      if (reg?.status === 'REGISTERED') return { reject: 'ALREADY_REGISTERED' };
      const c = (await q('SELECT status, registration_start, end_time, clock_timestamp() AS now FROM contests WHERE contest_id = $1', [contestId])).rows[0];
      if (!c || c.status === 'DRAFT' || c.status === 'CANCELLED') return { reject: 'NOT_AVAILABLE' };
      if (c.status === 'COMPLETED' || new Date(c.now) >= new Date(c.end_time)) return { reject: 'CONTEST_ENDED' };
      return { reject: new Date(c.now) < new Date(c.registration_start) ? 'REGISTRATION_NOT_OPEN' : 'REGISTRATION_CLOSED' };
    });
  },

  // Cancelling is only allowed before the start; checked in the UPDATE itself. Returns { cancelledAt } | { reject: NOT_REGISTERED | CONTEST_STARTED }.
  async cancel(contestId, candidateId) {
    const { rows } = await query(
      `UPDATE contest_registrations r SET status = 'CANCELLED', cancelled_at = clock_timestamp()
         FROM contests c
        WHERE c.contest_id = r.contest_id AND r.contest_id = $1 AND r.candidate_id = $2 AND r.status = 'REGISTERED'
          AND c.status IN ('SCHEDULED', 'RUNNING') AND clock_timestamp() < c.start_time
        RETURNING r.cancelled_at`,
      [contestId, candidateId],
    );
    if (rows[0]) return { cancelledAt: rows[0].cancelled_at };
    const reg = await this.findRegistration(contestId, candidateId);
    return { reject: reg?.status === 'REGISTERED' ? 'CONTEST_STARTED' : 'NOT_REGISTERED' };
  },

  // Personal early exit. Takes the same per-candidate lock as Submit, so a Submit is either fully accepted BEFORE the finish
  // or sees the finish and is refused: they can never interleave. Never touches the contest or anyone else.
  // Returns { finishedAt } | { reject: NOT_REGISTERED | ALREADY_FINISHED | NOT_RUNNING }.
  async finish(contestId, candidateId) {
    return withTransaction(async (q) => {
      await q(LOCK_SQL, [candidateLockKey(candidateId)]);
      const { rows } = await q(
        `UPDATE contest_registrations r SET finished_at = clock_timestamp()
           FROM contests c
          WHERE c.contest_id = r.contest_id AND r.contest_id = $1 AND r.candidate_id = $2 AND r.status = 'REGISTERED' AND r.finished_at IS NULL
            AND c.status IN ('SCHEDULED', 'RUNNING') AND clock_timestamp() >= c.start_time AND clock_timestamp() < c.end_time
          RETURNING r.finished_at`,
        [contestId, candidateId],
      );
      if (rows[0]) return { finishedAt: rows[0].finished_at };
      const reg = (await q('SELECT status, finished_at FROM contest_registrations WHERE contest_id = $1 AND candidate_id = $2', [contestId, candidateId])).rows[0];
      if (!reg || reg.status !== 'REGISTERED') return { reject: 'NOT_REGISTERED' };
      return { reject: reg.finished_at ? 'ALREADY_FINISHED' : 'NOT_RUNNING' };
    });
  },

  async listProblems(contestId) {
    const { rows } = await query(
      `SELECT cp.problem_order, cp.points::float8 AS points, p.problem_id, p.slug, p.title, p.difficulty
         FROM contest_problems cp JOIN problems p ON p.problem_id = cp.problem_id
        WHERE cp.contest_id = $1 AND p.status = 'PUBLISHED' ORDER BY cp.problem_order`,
      [contestId],
    );
    return rows;
  },

  // Membership in the contest authorises access, so the problem's own visibility is not checked here.
  async findProblemInContest(contestId, slug) {
    const { rows } = await query(
      `SELECT p.*, cp.points::float8 AS contest_points, cp.problem_order
         FROM contest_problems cp JOIN problems p ON p.problem_id = cp.problem_id
        WHERE cp.contest_id = $1 AND p.slug = $2 AND p.status = 'PUBLISHED'`,
      [contestId, slug],
    );
    return rows[0];
  },

  // Per-problem state for one participant, from their contest submissions only.
  async myProblemStatus(contestId, candidateId) {
    const { rows } = await query(
      `SELECT cp.problem_order, cp.points::float8 AS points, p.problem_id, p.slug, p.title, p.max_score,
              COUNT(s.submission_id)::int AS attempts,
              COALESCE(MAX(s.score), 0)::float8 AS best_score,
              BOOL_OR(s.verdict = 'ACCEPTED') AS solved,
              MIN(s.submitted_at) FILTER (WHERE s.verdict = 'ACCEPTED') AS solved_at
         FROM contest_problems cp
         JOIN problems p ON p.problem_id = cp.problem_id
         LEFT JOIN submissions s ON s.contest_id = cp.contest_id AND s.problem_id = cp.problem_id AND s.candidate_id = $2
        WHERE cp.contest_id = $1
        GROUP BY cp.problem_order, cp.points, p.problem_id, p.slug, p.title, p.max_score
        ORDER BY cp.problem_order`,
      [contestId, candidateId],
    );
    return rows;
  },

  async standingOf(contestId, candidateId) {
    const { rows } = await query(
      'SELECT total_score::float8 AS total_score, solved_count, penalty_seconds, last_accepted_at FROM contest_standings WHERE contest_id = $1 AND candidate_id = $2',
      [contestId, candidateId],
    );
    return rows[0];
  },

  // Leaderboard page by position. RANK() gives ties the same rank; ROW_NUMBER() is the stable paging cursor.
  async leaderboardPage(contestId, afterPos, limit) {
    const { rows } = await query(
      `WITH ranked AS (
         SELECT st.candidate_id, st.total_score::float8 AS total_score, st.solved_count, st.penalty_seconds, st.last_accepted_at,
                RANK() OVER (ORDER BY ${RANK_ORDER}) AS rank,
                ROW_NUMBER() OVER (ORDER BY ${RANK_ORDER}, st.candidate_id) AS pos
           FROM contest_standings st
           JOIN contest_registrations r ON r.contest_id = st.contest_id AND r.candidate_id = st.candidate_id AND r.status = 'REGISTERED'
          WHERE st.contest_id = $1)
       SELECT ranked.*, p.first_name, p.last_name
         FROM ranked JOIN candidate_profiles p ON p.user_id = ranked.candidate_id
        WHERE ranked.pos > $2 ORDER BY ranked.pos LIMIT $3`,
      [contestId, afterPos, limit],
    );
    return rows;
  },

  async myRank(contestId, candidateId) {
    const { rows } = await query(
      `WITH ranked AS (
         SELECT st.candidate_id, st.total_score::float8 AS total_score, st.solved_count, st.penalty_seconds, st.last_accepted_at,
                RANK() OVER (ORDER BY ${RANK_ORDER}) AS rank, COUNT(*) OVER () AS participants
           FROM contest_standings st
           JOIN contest_registrations r ON r.contest_id = st.contest_id AND r.candidate_id = st.candidate_id AND r.status = 'REGISTERED'
          WHERE st.contest_id = $1)
       SELECT * FROM ranked WHERE candidate_id = $2`,
      [contestId, candidateId],
    );
    return rows[0];
  },

  // ---- used by the judging worker, inside its transaction (q) ----

  // Serialises standings updates for one participant, so two submissions judged at once cannot overwrite each other.
  async lockRegistration(q, contestId, candidateId) {
    await q('SELECT 1 FROM contest_registrations WHERE contest_id = $1 AND candidate_id = $2 FOR UPDATE', [contestId, candidateId]);
  },

  // Recomputes one participant's standing from their judged submissions (idempotent: running it twice gives the same result).
  //   score    = sum over problems of points x best (score / max_score)
  //   solved   = problems with an ACCEPTED submission
  //   penalty  = per solved problem: seconds from contest start to the first ACCEPTED + 20 min per earlier wrong attempt
  //   tie-break= earlier last_accepted_at wins
  // Only submissions made inside the contest window count, even if judging finishes later.
  async recomputeStanding(q, contestId, candidateId) {
    await q(
      `WITH c AS (SELECT start_time, end_time FROM contests WHERE contest_id = $1),
            subs AS (
              SELECT s.problem_id, s.verdict, s.submitted_at, COALESCE(s.score, 0) / p.max_score AS ratio, cp.points
                FROM submissions s
                JOIN contest_problems cp ON cp.contest_id = s.contest_id AND cp.problem_id = s.problem_id
                JOIN problems p ON p.problem_id = s.problem_id
                CROSS JOIN c
               WHERE s.contest_id = $1 AND s.candidate_id = $2 AND s.execution_status = 'COMPLETED'
                 AND s.submitted_at >= c.start_time AND s.submitted_at <= c.end_time),
            first_ac AS (SELECT problem_id, MIN(submitted_at) AS at FROM subs WHERE verdict = 'ACCEPTED' GROUP BY problem_id),
            per_problem AS (
              SELECT s.problem_id, MAX(s.points) AS points, MAX(s.ratio) AS best_ratio, f.at AS first_ac_at,
                     COUNT(*) FILTER (WHERE s.verdict IN ('WRONG_ANSWER','TLE','MLE','RUNTIME_ERROR')
                                        AND (f.at IS NULL OR s.submitted_at < f.at)) AS wrong_before
                FROM subs s LEFT JOIN first_ac f ON f.problem_id = s.problem_id
               GROUP BY s.problem_id, f.at),
            agg AS (
              SELECT COALESCE(ROUND(SUM(points * best_ratio)::numeric, 2), 0) AS total_score,
                     COUNT(first_ac_at)::int AS solved_count,
                     COALESCE(SUM(CASE WHEN first_ac_at IS NOT NULL
                                       THEN EXTRACT(EPOCH FROM (first_ac_at - (SELECT start_time FROM c))) + ${WRONG_ATTEMPT_PENALTY_SECONDS} * wrong_before END), 0)::bigint AS penalty_seconds,
                     MAX(first_ac_at) AS last_accepted_at
                FROM per_problem)
       INSERT INTO contest_standings (contest_id, candidate_id, total_score, solved_count, penalty_seconds, last_accepted_at, updated_at)
       SELECT $1, $2, total_score, solved_count, penalty_seconds, last_accepted_at, NOW() FROM agg
       ON CONFLICT (contest_id, candidate_id) DO UPDATE
         SET total_score = EXCLUDED.total_score, solved_count = EXCLUDED.solved_count, penalty_seconds = EXCLUDED.penalty_seconds,
             last_accepted_at = EXCLUDED.last_accepted_at, updated_at = NOW()`,
      [contestId, candidateId],
    );
  },

  // Lifecycle ticker: persist the transitions that time has already caused. Returns the contests that moved.
  async tickLifecycle() {
    const started = await query(
      `UPDATE contests SET status = 'RUNNING', updated_at = NOW()
        WHERE status = 'SCHEDULED' AND start_time <= NOW() AND end_time > NOW() RETURNING contest_id`,
    );
    const ended = await query(
      `UPDATE contests SET status = 'COMPLETED', updated_at = NOW()
        WHERE status IN ('SCHEDULED','RUNNING') AND end_time <= NOW() RETURNING contest_id`,
    );
    return { started: started.rows.map((r) => r.contest_id), ended: ended.rows.map((r) => r.contest_id) };
  },
};
