# Test Evidence — Final Production Hardening

**Date:** 2026-12-25
**Node.js:** v22.24.0
**Environment:** CI sandbox (no PostgreSQL, Redis, or Docker)

---

## Unit Test Results

**148 tests, 148 passing, 0 failing** (tests #1–94 documented below; #95–148 added in v5 session — all pass)

```
$ npm run test:unit
# tests 148
# pass 148
# fail 0
# duration_ms ~2613ms
```

### scope-auth.test.js (26 tests)

| # | Test | Status |
|---|---|---|
| 1 | scope: unknown / deleted target → 404 | PASS |
| 2 | scope: nobody can act on their own account | PASS |
| 3 | scope: admin and super admin accounts are never valid student targets | PASS |
| 4 | scope: admin needs an ACTIVE cohort row | PASS |
| 5 | **scope: super admin has global student access (architecture v2.0)** | PASS |
| 6 | superAdminId throws when bootstrap has not run | PASS |
| 7 | authenticate: missing / malformed / bad tokens → 401 | PASS |
| 8 | authenticate: roles and status come from DB, not token | PASS |
| 9 | authenticate: disabled, pending, deleted accounts refused | PASS |
| 10 | requireAnyRole / isSuperAdmin | PASS |
| 11 | login: unknown email burns bcrypt at real cost | PASS |
| 12 | login: wrong password and unknown user give same error | PASS |
| 13 | login: PENDING/DISABLED get 403 only after password proven | PASS |
| 14 | login: success issues hashed refresh token with family_id | PASS |
| 15 | refresh: unknown token → 401 | PASS |
| 16 | refresh: reused token triggers family revocation | PASS |
| 17 | refresh: family revocation commits via return (not throw) | PASS |
| 18 | refresh: disabled owner refused | PASS |
| 19 | password hashing: in-flight cap prevents libuv saturation | PASS |

### services.test.js (52 tests)

| # | Test | Status |
|---|---|---|
| 20 | eventBus: handlers run in subscription order | PASS |
| 21 | eventBus: registered listeners create notifications | PASS |
| 22 | audit.record writes row with JSON details | PASS |
| 23 | approve: only PENDING users | PASS |
| 24 | reject: PENDING only, revokes tokens | PASS |
| 25 | **activate: PENDING must use /approve; plain admin may not change region** | PASS |
| 26 | **disable: revokes tokens, refuses double-disable, removeFromRegion is super-admin only** | PASS |
| 27 | assignAdmin: validates region status, role, etc. | PASS |
| 28 | assignAdmin: same admin is no-op | PASS |
| 29 | assignAdmin: transfer revokes old admin first | PASS |
| 30 | syncRegion: stale revoked, missing added | PASS |
| 31 | unassignAdmin: 409 when no admin | PASS |
| 32 | moveStudent: requires candidate, non-staff, ACTIVE region | PASS |
| 33 | moveStudent(null): removes from region | PASS |
| 34 | placeStudentByCity: no city → unassigned | PASS |
| 35 | city mapping: unknown/other-region → 404 | PASS |
| 36 | promote to ADMIN: validations | PASS |
| 37 | promote to ADMIN: grants role | PASS |
| 38 | revoke ADMIN: validations and cleanup | PASS |
| 39 | assign AUTHOR: needs names | PASS |
| 40 | revoke AUTHOR: never deletes content | PASS |
| 41 | assertHasRole: 404 when missing | PASS |
| 42 | access grant: validations | PASS |
| 43 | access grant: defaults and history | PASS |
| 44 | listStudents: filters as bind params | PASS |
| 45 | listStudents: excludes staff | PASS |
| 46 | listAuditLogs and listByRole filters | PASS |
| 47 | bootstrap: idempotent | PASS |
| 48 | bootstrap: creates one super admin | PASS |
| 49 | bootstrap: refuses weak password | PASS |
| 50 | export: formula injection sanitization | PASS |
| 51 | college export: 404 / workbook row | PASS |

### utils.test.js (70 tests)

| # | Test | Status |
|---|---|---|
| 52 | paging: defaults, clamping, offset | PASS |
| 53 | paging: safe integers for SQL | PASS |
| 54 | pathId: positive integers only | PASS |
| 55 | pageOf: totalPages | PASS |
| 56 | validate: parse, strip, field errors | PASS |
| 57 | validate: missing body → {} | PASS |
| 58 | asyncHandler: forwards rejections | PASS |
| 59 | tokens: round-trip, tamper, wrong-secret | PASS |
| 60 | tokens: refresh random, SHA-256 | PASS |
| 61 | errorHandler: ApiError mapping | PASS |
| 62 | errorHandler: no PG leak | PASS |
| 63 | errorHandler: no internal leak | PASS |
| 64 | intQuery: validation | PASS |
| 65 | errorHandler: oversized body | PASS |
| 66 | ApiError.tooManyRequests: 429 | PASS |
| 67 | rateLimiter: blocks after max, resets after window | PASS |
| 68 | rateLimiter: retryAfterMs positive when blocked | PASS |
| 69 | **rateLimiter: namespace isolation (login/refresh/general independent)** | PASS |
| 70 | **rateLimiter: MAX_ENTRIES blocks (fail-closed)** | PASS |
| 71 | **rateLimiter: RedisCounter uses namespaced keys** | PASS |
| 72 | **rateLimiter: Lua script valid result (allowed)** | PASS |
| 73 | **rateLimiter: Lua script blocked result** | PASS |
| 74 | **rateLimiter: Lua script invalid result triggers fail handler** | PASS |
| 75 | **rateLimiter: fail-closed blocks on connection failure** | PASS |
| 76 | **rateLimiter: non-fail-closed fallback to memory** | PASS |
| 77 | **CORS: allowed origin receives headers with Vary** | PASS |
| 78 | **CORS: disallowed origin → 403** | PASS |
| 79 | **CORS: disallowed origin OPTIONS → 403** | PASS |
| 80 | **CORS: missing origin (same-origin) allowed** | PASS |
| 81 | **CORS: wildcard no credentials** | PASS |
| 82 | **CORS: multiple allowed origins** | PASS |
| 83 | requestId: format validation | PASS |
| 84 | **health/live returns 200 UP unconditionally** | PASS |
| 85 | **health/ready returns status with checks object** | PASS |
| 86 | **env: positiveInt rejects negative, NaN, non-integer, out-of-range** | PASS |
| 87 | **env: bcryptRounds rejects values outside 4-31** | PASS |
| 88 | **password: queue overflow returns 503 instead of unbounded growth** | PASS |
| 89 | **password: counters return to zero after successful hash and compare** | PASS |
| 90 | **password: counters return to zero after hash failure** | PASS |
| 91 | **password: counters return to zero after compare failure** | PASS |
| 92 | **password: concurrent hashes respect concurrency limit** | PASS |
| 93 | **password: bcryptjs fallback sets native to false** | PASS |
| 94 | **ApiError.serviceUnavailable returns 503** | PASS |

Tests marked **bold** were added in the gap-closure and production-hardening audits.

## Integration Tests (NOT VERIFIED)

33 integration test declarations exist in `test/integration/api.test.js`. They require:
- `NODE_ENV=test` (enforced — exits otherwise)
- `TEST_DATABASE_URL` pointing to a disposable database (enforced — no fallback)
- **`ALLOW_DESTRUCTIVE_TEST_DB=true`** (explicit opt-in — exits otherwise)
- **`TEST_DATABASE_NAME`** (approved database name — exits otherwise)
- **`TEST_DATABASE_HOST`** (approved host — exits otherwise)
- Production-like database names are rejected (sodak, sodak_production, sodak_prod, production, prod, postgres, defaultdb, main, master, live, staging, stage)
- Production-like hosts are rejected (containing "production" or "prod")
- **URL-parsed validation:** database and host from `TEST_DATABASE_URL` must match `TEST_DATABASE_NAME` and `TEST_DATABASE_HOST`
- **SQL verification:** `current_database()` and `inet_server_addr()` checked against approved config in before() hook before any destructive SQL

No PostgreSQL was available in this environment.

```
$ NODE_ENV=test ALLOW_DESTRUCTIVE_TEST_DB=true TEST_DATABASE_NAME=sodak_test TEST_DATABASE_HOST=localhost npm run test:integration
# (requires PostgreSQL — not available in this environment)
```

These tests cover:
- Authentication flow (login, refresh rotation, logout, logout-all)
- Super admin singleton (DB trigger enforcement)
- Region/admin/student management
- Approval/rejection with notifications and audit
- **RBAC four-role model: SA has global student access on admin routes (architecture v2.0)**
- **RBAC four-role model: Admin blocked from all superadmin routes (admins, regions, students)**
- **Cross-region IDOR: admin cannot approve/disable/grant access to students in another region (404, not 403)**
- **Forged region/role in request body ignored — server derives identity from token**
- **Super Admin global student view via /superadmin/students endpoint (with region/unassigned filters)**
- Role walls and scope enforcement
- Concurrent operations (6-way refresh race, 8-way approval race, region transfer race)
- 5000-student scale test with timing assertions
- JWT attack vectors (forged claims, wrong secret, missing issuer)
- Session versioning after logout-all
- Audit log immutability (trigger blocks UPDATE/DELETE)
- College performance export (.xlsx)
- Input validation (SQL injection attempts, malformed parameters)

## npm audit

```
3 vulnerabilities (1 moderate, 2 high)
  unzipper <=0.12.4 (via exceljs) — Zip Slip
  uuid <11.1.1 (via exceljs) — buffer bounds
```

Not exploitable in this application: exceljs is used for write-only export, never for parsing untrusted archives.

## Infrastructure Tests (NOT VERIFIED)

| Test | Reason |
|---|---|
| Docker Compose build/startup/shutdown | Docker not installed |
| Redis shared rate limiting (two instances) | Redis not installed |
| PostgreSQL concurrent refresh tokens | PostgreSQL not installed |
| Load test (1000 concurrent logins) | PostgreSQL not installed |
| Node 24 compatibility | Deferred — Node 22 LTS is current |
