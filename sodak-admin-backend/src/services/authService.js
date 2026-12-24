const passwords = require('../utils/password');
const env = require('../config/env');
const { query, withTx } = require('../config/db');
const ApiError = require('../utils/ApiError');
const { signAccessToken, newRefreshToken, hashToken } = require('../utils/tokens');
const { rolesOf } = require('./scopeService');

// Compared against when the email is unknown so response time does not reveal which emails exist.
// It MUST use the same cost factor as real password hashes, otherwise unknown emails answer measurably faster.
const DUMMY_HASH = passwords.hashSync('not-a-real-password');

async function issuePair(client, user) {
  const roles = await rolesOf(client, user.user_id);
  const refresh = newRefreshToken();
  await query(
    `INSERT INTO refresh_tokens (user_id, token_hash, expires_at)
     VALUES ($1, $2, NOW() + ($3 || ' days')::interval)`,
    [user.user_id, hashToken(refresh), String(env.refreshTtlDays)], client);
  return {
    accessToken: signAccessToken(user, roles),
    refreshToken: refresh,
    tokenType: 'Bearer',
    expiresInSeconds: env.accessTtlMinutes * 60,
    roles,
  };
}

async function login(email, password) {
  const { rows } = await query('SELECT * FROM users WHERE email = $1', [email.trim().toLowerCase()]);
  const user = rows[0];
  const ok = await passwords.compare(password, user ? user.password_hash : DUMMY_HASH);
  if (!user || !ok || user.deleted_at) throw ApiError.unauthorized('Invalid email or password');
  if (user.account_status === 'PENDING') throw ApiError.forbidden('Account is awaiting approval');
  if (user.account_status === 'DISABLED') throw ApiError.forbidden('Account is disabled');
  return withTx((client) => issuePair(client, user));
}

/** Refresh-token rotation: the presented token is revoked atomically and a new pair is issued. */
async function refresh(rawToken) {
  return withTx(async (client) => {
    const { rows } = await query(
      `UPDATE refresh_tokens SET revoked_at = NOW()
        WHERE token_hash = $1 AND revoked_at IS NULL AND expires_at > NOW()
        RETURNING user_id`,
      [hashToken(rawToken)], client);
    if (!rows[0]) throw ApiError.unauthorized('Invalid or expired refresh token');

    const u = await query('SELECT * FROM users WHERE user_id = $1', [rows[0].user_id], client);
    const user = u.rows[0];
    if (!user || user.deleted_at || user.account_status !== 'ACTIVE') throw ApiError.unauthorized('Account is not active');
    return issuePair(client, user);
  });
}

async function logout(userId, rawToken) {
  await query(
    `UPDATE refresh_tokens SET revoked_at = NOW()
      WHERE token_hash = $1 AND user_id = $2 AND revoked_at IS NULL`,
    [hashToken(rawToken), userId]);
}

const revokeAllTokens = (client, userId) =>
  query('UPDATE refresh_tokens SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL', [userId], client);

module.exports = { login, refresh, logout, revokeAllTokens };
