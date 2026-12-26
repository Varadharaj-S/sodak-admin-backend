# Production audit: Redis failure handling and capacity-lease safety (round 3)

Scope: the remaining gaps from the latest gap-fix review. The Admin Backend was **not** integrated; no existing feature or API was removed or changed.
Status values: **PASS** = implemented and verified by an executed test or check; **FAIL** = executed and failed; **NOT EXECUTED** = could not be run here (reason given).
Test environment for every "PASS" below: one Linux sandbox (1 vCPU, 4 GB), real PostgreSQL 16, real Redis 7, real nginx 1.24, a **mock** Judge0 (`test-support/mock-judge0.mjs`). See `TEST_REPORT.md`.
"Mutation check" means: the original defect was re-introduced into the source, and the named test failed (all 8 were detected, see `TEST_REPORT.md`).

## A. Issues found and fixed in this round

### R-01 A Redis command timeout was not treated as "degraded" while the client still said `ready` — PASS
- **Original problem.** `redisAvailable()` / `redisUsable` meant `client.status === 'ready'`. A hung Redis (frozen process, `CLIENT PAUSE`, saturated network) keeps the socket open, so every consumer kept trying Redis and paid the full command timeout on every request, and none of them switched to its strict fallback.
- **Files.** `src/config/redis.js` (new `RedisGuard`, `CircuitBreaker`, `RedisUnavailableError`; `redisState()/redisAvailable()` now reflect the breaker); callers moved onto the guard: `src/utils/redisRateStore.js`, `src/execution/admission.js`, `src/utils/distributedSlots.js`, `src/utils/sharedCache.js`; `src/config/env.js` (new settings); `src/config/metrics.js`.
- **Fix.** Every command runs under the guard's own timeout. After `REDIS_BREAKER_THRESHOLD` (3) consecutive failures the state becomes `degraded` although the client is `ready`; further commands are refused instantly (`circuit_open`) and callers use their strict local share.
- **Test added.** `test/redis-failure-injection.test.js`: "command timeout while the client reports ready…"; `test/redis-failure-processes.test.js`: "API: rate-limit fallback after a Redis command timeout".
- **Result.** PASS. First call bounded (<1 s: one try + one retry at 250 ms), second call refused in <40 ms, `client.status` still `ready`, `guard.state` `degraded`, `/api/v1/health` reports `redis: degraded`. Mutation check M4 (breaker never opens) detected.
- **Remaining limitations.** With the shipped defaults (timeout 750 ms, threshold 3, 1 retry) the first requests of a process after a hang begins can each wait up to about 1.5 s before the breaker opens (at most about three such requests per process). Thresholds were tuned for a local Redis, not for your network.

### R-02 No circuit breaker, bounded retries or recovery handling — PASS
- **Original problem.** Failures were handled per request with no memory: no breaker, no probe, no bounded retry policy, no recovery signal.
- **Files.** `src/config/redis.js`, `src/config/env.js` (`REDIS_BREAKER_THRESHOLD`, `REDIS_BREAKER_COOLDOWN_MS`, `REDIS_BREAKER_MAX_COOLDOWN_MS`, `REDIS_RETRIES`), `.env.example`, `deploy/prometheus-alerts.yml` (`RedisCircuitBreakerOpen`).
- **Fix.** Breaker states closed / open / half-open; cool-down doubles up to a maximum on a failed probe; a background probe closes the breaker with no traffic; retries are bounded (default 1) and only for idempotent commands (a rejected command is never repeated); `degraded` / `recovered` events; metrics `redis_breaker_state`, `redis_command_failures_total{reason}`, `redis_state_transitions_total{to}`.
- **Test added.** "command rejection (OOM)…", "bounded retries…", and the recovery assertions in the timeout test (`degraded`→`recovered` events emitted exactly once each).
- **Result.** PASS (retry count asserted: 2 sends for a timeout, 1 for a rejection).
- **Remaining limitations.** Only one Redis instance was tested; Sentinel/Cluster failover behaviour is untested.

