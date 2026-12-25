const { Pool, types } = require('pg');
const env = require('./env');

// BIGINT (oid 20) and COUNT() come back as strings by default; ids and counts here are well inside Number range.
types.setTypeParser(20, (v) => parseInt(v, 10));

const pool = new Pool({
  connectionString: env.databaseUrl,
  max: Number(process.env.PG_POOL_MAX || 20),
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 15000,
  statement_timeout: Number(process.env.PG_STATEMENT_TIMEOUT_MS || 30000),
  idle_in_transaction_session_timeout: Number(process.env.PG_IDLE_TX_TIMEOUT_MS || 60000),
});

// An idle client can be dropped by the server (restart, network). Without a handler this 'error' event crashes the process.
pool.on('error', (err) => console.error('[pg] idle client error:', err.message));

/** Run a query on the pool, or on a transaction client when one is passed. */
const query = (text, params = [], client = null) => (client || pool).query(text, params);

/** Run fn(client) inside BEGIN/COMMIT; rolls back on any error. */
async function withTx(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

module.exports = { pool, query, withTx };
