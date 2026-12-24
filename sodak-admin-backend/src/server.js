// bcrypt hashes on libuv worker threads: size the pool to the CPU count (default is 4). Must run before any async I/O.
if (!process.env.UV_THREADPOOL_SIZE) process.env.UV_THREADPOOL_SIZE = String(Math.max(4, Math.min(16, require('os').availableParallelism())));

const env = require('./config/env');
const { pool } = require('./config/db');
const { createApp } = require('./app');
const { registerListeners } = require('./services/eventBus');
const { ensureSuperAdmin } = require('./services/bootstrapService');

async function main() {
  registerListeners();
  await ensureSuperAdmin();
  const server = createApp().listen(env.port, () => console.log(`Sodak admin backend listening on :${env.port}`));

  const shutdown = () => server.close(async () => { await pool.end(); process.exit(0); });
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((e) => { console.error(e); process.exit(1); });
