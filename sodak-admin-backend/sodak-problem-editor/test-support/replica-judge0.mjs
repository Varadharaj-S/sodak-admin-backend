// One simulated API/worker replica for the Judge0 capacity tests: a separate OS process using the real Judge0Adapter.
// Env: BATCHES (concurrent executeMany calls), DELAY_MS (how long the mock keeps each batch busy), PRIORITY (0 submission, 1 run), START_AT.
const { getExecutor } = await import('../src/execution/executionFactory.js');
const { redis } = await import('../src/config/redis.js');
const ex = getExecutor();
const N = Number(process.env.BATCHES || 12), delay = Number(process.env.DELAY_MS || 250), priority = Number(process.env.PRIORITY || 0);
while (Date.now() < Number(process.env.START_AT || 0)) await new Promise((r) => setTimeout(r, 2));
const t0 = Date.now();
const res = await Promise.all(Array.from({ length: N }, (_, i) => ex.executeMany({
  judge0LanguageId: 71, sourceCode: `# MOCK_DELAY_MS=${delay}\nprint(input())`, inputs: [`${i + 100}`], priority, maxWaitMs: Number(process.env.MAX_WAIT_MS || 0),
}).then((r) => r.results[0].status, (e) => e.code ?? 'ERR')));
const tally = res.reduce((m, s) => ({ ...m, [s]: (m[s] || 0) + 1 }), {});
console.log(JSON.stringify({ replica: process.env.REPLICA, tally, ms: Date.now() - t0 }));
await redis?.quit().catch(() => redis.disconnect());
process.exit(0);
