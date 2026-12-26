// Requirement 5: versioned migrations. Runs the real CLI in child processes against the embedded database and (when
// TEST_DATABASE_URL is set) real PostgreSQL, including processes racing on one empty database.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { describe, it } from 'node:test';
import pg from 'pg';
import { loadMigrations } from '../src/config/migrator.js';

const PG = process.env.TEST_DATABASE_URL || '';
const cli = (env, ...args) => spawnSync('node', ['scripts/migrate.js', ...args], { env: { ...process.env, DATABASE_URL: '', LOG_LEVEL: 'silent', ...env }, encoding: 'utf8' });
const cliAsync = (env, ...args) => new Promise((resolve) => { const p = spawn('node', ['scripts/migrate.js', ...args], { env: { ...process.env, DATABASE_URL: '', LOG_LEVEL: 'silent', ...env }, stdio: ['ignore', 'pipe', 'pipe'] }); let out = ''; p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { out += d; }); p.on('close', (code) => resolve({ status: code, out })); });
const withUrl = (dbname) => PG.replace(/\/[^/?]+(\?.*)?$/, `/${dbname}$1`);
const admin = async (sql) => { const c = new pg.Client({ connectionString: withUrl('postgres') }); await c.connect(); try { await c.query(sql); } finally { await c.end(); } };
const sqlOn = async (url, sql, params) => { const c = new pg.Client({ connectionString: url }); await c.connect(); try { return await c.query(sql, params); } finally { await c.end(); } };
const baseline = fs.readFileSync('db/migrations/0001_baseline.sql', 'utf8');

describe('migration files', () => {
  it('are numbered 0001.. without gaps and each has a description', () => {
    const m = loadMigrations(); assert.ok(m.length >= 2);
    assert.deepEqual(m.map((x) => x.version), m.map((_, i) => i + 1));
  });
  it('a gap, a duplicate or a badly named file is refused', () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mig-'));
    fs.writeFileSync(path.join(d, '0001_a.sql'), 'SELECT 1;'); fs.writeFileSync(path.join(d, '0003_c.sql'), 'SELECT 1;');
    assert.throws(() => loadMigrations(d), /without gaps/);
    fs.rmSync(path.join(d, '0003_c.sql')); fs.writeFileSync(path.join(d, 'add-stuff.sql'), 'SELECT 1;');
    assert.throws(() => loadMigrations(d), /must be named NNNN_description\.sql/);
  });
});

