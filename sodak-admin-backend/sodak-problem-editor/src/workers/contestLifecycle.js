import { logger } from '../config/logger.js';
import { eventBus } from '../events/eventBus.js';
import { contestRepository } from '../modules/contests/repository.js';

// Persists the lifecycle transitions that time causes (SCHEDULED -> RUNNING -> COMPLETED) and announces them.
// Access rules do not depend on this ticker (the State pattern reads the clock itself), so a late tick never changes what is allowed.
export class ContestLifecycle {
  start(everyMs = 15_000) {
    this.tick();
    this.timer = setInterval(() => this.tick(), everyMs);
    this.timer.unref();
  }
  stop() { clearInterval(this.timer); }

  async tick() {
    try {
      const { started, ended } = await contestRepository.tickLifecycle();
      for (const contestId of started) eventBus.emit('contest.started', { contestId });
      for (const contestId of ended) eventBus.emit('contest.ended', { contestId });
      return { started, ended };
    } catch (err) {
      logger.error({ err }, 'contest lifecycle tick failed');
      return { started: [], ended: [] };
    }
  }
}
