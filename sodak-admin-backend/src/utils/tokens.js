const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const env = require('../config/env');

const JWT_ALGORITHM = 'HS256';
const JWT_ISSUER = 'sodak-admin-backend';
const JWT_AUDIENCE = 'sodak-platform';

const signAccessToken = (user, roles) =>
  jwt.sign({ email: user.email, roles, sv: user.session_version || 1 }, env.jwtSecret, {
    subject: String(user.user_id),
    expiresIn: `${env.accessTtlMinutes}m`,
    algorithm: JWT_ALGORITHM,
    issuer: JWT_ISSUER,
    audience: JWT_AUDIENCE,
  });

const verifyAccessToken = (token) =>
  jwt.verify(token, env.jwtSecret, {
    algorithms: [JWT_ALGORITHM],
    issuer: JWT_ISSUER,
    audience: JWT_AUDIENCE,
  });

const newRefreshToken = () => crypto.randomBytes(32).toString('base64url');
const hashToken = (raw) => crypto.createHash('sha256').update(raw).digest('hex');

module.exports = { signAccessToken, verifyAccessToken, newRefreshToken, hashToken };
