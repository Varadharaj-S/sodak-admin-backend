// Requirement 6: automated PostgreSQL backups with restore verification, exercised with the real pg_dump / pg_restore.
// Needs TEST_DATABASE_URL (a role that may CREATE DATABASE) and the PostgreSQL client tools.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { after, describe, it } from 'node:test';
import pg from 'pg';

const PG = process.env.TEST_DATABASE_URL || '';
const HAVE = PG && spawnSync('pg_dump', ['--version']).status === 0 && spawnSync('psql', ['--version']).status === 0;
const url = (db) => PG.replace(/\/[^/?]+(\?.*)?$/, `/${db}$1`);
const q = async (db, sql) => { const c = new pg.Client({ connectionString: url(db) }); await c.connect(); try { return await c.query(sql); } finally { await c.end(); } };
const name = `bk_src_${process.pid}`;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-'));
const env = { ...process.env, DATABASE_URL: url(name), SOURCE_URL: url(name), RESTORE_ADMIN_URL: url('postgres'), BACKUP_DIR: dir };
const sh = (script, extra = {}) => spawnSync('bash', [script], { env: { ...env, ...extra }, encoding: 'utf8' });
const dumps = () => fs.readdirSync(dir).filter((f) => f.endsWith('.dump')).sort();
const scratchLeft = async () => (await q('postgres', `SELECT COUNT(*)::int AS n FROM pg_database WHERE datname LIKE 'sodak_verify_%'`)).rows[0].n;

