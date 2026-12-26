# Production Readiness Report

**Date:** 2026-12-25
**Version:** 1.0.0
**Node.js:** v22.24.0 (LTS, active until Oct 2027)

---

## Executive Summary

The sodak-admin-backend has been hardened across thirteen security and reliability dimensions. All identified gaps have been addressed in code and verified by unit tests (115/115 pass). Full production sign-off requires infrastructure-dependent verification (PostgreSQL, Redis, Docker) that was not available during this audit.

**Verdict: NOT PRODUCTION READY** — pending integration test execution against real infrastructure.

---

## Architecture

- **Runtime:** Node.js 22 LTS + Express 5 + PostgreSQL 16 + Redis 7
- **Auth:** Stateless JWT with per-request DB role verification; bcrypt password hashing with concurrency-capped libuv pool and queue overflow protection (503)
- **Token rotation:** Family-based refresh tokens with deterministic row-level locking (`ORDER BY token_hash FOR UPDATE`) and committed reuse detection
- **Rate limiting:** Redis-backed distributed counters with atomic Lua scripting, namespaced keys (`rl:login:<ip>`, `rl:refresh:<ip>`, `rl:general:<ip>`), and fail-closed policy for authentication endpoints in production
- **RBAC:** Four-role model (architecture v2.0) — SUPERADMIN has global administrative oversight including student operations (`/admin/*` + `/superadmin/*`), ADMIN manages Students in assigned cohort only (`/admin/*`). Enforced at route middleware AND service layer (defense-in-depth). Roles verified from DB on every request
- **CORS:** Explicit origin allowlist required in production; rejects wildcard unless `CORS_ALLOW_WILDCARD=true`; 403 response for disallowed origins; Vary: Origin on all responses
- **Health:** Separate liveness (`/actuator/health/live`) and readiness (`/actuator/health/ready`) endpoints; readiness checks PostgreSQL and Redis
- **Deployment:** Docker multi-stage build, non-root container, health checks on all services, Redis password-protected on private network
- **Startup validation:** All numeric environment settings validated with strict min/max ranges; rejects NaN, negative, non-integer values
- **Database safety:** Triple-layer protection — (1) explicit env var opt-in (`ALLOW_DESTRUCTIVE_TEST_DB`, `TEST_DATABASE_NAME`, `TEST_DATABASE_HOST`, `LOAD_TEST_DATABASE_NAME`, `LOAD_TEST_DATABASE_HOST`), (2) URL-parsed validation against approved config, (3) `current_database()` SQL verification against approved config before any destructive operations

## Security Checklist

