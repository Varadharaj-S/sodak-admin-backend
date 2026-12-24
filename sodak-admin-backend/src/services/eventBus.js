const { query } = require('../config/db');

/**
 * Observer pattern (Modules B/C/I/J use the same idea): domain services publish events,
 * listeners react inside the same DB transaction so notification rows commit atomically.
 */
const listeners = new Map();

function subscribe(event, handler) {
  if (!listeners.has(event)) listeners.set(event, []);
  listeners.get(event).push(handler);
}

async function publish(event, payload) {
  for (const handler of listeners.get(event) || []) await handler(payload);
}

async function notify(client, userId, title, message, type) {
  await query(
    `INSERT INTO notifications (user_id, title, message, type, delivery_status, delivered_at)
     VALUES ($1, $2, $3, $4, 'SENT', NOW())`,
    [userId, title, message, type],
    client,
  );
}

function registerListeners() {
  subscribe('user.approved', ({ client, userId }) =>
    notify(client, userId, 'Account approved', 'Your registration was approved. You can now sign in.', 'ACCOUNT_APPROVED'));
  subscribe('user.rejected', ({ client, userId, reason }) =>
    notify(client, userId, 'Registration rejected', `Your registration was rejected: ${reason}`, 'ACCOUNT_REJECTED'));
  subscribe('access.granted', ({ client, userId, resource }) =>
    notify(client, userId, 'Access granted', `You were granted access to a restricted ${resource}.`, 'ACCESS_GRANTED'));
  subscribe('student.region_changed', ({ client, userId, regionName }) =>
    notify(client, userId, 'Region updated', regionName ? `You were placed in region ${regionName}.` : 'You were removed from your region.', 'REGION_CHANGED'));
}

module.exports = { subscribe, publish, registerListeners };
