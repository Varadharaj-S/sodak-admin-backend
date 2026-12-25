# Deployment Guide

## Prerequisites

- Node.js >= 18
- PostgreSQL >= 14
- (Optional) Docker and Docker Compose

## Quick Start (Development)

```bash
# 1. Start PostgreSQL (using Docker)
docker compose up -d db

# 2. Configure environment
cp .env.example .env
# Edit .env with your values: DATABASE_URL, JWT_SECRET, SUPERADMIN_EMAIL, SUPERADMIN_PASSWORD

# 3. Install dependencies
npm install

# 4. Run migrations
npm run migrate

# 5. Start the server
npm run dev    # watch mode
npm start      # production mode
```

## Docker Deployment

```bash
# Build and start everything
cp .env.example .env
# Edit .env with production values
docker compose up -d --build
```

## Production Configuration

### Required Environment Variables

| Variable | Description | Example |
|----------|-------------|---------|
| `DATABASE_URL` | PostgreSQL connection string | `postgres://user:pass@host:5432/sodak` |
| `JWT_SECRET` | At least 32 characters, cryptographically random | Use: `node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"` |
| `SUPERADMIN_EMAIL` | Initial super admin email (used once) | `admin@company.com` |
| `SUPERADMIN_PASSWORD` | Initial super admin password (min 12 chars) | Strong password |

### Optional Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `PORT` | 8080 | Server port |
| `ACCESS_TOKEN_TTL_MINUTES` | 15 | JWT access token lifetime |
| `REFRESH_TOKEN_TTL_DAYS` | 14 | Refresh token lifetime |
| `BCRYPT_ROUNDS` | 12 | Password hashing cost factor |
| `CORS_ORIGIN` | `*` | Allowed CORS origins (comma-separated or `*`) |
| `TRUST_PROXY` | 1 | Trust proxy depth (for rate limiting behind reverse proxy) |
| `PG_POOL_MAX` | 20 | PostgreSQL connection pool size |
| `PG_STATEMENT_TIMEOUT_MS` | 30000 | Statement timeout (ms) for queries |
| `PG_IDLE_TX_TIMEOUT_MS` | 60000 | Idle-in-transaction session timeout (ms) |
| `RATE_LIMIT_MAX_ENTRIES` | 50000 | Maximum entries in rate limiter memory |
| `EXPORT_MAX_ROWS` | 10000 | Maximum rows in Excel exports |
| `CLEANUP_RETENTION_DAYS` | 30 | Retention days for token cleanup script |
| `CLEANUP_BATCH_SIZE` | 1000 | Batch size for token cleanup script |
| `NODE_ENV` | — | Set to `production` to disable Morgan logging |

## Database Migrations

Migrations are forward-only and tracked in the `schema_migrations` table.

```bash
# Run pending migrations
npm run migrate

# Check current migration state
psql $DATABASE_URL -c "SELECT * FROM schema_migrations ORDER BY applied_at"
```

### Migration Files

1. `001_sodak_platform_v2_schema.sql` — Full platform schema
2. `002_roles_regions_superadmin_singleton.sql` — Roles, regions, super admin trigger
3. `003_refresh_token_families.sql` — Refresh-token family tracking
4. `004_session_versioning.sql` — Session version column for access-token revocation
5. `005_audit_log_tamper_protection.sql` — Immutable audit logs (UPDATE/DELETE triggers)

### Migration Runner Features

- **Advisory locking** prevents concurrent migration runners
- **SHA-256 checksums** detect modified migration files after they were applied
- **Automatic schema upgrade** adds `checksum` column to `schema_migrations` on first Phase 2 run

### Rollback (005)

```sql
DROP TRIGGER IF EXISTS audit_logs_no_delete ON audit_logs;
DROP TRIGGER IF EXISTS audit_logs_no_update ON audit_logs;
DROP FUNCTION IF EXISTS prevent_audit_mutation();
DELETE FROM schema_migrations WHERE name = '005_audit_log_tamper_protection.sql';
```

### Rollback (004)

```sql
ALTER TABLE users DROP COLUMN IF EXISTS session_version;
DELETE FROM schema_migrations WHERE name = '004_session_versioning.sql';
```

### Rollback (003)

```sql
DROP INDEX IF EXISTS idx_refresh_tokens_family;
ALTER TABLE refresh_tokens DROP COLUMN IF EXISTS family_id;
DELETE FROM schema_migrations WHERE name = '003_refresh_token_families.sql';
```

## Health Check

```bash
curl http://localhost:8080/actuator/health
# Returns {"status":"UP"} (200) or {"status":"DOWN"} (503)
```

## Running Tests

```bash
# Unit tests (no database required)
npm run test:unit

# Integration tests (requires PostgreSQL)
export TEST_DATABASE_URL=postgres://postgres@localhost:5432/sodak_test
npm run test:integration

# All tests
npm test

# Coverage
npm run test:coverage
```

## Production Checklist

- [ ] Set a strong, unique `JWT_SECRET` (not the default)
- [ ] Set a strong `SUPERADMIN_PASSWORD`
- [ ] Set `CORS_ORIGIN` to your frontend domain(s)
- [ ] Set `NODE_ENV=production`
- [ ] Configure TLS termination at the reverse proxy
- [ ] Set `TRUST_PROXY` to match your proxy depth
- [ ] Run `npm run migrate` before first start
- [ ] Verify health check: `GET /actuator/health`
- [ ] Set up log aggregation (structured JSON logs on stderr)
- [ ] Schedule token cleanup: `node scripts/cleanup-tokens.js` (daily cron)
- [ ] Monitor connection pool usage (`PG_POOL_MAX`)
- [ ] Verify audit log tamper protection: `UPDATE audit_logs SET action='X' WHERE log_id=1` should fail
