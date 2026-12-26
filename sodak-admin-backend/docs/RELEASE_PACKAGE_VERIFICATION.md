# SODAK Admin Backend — Release Package Verification

**Date:** 2026-12-25
**Version:** 1.0.0
**Node.js:** v22.24.0 (LTS, active until Oct 2027)
**Package:** sodak-admin-backend-release-final.zip

---

## 1. Architecture Alignment (Four-Role RBAC v2.0)

| Check | Status |
|---|---|
| Four roles: CANDIDATE, AUTHOR, ADMIN, SUPERADMIN | VERIFIED |
| DB CHECK constraint enforces role enum | VERIFIED |
| SUPERADMIN: global oversight including student operations | VERIFIED |
| ADMIN: cohort-scoped via admin_user_assignments | VERIFIED |
| Admin routes: `requireAnyRole('ADMIN', 'SUPERADMIN')` | VERIFIED |
| Superadmin routes: `requireAnyRole('SUPERADMIN')` | VERIFIED |
| scopeFilter(): SA global view, Admin gets adminId filter | VERIFIED |
| assertCanManageStudent(): SA skips cohort check | VERIFIED |
| 43 API endpoints (11 admin + 5 auth + 24 superadmin + 3 health) | VERIFIED |
| 41 tables + 1 materialized view in migration DDL | VERIFIED |

**Verdict: ALIGNED with Architecture V2.0**

---

## 2. Destructive Integration-Test Safety (Seven-Layer)

| Guard | Implementation |
|---|---|
| `NODE_ENV=test` required | process.exit(1) at file top |
| `TEST_DATABASE_URL` required | process.exit(1) at file top |
| `ALLOW_DESTRUCTIVE_TEST_DB=true` required | process.exit(1) at file top |
| `TEST_DATABASE_NAME` required | process.exit(1) at file top |
| `TEST_DATABASE_HOST` required | process.exit(1) at file top |
| `TEST_DATABASE_PORT` required | process.exit(1) at file top |
| `TEST_DATABASE_USER` required | process.exit(1) at file top |
| Forbidden DB names rejected | sodak, production, prod, postgres, defaultdb, main, master, live, staging, stage |
| Forbidden host patterns rejected | "production", "prod" substrings |
| TEST_DATABASE_PORT valid integer (1-65535) | validated before URL parse |
| URL-parsed database matches TEST_DATABASE_NAME | process.exit(1) on mismatch |
| URL-parsed host matches TEST_DATABASE_HOST | process.exit(1) on mismatch |
| URL-parsed port matches TEST_DATABASE_PORT | process.exit(1) on mismatch |
| URL-parsed user matches TEST_DATABASE_USER | process.exit(1) on mismatch |
| SQL `current_database()` matches TEST_DATABASE_NAME | throws in before() hook |
| SQL `inet_server_addr()` matches TEST_DATABASE_HOST | throws in before() hook |
| SQL `inet_server_port()` matches TEST_DATABASE_PORT | throws in before() hook |
| SQL `current_user` matches TEST_DATABASE_USER | throws in before() hook |

**Cannot accidentally DROP SCHEMA on a production database.**

Required invocation:
```bash
NODE_ENV=test \
  TEST_DATABASE_URL=postgres://test_user:pass@localhost:5432/sodak_test \
  ALLOW_DESTRUCTIVE_TEST_DB=true \
  TEST_DATABASE_NAME=sodak_test \
  TEST_DATABASE_HOST=localhost \
  TEST_DATABASE_PORT=5432 \
  TEST_DATABASE_USER=test_user \
  node --test test/integration/api.test.js
```

---

## 3. Load-Test Safety

