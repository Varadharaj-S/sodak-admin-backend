# Performance report (round 3)

**Bottom line: no valid 1,000-user or soak measurement exists yet.** The only load runs available were on a 1 vCPU / 4 GB sandbox with a **mock** Judge0. They are useful for correctness under concurrency and as a regression check of the Redis changes. They are **not** capacity numbers and **must not** be used as evidence of real Judge0 or production performance.

| Requested verification | Status | Reason |
|---|---|---|
| 1,000-user synchronized contest (`PROFILE=sync`) on suitable infrastructure | **NOT EXECUTED** | No suitable infrastructure available |
| 30-minute soak (`PROFILE=soak`, 37 minutes with ramp) | **NOT EXECUTED** | A 37-minute 1,000-VU run on one shared core would measure the sandbox |
| Real Judge0 capacity (`scripts/judge0-capacity.mjs`) | **NOT EXECUTED** | No Docker / privileged containers here |
| 1,000-user simultaneous burst (tokens issued beforehand), sandbox + mock Judge0 | **EXECUTED, FAIL** (thresholds), integrity PASS | below |
| 1,000-user `sync` including the sign-in phase, sandbox | **EXECUTED, INVALID** | one core cannot absorb 1,000 scrypt sign-ins; a first attempt lost ~370 sign-ins, the next two were cut off (one by a sandbox suspension) |

## 1. What was run (and its limits)
- Stack: `loadtest/local-stack.sh`: nginx (TLS, the real `nginx.conf`) → 2 API replicas → PostgreSQL 16 + Redis 7 ← 2 workers + 1 scheduler → Judge0 **mock**. Everything, including k6, shared **one** CPU core (load average about 10).
- Profile: `PROFILE=sync`, 1,000 VUs, tokens issued beforehand (`scripts/issue-loadtest-tokens.mjs`, 1,000 sign-ins in 333 s at concurrency 3, 0 failed) so that the sign-in cost does not hide the burst; all 1,000 users then open the problem list, Run, Submit, wait for the verdict and read the leaderboard **in the same instant**. Clients retry a refused Run up to 8 times.
- The mock enforces time limits with a wall-clock timer around a spawned Python process, so on an overloaded core some runs are reported `TLE`. Real Judge0 limits CPU time; this was not verified against real Judge0.

## 2. Results of the latest burst (code of round 3)
Latencies in milliseconds, measured by k6 from the same machine:

| Metric | p50 | p90 | p95 | p99 | max |
|---|---|---|---|---|---|
| All HTTP requests | 2,824 | 6,516 | 11,388 | 21,205 | 32,570 |
| Contest overview page | 5,184 | 10,177 | 11,088 | 11,662 | 11,862 |
| First problem page | 8,218 | 8,638 | 8,736 | 8,989 | 12,508 |
| Leaderboard | 17 | 184 | 1,369 | 3,095 | 5,271 |
| Submit accepted (202) | 41 | 6,639 | 7,815 | 12,787 | 13,680 |
| Time to verdict | 3,082 | 20,751 | 22,903 | 27,105 | 28,039 |

| Quantity | Value |
|---|---|
| Requests / duration / throughput | 12,263 requests in about 110 s, **110.7 req/s** |
| Transport or unexpected-status failures (k6's `http_req_failed`) | **0** of 12,263 |
| Refused with 429/503 and `Retry-After` (backpressure, expected) | 7,224 |
| Users whose Run never got through within 8 retries (`lost_submissions`) | **793 of 1,000** → threshold `count==0` **FAILED** |
| `backpressure_responses` threshold (`count<200`) | **FAILED** (7,224) |
| Submissions accepted / completed | 207 / 207 (199 `ACCEPTED`, 8 `TLE` from the mock's wall-clock timer) → `unexpected_verdicts` threshold **FAILED** |
| Database connections (PostgreSQL, whole fleet) | peak **37** (declared fleet maximum 2×15 + 2×7 + 3 = 47) |
| Redis Run permits held cluster-wide | peak **128** = `RUN_GLOBAL_MAX_INFLIGHT` |
| Judge0 capacity leases in Redis | peak **14** of 16 (`JUDGE0_GLOBAL_MAX_BATCHES`) |
| Concurrent batches seen by the Judge0 **mock** | peak **15** (limit 16) |
| Queue depth | peak 20 waiting submissions |
| Host load average | about 10 on 1 vCPU |

**Integrity (server side), PASS:** 207 accepted, 207 completed, **0 open, 0 duplicate results**, exactly 6 results on every submission (one per testcase). Limits held exactly; nothing was lost or duplicated.
**Capacity, FAIL:** only 207 of 1,000 users completed Run + Submit inside the script's retry window. The same shape appeared in the earlier burst (203 completed). Latency is dominated by CPU saturation of the single shared core.
Not captured: admission/lease metric counters of the API processes (the stack processes were stopped by the sandbox before they could be scraped).

## 3. What these numbers mean for sizing
- Interactive Runs are limited by design to `JUDGE0_GLOBAL_MAX_BATCHES − JUDGE0_SUBMISSION_RESERVED_BATCHES` concurrent batches (12 of 16 by default) and `RUN_GLOBAL_MAX_INFLIGHT` (128). With clients that retry 8 times, a real 1,000-user Run burst may still see many 503s **unless real Judge0 throughput is high**. Whether the defaults are right can only be decided with real Judge0.
- At the default compose sizing a replica may use 16 / 4 = 4 Judge0 batches and 128 / 2 = 64 Runs at once (fair share, see `PRODUCTION_AUDIT.md` R-09).

## 4. How to produce a valid result (not done yet)
1. Hardware: separate machines for k6, the stack and Judge0 (Judge0 needs its own isolated host); record CPU/RAM of each.
2. Real Judge0 ≥ 1.13.1, sized first with `node scripts/judge0-capacity.mjs`; set `JUDGE0_GLOBAL_MAX_BATCHES` from that result (and ≥ the number of API+worker replicas).
3. `node scripts/check-db-capacity.mjs --api N --worker M --scheduler 1` and `node scripts/check-deploy-security.mjs --url …`.
4. `node scripts/prepare-loadtest.mjs 1000 --starts-in 600`, then `k6 run -e PROFILE=sync -e USERS=1000 -e SPREAD=540 -e SUBMIT_AFTER=15 --summary-trend-stats "min,med,avg,p(90),p(95),p(99),max" --summary-export result.json loadtest/contest.k6.js`; then `PROFILE=soak` (37 minutes).
5. Record from `result.json`: p50/p95/p99 per metric, throughput, error rate, `lost_submissions`, `unexpected_verdicts`; from Prometheus: `db_server_connections`, `judge0_slots_in_use` vs `_limit`, `submission_queue_oldest_age_seconds`, `redis_breaker_state`, `judge0_lease_events_total`.
6. Accept only if every k6 threshold passes **and** the server-side checks (no open, duplicate or missing results) pass.
