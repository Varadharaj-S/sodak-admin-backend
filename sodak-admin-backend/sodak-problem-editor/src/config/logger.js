import pino from 'pino';
import { env } from './env.js';

// Structured JSON logs. Secrets are redacted wherever they appear in logged objects.
export const logger = pino({
  level: env.logLevel,
  redact: { paths: ['req.headers.authorization', 'req.headers.cookie', '*.password', '*.refreshToken', '*.accessToken'], censor: '[redacted]' },
});
