import { KeysetIterator } from '../../utils/keysetIterator.js';
import { SharedCache } from '../../utils/sharedCache.js';
import { AppError, conflict, forbidden, notFound } from '../../utils/errors.js';
import { problemService } from '../problems/service.js';
import { submissionService } from '../submissions/service.js';
import { CancelRegistrationCommand, FinishCommand, RegisterCommand, runCommand } from './commands.js';
import { stateOf } from './contestState.js';
import { contestRepository as repo } from './repository.js';

// During a live contest thousands of clients poll the leaderboard. Pages are cached for 2 seconds (shared by all API
// servers when Redis is configured), and identical simultaneous requests share one database query.
const leaderboardCache = new SharedCache({ namespace: 'leaderboard', ttlMs: 2000 });

const displayName = (r) => `${r.first_name} ${String(r.last_name).charAt(0)}.`; // privacy: last name shortened

const asIso = (d) => (d instanceof Date ? d.toISOString() : d);

// Chain of Responsibility, written as one readable function: each step either passes or throws the right error.
//   1. the contest exists and this viewer may see it     2. (optional) the viewer is registered
//   3. (optional) the contest state allows the action    4. (optional) the participant has not finished
async function access(user, contestId, { registered = false, need = null } = {}) {
  const contest = await repo.findById(contestId);
  if (!contest) throw notFound('Contest not found');
  const state = stateOf(contest, contest.db_now);
  const registration = user ? await repo.findRegistration(contestId, user.userId) : null;
  const isParticipant = registration?.status === 'REGISTERED';
  if (state.name === 'DRAFT' || state.name === 'CANCELLED' || (!contest.is_public && !isParticipant)) throw notFound('Contest not found');
  if (registered && !isParticipant) throw forbidden('Register for this contest first.');
  if (need === 'problems' && !state.allowProblemAccess()) throw conflict('CONTEST_NOT_STARTED', 'The problems are available once the contest starts.');
  if (need === 'compete') {
    if (state.name === 'SCHEDULED') throw conflict('CONTEST_NOT_STARTED', 'The contest has not started yet.');
    if (!state.allowSubmission()) throw conflict('CONTEST_NOT_RUNNING', 'The contest is over. You can no longer run or submit code.');
    if (registration.finished_at) throw conflict('CONTEST_FINISHED', 'You finished this contest, so you can no longer run or submit code.');
  }
  return { contest, state, registration, user };
}
const ctxOf = (a) => ({ contest: a.contest, state: a.state, registration: a.registration, user: a.user });

async function contestProblem(a, slug) {
  const problem = await repo.findProblemInContest(a.contest.contest_id, slug);
  if (!problem) throw notFound('This problem is not part of the contest');
  return problem;
}

