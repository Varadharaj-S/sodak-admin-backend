import { env } from '../config/env.js';
import { dbServerConnections, dbServerMax, processingCount, queueDepth, queueOldestAge, workerActive, workerCapacity } from '../config/metrics.js';
import { query } from '../config/db.js';
import { submissionRepository } from '../modules/submissions/repository.js';

// Execution-capacity and backpressure gauges. They are computed when Prometheus scrapes (collect callbacks), never on a timer,
// and share one cached query per process so a fast scrape interval cannot load the database.
let cached; let loading;
const stats = async (ttlMs = 2000) => {
  if (cached && Date.now() - cached.at < ttlMs) return cached.value;
  loading ??= submissionRepository.queueStats().then((value) => { cached = { value, at: Date.now() }; return value; }).catch(() => cached?.value).finally(() => { loading = null; });
  return loading;
};

export function registerCapacityMetrics({ worker } = {}) {
  queueDepth.collect = async function collect() { const s = await stats(); if (s) this.set(s.queued); };
  queueOldestAge.collect = async function collect() { const s = await stats(); if (s) this.set(s.oldestAgeSeconds); };
  processingCount.collect = async function collect() { const s = await stats(); if (s) this.set(s.processing); };
  if (worker) {
    workerActive.collect = function collect() { this.set(worker.active); };
    workerCapacity.collect = function collect() { this.set(env.workerConcurrency); };
  }
  let conn; // connections of this database by application: shows which part of the fleet is using the server's budget
  dbServerConnections.collect = async function collect() {
    try {
      if (!conn || Date.now() - conn.at > 5000) {
        const rows = (await query(`SELECT COALESCE(application_name, '') AS app, COUNT(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() GROUP BY 1`)).rows;
        const max = Number((await query('SHOW max_connections')).rows[0].max_connections);
        conn = { at: Date.now(), rows, max };
      }
      this.reset();
      for (const r of conn.rows) this.set({ application: r.app || 'unnamed' }, r.n);
      dbServerMax.set(conn.max);
    } catch { /* embedded database has no pg_stat_activity */ }
  };
}
