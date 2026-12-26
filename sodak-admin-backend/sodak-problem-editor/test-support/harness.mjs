// Starts the real app in-process (in-memory database, Judge0-compatible mock) for integration tests.
import { spawn } from 'node:child_process';

export async function startHarness(extraEnv = {}, { worker: startWorker = true } = {}) {
  const mock = spawn('node', ['test-support/mock-judge0.mjs', '0', 'test-token'], { stdio: ['ignore', 'pipe', 'inherit'] });
  const port = await new Promise((resolve) => mock.stdout.once('data', (d) => resolve(String(d).match(/PORT=(\d+)/)[1])));
  Object.assign(process.env, {
    JUDGE0_URL: `http://127.0.0.1:${port}`, JUDGE0_AUTH_TOKEN: 'test-token', PGLITE_DIR: 'memory://', LOG_LEVEL: 'silent',
    MAX_PENDING_PER_USER: '6', ...extraEnv,
  });
  if (process.env.TEST_DATABASE_URL) process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;

  const { initDb, closeDb, query } = await import('../src/config/db.js');
  const { seedIfEmpty } = await import('../db/seed.js');
  const { PlatformMetadataFactory } = await import('../src/metadata/platformMetadataFactory.js');
  const { createApp } = await import('../src/app.js');
  const { SubmissionWorker } = await import('../src/workers/submissionWorker.js');
  const { getExecutor } = await import('../src/execution/executionFactory.js');
  const { ContestLifecycle } = await import('../src/workers/contestLifecycle.js');
  const { eventBus } = await import('../src/events/eventBus.js');
  const { submissionRepository } = await import('../src/modules/submissions/repository.js');
  const { submissionService } = await import('../src/modules/submissions/service.js');
  const { withTransaction } = await import('../src/config/db.js');
  const { closeRedis } = await import('../src/config/redis.js');

  await initDb(); await seedIfEmpty(); await PlatformMetadataFactory.init();
  await getExecutor().check(PlatformMetadataFactory.activeLanguages().map((l) => l.judge0LanguageId));
  const worker = new SubmissionWorker(); if (startWorker) worker.start();
  const server = createApp().listen(0);
  const base = `http://localhost:${server.address().port}`;

  const call = async (method, path, { token, body, headers = {} } = {}) => {
    const res = await fetch(base + path, {
      method, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, headers: res.headers, json: await res.json().catch(() => null) };
  };
  let n = 0;
  const newUser = async (tag = 'u') => {
    const email = `${tag}${++n}.${Date.now()}@test.dev`;
    const r = (await call('POST', '/api/v1/auth/register', { body: { email, password: 'password123', firstName: 'Tester', lastName: 'Unit' } })).json;
    return { token: r.accessToken, userId: r.user.userId, email };
  };
  const stop = async () => { await worker.stop(2000); server.close(); mock.kill(); await closeRedis(); await closeDb(); };
  const startServer = () => { const srv = createApp().listen(0); return { srv, base: `http://localhost:${srv.address().port}` }; };
  return { call, newUser, query, stop, eventBus, ContestLifecycle, worker, getExecutor, mock, submissionRepository, submissionService, withTransaction, startServer, base };
}
