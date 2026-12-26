import jwt from 'jsonwebtoken';
import { env } from '../config/env.js';
import { AppError, forbidden, unauthorized } from '../utils/errors.js';

// The algorithm is pinned on verify, so a token cannot choose its own (the classic "alg: none" attack).
export const VERIFY_OPTIONS = { algorithms: ['HS256'], issuer: env.jwtIssuer, audience: env.jwtAudience };

// Reads the JWT if present. Anonymous requests continue; a bad token is a 401 so the client can refresh.
export function authenticate(req, _res, next) {
  const header = req.headers.authorization;
  if (!header) return next();
  const [type, token] = header.split(' ');
  if (type !== 'Bearer' || !token) return next(new AppError(401, 'TOKEN_INVALID', 'Malformed Authorization header'));
  try {
    const payload = jwt.verify(token, env.jwtSecret, VERIFY_OPTIONS);
    req.user = { userId: Number(payload.sub), roles: payload.roles || [] };
    next();
  } catch (err) {
    const expired = err.name === 'TokenExpiredError';
    next(new AppError(401, expired ? 'TOKEN_EXPIRED' : 'TOKEN_INVALID', expired ? 'Access token expired' : 'Invalid access token'));
  }
}

export const requireAuth = (req, _res, next) => (req.user ? next() : next(unauthorized()));

export const requireRole = (...roles) => (req, _res, next) =>
  req.user && roles.some((r) => req.user.roles.includes(r)) ? next() : next(forbidden('Your role cannot use this endpoint'));
