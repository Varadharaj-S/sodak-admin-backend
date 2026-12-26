# Test report (round 3)

## 1. Environment
Linux sandbox, **1 vCPU, 4 GB RAM**, no Docker. Node v22.24.0, PostgreSQL 16.16, Redis 7.0.15, nginx 1.24.0, OpenSSL 3, `pg_dump`/`pg_restore` 16, k6 0.54.0, standalone Docker Compose v2.29.7 (used for `config` only). Judge0 is the **mock** in `test-support/mock-judge0.mjs`.
Install: `rm -rf node_modules && npm ci` → 132 packages from the lockfile, 0 vulnerabilities reported.
Every group below ran against a freshly recreated empty PostgreSQL database and a flushed Redis (`TEST_DATABASE_URL`, `TEST_REDIS_URL`). The tests start their own private Redis on separate ports for destructive faults.

## 2. Final results (code as delivered)
| Group | Files | Tests | Pass | Fail | Skipped |
|---|---|---|---|---|---|
| 1 original suites | api, compose, concurrency, contest, db-pool, redis-outage, reliability, startup, worker-recovery | 77 | 77 | 0 | 0 |
| 2 distributed / security / duplicates / backpressure | distributed, redis-security, duplicates, backpressure | 34 | 34 | 0 | 0 |
| 3 infrastructure | migrations, db-capacity, backup-restore, deploy-security, https-proxy | 66 | 66 | 0 | 0 |
| 4 **new this round**: failure injection | redis-failure-injection (in-process, 15), redis-failure-processes (separate OS processes, 7) | 22 | 22 | 0 | 0 |
| **Total** | | **199** | **199** | **0** | **0** |

**Not executed as a single `npm test` invocation (NOT EXECUTED).** One invocation exceeds this sandbox's 295 s per-call limit (an attempt without external services returned exit 124, a timeout, not a failure), so the suite was run as the four groups above. The 77 + 34 + 66 groups also passed once before the final edits; groups 1, 2 and 4 were repeated after the last source change (`sharedCache.js`) and group 3 after the last script change.
**Without PostgreSQL/Redis URLs** the tests that need them skip rather than fake; that mode was not completed as one run for the same reason (NOT EXECUTED).

## 3. Tests added this round (22) and what each proves
In-process (`test/redis-failure-injection.test.js`, private Redis on port 6394, real faults: `CLIENT PAUSE … WRITE`, `maxmemory 1`, `CLIENT KILL`):
1. Command timeout while the client reports `ready`: bounded wait, `degraded`, instant refusals, automatic recovery, events emitted once.
2. Command rejection (OOM): not retried, breaker opens, stays degraded although `PING` works, closes when writes work.
3. Bounded retries: 2 sends for a timeout, 1 for a rejection.
4. Rate-limit fallback after a timeout: the failing request itself is judged strictly; exactly 5 of 12 pass at limit 10 / 2 replicas; counting resumes in Redis.
5. Rate-limit fallback after a rejected command: 3 of 9 at 9 / 3.
6. Run admission during a hang: ≤ share admitted, 503 + `Retry-After`, possibly-created permits cleaned up.
7. Redis disconnected during slot acquisition: no hang, local share, nothing left behind, shared limit again after reconnect.
8. Retried acquire uses the same id: exactly one slot.
9. Acquire abandoned during a hang does not leak the lease.
10. Redis disconnected during lease renewal: short outage does not lose the lease; renewals continue.
11. Renewal returns zero: lost within 2 s, work aborted, nothing re-created, release idempotent.
12. Lease expiry during execution: aborted inside the expected window with reason `expired_unrenewed`; queued renewals later create nothing.
13. Redis recovery: surviving leases renewed immediately; new acquires use the shared limit again.
14. Fair-share cap.
15. Shared cache during a hang.

