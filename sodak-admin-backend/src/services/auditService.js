const { query } = require('../config/db');

/**
 * Immutable security log (audit_logs). Always pass the transaction client so the audit row
 * commits or rolls back together with the change it describes.
 */
async function record(client, actorId, action, targetType, targetId, details = null) {
  await query(
    `INSERT INTO audit_logs (actor_user_id, action, target_type, target_id, details)
     VALUES ($1, $2, $3, $4, $5)`,
    [actorId, action, targetType, String(targetId), details ? JSON.stringify(details) : null],
    client,
  );
  console.log(`[audit] actor=${actorId} action=${action} target=${targetType}:${targetId}`);
}

module.exports = { record };
