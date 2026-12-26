-- 0002: support the judging-queue monitoring and the oldest-first claim.
-- The oldest-waiting-submission gauge (submission_queue_oldest_age_seconds) and the worker claim both look at the
-- oldest QUEUED row. This partial index holds only waiting work, so it stays tiny and the lookup is O(1).
-- (Plain CREATE INDEX: migrations run inside a transaction. The table is small while work is waiting; on a very large
--  submissions table run CREATE INDEX CONCURRENTLY by hand first, then record the migration.)
CREATE INDEX IF NOT EXISTS idx_submissions_queued_age ON submissions (submitted_at) WHERE execution_status = 'QUEUED';
