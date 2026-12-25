# Known Limitations

## 1. Redis Rate Limiting Fallback

Rate limiting uses Redis when `REDIS_URL` is configured, with automatic fallback to in-memory `MemoryCounter` when Redis is unavailable. This means:

- **With Redis:** Limits are shared across all application instances. Keys auto-expire.
- **Without Redis (fallback):** Limits are per-process, not shared. A restart resets all counters.
- **Failover:** If Redis becomes unavailable at runtime, new requests fall back to in-memory silently. Existing Redis counters are lost on reconnect (keys may have expired).

**Configuration:**
- `REDIS_URL` — Redis connection string (e.g., `redis://localhost:6379`)
- In-memory counter bounded to 50,000 entries max

**Deployment consideration:** For single-instance deployments, in-memory fallback is adequate. For multi-instance deployments, ensure Redis is available and monitored.

## 2. npm Audit Vulnerabilities in exceljs

```
unzipper <=0.12.4  — Zip Slip Arbitrary File Write (high)
uuid <11.1.1       — Missing buffer bounds check (moderate)
```

Both are transitive dependencies of `exceljs`. The `unzipper` vulnerability is in ZIP file parsing — since this application only *writes* Excel files and never *reads* ZIP input, the attack surface is not exposed. The `uuid` issue affects v3/v5/v6 generation with a user-supplied buffer, which is not used here.

**Resolution:** Upgrade `exceljs` when a patched version is released, or replace with an alternative XLSX writer.

## 3. Docker Build Not Validated

Docker is not available in the current environment. The Dockerfile and docker-compose.yml have been updated but not tested with an actual build. Manual validation is required before production deployment.

## 4. Access Token Revocation Granularity

Session versioning (logout-all) invalidates **all** access tokens for a user. There is no mechanism to revoke a single access token without affecting all sessions. This is by design — single-token revocation would require a token blacklist.

## 5. Refresh-Token Cleanup Requires Scheduling

The `scripts/cleanup-tokens.js` script removes expired and revoked tokens but must be scheduled externally (e.g., cron job, Kubernetes CronJob). It is not built into the application lifecycle.

**Recommended schedule:** Daily, during low-traffic hours.

```bash
# Example crontab entry
0 3 * * * node /app/scripts/cleanup-tokens.js
```

**Environment variables:**
- `CLEANUP_RETENTION_DAYS` (default: 30) — tokens older than this are eligible for deletion
- `CLEANUP_BATCH_SIZE` (default: 1000) — rows deleted per batch to avoid long locks

## 6. Audit Log Tamper Protection Limitations

The `BEFORE UPDATE/DELETE` triggers on `audit_logs` prevent mutation through normal SQL. However:
- A PostgreSQL superuser can disable triggers (`ALTER TABLE audit_logs DISABLE TRIGGER ALL`)
- Direct filesystem access to the data directory bypasses all database protections

For regulatory compliance, consider PostgreSQL's `pgaudit` extension and append-only storage.

## 7. Excel Export Row Limit

Exports are bounded to `EXPORT_MAX_ROWS` (default: 10,000) rows. Colleges with more members will have their export truncated. This prevents memory exhaustion on large datasets.

## 8. CORS Wildcard vs. Credentials

When `CORS_ORIGIN` is set to `*` (the default), `Access-Control-Allow-Credentials` is NOT set — browsers will not send credentials with cross-origin requests. For production, always set explicit origins (comma-separated).

## 9. Integration Tests Require PostgreSQL

Integration tests require a running PostgreSQL instance with `TEST_DATABASE_URL` configured. They cannot run in environments without database access. The test drops and recreates the `public` schema, so a dedicated test database is required.

## 10. Redis Integration Not Validated

The `RedisCounter` class and `getRedisClient()` factory have not been tested against a running Redis instance in this environment. The implementation uses `ioredis` with `lazyConnect: true` and `maxRetriesPerRequest: 1`. Validate with a Redis instance before relying on distributed rate limiting in production.

## 11. PostgreSQL Concurrency Tests Not Validated

The FOR UPDATE family-level serialization in refresh-token rotation has been implemented and unit-tested with mocked transactions. True concurrency testing (multiple simultaneous refresh requests against the same family) requires a running PostgreSQL instance and has NOT been validated.
