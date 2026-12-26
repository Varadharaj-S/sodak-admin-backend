# Security report (round 3)

Scope: what happens to every security control when Redis misbehaves, plus the deployment, dependency and secret checks that could be run here.
Status: **PASS** (executed, passed) / **FAIL** / **NOT EXECUTED** (could not be run here). This is not a penetration test: no external attacker, scanner or code audit was involved.

## 1. Principle verified: no failed Redis command may grant unrestricted access
Every control that uses Redis was driven through four real faults: a **hang while the client still says `ready`** (`CLIENT PAUSE … WRITE`), a **rejected command** (`maxmemory` OOM), a **disconnect** (`CLIENT KILL`) and a **killed Redis process**. "Strict" = this replica's `1/REPLICA_COUNT_HINT` share of the limit.

| Control | Hang (client "ready") | Rejected (OOM) | Disconnected / killed | Breaker open | Evidence | Status |
|---|---|---|---|---|---|---|
| Rate limits: login per account, login per IP, refresh, register, Run, Submit, per-user, IP backstop (`redisRateStore.js`) | strict, including the request that timed out | strict | strict | strict, no waiting | injection "every request … strict share" (5 of 12 pass at limit 10/2); "rejected command (OOM)" (3 of 9 at 9/3); API brute force during hang: 3×401 then 429; `redis-security` (Redis killed): 3×401 then 429, registration 4 of 14, Submit 10 of 25 | PASS |
| Run admission, per process and per candidate (`admission.js`) | strict share, permits cleaned up | strict | strict | strict | "requests during a hang…" (≤ 2 of 6 admitted at share 2, 503 + `Retry-After`); 3 processes with Redis hung: peaks 3,3,3, sum 9 ≤ 9 | PASS |
| Judge0 execution capacity (`distributedSlots.js`) | local share; held leases lost when untrusted | local share | local share | local share | processes: Judge0 peak 6/6 for hang and for a disconnect storm; worker kill -9 plus hang: peak 6/6 | PASS (against the **mock**) |
| Leaderboard cache (`sharedCache.js`) | answers from the loader | same | same | same | "shared cache during a Redis hang" (not a security control; availability only) | PASS |

Controls that **do not depend on Redis** and were exercised with Redis dead: password verification and JWT checks (forged secret, `alg: none`, expired, garbage, truncated tokens all 401; unauthenticated access to protected routes 401), failed-login lockout and the per-candidate pending-submission cap (PostgreSQL), idempotency keys (PostgreSQL), hidden-testcase redaction in results (hidden cases expose only their verdict; checked in `test/duplicates.test.js`).

### Before / after (same attacks, Redis dead)
The tests in `test/redis-security.test.js` were also run against the **original** code from before round 2: all 14 brute-force logins returned 401 (never throttled), 24/24 credential-stuffing attempts, 14/14 mass registrations, 34/34 Runs, 25/25 submissions and 6/6 simultaneous Runs were admitted. With the current code each of these is stopped (PASS, 13/13).

### Mutation evidence (the tests can fail)
Re-introducing each defect made the named test fail: M1 unscaled fallback count, M2 ignored renewal result, M3 non-idempotent permit id, M4 breaker never opens, M5 no lease-expiry enforcement, M6 leaked admission permit, M7 no fair-share cap, M8 leaked abandoned lease: 8/8 detected.

## 2. Transport and proxy
| Check | Result | Evidence |
|---|---|---|
| TLS 1.2/1.3 only; TLS 1.0/1.1 refused by the server (not just the client) | PASS | `test/https-proxy.test.js` (real `deploy/nginx.conf`, nginx 1.24): protocol-version alert; a deliberately weak nginx is flagged by the same check |
| HSTS: exactly one header, `includeSubDomains`, 2 years | PASS | same |
| Plain HTTP only redirects; credentials posted over HTTP never reach the API | PASS | same |
| Forged `X-Forwarded-For` / `X-Forwarded-Proto` ignored at the edge | PASS | same (12 forged addresses still rate-limited as one) |
| API refuses plain HTTP itself; redirect target is the configured origin, never the `Host` header | PASS | `https-proxy` + earlier smoke (hostile `Host` ignored) |
| `/metrics` not served through nginx | PASS | `test/https-proxy.test.js` |
| 413 for oversized bodies at the edge | PASS | same |
| CA-issued certificate, OCSP stapling, `nginx:1.27` image | NOT EXECUTED | self-signed certificate and nginx 1.24 only; the `http2` listen flag logs a deprecation notice on nginx ≥ 1.25.1 |

## 3. Deployment configuration, dependencies and secrets
| Check | Result | Evidence |
|---|---|---|
| Deployment gate (`scripts/check-deploy-security.mjs --audit`) | PASS | 32 passed, 1 warning, 0 failed; the warning (D11) is Judge0's privileged container, an accepted and documented risk |
| The gate fails when a protection is removed | PASS | 25 mutation tests in `test/deploy-security.test.js` |
| `npm ci` from the lockfile, then `npm audit` (production and dev) | PASS | 132 packages, 0 vulnerabilities reported for both |
| `npm audit signatures` | NOT EXECUTED (inconclusive) | printed nothing within 60 s |
| `prom-client` deprecation notice | OPEN | no vulnerability; a replacement package is suggested upstream; not migrated |
| Secret scan of the tree (private keys, cloud/GitHub/Slack tokens) | PASS | no matches; `.env`, `*.pem`, `judge0.conf` are excluded from the archive and images |
| Docker Compose renders and refuses to render without required secrets | PASS | standalone Compose v2.29.7 `config`; containers were not started (NOT EXECUTED) |

## 4. Residual risks (all open)
1. **During a Redis failure** a candidate who reaches different replicas can obtain up to N times the *per-replica* share of a rate limit. Failed-login lockout (PostgreSQL) still applies. Accepted trade-off against refusing sign-ins during a cache outage.
2. **`REPLICA_COUNT_HINT` / `EXPECTED_*_REPLICAS` must match the real fleet.** Understating them weakens the strict share; the compose file derives them from `API_REPLICAS` / `WORKER_REPLICAS`.
3. **Judge0 runs privileged** (required by its sandbox). It must stay on an isolated host, bound to `127.0.0.1`, behind its auth token. Real Judge0 was not tested here.
4. **`X-Forwarded-Proto` is trusted from whoever connects to the API port.** The port must never be published (compose publishes only nginx).
5. Password hashing is deliberately expensive (scrypt N=2^15, r=8, p=3, about 0.1–0.3 s of CPU each on this machine). Sign-in storms are limited by the rate limits, but sizing for a 1,000-user sign-in window needs real hardware (see `PERFORMANCE_REPORT.md`).
6. No external penetration test, fuzzing, or dependency provenance verification was performed.
