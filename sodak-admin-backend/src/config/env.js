require('dotenv').config();

function required(name) {
  const v = process.env[name];
  if (!v) throw new Error(`Missing required environment variable ${name}`);
  return v;
}

const env = {
  port: Number(process.env.PORT || 8080),
  databaseUrl: required('DATABASE_URL'),
  jwtSecret: required('JWT_SECRET'),
  accessTtlMinutes: Number(process.env.ACCESS_TOKEN_TTL_MINUTES || 15),
  refreshTtlDays: Number(process.env.REFRESH_TOKEN_TTL_DAYS || 14),
  bcryptRounds: Number(process.env.BCRYPT_ROUNDS || 12),
  superAdminEmail: (process.env.SUPERADMIN_EMAIL || '').trim().toLowerCase(),
  superAdminPassword: process.env.SUPERADMIN_PASSWORD || '',
};

if (env.jwtSecret.length < 32) throw new Error('JWT_SECRET must be at least 32 characters');

if (process.env.NODE_ENV === 'production') {
  if (/CHANGEME/i.test(env.jwtSecret)) throw new Error('JWT_SECRET contains placeholder value — set a real secret');
  if (env.superAdminPassword && /CHANGEME/i.test(env.superAdminPassword)) {
    throw new Error('SUPERADMIN_PASSWORD contains placeholder value — set a real password');
  }
}

module.exports = env;