Separate OS processes (`test/redis-failure-processes.test.js`, private Redis on port 6395, helpers `test-support/replica-*.mjs`):
16. Three replicas, Redis hung: peaks 3, 3, 3 (sum 9 ≤ global 9).
17. Judge0 capacity while Redis hangs 3 s: mock peak 6/6, 36/36 batches complete.
18. Judge0 capacity under a disconnect storm (all connections killed every 250 ms): peak 6/6, 36/36.
19. API brute force during a hang (client `ready`): 401 ×3 then 429, health `degraded`, recovers without restart.
20. Worker recovery: 30 submissions, 3 worker processes, one `kill -9`, Redis hung 3 s: every submission judged once, exactly one result per testcase, Judge0 peak 6/6, 32 batches (2 repeated for the crashed worker), no leaked leases.
21. Adapter: a lost reservation aborts all 3 chunks of a 45-testcase batch and returns a retryable 503.
22. Worker: a lost reservation hands the submission back (attempts = 2, no `INTERNAL_ERROR`), judged exactly once afterwards (2 Judge0 batches).

## 4. Mutation checks (can these tests fail?)
Each original defect was re-introduced and the matching test run: **8 of 8 detected** (M1 unscaled fallback count; M2 ignored renewal result; M3 new permit id per retry; M4 breaker never opens; M5 no lease-expiry enforcement; M6 leaked admission permit; M7 no fair-share cap; M8 leaked abandoned lease). The sources were restored after each run (and the full suite subsequently passed).
The security suite was also run against the **original** code (before round 2) with Redis dead: 12 of 13 failed there for the real reasons (no limit enforced), as recorded in `SECURITY_REPORT.md`.

## 5. Other checks
| Check | Result |
|---|---|
| Syntax: `npm run check:syntax` (94 JS, 6 shell, 2 YAML, 2 JSON, migration numbering) | PASS |
| `npm audit --omit=dev` and `npm audit` | PASS (0 vulnerabilities) |
| `npm audit signatures` | NOT EXECUTED (no output within 60 s) |
| `node scripts/check-deploy-security.mjs --audit` | PASS (32 passed, 1 warning, 0 failed) |
| `docker compose config` (standalone binary): success with secrets; failure without | PASS |
| `docker compose up`, image builds | NOT EXECUTED (no Docker daemon) |
| Real Judge0 integration | NOT EXECUTED |
| Load tests | see `PERFORMANCE_REPORT.md` (1,000-user sync and soak NOT EXECUTED on suitable infrastructure; sandbox burst FAILED its thresholds) |

## 6. Failures and problems met during the round (nothing hidden)
1. **First run of the new in-process tests: 9 passed, 5 failed.** Cause was my tests, not the code: the admission test asserted "no leaked permits" while the Redis pause was still active (so zero was trivially true), and the leftover pause then affected the next tests; also a wrong prom-client API call in a helper. Fixed by waiting for each pause to end (an admin write only completes once the pause is over) and by using `registry.getSingleMetric().get()`. I also removed a leftover tautological assertion. After the fix 14/14 passed and the mutation checks confirmed the tests can fail.
2. **Process tests: a replica helper exited 1** because it awaited `redis.quit()` while Redis was still hung (the behaviour under test was correct: `peakHeld: 3`). Fixed in `test-support/replica-admission.mjs` and `replica-judge0.mjs`.
3. **Registering 30 users simultaneously inside the worker-recovery setup failed once** with a response I did not capture. It did not reproduce in isolation (30/30 registered, 8.4 s) and I found no queue limit in the password code, so **the cause is unknown** (item C-08 in `PRODUCTION_AUDIT.md`). The test now registers three at a time.
4. **`https-proxy` group 3 failed once** (`L10-tls1_3`) in a run that had passed before: the checker looked for the `Protocol : TLSv1.3` summary line, which `openssl s_client` can omit when stdin closes immediately, although the handshake had completed. The checker now matches the line printed at handshake completion; repeated 6/6 and the whole group passed (66/66).
5. A syntax slip in that fix (an inline comment swallowing a parenthesis) was caught immediately by `node --check`.
6. A background full-suite run (previous round) was killed by the sandbox and discarded; no result was taken from it.

## 7. Reproducing
`npm ci` → provide an empty database and Redis → `TEST_DATABASE_URL=postgres://… TEST_REDIS_URL=redis://… node --test --test-concurrency=1` (needs `redis-server`, `nginx`, `openssl`, `pg_dump`, `psql` on the PATH; role with CREATEDB). Run the files in groups if your environment limits a single call's duration. The database must be **empty** at the start of each run.
