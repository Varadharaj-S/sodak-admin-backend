// Creates fixtures for the k6 load test: N candidates (password LoadTest#2026) and one running contest with 3 problems.
//   DATABASE_URL=postgres://... node scripts/prepare-loadtest.mjs 1000
//   add  --starts-in 120  to create a contest that has NOT started yet and starts in 120 seconds (for the synchronized profile).
// Prints the CONTEST_ID to give k6. Re-running adds a fresh contest and reuses existing users.
import { closeDb, initDb, query } from '../src/config/db.js';
import { seedIfEmpty } from '../db/seed.js';
import { hashPassword } from '../src/utils/password.js';

const n = Number(process.argv[2] || 1000);
const si = process.argv.indexOf('--starts-in');
const startsIn = si > 0 ? Number(process.argv[si + 1]) : 0;
await initDb(); await seedIfEmpty();
const hash = await hashPassword('LoadTest#2026'); // one hash for all fixture users (fixtures only, never do this for real accounts)
await query(
  `INSERT INTO users (email, password_hash) SELECT 'load' || lpad(g::text, 5, '0') || '@loadtest.dev', $1 FROM generate_series(1, $2) g ON CONFLICT DO NOTHING`, [hash, n]);
await query(`INSERT INTO candidate_profiles (user_id, first_name, last_name) SELECT user_id, 'Load', 'Tester' FROM users WHERE email LIKE 'load%@loadtest.dev' ON CONFLICT DO NOTHING`);
await query(`INSERT INTO user_roles (user_id, role_id) SELECT u.user_id, r.role_id FROM users u, roles r WHERE u.email LIKE 'load%@loadtest.dev' AND r.role_name = 'CANDIDATE' ON CONFLICT DO NOTHING`);
const author = (await query(`SELECT user_id FROM users WHERE email = 'author@sodak.dev'`)).rows[0].user_id;
const cid = (await query(
  startsIn > 0
    ? `INSERT INTO contests (contest_name, author_id, registration_start, registration_end, start_time, end_time, status)
       VALUES ('Load test contest (starts soon)', $1, NOW() - interval '1 day', NOW() + ($2 || ' seconds')::interval + interval '1 hour', NOW() + ($2 || ' seconds')::interval, NOW() + ($2 || ' seconds')::interval + interval '4 hours', 'SCHEDULED') RETURNING contest_id`
    : `INSERT INTO contests (contest_name, author_id, registration_start, registration_end, start_time, end_time, status)
       VALUES ('Load test contest', $1, NOW() - interval '1 day', NOW() + interval '3 hours', NOW() - interval '5 minutes', NOW() + interval '4 hours', 'RUNNING') RETURNING contest_id`,
  startsIn > 0 ? [author, String(startsIn)] : [author])).rows[0].contest_id;
let order = 1;
for (const [slug, pts] of [['contest-sum-of-digits', 100], ['contest-rotate-array', 150], ['contest-gcd-of-array', 250]]) {
  await query('INSERT INTO contest_problems (contest_id, problem_id, problem_order, points) SELECT $1, problem_id, $3, $4 FROM problems WHERE slug = $2', [cid, slug, order++, pts]);
}
console.log(`${n} users load00001..load${String(n).padStart(5, '0')}@loadtest.dev (password LoadTest#2026)\nCONTEST_ID=${cid}`);
await closeDb();