### R-03 The request that hit a failing Redis command was judged by the full limit, not the strict one — PASS
- **Original problem.** The limiter chose its limit from `store.degraded()` (client status) *around* the increment; after a timeout the request was counted locally but compared with the full limit.
- **Files.** `src/utils/redisRateStore.js` (strictness is applied inside `increment()`: local count × `REPLICA_COUNT_HINT`), `src/middleware/limits.js` (limit is a plain number again).
- **Fix.** Whenever the Redis command does not succeed (not connected, breaker open, timeout, rejection, mid-command disconnect) the request is counted in memory and the count is scaled by the replica hint, so it is judged by `limit / replicas`. No code path returns an unchecked count.
- **Test added.** "every request, including the one that suffered the timeout, is judged by the strict per-replica share" (first hit scaled to 2; exactly 5 of 12 pass at limit 10 / 2 replicas); "a rejected command (OOM) also falls back…"; API level: 3×401 then 429 for brute force during a 4.5 s hang with `redis.status === 'ready'`. The earlier `redis-security` suite (Redis killed) still passes with identical numbers.
- **Result.** PASS. Mutation check M1 detected.
- **Remaining limitations.** Between replicas the strictness depends on `REPLICA_COUNT_HINT` being the real replica count (compose sets it from `API_REPLICAS`). If it is set too low the fleet can exceed the intended limit during an outage.

### R-04 Retrying a slot acquisition could take two slots or leak one — PASS
- **Original problem.** `DistributedSlots` generated a new permit id on every loop iteration and the script was not idempotent: a command that executed but whose reply was lost left a slot behind and the retry took another.
- **Files.** `src/utils/distributedSlots.js`.
- **Fix.** One id per `acquire()` call, reused by every retry; the acquire script returns success without counting again when the id exists; a possibly-created lease (timeout/dropped reply) is removed once Redis answers.
- **Test added.** "a timed-out acquire that actually executed is retried with the SAME id: one slot, never two" (exactly 1 member afterwards); "acquire abandoned during a hang does not leak the slot…".
- **Result.** PASS. Mutation checks M3 and M8 detected.
- **Remaining limitations.** If Redis never returns, a possibly-created lease lives until its TTL (`JUDGE0_SLOT_LEASE_SECONDS`).

### R-05 Renewal failures were swallowed and a renewal returning 0 was ignored — PASS
- **Original problem.** `slotRenew(...).catch(() => {})`: a failed renewal changed nothing; a result of `0` (the lease no longer exists) was ignored, so work continued on a reservation the cluster did not count.
- **Files.** `src/utils/distributedSlots.js` (`Lease`, `#renew`, `#lose`).
- **Fix.** Renewal result `1` extends trust (`validUntil` from the time the renewal was *sent*); `0` declares the lease lost at once and the lease is never re-created; failures are counted (`renew_failed`) and do not extend trust.
- **Test added.** "renewal returns ZERO…" (lost within 2 s, `renew_zero` +1, no member re-created, release ×3 safe); "Redis disconnected during lease renewal: a short outage does not lose the lease…".
- **Result.** PASS. Mutation check M2 detected.
- **Remaining limitations.** None specific beyond R-06.

### R-06 Work continued after the capacity reservation was lost or expired — PASS
- **Original problem.** Nothing connected a lost lease to the running batch.
- **Files.** `src/utils/distributedSlots.js` (exact expiry timer; `release.signal` aborts with `SlotLeaseLostError`), `src/execution/judge0Adapter.js` (passes the lease signal to the batch; cancels sibling chunks when one fails; maps `LEASE_LOST` to a retryable `503 SERVICE_BUSY` instead of a verdict; optional `{ slots }` constructor argument for tests), `src/execution/slots.js`, `src/config/env.js` (lease floor lowered from 10 s to 2 s so this is testable; default stays 60 s).
- **Fix.** The lease is declared lost the instant `validUntil` passes without a successful renewal (not at the next tick). The signal aborts the running work. A Run receives 503 + `Retry-After`; a worker hands the submission back for another attempt; neither produces a verdict for the candidate.
- **Test added.** "lease expires during execution…" (aborted inside the asserted 600–1100 ms window for a 900 ms lease with a 150 ms safety margin, reason `expired_unrenewed`, nothing re-created when the queued renewals finally run); "the adapter aborts every chunk of the batch and reports a retryable 503" (45 inputs = 3 chunks, stopped in <2.5 s instead of after the 5 s batch); "a worker whose reservation is lost hands the submission back (not failed) and it is judged exactly once after Redis returns" (real worker process, real PostgreSQL: attempts = 2, 2 Judge0 batches, exactly one result per testcase, no `INTERNAL_ERROR`).
- **Result.** PASS. Mutation check M5 detected.
- **Remaining limitations.** (1) Judge0 may finish a batch it already received; its work cannot be recalled, so capacity can be exceeded briefly by that remaining work. (2) An outage longer than about `lease − safety` (≈ 50 s at the default 60 s) aborts running batches; each retry consumes one of `MAX_ATTEMPTS` (3), after which the submission ends as `INTERNAL_ERROR` (pre-existing behaviour for infrastructure errors; a re-judge is then needed).

