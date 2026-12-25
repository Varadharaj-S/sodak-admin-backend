# Production Audit Report

**Date:** 2026-12-24
**Branch:** `production-hardening`

## Summary

Comprehensive security and production-quality audit of the SODAK Admin Backend.
The existing codebase was already well-structured with solid foundations; this audit
identified and fixed targeted improvements without rewriting the architecture.

## Problems Identified and Fixed

### CRITICAL — Authentication Security

| # | Issue | Root Cause | Fix | File(s) |
|---|-------|-----------|-----|---------|
| 1 | JWT algorithm not restricted | `jwt.verify()` called without `algorithms` option, allowing algorithm confusion attacks | Added `algorithms: ['HS256']` restriction | `src/utils/tokens.js` |
| 2 | No JWT issuer/audience validation | Tokens from other systems with the same secret would be accepted | Added `issuer` and `audience` claims to sign and verify | `src/utils/tokens.js` |
| 3 | No refresh-token family revocation | A stolen refresh token could be replayed; only the individual token was rejected, not the entire session family | Added `family_id` column, family-wide revocation on reuse detection | `src/services/authService.js`, migration 003 |
| 4 | No rate limiting on login/refresh | Brute-force attacks against login and token refresh endpoints were unrestricted | Added sliding-window rate limiter: 15/min on login, 20/min on refresh, 100/min general | `src/middleware/rateLimiter.js`, `src/routes/auth.routes.js`, `src/app.js` |
| 5 | No logout-all-sessions endpoint | Users could not revoke all active sessions at once | Added `POST /api/v1/auth/logout-all` | `src/routes/auth.routes.js`, `src/services/authService.js` |

### HIGH — Security Hardening

| # | Issue | Root Cause | Fix | File(s) |
|---|-------|-----------|-----|---------|
| 6 | No CORS configuration | Missing CORS headers; frontend could not make cross-origin requests | Added configurable CORS with `CORS_ORIGIN` env var | `src/app.js` |
| 7 | No request correlation IDs | Errors in logs could not be traced to specific requests | Added `X-Request-Id` header generation and propagation | `src/middleware/requestId.js`, `src/app.js`, `src/middleware/errorHandler.js` |
| 8 | Excel formula injection | User-controlled strings in export cells could start with `=`, `+`, `-`, `@` | Added `sanitizeCell()` to prefix formula-triggering characters | `src/services/exportService.js` |
| 9 | LIMIT/OFFSET interpolated into SQL | Although values were always safe integers from `paging()`, they were string-interpolated rather than parameterized | Changed all LIMIT/OFFSET to use `$N` bind parameters | `src/services/directoryService.js`, `src/services/authorAssetService.js` |

### MEDIUM — Production Readiness

| # | Issue | Fix | File(s) |
|---|-------|-----|---------|
| 10 | Health check doesn't verify DB | Added `SELECT 1` probe; returns 503 when DB is unreachable | `src/app.js` |
| 11 | Graceful shutdown can hang | Added 15s force-kill timeout, duplicate signal protection, unhandledRejection handler | `src/server.js` |
| 12 | No Dockerfile | Created multi-stage production Dockerfile with non-root user | `Dockerfile` |
| 13 | Docker Compose lacks health checks | Added `pg_isready` health check, `depends_on` condition, restart policy | `docker-compose.yml` |
| 14 | Missing production env vars | Added `CORS_ORIGIN`, `TRUST_PROXY`, `PG_POOL_MAX` to example | `.env.example` |

## Existing Strengths (Preserved)

- All SQL queries use parameterized `$N` placeholders — no SQL injection
- Refresh tokens stored only as SHA-256 hashes
- Timing-safe login (dummy bcrypt compare for unknown emails)
- `FOR UPDATE` row locking in `assertCanManageStudent` prevents race conditions
- Singleton SUPERADMIN enforced by DB trigger
- Comprehensive RBAC with region-scoped authorization
- Soft-delete pattern preserves all audit history
- Transactional operations with automatic rollback
- Helmet security headers
- Request body size limits (100kb)
- Express 5 with Zod validation on all inputs
