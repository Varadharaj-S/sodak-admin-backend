# Sodak Problem Editor (candidate side)

Node.js + Express backend and a plain HTML/CSS/JS client for the candidate flow:
**problem list → click a problem → problem statement + code editor → Run → Submit → verdict.**

## How Judge0 fits in (the "link" question)

Judge0 is not a function or library you can import into Node. It is a separate open-source program (a web service with its own workers and a sandbox)
that runs untrusted code safely. So "using Judge0" always means: Judge0 is running somewhere, and this backend calls it over HTTP.

That address is **not** something you or your users manage. On your server, Docker runs Judge0 right next to the API, and the API reaches it by an
internal name (`http://judge0-server:2358`) that exists only inside the server's private Docker network. Users only open your website;
they never see or connect to Judge0. You start everything with one command and never touch the address again.

## Deploy on your server (one command)

You need a **Linux server with Docker** (Judge0 does not run on Windows or on shared hosting without Docker).

```bash
# 1. upload and unzip the project on the server, then:
cd sodak-problem-editor
node scripts/init-secrets.js          # or: docker run --rm -v "$PWD":/app -w /app node:22-alpine node scripts/init-secrets.js
# put your TLS certificate in deploy/certs/fullchain.pem and deploy/certs/privkey.pem  (rehearsal only: sh scripts/make-dev-cert.sh)
# edit .env: PUBLIC_ORIGIN=https://your.domain, API_REPLICAS, WORKER_REPLICAS, PG_MAX_CONNECTIONS
node scripts/check-db-capacity.mjs --api 2 --worker 2 --scheduler 1 --max-connections 200    # proves the fleet fits PostgreSQL (see "Production hardening")
docker compose up -d --build          # migrate (one-shot) -> nginx (TLS) + API + worker + scheduler + PostgreSQL + Redis + Judge0 + db-backup

# 2. check it
docker compose ps
curl https://your.domain/api/v1/health        # "status":"ok", "judge0":{"reachable":true}, "redis":"up"
node scripts/check-deploy-security.mjs --url https://your.domain --http-url http://your.domain   # configuration + live HTTPS checks
```

Open `https://<your-server>` (that is nginx, terminating TLS). Port 80 only redirects to HTTPS. The replica count is `API_REPLICAS` / `WORKER_REPLICAS` in `.env`; after changing it run `docker compose up -d && docker compose exec nginx nginx -s reload`.

What the compose file starts:

| Container | Purpose | Reachable from |
|---|---|---|
| `nginx` | the only public entry point: terminates TLS (443), redirects 80 to HTTPS, spreads traffic over every `api` replica | the internet (ports 80 and 443) |
| `migrate` | one-shot job: applies pending schema migrations before anything else starts | exits when done |
| `db-backup` | logical backup every 6 h, each one restored into a scratch database and verified | `app-db` only |
| `api` | this backend + the web pages (stateless, `API_REPLICAS`) | `nginx` only |
| `worker` | judges submissions (`WORKER_REPLICAS`) | no network access needed |
| `scheduler` | contest lifecycle and housekeeping (run exactly one) | no network access needed |
| `app-redis` | shared rate-limit counters, Run admission permits, Judge0 execution slots, leaderboard cache | `api`, `worker` |
| `app-db` | PostgreSQL for users, problems, submissions | `api` only |
| `judge0-server`, `judge0-workers`, `judge0-db`, `judge0-redis` | Judge0 CE v1.13.1 | `api` only (port 2358 is bound to 127.0.0.1 of the server) |

Production behaviour: no demo account is created, `JWT_SECRET` is required (32+ characters, generated for you), roles and languages are always created,
sample problems load on the first start only (`SEED=false` in `.env` to skip), and data lives in Docker volumes (`app-data`, `judge0-data`).

**cgroup v1 requirement:** Judge0 v1.13.1's sandbox needs cgroup v1. Ubuntu 20.04 normally has it. On newer systems (Ubuntu 22.04+, Debian 11+) add
`systemd.unified_cgroup_hierarchy=0` to `GRUB_CMDLINE_LINUX` in `/etc/default/grub`, run `sudo update-grub`, reboot. If submissions fail with sandbox/isolate errors in
`docker compose logs judge0-workers`, this is the reason.

Backups: automatic, see "Production hardening" below. Update: upload the new files, run `docker compose up -d --build` again (the `migrate` job applies any new schema migration first).

## Run it on your own laptop (development)

```bash
npm install
npm run setup    # creates secrets, starts only Judge0 with Docker, waits until it is ready
npm start        # http://localhost:3000   (demo login: demo@sodak.dev / demo12345)
```

The database needs no setup here: it uses an embedded PostgreSQL (PGlite) in `.data/`. For your own PostgreSQL set `DATABASE_URL=postgres://...` in `.env`
(the same `db/schema.sql` is applied on first start).

If Judge0 is not running, the app still starts, says so clearly in the log and on `GET /api/v1/health` (`"status": "degraded"`),
`run` answers **503** with `Retry-After`, and submissions wait safely in the queue (no retry attempts are used up). When Judge0 comes back
the app notices within 15 seconds and continues by itself.

## Judge0 details