### R-07 Releases were not idempotent and were lost during an outage — PASS
- **Original problem.** A release sent while Redis was down was dropped (the lease then blocked capacity until its TTL); a release could run twice.
- **Files.** `src/utils/distributedSlots.js`, `src/config/redis.js` (`defer()` / flush on recovery), `src/execution/admission.js`.
- **Fix.** `release()` is guarded by a flag at both the lease and the slot level; a release that cannot be sent is deferred and retried when Redis recovers (bounded to 2,000 entries, discarded after its TTL).
- **Test added.** "Redis disconnected while a slot is being acquired…" (release ×2, `fallbackActive` back to 0, nothing left in Redis); the release-×3 assertions in the renewal-zero test; "release is idempotent…" in `test/distributed.test.js`.
- **Result.** PASS.
- **Remaining limitations.** If the process exits before Redis returns, the deferred release is lost and the lease expires by TTL.

### R-08 A Run admission permit leaked when the acquire reply was lost — PASS
- **Original problem.** The admission script was not idempotent and a failed call did not clean up a permit that may have been created.
- **Files.** `src/execution/admission.js`.
- **Fix.** Idempotent acquire script (same id returns success without counting twice), one bounded retry with the same id, best-effort/deferred release of a possibly-created permit.
- **Test added.** "requests during a hang are limited to this replica's share, and possibly-created permits are cleaned up afterwards" (the test waits for the pause to end first, so the permits really are created before the cleanup is asserted).
- **Result.** PASS. Mutation check M6 detected.
- **Remaining limitations.** Same TTL backstop as R-04 (`RUN_PERMIT_SECONDS`, 180 s).

### R-09 A fallback transition could momentarily exceed the global limit — PASS
- **Original problem.** A replica could hold more Redis leases than its fair share before an outage while others began fallback permits that Redis cannot see; the sum could exceed the global limit at the moment of transition.
- **Files.** `src/utils/distributedSlots.js` (`localLimit = min(localLimit, floor(global / replicas))`, fallback checks `fallbackActive + leases`), `src/execution/admission.js` (same for `localMax`), `src/execution/slots.js` (warning when `JUDGE0_GLOBAL_MAX_BATCHES` < replicas).
- **Fix.** Per-process concurrency is capped at its fair share even while Redis is healthy. At the default compose sizing (16 / 4 = 4) this equals the previous default.
- **Test added.** "fair share…" (unit); separate OS processes: "three replicas hanging on Redis together admit at most the GLOBAL limit" (peaks 3, 3, 3; sum 9 ≤ 9; 31–35 admitted and 145–149 refused across runs); "Redis hangs for 3 s while 36 batches run" (Judge0 peak 6/6, 36/36 completed); "disconnect storm" (peak 6/6, 36/36); "3 workers, one killed with kill -9, Redis hung for 3 s" (30 submissions, Judge0 peak 6/6, each judged once).
- **Result.** PASS. Mutation check M7 detected.
- **Remaining limitations.** A fair share below 1 is rounded up to 1, so with `JUDGE0_GLOBAL_MAX_BATCHES` smaller than the number of replicas the limit can be exceeded (a warning is logged). Sizing assumes `EXPECTED_*_REPLICAS` matches the real fleet. Fallback permits are not registered in Redis when it returns; they are bounded by the share and end when released.

### R-10 The recovery probe could close the breaker while writes still failed — PASS
- **Original problem (found while writing the tests).** A `PING` probe succeeds under OOM/READONLY rejection or `CLIENT PAUSE WRITE`, so the breaker would close and then re-open: flapping.
- **Files.** `src/config/redis.js` (probe is a `SET … PX`, a write).
- **Test added.** "command rejection (OOM)…": the state stays `degraded` for 700 ms although Redis answers `PING`, and closes only after the rejection stops.
- **Result.** PASS. **Limitations.** A write probe leaves one small expiring key (`sodak:redis-probe`).

