// One simulated API replica for the distributed-admission tests: a separate OS process with its own Redis connection.
// Env: ATTEMPTS, HOLD_MS, USERS ("distinct" = every attempt is a different candidate, "same" = one candidate), START_AT (epoch ms barrier), REPLICA.
// Prints one JSON line: how many permits it was granted / refused, and the highest number it ever held at once.
const { RunAdmission } = await import('../src/execution/admission.js');
const { redis } = await import('../src/config/redis.js');
while (redis.status !== 'ready') await new Promise((r) => setTimeout(r, 10));
const adm = new RunAdmission();
const ATTEMPTS = Number(process.env.ATTEMPTS || 50), HOLD = Number(process.env.HOLD_MS || 30), same = process.env.USERS === 'same';
const out = { replica: process.env.REPLICA, granted: 0, busy: 0, perUser: 0, other: 0, peakHeld: 0 };
let held = 0;
while (Date.now() < Number(process.env.START_AT || 0)) await new Promise((r) => setTimeout(r, 2));
await Promise.all(Array.from({ length: ATTEMPTS }, async (_, i) => {
  await new Promise((r) => setTimeout(r, Math.random() * Number(process.env.SPREAD_MS || 800)));
  try {
    const release = await adm.acquire(same ? 'shared-user' : `${process.env.REPLICA}-${i}`);
    out.granted++; held++; out.peakHeld = Math.max(out.peakHeld, held);
    await new Promise((r) => setTimeout(r, HOLD));
    held--; release();
  } catch (e) { if (e.code === 'SERVICE_BUSY') out.busy++; else if (e.code === 'RUN_IN_PROGRESS') out.perUser++; else { out.other++; out.error = e.message; } }
}));
console.log(JSON.stringify(out));
await redis.quit().catch(() => redis.disconnect());
process.exit(0);