[Judge0 CE](https://github.com/judge0/judge0) runs submitted code in an isolated sandbox. This project pins **v1.13.1**
(earlier versions have known critical security vulnerabilities, so do not downgrade).

`npm run setup` does these steps for you on a development machine (run them one by one if you prefer):

```bash
npm run init          # creates judge0/judge0.conf and .env with random secrets
npm run judge0:up      # starts judge0 server + workers + postgres + redis (docker compose), API on http://localhost:2358
npm start              # banner should say: judge0 ... connected
```

Already have Judge0 CE v1.13.1 on a Linux VPS or another machine? Skip `npm run setup` and set `JUDGE0_URL`, `JUDGE0_AUTH_TOKEN` (and `JUDGE0_AUTH_HEADER` if you changed it) in `.env`.

Requirements and gotchas:
- Needs **Docker + Docker Compose** on **Linux or macOS** (Judge0 does not support Windows; on Windows run it on a Linux VM or WSL2 Linux host and point `JUDGE0_URL` at it).
- Judge0 v1.13.1 needs **cgroup v1**. On Linux with cgroup v2 (most current distros), add `systemd.unified_cgroup_hierarchy=0`
  to `GRUB_CMDLINE_LINUX` in `/etc/default/grub`, run `sudo update-grub`, then reboot. Otherwise submissions fail with sandbox errors.
- The containers run `privileged` (Judge0 needs it for its sandbox). Keep port 2358 private to your server and keep the `X-Auth-Token` on.
- `npm run judge0:logs` shows server and worker logs. `npm run judge0:down` stops everything.
- Language ids in the `languages` table (`judge0_language_id`) are Judge0 CE v1.13.1 ids: Python 71, JavaScript 63, C++ 54, C 50, Java 62.
  The startup check warns if Judge0 does not know one of them. Add more languages by inserting rows into `languages` and `problem_languages`.

How the app talks to Judge0 (`src/execution/judge0Adapter.js`): all testcases of a run or submit go in one `POST /submissions/batch`
(base64 encoded, max 20 per batch), then the adapter polls `GET /submissions/batch` until every testcase finishes. Compile errors (status 6),
time limit (5) and runtime errors (7 to 12) are mapped to the verdicts the API returns. If Judge0 is down, the run returns a
`Judge0 error: ...` message instead of crashing.

## API (all under `/api/v1`)

| Method | Path | Auth | Purpose |
|---|---|---|---|
| POST | `/auth/register`, `/auth/login` | public | Create account / sign in, returns access + refresh token |
| POST | `/auth/refresh`, `/auth/logout` | refresh token | Rotate refresh token (reuse is detected) / revoke |
| GET | `/me` | yes | Current user |
| GET | `/problems` | public | Catalog. Query: `difficulty`, `tag`, `company`, `search`, `cursor`, `limit`. Adds `progress` when signed in |
| GET | `/problems/:slug` | public | Statement, constraints, languages, **sample** testcases only |
| PUT | `/me/problems/:slug/language` | yes | Save preferred editor language |
| POST | `/problems/:slug/run` | yes | Run samples, or `customInput`. Stores a run with `source_hash` |
| POST | `/problems/:slug/submissions` | yes | Queue an official submission. Needs `verifiedRunId` of a passing run for the same code, else **409**. Returns **202** + `Location` right away; optional `Idempotency-Key` header makes retries safe |
| GET | `/problems/:slug/submissions` | yes | My submissions, newest first. Query: `limit`, `cursor` |
| GET | `/submissions/:submissionId` | yes | Status `QUEUED → PROCESSING → COMPLETED/FAILED`, verdict, per-testcase result (hidden redacted). Owner only. `?wait=20` long-polls until judging finishes |
| GET | `/languages`, `/tags`, `/companies` | public | Lookups |
| GET | `/companies/:slug/problems` | public | Company-wise problems |

Errors always look like `{ "error": { "code", "message", "details?" } }`
(400 validation, 401 auth, 403 forbidden, 404, 409 `RUN_REQUIRED`, 422 `IDEMPOTENCY_KEY_REUSED`, 429 rate limit / `ACCOUNT_LOCKED` / `TOO_MANY_PENDING` with `Retry-After`, 503 runner busy).
Every response carries `X-Request-Id`; send your own `X-Request-Id` to trace a call through the logs.

## Performance (what changed and what it measured)

| Area | Before | Now |
|---|---|---|
| Submit | request waited for every testcase to run | saved as `QUEUED`, answered in ~10 ms, judged by a database-backed worker queue (`FOR UPDATE SKIP LOCKED`, retries with backoff, stale-job recovery after a crash) |
| Testcases | run one after another | one batch request per submission, Judge0's workers run them in parallel; `JUDGE0_MAX_PARALLEL_BATCHES` protects Judge0's queue |
| Saving results | one INSERT per testcase | one multi-row INSERT, saved together with the verdict in one transaction |
| Catalog list | two `EXISTS` checks per row | page first, then one indexed lookup per returned row (13 ms to 1 ms at 5k problems and 50k submissions) |
| Lists | mixed | every list (problems, company problems, my submissions) uses the keyset **Iterator** (`utils/keysetIterator.js`): `hasNext()/next()`, cursor pagination, no OFFSET |
| Register / login | 6 round trips, bcrypt on the main thread | 1 statement for user + profile + role; scrypt (OWASP parameters) in the thread pool; no re-fetching |
| Reads | every request hit the DB | TTL caches for problem content, counts and lookups; `Cache-Control` + ETag on lookups; gzip |
| Database | default pool | tuned pool (`DB_POOL_MAX`), statement timeout, pool error handler, slow-query log, graceful shutdown |

Measured with `scripts/loadtest.mjs` on a 1-core sandbox, 6 testcases of ~150 ms each. These numbers were taken with the in-process development runner that has since been removed, so treat them as a comparison of the queueing design, not of Judge0 itself (Docker was not available here, so real Judge0 timings were not measured):

| | Before | Now (defaults) | Now (`WORKER_CONCURRENCY=4`, more parallel runs) |
|---|---|---|---|
| Submit API answers in | 1023 ms | ~10 ms | ~10 ms |
| Verdict ready after | 1023 ms | ~410 ms | ~250 ms |
| 8 users submit at once: API p95 | 1313 ms | ~66 ms | ~79 ms |
| 8 users submit at once: last verdict | 1322 ms | ~3050 ms | ~1570 ms |

The last row is the trade-off: the old version started every submission at once (fine for 8, but unbounded, so a rush can exhaust the machine).
The queue is bounded on purpose. On a bigger server raise `WORKER_CONCURRENCY` and give Judge0 more workers.
Catalog throughput on an 8-problem database is about the same as before (the saving shows up with a large catalog, see the table above).

Review suggestions not applied as written: `idx_testcases_problem_order` already exists (the `UNIQUE (problem_id, execution_order)` constraint creates it),
and the extra `problem_languages` index has no query that needs it. Redis/BullMQ is not required yet because the queue lives in PostgreSQL;
move to it if you need several API servers with very high job volume.

## Security

- **JWT:** HS256 pinned on sign and verify (blocks `alg: none`), `iss`/`aud`/`jti` claims, 15 minute access token, refresh tokens stored only as SHA-256 hashes, rotated on every use,
  atomically claimed (two simultaneous refreshes cannot both win), and reuse of an old token revokes the whole token family.
- **Production guard:** with `NODE_ENV=production` the server refuses to start unless `JWT_SECRET` is 32+ random characters.
- **Passwords:** scrypt, per-user salt, constant-time compare. Unknown emails cost the same time as wrong passwords.
- **Brute force:** per-IP rate limits, plus account lockout after `LOGIN_MAX_FAILURES` wrong passwords (`429` with `Retry-After`).
- **Abuse limits:** per-user run/submit rate limits, `MAX_PENDING_PER_USER` queued submissions (atomic), Run admission control, 200 KB body limit, 64 KB code limit, generous per-IP backstop.
- **Browser:** strict CSP and security headers (helmet), CORS closed by default (`CORS_ORIGIN` opens named origins), API responses `no-store`.
- **Data:** hidden testcases and reference solutions never leave the server; submissions are visible to their owner only; case-insensitive unique email enforced by the database.
- Code runs only inside Judge0's isolated sandbox. Keep port 2358 private and keep `AUTHN_TOKEN` on.

## Production hardening (final gap-fix round)

Each item says what it does, how it was verified, and what it does **not** do.

### 1. Run admission is coordinated across all API replicas (Redis)
`RunAdmission` (`src/execution/admission.js`) keeps one lease per Run in Redis (a sorted set scored with the permit's expiry, all in one atomic Lua script). Three limits apply, in this order:
per process (`RUN_MAX_INFLIGHT`, `RUN_MAX_PER_USER`, checked synchronously), **cluster-wide** (`RUN_GLOBAL_MAX_INFLIGHT`), and **per candidate across the cluster** (a candidate cannot multiply `RUN_MAX_PER_USER` by reaching different replicas).
A replica that crashes cannot release its permits, so they expire by themselves after `RUN_PERMIT_SECONDS`. *Verified:* four separate OS processes against a real Redis never held more than the global limit (`test/distributed.test.js`).

### 2. Judge0 execution capacity is global
`DistributedSlots` (`src/utils/distributedSlots.js`) leases one Redis slot per batch sent to Judge0, from **every** API and worker process: `JUDGE0_GLOBAL_MAX_BATCHES` is the cluster-wide number of concurrently executing 20-testcase batches
(`JUDGE0_MAX_PARALLEL_BATCHES` still caps a single process). `JUDGE0_SUBMISSION_RESERVED_BATCHES` (default a quarter) are never given to interactive Runs, so Run traffic cannot starve official submissions. Slots are renewed while a batch runs and expire if a replica dies.
*Verified:* three replicas, 30 batches: **without** coordination the Judge0 mock saw 12 concurrent batches against an intended 4; **with** it, at most 4, all 30 completed.
Size the number with `scripts/judge0-capacity.mjs` against your real Judge0: the sandbox here has no real Judge0.

### 3. Redis outage: nothing fails open
Before, an unreachable Redis let every rate limit through (unlimited password guessing, registration, Run, Submit). Now, while Redis is down each replica counts in its own memory with a **stricter** limit: `limit / REPLICA_COUNT_HINT`
(defaults to `EXPECTED_API_REPLICAS`; the Judge0 share divides by API + worker replicas), and Run admission and Judge0 slots take the same 1/N share of the global budget, so the whole fleet stays within the intended limit.
Failed-login lockout lives in PostgreSQL and is unaffected. Token verification never used Redis. `/api/v1/health` reports `"redis":"degraded"`; alert on `redis_up == 0`.
Trade-off, chosen deliberately: during an outage capacity is reduced and a candidate who hits different replicas can reach up to N times the *per-replica* share; the alternative (refusing logins when Redis is down) would turn a cache outage into a contest outage.
*Verified:* with Redis killed mid-run, the same attacks that all succeeded on the old code (14/14 brute-force attempts, 24/24 credential-stuffing attempts, 14/14 mass registrations, 34/34 Runs, 25/25 submissions, 6/6 simultaneous Runs) are now stopped (`test/redis-security.test.js`).

### 4. HTTPS and secure proxy behaviour
`deploy/nginx.conf` terminates TLS 1.2/1.3 (AEAD ciphers, no session tickets), redirects port 80 to HTTPS, sends one HSTS header, hides its version, **overwrites** `X-Forwarded-For`/`-Proto` (a client cannot fake its address or claim HTTPS), limits body size and slow clients, and does not expose `/metrics`.
The API itself also refuses plain HTTP in production (`FORCE_HTTPS`; health probes excepted) and redirects GETs only to the configured `PUBLIC_ORIGIN`, never to a request's `Host` header. It refuses to start with `FORCE_HTTPS` and no `TRUST_PROXY`.
**You must supply the certificate** (`deploy/certs/fullchain.pem`, `privkey.pem`, e.g. from Let's Encrypt/certbot); nothing here issues or renews one. The API port must never be published: `X-Forwarded-Proto` is trusted from whoever connects to it (compose publishes only nginx).
If a cloud load balancer or CDN sits in front of nginx, configure the real-IP module (comment at the top of the file).
*Verified* with the real `nginx.conf` and the real API over TLS (`test/https-proxy.test.js`): redirect, HSTS, TLS 1.0/1.1 refused, spoofed headers ignored, direct plain-HTTP access refused, 413 on oversized bodies. Not verified: a CA-issued certificate, OCSP stapling, behaviour inside the `nginx:1.27` image (tested with nginx 1.24; the `http2` listen flag logs a harmless deprecation notice on 1.25.1+).

### 5. Versioned migrations
`db/migrations/NNNN_name.sql` replaces the single schema file. `npm run migrate` (and the compose `migrate` job; processes also migrate at start unless `AUTO_MIGRATE=false`) applies pending files in order, each in its own transaction, under a PostgreSQL advisory lock, and records a SHA-256 checksum.
An applied file that was edited is refused; a database newer than the code is refused (`ALLOW_NEWER_SCHEMA=true` for rolling deploys); databases created by earlier releases are adopted as `0001`. `npm run migrate:status` / `migrate:verify` (exit code 1 unless fully applied) are deploy gates.
Rules: never edit an applied file; make changes backwards compatible (add, then migrate, then remove) because old and new replicas overlap during a rolling deploy. Migrations have no automatic "down": restore from backup instead.

### 6. Backups and restore verification
The `db-backup` service runs `scripts/backup-loop.sh`: `pg_dump` (custom format) -> checksum -> **restore into a scratch database** -> verify (checksum, archive readable, migrations match this release, every table readable, no orphaned rows) -> drop the scratch database, every `BACKUP_INTERVAL_SECONDS` (6 h). Its healthcheck turns unhealthy when verification fails or goes stale; alert on it.
Retention: `BACKUP_RETENTION_DAYS`, never fewer than `BACKUP_KEEP_MIN` dumps. **Limits:** this is a logical snapshot, so the recovery point is the time of the last dump (up to 6 h of submissions): it is **not** point-in-time recovery (that needs WAL archiving, not included).
The dumps sit on a Docker volume on the same host: copy them off the server (`BACKUP_POST_HOOK`, e.g. `rclone copy "$BACKUP_FILE" remote:`) or a disk failure takes data and backups together. Restore by hand: `pg_restore --clean --if-exists -d <db> sodak-<time>.dump` into an empty database, then `npm run migrate:verify`.

### 7. Database connection capacity
Every replica has its own pool, so the number that matters is `API_REPLICAS x 15 + WORKER_REPLICAS x (WORKER_CONCURRENCY+3) + 3`. Each process reads the declared fleet (`EXPECTED_*_REPLICAS`, set by compose from the replica variables) and compares it with the server's `max_connections`
(minus reserved connections, `DB_HEADROOM_PCT` for rolling deploys, and `DB_EXTERNAL_CONNECTIONS` for jobs and operators). In production a fleet that does not fit **refuses to start**. Check before deploying: `node scripts/check-db-capacity.mjs --api 3 --worker 4 --scheduler 1`.
`db_server_connections{application}` shows the real use. *Measured:* 3 replicas with pool 6 under 900 requests: PostgreSQL saw exactly 18 connections. Not verified: your actual replica counts, since the declaration must match what you really run.

### 8. Backpressure and capacity monitoring
When judging cannot keep up the API sheds load instead of queueing forever: practice submits get `503 SERVICE_BUSY` + `Retry-After` above `QUEUE_SHED_PRACTICE_DEPTH`, and every new submit above `QUEUE_MAX_DEPTH`; contest submissions are shed last; a retry of an already accepted submission (same `Idempotency-Key`) is never shed; nothing shed is stored.
New metrics: `submission_queue_oldest_age_seconds` (the clearest sign judging is behind), `submission_queue_depth`, `submission_processing`, `submission_backpressure_rejected_total{kind}`, `run_admission_inflight/limit{scope}`, `judge0_slots_in_use/limit{scope}`, `judge0_slots_waiting`, `judge0_slot_wait_seconds`, `worker_active_jobs`, `db_server_connections`, `redis_up`.
`deploy/prometheus-alerts.yml` has 12 starting-point alert rules (validated as YAML here, **not** executed in Prometheus: tune the thresholds from your own load test).

### 9. Redis failure handling and capacity-lease safety (round 3)
**Every Redis command goes through `RedisGuard` (`src/config/redis.js`).** It adds a command timeout of its own, so a Redis that is hung (frozen process, `CLIENT PAUSE`, saturated network) is detected **although the client still reports `ready`**, and a circuit breaker: after `REDIS_BREAKER_THRESHOLD` (3) consecutive failures (timeout, rejection such as OOM/READONLY, disconnect) Redis is *degraded*: nothing waits for a timeout any more and every limit uses its strict local share. After a cool-down (`REDIS_BREAKER_COOLDOWN_MS`, doubling up to `REDIS_BREAKER_MAX_COOLDOWN_MS`) one probe **write** is allowed (not `PING`, which keeps working while writes are rejected); success closes the breaker, and a background probe does this even with no traffic. Retries are bounded (`REDIS_RETRIES`, default 1) and only for idempotent commands.
Every protection fails *closed*: rate limits count the failed request in memory scaled by `REPLICA_COUNT_HINT` (so the request that suffered the timeout is judged by the strict limit too); Run admission and Judge0 slots take `global / replicas`; none of these paths can return "allow" because a command failed. `GET /api/v1/health` reports `redis: up|degraded`; metrics: `redis_breaker_state`, `redis_command_failures_total{reason}`, `redis_state_transitions_total{to}`.
**Judge0 capacity leases (`src/utils/distributedSlots.js`)** have an explicit lifecycle, counted in `judge0_lease_events_total{event}`: `acquired`, `renewed`, `renew_failed`, `renew_zero`, `expired`, `lost`, `released`, `release_deferred`, `redis_down`, `redis_recovered`, `fallback_acquired`. A lease is trusted only until `validUntil`, computed from when the last successful renewal was *sent* minus a safety margin; an exact timer declares it lost at that instant. A renewal that returns **0** (the lease vanished) also means lost: it is never silently re-created. A lost lease aborts `release.signal` with `SlotLeaseLostError`, so the batch stops instead of running on capacity the cluster no longer counts; the adapter turns that into a retryable `503 SERVICE_BUSY` (a Run) or a requeue (a worker), never into a verdict. Acquire uses one permit id for all retries and an idempotent script (no duplicate slot after a lost reply); a possibly-created lease is removed as soon as Redis answers; `release()` can be called any number of times; unsent releases are retried on recovery and otherwise expire.
**Fair share:** a replica never runs more than `global / replicas` batches (or Runs) at once, even while Redis is healthy; at the default sizing this equals the old per-process default. That makes (leases held + fallback permits), summed over all replicas, stay within the global limit even at the instant Redis fails. Keep `JUDGE0_GLOBAL_MAX_BATCHES >= API+worker replicas` (each replica needs at least one slot; a warning is logged otherwise). `JUDGE0_SLOT_LEASE_SECONDS` (default 60, minimum 2) should stay at 30 or more in production.
*Limits of this design:* a lease can only be lost, not extended, during an outage longer than about `lease - safety` (about 50 s by default): batches then abort and are retried, and each retry consumes one of `MAX_ATTEMPTS` (3) before the submission ends as `INTERNAL_ERROR`. Judge0 may finish a batch it already received after its lease was lost (it cannot be recalled), so capacity can be exceeded briefly by that remaining work. A single Redis instance is assumed: Sentinel/Cluster failover was not tested. Details and test evidence: `docs/`.

### Tests added in this round
`distributed` (separate processes, real Redis), `redis-security` (Redis killed mid-run, then attacked), `duplicates` (80 submissions, 3 competing workers: each claimed once, executed once, no duplicate results; fencing), `migrations`, `backup-restore` (real `pg_dump`/`pg_restore`, corrupted and truncated dumps),
`db-capacity` (measured pool use), `backpressure`, `https-proxy` (real nginx), `deploy-security` (25 mutation tests, each removing one protection, which the checker must notice, plus a baseline that must pass). `scripts/check-deploy-security.mjs [--url ...] [--audit]` is the gate to run against a live deployment.

## Operations

- **Logs:** structured JSON (pino) with request ids; `authorization`, passwords and tokens are redacted. Successful requests log at `debug`; set `LOG_LEVEL=debug` to see them.
- **Metrics:** set `METRICS_TOKEN`, then scrape `GET /metrics` with `Authorization: Bearer <token>`. Includes API latency, DB query time, execution time, queue wait, queue depth, verdict counts, memory and event-loop lag.
- **Health:** `GET /api/v1/health/live` and `/api/v1/health/ready` (checks the database, reports queue depth).
- **Shutdown:** SIGTERM/SIGINT stops new requests, lets running judgements finish, then closes the database.
- **Tests:** `npm test` (198 tests; `npm run check:syntax` and `npm run audit:prod` are the syntax and dependency gates). Without extra services the embedded database is used and the tests that need a real PostgreSQL, Redis, nginx or `pg_dump` are *skipped*, not faked. For the complete set provide an **empty** throw-away database and tools: `TEST_DATABASE_URL=postgres://user:pw@host/db TEST_REDIS_URL=redis://host:6379 node --test --test-concurrency=1` (the role needs CREATEDB; `redis-server`, `nginx`, `openssl`, `pg_dump`/`psql` must be installed). They talk to `test-support/mock-judge0.mjs`, a Judge0-compatible stand-in, so no Docker is needed. The app itself never uses it.
- **Load test:** `node scripts/loadtest.mjs http://localhost:3000`.

Upgrading from the previous zip: delete `.data/` (the schema changed and passwords now use scrypt, so old accounts cannot log in).

## Contests (candidate side, 12 endpoints)

| # | Method | Path | Rule |
|---|---|---|---|
| 1 | GET | `/contests` | Upcoming, live and finished contests, newest start first. `?status=RUNNING\|SCHEDULED\|COMPLETED`, `limit`, `cursor`. Drafts and cancelled contests are hidden; private contests only show for their participants. Public (adds `isRegistered` when signed in) |
| 2 | GET | `/contests/:contestId` | Overview, `isRegistered`, `canRegister`, `canCancelRegistration`, counts and `serverTime` for an accurate countdown |
| 3 | POST | `/contests/:contestId/registrations` | `CANDIDATE`. Only inside the registration window (late registration is allowed while a running contest's window is still open). Errors: `ALREADY_REGISTERED`, `REGISTRATION_NOT_OPEN`, `REGISTRATION_CLOSED`, `CONTEST_ENDED` |
| 4 | DELETE | `/contests/:contestId/registrations/me` | Only before the contest starts. Registering again afterwards is allowed |
| 5 | GET | `/contests/:contestId/problems` | Registered only, contest running or finished. Ordered, with the contest's points |
| 6 | GET | `/contests/:contestId/problems/:slug` | Statement and samples (never hidden testcases). 404 if the problem is not part of this contest |
| 7 | GET | `/contests/:contestId/me/status` | Per problem: `SOLVED` / `ATTEMPTED` / `UNATTEMPTED`, attempts, best score, plus total score |
| 8 | POST | `/contests/:contestId/problems/:slug/run` | Only while the contest is running and the candidate has not finished |
| 9 | POST | `/contests/:contestId/problems/:slug/submissions` | **202**, judged in the background. Needs a passing run made *in this same contest*. Updates the standings when judged |
| 10 | GET | `/contests/:contestId/leaderboard` | Paged (`cursor`, `limit`). Names are shown as "First L." |
| 11 | GET | `/contests/:contestId/leaderboard/me` | Your rank, score, solved count, penalty, and number of participants |
| 12 | POST | `/contests/:contestId/finish` | Personal early exit (GAP-02). Never ends the contest for anyone else |

**Scoring.** A problem scores `points x best (score / max_score)`, so partial credit counts. `solved` = problems with an ACCEPTED submission.
**Penalty** (ICPC style) = for each solved problem, the seconds from the contest start to the first ACCEPTED, plus 20 minutes per earlier wrong attempt
(wrong answer, time limit, memory limit, runtime error; compile and judge errors do not count; unsolved problems add nothing).
**Ranking** = score high to low, then penalty low to high, then earlier last accepted time. Participants with identical values share a rank (1, 2, 2, 4).
Only submissions *made* inside the window count, even if judging finishes a little later.

**Time rules** use the database clock, and the state (`SCHEDULED`, `RUNNING`, `COMPLETED`) is derived from it on every request, so rules are exact even
if the lifecycle ticker (`workers/contestLifecycle.js`, every 15 s) is late. The ticker persists the transitions and emits `contest.started` / `contest.ended`.

**Leaderboard design (GAP-09).** `contest_standings` is a read model. A worker recomputes one participant's row from their judged submissions
inside the same transaction that saves the verdict (the participant's registration row is locked first, so parallel judging cannot lose an update).
Leaderboard pages are cached for 2 seconds and identical simultaneous requests share one query, so a new score can take up to 2 s to show on the board
(`leaderboard/me` is never cached). Measured on real PostgreSQL with 10,000 participants: about 20 ms per uncached page and per rank lookup.

**Contest problems should have `visibility = 'PRIVATE'`.** Membership in the contest grants access, so they stay out of the public catalog and cannot be
run through the practice endpoints. The sample contests (`Weekly Warm-up` running, `Sunday Sprint` upcoming, `Autumn Cup` finished) use three such problems.

Patterns: **State** (`contestState.js`), **Command** (`commands.js`: register, cancel, finish), **Chain of Responsibility** (access checks in `service.js`,
the run/submit validation chain), **Observer** (`contest.*` events), **Iterator** (contest list, leaderboard), **Repository**.
Creating, scheduling and ending contests is the author/admin side and is not part of this build: contests come from the seed or from SQL.

## Scaling for a large contest (1,000+ participants)

Each item below came from a review of this project. Where it was cheap to check, I measured the problem first (see "Evidence").

**Processes.** One codebase, three kinds of process, chosen with `ROLE`: `api`, `worker`, `scheduler` (or `all`, the default for development).
Docker Compose runs them as separate services, so web traffic and code judging scale independently:

```bash
docker compose up -d --scale worker=3     # three judging workers (also give Judge0 more capacity: scale judge0-workers)
```

The API is stateless. To run several API servers, put a load balancer in front (for example nginx with an `upstream` of the API containers) and set `TRUST_PROXY=1`.
Run exactly one `scheduler`. Do not simply raise `WORKER_CONCURRENCY` to a huge number: total judging speed is limited by Judge0's CPU, memory and workers, so scale both together and watch `submission_queue_wait_seconds`.

| Problem | What was done |
|---|---|
| Worker crash or slow worker could cause **duplicate judging** | Jobs are leased: a worker renews its lease with a heartbeat (every `LEASE_SECONDS/3`). Only expired leases are recovered, so a slow-but-alive worker keeps its job. Saving a result is **fenced** (only the current owner can save), result inserts are idempotent, and a job that keeps killing workers is failed after `MAX_ATTEMPTS` instead of looping |
| 1,000 simultaneous **Run** requests | Atomic admission control (`RUN_MAX_INFLIGHT`, `RUN_MAX_PER_USER`): excess requests get **503 / 429** with `Retry-After` immediately. Official submissions have priority over Runs for Judge0 slots, and a Run that cannot start within `RUN_QUEUE_TIMEOUT_MS` is refused instead of hanging |
| **Pending-submission limit race** | Count, deadline check and insert happen in one transaction under a per-candidate advisory lock |
| **Contest deadline race** (accepted by the API, inserted after the end) | The deadline is checked inside the INSERT itself, using the database clock; the stored `submitted_at` is the same clock reading. Rule: the deadline is the moment the database accepts the submission |
| **Rate limits blocking a whole college behind one IP** | Limits are per account. The per-IP limit is a generous backstop (`IP_LIMIT_PER_MIN=3000`). Failed logins are limited per account + IP, successful logins do not count. With `REDIS_URL`, counters are shared by every API server (without Redis they are per process) |
| Leaderboard cache only in one process | With `REDIS_URL` the 2-second leaderboard cache is shared across API servers |
| **Contest starves practice users (or the reverse)** | A contest job is scheduled as if it had been submitted `CONTEST_PRIORITY_BOOST_SECONDS` (30) earlier: contests go first, but a practice job that already waited longer is served before newer contest jobs |
| Judge0 batches of 20 testcases ran one after another | Batches run in parallel (bounded by `JUDGE0_MAX_PARALLEL_BATCHES`), results stay in order |
| Database connections | A connection budget per process (api 15, worker `WORKER_CONCURRENCY+3`, scheduler 3) and a `db_pool_connections{state="waiting"}` metric. Keep (processes x pool) below PostgreSQL's `max_connections`; add PgBouncer if you outgrow that |

The `GET /api/v1/health` response shows `judge0.reachable` and the queue depth. Useful Prometheus metrics: `submission_queue_wait_seconds`, `submission_queue_depth`,
`run_admission_rejected_total`, `worker_lease_events_total`, `db_pool_connections`, `http_request_duration_seconds`. Workers expose `/metrics` on `METRICS_PORT`.

**Judge0 capacity** is the real ceiling. Judge0 itself refuses new work with HTTP 503 when its own queue is full (see `MAX_QUEUE_SIZE` in the Judge0 documentation for your version);
this backend treats that as a temporary failure and the worker retries the submission later with a delay.

### Evidence (measured here: 1-core sandbox, Judge0-compatible mock, so these show correctness, not capacity)

- **Pending-limit race: real.** On real PostgreSQL, 10 simultaneous submits with a limit of 3 accepted **4** in one of four rounds before the fix. After the fix the test fires 9 at once, twice, and always gets exactly 3.
- **Run admission: smaller than feared.** Before: 150 simultaneous Runs against a backlog limit of 100 admitted 111 (about 10% overshoot, peak queue 101). Now the limit is exact and tested (8 users at once with a limit of 3: exactly 3 run, 5 get 503).
- **Worker takeover** is tested step by step: lease valid, heartbeat renewal, no takeover of a live worker, recovery only after expiry, old worker fenced out, crash-loop failed, graceful release.
- **Shared Redis state** is tested with two API servers on one real Redis: a 10-attempt login limit holds across both (not 10 each), and a leaderboard page cached by one server is served by the other.

### Load test status (read this before trusting any number)

Run on a **1 vCPU / 4 GB sandbox** (no Docker): k6, nginx (TLS, the real `nginx.conf`), 2 API replicas, 2 workers, a scheduler, PostgreSQL 16, Redis 7 and the Judge0 **mock** all shared one core (load average about 9 during the burst). `loadtest/local-stack.sh` reproduces it. These runs show correctness under concurrency; they are **not** capacity numbers and **not** a Judge0 test.

| Run | Result |
|---|---|
| 20 users, `smoke`, through nginx TLS | **Passed**: 357/357 checks, 20/20 solved, 0 lost submissions, 0 unexpected verdicts |
| 1,000 users, `sync`, sign-in phase spread over 150 s, then over 600 s | **Not valid.** One core cannot absorb 1,000 scrypt sign-ins (about 0.28 s of wall clock each here); hundreds timed out before the contest started. The second attempt was also cut off when the sandbox was suspended |
| 1,000 users, `sync` with pre-issued tokens (`TOKENS_FILE`), everyone presses Run then Submit at the same instant | **Failed its thresholds** (details below). Not a sign-in test |

Burst run, 1,000 simultaneous users: 12,299 requests, 0 transport failures. Server side everything accepted was handled correctly: 203 submissions accepted, **203 completed, 0 stuck, 0 duplicate results**.
Limits held exactly: Run permits in Redis peaked at **128 = `RUN_GLOBAL_MAX_INFLIGHT`**, Judge0 slots at **16 = `JUDGE0_GLOBAL_MAX_BATCHES`**, Judge0 itself saw at most 13 concurrent batches, PostgreSQL 38 connections.
What failed: only about 200 of the 1,000 users got a Run through before exhausting the script's 8 retries (3,505 refusals for capacity, 50 slot time-outs, all well-formed 503 + `Retry-After`), so `lost_submissions` was 797;
p95 for the lobby/problem pages was 8-9 s (CPU starvation); and 6 submissions were judged `TLE` because the mock times Python start-up on the wall clock on an overloaded core (real Judge0 limits CPU time; not verified against real Judge0).
**What this does and does not tell you:** the admission, slot and backpressure limits behave as designed and nothing was lost or duplicated server-side. It does *not* say whether the defaults suit your hardware. With `RUN_GLOBAL_MAX_INFLIGHT=128`,
Runs limited to `JUDGE0_GLOBAL_MAX_BATCHES - reserve` (12 of 16) concurrent batches, and clients that retry 8 times, a real 1,000-user Run burst may still see many 503s unless real Judge0 throughput is high; size these with `scripts/judge0-capacity.mjs` against your Judge0.
**Still required before a contest:** the 1,000-user `sync` profile on production-like hardware with a real Judge0, with k6 on a separate machine.

### Load testing with k6

```bash
DATABASE_URL=postgres://... node scripts/prepare-loadtest.mjs 1000     # 1,000 fixture users + one running contest, prints CONTEST_ID
k6 run -e BASE_URL=https://your-server -e CONTEST_ID=<id> -e PROFILE=smoke loadtest/contest.k6.js   # 20 users: checks the script
k6 run -e BASE_URL=... -e CONTEST_ID=<id> -e PROFILE=full  loadtest/contest.k6.js                  # ramps 100 > 250 > 500 > 750 > 1,000
k6 run -e BASE_URL=... -e CONTEST_ID=<id> -e PROFILE=spike loadtest/contest.k6.js                  # 1,000 at once
k6 run -e BASE_URL=... -e CONTEST_ID=<id> -e PROFILE=soak  loadtest/contest.k6.js                  # 1,000 for 30 minutes
```

Each virtual user signs in, opens the contest, registers, loads the problems, runs, submits, long-polls the verdict and reads the leaderboard.
Thresholds: 99.9% of requests succeed, overview p95 < 500 ms, leaderboard p95 < 1 s, zero lost submissions, zero unexpected verdicts. Run k6 from a different machine;
if all virtual users come from one machine, start the API with a high `IP_LIMIT_PER_MIN`. The smoke profile passed all thresholds here (24 iterations, 0 failures);
See "Load test status" below for what has and has not been run. A 1,000-user run on production-like hardware with a **real Judge0** is still required before a contest: `loadtest/local-stack.sh` rehearses the production-shaped stack on one machine, but it is not a capacity measurement.

What is deliberately not in this build: the contest web pages (lobby, arena, live leaderboard). The backend is ready for them: load the overview and problems once,
poll the verdict with `GET /submissions/:id?wait=20` only while judging, refresh the leaderboard every 5 to 10 seconds, and disable Run/Submit while a request is pending.
An asynchronous Run workflow is not needed yet; admission control keeps Run responsive, and it is the next step if Run traffic still overloads Judge0.

## Second review round: what was checked, fixed and measured

Everything below was run on real PostgreSQL 16 and Redis, with real nginx where noted. Judge0 itself was always the Judge0-compatible mock (no Docker here).

| Item | Result |
|---|---|
| **Duplicate `app-db` in `docker-compose.yml`** | **Not present** in the shipped file: it is declared once; the second `app-db:` that is easy to see is a `depends_on:` reference. A new test (`test/compose.test.js`) parses the file strictly, so a real duplicate would fail `npm test` (verified by injecting one). It also checks every `depends_on`, that `api`/`worker`/`scheduler` publish no port (so they can scale), that Judge0 stays pinned and local-only, and that every `${VARIABLE}` is documented |
| **Registration deadline atomic** | **3 real bugs reproduced first**: with the API's pre-check passed earlier, the database still accepted a registration after the deadline, for a cancelled contest, and a cancel after the start. Now the window, the contest status and "already registered" are checked inside the INSERT/UPDATE itself with the database clock |
| **Finish vs Submit** | Finish now takes the same per-candidate lock as Submit, so they cannot interleave. Honest note: 30 rounds of simultaneous Finish + 4 Submits on real PostgreSQL did **not** reproduce a violation before the fix (the window is microseconds), but a deterministic test showed Finish was not protected by construction. Now it is |
| **Worker after a heartbeat failure** | Before: the job kept running to the end, then the result was discarded (wasting Judge0 capacity). Now the job is **cancelled**: all Judge0 polling and slot waiting stop at once. Lease taken over: stops within one heartbeat (measured under 4.5 s for a 6 s job), saves nothing. Heartbeats failing (database unreachable) for 60% of the lease: gives up, hands the job back after a short pause (not at all if `MAX_ATTEMPTS` is used up; the reaper then fails it), and a later healthy run completes it exactly once with exactly 6 result rows. This also fixed a flaw I introduced while testing it (instant re-claim loop) |
| **Concurrent registration** | 20 simultaneous clicks: exactly one 201, 19 `ALREADY_REGISTERED`, one registration row, one standing row |
| **DB pool** | Pool of 4 connections, 400 simultaneous requests: all `200`, pool never grew past 4, requests queued, finished in 1.8 s, every connection returned. 80 failing transactions: no leak. A 3 s query is cancelled by the statement timeout in under 2 s and the connection comes back. A transaction holding every connection delays other requests but breaks none. `db_pool_connections` metric and a `max_connections` warning at start-up |
| **Judge0 capacity and queue throughput** | Cannot be measured here (no Judge0), so there are two tools: `scripts/judge0-capacity.mjs` (executions/second, batch latency and refusals at rising concurrency, straight against Judge0) and `scripts/queue-throughput.mjs` (end-to-end: accept latency, time to verdict, drain rate, peak queue depth). Both verified to run against the mock; their numbers mean nothing until run against your Judge0 |
| **Redis across replicas** | Shared counters and shared leaderboard cache across two servers (already tested). New: killing Redis mid-contest causes no errors and no slowdown (login, overview, leaderboard, problems and Run all answered under 2.5 s), and the API re-attaches by itself when Redis returns |
| **Found while testing: start-up race** | Starting api, worker and scheduler at the same moment on an **empty** database crashed three of the four (`CREATE TABLE` collision). Schema creation now happens under a database-wide lock. Verified with real processes: 1 schema creation, 1 seed, 0 errors, 4 processes alive |
| **Found while testing: Redis down at start** | The Redis limiter library cached a failed script load, so rate limiting would have stayed broken until restart, and could crash the process on an unhandled rejection. Replaced by a small purpose-built store (`utils/redisRateStore.js`); process-level error handlers are now installed first; workers and the scheduler no longer load the web app. Tested: an API that starts with Redis down serves requests, stays alive, and starts sharing counters when Redis appears |
| **API replicas behind nginx** | Real nginx 1.24, 2 API replicas + worker + scheduler: traffic split 16 / 14. Per-client IP limit of 40/min was shared by both replicas (exactly 40 then 429, not 80); a second client was unaffected; a spoofed `X-Forwarded-For` neither bypassed nor inherited a block. Long poll held 10.5 s through nginx and returned `ACCEPTED`. `kill -9` of one replica and a graceful stop of another, each during 280 requests: **0 failures**. Note: nginx only retries GET/HEAD on another replica; a POST that was in flight to a crashing replica fails and the client must retry it (`Idempotency-Key` makes retrying a submit safe). The shipped `deploy/nginx.conf` is the one tested (with two loopback ports instead of `api:3000`); the Docker wiring itself was not run, since there is no Docker here. `scripts/verify-lb.mjs` repeats the distribution and failover check against any deployment |
| **Synchronized 1,000-user load test** | `PROFILE=sync` in `loadtest/contest.k6.js`: users sign in and register before the start, then all open the problems in the same second and all press Run and Submit in the same second, with Retry-After backoff like a real client. `node scripts/prepare-loadtest.mjs 1000 --starts-in 240` creates the contest. Smoke run with 20 users passed every threshold (20/20 solved, standings agree). The 1,000-user run itself still has to be done on your hardware |

## One request, layer by layer

```
Client -> Router + middleware (authenticate, requireAuth/requireRole, zod validate, rate limit)
       -> Controller (route handler: read request, send response)
       -> Service (business rules; validation chain)
       -> Repository (SQL only) -> PostgreSQL

Run (samples):  Service -> Judge0 adapter -> Judge0                          (inside the request)
Submit:         Service saves QUEUED and returns 202
                Worker claims the job -> Judge0 adapter -> saves results + verdict (one transaction) -> emits submission.completed
                Client long-polls GET /submissions/:id?wait=20
```

Patterns used: **Iterator** (`utils/keysetIterator.js`, every list endpoint), **Specification** (`problemSpec.js`, filters),
**Flyweight** (`platformMetadataFactory.js`, shared languages/roles), **Chain of Responsibility** (`validators/submissionChain.js`),
**Factory + Adapter** (`execution/`), **Observer** (`events/eventBus.js`).

## Structure

```
db/schema.sql, db/seed.js       tables and 8 demo problems (expected outputs computed by reference solutions)
src/config, middleware, utils   env, db, auth, validation, errors
src/modules/{auth,problems,submissions,lookups,contests}   routes -> service -> repository
src/workers/submissionWorker.js   background judging queue with leases (also updates contest standings)
src/workers/contestLifecycle.js   persists SCHEDULED -> RUNNING -> COMPLETED
test/, scripts/loadtest.mjs
src/execution (Judge0 adapter, Run admission), validators, metadata, events
deploy/nginx.conf   load balancer config used by docker-compose
Dockerfile, docker-compose.yml, judge0/, scripts/init-secrets.js   deployment
loadtest/contest.k6.js, scripts/prepare-loadtest.mjs   k6 load test (incl. synchronized start)
scripts/judge0-capacity.mjs, scripts/queue-throughput.mjs, scripts/verify-lb.mjs   capacity and load-balancer checks
public/                         index.html (catalog), problem.html (editor), login.html, css/, js/
```

## Notes

- Schema is a subset of the platform DDL. Differences: `submissions.verified_run_id` is `NOT NULL` (so the DB itself enforces
  run-before-submit), `submissions.compile_output` and `candidate_problem_language` are added, `contest_id` columns have no FK yet (contest module comes later).
- `submissions` also has `attempts`, `started_at`, `retry_at` and `idempotency_key` for the queue.
- New accounts are `ACTIVE` immediately (the admin approval flow is not part of this build).
- Author, admin and superadmin endpoints are not included (contest creation and scheduling are author endpoints, so contests come from the seed or SQL).
