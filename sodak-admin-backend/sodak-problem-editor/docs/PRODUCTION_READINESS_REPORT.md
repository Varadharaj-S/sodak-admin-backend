# Production readiness report (round 3)

## Verdict: **NOT PRODUCTION-READY**
The Redis failure-handling and capacity-lease gaps from the latest review are fixed and verified (below). Production readiness is **not** declared because three critical verifications could not be performed here and one that was performed failed:
real Judge0 integration (NOT EXECUTED), the 1,000-user synchronized contest on suitable infrastructure (NOT EXECUTED; the sandbox burst FAILED its thresholds), and the 30-minute soak (NOT EXECUTED).
Everything marked PASS was executed in a 1 vCPU sandbox with a **mock** Judge0; see `TEST_REPORT.md` for the exact scope.

## 1. Requested priorities
| Priority | Requirement | Status | Evidence |
|---|---|---|---|
| 1 | Explicit Redis degraded state that accounts for command timeouts while the client reports ready | **PASS** | `PRODUCTION_AUDIT.md` R-01, R-02, R-10; guard + breaker in `src/config/redis.js` |
| 1 | Bounded retries, circuit breaker, safe fallback transitions, recovery handling | **PASS** | R-02, R-09 |
| 1 | No request gets unrestricted access because a Redis command failed | **PASS** | R-03; `SECURITY_REPORT.md` §1 matrix; 3 independent fault types; 8/8 mutations detected |
| 2 | Lease tracking: acquisition, renewal, expiry, renewal failure, ownership loss, disconnect, recovery, release | **PASS** | R-04…R-08; `judge0_lease_events_total` |
| 2 | Never silently continue after losing a required reservation; handle renewal result 0; no duplicate acquisition on retry/recovery; idempotent release | **PASS** | R-04, R-05, R-06, R-07 |
| 3 | Failure-injection tests (10 listed scenarios), separate processes for distributed tests | **PASS** | 22 new tests, all 10 scenarios covered (`TEST_REPORT.md` §3) |
| 4 | `npm ci` | **PASS** | 132 packages, 0 vulnerabilities |
| 4 | Complete test suite | **PASS** (199/199, run as 4 groups) / single `npm test` invocation **NOT EXECUTED** | `TEST_REPORT.md` §2 |
| 4 | Syntax checks | **PASS** | `npm run check:syntax` |
| 4 | Security and dependency checks | **PASS** except `npm audit signatures` **NOT EXECUTED** | `SECURITY_REPORT.md` §3 |
| 5 | Migrations and backup restoration with a disposable database | **PASS** | 14/14 and 9/9 |
| 5 | Docker Compose configuration | **PASS** (`config`) / `up` **NOT EXECUTED** | real Compose binary, no daemon |
| 5 | Nginx TLS configuration | **PASS** (nginx 1.24, self-signed) / CA certificate and `nginx:1.27` **NOT EXECUTED** | `test/https-proxy.test.js` |
| 5 | Real Judge0 integration | **NOT EXECUTED** | no Docker / privileged containers here |
| 6 | 1,000-user synchronized contest on suitable infrastructure | **NOT EXECUTED** | sandbox burst: 793 of 1,000 users lost within the retry window, p95 11.4 s, 8 `TLE` from the mock: **FAIL**; server-side integrity PASS |
| 6 | 30-minute soak | **NOT EXECUTED** | |
| 6 | p50/p95/p99, throughput, errors, DB connections, Judge0 capacity | Reported for the sandbox burst only (`PERFORMANCE_REPORT.md`); mock Judge0 numbers are **not** evidence of real Judge0 | |

