import crypto from 'node:crypto';
import http from 'node:http';
import { env } from './config/env.js';
import { registry } from './config/metrics.js';

// Worker and scheduler processes have no API, so they expose /metrics on their own small port (METRICS_PORT).
export function startMetricsServer(port) {
  return http.createServer(async (req, res) => {
    if (req.url !== '/metrics' || !env.metricsToken) { res.writeHead(404).end(); return; }
    const given = Buffer.from(req.headers.authorization ?? ''), want = Buffer.from(`Bearer ${env.metricsToken}`);
    if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) { res.writeHead(401).end(); return; }
    res.writeHead(200, { 'Content-Type': registry.contentType }).end(await registry.metrics());
  }).listen(port);
}
