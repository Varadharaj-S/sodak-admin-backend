// State pattern: what a contest allows depends on its lifecycle state.
// The state is derived from the stored status AND the clock (database time), so rules are correct even if the
// lifecycle ticker is a few seconds late. DRAFT, CANCELLED and COMPLETED are explicit (set by the author);
// SCHEDULED / RUNNING / COMPLETED otherwise follow start_time and end_time.
class ContestState {
  constructor(name) { this.name = name; }
  allowRegistration() { return false; }
  allowCancelRegistration() { return false; }
  allowProblemAccess() { return false; }
  allowSubmission() { return false; }
  allowFinish() { return false; }
}

const registrationOpen = (c, now) => now >= new Date(c.registration_start) && now <= new Date(c.registration_end);

class Draft extends ContestState { constructor() { super('DRAFT'); } }
class Cancelled extends ContestState { constructor() { super('CANCELLED'); } }
class Scheduled extends ContestState {
  constructor() { super('SCHEDULED'); }
  allowRegistration(c, now) { return registrationOpen(c, now); }
  allowCancelRegistration() { return true; } // only before the contest starts
}
class Running extends ContestState {
  constructor() { super('RUNNING'); }
  allowRegistration(c, now) { return registrationOpen(c, now); } // late registration while the window is still open
  allowProblemAccess() { return true; }
  allowSubmission() { return true; }
  allowFinish() { return true; }
}
class Completed extends ContestState {
  constructor() { super('COMPLETED'); }
  allowProblemAccess() { return true; } // registered candidates can still read the problems afterwards
}

const STATES = { DRAFT: new Draft(), SCHEDULED: new Scheduled(), RUNNING: new Running(), COMPLETED: new Completed(), CANCELLED: new Cancelled() };

export function stateOf(contest, now = new Date()) {
  const t = now instanceof Date ? now : new Date(now);
  if (contest.status === 'DRAFT') return STATES.DRAFT;
  if (contest.status === 'CANCELLED') return STATES.CANCELLED;
  if (contest.status === 'COMPLETED' || t >= new Date(contest.end_time)) return STATES.COMPLETED;
  if (t >= new Date(contest.start_time)) return STATES.RUNNING;
  return STATES.SCHEDULED;
}

export { registrationOpen };

// The same rule as stateOf(), written in SQL so list filters and lists agree with the state objects.
export const EFFECTIVE_STATUS_SQL = `CASE WHEN c.status IN ('DRAFT','CANCELLED','COMPLETED') THEN c.status
                                         WHEN NOW() >= c.end_time THEN 'COMPLETED'
                                         WHEN NOW() >= c.start_time THEN 'RUNNING'
                                         ELSE 'SCHEDULED' END`;