## 2. Gates that must all be PASS before production readiness can be declared
| # | Gate | Status |
|---|---|---|
| G1 | Real Judge0 (≥ 1.13.1) integration test: languages, limits, hidden-testcase flow, error mapping | NOT EXECUTED |
| G2 | `scripts/judge0-capacity.mjs` run against the real Judge0; `JUDGE0_GLOBAL_MAX_BATCHES` set from it and ≥ number of API + worker replicas | NOT EXECUTED |
| G3 | 1,000-user `sync` profile on production-like hardware (k6 on a separate machine), all thresholds passing, p50/p95/p99 recorded | NOT EXECUTED |
| G4 | 30-minute soak: stable latency, no growth in connections, queue age, memory; breaker and lease events quiet | NOT EXECUTED |
| G5 | `docker compose up` with real images; healthchecks green; `migrate` job gating works | NOT EXECUTED |
| G6 | CA-issued certificate on the real host; `check-deploy-security.mjs --url …` live checks pass | NOT EXECUTED |
| G7 | Redis failure drill on the real stack (stop Redis during a contest rehearsal, then restart): no unrestricted access, capacity stays bounded, recovery without restart | NOT EXECUTED (done on the mock stack with real Redis faults: PASS) |
| G8 | Backups copied off the server and a restore drill on a copy of real data; recovery-point objective accepted (logical dumps: up to one backup interval of data) | NOT EXECUTED (restore verification PASS on disposable data) |
| G9 | Alert rules loaded into Prometheus and tested (queue age, breaker, lease loss, DB connections) | NOT EXECUTED (YAML parsed only) |
| G10 | Decision on Redis availability (single instance today; Sentinel/Cluster failover untested) | OPEN |

## 3. Known limitations that remain even after the gates pass
- A Redis outage longer than about `lease − safety` (≈ 50 s at the 60 s default) aborts running Judge0 batches; each retry consumes one of `MAX_ATTEMPTS` (3). Repeated loss can end a submission as `INTERNAL_ERROR` (re-judge needed). Judge0 may finish a batch whose lease was lost, so capacity can be exceeded briefly by that remaining work.
- During Redis failure, limits are per replica (strict share). A candidate reaching different replicas can obtain up to N × the per-replica share; lockout and the pending-submission cap (PostgreSQL) still apply.
- Strictness and fair share depend on `EXPECTED_*_REPLICAS` / `REPLICA_COUNT_HINT` matching the real fleet; `JUDGE0_GLOBAL_MAX_BATCHES` below the replica count cannot be honoured exactly.
- Backups are logical dumps (no point-in-time recovery); copying them off the host is the operator's responsibility.
- Open items: unexplained one-off failure of 30 simultaneous registrations in a test setup (C-08), `prom-client` deprecation notice (C-06), `npm audit signatures` inconclusive (C-05).

## 4. What changed in the delivered archive
Code: `src/config/redis.js`, `src/config/env.js`, `src/config/metrics.js`, `src/utils/redisRateStore.js`, `src/middleware/limits.js`, `src/execution/admission.js`, `src/execution/judge0Adapter.js`, `src/execution/slots.js`, `src/utils/distributedSlots.js`, `src/utils/sharedCache.js`.
Tooling and configuration: `scripts/check-syntax.mjs`, `scripts/check-deploy-security.mjs` (TLS probe made robust), `package.json` scripts, `.env.example`, `deploy/prometheus-alerts.yml`, `README.md`.
Tests: `test/redis-failure-injection.test.js`, `test/redis-failure-processes.test.js`, `test-support/replica-*.mjs`.
Reports: the five files in `docs/`. No public API, response shape or feature was removed; the Admin Backend was not touched.
New settings (all optional, defaults documented in `.env.example`): `REDIS_BREAKER_THRESHOLD`, `REDIS_BREAKER_COOLDOWN_MS`, `REDIS_BREAKER_MAX_COOLDOWN_MS`, `REDIS_RETRIES`. Behaviour changes to be aware of: per-process Run and Judge0 concurrency is capped at its fair share (`global / replicas`; unchanged at the default compose sizing), and the minimum `JUDGE0_SLOT_LEASE_SECONDS` is now 2 (default 60).