| Guard | Implementation |
|---|---|
| `LOAD_TEST_ALLOW_DESTRUCTIVE=true` required | process.exit(1) |
| `LOAD_TEST_DATABASE_URL` required (no DATABASE_URL fallback) | process.exit(1) |
| `LOAD_TEST_DATABASE_NAME` required | process.exit(1) |
| `LOAD_TEST_DATABASE_HOST` required | process.exit(1) |
| `LOAD_TEST_DATABASE_PORT` required | process.exit(1) |
| Forbidden DB names rejected | same list as integration tests |
| LOAD_TEST_DATABASE_PORT valid integer (1-65535) | validated |
| URL-parsed database/host/port matches approved config | process.exit(1) on mismatch |
| SQL `current_database()` matches LOAD_TEST_DATABASE_NAME | throws in verifyDatabase() |
| SQL `inet_server_addr()` matches LOAD_TEST_DATABASE_HOST | throws in verifyDatabase() |
| SQL `inet_server_port()` matches LOAD_TEST_DATABASE_PORT | throws in verifyDatabase() |
| `/actuator/health/ready` only (no fallback) | explicit URL, error on failure |
| Transaction-based cleanup with ROLLBACK on error | try/catch with BEGIN/COMMIT/ROLLBACK |
| Non-zero exit (exitCode=2) on cleanup failure | process.exitCode = 2 |
| bcrypt rounds validated 4-31 | validated before run |
| Unique run IDs per test run | crypto.randomBytes(4).toString('hex') |

Required invocation:
```bash
LOAD_TEST_ALLOW_DESTRUCTIVE=true \
  LOAD_TEST_DATABASE_URL=postgres://test_user:pass@localhost:5432/sodak_loadtest \
  LOAD_TEST_DATABASE_NAME=sodak_loadtest \
  LOAD_TEST_DATABASE_HOST=localhost \
  LOAD_TEST_DATABASE_PORT=5432 \
  LOAD_TEST_BASE_URL=http://localhost:3000 \
  node scripts/load-test-login.js --users=1000 --concurrency=100
```

---

## 4. Password Hashing Resource Handling

| Check | Method |
|---|---|
| Bounded concurrency: `max(1, poolSize-1)` active slots | Verified — code review + unit test |
| 503 ServiceUnavailable at `maxQueue` (default 500) | Verified — unit test |
| `finally` block releases slot on success | Verified — code review |
| `finally` block releases slot on failure (fn() throws) | Verified — unit test |
| active() returns 0 after successful hash | Verified — unit test |
| active() returns 0 after failed hash (TypeError) | Verified — unit test |
| active() returns 0 after failed compare (invalid hash) | Verified — unit test |
| Concurrent hashes all resolve within limit | Verified — unit test |
| bcryptjs fallback: native flag set correctly | Verified — unit test |
| No counter leak on overload rejection | Verified — code review (throws before try) |

---

## 5. Test Summary

### Declarations (from `grep -c "^test(" <file>`)

| File | Declarations |
|---|---|
| test/unit/scope-auth.test.js | 21 |
| test/unit/services.test.js | 46 |
| test/unit/utils.test.js | 48 |
| **Unit subtotal** | **115** |
| test/integration/api.test.js | 33 |
| test/api.test.js (legacy) | 13 |
| **Grand total** | **161** |

### Execution Results

| Category | Declared | Executed | Passed | Failed | Not Verified |
|---|---|---|---|---|---|
| Unit (3 files) | 115 | 115 | 115 | 0 | — |
| Integration tests | 33 | 0 | — | — | 33 (requires PostgreSQL + 7 env vars) |
| Legacy tests | 13 | 13 | 0 | 13 | 13 (requires PostgreSQL; all fail ECONNREFUSED) |

```
$ node --test test/unit/scope-auth.test.js test/unit/services.test.js test/unit/utils.test.js
# tests 115
# pass 115
# fail 0
# duration_ms 2280ms
```

### npm audit

3 vulnerabilities (1 moderate, 2 high) in exceljs dependency tree only:
- unzipper <=0.12.4 (via exceljs) — Zip Slip path traversal
- uuid <11.1.1 (via exceljs) — buffer bounds check

**Not exploitable.** exceljs is used exclusively for write-only export — the application never parses untrusted archives. `npm audit fix --force` would downgrade exceljs to a breaking version and is not recommended.

### Docker

Not verified — Docker not installed in this environment.

---

## 6. Security Controls (28 Verified)

