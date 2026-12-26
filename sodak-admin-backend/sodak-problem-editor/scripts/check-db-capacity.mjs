// Proves, before a deploy, that (replicas x pool size) fits PostgreSQL's connection limit.
//   DATABASE_URL=postgres://... node scripts/check-db-capacity.mjs --api 3 --worker 4 --scheduler 1 [--max-connections 200]
// Without --max-connections the real server is asked (SHOW max_connections). Pool sizes come from the same variables the app
// reads (DB_POOL_MAX, WORKER_CONCURRENCY). Exit code 1 when the fleet does not fit.
import { evaluateCapacity } from '../src/config/dbCapacity.js';
import { closeDb, initDb, query } from '../src/config/db.js';

const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? Number(process.argv[i + 1]) : d; };
const replicas = { api: arg('api', 0), worker: arg('worker', 0), scheduler: arg('scheduler', 0) };
let maxConnections = arg('max-connections', 0), reserved = arg('reserved', 3);
if (!maxConnections) {
  await initDb({ migrate: false });
  maxConnections = Number((await query('SHOW max_connections')).rows[0].max_connections);
  reserved = Number((await query('SHOW superuser_reserved_connections')).rows[0].superuser_reserved_connections);
  await closeDb();
}
const r = evaluateCapacity({ maxConnections, reserved, replicas });
for (const p of r.projected.parts.filter((x) => x.replicas)) console.log(`  ${p.role.padEnd(10)} ${p.replicas} replica(s) x pool ${p.pool} = ${p.total}`);
console.log(`  total      ${r.projected.total}   allowed ${r.budget.allowed}   (${r.message})`);
console.log(r.ok ? (r.declared ? 'OK: the fleet fits' : 'WARNING: nothing declared, nothing proven') : 'FAIL: the fleet needs more connections than PostgreSQL allows');
process.exit(r.ok && r.declared ? 0 : 1);
