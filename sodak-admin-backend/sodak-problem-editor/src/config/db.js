import fs from 'node:fs';
import path from 'node:path';
import { env } from './env.js';
import { logger } from './logger.js';
import { dbDuration, dbPool } from './metrics.js';
import { migrate, migrationStatus } from './migrator.js';

let impl;
let kind;
const MIGRATION_LOCK = 7740010;

const normalize = (v) => (typeof v === 'bigint' ? Number(v) : v);

export async function initDb({ migrate: runMigrations = true } = {}) {
  if (env.databaseUrl) {
    const pg = (await import('pg')).default;
    pg.types.setTypeParser(20, (v) => Number(v)); // BIGINT -> number
    pg.types.setTypeParser(1700, (v) => Number(v)); // NUMERIC -> number
    impl = new pg.Pool({
      connectionString: env.databaseUrl,
      max: env.dbPoolMax,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 5_000,
      statement_timeout: env.dbStatementTimeoutMs,
      application_name: `sodak-${env.roleLabel.replace(/,/g, '+')}`,
    });
    // An idle client can die (network, server restart). Log it instead of crashing the process.
    impl.on('error', (err) => logger.error({ err }, 'idle database client error'));
    kind = 'postgresql';
  } else {
    const { PGlite } = await import('@electric-sql/pglite');
    const dir = env.pgliteDir;
    if (dir && dir !== 'memory://') {
      fs.mkdirSync(path.dirname(path.resolve(dir)), { recursive: true });
      impl = new PGlite(dir);
    } else {
      impl = new PGlite();
    }
    await impl.waitReady;
    kind = 'embedded postgres (pglite)';
  }
  if (kind === "postgresql") dbPool.collect = function collect() { this.set({ state: "total" }, impl.totalCount); this.set({ state: "idle" }, impl.idleCount); this.set({ state: "waiting" }, impl.waitingCount); };
  if (runMigrations) await ensureSchema();
  return kind;
}

// q(sql, params) runs one statement on `target`; q.exec(sql) runs a multi-statement script (migrations).
const makeQ = (target, isPg) => {
  const q = (sql, params = []) => exec(target, sql, params);
  q.exec = isPg ? (sql) => target.query(sql) : (sql) => target.exec(sql);
  return q;
};

// What the migrator needs from the database. On PostgreSQL one dedicated connection holds a session-level advisory lock
// while migrations run, so processes starting at the same moment (api, worker, scheduler, migrate job) take turns.
const migrationDb = () => ({
  query: (sql, params) => query(sql, params),
  async withLock(fn) {
    if (kind !== 'postgresql') {
      return fn({ q: makeQ(impl, false), transaction: (work) => impl.transaction((tx) => work(makeQ(tx, false))) });
    }
    const client = await impl.connect();
    try {
      await client.query('SET statement_timeout = 0'); // waiting for the lock may take longer than the normal query limit
      await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK]);
      const q = makeQ(client, true);
      const transaction = async (work) => {
        await client.query('BEGIN');
        try { const r = await work(q); await client.query('COMMIT'); return r; } catch (err) { await client.query('ROLLBACK').catch(() => {}); throw err; }
      };
      return await fn({ q, transaction });
    } finally {
      await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK]).catch(() => {});
      await client.query('RESET statement_timeout').catch(() => {});
      client.release();
    }
  },
});
export const getMigrationDb = migrationDb;

// Applies pending migrations (AUTO_MIGRATE, the default) or only verifies that none are pending (AUTO_MIGRATE=false: the
// deployment runs `npm run migrate` as a separate step, and application processes refuse to start on an outdated schema).
async function ensureSchema() {
  if (env.autoMigrate) {
    await migrate(migrationDb(), { log: (m) => logger.info(m), allowNewer: env.allowNewerSchema });
    return;
  }
  const pending = (await migrationStatus(migrationDb())).filter((m) => m.state !== 'applied' && !(env.allowNewerSchema && m.state === 'UNKNOWN_TO_THIS_BUILD'));
  if (pending.length) throw new Error(`database schema is not up to date (${pending.map((m) => `${m.file}: ${m.state}`).join(', ')}). Run: npm run migrate`);
}

async function exec(target, sql, params) {
  const started = performance.now();
  try {
    const res = await target.query(sql, params);
    const rows = res.rows.map((row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, normalize(v)])));
    return { rows, rowCount: res.rowCount ?? rows.length };
  } finally {
    const ms = performance.now() - started;
    dbDuration.observe({ op: sql.trimStart().split(/\s/, 1)[0].toUpperCase() }, ms / 1000);
    if (ms > env.slowQueryMs) logger.warn({ durationMs: Math.round(ms), sql: sql.replace(/\s+/g, ' ').slice(0, 240) }, 'slow query');
  }
}

export const query = (sql, params = []) => exec(impl, sql, params);

// Runs fn(q) inside one transaction. q(sql, params) behaves like query() but on the transaction's connection.
// Keep these short: never hold a transaction open while code is executing.
export async function withTransaction(fn) {
  if (kind === 'postgresql') {
    const client = await impl.connect();
    try {
      await client.query('BEGIN');
      const result = await fn((sql, params = []) => exec(client, sql, params));
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }
  return impl.transaction((tx) => fn((sql, params = []) => exec(tx, sql, params)));
}

export const ping = async () => { await query('SELECT 1'); return true; };

// Pool health: waiting > 0 means requests are queueing for a connection; total - idle > 0 with no load means a leak.
export const poolStats = () => (kind === 'postgresql' ? { total: impl.totalCount, idle: impl.idleCount, waiting: impl.waitingCount, max: impl.options.max } : null);
// The server-side limit that (processes x pool size) must stay under.
export async function serverMaxConnections() {
  if (kind !== 'postgresql') return null;
  return Number((await query('SHOW max_connections')).rows[0].max_connections);
}
export const dbKind = () => kind;

export async function closeDb() {
  if (!impl) return;
  await (kind === 'postgresql' ? impl.end() : impl.close()).catch((e) => logger.error({ err: e }, 'error while closing the database'));
  impl = null;
}
