// Schema migrations.   node scripts/migrate.js [up|status|verify]
//   up      (default) apply every pending migration in db/migrations, in order, under an advisory lock
//   status  list each migration as applied / pending / MODIFIED / UNKNOWN_TO_THIS_BUILD
//   verify  like status, but exit code 1 unless every migration is applied and unmodified (use it as a deploy gate)
// Uses DATABASE_URL (PostgreSQL) or the embedded database when it is empty.
import { closeDb, getMigrationDb, initDb } from '../src/config/db.js';
import { env } from '../src/config/env.js';
import { migrate, migrationStatus } from '../src/config/migrator.js';

const cmd = process.argv[2] || 'up';
if (!['up', 'status', 'verify'].includes(cmd)) { console.error('usage: node scripts/migrate.js [up|status|verify]'); process.exit(2); }
let code = 0;
try {
  await initDb({ migrate: false });
  const db = getMigrationDb();
  if (cmd === 'up') {
    const out = await migrate(db, { log: (m) => console.log(m), allowNewer: env.allowNewerSchema });
    console.log(out.applied.length ? `done: ${out.applied.length} migration(s) applied, schema is at version ${out.current}` : `nothing to do: schema is at version ${out.current}`);
  } else {
    const rows = await migrationStatus(db);
    for (const r of rows) console.log(`${String(r.version).padStart(4, '0')}  ${r.state.padEnd(24)} ${r.file}${r.appliedAt ? `   (${new Date(r.appliedAt).toISOString()})` : ''}`);
    if (cmd === 'verify' && rows.some((r) => r.state !== 'applied')) { console.error('schema is NOT up to date or has been altered'); code = 1; }
  }
} catch (err) {
  console.error(`migration failed: ${err.message}`);
  code = 1;
} finally {
  await closeDb();
}
process.exit(code);
