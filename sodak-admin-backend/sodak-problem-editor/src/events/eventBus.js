import { EventEmitter } from 'node:events';
import { submissionsTotal } from '../config/metrics.js';
import { logger } from '../config/logger.js';

// Observer pattern: services emit events, listeners react (metrics, long-polling clients, later stats and leaderboards).
export const eventBus = new EventEmitter();
eventBus.setMaxListeners(1000); // one listener per client that is long-polling a submission

eventBus.on('submission.completed', (e) => {
  submissionsTotal.inc({ verdict: e.verdict ?? 'UNKNOWN' });
  logger.info({ submissionId: e.submissionId, candidateId: e.candidateId, problemId: e.problemId, verdict: e.verdict, score: e.score }, 'submission completed');
});

// Contest events: a hook for notifications and statistics later (Observer pattern).
for (const name of ['contest.started', 'contest.ended', 'contest.registered', 'contest.registration_cancelled', 'contest.finished']) {
  eventBus.on(name, (e) => logger.info(e, name));
}
