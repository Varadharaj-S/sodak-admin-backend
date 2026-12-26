const express = require('express');
const helmet = require('helmet');
const morgan = require('morgan');
const { errorHandler, notFound } = require('./middleware/errorHandler');
const { requestId } = require('./middleware/requestId');
const { generalLimiter, isRedisReady } = require('./middleware/rateLimiter');
const { pool } = require('./config/db');

const IS_PRODUCTION = process.env.NODE_ENV === 'production';

const CORS_RAW = process.env.CORS_ORIGIN || '';
if (process.env.NODE_ENV === 'production' && (!CORS_RAW || CORS_RAW === '*') && process.env.CORS_ALLOW_WILDCARD !== 'true') {
  throw new Error(
    'CORS_ORIGIN must be set to explicit origins in production (e.g. "https://app.example.com"). ' +
    'Set CORS_ALLOW_WILDCARD=true to deliberately allow wildcard CORS (not recommended with credentials).');
}
const CORS_ORIGINS = (!CORS_RAW || CORS_RAW === '*') ? null : CORS_RAW.split(',').map((o) => o.trim()).filter(Boolean);

function parseTrustProxy() {
  const raw = process.env.TRUST_PROXY;
  if (raw === undefined || raw === '') return 1;
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  const n = Number(raw);
  if (Number.isFinite(n) && n >= 0) return n;
  return raw;
}

function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', parseTrustProxy());

  app.use(requestId);
  app.use(helmet());
  app.use((req, res, next) => {
    const origin = req.headers.origin;

    if (!CORS_ORIGINS) {
      // Wildcard mode: no credentials support.
      res.setHeader('Access-Control-Allow-Origin', '*');
    } else if (origin && CORS_ORIGINS.includes(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Vary', 'Origin');
    } else if (!origin) {
      // Same-origin requests (no Origin header): allow through without CORS headers.
      // Vary must still be set so caches differentiate.
      res.setHeader('Vary', 'Origin');
    } else {
      // Origin present but not in allowlist — explicitly reject.
      res.setHeader('Vary', 'Origin');
      if (req.method === 'OPTIONS') return res.status(403).end();
      return res.status(403).json({ status: 403, error: 'Origin not allowed' });
    }

    if (origin || !CORS_ORIGINS) {
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Request-Id');
      res.setHeader('Access-Control-Expose-Headers', 'X-Request-Id');
      res.setHeader('Access-Control-Max-Age', '86400');
    }
    if (req.method === 'OPTIONS') return res.status(204).end();
    next();
  });

  if (process.env.NODE_ENV !== 'test') {
    morgan.token('id', (req) => req.id || '-');
    app.use(morgan(':id :method :url :status :response-time ms'));
  }

  app.use(express.json({ limit: '100kb' }));
  app.use(generalLimiter);

  app.get('/actuator/health', async (_req, res) => {
    try { await pool.query('SELECT 1'); res.json({ status: 'UP' }); }
    catch { res.status(503).json({ status: 'DOWN' }); }
  });

  app.get('/actuator/health/live', (_req, res) => {
    res.json({ status: 'UP' });
  });

  app.get('/actuator/health/ready', async (_req, res) => {
    const checks = {};
    let allUp = true;

    try {
      await pool.query('SELECT 1');
      checks.postgres = 'UP';
    } catch {
      checks.postgres = 'DOWN';
      allUp = false;
    }

    const redisRequired = isRedisReady !== undefined &&
      IS_PRODUCTION && process.env.RATE_LIMIT_FAIL_OPEN !== 'true' && process.env.REDIS_URL;
    if (redisRequired) {
      checks.redis = isRedisReady() ? 'UP' : 'DOWN';
      if (checks.redis === 'DOWN') allUp = false;
    }

    res.status(allUp ? 200 : 503).json({ status: allUp ? 'UP' : 'DOWN', checks });
  });

  app.use('/api/v1/auth', require('./routes/auth.routes'));
  app.use('/api/v1/superadmin', require('./routes/superadmin.routes'));
  app.use('/api/v1/admin', require('./routes/admin.routes'));

  app.use(notFound);
  app.use(errorHandler);
  return app;
}

module.exports = { createApp };
