import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { env } from '../../config/env.js';
import { AppError, conflict, forbidden, tooMany, unauthorized } from '../../utils/errors.js';
import { DUMMY_HASH, hashPassword, verifyPassword } from '../../utils/password.js';
import { randomToken, sha256 } from '../../utils/hash.js';
import { authRepository as repo } from './repository.js';

async function issuePair(user) {
  const accessToken = jwt.sign({ roles: user.roles }, env.jwtSecret, {
    algorithm: 'HS256', subject: String(user.user_id), expiresIn: env.accessTtl,
    issuer: env.jwtIssuer, audience: env.jwtAudience, jwtid: crypto.randomUUID(),
  });
  const refreshToken = randomToken();
  await repo.saveRefreshToken(user.user_id, sha256(refreshToken), new Date(Date.now() + env.refreshTtlDays * 86400000));
  return { accessToken, refreshToken, tokenType: 'Bearer' };
}

const publicUser = (u) => ({ userId: u.user_id, email: u.email, firstName: u.first_name ?? null, lastName: u.last_name ?? null, roles: u.roles });

export const authService = {
  async register({ email, password, firstName, lastName }) {
    const passwordHash = await hashPassword(password);
    let userId;
    try {
      userId = await repo.createCandidate({ email, passwordHash, firstName, lastName });
    } catch (err) {
      if (err.code === '23505') throw conflict('EMAIL_TAKEN', 'An account with this email already exists');
      throw err;
    }
    const user = { user_id: userId, email, first_name: firstName, last_name: lastName, roles: ['CANDIDATE'] };
    return { user: publicUser(user), ...(await issuePair(user)) };
  },

  async login({ email, password }) {
    const user = await repo.findUserByEmail(email);
    if (user?.locked_until && new Date(user.locked_until) > new Date()) {
      const wait = Math.ceil((new Date(user.locked_until) - Date.now()) / 1000);
      throw tooMany('ACCOUNT_LOCKED', 'Too many failed attempts. Try again later.', wait);
    }
    // Unknown email still pays for one hash comparison, so response time does not reveal which emails exist.
    const ok = await verifyPassword(password, user?.password_hash ?? DUMMY_HASH);
    if (!user || !ok) {
      if (user) await repo.recordFailure(user.user_id, env.loginMaxFailures, env.loginLockMinutes);
      throw new AppError(401, 'INVALID_CREDENTIALS', 'Email or password is incorrect');
    }
    if (user.account_status !== 'ACTIVE') throw forbidden('This account is not active');
    if (user.failed_attempts > 0 || user.locked_until) await repo.resetFailures(user.user_id);
    return { user: publicUser(user), ...(await issuePair(user)) };
  },

  // Refresh token rotation with reuse detection.
  async refresh(rawToken) {
    const hash = sha256(rawToken);
    const userId = await repo.claimRefreshToken(hash);
    if (!userId) {
      const stored = await repo.findRefreshToken(hash);
      if (stored?.revoked_at) {
        await repo.revokeAllForUser(stored.user_id); // an already-used token came back: someone copied it, kill the whole family
        throw unauthorized('Refresh token was already used. Sign in again.');
      }
      throw unauthorized(stored ? 'Refresh token expired. Sign in again.' : 'Refresh token is not valid');
    }
    const user = await repo.findUserById(userId);
    if (!user || user.account_status !== 'ACTIVE') throw forbidden('This account is not active');
    return issuePair(user);
  },

  async logout(rawToken) {
    if (rawToken) await repo.revokeToken(sha256(rawToken));
  },

  async me(userId) {
    return publicUser(await repo.findUserById(userId));
  },
};
