// Test helpers: environment + a scriptable fake for src/config/db so services can be unit tested without PostgreSQL.
process.env.NODE_ENV = 'test';
process.env.DATABASE_URL = 'postgres://unit:unit@localhost:1/unit';
process.env.JWT_SECRET = 'unit-secret-unit-secret-unit-secret-123';
process.env.BCRYPT_ROUNDS = '6'; // deliberately != any hard-coded cost so cost mismatches are detectable
process.env.SUPERADMIN_EMAIL = 'root@unit.test';
process.env.SUPERADMIN_PASSWORD = 'UnitSuperSecret#1';

const path = require('node:path');

const calls = [];            // every SQL statement issued, in order
let routes = [];             // [[regex, result | (sql, params) => result]]

const result = (rows = [], rowCount = rows.length) => ({ rows, rowCount });

async function fakeQuery(sql, params = []) {
  calls.push({ sql: sql.replace(/\s+/g, ' ').trim(), params });
  for (const [re, out] of routes) {
    if (re.test(sql)) return typeof out === 'function' ? out(sql, params) : out;
  }
  return result();
}

const fakeClient = { query: fakeQuery };
const fakeDb = {
  query: (text, params = [], client = null) => (client || fakeClient).query(text, params),
  withTx: async (fn) => fn(fakeClient),
  pool: { query: fakeQuery, end: async () => {} },
};

// install BEFORE any src module that destructures `query` from config/db is required
const dbPath = require.resolve(path.join(__dirname, '..', '..', 'src', 'config', 'db'));
require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: fakeDb };

module.exports = {
  result,
  client: fakeClient,
  calls,
  /** Replace the scripted responses. First matching regex wins. */
  script(list) { routes = list; calls.length = 0; },
  reset() { routes = []; calls.length = 0; },
  sqlLog: () => calls.map((c) => c.sql),
  usedSql: (re) => calls.some((c) => re.test(c.sql)),
};