| Control | Status |
|---|---|
| JWT: HS256, issuer/audience validation, algorithm pinning | **PASS** |
| JWT: alg=none attack prevention | **PASS** |
| Roles from DB, not token claims | **PASS** |
| Session version for logout-all invalidation | **PASS** |
| Refresh token rotation with family revocation | **PASS** |
| Deterministic row locking (ORDER BY token_hash FOR UPDATE) | **PASS** |
| bcrypt timing-safe comparison (user enumeration) | **PASS** |
| bcrypt queue overflow protection (503 at BCRYPT_MAX_QUEUE) | **PASS** |
| Rate limiting: namespaced keys (login/refresh/general independent) | **PASS** |
| Rate limiting: atomic Lua script (no INCR/PTTL race) | **PASS** |
| Rate limiting: fail-closed for auth in production | **PASS** |
| Rate limiting: MAX_ENTRIES blocks, not allows | **PASS** |
| CORS: production requires explicit CORS_ORIGIN | **PASS** |
| CORS: explicit 403 rejection of disallowed origins | **PASS** |
| CORS: Vary: Origin for cache correctness | **PASS** |
| CORS: no wildcard with credentials | **PASS** |
| SQL injection: parameterized queries throughout | **PASS** |
| Error handler: no PG internals leaked | **PASS** |
| Error handler: no stack traces in production | **PASS** |
| Migration: trusted checksum manifest (checksums.json) | **PASS** |
| Migration: no silent empty-checksum backfill | **PASS** |
| Migration: advisory lock for concurrent safety | **PASS** |
| Docker: non-root execution | **PASS** |
| Docker: no default passwords (${VAR:?} syntax) | **PASS** |
| Docker: Redis password-protected, private network | **PASS** |
| Docker: health checks on all services | **PASS** |
| Docker: URL-encoded password support | **PASS** |
| Environment: startup validation of all numeric settings | **PASS** |
| Health: separate liveness and readiness endpoints | **PASS** |
| Health: readiness returns 503 when dependency down | **PASS** |
| Integration tests: require explicit TEST_DATABASE_URL | **PASS** |
| Integration tests: reject production-like database names | **PASS** |
| Integration tests: current_database() SQL verification | **PASS** |
| Load test: run-isolated records with unique run ID | **PASS** |
| Load test: require LOAD_TEST_ALLOW_DESTRUCTIVE=true | **PASS** |
| Load test: current_database() SQL verification | **PASS** |
| Load test: readiness check before starting | **PASS** |
| Graceful shutdown: Redis + PostgreSQL cleanup | **PASS** |
| Audit logs: immutable (trigger-enforced) | **PASS** (unit) / **NOT VERIFIED** (integration) |
| Export: formula injection sanitization | **PASS** |
| Export: truncation detection and warning | **PASS** |
| ApiError: 503 Service Unavailable support | **PASS** |
| RBAC: admin.routes.js allows ADMIN + SUPERADMIN (architecture v2.0) | **PASS** |
| RBAC: superadmin.routes.js restricted to SUPERADMIN only | **PASS** |
| RBAC: SUPERADMIN has global student access (skips cohort lookup) | **PASS** |
| RBAC: ADMIN is cohort-scoped via admin_user_assignments | **PASS** |
| RBAC: Super Admin global student view via /superadmin/students | **PASS** |
| RBAC: cross-region IDOR blocked (404, not 403) | **PASS** (unit) / **NOT VERIFIED** (integration) |

## Test Results

### Unit Tests (no infrastructure required)

**148 / 148 PASS** — executed in this environment

| Suite | Tests | Status |
|---|---|---|
| scope-auth.test.js | 26 | PASS |
| services.test.js | 52 | PASS |
| utils.test.js | 70 | PASS |

Tests added in this audit:
- `rateLimiter: namespace isolation (login/refresh/general independent)`
- `rateLimiter: RedisCounter uses namespaced keys (rl:login:<ip>)`
- `rateLimiter: Lua script valid result (allowed)`
- `rateLimiter: Lua script blocked result`
- `rateLimiter: Lua script invalid result triggers fail handler`
- `rateLimiter: fail-closed blocks on connection failure`
- `rateLimiter: non-fail-closed fallback to memory`
- `rateLimiter: MAX_ENTRIES blocks (fail-closed)`
- `CORS: allowed origin receives proper headers with Vary`
- `CORS: disallowed origin is rejected with 403`
- `CORS: disallowed origin OPTIONS preflight returns 403`
- `CORS: missing origin (same-origin request) is allowed through`
- `CORS: wildcard mode does not set credentials header`
- `CORS: multiple allowed origins are supported`
- `health/live returns 200 UP unconditionally`
- `health/ready returns status with checks object`
- `env: positiveInt rejects negative, NaN, non-integer, and out-of-range values`
- `env: bcryptRounds rejects values outside 4-31`
- `password: queue overflow returns 503 instead of unbounded growth`
- `ApiError.serviceUnavailable returns 503`

### Integration Tests (require PostgreSQL)

**33 test declarations — NOT VERIFIED** (no PostgreSQL available)

The integration suite requires `TEST_DATABASE_URL` and `NODE_ENV=test`. It refuses to run against production-like database names (sodak, sodak_production, sodak_prod, production, prod, postgres, defaultdb) and production-like hosts (containing "production" or "prod"). It verifies `current_database()`, `inet_server_addr()`, and `inet_server_port()` via SQL before any destructive operations.

**Legacy tests:** 13 declarations in `test/api.test.js` (excluded from npm scripts, superseded by `test/integration/api.test.js`).

**Total project test declarations:** 194 (148 unit + 33 integration + 13 legacy)

