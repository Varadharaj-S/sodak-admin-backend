import { query } from '../../config/db.js';

const USER_SELECT = `
  SELECT u.user_id, u.email, u.password_hash, u.account_status, u.failed_attempts, u.locked_until,
         p.first_name, p.last_name,
         COALESCE(ARRAY(SELECT r.role_name FROM user_roles ur JOIN roles r ON r.role_id = ur.role_id
                         WHERE ur.user_id = u.user_id), '{}') AS roles
    FROM users u LEFT JOIN candidate_profiles p ON p.user_id = u.user_id`;

export const authRepository = {
  async findUserByEmail(email) {
    const { rows } = await query(`${USER_SELECT} WHERE LOWER(u.email) = LOWER($1)`, [email]);
    return rows[0];
  },
  async findUserById(userId) {
    const { rows } = await query(`${USER_SELECT} WHERE u.user_id = $1`, [userId]);
    return rows[0];
  },

  // User + profile + role in ONE statement (one round trip, atomic). A duplicate email raises 23505.
  async createCandidate({ email, passwordHash, firstName, lastName }) {
    const { rows } = await query(
      `WITH u AS (INSERT INTO users (email, password_hash, account_status) VALUES ($1, $2, 'ACTIVE') RETURNING user_id),
            p AS (INSERT INTO candidate_profiles (user_id, first_name, last_name) SELECT user_id, $3, $4 FROM u),
            r AS (INSERT INTO user_roles (user_id, role_id) SELECT u.user_id, ro.role_id FROM u, roles ro WHERE ro.role_name = 'CANDIDATE')
       SELECT user_id FROM u`,
      [email, passwordHash, firstName, lastName],
    );
    return rows[0].user_id;
  },

  async recordFailure(userId, maxFailures, lockMinutes) {
    const { rows } = await query(
      `UPDATE users SET failed_attempts = failed_attempts + 1,
              locked_until = CASE WHEN failed_attempts + 1 >= $2 THEN NOW() + make_interval(mins => $3::int) ELSE locked_until END
        WHERE user_id = $1 RETURNING failed_attempts, locked_until`,
      [userId, maxFailures, lockMinutes],
    );
    return rows[0];
  },
  async resetFailures(userId) {
    await query('UPDATE users SET failed_attempts = 0, locked_until = NULL WHERE user_id = $1 AND (failed_attempts > 0 OR locked_until IS NOT NULL)', [userId]);
  },

  async saveRefreshToken(userId, tokenHash, expiresAt) {
    await query('INSERT INTO refresh_tokens (user_id, token_hash, expires_at) VALUES ($1, $2, $3)', [userId, tokenHash, expiresAt]);
  },
  // Atomic claim: only one of several simultaneous refresh calls can succeed.
  async claimRefreshToken(tokenHash) {
    const { rows } = await query(
      `UPDATE refresh_tokens SET revoked_at = NOW()
        WHERE token_hash = $1 AND revoked_at IS NULL AND expires_at > NOW() RETURNING user_id`,
      [tokenHash],
    );
    return rows[0]?.user_id ?? null;
  },
  async findRefreshToken(tokenHash) {
    const { rows } = await query('SELECT user_id, revoked_at, expires_at FROM refresh_tokens WHERE token_hash = $1', [tokenHash]);
    return rows[0];
  },
  async revokeToken(tokenHash) {
    await query('UPDATE refresh_tokens SET revoked_at = NOW() WHERE token_hash = $1 AND revoked_at IS NULL', [tokenHash]);
  },
  async revokeAllForUser(userId) {
    await query('UPDATE refresh_tokens SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL', [userId]);
  },
};
