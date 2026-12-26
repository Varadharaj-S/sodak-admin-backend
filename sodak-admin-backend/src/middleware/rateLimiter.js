const ApiError = require('../utils/ApiError');
const env = require('../config/env');

const MAX_ENTRIES = env.rateLimitMaxEntries;
const IS_PRODUCTION = process.env.NODE_ENV === 'production';

// --------------- In-memory counter (single-instance only) ---------------

class MemoryCounter {
  constructor(windowMs, maxRequests, namespace) {
    this.windowMs = windowMs;
    this.maxRequests = maxRequests;
    this.namespace = namespace || 'default';
    this.hits = new Map();
    this._pruneTimer = setInterval(() => this._prune(), windowMs).unref();
  }

  async isAllowed(key) {
    const nsKey = `${this.namespace}:${key}`;
    const now = Date.now();
    let entry = this.hits.get(nsKey);
    if (!entry) {
      if (this.hits.size >= MAX_ENTRIES) this._prune();
      if (this.hits.size >= MAX_ENTRIES) return { allowed: false, retryAfterMs: this.windowMs };
      entry = { count: 0, start: now };
      this.hits.set(nsKey, entry);
    }
    if (now - entry.start > this.windowMs) { entry.count = 0; entry.start = now; }
    entry.count += 1;
    const allowed = entry.count <= this.maxRequests;
    return { allowed, retryAfterMs: allowed ? 0 : Math.max(0, this.windowMs - (now - entry.start)) };
  }

  _prune() {
    const cutoff = Date.now() - this.windowMs;
    for (const [key, entry] of this.hits) if (entry.start < cutoff) this.hits.delete(key);
  }

  destroy() { clearInterval(this._pruneTimer); }
  get backend() { return 'memory'; }
}

// --------------- Redis counter (distributed, atomic Lua) ---------------

// Lua script: atomic increment + conditional expiry. Returns [count, pttl].
// Sets expiry on first increment so a key can never be left without a TTL.
const INCR_LUA = `
local key = KEYS[1]
local ttl_ms = tonumber(ARGV[1])
local count = redis.call('INCR', key)
if count == 1 then
  redis.call('PEXPIRE', key, ttl_ms)
end
local pttl = redis.call('PTTL', key)
if pttl < 0 then
  redis.call('PEXPIRE', key, ttl_ms)
  pttl = ttl_ms
end
return {count, pttl}
`;

class RedisCounter {
  constructor(windowMs, maxRequests, redisClient, { failClosed = false, namespace = 'default' } = {}) {
    this.windowMs = windowMs;
    this.maxRequests = maxRequests;
    this.redis = redisClient;
    this._failClosed = failClosed;
    this.namespace = namespace;
    this._fallback = failClosed ? null : new MemoryCounter(windowMs, maxRequests, namespace);
    this._luaDefined = false;
  }

  async _ensureLua() {
    if (this._luaDefined) return;
    try {
      this.redis.defineCommand('rlIncr', { numberOfKeys: 1, lua: INCR_LUA });
    } catch { /* already defined on this client */ }
    this._luaDefined = true;
  }

  async isAllowed(key) {
    try {
      await this._ensureLua();
      const redisKey = `rl:${this.namespace}:${key}`;
      const result = await this.redis.rlIncr(redisKey, String(this.windowMs));

      if (!result || !Array.isArray(result) || result.length < 2) {
        return this._handleRedisFailure(key, new Error('Lua script returned invalid result'));
      }

      const count = Number(result[0]);
      const pttl = Number(result[1]);
      if (!Number.isFinite(count) || !Number.isFinite(pttl)) {
        return this._handleRedisFailure(key, new Error('Lua script returned non-numeric values'));
      }

      const allowed = count <= this.maxRequests;
      const retryAfterMs = allowed ? 0 : Math.max(0, pttl > 0 ? pttl : this.windowMs);
      return { allowed, retryAfterMs };
    } catch (err) {
      return this._handleRedisFailure(key, err);
    }
  }

  _handleRedisFailure(key, err) {
    console.error(`[rate-limiter] Redis error during isAllowed: ${err.message}`);
    if (this._failClosed) {
      return { allowed: false, retryAfterMs: 5000 };
    }
    return this._fallback.isAllowed(key);
  }

  destroy() { if (this._fallback) this._fallback.destroy(); }
  get backend() { return this.redis.status === 'ready' ? 'redis' : (this._failClosed ? 'redis-fail-closed' : 'memory-fallback'); }
}

// --------------- Factory ---------------

let _redisClient = null;
let _redisReady = false;

function getRedisClient() {
  if (_redisClient) return _redisClient;
  const url = process.env.REDIS_URL;
  if (!url) return null;
  try {
    const Redis = require('ioredis');
    _redisClient = new Redis(url, {
      maxRetriesPerRequest: 1,
      connectTimeout: 3000,
      lazyConnect: true,
      enableOfflineQueue: false,
    });
    _redisClient.on('error', (err) => {
      console.error(`[rate-limiter] Redis error: ${err.message}`);
      _redisReady = false;
    });
    _redisClient.on('ready', () => { _redisReady = true; });
    _redisClient.on('close', () => { _redisReady = false; });
    _redisClient.connect().catch(() => {});
    return _redisClient;
  } catch {
    return null;
  }
}

function isRedisReady() { return _redisReady; }

function createCounter(windowMs, maxRequests, { failClosed = false, namespace = 'default' } = {}) {
  const redis = getRedisClient();
  if (redis) return new RedisCounter(windowMs, maxRequests, redis, { failClosed, namespace });
  if (IS_PRODUCTION && failClosed) {
    throw new Error(
      'REDIS_URL is required for authentication rate limiting in production. ' +
      'Set REDIS_URL or set RATE_LIMIT_FAIL_OPEN=true to allow in-memory fallback (single-instance only).');
  }
  return new MemoryCounter(windowMs, maxRequests, namespace);
}

// --------------- Middleware ---------------

function rateLimit({ windowMs = 60_000, max = 30, keyFn, message, failClosed = false, namespace = 'default' } = {}) {
  const counter = createCounter(windowMs, max, { failClosed, namespace });
  const msg = message || 'Too many requests, please try again later';
  const getKey = keyFn || ((req) => req.ip || req.socket.remoteAddress || 'unknown');

  const mw = async (req, res, next) => {
    const key = getKey(req);
    const { allowed, retryAfterMs } = await counter.isAllowed(key);
    if (!allowed) {
      res.setHeader('Retry-After', String(Math.ceil(retryAfterMs / 1000)));
      return next(ApiError.tooManyRequests(msg));
    }
    next();
  };
  mw._counter = counter;
  return mw;
}

const failClosedAuth = IS_PRODUCTION && process.env.RATE_LIMIT_FAIL_OPEN !== 'true';

const authLimiter = rateLimit({ windowMs: 60_000, max: 15, message: 'Too many login attempts, please try again later', failClosed: failClosedAuth, namespace: 'login' });
const refreshLimiter = rateLimit({ windowMs: 60_000, max: 20, message: 'Too many refresh attempts', failClosed: failClosedAuth, namespace: 'refresh' });
const generalLimiter = rateLimit({ windowMs: 60_000, max: 100, namespace: 'general' });

module.exports = { rateLimit, authLimiter, refreshLimiter, generalLimiter, MemoryCounter, RedisCounter, getRedisClient, isRedisReady, createCounter, INCR_LUA };
