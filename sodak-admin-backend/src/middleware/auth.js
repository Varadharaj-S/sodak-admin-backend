const { query } = require('../config/db');
const ApiError = require('../utils/ApiError');
const { verifyAccessToken } = require('../utils/tokens');

/**
 * Module F: stateless JWT authentication.
 * The token only proves identity; account status and roles are re-read from the DB on every
 * request, so revoking an admin or disabling an account takes effect immediately (GAP-01:
 * the principal always comes from the token, never from a client-supplied user id).
 */
async function authenticate(req, _res, next) {
  try {
    const header = req.headers.authorization || '';
    if (!header.startsWith('Bearer ')) throw ApiError.unauthorized('Missing bearer token');

    let claims;
    try {
      claims = verifyAccessToken(header.slice(7));
    } catch {
      throw ApiError.unauthorized('Invalid or expired token');
    }

    const userId = Number(claims.sub);
    const { rows } = await query(
      `SELECT u.user_id, u.email, u.account_status, u.deleted_at, u.session_version,
              COALESCE(array_agg(r.role_name) FILTER (WHERE r.role_name IS NOT NULL), '{}') AS roles
         FROM users u
         LEFT JOIN user_roles ur ON ur.user_id = u.user_id
         LEFT JOIN roles r ON r.role_id = ur.role_id
        WHERE u.user_id = $1
        GROUP BY u.user_id`,
      [userId],
    );
    const u = rows[0];
    if (!u || u.deleted_at || u.account_status !== 'ACTIVE') throw ApiError.unauthorized('Account is not active');

    const tokenSv = claims.sv || 1;
    const dbSv = u.session_version || 1;
    if (tokenSv < dbSv) throw ApiError.unauthorized('Session has been revoked');

    req.user = { id: u.user_id, email: u.email, roles: u.roles };
    next();
  } catch (err) {
    next(err);
  }
}

/** URL-level role gate (first gate). Region/cohort scope is the second gate (scopeService). */
const requireAnyRole = (...roles) => (req, _res, next) =>
  req.user && req.user.roles.some((r) => roles.includes(r))
    ? next()
    : next(ApiError.forbidden('Insufficient role'));

const isSuperAdmin = (user) => user.roles.includes('SUPERADMIN');

module.exports = { authenticate, requireAnyRole, isSuperAdmin };
