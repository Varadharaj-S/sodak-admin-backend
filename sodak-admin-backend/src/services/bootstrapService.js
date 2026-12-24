const { withTx, query } = require('../config/db');
const env = require('../config/env');
const { createStaffAccount } = require('./accountService');

/**
 * Creates THE single super admin on first start. There is deliberately no API that can grant
 * SUPERADMIN; the DB trigger trg_single_superadmin guarantees there can never be a second one.
 */
async function ensureSuperAdmin() {
  await withTx(async (client) => {
    const { rowCount } = await query(
      `SELECT 1 FROM user_roles ur JOIN roles r ON r.role_id = ur.role_id WHERE r.role_name = 'SUPERADMIN'`,
      [], client);
    if (rowCount) return;

    if (!env.superAdminEmail || env.superAdminPassword.length < 12) {
      console.warn('[bootstrap] No super admin exists. Set SUPERADMIN_EMAIL and SUPERADMIN_PASSWORD (min 12 chars) and restart.');
      return;
    }
    const acc = await createStaffAccount(client, {
      email: env.superAdminEmail, password: env.superAdminPassword, role: 'SUPERADMIN', createdBy: null,
    });
    console.log(`[bootstrap] Super admin created: ${acc.email}`);
  });
}

module.exports = { ensureSuperAdmin };
