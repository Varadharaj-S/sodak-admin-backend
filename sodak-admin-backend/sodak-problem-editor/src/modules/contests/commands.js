import { eventBus } from '../../events/eventBus.js';
import { conflict, forbidden, notFound } from '../../utils/errors.js';
import { contestRepository as repo } from './repository.js';
import { registrationOpen } from './contestState.js';

// Command pattern: each contest action validates itself against the contest State, then executes.
// ctx = { contest, state, user, registration }
class ContestCommand {
  constructor(ctx) { this.ctx = ctx; }
  validate() { throw new Error('not implemented'); }
  async execute() { throw new Error('not implemented'); }
}

const REFUSALS = {
  ALREADY_REGISTERED: ['ALREADY_REGISTERED', 'You are already registered for this contest.'],
  REGISTRATION_NOT_OPEN: ['REGISTRATION_NOT_OPEN', 'Registration has not opened yet.'],
  REGISTRATION_CLOSED: ['REGISTRATION_CLOSED', 'Registration is closed for this contest.'],
  CONTEST_ENDED: ['CONTEST_ENDED', 'This contest has ended.'],
};
function registrationRefused(reason) {
  if (reason === 'NOT_AVAILABLE') return notFound('Contest not found');
  const [code, message] = REFUSALS[reason] ?? ['REGISTRATION_CLOSED', 'Registration is closed for this contest.'];
  return conflict(code, message);
}

export class RegisterCommand extends ContestCommand {
  validate() {
    const { contest, state, registration } = this.ctx;
    if (registration?.status === 'REGISTERED') throw conflict('ALREADY_REGISTERED', 'You are already registered for this contest.');
    if (state.name === 'COMPLETED') throw conflict('CONTEST_ENDED', 'This contest has ended.');
    if (!state.allowRegistration(contest, new Date(contest.db_now))) {
      const before = new Date(contest.db_now) < new Date(contest.registration_start);
      throw conflict(before ? 'REGISTRATION_NOT_OPEN' : 'REGISTRATION_CLOSED', before ? 'Registration has not opened yet.' : 'Registration is closed for this contest.');
    }
  }
  async execute() {
    const out = await repo.register(this.ctx.contest.contest_id, this.ctx.user.userId);
    if (out.reject) throw registrationRefused(out.reject); // the database has the final word, even if validate() passed a moment ago
    const reg = out.registration;
    eventBus.emit('contest.registered', { contestId: this.ctx.contest.contest_id, candidateId: this.ctx.user.userId });
    return { registrationId: reg.registration_id, status: reg.status, registeredAt: reg.registered_at };
  }
}

export class CancelRegistrationCommand extends ContestCommand {
  validate() {
    const { state, registration } = this.ctx;
    if (!registration || registration.status !== 'REGISTERED') throw conflict('NOT_REGISTERED', 'You are not registered for this contest.');
    if (!state.allowCancelRegistration()) throw conflict('CONTEST_STARTED', 'The contest has already started, so registration can no longer be cancelled.');
  }
  async execute() {
    const out = await repo.cancel(this.ctx.contest.contest_id, this.ctx.user.userId);
    if (out.reject === 'CONTEST_STARTED') throw conflict('CONTEST_STARTED', 'The contest has already started, so registration can no longer be cancelled.');
    if (out.reject) throw conflict('NOT_REGISTERED', 'You are not registered for this contest.');
    eventBus.emit('contest.registration_cancelled', { contestId: this.ctx.contest.contest_id, candidateId: this.ctx.user.userId });
    return { status: 'CANCELLED', cancelledAt: out.cancelledAt };
  }
}

// GAP-02: finishing is personal. The contest itself and every other participant are untouched.
export class FinishCommand extends ContestCommand {
  validate() {
    const { state, registration } = this.ctx;
    if (!state.allowFinish()) throw conflict('CONTEST_NOT_RUNNING', 'You can only finish while the contest is running.');
    if (registration.finished_at) throw conflict('ALREADY_FINISHED', 'You have already finished this contest.');
  }
  async execute() {
    const out = await repo.finish(this.ctx.contest.contest_id, this.ctx.user.userId);
    if (out.reject === 'ALREADY_FINISHED') throw conflict('ALREADY_FINISHED', 'You have already finished this contest.');
    if (out.reject === 'NOT_RUNNING') throw conflict('CONTEST_NOT_RUNNING', 'You can only finish while the contest is running.');
    if (out.reject) throw forbidden('Register for this contest first.');
    eventBus.emit('contest.finished', { contestId: this.ctx.contest.contest_id, candidateId: this.ctx.user.userId });
    return { finishedAt: out.finishedAt };
  }
}

export async function runCommand(command) {
  command.validate();
  return command.execute();
}

export { registrationOpen };
