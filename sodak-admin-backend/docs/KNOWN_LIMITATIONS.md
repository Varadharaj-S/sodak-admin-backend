# Known Limitations

**Updated:** 2026-12-25

---

## 1. Redis Rate Limiting — Production Requirement

Rate limiting for authentication endpoints (`/auth/login`, `/auth/refresh`) requires Redis in production (`NODE_ENV=production`). Without `REDIS_URL`, the application will refuse to start unless `RATE_LIMIT_FAIL_OPEN=true` is explicitly set.

**Single-instance opt-out:** Set `RATE_LIMIT_FAIL_OPEN=true` to allow in-memory rate limiting. This is acceptable only for single-instance deployments; multi-instance deployments without shared Redis have no cross-process rate limit enforcement.

**General rate limiting** (`generalLimiter`) does not require Redis and falls back to in-memory silently.

## 2. Redis Fail-Closed Behavior

When Redis is configured but becomes unreachable, authentication rate limiters in production mode block all requests (returning 429) rather than allowing unmetered access. This is a deliberate fail-closed security design.

**Impact:** A Redis outage blocks all login and refresh attempts until Redis recovers.

**Mitigation:** Monitor Redis health via `/actuator/health/ready`. The readiness endpoint reports Redis status when Redis is required for production authentication.

## 3. Redis Key Namespacing

Rate limiters use namespaced Redis keys: `rl:login:<ip>`, `rl:refresh:<ip>`, `rl:general:<ip>`. Each limiter maintains an independent counter with its own window and expiry. Exhausting the login limit does not affect refresh or general endpoints.

**Key format change:** If upgrading from an earlier version without namespacing, existing Redis keys (using `rl:<ip>` format) will be ignored — new namespaced keys will be created on first request. This is safe (old keys expire naturally) but means rate limit counters reset on upgrade.

## 4. Atomic Lua Script Requirement

Redis rate limiting uses a Lua script (`rlIncr`) for atomic counter increment + expiry. The script requires Redis 2.6+ (for EVAL support). Redis 7 is recommended and tested.

**If Redis does not support EVAL:** The `defineCommand` call will succeed, but `rlIncr` invocations will fail and trigger the fail-closed handler (blocking auth requests in production, or falling back to memory in non-fail-closed mode).

## 5. Refresh Token Concurrency — Serialization Cost

Concurrent refresh requests within the same token family are serialized by `SELECT ... ORDER BY token_hash FOR UPDATE`. Under extreme concurrent refresh load on the same family, requests queue at the database level.

**Impact:** Slight latency increase for concurrent refreshes of the same family (not cross-family).

**Design rationale:** This is intentional — it prevents the race condition where one request issues a replacement token after another has revoked the family.

## 6. npm audit Vulnerabilities

3 vulnerabilities exist in the `exceljs` dependency tree:
- `unzipper <=0.12.4` (high severity) — Zip Slip arbitrary file write
- `uuid <11.1.1` (moderate) — missing buffer bounds check in v3/v5/v6

**Not exploitable:** `exceljs` is used exclusively for generating `.xlsx` exports. The application never parses untrusted archive files, and `uuid` is used without user-supplied buffers.

**Resolution:** Waiting for `exceljs` to update its dependencies. Force-downgrading to exceljs@1.7.0 would be a breaking API change and is not recommended.

## 7. CORS — Production Origin Requirement

In production (`NODE_ENV=production`), the application requires an explicit `CORS_ORIGIN` environment variable. Without it, or with `*` wildcard, the application throws at startup unless `CORS_ALLOW_WILDCARD=true` is set.

**Impact:** Developers must configure `CORS_ORIGIN` before deploying to production. Example: `CORS_ORIGIN=https://admin.example.com,https://staging.example.com`.

**Wildcard opt-in:** Set `CORS_ALLOW_WILDCARD=true` to permit `*` in production. This is intended only for public APIs that do not use cookie or header-based authentication.

## 8. Integration Test Safety Guards

