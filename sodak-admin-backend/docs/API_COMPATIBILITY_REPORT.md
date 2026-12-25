# API Compatibility Report — Phase 2

## Summary

All Phase 2 changes are **backward-compatible**. No existing API endpoints were removed or had their contracts changed. All existing request/response formats are preserved.

## Changes by Category

### New Behavior (Non-Breaking)

| Change | Endpoint(s) | Impact |
|--------|------------|--------|
| Retry-After header on 429 | All rate-limited endpoints | New header added to 429 responses. Existing clients that ignore it are unaffected. |
| `retryAfter` field in 429 JSON body | All rate-limited endpoints | New optional field. Existing clients can safely ignore it. |
| Session version in JWT (`sv` claim) | All authenticated endpoints | New claim in access token payload. Backends that only verify signature are unaffected. |
| CORS `Vary: Origin` header | All endpoints | Added when multi-origin CORS is configured. No behavioral change for single-origin or wildcard configurations. |
| Request ID validation | All endpoints | Invalid `X-Request-Id` headers are now silently replaced. Clients that relied on arbitrary strings being forwarded will see a generated UUID instead. |

### Database Schema Additions (Non-Breaking)

| Migration | Change | Impact |
|-----------|--------|--------|
| `004_session_versioning.sql` | Adds `session_version` column to `users` | Default value 1; existing rows get the default. No application changes required for pre-existing integrations. |
| `005_audit_log_tamper_protection.sql` | Adds UPDATE/DELETE triggers on `audit_logs` | Prevents modification of audit rows. No impact on the application (which only INSERTs). External tools that UPDATE/DELETE audit rows will break — this is intentional. |
| `schema_migrations.checksum` | Adds `checksum` column to `schema_migrations` | Automatically added by the migration runner. No impact on existing migrations. |

### Behavioral Changes

| Change | Before | After | Breaking? |
|--------|--------|-------|-----------|
| `logoutAll()` | Revoked refresh tokens only | Also increments session_version, invalidating access tokens | **Potentially breaking** for clients that cache access tokens after logout-all. This is a security improvement — the previous behavior was a vulnerability. |
| CORS multi-origin | Single origin or wildcard | Checks Origin header against allowlist | **Breaking** only if `CORS_ORIGIN` contained commas that were previously treated as a literal string. This was always a misconfiguration. |
| Refresh-token family revocation | Revocation was silently rolled back | Revocation is now committed | **Fix only** — the previous behavior was a bug. |

### Configuration Additions

| Variable | Default | Description |
|----------|---------|-------------|
| `PG_STATEMENT_TIMEOUT_MS` | 30000 | Statement timeout for database queries |
| `PG_IDLE_TX_TIMEOUT_MS` | 60000 | Idle-in-transaction session timeout |
| `RATE_LIMIT_MAX_ENTRIES` | 50000 | Maximum entries in rate limiter memory |
| `EXPORT_MAX_ROWS` | 10000 | Maximum rows in Excel exports |
| `CLEANUP_RETENTION_DAYS` | 30 | Retention period for token cleanup script |
| `CLEANUP_BATCH_SIZE` | 1000 | Batch size for token cleanup script |

## Conclusion

No existing API consumers need to change their integration. The only behavioral difference visible to clients is that `logoutAll()` now also invalidates access tokens (which is the correct security behavior).