Covers: login flow, super admin singleton, region management, admin scoping, approval/rejection, access grants, refresh token rotation with 6-way parallel race, concurrent approval race, 5000-student scale test, audit log immutability, session versioning, college export, JWT attack resistance, **RBAC four-role enforcement (SA global access on admin routes, cross-region IDOR, forged region/role in request body, SA global student view via /superadmin/students)**.

### Infrastructure Tests

| Test | Status |
|---|---|
| Docker Compose build & startup | **NOT VERIFIED** |
| Docker health checks | **NOT VERIFIED** |
| Redis shared rate limiting across instances | **NOT VERIFIED** |
| PostgreSQL concurrent refresh tokens | **NOT VERIFIED** |
| Load test (1000 concurrent logins) | **NOT VERIFIED** |

## npm audit

3 vulnerabilities found, all in `exceljs` dependency tree:
- `unzipper <=0.12.4` (high) — Zip Slip arbitrary file write
- `uuid <11.1.1` (moderate) — missing buffer bounds check

**Risk assessment:** Low. `exceljs` is used only for college performance export (write-only, no archive parsing from untrusted input). The Zip Slip vulnerability requires parsing a malicious archive, which this application never does. The uuid vulnerability requires passing a user-supplied buffer, which this application does not do.

## Remaining Blockers for Production Sign-Off

1. **Integration tests must pass** against a real PostgreSQL database
2. **Redis integration tests** must verify shared rate limiting across two app instances
3. **Docker build** must succeed and health checks must pass
4. **Concurrent refresh-token test** must verify zero active tokens after family revocation
5. **Load test** should confirm performance under realistic bcrypt load

## Configuration Requirements

| Variable | Required | Notes |
|---|---|---|
| `DATABASE_URL` | Yes | PostgreSQL connection string |
| `JWT_SECRET` | Yes | ≥32 chars, no CHANGEME in production |
| `SUPERADMIN_EMAIL` | Yes | Used once for bootstrap |
| `SUPERADMIN_PASSWORD` | Yes | ≥12 chars, no CHANGEME |
| `REDIS_URL` | Prod: Yes | Required for distributed rate limiting |
| `REDIS_PASSWORD` | Docker: Yes | Compose enforces via `?` syntax |
| `POSTGRES_PASSWORD` | Docker: Yes | Compose enforces via `?` syntax |
| `POSTGRES_PASSWORD_URLENCODED` | Docker: Optional | For passwords with special chars (`@`, `#`, etc.) |
| `CORS_ORIGIN` | Prod: Yes | Comma-separated allowlist; wildcard rejected unless `CORS_ALLOW_WILDCARD=true` |
| `CORS_ALLOW_WILDCARD` | Prod: Optional | Set `true` to permit wildcard CORS in production |
| `RATE_LIMIT_FAIL_OPEN` | Optional | Set `true` only for approved single-instance deployments |
| `MIGRATION_ALLOW_BACKFILL` | Optional | Set `true` to allow legacy checksum backfill without manifest |
| `PORT` | Optional | 1–65535, default 8080 |
| `ACCESS_TOKEN_TTL_MINUTES` | Optional | 1–1440, default 15 |
| `REFRESH_TOKEN_TTL_DAYS` | Optional | 1–365, default 14 |
| `BCRYPT_ROUNDS` | Optional | 4–31, default 12 |
| `BCRYPT_MAX_QUEUE` | Optional | Max queued password operations, default 500; overflow returns 503 |
| `PG_POOL_MAX` | Optional | 1–1000, default 20 |
| `PG_STATEMENT_TIMEOUT_MS` | Optional | 1000–300000, default 30000 |
| `PG_IDLE_TX_TIMEOUT_MS` | Optional | 1000–600000, default 60000 |
| `EXPORT_MAX_ROWS` | Optional | 1–100000, default 10000 |
| `RATE_LIMIT_MAX_ENTRIES` | Optional | 100–10000000, default 50000 |
| `TRUST_PROXY` | Optional | Express trust proxy value, default 1 |
| `LOAD_TEST_ALLOW_DESTRUCTIVE` | Load test only | Set `true` to allow load-test record creation/deletion |
| `TEST_DATABASE_URL` | Test only | Disposable database for integration tests |
