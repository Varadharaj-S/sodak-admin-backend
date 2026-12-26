import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Versioned schema migrations: db/migrations/NNNN_name.sql, applied in order, each in its own transaction, recorded in
// schema_migrations with a checksum of the file as it was applied.
//   * safe with many processes starting at once (a PostgreSQL advisory lock serialises them; the losers find nothing to do)
//   * an applied migration that was edited afterwards is refused (checksum mismatch): history is append-only
//   * a database that is NEWER than the code (a migration this build does not know) is refused: an old build must not run
//     against a schema it does not understand (override with ALLOW_NEWER_SCHEMA=true during a rolling deploy)
//   * a database created by the pre-migration releases (tables exist, no schema_migrations) is adopted as 0001
export const MIGRATIONS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../db/migrations');
const LOCK = 7740010;
const FILE = /^(\d{4})_([a-z0-9_]+)\.sql$/;

const checksum = (sql) => crypto.createHash('sha256').update(sql.replace(/\r\n/g, '\n')).digest('hex');

export function loadMigrations(dir = MIGRATIONS_DIR) {
  const list = fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort().map((file) => {
    const m = FILE.exec(file);
    if (!m) throw new Error(`migration file "${file}" must be named NNNN_description.sql (lowercase)`);
    const sql = fs.readFileSync(path.join(dir, file), 'utf8');
    return { version: Number(m[1]), name: m[2], file, sql, checksum: checksum(sql) };
  });
  list.forEach((m, i) => { if (m.version !== i + 1) throw new Error(`migrations must be numbered 0001, 0002, ... without gaps or duplicates (found ${m.file} at position ${i + 1})`); });
  return list;
}

const TABLE = `CREATE TABLE IF NOT EXISTS schema_migrations (
  version      INT PRIMARY KEY,
  name         TEXT NOT NULL,
  checksum     CHAR(64) NOT NULL,
  applied_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  execution_ms INT NOT NULL DEFAULT 0
)`;

// db = { query(sql, params) -> {rows}, withLock(fn({ q, transaction })) }  (see config/db.js for the two implementations).
// q(sql, params) runs one statement; q.exec(sql) runs a whole multi-statement script.
export async function migrate(db, { log = () => {}, allowNewer = false, dir = MIGRATIONS_DIR, dryRun = false } = {}) {
  const files = loadMigrations(dir);
  return db.withLock(async ({ q, transaction }) => {
    await q(TABLE);
    let applied = (await q('SELECT version, name, checksum FROM schema_migrations ORDER BY version')).rows;

    if (!applied.length && (await q(`SELECT to_regclass('public.users') AS t`)).rows[0].t) {
      // Created by a release that applied db/schema.sql directly: that file is exactly migration 0001.
      const base = files[0];
      await q('INSERT INTO schema_migrations (version, name, checksum) VALUES ($1,$2,$3)', [base.version, base.name, base.checksum]);
      log(`adopted the existing database as migration ${base.file}`);
      applied = [{ version: base.version, name: base.name, checksum: base.checksum }];
    }

    const known = new Map(files.map((f) => [f.version, f]));
    for (const a of applied) {
      const f = known.get(a.version);
      if (!f) { if (allowNewer) continue; throw new Error(`database has migration ${a.version} (${a.name}) that this build does not contain: refusing to run an older build against a newer schema (ALLOW_NEWER_SCHEMA=true overrides)`); }
      if (f.checksum !== a.checksum) throw new Error(`migration ${f.file} was modified after it was applied (checksum mismatch). Never edit an applied migration: add a new one`);
    }
    const done = new Set(applied.map((a) => a.version));
    const pending = files.filter((f) => !done.has(f.version));
    if (dryRun) return { applied: [], pending: pending.map((p) => p.file), current: Math.max(0, ...applied.map((a) => a.version)) };

    const ran = [];
    for (const m of pending) {
      const t0 = Date.now();
      await transaction(async (tq) => {
        await tq.exec(m.sql);
        await tq('INSERT INTO schema_migrations (version, name, checksum, execution_ms) VALUES ($1,$2,$3,$4)', [m.version, m.name, m.checksum, Date.now() - t0]);
      });
      log(`applied migration ${m.file} (${Date.now() - t0} ms)`);
      ran.push(m.file);
    }
    return { applied: ran, pending: [], current: files.at(-1)?.version ?? 0 };
  });
}

export async function migrationStatus(db, dir = MIGRATIONS_DIR) {
  const files = loadMigrations(dir);
  let rows = [];
  try { rows = (await db.query('SELECT version, name, checksum, applied_at FROM schema_migrations ORDER BY version')).rows; } catch { /* table not created yet */ }
  const by = new Map(rows.map((r) => [r.version, r]));
  return files.map((f) => ({ version: f.version, file: f.file, state: !by.has(f.version) ? 'pending' : by.get(f.version).checksum === f.checksum ? 'applied' : 'MODIFIED', appliedAt: by.get(f.version)?.applied_at ?? null }))
    .concat(rows.filter((r) => !files.some((f) => f.version === r.version)).map((r) => ({ version: r.version, file: `${String(r.version).padStart(4, '0')}_${r.name}.sql`, state: 'UNKNOWN_TO_THIS_BUILD', appliedAt: r.applied_at })));
}
