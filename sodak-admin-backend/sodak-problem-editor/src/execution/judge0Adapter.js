import { env } from '../config/env.js';
import { logger } from '../config/logger.js';
import { AppError } from '../utils/errors.js';
import { QueueTimeoutError } from '../utils/semaphore.js';
import { createSlots } from './slots.js';

// Adapter for Judge0 CE (https://github.com/judge0/judge0), the open-source code execution API.
// All testcases of one run/submission go in a single POST /submissions/batch, then we poll until they finish.
// Source and I/O are sent and received as base64 so any bytes survive JSON.
const b64 = (s) => Buffer.from(s ?? '', 'utf8').toString('base64');
const unb64 = (s) => (s ? Buffer.from(s, 'base64').toString('utf8') : '');
const sleep = (ms, signal) => new Promise((resolve, reject) => {
  const t = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); reject(signal.reason); }, { once: true });
});
const BATCH_SIZE = 20; // Judge0's default maximum per batch
const POLL_DEADLINE_MS = 90_000;
const FIELDS = 'token,status,stdout,stderr,compile_output,message,time,memory';

// Judge0 status ids: 1 queued, 2 processing, 3 accepted (ran fine), 4 wrong answer,
// 5 time limit, 6 compilation error, 7-12 runtime errors, 13 internal error, 14 exec format error.
function mapStatus(id) {
  if (id === 3 || id === 4) return 'OK';
  if (id === 5) return 'TLE';
  if (id >= 7 && id <= 12) return 'RUNTIME_ERROR';
  return 'INTERNAL_ERROR';
}

export class Judge0Adapter {
  name = `judge0 (${env.judge0Url})`;
  healthy = false;               // last health check result; workers pause and runs return 503 while false
  lastMessage = 'not checked yet';
  #checked = false;
  #slots; // protects Judge0's own queue from being flooded: cluster-wide through Redis, per process without it