after(async () => { if (HAVE) await q('postgres', `DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); fs.rmSync(dir, { recursive: true, force: true }); });

describe('backup and restore verification (real pg_dump / pg_restore)', { skip: !HAVE }, () => {
  it('setup: a migrated database with data', async () => {
    await q('postgres', `DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); await q('postgres', `CREATE DATABASE ${name}`);
    const m = spawnSync('node', ['scripts/migrate.js', 'up'], { env: { ...process.env, DATABASE_URL: url(name), LOG_LEVEL: 'silent' }, encoding: 'utf8' }); assert.equal(m.status, 0, m.stderr);
    await q(name, `INSERT INTO roles(role_name) VALUES ('CANDIDATE'); INSERT INTO users(email, password_hash) SELECT 'bk' || g || '@x.dev', 'h' FROM generate_series(1, 40) g`);
  });

  it('takes a complete, checksummed backup and writes nothing half-finished', () => {
    const r = sh('scripts/backup-db.sh'); assert.equal(r.status, 0, r.stderr);
    assert.equal(dumps().length, 1);
    assert.ok(fs.existsSync(path.join(dir, `${dumps()[0]}.sha256`)));
    assert.equal(fs.readdirSync(dir).filter((f) => f.endsWith('.partial')).length, 0);
  });

  it('restores into a scratch database, verifies it, and always drops the scratch database', async () => {
    const r = sh('scripts/verify-restore.sh'); assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.match(r.stdout, /restore verified.*22 tables readable.*2 migrations match.*users=40/);
    assert.equal(await scratchLeft(), 0);
    assert.ok(fs.existsSync(path.join(dir, '.last_verified')), 'a success timestamp is recorded for the health check');
  });

  it('the backup is a POINT-IN-TIME copy: data deleted afterwards is still in the restore', async () => {
    await q(name, `DELETE FROM users WHERE user_id IN (SELECT user_id FROM users ORDER BY user_id LIMIT 30)`);
    assert.equal((await q(name, 'SELECT COUNT(*)::int AS n FROM users')).rows[0].n, 10);
    const r = sh('scripts/verify-restore.sh'); assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /users=40/, 'the restore holds the 40 users that existed at backup time');
    assert.match(r.stderr, /rows were deleted after this backup/, 'and the difference is reported, not treated as failure');
  });

  it('FAILS on a damaged dump (checksum), a truncated dump with a forged checksum, and a missing checksum', async () => {
    const f = path.join(dir, dumps()[0]); const original = fs.readFileSync(f);
    fs.writeFileSync(f, Buffer.concat([original.subarray(0, 200), Buffer.from('XXXX'), original.subarray(204)]));
    assert.equal(sh('scripts/verify-restore.sh').status, 1);
    fs.writeFileSync(f, original.subarray(0, 3000)); spawnSync('bash', ['-c', `cd ${dir} && sha256sum ${path.basename(f)} > ${path.basename(f)}.sha256`]);
    const trunc = sh('scripts/verify-restore.sh'); assert.notEqual(trunc.status, 0); assert.match(trunc.stderr, /UNREADABLE/);
    fs.writeFileSync(f, original); fs.rmSync(`${f}.sha256`);
    assert.notEqual(sh('scripts/verify-restore.sh').status, 0, 'no checksum file = not verified');
    assert.equal(await scratchLeft(), 0, 'scratch databases are cleaned up even on failure');
  });

  it('FAILS when the dump was taken from a database with a different schema history', async () => {
    const other = `${name}_old`; await q('postgres', `DROP DATABASE IF EXISTS ${other} WITH (FORCE)`); await q('postgres', `CREATE DATABASE ${other}`);
    spawnSync('node', ['scripts/migrate.js', 'up'], { env: { ...process.env, DATABASE_URL: url(other), LOG_LEVEL: 'silent' } });
    await q(other, `DELETE FROM schema_migrations WHERE version = 2`);
    const d2 = fs.mkdtempSync(path.join(os.tmpdir(), 'bk2-'));
    assert.equal(spawnSync('bash', ['scripts/backup-db.sh'], { env: { ...env, DATABASE_URL: url(other), BACKUP_DIR: d2 } }).status, 0);
    const r = spawnSync('bash', ['scripts/verify-restore.sh'], { env: { ...env, BACKUP_DIR: d2 }, encoding: 'utf8' });
    assert.equal(r.status, 1); assert.match(r.stderr, /restored schema has 1 migrations, this release ships 2/);
    await q('postgres', `DROP DATABASE IF EXISTS ${other} WITH (FORCE)`); fs.rmSync(d2, { recursive: true, force: true });
  });

  it('retention prunes old dumps but always keeps the newest BACKUP_KEEP_MIN', () => {
    fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(dir);
    for (let i = 1; i <= 5; i++) { const f = path.join(dir, `sodak-2020010${i}T000000Z.dump`); fs.writeFileSync(f, 'old'); const t = new Date(`2020-01-0${i}`); fs.utimesSync(f, t, t); }
    const r = sh('scripts/backup-db.sh', { BACKUP_KEEP_MIN: '3', BACKUP_RETENTION_DAYS: '14' }); assert.equal(r.status, 0, r.stderr);
    assert.equal(dumps().length, 3, dumps().join(','));
    assert.ok(dumps().at(-1) > 'sodak-2026', 'the fresh backup is among those kept');
  });

  it('a failing backup (unreachable database) exits non-zero and leaves no dump behind', () => {
    fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(dir);
    const r = sh('scripts/backup-db.sh', { DATABASE_URL: 'postgres://nobody:x@127.0.0.1:1/none' });
    assert.notEqual(r.status, 0); assert.equal(fs.readdirSync(dir).length, 0);
  });

  it('the health check reflects reality: healthy only after a verified restore, unhealthy after a failure', () => {
    const h = () => spawnSync('sh', ['scripts/backup-health.sh'], { env: { ...process.env, BACKUP_DIR: dir, BACKUP_INTERVAL_SECONDS: '60' } }).status;
    assert.equal(h(), 1, 'never verified = unhealthy');
    fs.writeFileSync(path.join(dir, '.last_verified'), String(Math.floor(Date.now() / 1000))); assert.equal(h(), 0);
    fs.writeFileSync(path.join(dir, '.last_failure'), 'x'); assert.equal(h(), 1);
    fs.rmSync(path.join(dir, '.last_failure')); fs.writeFileSync(path.join(dir, '.last_verified'), String(Math.floor(Date.now() / 1000) - 100000)); assert.equal(h(), 1, 'stale verification = unhealthy');
  });
});
