# Security Report — Final Gap Closure

## Authentication

| Control | Status | Details |
|---------|--------|---------|
| Password hashing | PASS | bcrypt with configurable rounds (default 12); native addon with JS fallback |
| Plaintext password storage | PASS | Never stored; only bcrypt hashes |
| JWT algorithm restriction | PASS | Locked to HS256; algorithm confusion attacks blocked |
| JWT issuer/audience | PASS | `iss: sodak-admin-backend`, `aud: sodak-platform` validated on every request |
| JWT expiry | PASS | Configurable TTL (default 15 min) |
| Refresh-token hashing | PASS | SHA-256 hash stored; raw token never persisted |
| Refresh-token rotation | PASS | Old token revoked atomically before new one is issued |
| Refresh-token reuse detection | PASS | Revoked token reuse triggers family-wide revocation |
| Refresh-token family serialization | PASS | `FOR UPDATE` row lock on family prevents concurrent race. Consume + issue in same transaction. |
| Refresh-token family revocation commits | PASS | Reuse path returns result (not throws), so `withTx` commits the revocation |
| Access-token revocation | PASS | `session_version` in JWT; `logoutAll()` increments version |
| Logout single session | PASS | `POST /auth/logout` revokes the presented refresh token |
| Logout all sessions | PASS | Revokes refresh tokens AND increments session version |
| Login rate limiting | PASS | 15/min per IP; Redis-backed when configured |
| Refresh rate limiting | PASS | 20/min per IP; Redis-backed when configured |
| General rate limiting | PASS | 100/min per IP; Redis-backed when configured |
| Rate limit Retry-After | PASS | 429 responses include `Retry-After` header |
| Rate limit bounded memory | PASS | In-memory capped at 50K entries; Redis keys auto-expire |
| Disabled account protection | PASS | Disabled/deleted/pending accounts rejected even with valid JWT |
| Timing-safe login | PASS | Unknown emails still run bcrypt compare at real cost factor |
| Production credential validation | PASS | Startup rejects `CHANGEME` placeholder in JWT_SECRET and SUPERADMIN_PASSWORD |

## Authorization

| Control | Status | Details |
|---------|--------|---------|
| Centralized middleware | PASS | `authenticate` + `requireAnyRole` on all protected routes |
| DB-authoritative roles | PASS | Roles re-read from DB on every request; JWT role claims ignored |
| Region-scoped access | PASS | Admins see only students in their assigned regions |
| Privilege escalation protection | PASS | Super admin account cannot be changed via API |
| Self-action prevention | PASS | Users cannot perform admin actions on their own account |
| Cross-region isolation | PASS | Admin gets 404 (not 403) for users outside their region |
| Ownership validation | PASS | `assertCanManageStudent` with FOR UPDATE lock |

## Input Validation

| Control | Status | Details |
|---------|--------|---------|
| Zod schema validation | PASS | All request bodies validated with strict schemas |
| Path parameter validation | PASS | `pathId()` ensures positive integers only |
| Query parameter validation | PASS | `intQuery()` rejects malformed values with 400 |
| Audit targetId validation | PASS | `targetId` validated against `^[A-Za-z0-9:_-]{1,255}$` |
| SQL injection protection | PASS | All queries use parameterized `$N` placeholders |
| Request body size limit | PASS | 100kb limit via Express JSON parser |
| XSS risk reduction | PASS | Helmet security headers; JSON-only API |
| Request ID validation | PASS | Incoming X-Request-Id validated against safe pattern |

## Data Protection

| Control | Status | Details |
|---------|--------|---------|
| Error detail leakage | PASS | PG UNIQUE/CHECK/FK errors return generic messages; no constraint names, column names, table names, or values exposed |
| Stack trace leakage | PASS | 500 errors return `"Internal server error"` only |
| Log redaction | PASS | Sensitive keywords redacted from server-side error logs |
| Audit logging | PASS | All sensitive operations logged with actor, action, target |
| Audit log tamper protection | PASS | DB triggers prevent UPDATE/DELETE on `audit_logs` |
| Credential-free audit logs | PASS | Passwords and tokens never appear in audit records |
| Excel formula injection | PASS | Cell values prefixed with `'` when starting with `=+\-@` |
| Excel export bounded | PASS | Capped at 10,000 rows (configurable) |
| Soft-delete preservation | PASS | No destructive deletes; `deleted_at` / `revoked_at` pattern |

## Infrastructure

| Control | Status | Details |
|---------|--------|---------|
| CORS multi-origin | PASS | Comma-separated origins; per-request matching; `Vary: Origin` |
| CORS wildcard+credentials | PASS | Wildcard mode does not set `Allow-Credentials`; allowlist mode sets it |
| Security headers | PASS | Helmet with defaults (CSP, HSTS, etc.) |
| TRUST_PROXY validation | PASS | Supports numeric, boolean, string; defaults to `1` |
| Statement timeouts | PASS | 30s statement, 60s idle-in-transaction |
| Migration checksums | PASS | SHA-256; legacy empty checksums backfilled safely |
| Migration advisory locking | PASS | Lock released in `finally` block even on error |
| Non-root container | PASS | Dockerfile runs as `sodak` user |
| Node.js version | PASS | Upgraded to Node 22 LTS |
| Docker credentials | PASS | No hardcoded passwords; environment variable injection required |
| Docker port exposure | PASS | PostgreSQL bound to `127.0.0.1` only |
| Health check | PASS | `/actuator/health` verifies DB connectivity |
| Graceful shutdown | PASS | 15s timeout with forced exit |

## Remaining Considerations

1. **TLS termination**: Expected at the reverse proxy layer, not in the Node.js process.
2. **Redis availability**: Rate limiting falls back to in-memory when Redis is unavailable. Document whether this is acceptable for the deployment.
3. **Refresh-token cleanup**: Use `scripts/cleanup-tokens.js` on a daily cron schedule.
4. **npm audit**: `exceljs` has transitive dependency vulnerabilities (unzipper, uuid) — not exploitable in current usage. See KNOWN_LIMITATIONS.md.
5. **Integration tests**: Require a running PostgreSQL instance. Not runnable in environments without database access.
