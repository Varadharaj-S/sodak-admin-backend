-- 003: Refresh-token family tracking for reuse detection and family revocation.
-- Each login starts a new family; rotation inherits the family. If a revoked
-- token is presented again (replay/theft), the entire family is revoked.

ALTER TABLE refresh_tokens ADD COLUMN family_id TEXT NULL;

-- Backfill: each existing token becomes its own family (safe, no semantic change)
UPDATE refresh_tokens SET family_id = token_hash WHERE family_id IS NULL;

ALTER TABLE refresh_tokens ALTER COLUMN family_id SET NOT NULL;

CREATE INDEX idx_refresh_tokens_family ON refresh_tokens(family_id) WHERE revoked_at IS NULL;
