const express = require('express');
const helmet = require('helmet');
const morgan = require('morgan');
const { errorHandler, notFound } = require('./middleware/errorHandler');
const { requestId } = require('./middleware/requestId');
const { generalLimiter } = require('./middleware/rateLimiter');
const { pool } = require('./config/db');

const CORS_RAW = process.env.CORS_ORIGIN || '*';
const CORS_ORIGINS = CORS_RAW === '*' ? null : CORS_RAW.split(',').map((o) => o.trim()).filter(Boolean);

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
      // Wildcard: no credentials support. Browsers block credentialed
      // cross-origin requests when Allow-Origin is *.
      res.setHeader('Access-Control-Allow-Origin', '*');
    } else if (origin && CORS_ORIGINS.includes(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Vary', 'Origin');
    } else {
      // Origin not in allowlist — do not set any CORS headers.
      if (req.method === 'OPTIONS') return res.status(403).end();
      // Non-preflight from unknown origin: proceed without CORS headers,
      // the browser will block the response.
    }
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Request-Id');
    res.setHeader('Access-Control-Expose-Headers', 'X-Request-Id');
    res.setHeader('Access-Control-Max-Age', '86400');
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

  app.use('/api/v1/auth', require('./routes/auth.routes'));
  app.use('/api/v1/superadmin', require('./routes/superadmin.routes'));
  app.use('/api/v1/admin', require('./routes/admin.routes'));

  app.use(notFound);
  app.use(errorHandler);
  return app;
}

module.exports = { createApp };
