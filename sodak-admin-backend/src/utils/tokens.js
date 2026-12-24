const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const env = require('../config/env');

const signAccessToken = (user, roles) =>
  jwt.sign({ email: user.email, roles }, env.jwtSecret, {
    subject: String(user.user_id),
    expiresIn: `${env.accessTtlMinutes}m`,
  });

const verifyAccessToken = (token) => jwt.verify(token, env.jwtSecret);

const newRefreshToken = () => crypto.randomBytes(32).toString('base64url');
const hashToken = (raw) => crypto.createHash('sha256').update(raw).digest('hex');

module.exports = { signAccessToken, verifyAccessToken, newRefreshToken, hashToken };
