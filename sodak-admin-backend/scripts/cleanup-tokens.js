// Removes expired and revoked refresh tokens older than the retention period.
// Run via cron or manually: node scripts/cleanup-tokens.js
// Config: CLEANUP_RETENTION_DAYS (default 30), CLEANUP_BATCH_SIZE (default 1000)

const { pool, query } = require('../src/config/db');

const RETENTION_DAYS = Number(process.env.CLEANUP_RETENTION_DAYS || 30);
const BATCH_SIZE = Number(process.env.CLEANUP_BATCH_SIZE || 1000);

async function cleanup() {
  let totalDeleted = 0;
  let deleted;

  do {
    const result = await query(
      `DELETE FROM refresh_tokens
       WHERE ctid IN (
         SELECT ctid FROM refresh_tokens
         WHERE (revoked_at IS NOT NULL AND revoked_at < NOW() - ($1 || ' days')::interval)
            OR (expires_at < NOW() - ($1 || ' days')::interval)
         LIMIT $2
       )`,
      [String(RETENTION_DAYS), BATCH_SIZE]);
    deleted = result.rowCount;
    totalDeleted += deleted;
    if (deleted > 0) console.log(`deleted ${deleted} tokens (total: ${totalDeleted})`);
  } while (deleted === BATCH_SIZE);

  console.log(`cleanup complete: ${totalDeleted} tokens removed (retention: ${RETENTION_DAYS} days)`);
  await pool.end();
}

cleanup().catch((e) => { console.error(e); process.exit(1); });