The integration test suite (`test/integration/api.test.js`, 33 test declarations) now enforces:
- `NODE_ENV=test` (exits if not set)
- `TEST_DATABASE_URL` required (no fallback to `DATABASE_URL`)
- Production-like database names rejected: `sodak`, `sodak_production`, `production`, `prod`, `postgres`, `defaultdb`
- Sanitized target database name printed before destructive setup
- **`current_database()` SQL verification** runs before any destructive SQL — queries the actual connected database name, user, server address, and port, then checks against the FORBIDDEN list as a second safety layer

**Impact:** Integration tests will not run with `npm test` unless `TEST_DATABASE_URL` is explicitly set. This is intentional — the suite drops and recreates the public schema.

## 9. Load-Test Run Isolation

The load-test script (`scripts/load-test-login.js`) now requires:
- `LOAD_TEST_ALLOW_DESTRUCTIVE=true` confirmation
- Production database names are rejected
- USERS limited to 1–10,000; CONCURRENCY limited to 1–2,000
- **`current_database()` SQL verification** after connecting — verifies actual connected database against forbidden list
- **Readiness check** via `/actuator/health/ready` before starting

Each run creates users with a unique prefix (`lt_<runId>_*@load.test`) and cleans up only its own records. Multiple concurrent load-test runs will not interfere with each other.

**Impact:** Existing load-test invocations will fail until `LOAD_TEST_ALLOW_DESTRUCTIVE=true` is set.

## 10. Health Endpoint Behavior

Three health endpoints are available:
- `/actuator/health` — legacy endpoint, checks PostgreSQL only
- `/actuator/health/live` — Kubernetes liveness probe; always returns 200
- `/actuator/health/ready` — Kubernetes readiness probe; checks PostgreSQL and (when required) Redis; returns 503 when any dependency is down

**Docker health check** uses `/actuator/health/ready`. If PostgreSQL or Redis (when required) is down, the container will be marked unhealthy.

**No credentials exposed:** Health endpoints only report UP/DOWN status per dependency, never connection strings or error details.

## 11. Environment Validation at Startup

All numeric environment settings are validated at startup with strict integer bounds:
- `PORT`: 1–65535
- `ACCESS_TOKEN_TTL_MINUTES`: 1–1440
- `REFRESH_TOKEN_TTL_DAYS`: 1–365
- `BCRYPT_ROUNDS`: 4–31
- `PG_POOL_MAX`: 1–1000
- `PG_STATEMENT_TIMEOUT_MS`: 1000–300000
- `PG_IDLE_TX_TIMEOUT_MS`: 1000–600000
- `EXPORT_MAX_ROWS`: 1–100000
- `RATE_LIMIT_MAX_ENTRIES`: 100–10000000

**Impact:** The application will refuse to start if any numeric setting is NaN, negative, non-integer, or outside its valid range. This catches misconfigurations before they cause runtime failures.

## 12. Migration Checksum Backfill

The migration runner no longer silently treats empty checksums as verified. For migrations that were applied before checksum tracking was added:

1. If a trusted manifest exists (`db/migrations/checksums.json`), the runner verifies the on-disk file against the manifest
2. If the manifest doesn't match or doesn't exist, the runner requires `MIGRATION_ALLOW_BACKFILL=true` to proceed
3. Without either, the runner throws with the computed hash for manual verification

**Impact:** First deployment after this change may require setting `MIGRATION_ALLOW_BACKFILL=true` if migration files have been modified since original application.

## 13. Docker Password Special Characters

`DATABASE_URL` in Docker Compose supports passwords with special characters via `POSTGRES_PASSWORD_URLENCODED`. If your PostgreSQL password contains `@`, `#`, `/`, or other URI-special characters, set `POSTGRES_PASSWORD_URLENCODED` to the percent-encoded form.

**Example:** Password `p@ss#word` → `POSTGRES_PASSWORD_URLENCODED=p%40ss%23word`

If `POSTGRES_PASSWORD_URLENCODED` is not set, the raw `POSTGRES_PASSWORD` value is used in the connection URL (which works for passwords without special characters).

