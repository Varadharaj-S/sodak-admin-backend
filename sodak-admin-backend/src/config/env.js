require('dotenv').config();

function required(name) {
  const v = process.env[name];
  if (!v) throw new Error(`Missing required environment variable ${name}`);
  return v;
}

function positiveInt(name, fallback, { min = 1, max = Number.MAX_SAFE_INTEGER } = {}) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < min || n > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}. Got: "${raw}"`);
  }
  return n;
}

const env = {
  port: positiveInt('PORT', 8080, { min: 1, max: 65535 }),
  databaseUrl: required('DATABASE_URL'),
  jwtSecret: required('JWT_SECRET'),
  accessTtlMinutes: positiveInt('ACCESS_TOKEN_TTL_MINUTES', 15, { min: 1, max: 1440 }),
  refreshTtlDays: positiveInt('REFRESH_TOKEN_TTL_DAYS', 14, { min: 1, max: 365 }),
  bcryptRounds: positiveInt('BCRYPT_ROUNDS', 12, { min: 4, max: 31 }),
  superAdminEmail: (process.env.SUPERADMIN_EMAIL || '').trim().toLowerCase(),
  superAdminPassword: process.env.SUPERADMIN_PASSWORD || '',
  pgPoolMax: positiveInt('PG_POOL_MAX', 20, { min: 1, max: 1000 }),
  pgStatementTimeoutMs: positiveInt('PG_STATEMENT_TIMEOUT_MS', 30000, { min: 1000, max: 300000 }),
  pgIdleTxTimeoutMs: positiveInt('PG_IDLE_TX_TIMEOUT_MS', 60000, { min: 1000, max: 600000 }),
  exportMaxRows: positiveInt('EXPORT_MAX_ROWS', 10000, { min: 1, max: 100000 }),
  rateLimitMaxEntries: positiveInt('RATE_LIMIT_MAX_ENTRIES', 50000, { min: 100, max: 10000000 }),
};

if (env.jwtSecret.length < 32) throw new Error('JWT_SECRET must be at least 32 characters');

if (process.env.NODE_ENV === 'production') {
  if (/CHANGEME/i.test(env.jwtSecret)) throw new Error('JWT_SECRET contains placeholder value — set a real secret');
  if (env.superAdminPassword && /CHANGEME/i.test(env.superAdminPassword)) {
    throw new Error('SUPERADMIN_PASSWORD contains placeholder value — set a real password');
  }
}

module.exports = env;
