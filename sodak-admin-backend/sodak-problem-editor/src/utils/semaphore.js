export class QueueTimeoutError extends Error {
  constructor() { super('Timed out waiting for a free execution slot'); this.name = 'QueueTimeoutError'; }
}

// Bounded concurrency with priorities: at most `limit` tasks run at once. Waiting tasks are served by priority
// (lower number first), then first come first served. A waiting task can give up after maxWaitMs.
export class Semaphore {
  constructor(limit) { this.limit = limit; this.active = 0; this.waiting = []; this.seq = 0; }
  get queued() { return this.waiting.length; }

  acquire({ priority = 0, maxWaitMs = 0, signal } = {}) {
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (this.active < this.limit) { this.active++; return Promise.resolve(() => this.#release()); }
    return new Promise((resolve, reject) => {
      const entry = { priority, seq: this.seq++, resolve: () => { clearTimeout(entry.timer); signal?.removeEventListener('abort', onAbort); this.active++; resolve(() => this.#release()); } };
      // A caller that was cancelled (for example a worker that lost its lease) leaves the queue immediately.
      const onAbort = () => { clearTimeout(entry.timer); const i = this.waiting.indexOf(entry); if (i >= 0) this.waiting.splice(i, 1); reject(signal.reason); };
      signal?.addEventListener('abort', onAbort, { once: true });
      if (maxWaitMs > 0) {
        entry.timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); this.waiting.splice(this.waiting.indexOf(entry), 1); reject(new QueueTimeoutError()); }, maxWaitMs);
      }
      this.waiting.push(entry);
    });
  }

  async run(task, opts) {
    const release = await this.acquire(opts);
    try { return await task(); } finally { release(); }
  }

  #release() {
    this.active--;
    if (!this.waiting.length) return;
    let best = 0;
    for (let i = 1; i < this.waiting.length; i++) {
      const a = this.waiting[i], b = this.waiting[best];
      if (a.priority < b.priority || (a.priority === b.priority && a.seq < b.seq)) best = i;
    }
    this.waiting.splice(best, 1)[0].resolve();
  }
}