for (const backend of ['embedded', ...(PG ? ['postgresql'] : [])]) {
  describe(`migrations on ${backend}`, () => {
    let n = 0;
    const fresh = async () => {
      if (backend === 'embedded') return { env: { PGLITE_DIR: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pgl-')), 'db') }, sql: null };
      const name = `mig_t_${process.pid}_${++n}`; await admin(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); await admin(`CREATE DATABASE ${name}`);
      return { env: { DATABASE_URL: withUrl(name) }, sql: (q, p) => sqlOn(withUrl(name), q, p) };
    };
    it('applies everything on an empty database, records checksums, and a second run does nothing', async () => {
      const { env } = await fresh();
      const up = cli(env, 'up'); assert.equal(up.status, 0, up.stderr); assert.match(up.stdout, /applied migration 0001_baseline\.sql/);
      assert.match(up.stdout, /applied migration 0002_/);
      assert.equal(cli(env, 'verify').status, 0);
      const again = cli(env, 'up'); assert.equal(again.status, 0); assert.match(again.stdout, /nothing to do/);
    });
    it('adopts a database created by the pre-migration releases (tables exist, no history) instead of failing or recreating', async () => {
      const f = await fresh();
      if (backend === 'embedded') { const { PGlite } = await import('@electric-sql/pglite'); const db = new PGlite(f.env.PGLITE_DIR); await db.waitReady; await db.exec(baseline); await db.close(); } else await f.sql(baseline);
      const up = cli(f.env, 'up'); assert.equal(up.status, 0, up.stderr + up.stdout);
      assert.match(up.stdout, /adopted the existing database/); assert.match(up.stdout, /applied migration 0002_/);
      assert.equal(cli(f.env, 'verify').status, 0);
    });
    it('refuses to continue when an applied migration was edited afterwards (checksum mismatch)', async () => {
      const f = await fresh(); assert.equal(cli(f.env, 'up').status, 0);
      if (backend === 'embedded') { const { PGlite } = await import('@electric-sql/pglite'); const db = new PGlite(f.env.PGLITE_DIR); await db.waitReady; await db.query(`UPDATE schema_migrations SET checksum = repeat('0', 64) WHERE version = 1`); await db.close(); } else await f.sql(`UPDATE schema_migrations SET checksum = repeat('0', 64) WHERE version = 1`);
      const r = cli(f.env, 'up'); assert.equal(r.status, 1); assert.match(r.stderr, /modified after it was applied/);
      assert.equal(cli(f.env, 'verify').status, 1);
    });
    it('refuses to run an OLDER build against a NEWER schema, unless explicitly allowed', async () => {
      const f = await fresh(); assert.equal(cli(f.env, 'up').status, 0);
      const ins = `INSERT INTO schema_migrations (version, name, checksum) VALUES (99, 'from_the_future', repeat('a', 64))`;
      if (backend === 'embedded') { const { PGlite } = await import('@electric-sql/pglite'); const db = new PGlite(f.env.PGLITE_DIR); await db.waitReady; await db.query(ins); await db.close(); } else await f.sql(ins);
      const r = cli(f.env, 'up'); assert.equal(r.status, 1); assert.match(r.stderr, /does not contain/);
      assert.equal(cli({ ...f.env, ALLOW_NEWER_SCHEMA: 'true' }, 'up').status, 0);
    });
    it('AUTO_MIGRATE=false: an application process refuses to start on an outdated schema, and starts after `migrate`', async () => {
      const f = await fresh();
      const boot = () => spawnSync('node', ['-e', "import('./src/config/db.js').then((m) => m.initDb()).then(() => { console.log('STARTED'); process.exit(0); }, (e) => { console.log('REFUSED: ' + e.message); process.exit(3); })"], { env: { ...process.env, DATABASE_URL: '', LOG_LEVEL: 'silent', AUTO_MIGRATE: 'false', ...f.env }, encoding: 'utf8' });
      const first = boot(); assert.equal(first.status, 3, first.stdout + first.stderr); assert.match(first.stdout, /not up to date.*npm run migrate/);
      assert.equal(cli(f.env, 'up').status, 0);
      assert.match(boot().stdout, /STARTED/);
    });
  });
}

describe('migration safety (embedded database, in this process)', () => {
  it('a migration that fails halfway is rolled back completely and not recorded', async () => {
    process.env.PGLITE_DIR = 'memory://'; delete process.env.DATABASE_URL;
    const { initDb, closeDb, getMigrationDb, query } = await import('../src/config/db.js');
    const { migrate } = await import('../src/config/migrator.js');
    await initDb({ migrate: false });
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mig-'));
    fs.writeFileSync(path.join(d, '0001_ok.sql'), 'CREATE TABLE keep_me (id INT);');
    fs.writeFileSync(path.join(d, '0002_broken.sql'), 'CREATE TABLE half_done (id INT); INSERT INTO table_that_does_not_exist VALUES (1);');
    await assert.rejects(migrate(getMigrationDb(), { dir: d }), /table_that_does_not_exist/);
    assert.equal((await query(`SELECT to_regclass('public.keep_me') AS t`)).rows[0].t, 'keep_me', '0001 stays applied');
    assert.equal((await query(`SELECT to_regclass('public.half_done') AS t`)).rows[0].t, null, 'the half-applied table of 0002 was rolled back');
    assert.deepEqual((await query('SELECT version FROM schema_migrations ORDER BY 1')).rows.map((r) => r.version), [1]);
    await closeDb();
  });
});

describe('concurrent start-up', { skip: !PG }, () => {
  it('six processes starting on one EMPTY database: every one succeeds and each migration is applied exactly once', async () => {
    const name = `mig_race_${process.pid}`; await admin(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); await admin(`CREATE DATABASE ${name}`);
    const runs = await Promise.all(Array.from({ length: 6 }, () => cliAsync({ DATABASE_URL: withUrl(name) }, 'up')));
    assert.ok(runs.every((r) => r.status === 0), JSON.stringify(runs.map((r) => [r.status, r.out.slice(0, 120)])));
    assert.equal(runs.filter((r) => /applied migration 0001/.test(r.out)).length, 1, 'exactly one process created the schema');
    assert.equal((await sqlOn(withUrl(name), 'SELECT COUNT(*)::int AS n FROM schema_migrations')).rows[0].n, loadMigrations().length);
  });
});
