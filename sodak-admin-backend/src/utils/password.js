const env = require('../config/env');
const ApiError = require('./ApiError');

let impl;
let native = true;
try {
  if (process.env.BCRYPT_IMPL === 'js') throw new Error('forced');
  impl = require('bcrypt');
} catch {
  impl = require('bcryptjs');
  native = false;
  if (process.env.BCRYPT_IMPL !== 'js') console.warn('[password] native "bcrypt" not available, using bcryptjs (slow, blocks the event loop under login bursts). Run: npm install bcrypt');
}

const poolSize = Number(process.env.UV_THREADPOOL_SIZE || 4);
const limit = Math.max(1, poolSize - 1);
const maxQueue = Number(process.env.BCRYPT_MAX_QUEUE || 500);
let active = 0;
const waiters = [];

async function limited(fn) {
  if (active < limit) {
    active += 1;
  } else {
    if (waiters.length >= maxQueue) {
      throw ApiError.serviceUnavailable('Server is overloaded, please try again later');
    }
    await new Promise((resolve) => waiters.push(resolve));
  }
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
  maxQueue,
  queued: () => waiters.length,
  active: () => active,
  hash: (plain) => limited(() => impl.hash(plain, env.bcryptRounds)),
  hashSync: (plain, rounds = env.bcryptRounds) => impl.hashSync(plain, rounds),
  compare: (plain, hash) => limited(() => impl.compare(plain, hash)),
  getRounds: (hash) => impl.getRounds(hash),
};
