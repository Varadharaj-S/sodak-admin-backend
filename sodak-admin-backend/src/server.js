// bcrypt hashes on libuv worker threads: size the pool to the CPU count (default is 4). Must run before any async I/O.
if (!process.env.UV_THREADPOOL_SIZE) process.env.UV_THREADPOOL_SIZE = String(Math.max(4, Math.min(16, require('os').availableParallelism())));

const env = require('./config/env');
const { pool } = require('./config/db');
const { createApp } = require('./app');
const { registerListeners } = require('./services/eventBus');
const { ensureSuperAdmin } = require('./services/bootstrapService');
const { getRedisClient } = require('./middleware/rateLimiter');

const SHUTDOWN_TIMEOUT_MS = 15_000;

async function main() {
  registerListeners();
  await ensureSuperAdmin();
  const server = createApp().listen(env.port, () => console.log(`Sodak admin backend listening on :${env.port}`));

  let shuttingDown = false;
  const shutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[shutdown] ${signal} received, draining connections...`);
    const forceTimer = setTimeout(() => {
      console.error('[shutdown] timed out, forcing exit');
      process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS).unref();
    server.close(async () => {
      clearTimeout(forceTimer);
      const redis = getRedisClient();
      if (redis) await redis.quit().catch(() => {});
      await pool.end().catch(() => {});
      process.exit(0);
    });
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('unhandledRejection', (err) => {
    console.error('[unhandledRejection]', err);
  });
}

main().catch((e) => { console.error(e); process.exit(1); });
