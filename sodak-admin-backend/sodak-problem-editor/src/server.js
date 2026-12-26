import { closeDb, initDb, query } from './config/db.js';
import { validateDbCapacity } from './config/dbCapacity.js';
import { registerCapacityMetrics } from './monitoring/capacity.js';
import { env } from './config/env.js';
import { logger } from './config/logger.js';
import { closeRedis, redisState } from './config/redis.js';
import { seedIfEmpty } from '../db/seed.js';
import { getExecutor } from './execution/executionFactory.js';
import { PlatformMetadataFactory } from './metadata/platformMetadataFactory.js';
import { startMetricsServer } from './metricsServer.js';
import { ContestLifecycle } from './workers/contestLifecycle.js';
import { purgeExpiredTokens, SubmissionWorker } from './workers/submissionWorker.js';

process.on('unhandledRejection', (err) => logger.error({ err }, 'unhandled promise rejection'));
process.on('uncaughtException', (err) => { logger.fatal({ err }, 'uncaught exception'); process.exit(1); });

// One codebase, several processes. ROLE (env) chooses what this process runs, so the API, the judging workers and the
// scheduler can be scaled independently:  ROLE=api | worker | scheduler | all (default) | "api,scheduler" ...
const kind = await initDb();
// Fail fast when the declared fleet (replicas x pool size) cannot fit inside PostgreSQL's connection limit (production refuses to start).
let dbBudget = null;
if (kind === 'postgresql') {
  try { dbBudget = await validateDbCapacity({ query, logger }); } catch (err) { logger.fatal(err.message); await closeDb(); process.exit(1); }
}
if (env.seed) await seedIfEmpty();
await PlatformMetadataFactory.init();

const executor = getExecutor();
const judge0Ids = PlatformMetadataFactory.activeLanguages().map((l) => l.judge0LanguageId);
const health = await executor.check(judge0Ids);
if (health.ok) logger[health.warn ? 'warn' : 'info'](`[judge0] ${health.message}`);
else logger.error(`[judge0] ${health.message}. Submissions will wait in the queue and runs return 503 until it is up. Start it with: npm run setup`);
executor.startMonitor(judge0Ids);

let worker, lifecycle, maintenance, server, metricsServer;
if (env.runWorker) { worker = new SubmissionWorker(); worker.start(); }
registerCapacityMetrics({ worker });
if (env.runScheduler) {
  lifecycle = new ContestLifecycle(); lifecycle.start();
  maintenance = setInterval(() => purgeExpiredTokens().catch((err) => logger.error({ err }, 'token cleanup failed')), 60 * 60 * 1000);
}
if (env.runApi) {
  const { createApp } = await import('./app.js'); // workers and the scheduler never load the web app, its routes or its limiters
  server = createApp().listen(env.port);
} else if (env.metricsPort) {
  metricsServer = startMetricsServer(env.metricsPort);
}

console.log(`\nSodak [${env.roleLabel}]${env.runApi ? ` http://localhost:${env.port}` : ''}`);
console.log(`  database : ${kind} (this process: pool max ${env.dbPoolMax}${dbBudget ? `; fleet budget ${dbBudget.declared ? `${dbBudget.projected.total} of ${dbBudget.budget.allowed} connections` : 'not declared'}; server max_connections ${dbBudget.budget.maxConnections}` : ''})`);
console.log(`  judge0   : ${executor.name} - ${executor.healthy ? 'connected' : 'NOT REACHABLE (run: npm run setup)'}`);
if (env.runWorker) console.log(`  workers  : ${env.workerConcurrency} concurrent jobs, lease ${env.leaseSeconds}s (database-backed queue)`);
console.log(`  shared   : ${env.redisUrl ? `redis ${redisState()} (rate limits, Run admission, Judge0 slots, leaderboard cache shared across servers; strict per-process limits if it is unreachable)` : 'per-process rate limits, admission and cache (set REDIS_URL to share across servers)'}`);
console.log(`  metrics  : ${env.metricsToken ? (env.runApi ? '/metrics (token protected)' : `port ${env.metricsPort || 'off'}`) : 'off (set METRICS_TOKEN to enable)'}`);

// Graceful shutdown: stop taking requests, let running judgements finish (or hand them back), then close connections.
let closing = false;
async function shutdown(signal) {
  if (closing) return;
  closing = true;
  logger.info({ signal }, 'shutting down');
  const force = setTimeout(() => { logger.error('forced exit after timeout'); process.exit(1); }, 30_000);
  force.unref();
  clearInterval(maintenance);
  executor.stopMonitor();
  lifecycle?.stop();
  metricsServer?.close();
  if (server) await new Promise((resolve) => { server.close(resolve); server.closeIdleConnections?.(); });
  await worker?.stop();
  await closeRedis();
  await closeDb();
  process.exit(0);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
