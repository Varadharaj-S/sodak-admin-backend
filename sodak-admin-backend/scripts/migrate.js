// Hardened forward-only SQL migration runner:
// - PostgreSQL advisory lock prevents concurrent runners
// - SHA-256 checksums detect tampered migration files
// - Legacy empty checksums require explicit MIGRATION_ALLOW_BACKFILL=true
// - A trusted checksum manifest (db/migrations/checksums.json) can pre-verify legacy migrations
// - Advisory lock is always released, even on error

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { pool } = require('../src/config/db');

const LOCK_ID = 741953282;

function checksum(content) {
  return crypto.createHash('sha256').update(content).digest('hex');
}

function loadManifest(dir) {
  const manifestPath = path.join(dir, 'checksums.json');
  if (!fs.existsSync(manifestPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (e) {
    throw new Error(`Failed to parse migration manifest ${manifestPath}: ${e.message}`);
  }
}

async function migrate() {
  const dir = path.join(__dirname, '..', 'db', 'migrations');
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
  const manifest = loadManifest(dir);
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

    // Verify all historical migrations still exist on disk.
    for (const [name] of done) {
      const filePath = path.join(dir, name);
      if (!fs.existsSync(filePath)) {
        throw new Error(`Historical migration ${name} was applied but the file no longer exists on disk. Aborting.`);
      }
    }

    // Verify all non-empty checksums match, and collect empty ones.
    const needsBackfill = [];
    for (const [name, existing] of done) {
      const content = fs.readFileSync(path.join(dir, name), 'utf8');
      const hash = checksum(content);
      if (existing && existing !== '' && existing !== hash) {
        throw new Error(`Checksum mismatch for ${name}: expected ${existing}, got ${hash}. Migration file was modified after it was applied.`);
      }
      if (!existing || existing === '') {
        needsBackfill.push({ name, hash });
      }
    }

    // Backfill empty checksums only with explicit operator authorization.
    if (needsBackfill.length > 0) {
      const allowBackfill = process.env.MIGRATION_ALLOW_BACKFILL === 'true';

      for (const { name, hash } of needsBackfill) {
        // If a trusted manifest exists, verify the hash against it.
        if (manifest && manifest[name]) {
          if (manifest[name] !== hash) {
            throw new Error(
              `Migration ${name} does not match the trusted manifest. ` +
              `Manifest expects ${manifest[name]}, file has ${hash}. ` +
              'The migration file may have been modified after deployment.');
          }
          console.log(`backfilling checksum for ${name} (verified against manifest)`);
          await client.query('UPDATE schema_migrations SET checksum = $1 WHERE name = $2', [hash, name]);
        } else if (allowBackfill) {
          console.warn(`backfilling checksum for ${name} (MIGRATION_ALLOW_BACKFILL=true, no manifest verification)`);
          await client.query('UPDATE schema_migrations SET checksum = $1 WHERE name = $2', [hash, name]);
        } else {
          throw new Error(
            `Migration ${name} has an empty checksum and cannot be automatically verified. ` +
            'To backfill, either:\n' +
            '  1. Create db/migrations/checksums.json with trusted hashes, or\n' +
            '  2. Set MIGRATION_ALLOW_BACKFILL=true after manually verifying migration history.\n' +
            `Current file hash: ${hash}`);
        }
      }
    }

    for (const f of files) {
      if (done.has(f)) continue;

      const content = fs.readFileSync(path.join(dir, f), 'utf8');
      const hash = checksum(content);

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

if (require.main === module) {
  migrate().catch((e) => { console.error(e); process.exit(1); });
}

module.exports = { migrate, checksum, loadManifest };
