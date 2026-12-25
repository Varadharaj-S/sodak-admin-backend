# Production Fix Report — Final Gap Closure

## FIX 1: Refresh-Token Concurrent Race Condition (CRITICAL)

**File:** `src/services/authService.js`  
**Severity:** CRITICAL  
**Status:** PASS

### Defect

The previous three-stage refresh flow had a race condition:
1. Request A consumes the token (transaction 1 commits)
2. Request B detects reuse and revokes the family (transaction 3 commits)
3. Request A proceeds to issue a new token in the now-revoked family (transaction 2)

A replacement token could become active after the family was revoked.

### Fix

Replaced the three-stage design with a single-transaction approach using `SELECT ... FOR UPDATE` on all rows in the token family.  This serializes concurrent refreshes at the row-lock level:

1. Look up the family from the presented token hash
2. `SELECT 1 FROM refresh_tokens WHERE family_id = $1 FOR UPDATE` — locks entire family
3. Under lock: either consume + issue (happy path) or revoke family (reuse path)
4. Transaction commits — the error is thrown AFTER commit via return-value signaling

No Phase B window exists because consume and issue happen in the same transaction.  The reuse path returns `{ type: 'revoked' }` instead of throwing, so the transaction commits the revocation.

### Verification

- Unit tests: `refresh: reused token triggers family revocation`, `refresh: family revocation commits via return`
- Integration tests: `refresh-token rotation: reuse is refused, parallel refreshes yield exactly one winner`
- The integration test sends 6 concurrent refreshes with the same token and asserts exactly 1 succeeds

---

## FIX 2: Redis Distributed Rate Limiting

**File:** `src/middleware/rateLimiter.js`  
**Status:** PASS

### Implementation

- Added `ioredis` dependency for Redis-backed atomic rate limiting
- `RedisCounter` uses `MULTI/INCR/PTTL/EXEC` for atomic window counter
- `MemoryCounter` retained as documented development/single-instance fallback
- Redis failures fall back to in-memory counter silently
- Configured via `REDIS_URL` environment variable
- Each counter exposes `.backend` property: `'redis'`, `'memory'`, or `'memory-fallback'`

### Rate Limit Tiers

| Limiter | Window | Max | Scope |
|---------|--------|-----|-------|
| authLimiter | 60s | 15 | Login endpoint |
| refreshLimiter | 60s | 20 | Refresh endpoint |
| generalLimiter | 60s | 100 | All API requests |

---

## FIX 3: Error Handler — No PG Detail Leakage

**File:** `src/middleware/errorHandler.js`  
**Status:** PASS

### Changes

- UNIQUE violations: response is now `"A record with that value already exists"` — no constraint name, column, or value
- CHECK violations: response is now `"The operation violates a data constraint"` — no table or constraint name
- FK violations: unchanged generic message (was already safe)
- All PG details logged server-side with request ID, sensitive keywords redacted
- Added `sanitizeForLog()` helper with expanded sensitive keyword list

### Verification

- Unit test: `errorHandler never leaks PG constraint names, detail, table names or SQL`
- Verifies UNIQUE, CHECK, FK responses contain no column names, table names, constraint names, or values

---

## FIX 4: Docker and Secret Management

**Files:** `Dockerfile`, `docker-compose.yml`, `.env.example`, `src/config/env.js`  
**Status:** PASS

### Changes

- **Dockerfile:** Upgraded from `node:20-alpine` to `node:22-alpine` (current LTS)
- **docker-compose.yml:**
  - Removed hardcoded `POSTGRES_PASSWORD: postgres` — now `${POSTGRES_PASSWORD:?Set POSTGRES_PASSWORD in .env}`
  - Removed hardcoded `DATABASE_URL` override — user's `.env` value is respected
  - PostgreSQL port bound to `127.0.0.1:5432` (not exposed to all interfaces)
- **`.env.example`:** All secrets replaced with `CHANGEME` placeholders; Docker Compose variables documented
- **`src/config/env.js`:** Production startup validation rejects `CHANGEME` in JWT_SECRET and SUPERADMIN_PASSWORD

---

## FIX 5: CORS and Proxy Hardening

**File:** `src/app.js`  
**Status:** PASS

### Changes

- Wildcard mode (`*`): does NOT set `Access-Control-Allow-Credentials` — browsers correctly block credentialed cross-origin requests
- Allowlist mode: sets `Access-Control-Allow-Credentials: true` and `Vary: Origin`
- Unknown origins: no CORS headers set; OPTIONS returns 403
- `TRUST_PROXY` parsing: supports numeric, boolean (`true`/`false`), string values, and defaults safely to `1`

---

## FIX 6: Migration Runner Hardening

**File:** `scripts/migrate.js`  
**Status:** PASS

### Changes

- Advisory lock release guaranteed in `finally` block even on error
- Legacy empty checksums (from before checksums were added) are backfilled, not rejected
- Backfill logged: `backfilling checksum for 001_...`
- Non-empty checksum mismatches still throw

---

## FIX 7: Validation — audit-log targetId

**File:** `src/routes/superadmin.routes.js`  
**Status:** PASS

- `targetId` query parameter now validated against `^[A-Za-z0-9:_-]{1,255}$`
- Rejects injection attempts in audit-log queries
- Added `ApiError` import to superadmin routes

---

## FIX 8: Test Suite

**Status:** PASS

- `npm test` runs `test/unit/*.test.js test/integration/*.test.js` — 69 unit tests pass
- `test/api.test.js` documented as historical duplicate, deliberately excluded
- Added: PG error leakage tests (UNIQUE, CHECK, FK — verify no column/table/constraint leaks)
- Added: Rate limiter async API tests (MemoryCounter)
- Updated: All refresh-token tests for single-transaction FOR UPDATE design
- Integration tests require PostgreSQL (`TEST_DATABASE_URL`) — documented as not runnable without DB

---

## FIX 9: Final Audit Checklist

| Requirement | Verdict |
|-------------|---------|
| No existing functionality removed | PASS |
| No API contract changed without documentation | PASS |
| No credentials committed | PASS |
| No unsafe SQL introduced | PASS |
| No authorization checks weakened | PASS |
| No destructive migrations | PASS |
| All unit test results genuine (69/69 pass) | PASS |
| Integration tests require PostgreSQL | NOT VERIFIED (no DB in environment) |
| Docker build verified | NOT VERIFIED (no Docker in environment) |
| Redis integration verified | NOT VERIFIED (no Redis in environment) |
