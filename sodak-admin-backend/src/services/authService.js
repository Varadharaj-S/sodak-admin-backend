const passwords = require('../utils/password');
const env = require('../config/env');
const { query, withTx } = require('../config/db');
const ApiError = require('../utils/ApiError');
const { signAccessToken, newRefreshToken, hashToken } = require('../utils/tokens');
const { rolesOf } = require('./scopeService');

// Compared against when the email is unknown so response time does not reveal which emails exist.
// It MUST use the same cost factor as real password hashes, otherwise unknown emails answer measurably faster.
const DUMMY_HASH = passwords.hashSync('not-a-real-password');

async function issuePair(client, user, familyId) {
  const roles = await rolesOf(client, user.user_id);
  const refresh = newRefreshToken();
  const hash = hashToken(refresh);
  const family = familyId || hash;
  await query(
    `INSERT INTO refresh_tokens (user_id, token_hash, family_id, expires_at)
     VALUES ($1, $2, $3, NOW() + ($4 || ' days')::interval)`,
    [user.user_id, hash, family, String(env.refreshTtlDays)], client);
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

/**
 * Refresh-token rotation with family-level serialization.
 *
 * All operations (consume, reuse-detect, revoke, issue) happen inside ONE
 * transaction.  A FOR UPDATE lock on every row in the token family serializes
 * concurrent requests, eliminating the race where one request issues a
 * replacement token after another has revoked the family.
 *
 * The reuse-detection path returns a result object instead of throwing, so
 * the transaction commits the family revocation.  The 401 is thrown AFTER
 * the commit.
 */
async function refresh(rawToken) {
  const hash = hashToken(rawToken);

  const result = await withTx(async (client) => {
    // Find which family this token belongs to.
    const lookup = await query(
      'SELECT family_id FROM refresh_tokens WHERE token_hash = $1', [hash], client);
    if (!lookup.rows[0]) return { type: 'unknown' };

    const { family_id } = lookup.rows[0];

    // Lock ALL rows in the family in deterministic order — prevents deadlocks.
    await query(
      'SELECT 1 FROM refresh_tokens WHERE family_id = $1 ORDER BY token_hash FOR UPDATE', [family_id], client);

    // Re-read the specific token under the family lock.
    const token = await query(
      'SELECT user_id, revoked_at, expires_at FROM refresh_tokens WHERE token_hash = $1',
      [hash], client);
    const row = token.rows[0];

    if (row.revoked_at || row.expires_at <= new Date()) {
      // Reuse or expiry — revoke every active token in the family.
      await query(
        'UPDATE refresh_tokens SET revoked_at = NOW() WHERE family_id = $1 AND revoked_at IS NULL',
        [family_id], client);
      return { type: 'revoked' };
    }

    // Consume the presented token.
    await query(
      'UPDATE refresh_tokens SET revoked_at = NOW() WHERE token_hash = $1', [hash], client);

    // Check the user is still allowed to authenticate.
    const u = await query('SELECT * FROM users WHERE user_id = $1', [row.user_id], client);
    const user = u.rows[0];
    if (!user || user.deleted_at || user.account_status !== 'ACTIVE') {
      return { type: 'inactive' };
    }

    // Issue the replacement pair inside the same transaction.
    const pair = await issuePair(client, user, family_id);
    return { type: 'success', pair };
  });

  if (result.type === 'success') return result.pair;
  if (result.type === 'inactive') throw ApiError.unauthorized('Account is not active');
  throw ApiError.unauthorized('Invalid or expired refresh token');
}

async function logout(userId, rawToken) {
  await query(
    `UPDATE refresh_tokens SET revoked_at = NOW()
      WHERE token_hash = $1 AND user_id = $2 AND revoked_at IS NULL`,
    [hashToken(rawToken), userId]);
}

const revokeAllTokens = (client, userId) =>
  query('UPDATE refresh_tokens SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL', [userId], client);

async function logoutAll(userId) {
  return withTx(async (client) => {
    const { rowCount } = await query(
      'UPDATE refresh_tokens SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL', [userId], client);
    await query(
      'UPDATE users SET session_version = session_version + 1 WHERE user_id = $1', [userId], client);
    return { revokedCount: rowCount };
  });
}

module.exports = { login, refresh, logout, logoutAll, revokeAllTokens };
