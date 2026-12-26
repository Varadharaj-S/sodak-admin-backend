// One lock name per candidate for everything that changes what a candidate may submit (Submit, Finish).
// Both take this transaction-level advisory lock, so the two operations can never interleave.
export const candidateLockKey = (candidateId) => `submit:${candidateId}`;
export const LOCK_SQL = 'SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))';
