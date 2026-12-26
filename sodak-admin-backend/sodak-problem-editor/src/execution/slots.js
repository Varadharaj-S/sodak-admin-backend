import { env } from '../config/env.js';
import { redis } from '../config/redis.js';
import { logger } from '../config/logger.js';
import { judge0SlotsInUse, judge0SlotsLimit, judge0SlotsWaiting, judge0SlotWait } from '../config/metrics.js';
import { DistributedSlots } from '../utils/distributedSlots.js';
import { Semaphore } from '../utils/semaphore.js';

// Without Redis there is exactly one process, so a plain semaphore IS the global limit (unchanged behaviour).
// With Redis, the cluster-wide limit is JUDGE0_GLOBAL_MAX_BATCHES and JUDGE0_MAX_PARALLEL_BATCHES caps one process.
export function createSlots() {
  const slots = redis
    ? new DistributedSlots({
      redis, localLimit: env.judge0MaxParallelBatches, globalLimit: env.judge0GlobalMaxBatches, submissionReserve: env.judge0SubmissionReserve,
      leaseMs: env.judge0SlotLeaseSeconds * 1000, replicaHint: env.executionReplicaHint,
      onWait: (priority, seconds, result) => judge0SlotWait.observe({ priority: priority > 0 ? 'run' : 'submission', result }, seconds),
    })
    : new Semaphore(env.judge0MaxParallelBatches);

  judge0SlotsInUse.collect = async function collect() {
    this.set({ scope: 'local' }, slots.active);
    const g = await slots.globalInUse?.();
    if (g != null) this.set({ scope: 'global' }, g);
  };
  if (redis && env.judge0GlobalMaxBatches < env.executionReplicaHint) logger.warn({ global: env.judge0GlobalMaxBatches, replicas: env.executionReplicaHint }, 'JUDGE0_GLOBAL_MAX_BATCHES is smaller than the number of API+worker replicas: each replica still needs at least one slot, so the cluster limit can be exceeded during a Redis failure. Raise it to at least the replica count.');
  judge0SlotsLimit.collect = function collect() {
    this.set({ scope: 'local' }, slots.localLimit ?? env.judge0MaxParallelBatches);
    this.set({ scope: 'global' }, redis ? (slots.redisUsable ? env.judge0GlobalMaxBatches : slots.fallbackLimit) : env.judge0MaxParallelBatches);
  };
  judge0SlotsWaiting.collect = function collect() { this.set(slots.queued); };
  return slots;
}