## 14. Single Super Admin

The system enforces exactly one SUPERADMIN account via:
1. Bootstrap service (`ensureSuperAdmin`) creates one on first start
2. No API endpoint grants the SUPERADMIN role
3. PostgreSQL trigger (`trg_single_superadmin`) rejects a second SUPERADMIN and prevents removing the existing one

**Impact:** If the super admin account credentials are lost, recovery requires direct database access to reset the password hash.

## 15. bcrypt Native Addon

The application prefers the native `bcrypt` package (optional dependency) for password hashing on libuv worker threads. If unavailable, it falls back to pure-JS `bcryptjs` which blocks the event loop.

**Impact:** Without native `bcrypt`, login throughput under load is significantly reduced and the event loop blocks during hash computation.

**Current state:** `npm ci` warned that bcrypt install scripts were blocked. In production, ensure `bcrypt` native addon compiles successfully or accept the `bcryptjs` fallback with appropriate scaling.

## 16. Password Hashing Queue Overflow Protection

The bcrypt concurrency limiter now enforces a maximum queue depth (`BCRYPT_MAX_QUEUE`, default 500). When the queue is full, new password hash/verify requests are rejected with HTTP 503 (Service Unavailable) instead of growing unboundedly.

**Impact:** Under extreme login load exceeding `BCRYPT_MAX_QUEUE` queued requests, new login attempts receive 503 until the queue drains. This prevents memory exhaustion from unbounded promise queuing.

**Monitoring:** The `password.active()` export returns the current number of in-flight hash operations.

## 17. Export Row-Limit Truncation Warning

College performance exports are capped at `EXPORT_MAX_ROWS` (default 10,000). When an export hits this limit, the response now includes a `truncated: true` flag and a warning is logged:

```
[export] College 42 export truncated at 10000 rows (EXPORT_MAX_ROWS limit)
```

**Impact:** Consumers of the export API should check the `truncated` field to know if data was cut off. Increase `EXPORT_MAX_ROWS` (max 100,000) if full exports are needed for large colleges.

## 18. RBAC Four-Role Model (Architecture v2.0)

The four-role model is enforced at two layers per architecture v2.0:
1. **Route middleware:** `admin.routes.js` uses `requireAnyRole('ADMIN', 'SUPERADMIN')` — both roles access student management. `superadmin.routes.js` uses `requireAnyRole('SUPERADMIN')` — ADMIN gets 403.
2. **Service layer (defense-in-depth):** `scopeService.assertCanManageStudent()` grants SUPERADMIN global access (skips cohort lookup); ADMIN requires an active `admin_user_assignments` row for the target student.

**SUPERADMIN has global administrative oversight** — can approve, reject, activate, disable, and grant access to any student, plus manage Admins and Authors. The activate endpoint accepts `regionId` (SA-only) and the disable endpoint accepts `removeFromRegion` (SA-only).

**ADMIN is cohort-scoped** — can only manage students assigned to them via `admin_user_assignments`. Cannot change regions, cannot see other admins' students.

**Integration tests added:** 3 new tests verify RBAC (cross-region IDOR blocked for Admins, forged parameters ignored for non-SA, SA global student view via `/superadmin/students`).

## 19. Audit Log Growth

Audit logs (`audit_logs` table) are immutable — a PostgreSQL trigger prevents UPDATE and DELETE. There is no built-in log rotation or archival mechanism.

**Impact:** The audit_logs table will grow indefinitely. Plan for periodic archival to cold storage in production.

## 20. Node 24 LTS Compatibility

Node 24 entered LTS in October 2026. The Dockerfile uses Node 22 (LTS until October 2027). Node 24 compatibility has not been tested with the current dependency set (Express 5.3.0, pg 8.23.1, ioredis 6.2.0, bcrypt 6.0.0).

**Recommendation:** Test the full suite on Node 24 before updating the Dockerfile. The `engines` field in package.json allows `>=18`.