export const contestService = {
  async list({ status, cursor, limit }, viewerId = 0) {
    const it = new KeysetIterator((after, size) => repo.findPage({ viewerId, status }, after, size), {
      cursorOf: (c) => c._cursor, pageSize: limit, cursor: cursor ?? null,
    });
    const page = await it.page(limit);
    return { items: page.items.map(({ _cursor, ...c }) => c), nextCursor: page.nextCursor };
  },

  async get(user, contestId) {
    const a = await access(user, contestId);
    const { contest, state, registration } = a;
    const counts = await repo.counts(contestId);
    const isRegistered = registration?.status === 'REGISTERED';
    return {
      contestId: contest.contest_id, name: contest.contest_name, description: contest.description, status: state.name, isPublic: contest.is_public,
      registrationStart: contest.registration_start, registrationEnd: contest.registration_end, startTime: contest.start_time, endTime: contest.end_time,
      problemCount: counts.problem_count, participantCount: counts.participant_count,
      isRegistered, hasFinished: Boolean(isRegistered && registration.finished_at),
      canRegister: !isRegistered && state.allowRegistration(contest, new Date(contest.db_now)),
      canCancelRegistration: isRegistered && state.allowCancelRegistration(),
      serverTime: asIso(contest.db_now), // lets the client draw an accurate countdown
    };
  },

  async register(user, contestId) {
    return runCommand(new RegisterCommand(ctxOf(await access(user, contestId))));
  },

  async cancelRegistration(user, contestId) {
    return runCommand(new CancelRegistrationCommand(ctxOf(await access(user, contestId))));
  },

  async finish(user, contestId) {
    return runCommand(new FinishCommand(ctxOf(await access(user, contestId, { registered: true }))));
  },

  async listProblems(user, contestId) {
    const a = await access(user, contestId, { registered: true, need: 'problems' });
    const items = await repo.listProblems(a.contest.contest_id);
    return { contestId, status: a.state.name, items: items.map((p) => ({ order: p.problem_order, problemId: p.problem_id, slug: p.slug, title: p.title, difficulty: p.difficulty, points: p.points })) };
  },

  async getProblem(user, contestId, slug) {
    const a = await access(user, contestId, { registered: true, need: 'problems' });
    const problem = await contestProblem(a, slug);
    const detail = await problemService.detailOf(problem, user.userId);
    return { ...detail, contest: { contestId, status: a.state.name, order: problem.problem_order, points: problem.contest_points, canSubmit: a.state.allowSubmission() && !a.registration.finished_at } };
  },

  async myStatus(user, contestId) {
    const a = await access(user, contestId, { registered: true, need: 'problems' });
    const [rows, standing] = await Promise.all([repo.myProblemStatus(contestId, user.userId), repo.standingOf(contestId, user.userId)]);
    return {
      contestId, status: a.state.name, hasFinished: Boolean(a.registration.finished_at),
      totalScore: standing?.total_score ?? 0, solvedCount: standing?.solved_count ?? 0,
      problems: rows.map((r) => ({
        order: r.problem_order, problemId: r.problem_id, slug: r.slug, title: r.title, points: r.points, attempts: r.attempts,
        state: r.solved ? 'SOLVED' : r.attempts > 0 ? 'ATTEMPTED' : 'UNATTEMPTED',
        bestScore: r.best_score, maxScore: r.max_score, solvedAt: r.solved_at,
      })),
    };
  },

  // Contest run: same pipeline as practice, but only inside the window and only for the contest's own problems.
  async run(user, contestId, slug, body) {
    const a = await access(user, contestId, { registered: true, need: 'compete' });
    const problem = await contestProblem(a, slug);
    return submissionService.run(user, slug, body, { contestId, problem });
  },

  async submit(user, contestId, slug, body, idempotencyKey) {
    const a = await access(user, contestId, { registered: true, need: 'compete' });
    const problem = await contestProblem(a, slug);
    return submissionService.submit(user, slug, body, idempotencyKey, { contestId, problem });
  },

  async leaderboard(user, contestId, { cursor, limit }) {
    const a = await access(user, contestId);
    if (a.state.name === 'SCHEDULED') return { contestId, status: a.state.name, items: [], nextCursor: null };
    const page = await leaderboardCache.wrap(`${contestId}|${cursor}|${limit}`, async () => {
      const it = new KeysetIterator((after, size) => repo.leaderboardPage(contestId, after ?? 0, size), { cursorOf: (r) => r.pos, pageSize: limit, cursor });
      return it.page(limit);
    });
    return {
      contestId, status: a.state.name,
      items: page.items.map((r) => ({ rank: r.rank, name: displayName(r), isMe: r.candidate_id === user.userId, totalScore: r.total_score, solvedCount: r.solved_count, penaltySeconds: r.penalty_seconds, lastAcceptedAt: r.last_accepted_at })),
      nextCursor: page.nextCursor,
    };
  },

  async myRank(user, contestId) {
    const a = await access(user, contestId, { registered: true });
    if (a.state.name === 'SCHEDULED') throw conflict('CONTEST_NOT_STARTED', 'Ranks appear once the contest starts.');
    const r = await repo.myRank(contestId, user.userId);
    if (!r) throw new AppError(404, 'NOT_FOUND', 'No standing found yet');
    return { contestId, rank: r.rank, participants: r.participants, totalScore: r.total_score, solvedCount: r.solved_count, penaltySeconds: r.penalty_seconds, lastAcceptedAt: r.last_accepted_at };
  },
};
