import { env, poolSizeFor } from './env.js';
import { dbAllowed, dbProjected } from './metrics.js';

// Connection budget of the WHOLE fleet. Every replica has its own pool, so the number that matters is
//   api replicas x api pool + worker replicas x worker pool + scheduler replicas x scheduler pool
// and it must fit inside what PostgreSQL will accept. The server's limit is
//   max_connections - superuser_reserved_connections          (what ordinary roles may use)
//   minus a headroom (DB_HEADROOM_PCT) so a rolling deploy, where old and new replicas overlap briefly, still fits
//   minus DB_EXTERNAL_CONNECTIONS for the migrate job, the backup/verify job and an operator's psql.
export function connectionBudget({ maxConnections, reserved = 3, headroomPct = env.dbHeadroomPct, external = env.dbExternalConnections }) {
  const usable = maxConnections - reserved;
  const headroom = Math.ceil((usable * headroomPct) / 100);
  return { maxConnections, reserved, headroom, external, allowed: Math.max(0, usable - headroom - external) };
}

export function projectedConnections({ api = 0, worker = 0, scheduler = 0, pools = { api: poolSizeFor('api'), worker: poolSizeFor('worker'), scheduler: poolSizeFor('scheduler') } } = {}) {
  const parts = [
    { role: 'api', replicas: api, pool: pools.api, total: api * pools.api },
    { role: 'worker', replicas: worker, pool: pools.worker, total: worker * pools.worker },
    { role: 'scheduler', replicas: scheduler, pool: pools.scheduler, total: scheduler * pools.scheduler },
  ];
  return { parts, total: parts.reduce((n, p) => n + p.total, 0) };
}

// Returns { ok, projected, budget, message }. `declared` = false means the replica counts were not configured.
export function evaluateCapacity({ maxConnections, reserved, replicas }) {
  const budget = connectionBudget({ maxConnections, reserved });
  const projected = projectedConnections(replicas);
  const declared = projected.total > 0;
  const ok = !declared || projected.total <= budget.allowed;
  const breakdown = projected.parts.filter((p) => p.replicas).map((p) => `${p.replicas} ${p.role} x ${p.pool}`).join(' + ');
  const message = declared
    ? `${breakdown} = ${projected.total} connections; PostgreSQL allows ${budget.allowed} (max_connections ${budget.maxConnections} - ${budget.reserved} reserved - ${budget.headroom} deploy headroom - ${budget.external} operator/jobs)`
    : 'replica counts not declared (EXPECTED_API_REPLICAS / EXPECTED_WORKER_REPLICAS / EXPECTED_SCHEDULER_REPLICAS), so fleet capacity cannot be proven';
  return { ok, declared, projected, budget, message };
}

// Called once at process start. In production a fleet that cannot fit is refused BEFORE any request is served: running out of
// connections under load shows up as timeouts at the worst possible moment, so it is cheaper to fail the deploy.
export async function validateDbCapacity({ query, logger }) {
  const maxConnections = Number((await query('SHOW max_connections')).rows[0].max_connections);
  const reserved = Number((await query('SHOW superuser_reserved_connections')).rows[0].superuser_reserved_connections);
  const result = evaluateCapacity({
    maxConnections, reserved,
    replicas: { api: env.expectedApiReplicas, worker: env.expectedWorkerReplicas, scheduler: env.expectedSchedulerReplicas },
  });
  dbProjected.set(result.projected.total); dbAllowed.set(result.budget.allowed);
  if (!result.ok) {
    const msg = `database connection budget exceeded: ${result.message}. Lower DB_POOL_MAX / WORKER_CONCURRENCY or the replica counts, or raise max_connections (or put PgBouncer in front).`;
    if (env.dbCapacityEnforce) throw new Error(msg);
    logger.error(msg);
  } else if (!result.declared) {
    logger[env.isProd ? 'warn' : 'info'](result.message);
  } else {
    logger.info(`database connection budget OK: ${result.message}`);
  }
  return result;
}
