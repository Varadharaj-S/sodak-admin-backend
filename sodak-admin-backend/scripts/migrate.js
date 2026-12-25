// Hardened forward-only SQL migration runner:
// - PostgreSQL advisory lock prevents concurrent runners
// - SHA-256 checksums detect tampered migration files
// - Legacy empty checksums (from before checksums were added) are backfilled, not rejected
// - Advisory lock is always released, even on error

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { pool } = require('../src/config/db');

const LOCK_ID = 741953282;

function checksum(content) {
  return crypto.createHash('sha256').update(content).digest('hex');
}

async function migrate() {
  const dir = path.join(__dirname, '..', 'db', 'migrations');
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
  const client = await pool.connect();
  let lockAcquired = false;
  try {
    const lockResult = await client.query('SELECT pg_try_advisory_lock($1) AS acquired', [LOCK_ID]);
    if (!lockResult.rows[0].acquired) {
      throw new Error('Another migration runner is already running (advisory lock not acquired)');
    }
    lockAcquired = true;

    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        name TEXT PRIMARY KEY,
        checksum TEXT NOT NULL DEFAULT '',
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    await client.query(`
      ALTER TABLE schema_migrations ADD COLUMN IF NOT EXISTS checksum TEXT NOT NULL DEFAULT ''
    `);

    const { rows } = await client.query('SELECT name, checksum FROM schema_migrations ORDER BY name');
    const done = new Map(rows.map((r) => [r.name, r.checksum]));

    for (const f of files) {
      const content = fs.readFileSync(path.join(dir, f), 'utf8');
      const hash = checksum(content);

      if (done.has(f)) {
        const existing = done.get(f);
        if (!existing || existing === '') {
          // Legacy migration applied before checksums — backfill it.
          console.log(`backfilling checksum for ${f}`);
          await client.query('UPDATE schema_migrations SET checksum = $1 WHERE name = $2', [hash, f]);
        } else if (existing !== hash) {
          throw new Error(`Checksum mismatch for ${f}: expected ${existing}, got ${hash}. Migration file was modified after it was applied.`);
        }
        continue;
      }

      console.log(`applying ${f} (checksum: ${hash.slice(0, 12)}...)`);
      await client.query('BEGIN');
      try {
        await client.query(content);
        await client.query('INSERT INTO schema_migrations(name, checksum) VALUES ($1, $2)', [f, hash]);
        await client.query('COMMIT');
      } catch (e) {
        await client.query('ROLLBACK');
        throw new Error(`${f} failed: ${e.message}`);
      }
    }
    console.log('migrations up to date');
  } finally {
    if (lockAcquired) {
      try { await client.query('SELECT pg_advisory_unlock($1)', [LOCK_ID]); } catch { /* releasing best-effort */ }
    }
    client.release();
    await pool.end();
  }
}

migrate().catch((e) => { console.error(e); process.exit(1); });
