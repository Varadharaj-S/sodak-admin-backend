const env = require('../config/env');

/**
 * Password hashing. Prefers the native `bcrypt` addon: it hashes on libuv worker threads, so a burst of logins
 * never blocks the event loop. Falls back to pure-JS `bcryptjs` (same hash format, much slower, runs on the main
 * thread) when the native addon could not be installed.
 */
let impl;
let native = true;
try {
  if (process.env.BCRYPT_IMPL === 'js') throw new Error('forced'); // diagnostics: BCRYPT_IMPL=js forces the pure-JS version
  impl = require('bcrypt');
} catch {
  impl = require('bcryptjs');
  native = false;
  if (process.env.BCRYPT_IMPL !== 'js') console.warn('[password] native "bcrypt" not available, using bcryptjs (slow, blocks the event loop under login bursts). Run: npm install bcrypt');
}

/**
 * Concurrency cap. bcrypt jobs run on libuv's shared thread pool, which DNS lookups, file I/O and zlib also use.
 * If 1000 queued logins fill that pool, a new Postgres connection cannot even resolve "localhost" and requests fail
 * with 500 "Connection terminated unexpectedly" (found by the 1000-user load test). So at most (pool size - 1)
 * hashes are in flight; the rest wait here in JS and one worker thread always stays free.
 */
const poolSize = Number(process.env.UV_THREADPOOL_SIZE || 4);
const limit = Math.max(1, poolSize - 1);
let active = 0;
const waiters = [];

async function limited(fn) {
  if (active < limit) active += 1;
  else await new Promise((resolve) => waiters.push(resolve)); // the slot is handed over, not re-acquired
  try {
    return await fn();
  } finally {
    const next = waiters.shift();
    if (next) next(); else active -= 1;
  }
}

module.exports = {
  native,
  limit,
  queued: () => waiters.length,
  hash: (plain) => limited(() => impl.hash(plain, env.bcryptRounds)),
  hashSync: (plain, rounds = env.bcryptRounds) => impl.hashSync(plain, rounds),
  compare: (plain, hash) => limited(() => impl.compare(plain, hash)),
  getRounds: (hash) => impl.getRounds(hash),
};
