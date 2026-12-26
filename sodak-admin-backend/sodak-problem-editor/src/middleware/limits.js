import { ipKeyGenerator, rateLimit } from 'express-rate-limit';
import { RedisRateStore } from '../utils/redisRateStore.js';
import { env } from '../config/env.js';
import { redis } from '../config/redis.js';

// Rate-limit policy. The principle: protect against abuse per ACCOUNT, not per IP, because a whole college can
// share one public IP address. The per-IP limits are generous backstops only. With REDIS_URL set, counters are
// shared by every API server.
//
// REDIS FAILURE: limiters do NOT fail open. When a Redis command does not succeed (unreachable, circuit breaker open, command
// timeout while the client still reports ready, rejected command) the RedisRateStore counts that request in process memory and
// scales the count by REPLICA_COUNT_HINT, i.e. applies limit / N (see utils/redisRateStore.js), so sign-in, registration, Run and
// Submit stay protected and the fleet as a whole stays at or below the normal limit. (Failed-login lockout is stored in
// PostgreSQL, so it is unaffected by Redis.)
const store = (name) => (redis ? new RedisRateStore(name) : undefined);
const reply = (message) => ({ error: { code: 'RATE_LIMITED', message } });
const base = (name, windowMs, limit, message) => {
  const s = store(name);
  return {
    windowMs, standardHeaders: true, legacyHeaders: false, store: s, message: reply(message), limit,
  };
};
const byUser = (req) => `u${req.user.userId}`;
const byIp = (req) => ipKeyGenerator(req.ip);
const noIpWarning = { validate: { keyGeneratorIpFallback: false } };

// DoS backstop, applied to every API call
export const ipBackstop = rateLimit({ ...base('ip', 60_000, env.ipLimitPerMin, 'Too many requests from this network. Try again in a minute.'), keyGenerator: byIp });

// Normal per-account ceiling for signed-in users (polling the status and leaderboard stays well below it)
export const userLimiter = rateLimit({
  ...base('user', 60_000, env.userLimitPerMin, 'Too many requests. Slow down a little.'), keyGenerator: byUser, skip: (req) => !req.user, ...noIpWarning,
});

// Login: strict per account (and IP), generous per IP. Only FAILED attempts count against the account limit.
export const loginAccountLimiter = rateLimit({
  ...base('login-acct', 15 * 60_000, env.loginAccountLimit15m, 'Too many failed sign-in attempts for this account. Try again later.'),
  keyGenerator: (req) => `${ipKeyGenerator(req.ip)}|${String(req.body?.email ?? '').toLowerCase().slice(0, 255)}`, skipSuccessfulRequests: true,
});
export const authIpLimiter = rateLimit({ ...base('auth-ip', 15 * 60_000, env.loginIpLimit15m, 'Too many sign-in requests from this network. Try again later.'), keyGenerator: byIp });
export const registerIpLimiter = rateLimit({ ...base('register-ip', 60 * 60_000, env.registerIpLimitPerHour, 'Too many accounts created from this network. Try again later.'), keyGenerator: byIp });

// Code execution, per user (also bounded globally by run admission control and the Judge0 slots)
export const runLimiter = rateLimit({ ...base('run', 60_000, 30, 'Too many runs. Wait a moment and try again.'), keyGenerator: byUser, ...noIpWarning });
export const submitLimiter = rateLimit({ ...base('submit', 60_000, 20, 'Too many submissions. Wait a moment and try again.'), keyGenerator: byUser, ...noIpWarning });
