import 'dotenv/config';

const int = (v, d) => (Number.isFinite(Number(v)) && v !== undefined && v !== '' ? Number(v) : d);
const isProd = process.env.NODE_ENV === 'production';
// ROLE decides what this process runs, so API servers and workers can be scaled separately:
//   all (default, everything in one process) | api | worker | scheduler | any comma separated mix, e.g. "api,scheduler"
const roles = new Set((process.env.ROLE || 'all').split(',').map((r) => r.trim()).filter(Boolean));
const has = (r) => roles.has('all') || roles.has(r);
const DEV_SECRET = 'dev-only-secret-change-me-dev-only-secret';
const bool = (v, d) => (v === undefined || v === '' ? d : ['1', 'true', 'yes', 'on'].includes(String(v).toLowerCase()));
const workerConcurrency = Math.max(1, int(process.env.WORKER_CONCURRENCY, 4));
// Connection budget per process kind. API handles many short requests, a worker needs about one connection per job.
export const poolSizeFor = (kind) => int(process.env.DB_POOL_MAX, kind === 'api' ? 15 : kind === 'worker' ? workerConcurrency + 3 : 3);

export const env = {
  isProd,
  runApi: has('api'),
  runWorker: has('worker'),
  runScheduler: has('scheduler'),
  roleLabel: [...roles].join(','),
  metricsPort: int(process.env.METRICS_PORT, 0),
  port: int(process.env.PORT, 3000),
  jwtSecret: process.env.JWT_SECRET || DEV_SECRET,
  accessTtl: process.env.ACCESS_TTL || '15m',
  refreshTtlDays: int(process.env.REFRESH_TTL_DAYS, 7),
  jwtIssuer: 'sodak-api',
  jwtAudience: 'sodak-web',
  corsOrigins: (process.env.CORS_ORIGIN || '').split(',').map((s) => s.trim()).filter(Boolean),
  trustProxy: process.env.TRUST_PROXY ? (Number.isNaN(Number(process.env.TRUST_PROXY)) ? process.env.TRUST_PROXY : Number(process.env.TRUST_PROXY)) : false,
  loginMaxFailures: int(process.env.LOGIN_MAX_FAILURES, 5),
  loginLockMinutes: int(process.env.LOGIN_LOCK_MINUTES, 15),

  databaseUrl: process.env.DATABASE_URL || '',
  pgliteDir: process.env.PGLITE_DIR ?? './.data/pglite',
  // Connection budget per process: API handles many short requests, a worker needs about one connection per job.
  dbPoolMax: int(process.env.DB_POOL_MAX, has('api') ? (has('worker') ? 20 : 15) : has('worker') ? workerConcurrency + 3 : 3),
  // Replicas this deployment is expected to run (docker-compose passes them). Used to prove that
  // (replicas x pool size) fits inside PostgreSQL's max_connections BEFORE the fleet is under load.
  expectedApiReplicas: int(process.env.EXPECTED_API_REPLICAS, 0),
  expectedWorkerReplicas: int(process.env.EXPECTED_WORKER_REPLICAS, 0),
  expectedSchedulerReplicas: int(process.env.EXPECTED_SCHEDULER_REPLICAS, 0),
  dbExternalConnections: int(process.env.DB_EXTERNAL_CONNECTIONS, 6),   // migrate, backup/verify, an operator's psql
  dbHeadroomPct: Math.min(50, Math.max(0, int(process.env.DB_HEADROOM_PCT, 10))),
  dbCapacityEnforce: bool(process.env.DB_CAPACITY_ENFORCE, isProd),     // production refuses to start when the fleet cannot fit
  autoMigrate: bool(process.env.AUTO_MIGRATE, true),
  allowNewerSchema: bool(process.env.ALLOW_NEWER_SCHEMA, false),
  redisUrl: process.env.REDIS_URL || '',
  dbStatementTimeoutMs: int(process.env.DB_STATEMENT_TIMEOUT_MS, 15000),
  slowQueryMs: int(process.env.SLOW_QUERY_MS, 200),

  // Judge0 is the only code executor. Default = the docker-compose setup on this machine.
  judge0Url: (process.env.JUDGE0_URL || 'http://localhost:2358').replace(/\/$/, ''),
  judge0Token: process.env.JUDGE0_AUTH_TOKEN || '',
  judge0AuthHeader: process.env.JUDGE0_AUTH_HEADER || 'X-Auth-Token',
  judge0MaxParallelBatches: Math.max(1, int(process.env.JUDGE0_MAX_PARALLEL_BATCHES, 4)),  // per process (upper bound for one API/worker process)
  // Cluster-wide Judge0 capacity, enforced through Redis across EVERY API and worker replica.
  // Size it with scripts/judge0-capacity.mjs: it is the number of 20-testcase batches Judge0 should execute at once.
  judge0GlobalMaxBatches: Math.max(1, int(process.env.JUDGE0_GLOBAL_MAX_BATCHES, 16)),
  // Of those, this many are never given to interactive Runs, so official submissions cannot be starved by Run traffic.
  judge0SubmissionReserve: int(process.env.JUDGE0_SUBMISSION_RESERVED_BATCHES, -1),   // -1 = a quarter of the global capacity
  judge0SlotLeaseSeconds: Math.max(2, int(process.env.JUDGE0_SLOT_LEASE_SECONDS, 60)),   // a slot of a crashed replica is freed after this long (production: keep >= 30 s; it is renewed every third of it)

  workerConcurrency,
  workerPollMs: Math.max(200, int(process.env.WORKER_POLL_MS, 1000)),
  maxAttempts: Math.max(1, int(process.env.MAX_ATTEMPTS, 3)),
  leaseSeconds: Math.max(6, int(process.env.LEASE_SECONDS, 60)),   // a judging job is considered abandoned this long after its last heartbeat
  contestPriorityBoostSeconds: Math.max(0, int(process.env.CONTEST_PRIORITY_BOOST_SECONDS, 30)),
  runMaxInflight: Math.max(1, int(process.env.RUN_MAX_INFLIGHT, 64)),    // Run requests executing or waiting at once, per API process
  runGlobalMaxInflight: Math.max(1, int(process.env.RUN_GLOBAL_MAX_INFLIGHT, 128)), // ... and across ALL API replicas (Redis)
  runPermitSeconds: Math.max(30, int(process.env.RUN_PERMIT_SECONDS, 180)),  // a permit of a crashed replica is freed after this long
  // Redis outage policy. Limits never fail open: while Redis is unreachable every replica enforces STRICTER local limits,
  // each replica taking 1/REPLICA_COUNT_HINT of the global budget, so the cluster as a whole stays inside the global limit.
  replicaHint: Math.max(1, int(process.env.REPLICA_COUNT_HINT, int(process.env.EXPECTED_API_REPLICAS, 1) || 1)),
  // Judge0 is shared by API replicas (Run) AND worker replicas (Submit), so its outage share divides by both.
  executionReplicaHint: Math.max(1, int(process.env.EXECUTION_REPLICA_HINT, (int(process.env.EXPECTED_API_REPLICAS, 0) + int(process.env.EXPECTED_WORKER_REPLICAS, 0)) || int(process.env.REPLICA_COUNT_HINT, 1))),
  // Redis circuit breaker: after this many consecutive failed commands (timeouts, rejections, disconnects) Redis is treated as DEGRADED
  // even if the client still says "ready"; callers then use their strict local fallback immediately, without waiting for a timeout.
  // After the cool-down a single probe command is let through; success closes the breaker, failure doubles the cool-down (bounded).
  redisBreakerThreshold: Math.max(1, int(process.env.REDIS_BREAKER_THRESHOLD, 3)),
  redisBreakerCooldownMs: Math.max(100, int(process.env.REDIS_BREAKER_COOLDOWN_MS, 2000)),
  redisBreakerMaxCooldownMs: Math.max(1000, int(process.env.REDIS_BREAKER_MAX_COOLDOWN_MS, 30000)),
  redisRetries: Math.min(3, Math.max(0, int(process.env.REDIS_RETRIES, 1))),   // bounded retries of IDEMPOTENT commands only
  redisCommandTimeoutMs: Math.max(100, int(process.env.REDIS_COMMAND_TIMEOUT_MS, 750)),
  queueShedPracticeDepth: Math.max(1, int(process.env.QUEUE_SHED_PRACTICE_DEPTH, 2000)),  // above this many waiting submissions practice submits get 503
  queueMaxDepth: Math.max(1, int(process.env.QUEUE_MAX_DEPTH, 10000)),                    // above this, every new submission gets 503
  // HTTPS. In production the API refuses plain-HTTP requests (except health probes) unless FORCE_HTTPS=false.
  forceHttps: bool(process.env.FORCE_HTTPS, isProd),
  publicOrigin: (process.env.PUBLIC_ORIGIN || '').replace(/\/$/, ''),   // e.g. https://code.example.com ; plain-HTTP GETs are redirected there
  hstsMaxAgeSeconds: int(process.env.HSTS_MAX_AGE_SECONDS, 63072000),
  runMaxPerUser: Math.max(1, int(process.env.RUN_MAX_PER_USER, 2)),      // simultaneous Run requests per candidate
  runQueueTimeoutMs: Math.max(1000, int(process.env.RUN_QUEUE_TIMEOUT_MS, 15000)), // a Run that cannot start in this time gets 503
  ipLimitPerMin: int(process.env.IP_LIMIT_PER_MIN, 3000),                // DoS backstop only: many students can share one college IP
  userLimitPerMin: int(process.env.USER_LIMIT_PER_MIN, 600),
  loginIpLimit15m: int(process.env.LOGIN_IP_LIMIT_15M, 3000),
  loginAccountLimit15m: int(process.env.LOGIN_ACCOUNT_LIMIT_15M, 10),
  registerIpLimitPerHour: int(process.env.REGISTER_IP_LIMIT_HOUR, 1000),
  maxPendingPerUser: Math.max(1, int(process.env.MAX_PENDING_PER_USER, 3)),

  logLevel: process.env.LOG_LEVEL || 'info',
  metricsToken: process.env.METRICS_TOKEN || '',
  seed: process.env.SEED !== 'false',
};

if (env.judge0SubmissionReserve < 0) env.judge0SubmissionReserve = Math.min(env.judge0GlobalMaxBatches - 1, Math.ceil(env.judge0GlobalMaxBatches * 0.25));
env.judge0SubmissionReserve = Math.min(env.judge0SubmissionReserve, Math.max(0, env.judge0GlobalMaxBatches - 1));

if (isProd && (env.jwtSecret === DEV_SECRET || env.jwtSecret.length < 32 || env.jwtSecret.startsWith('change-me'))) {
  console.error('FATAL: set JWT_SECRET to a random value of at least 32 characters in production.');
  process.exit(1);
}
if (env.forceHttps && !env.trustProxy && has('api')) {
  console.error('FATAL: FORCE_HTTPS is on, so the API must know it sits behind a TLS-terminating proxy. Set TRUST_PROXY=1 (nginx) or FORCE_HTTPS=false.');
  process.exit(1);
}
if (!isProd && env.jwtSecret === DEV_SECRET) console.warn('[env] JWT_SECRET is not set. Using an insecure development secret.');