  constructor({ slots } = {}) { this.#slots = slots ?? createSlots(); }

  get queued() { return this.#slots.queued; }

  #headers() {
    const h = { 'Content-Type': 'application/json' };
    if (env.judge0Token) h[env.judge0AuthHeader] = env.judge0Token;
    return h;
  }

  async #request(path, init = {}, timeoutMs = 30_000, signal) {
    const res = await fetch(env.judge0Url + path, { ...init, headers: this.#headers(), signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw new Error(`Judge0 responded ${res.status}: ${(await res.text()).slice(0, 200)}`);
    return res.json();
  }

  async #judgeBatch(submissions, signal) {
    signal?.throwIfAborted();
    const created = await this.#request('/submissions/batch?base64_encoded=true', { method: 'POST', body: JSON.stringify({ submissions }) }, 30_000, signal);
    const tokens = created.map((c) => c.token);
    const started = Date.now();
    let wait = 300;
    for (;;) {
      signal?.throwIfAborted(); // cancelled: stop polling at once instead of waiting for Judge0 to finish
      const data = await this.#request(`/submissions/batch?base64_encoded=true&tokens=${tokens.join(',')}&fields=${FIELDS}`, {}, 30_000, signal);
      const byToken = new Map(data.submissions.map((s) => [s.token, s]));
      const ordered = tokens.map((t) => byToken.get(t));
      if (ordered.every((s) => s && s.status && s.status.id > 2)) return ordered;
      if (Date.now() - started > POLL_DEADLINE_MS) throw new Error('Judge0 took too long to finish the batch');
      await sleep(wait, signal);
      wait = Math.min(wait * 1.5, 1500);
    }
  }

  // priority: 0 = official submissions (served first), 1 = interactive Run. maxWaitMs: give up waiting for a slot (Run only).
  async executeMany({ judge0LanguageId, sourceCode, inputs, timeLimitMs = 2000, memoryLimitMb = 256, priority = 0, maxWaitMs = 0, signal }) {
    const cpu = timeLimitMs / 1000;
    const base = {
      language_id: judge0LanguageId,
      source_code: b64(sourceCode),
      cpu_time_limit: cpu,
      wall_time_limit: Math.min(20, cpu * 2 + 2),
      memory_limit: memoryLimitMb * 1024, // KB
    };
    const chunks = [];
    for (let i = 0; i < inputs.length; i += BATCH_SIZE) chunks.push(inputs.slice(i, i + BATCH_SIZE));
    // If one chunk fails (slot wait timed out, capacity reservation lost, Judge0 error) the others are cancelled at once: they must
    // not keep holding capacity for a result nobody will use.
    const siblings = new AbortController();
    try {
      // Chunks of 20 testcases run in parallel (bounded by the shared slots), not one after another. Each chunk runs under its own
      // capacity lease: if that reservation is lost the lease signal aborts the batch (it never runs on capacity the cluster no longer counts).
      const judgedChunks = await Promise.all(chunks.map((chunk) => this.#slots.run(
        (leaseSignal) => this.#judgeBatch(chunk.map((stdin) => ({ ...base, stdin: b64(stdin) })), AbortSignal.any([siblings.signal, ...(signal ? [signal] : []), ...(leaseSignal ? [leaseSignal] : [])])),
        { priority, maxWaitMs, signal: signal ? AbortSignal.any([signal, siblings.signal]) : siblings.signal },
      ).catch((e) => { siblings.abort(e); throw e; })));
      const all = judgedChunks.flat();
      const bad = all.find((j) => j.status.id === 6);
      if (bad) return { compileError: (unb64(bad.compile_output) || 'Compilation failed').slice(0, 5000), results: [] };
      return {
        results: all.map((j) => ({
          status: mapStatus(j.status.id),
          stdout: unb64(j.stdout),
          stderr: (unb64(j.stderr) || unb64(j.message) || (j.status.id >= 13 ? j.status.description : '')).slice(0, 5000),
          timeMs: Math.round(Number(j.time || 0) * 1000),
          memoryKb: j.memory ?? null,
        })),
      };
    } catch (e) {
      if (signal?.aborted) throw signal.reason; // cancelled by the caller: not a Judge0 failure, so do not turn it into per-testcase errors
      if (e?.code === 'LEASE_LOST') throw new AppError(503, 'SERVICE_BUSY', 'Execution capacity reservation was lost. Please retry in a few seconds.', undefined, { 'Retry-After': '3' }); // transient: workers requeue, Runs get 503, never a verdict
      if (e instanceof QueueTimeoutError) throw new AppError(503, 'SERVICE_BUSY', 'Execution capacity is busy. Please retry in a few seconds.', undefined, { 'Retry-After': '3' });
      // Judge0 unreachable or failed: report it per testcase instead of crashing the request.
      // For submissions the worker sees INTERNAL_ERROR and retries later.
      return { results: inputs.map(() => ({ status: 'INTERNAL_ERROR', stdout: '', stderr: `Judge0 error: ${e.message}`, timeMs: 0, memoryKb: null })) };
    }
  }

  // Is Judge0 reachable, and does it know the language ids we stored?
  async check(expectedIds = []) {
    let out;
    try {
      const langs = await this.#request('/languages', {}, 5_000);
      const known = new Set(langs.map((l) => l.id));
      const missing = expectedIds.filter((id) => !known.has(id));
      out = { ok: true, warn: missing.length > 0, message: `connected, ${langs.length} languages available${missing.length ? `. Missing ids: ${missing.join(', ')}` : ''}` };
    } catch (e) {
      out = { ok: false, message: `NOT reachable at ${env.judge0Url} (${e.message})` };
    }
    if (out.ok !== this.healthy && (this.#checked || !out.ok)) logger[out.ok ? 'info' : 'error']({ judge0: env.judge0Url }, out.ok ? 'Judge0 is reachable again' : `Judge0 is down: ${out.message}`);
    this.#checked = true;
    this.healthy = out.ok;
    this.lastMessage = out.message;
    return out;
  }

  startMonitor(expectedIds, everyMs = 15_000) {
    this.timer = setInterval(() => this.check(expectedIds), everyMs);
    this.timer.unref();
  }
  stopMonitor() { clearInterval(this.timer); }
}
