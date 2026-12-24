const password_ = require('../utils/password');
const { query } = require('../config/db');
const ApiError = require('../utils/ApiError');

const normaliseEmail = (e) => e.trim().toLowerCase();

async function addRole(client, userId, roleName, assignedBy) {
  await query(
    `INSERT INTO user_roles (user_id, role_id, assigned_by)
     SELECT $1, role_id, $3 FROM roles WHERE role_name = $2`,
    [userId, roleName, assignedBy], client);
}

/** Create an ACTIVE staff account (used for the super admin bootstrap and for creating admins). */
async function createStaffAccount(client, { email, password, role, createdBy }) {
  const mail = normaliseEmail(email);
  const exists = await query('SELECT 1 FROM users WHERE email = $1', [mail], client);
  if (exists.rowCount) throw ApiError.conflict('An account with this email already exists');

  const hash = await password_.hash(password);
  const { rows } = await query(
    `INSERT INTO users (email, password_hash, account_status, approved_by, approved_at)
     VALUES ($1, $2, 'ACTIVE', $3, NOW()) RETURNING user_id, email`,
    [mail, hash, createdBy], client);
  await addRole(client, rows[0].user_id, role, createdBy);
  return rows[0];
}

module.exports = { createStaffAccount, addRole, normaliseEmail };
