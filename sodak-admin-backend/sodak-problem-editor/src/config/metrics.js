import client from 'prom-client';

export const registry = new client.Registry();
client.collectDefaultMetrics({ register: registry }); // memory, CPU, event loop lag, GC

const buckets = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30];
export const httpDuration = new client.Histogram({ name: 'http_request_duration_seconds', help: 'API response time', labelNames: ['method', 'route', 'status'], buckets, registers: [registry] });
export const dbDuration = new client.Histogram({ name: 'db_query_duration_seconds', help: 'Database query time', labelNames: ['op'], buckets, registers: [registry] });
export const execDuration = new client.Histogram({ name: 'code_execution_duration_seconds', help: 'Time spent executing one batch of testcases', labelNames: ['executor', 'outcome'], buckets, registers: [registry] });
export const queueWait = new client.Histogram({ name: 'submission_queue_wait_seconds', help: 'Time a submission waited before a worker picked it up', buckets, registers: [registry] });
export const judgeDuration = new client.Histogram({ name: 'submission_judge_duration_seconds', help: 'Worker time to judge one submission', labelNames: ['verdict'], buckets, registers: [registry] });
export const queueDepth = new client.Gauge({ name: 'submission_queue_depth', help: 'Submissions waiting for a worker', registers: [registry] });
export const submissionsTotal = new client.Counter({ name: 'submissions_total', help: 'Finished submissions by verdict', labelNames: ['verdict'], registers: [registry] });
export const dbPool = new client.Gauge({ name: 'db_pool_connections', help: 'Database pool: connections by state (waiting > 0 means requests queue for a connection)', labelNames: ['state'], registers: [registry] });
export const admissionRejected = new client.Counter({ name: 'run_admission_rejected_total', help: 'Run requests refused because execution capacity is busy', labelNames: ['reason'], registers: [registry] });
export const leaseEvents = new client.Counter({ name: 'worker_lease_events_total', help: 'Worker lease events', labelNames: ['event'], registers: [registry] });

// --- Capacity, backpressure and outage monitoring ---------------------------------------------------------------------------
export const redisUp = new client.Gauge({ name: 'redis_up', help: '1 when Redis is reachable; 0 means every shared limit has fallen back to its strict per-process version', registers: [registry] });
export const rateStoreFallback = new client.Counter({ name: 'rate_limit_fallback_hits_total', help: 'Requests counted by the strict in-process limiter because Redis was unreachable', labelNames: ['limiter'], registers: [registry] });
export const runInflight = new client.Gauge({ name: 'run_admission_inflight', help: 'Run requests holding an admission permit', labelNames: ['scope'], registers: [registry] });
export const runInflightLimit = new client.Gauge({ name: 'run_admission_limit', help: 'Run admission limit in force', labelNames: ['scope'], registers: [registry] });
export const judge0SlotsInUse = new client.Gauge({ name: 'judge0_slots_in_use', help: 'Judge0 batch slots held (global = across all replicas, local = this process)', labelNames: ['scope'], registers: [registry] });
export const judge0SlotsLimit = new client.Gauge({ name: 'judge0_slots_limit', help: 'Judge0 batch slot limit in force', labelNames: ['scope'], registers: [registry] });
export const judge0SlotsWaiting = new client.Gauge({ name: 'judge0_slots_waiting', help: 'Batches in this process waiting for a Judge0 slot', registers: [registry] });
export const judge0SlotWait = new client.Histogram({ name: 'judge0_slot_wait_seconds', help: 'Time a batch waited for a Judge0 slot', labelNames: ['priority', 'result'], buckets, registers: [registry] });
export const backpressureRejected = new client.Counter({ name: 'submission_backpressure_rejected_total', help: 'Submissions refused with 503 because the judging queue is too deep', labelNames: ['kind'], registers: [registry] });
export const queueOldestAge = new client.Gauge({ name: 'submission_queue_oldest_age_seconds', help: 'Age of the oldest submission still waiting for a worker (the clearest sign that judging cannot keep up)', registers: [registry] });
export const processingCount = new client.Gauge({ name: 'submission_processing', help: 'Submissions currently being judged by any worker', registers: [registry] });
export const workerActive = new client.Gauge({ name: 'worker_active_jobs', help: 'Jobs this worker is judging right now', registers: [registry] });
export const workerCapacity = new client.Gauge({ name: 'worker_capacity_jobs', help: 'Concurrent jobs this worker may judge', registers: [registry] });
export const dbServerConnections = new client.Gauge({ name: 'db_server_connections', help: 'Connections PostgreSQL reports for this database, by application', labelNames: ['application'], registers: [registry] });
export const dbServerMax = new client.Gauge({ name: 'db_server_max_connections', help: 'PostgreSQL max_connections', registers: [registry] });
export const dbProjected = new client.Gauge({ name: 'db_projected_connections', help: 'Connections the declared fleet (replicas x pool size) can open at full load', registers: [registry] });
export const dbAllowed = new client.Gauge({ name: 'db_allowed_connections', help: 'Connections the fleet may use: max_connections minus reserved, headroom and operator connections', registers: [registry] });

// --- Redis circuit breaker and Judge0 lease lifecycle ------------------------------------------------------------------------
export const redisBreakerState = new client.Gauge({ name: 'redis_breaker_state', help: 'Redis circuit breaker: 0 closed (healthy), 1 half-open (probing), 2 open (commands are not attempted)', registers: [registry] });
export const redisCommandFailures = new client.Counter({ name: 'redis_command_failures_total', help: 'Redis commands that failed, by reason (timeout, rejected, connection)', labelNames: ['reason'], registers: [registry] });
export const redisTransitions = new client.Counter({ name: 'redis_state_transitions_total', help: 'Changes of the combined Redis state seen by this process', labelNames: ['to'], registers: [registry] });
export const leaseEventsTotal = new client.Counter({ name: 'judge0_lease_events_total', help: 'Lifecycle of the cluster-wide Judge0 capacity leases held by this process', labelNames: ['event'], registers: [registry] });
export const leasesHeld = new client.Gauge({ name: 'judge0_leases_held', help: 'Global Judge0 capacity leases this process currently holds', registers: [registry] });
