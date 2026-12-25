# Database Improvements

## Migration 003: Refresh-Token Families

**File:** `db/migrations/003_refresh_token_families.sql`

### Changes
- Added `family_id TEXT NOT NULL` column to `refresh_tokens`
- Backfills existing tokens with `family_id = token_hash` (each becomes its own family)
- Added partial index `idx_refresh_tokens_family` on `family_id WHERE revoked_at IS NULL`

### Purpose
Enables refresh-token family revocation: when a revoked token is replayed (indicating theft),
the entire token family (all tokens descended from the same login) is revoked at once.

### Rollback
```sql
DROP INDEX IF EXISTS idx_refresh_tokens_family;
ALTER TABLE refresh_tokens DROP COLUMN IF EXISTS family_id;
```

## Query Improvements

### Parameterized LIMIT/OFFSET
All `LIMIT` and `OFFSET` values in directory queries were changed from string interpolation
to `$N` bind parameters. While the values were already safe integers from `paging()`, this
change provides defense-in-depth against any future regression.

**Files changed:**
- `src/services/directoryService.js` — `listStudents`, `listByRole`, `listAuditLogs`
- `src/services/authorAssetService.js` — `listAuthored`

### Existing Strengths (Unchanged)
- Connection pooling with configurable `PG_POOL_MAX` (default 20)
- Idle connection timeout (30s) and connection timeout (15s)
- Transaction helper `withTx()` with automatic rollback
- `FOR UPDATE` locking in `assertCanManageStudent`
- All queries use parameterized `$N` placeholders
- BIGINT type parser for safe integer conversion
- Idle client error handler prevents process crashes
- Foreign keys, unique constraints, and check constraints throughout the schema
- Partial indexes for active-only lookups (revoked_at IS NULL)

## Index Summary

The existing schema already has well-designed indexes. No new indexes were needed beyond
the family_id index for token revocation. Key existing indexes:

| Table | Index | Purpose |
|-------|-------|---------|
| users | `idx_users_status` | Active-user lookup |
| refresh_tokens | `idx_refresh_tokens_user` | Active tokens by user |
| refresh_tokens | `idx_refresh_tokens_family` (NEW) | Family revocation |
| admin_user_assignments | `uq_admin_user_active` | Prevent duplicate assignments |
| admin_regions | `uq_admin_regions_region_active` | One admin per region |
| audit_logs | `idx_audit_logs_actor_time` | Actor-based log queries |
| audit_logs | `idx_audit_logs_target` | Target-based log queries |
