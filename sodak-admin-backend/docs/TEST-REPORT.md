# Test report

Run date 2026-12-19 · Node 22 · PostgreSQL 16 · built-in `node:test` runner (no extra test dependencies)

| Suite | Tests | Needs DB | What it proves |
|---|---|---|---|
| `test/unit` | 61 | no (DB is faked) | business rules, authorisation decisions, SQL shape, input handling |
| `test/integration` | 22 | yes (real PostgreSQL) | the whole stack: HTTP -> middleware -> services -> SQL, triggers, indexes, concurrency |
| **Total** | **83** | | **83 pass, 0 fail** (about 3.5 s) |

Coverage (unit + integration): **99.56 % lines · 95.97 % branches · 97.60 % functions**.
Unit tests alone (no database): 94 % lines. Branch gaps are almost entirely `config/env.js` (missing-variable
error paths) and `app.js` (the non-test `morgan` branch).

## Defects found by the tests (all fixed, each has a regression test)

| # | Severity | Defect | Fix |
|---|---|---|---|
| 1 | High | **Double approval race.** 8 simultaneous `approve` calls: 6 succeeded -> duplicate audit rows and notifications. The status check and the UPDATE were not atomic. | `SELECT ... FOR UPDATE` on the student row inside `assertCanManageStudent`; this also protects reject / disable / grant. |
| 2 | Medium | **Login timing leak.** The dummy hash for unknown emails used bcrypt cost 4 while real hashes use 12, so "email does not exist" answered measurably faster. | Dummy hash created at `BCRYPT_ROUNDS`. |
| 3 | Medium | **Malformed filters silently ignored.** `?regionId=abc` became `NaN`, the filter was dropped and a wider list was returned. | `intQuery()` returns 400 for anything that is not a positive integer. |
| 5 | High (at scale) | **1000 simultaneous logins: 9 failed with HTTP 500.** Queued bcrypt jobs filled libuv's shared thread pool, so new Postgres connections could not resolve `localhost` ("Connection terminated unexpectedly"). | Cap in-flight hashes at (pool size - 1), size the pool to the CPU count, DB pool gets `connectionTimeoutMillis`, `idleTimeoutMillis` and an `error` handler. 0 failures afterwards. |
| 6 | Medium (at scale) | **Pure-JS `bcryptjs` froze the whole server** during a login burst (every request waited behind ~260 ms of main-thread CPU per login). | Native `bcrypt` (worker threads) with automatic fallback to `bcryptjs`; health pings stay at 1-2 ms during the burst. |
| 4 | Low | Oversized JSON body returned 500 instead of 413. | `errorHandler` maps `entity.too.large` and other 4xx http-errors. |

## Security properties verified

* Exactly one super admin: second grant rejected by the DB trigger, removal rejected, bootstrap idempotent, no API can promote or disable the super admin.
* JWT: forged signature, `alg=none`, expired, wrong secret, and a *valid* token that lies about its roles are all refused; roles and status are re-read from the DB so a revoked or disabled admin loses access on the next request.
* Region isolation: an admin gets 404 for another region's student on every student endpoint, cannot widen scope with `adminId` / `unassigned`, cannot change regions, cannot touch other admins or the super admin.
* Refresh tokens: stored only as SHA-256, rotated, reuse refused, 6 parallel refreshes -> exactly one winner, logout revokes.
* SQL: every filter value is a bind parameter (a `'; DROP TABLE users; --` search is harmless); `size` and `offset` are always integers.
* Errors never leak internals (stack, table names) on unexpected failures.

## Concurrency and scale

* 8 parallel approvals -> exactly 1 success, 7 x 409, 1 audit row, 1 notification.
* 4 parallel "assign admin to the same region" calls -> no 500s, exactly one active owner, each student in exactly one cohort.
* 5,000 students in one region (PostgreSQL 16, local): cohort sync 93 ms, page of 100 in 53 ms, pending list 18 ms, search 56 ms.

## Load test: 1000 users logging in at the same instant

Environment: **1 CPU core shared by the load generator, Node and PostgreSQL** (so these numbers are the pessimistic floor; a
normal laptop or server with more cores is proportionally faster). `scripts/load-test-login.js`, native bcrypt.

| Scenario | OK / total | Wall time | Throughput | p50 | p95 | Server stayed responsive |
|---|---|---|---|---|---|---|
| 1000 users, all at once, bcrypt cost 12 | **1000 / 1000** | 210 s | 4.8 logins/s | 107 s | 199 s | yes (health ping p50 2 ms) |
| 1000 users, all at once, bcrypt cost 10 | **1000 / 1000** | 55 s | 18.3 logins/s | 28 s | 52 s | yes (1 ms) |
| 150 users, 5 at a time, cost 12 | **150 / 150** | 32 s | 4.7 logins/s | 1.2 s | 1.3 s | yes (3 ms) |
| Authenticated call after login (1000 users) | 1000 / 1000 | 1.4 s | 700 req/s | 0.9 s | 1.2 s | |

Before the fixes (bcryptjs, cost 12, 200 users at once): 54 s wall time with the whole server frozen; at 1000 users 9 requests failed with 500.

Reading the numbers: a login costs about 200 ms of CPU by design (that is what makes stolen password hashes hard to crack), so
capacity is roughly **cores x 5 logins/s at cost 12**. 1000 simultaneous logins are fully served and never fail, but on 1 core the
last user waits 3.5 minutes. With 8 cores expect roughly 25-30 s; with cost 10 about 7 s. For a real exam / class start, plan for
this: stagger the start, add cores or instances behind a load balancer, or lower the cost to 10 (still within OWASP's minimum).

## Known gaps (not covered / not built)

* No rate limiting or lockout on `/auth/login`. Put a limiter (e.g. `express-rate-limit`) in front before production.
* Refresh-token reuse is refused, but a reuse does not revoke the whole token family.
* The Excel export is tested for structure and SQL validity, but with zero submissions or contest standings (those flows are outside this module).
* Tests run on one PostgreSQL version; the load test ran on a single-core sandbox (multi-core and multi-instance scaling is extrapolated, not measured); no browser / frontend tests.
* Candidate registration, problems, contests, tracks and `POST /admin/companies/import` are not part of this backend.