### R-11 The leaderboard cache paid the full timeout on every request during a hang — PASS
- **Files.** `src/utils/sharedCache.js` (uses the guard; injectable for tests). **Test added.** "shared cache during a Redis hang": always a correct value, calls after the breaker opened took <60 ms, Redis sharing resumed after recovery. **Result.** PASS. **Limitations.** Each replica serves its own 2 s cache while degraded (correct data, less sharing).

### R-12 One failed chunk left sibling chunks running — PASS
- **Original problem.** A batch of more than 20 testcases is judged as parallel chunks; if one failed the others kept holding capacity for a result nobody would use.
- **Files.** `src/execution/judge0Adapter.js`. **Fix.** A shared abort controller cancels siblings on the first failure. **Test added.** The 45-input adapter test (R-06): `slots.leases.size == 0` and `slots.local.active == 0` right after the abort. **Result.** PASS. **Limitations.** As R-06 (1).

## B. Checks, tooling and documentation added
| Item | File | Result |
|---|---|---|
| Syntax gate (94 JS, 6 shell, 2 YAML, 2 JSON, migration numbering) | `scripts/check-syntax.mjs`, `npm run check:syntax` | PASS |
| Compose rendered by the real Compose binary (v2.29.7) | `docker-compose.yml` | PASS (`config` only; see section C) |
| Alert rules for breaker and lease loss | `deploy/prometheus-alerts.yml` (14 rules) | PARSED ONLY (never run in Prometheus) |

## C. Infrastructure verification (Priority 5)
| Item | Result | Evidence / reason |
|---|---|---|
| PostgreSQL migrations on a disposable database | PASS | `test/migrations.test.js` 14/14 (fresh install, adoption of a legacy database, tamper refusal, 6 racing processes, failed migration rolled back) |
| Backup and restore verification on a disposable database | PASS | `test/backup-restore.test.js` 9/9 with real `pg_dump`/`pg_restore`; corrupted and truncated dumps rejected; scratch DBs always dropped |
| Docker Compose configuration | PASS (config) / NOT EXECUTED (`up`) | `docker compose config` exit 0 with the standalone Compose v2.29.7 binary; with secrets missing it correctly fails. No Docker daemon here: images, networking, healthchecks and `up` were **not** run |
| Nginx TLS configuration | PASS (nginx 1.24, self-signed certificate) | `test/https-proxy.test.js` (real `deploy/nginx.conf`): redirect, one HSTS header, TLS 1.0/1.1 refused, 1.2/1.3 accepted, spoofed forwarding headers ignored. NOT EXECUTED: CA-issued certificate, OCSP stapling, the pinned `nginx:1.27` image |
| Real Judge0 integration | NOT EXECUTED | No Docker/privileged containers here; every "Judge0" result in these reports comes from the mock |

## D. Carried forward, still open
| ID | Item | Status |
|---|---|---|
| C-01 | Real Judge0 integration and capacity sizing | NOT EXECUTED |
| C-02 | 1,000-user synchronized profile on suitable infrastructure | NOT EXECUTED (sandbox run FAILED its thresholds; see `PERFORMANCE_REPORT.md`) |
| C-03 | 30-minute soak (`PROFILE=soak`, 37 minutes) | NOT EXECUTED |
| C-04 | Off-host backup copy and point-in-time recovery | NOT IMPLEMENTED (hook only; logical dumps, recovery point = last dump) |
| C-05 | `npm audit signatures` | INCONCLUSIVE (no output within 60 s) |
| C-06 | `prom-client` prints a deprecation notice ("replaced by @prometheus-io/client"); no vulnerability reported | OPEN (not migrated: no new dependency introduced this round) |
| C-07 | Single `npm test` invocation | NOT EXECUTED as one run (exceeds the 295 s sandbox call limit; run as four groups) |
| C-08 | One unexplained failure when 30 users were registered simultaneously inside the process-test setup; not reproducible in isolation (30/30 succeeded in 8.4 s) | OPEN, cause unknown |
