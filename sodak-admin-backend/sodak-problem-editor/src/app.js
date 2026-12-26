import path from 'node:path';
import { fileURLToPath } from 'node:url';
import compression from 'compression';
import cors from 'cors';
import express from 'express';
import helmet from 'helmet';
import pinoHttp from 'pino-http';
import crypto from 'node:crypto';
import { dbKind, ping } from './config/db.js';
import { env } from './config/env.js';
import { logger } from './config/logger.js';
import { httpDuration, registry } from './config/metrics.js';
import { redisState } from './config/redis.js';
import { authenticate } from './middleware/auth.js';
import { ipBackstop, userLimiter } from './middleware/limits.js';
import { errorHandler, notFoundHandler } from './middleware/errorHandler.js';
import authRoutes from './modules/auth/routes.js';
import contestRoutes from './modules/contests/routes.js';
import lookupRoutes from './modules/lookups/routes.js';
import problemRoutes from './modules/problems/routes.js';
import submissionRoutes from './modules/submissions/routes.js';
import { getExecutor } from './execution/executionFactory.js';
import { submissionRepository } from './modules/submissions/repository.js';

const publicDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '../public');

// Probes and scrapes arrive over plain HTTP inside the private network (container healthchecks, load balancer, Prometheus).
// They carry no user data: /metrics needs its bearer token and the health answers reveal nothing secret.
const HTTPS_EXEMPT = ['/api/v1/health', '/metrics'];
const exempt = (p) => HTTPS_EXEMPT.some((e) => p === e || p.startsWith(`${e}/`));

// Production serves only HTTPS. TLS ends at the proxy (nginx), which sets X-Forwarded-Proto; Express believes that header only
// from a proxy it trusts (TRUST_PROXY), so a client cannot claim "https" by sending the header itself, as long as the API port
// is reachable only through the proxy (docker-compose never publishes it).
// A plain-HTTP GET is redirected to the CONFIGURED public origin (never to the request's own Host header: that would be an open redirect).
export function requireHttps(req, res, next) {
  if (!env.forceHttps || req.secure || exempt(req.path)) return next();
  if (env.publicOrigin && (req.method === 'GET' || req.method === 'HEAD')) return res.redirect(308, env.publicOrigin + req.originalUrl);
  res.status(403).json({ error: { code: 'HTTPS_REQUIRED', message: 'This service is only available over HTTPS' } });
}

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  if (env.trustProxy) app.set('trust proxy', env.trustProxy); // so rate limits see the real client IP behind nginx / a load balancer
  app.use(requireHttps);

  // Request id (reused if the caller or proxy sent one) + one structured log line per request.
  app.use(pinoHttp({
    logger,
    genReqId: (req, res) => {
      const id = /^[\w-]{8,64}$/.test(req.headers['x-request-id'] ?? '') ? req.headers['x-request-id'] : crypto.randomUUID();
      res.setHeader('X-Request-Id', id);
      return id;
    },
    autoLogging: { ignore: (req) => req.url.startsWith('/api/v1/health') || req.url === '/metrics' || !req.url.startsWith('/api') },
    // Successful requests are logged at debug (the Prometheus histogram already counts them); problems are always logged.
    customLogLevel: (_req, res, err) => (err || res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'debug'),
  }));

  // Response time per route, for Prometheus
  app.use((req, res, next) => {
    const end = httpDuration.startTimer();
    res.on('finish', () => end({ method: req.method, route: req.route?.path ?? (req.path.startsWith('/api') ? 'unmatched' : 'static'), status: res.statusCode }));
    next();
  });

  app.use(helmet({
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'self'"], scriptSrc: ["'self'"], styleSrc: ["'self'", 'https://fonts.googleapis.com'],
        fontSrc: ['https://fonts.gstatic.com'], imgSrc: ["'self'", 'data:'], connectSrc: ["'self'"],
        frameAncestors: ["'none'"], objectSrc: ["'none'"], baseUri: ["'self'"], formAction: ["'self'"],
        ...(env.forceHttps ? { upgradeInsecureRequests: [] } : {}),
      },
    },
    hsts: env.forceHttps ? { maxAge: env.hstsMaxAgeSeconds, includeSubDomains: true } : false,
    referrerPolicy: { policy: 'no-referrer' },
  }));
  // Browsers on other origins are blocked unless listed in CORS_ORIGIN. Same-origin (our own client) needs no CORS.
  if (env.corsOrigins.length) app.use(cors({ origin: env.corsOrigins, credentials: false, maxAge: 600 }));
  app.use(compression());
  app.use(express.json({ limit: '200kb' }));

  // Health: live = process is up. ready = it can serve (database reachable).
  app.get('/api/v1/health/live', (_req, res) => res.json({ status: 'ok' }));
  app.get(['/api/v1/health', '/api/v1/health/ready'], async (_req, res) => {
    try {
      await ping();
      res.json({ status: getExecutor().healthy ? 'ok' : 'degraded', database: dbKind(), judge0: { url: env.judge0Url, reachable: getExecutor().healthy }, redis: redisState(), queued: await submissionRepository.queueDepth(), uptimeSec: Math.round(process.uptime()) });
    } catch {
      res.status(503).json({ status: 'unavailable' });
    }
  });

  // Prometheus metrics. Off unless METRICS_TOKEN is set; then it needs "Authorization: Bearer <token>".
  app.get('/metrics', async (req, res) => {
    if (!env.metricsToken) return res.status(404).end();
    const given = Buffer.from(req.get('authorization') ?? '');
    const want = Buffer.from(`Bearer ${env.metricsToken}`);
    if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) return res.status(401).end();
    res.set('Content-Type', registry.contentType).send(await registry.metrics());
  });

  // API: never cached by shared caches. Limits are per account; the per-IP limit is only a generous backstop (see middleware/limits.js).
  app.use('/api/v1', (_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
  app.use('/api/v1', ipBackstop, authenticate, userLimiter, authRoutes, lookupRoutes, problemRoutes, submissionRoutes, contestRoutes);
  app.use('/api/v1', notFoundHandler);

  // Client pages (static files get far-future caching for assets, revalidation for pages)
  app.use(express.static(publicDir, { extensions: ['html'], setHeaders: (res, file) => { if (/\.(css|js)$/.test(file)) res.set('Cache-Control', 'public, max-age=300'); } }));
  app.get('/problems/:slug', (_req, res) => res.sendFile(path.join(publicDir, 'problem.html')));

  app.use(errorHandler);
  return app;
}