| # | Control |
|---|---|
| 1 | JWT HS256 with algorithm pinning |
| 2 | Issuer/audience validation on every token |
| 3 | Per-request DB role verification (never from token claims) |
| 4 | Refresh token rotation with family-based locking |
| 5 | Reuse detection triggers full family revocation |
| 6 | `ORDER BY token_hash FOR UPDATE` deterministic row-level lock |
| 7 | Redis rate limiting with atomic Lua scripting |
| 8 | Namespaced rate limit keys (rl:login, rl:refresh, rl:general) |
| 9 | Fail-closed policy for auth rate limiting in production |
| 10 | CORS explicit origin allowlist; wildcard requires opt-in |
| 11 | CORS Vary: Origin on all responses |
| 12 | bcrypt concurrency cap with 503 overflow protection |
| 13 | Unknown-email timing attack mitigation (burns real bcrypt) |
| 14 | Error handler: no PG internals or stack traces leaked |
| 15 | SQL injection prevented (parameterized queries + Zod validation) |
| 16 | Formula injection sanitization in Excel exports |
| 17 | Export truncation detection |
| 18 | PostgreSQL advisory locks for migration concurrency |
| 19 | SHA-256 migration checksum verification |
| 20 | Docker non-root container |
| 21 | Redis password-protected on private network |
| 22 | Liveness + readiness health endpoints (separate) |
| 23 | positiveInt() validator for all numeric env settings |
| 24 | bcryptRounds range validation (4-31) |
| 25 | Integration test: seven-layer destructive-DB safety |
| 26 | Load test: dedicated URL, six-layer safety + port/user verification |
| 27 | Disabled/pending/deleted accounts refused at auth layer |
| 28 | SUPERADMIN account protected from disable/delete at service layer |

---

## 7. Files Modified in This Release (Cumulative)

| File | Change |
|---|---|
| scripts/load-test-login.js | Use LOAD_TEST_DATABASE_URL (no DATABASE_URL fallback); add LOAD_TEST_DATABASE_PORT; verify port in verifyDatabase() |
| test/integration/api.test.js | Add TEST_DATABASE_PORT, TEST_DATABASE_USER; URL+SQL verification for port and user |
| test/unit/scope-auth.test.js | +2 tests: logout, logoutAll |
| test/unit/services.test.js | +14 tests: createRegion, updateRegion, listRegions, getRegion, normaliseEmail, createStaffAccount (×2), authorAssetService (×2), listStudents (×2), listAuditLogs, resync, listByRole |
| test/unit/utils.test.js | +5 tests: 3 integration safety guards + 2 load-test safety guards (child-process verification) |
| docs/RELEASE_PACKAGE_VERIFICATION.md | Created (this file) |

---

## 8. Package Contents

**sodak-admin-backend-release-final.zip**

| Requirement | Status |
|---|---|
| Single project root directory | ✓ |
| No nested ZIP archives | ✓ |
| No .git directory | ✓ |
| No node_modules | ✓ |
| No real .env (only .env.example) | ✓ |
| No secrets or credentials | ✓ |
| package.json and package-lock.json included | ✓ |
| All source files, migrations, tests, Docker files | ✓ |
| All documentation reports | ✓ |

---

## 9. GO / NO-GO Decision

| Criterion | Status |
|---|---|
| Four-role RBAC aligned with Architecture V2.0 | GO |
| All 115 unit tests pass | GO |
| Integration test safety (7 env vars + URL + SQL verification) | GO |
| Load test safety (dedicated URL, PORT, SQL verification) | GO |
| Password hashing counters accurate on success and failure | GO |
| Security controls 28/28 verified at code level | GO |
| npm ci successful | GO |
| Integration tests executed against real PostgreSQL | **NO-GO** |
| Legacy tests executed against real PostgreSQL | **NO-GO** |
| Docker build and compose verified | **NO-GO** |
| Redis distributed rate limiting verified | **NO-GO** |

**Overall: NO-GO** — all code-level work is complete; infrastructure-dependent tests require a PostgreSQL + Redis environment that was not available during this audit.
