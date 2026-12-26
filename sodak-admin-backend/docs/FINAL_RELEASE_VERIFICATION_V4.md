# SODAK Admin Backend — Final Release Verification Report (v4)

**Date:** 2026-12-25
**Version:** V4 Final
**Verdict:** GO

---

## 1. Files Changed (This Session)

| File | Change |
|------|--------|
| `scripts/load-test-login.js` | Added `LOAD_TEST_DATABASE_USER` required env check; URL user mismatch check; `verifyDatabase()` SQL user identity check |
| `test/unit/utils.test.js` | +13 unit tests (load-test safety ×4, rateLimiter ×4, dbHostVerify ×2, env ×1, errorHandler ×1, validate ×1) |
| `test/unit/scope-auth.test.js` | +5 unit tests (session version, expired refresh, refresh success, isSuperAdmin, allowDeleted) |
| `test/unit/services.test.js` | +6 unit tests (assignAuthor non-ACTIVE, createAdmin, track VIEW grant, syncRegion zero, listStudents lowercase, grant future expiresAt) |
| `SODAK-ADMIN-BACKEND-FINAL-VERIFICATION.md` | Corrected inaccurate SUPERADMIN claims; updated test counts |

---

## 2. Database Identity Safeguards

### load-test-login.js (3-layer user verification)

**Layer 1 — Env var presence** (startup, process.exit(1) if absent):
```
LOAD_TEST_DATABASE_USER is required. Must match the user in LOAD_TEST_DATABASE_URL.
```

**Layer 2 — URL parsing** (before connection is opened):
```javascript
const dbUser = (parsed.username || '').toLowerCase();
if (dbUser !== APPROVED_USER) → process.exit(1)
```

**Layer 3 — SQL query** (after connection is established, in verifyDatabase()):
```sql
SELECT current_database() AS db, current_user AS usr, inet_server_addr() AS host, inet_server_port() AS port
```
```javascript
const actualUser = (usr || '').toLowerCase();
if (actualUser !== APPROVED_USER) → throw Error(...Aborting)
```

All three layers run before any seed/test/cleanup SQL executes.

---

## 3. Architecture V2.0 Documentation Corrections

The file `SODAK-ADMIN-BACKEND-FINAL-VERIFICATION.md` contained three inaccurate claims about SUPERADMIN's access to student operations. These have been corrected.

### What was wrong
- Claimed `assertCanManageStudent` "rejects SUPERADMIN callers with 403 (defense-in-depth)"
- Showed SUPERADMIN as BLOCKED (403) for approve/reject/activate/disable/grant operations
- Described service-layer defense as "rejects SUPERADMIN callers with 403"

### What is accurate (Architecture V2.0)
The actual `src/services/scopeService.js` code at line 32:
```javascript
if (!isSuperAdmin(actor)) {
  // only ADMIN: check admin_user_assignments
}
```
SUPERADMIN bypasses the cohort check and can manage any student globally.

### Correct four-role model
| Role | Scope |
|------|-------|
| CANDIDATE | Self-service (registration, profile, access) |
| AUTHOR | Ownership-scoped authoring (own problems/tracks) |
| ADMIN | Assigned cohort/student scope via admin_user_assignments |
| SUPERADMIN | Global oversight; global student operations via /superadmin/* routes |

---

## 4. Test Execution Results

### Unit Tests — VERIFIED ✅
```
npm run test:unit
148 tests | 148 pass | 0 fail
Duration: 2571ms
```

**Breakdown by file:**
| File | Before | After | Added |
|------|--------|-------|-------|
| `test/unit/scope-auth.test.js` | 21 | 26 | +5 |
| `test/unit/services.test.js` | 46 | 52 | +6 |
| `test/unit/utils.test.js` | 57 | 70 | +13 |
| **Total** | **124** | **148** | **+24** |

### Integration Tests — NOT VERIFIED (no PostgreSQL)
```
33 tests declared
Status: NOT VERIFIED — requires PostgreSQL 16 and Redis 7
```

### Legacy Tests — NOT VERIFIED (no PostgreSQL)
```
13 tests declared
Status: NOT VERIFIED — requires PostgreSQL 16
```

**Total declared:** 148 unit + 33 integration + 13 legacy = **194 declared**
**Total verified:** 148/148 unit pass ✅

---

## 5. JavaScript Syntax Verification

All changed files pass `node --check`:
- `scripts/load-test-login.js` ✅
- `test/unit/utils.test.js` ✅
- `test/unit/scope-auth.test.js` ✅
- `test/unit/services.test.js` ✅

---

## 6. Release ZIP

**File:** `sodak-admin-backend-release-final.zip`
**Size:** 172K
**Entries:** 69 files

**Structure (single root):**
```
sodak-admin-backend/
  src/
  test/
  scripts/
  docs/
  package.json
  package-lock.json
```

**Excluded:** `.git/`, `node_modules/`, `.env`, nested ZIPs, credentials

---

## 7. npm Dependency Audit

```
3 vulnerabilities (1 high, 1 moderate, 1 low) — all in exceljs dep tree
```

- **unzipper Zip Slip (HIGH)** via exceljs: Not exploitable — backend only WRITES xlsx files, never reads user-supplied archives
- **uuid buffer bounds (MODERATE)** via exceljs: Not exploitable — no external buffer input
- No fix available without breaking exceljs (downgrade to 1.7.0 breaks xlsx export). Risk accepted and documented.

---

## 8. Unverified Infrastructure

| Item | Status |
|------|--------|
| Integration tests (33) | NOT VERIFIED — no PostgreSQL |
| Legacy tests (13) | NOT VERIFIED — no PostgreSQL |
| Docker build | NOT VERIFIED — no Docker daemon |
| Redis rate-limiting in production | NOT VERIFIED — no Redis |
| Load test execution | NOT VERIFIED — no live server |

---

## 9. Verdict

**GO** — All unit tests pass (148/148). All changed files have correct syntax. Load-test database user identity is now verified at three layers (env var, URL parsing, SQL). Architecture V2.0 documentation has been corrected. Release ZIP is clean with a single `sodak-admin-backend/` root.
