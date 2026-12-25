const ApiError = require('../utils/ApiError');

const MAX_ENTRIES = Number(process.env.RATE_LIMIT_MAX_ENTRIES || 50_000);

// --------------- In-memory counter (single-instance fallback) ---------------

class MemoryCounter {
  constructor(windowMs, maxRequests) {
    this.windowMs = windowMs;
    this.maxRequests = maxRequests;
    this.hits = new Map();
    this._pruneTimer = setInterval(() => this._prune(), windowMs).unref();
  }

  async isAllowed(key) {
    const now = Date.now();
    let entry = this.hits.get(key);
    if (!entry) {
      if (this.hits.size >= MAX_ENTRIES) this._prune();
      if (this.hits.size >= MAX_ENTRIES) return { allowed: true, retryAfterMs: 0 };
      entry = { count: 0, start: now };
      this.hits.set(key, entry);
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

// --------------- Redis counter (distributed) ---------------

class RedisCounter {
  constructor(windowMs, maxRequests, redisClient) {
    this.windowMs = windowMs;
    this.maxRequests = maxRequests;
    this.redis = redisClient;
    this._fallback = new MemoryCounter(windowMs, maxRequests);
  }

  async isAllowed(key) {
    try {
      const redisKey = `rl:${key}`;
      const ttlSec = Math.ceil(this.windowMs / 1000);
      const results = await this.redis
        .multi()
        .incr(redisKey)
        .pttl(redisKey)
        .exec();
      const count = results[0][1];
      const pttl = results[1][1];
      if (pttl < 0) await this.redis.pexpire(redisKey, this.windowMs);
      else if (count === 1) await this.redis.expire(redisKey, ttlSec);

      const allowed = count <= this.maxRequests;
      const retryAfterMs = allowed ? 0 : Math.max(0, pttl > 0 ? pttl : this.windowMs);
      return { allowed, retryAfterMs };
    } catch {
      return this._fallback.isAllowed(key);
    }
  }

  destroy() { this._fallback.destroy(); }
  get backend() { return this.redis.status === 'ready' ? 'redis' : 'memory-fallback'; }
}

// --------------- Factory ---------------

let _redisClient = null;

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
    });
    _redisClient.connect().catch(() => {});
    return _redisClient;
  } catch {
    return null;
  }
}

function createCounter(windowMs, maxRequests) {
  const redis = getRedisClient();
  if (redis) return new RedisCounter(windowMs, maxRequests, redis);
  return new MemoryCounter(windowMs, maxRequests);
}

// --------------- Middleware ---------------

function rateLimit({ windowMs = 60_000, max = 30, keyFn, message } = {}) {
  const counter = createCounter(windowMs, max);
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

const authLimiter = rateLimit({ windowMs: 60_000, max: 15, message: 'Too many login attempts, please try again later' });
const refreshLimiter = rateLimit({ windowMs: 60_000, max: 20, message: 'Too many refresh attempts' });
const generalLimiter = rateLimit({ windowMs: 60_000, max: 100 });

module.exports = { rateLimit, authLimiter, refreshLimiter, generalLimiter, MemoryCounter, RedisCounter, getRedisClient };
