import { hashPassword } from '../src/utils/password.js';
import { dbKind, query, withTransaction } from '../src/config/db.js';
import { env } from '../src/config/env.js';
import { randomToken } from '../src/utils/hash.js';

// ---------- reference solutions: expected outputs are computed, never typed by hand ----------
const lines = (s) => s.trim().split('\n');
const nums = (s) => s.trim().split(/\s+/).map(Number);
const solutions = {
  sum: (s) => { const [a, b] = s.trim().split(/\s+/).map(BigInt); return String(a + b); },
  parity: (s) => (BigInt(s.trim()) % 2n === 0n ? 'Even' : 'Odd'),
  reverse: (s) => [...s.trim()].reverse().join(''),
  second: (s) => String(nums(lines(s)[1]).sort((a, b) => b - a)[1]),
  primes: (s) => {
    const n = Number(s.trim()); const sieve = new Array(n + 1).fill(true); let c = 0;
    for (let i = 2; i <= n; i++) { if (sieve[i]) { c++; for (let j = i * i; j <= n; j += i) sieve[j] = false; } }
    return String(c);
  },
  twoSum: (s) => {
    const [, arr, t] = lines(s); const a = nums(arr); const target = Number(t);
    for (let i = 0; i < a.length; i++) for (let j = i + 1; j < a.length; j++) if (a[i] + a[j] === target) return `${i} ${j}`;
    return '-1 -1';
  },
  brackets: (s) => {
    const pair = { ')': '(', ']': '[', '}': '{' }; const st = [];
    for (const ch of s.trim()) { if ('([{'.includes(ch)) st.push(ch); else if (st.pop() !== pair[ch]) return 'NO'; }
    return st.length ? 'NO' : 'YES';
  },
  digitSum: (s) => String([...s.trim()].reduce((n, d) => n + Number(d), 0)),
  rotate: (s) => {
    const [head, arr] = lines(s); const [n, k] = nums(head); const a = nums(arr); const r = k % n;
    return [...a.slice(n - r), ...a.slice(0, n - r)].join(' ');
  },
  gcdAll: (s) => {
    const g = (a, b) => (b === 0 ? a : g(b, a % b));
    return String(nums(lines(s)[1]).reduce((x, y) => g(x, y)));
  },
  lis: (s) => {
    const a = nums(lines(s)[1]); const dp = a.map(() => 1);
    for (let i = 0; i < a.length; i++) for (let j = 0; j < i; j++) if (a[j] < a[i]) dp[i] = Math.max(dp[i], dp[j] + 1);
    return String(Math.max(...dp));
  },
};

let seedState = 12345;
const rnd = (n) => { seedState = (seedState * 1103515245 + 12345) % 2147483648; return seedState % n; };
const bigArray = Array.from({ length: 200 }, () => rnd(1000)).join(' ');

const problems = [
  {
    slug: 'sum-of-two-numbers', title: 'Sum of Two Numbers', difficulty: 'EASY', tags: ['Basics', 'Math'],
    companies: [['tcs', 2021]], solve: solutions.sum,
    description: 'Read two integers and print their sum.\n\n## Input format\nA single line with two integers `A` and `B` separated by a space.\n\n## Output format\nPrint one integer: the value of `A + B`.',
    constraints: '-1000000000 ≤ A, B ≤ 1000000000\nThe sum always fits in a signed 32-bit integer.',
    samples: ['3 5', '-2 10'], hidden: ['0 0', '1000000000 1000000000', '-1000000000 -1000000000', '123456 654321'],
  },
  {
    slug: 'even-or-odd', title: 'Even or Odd', difficulty: 'EASY', tags: ['Basics', 'Math'],
    companies: [['wipro', 2020]], solve: solutions.parity,
    description: 'Given an integer `N`, print `Even` if it is divisible by 2, otherwise print `Odd`.\n\n## Input format\nA single integer `N`.\n\n## Output format\nPrint `Even` or `Odd`.',
    constraints: '-1000000000 ≤ N ≤ 1000000000',
    samples: ['4', '7'], hidden: ['0', '-3', '1000000000', '999999999'],
  },
  {
    slug: 'reverse-the-string', title: 'Reverse the String', difficulty: 'EASY', tags: ['String', 'Basics'],
    companies: [['infosys', 2022]], solve: solutions.reverse,
    description: 'Print the given word in reverse order.\n\n## Input format\nA single line containing the string `S`.\n\n## Output format\nPrint `S` reversed.',
    constraints: '1 ≤ length of S ≤ 100\nS contains only lowercase letters.',
    samples: ['sodak', 'abc'], hidden: ['a', 'racecar', 'programming', 'zyxwvutsrqponmlkjihgfedcba'],
  },
  {
    slug: 'second-largest-element', title: 'Second Largest Element', difficulty: 'EASY', tags: ['Array', 'Sorting'],
    companies: [['zoho', 2022]], solve: solutions.second,
    description: 'Find the second largest number in an array of distinct integers.\n\n## Input format\n- Line 1: an integer `N`, the size of the array.\n- Line 2: `N` space separated integers.\n\n## Output format\nPrint the second largest value.',
    constraints: '2 ≤ N ≤ 1000\nAll values are distinct, -1000000 ≤ value ≤ 1000000.',
    samples: ['5\n10 20 4 45 99', '3\n-5 -1 -9'], hidden: ['2\n1 2', '6\n100 90 80 70 60 50', '7\n5 3 8 1 9 2 7', '4\n-100 0 100 50'],
  },
  {
    slug: 'count-primes', title: 'Count the Primes', difficulty: 'MEDIUM', tags: ['Math', 'Implementation'],
    companies: [['tcs', 2023], ['infosys', 2021]], solve: solutions.primes,
    description: 'Count how many prime numbers exist from 1 up to and including `N`.\n\n## Input format\nA single integer `N`.\n\n## Output format\nPrint the number of primes less than or equal to `N`.',
    constraints: '1 ≤ N ≤ 100000\nA trial division loop up to N is too slow for the largest cases. Think about a sieve.',
    samples: ['10', '30'], hidden: ['1', '2', '100', '100000'],
  },
  {
    slug: 'two-sum-indices', title: 'Two Sum (Indices)', difficulty: 'MEDIUM', tags: ['Array', 'Hash Map'],
    companies: [['amazon', 2022]], solve: solutions.twoSum,
    description: 'Given an array and a target, find the two positions whose values add up to the target.\n\nExactly one pair exists in every test.\n\n## Input format\n- Line 1: `N`, the size of the array.\n- Line 2: `N` integers.\n- Line 3: the target `T`.\n\n## Output format\nPrint the two zero-based indices `i j` with `i < j`, separated by a space.',
    constraints: '2 ≤ N ≤ 100000\n-1000000000 ≤ value, T ≤ 1000000000',
    samples: ['4\n2 7 11 15\n9', '3\n3 2 4\n6'], hidden: ['2\n3 3\n6', '5\n1 5 3 8 12\n20', '6\n-3 4 3 90 7 1\n0', '5\n10 26 30 31 47\n56'],
  },
  {
    slug: 'balanced-brackets', title: 'Balanced Brackets', difficulty: 'MEDIUM', tags: ['String', 'Stack'],
    companies: [['zoho', 2021]], solve: solutions.brackets,
    description: 'A string of brackets is balanced when every opening bracket is closed by the same kind of bracket in the correct order.\n\n## Input format\nA single line containing only the characters `(`, `)`, `[`, `]`, `{` and `}`.\n\n## Output format\nPrint `YES` if the string is balanced, otherwise print `NO`.',
    constraints: '1 ≤ length ≤ 100000',
    samples: ['([]{})', '([)]'], hidden: ['()', '(((', '{[()()]}', ']', '())('],
  },
  {
    slug: 'longest-increasing-subsequence', title: 'Longest Increasing Subsequence', difficulty: 'HARD', tags: ['Array', 'Dynamic Programming'],
    companies: [['amazon', 2023]], solve: solutions.lis,
    description: 'A subsequence keeps the original order of elements but may skip some. Find the length of the longest subsequence whose values are strictly increasing.\n\n## Input format\n- Line 1: `N`, the size of the array.\n- Line 2: `N` integers.\n\n## Output format\nPrint the length of the longest strictly increasing subsequence.',
    constraints: '1 ≤ N ≤ 1000\n0 ≤ value ≤ 1000000',
    samples: ['8\n10 9 2 5 3 7 101 18', '5\n5 4 3 2 1'], hidden: ['1\n7', '6\n1 2 3 4 5 6', '10\n0 8 4 12 2 10 6 14 1 9', `200\n${bigArray}`],
  },

  // ---- contest-only problems: PRIVATE, so they never appear in the public catalog; contests grant access ----
  {
    slug: 'contest-sum-of-digits', title: 'Sum of Digits', difficulty: 'EASY', tags: ['Math', 'Basics'], companies: [], visibility: 'PRIVATE', solve: solutions.digitSum,
    description: 'Add up the digits of a number.\n\n## Input format\nA single non-negative integer `N`.\n\n## Output format\nPrint the sum of the digits of `N`.',
    constraints: '0 ≤ N ≤ 1000000000',
    samples: ['123', '9'], hidden: ['0', '1000000000', '987654321', '55555'],
  },
  {
    slug: 'contest-rotate-array', title: 'Rotate the Array', difficulty: 'MEDIUM', tags: ['Array', 'Implementation'], companies: [], visibility: 'PRIVATE', solve: solutions.rotate,
    description: 'Rotate an array to the right by `K` positions.\n\n## Input format\n- Line 1: `N` and `K` separated by a space.\n- Line 2: `N` integers.\n\n## Output format\nPrint the rotated array, values separated by single spaces.',
    constraints: '1 ≤ N ≤ 100000\n0 ≤ K ≤ 1000000000',
    samples: ['5 2\n1 2 3 4 5', '3 0\n7 8 9'], hidden: ['4 4\n1 2 3 4', '6 10\n1 2 3 4 5 6', '1 5\n42', '7 3\n10 20 30 40 50 60 70'],
  },
  {
    slug: 'contest-gcd-of-array', title: 'GCD of an Array', difficulty: 'MEDIUM', tags: ['Math', 'Array'], companies: [], visibility: 'PRIVATE', solve: solutions.gcdAll,
    description: 'Find the greatest common divisor of every number in the array.\n\n## Input format\n- Line 1: `N`, the size of the array.\n- Line 2: `N` positive integers.\n\n## Output format\nPrint a single integer, the GCD.',
    constraints: '1 ≤ N ≤ 100000\n1 ≤ value ≤ 1000000000',
    samples: ['3\n12 18 24', '2\n7 13'], hidden: ['1\n17', '4\n100 75 50 25', '5\n1000000000 500000000 250000000 125000000 1', '3\n42 56 98'],
  },
];

const languages = [
  // ids and versions of Judge0 CE v1.13.1
  ['Python', '3.8.1', 71],
  ['JavaScript', 'Node.js 12.14.0', 63],
  ['C++', 'GCC 9.2.0', 54],
  ['C', 'GCC 9.2.0', 50],
  ['Java', 'OpenJDK 13.0.1', 62],
];
const companies = [['TCS', 'tcs'], ['Infosys', 'infosys'], ['Zoho', 'zoho'], ['Wipro', 'wipro'], ['Amazon', 'amazon']];
const tagNames = ['Basics', 'Math', 'String', 'Array', 'Sorting', 'Hash Map', 'Stack', 'Dynamic Programming', 'Implementation'];

// Always runs: the platform cannot work without roles and languages.
async function ensureBaseData() {
  for (const r of ['CANDIDATE', 'AUTHOR', 'ADMIN', 'SUPERADMIN']) await query('INSERT INTO roles (role_name) VALUES ($1) ON CONFLICT DO NOTHING', [r]);
  if (!(await query('SELECT 1 FROM languages LIMIT 1')).rowCount) {
    for (const [name, version, j0] of languages) {
      await query('INSERT INTO languages (language_name, version, judge0_language_id) VALUES ($1,$2,$3)', [name, version, j0]);
    }
  }
}

// Sample problems, tags and companies. The demo login is created only outside production.
// Several processes (API replicas, workers, scheduler) may start at the same moment. On PostgreSQL a database-wide advisory lock
// makes exactly one of them seed while the others wait, then find the data already there.
export async function seedIfEmpty() {
  if (dbKind() !== 'postgresql') return seedLocked();
  return withTransaction(async (q) => {
    await q('SET LOCAL statement_timeout = 0');
    await q('SELECT pg_advisory_xact_lock(7740011)');
    await seedLocked();
  });
}

async function seedLocked() {
  await ensureBaseData();
  if (!env.seed) return;
  if ((await query('SELECT 1 FROM problems LIMIT 1')).rowCount) return;

  const author = (await query(
    `INSERT INTO users (email, password_hash) VALUES ('author@sodak.dev', $1) RETURNING user_id`,
    [await hashPassword(randomToken(12))],
  )).rows[0].user_id;
  await query(`INSERT INTO user_roles SELECT $1, role_id FROM roles WHERE role_name IN ('AUTHOR')`, [author]);

  if (!env.isProd) {
    const demo = (await query(
      `INSERT INTO users (email, password_hash) VALUES ('demo@sodak.dev', $1) RETURNING user_id`,
      [await hashPassword('demo12345')],
    )).rows[0].user_id;
    await query('INSERT INTO candidate_profiles (user_id, first_name, last_name) VALUES ($1, $2, $3)', [demo, 'Demo', 'Candidate']);
    await query(`INSERT INTO user_roles SELECT $1, role_id FROM roles WHERE role_name = 'CANDIDATE'`, [demo]);
  }

  const langIds = (await query('SELECT language_id FROM languages ORDER BY language_id')).rows.map((r) => r.language_id);
  const tagId = {};
  for (const t of tagNames) tagId[t] = (await query('INSERT INTO tags (tag_name) VALUES ($1) RETURNING tag_id', [t])).rows[0].tag_id;
  const companyId = {};
  for (const [name, slug] of companies) companyId[slug] = (await query('INSERT INTO companies (company_name, slug) VALUES ($1,$2) RETURNING company_id', [name, slug])).rows[0].company_id;

  const problemId = {};
  for (const p of problems) {
    const id = (await query(
      `INSERT INTO problems (slug, title, description, difficulty, author_id, constraints, status, visibility)
       VALUES ($1,$2,$3,$4,$5,$6,'PUBLISHED',$7) RETURNING problem_id`,
      [p.slug, p.title, p.description, p.difficulty, author, p.constraints, p.visibility ?? 'PUBLIC'],
    )).rows[0].problem_id;
    problemId[p.slug] = id;
    for (const t of p.tags) await query('INSERT INTO problem_tags VALUES ($1,$2)', [id, tagId[t]]);
    for (const [slug, year] of p.companies) await query('INSERT INTO problem_companies (problem_id, company_id, asked_year) VALUES ($1,$2,$3)', [id, companyId[slug], year]);
    for (const l of langIds) await query('INSERT INTO problem_languages VALUES ($1,$2)', [id, l]);
    let order = 1;
    for (const input of p.samples) {
      await query('INSERT INTO testcases (problem_id, input_data, expected_output, is_sample, is_hidden, marks, execution_order) VALUES ($1,$2,$3,TRUE,FALSE,0,$4)', [id, input + '\n', p.solve(input), order++]);
    }
    for (const input of p.hidden) {
      await query('INSERT INTO testcases (problem_id, input_data, expected_output, is_sample, is_hidden, marks, execution_order) VALUES ($1,$2,$3,FALSE,TRUE,10,$4)', [id, input + '\n', p.solve(input), order++]);
    }
  }

  // ---- sample contests: one running now, one upcoming, one finished ----
  const addContest = async (name, description, reg, regEnd, start, end, status, picks) => {
    const cid = (await query(
      `INSERT INTO contests (contest_name, description, author_id, registration_start, registration_end, start_time, end_time, status, is_public)
       VALUES ($1,$2,$3, NOW() + $4::interval, NOW() + $5::interval, NOW() + $6::interval, NOW() + $7::interval, $8, TRUE) RETURNING contest_id`,
      [name, description, author, reg, regEnd, start, end, status],
    )).rows[0].contest_id;
    let order = 1;
    for (const [slug, points] of picks) await query('INSERT INTO contest_problems (contest_id, problem_id, problem_order, points) VALUES ($1,$2,$3,$4)', [cid, problemId[slug], order++, points]);
  };
  const three = [['contest-sum-of-digits', 100], ['contest-rotate-array', 150], ['contest-gcd-of-array', 250]];
  await addContest('Weekly Warm-up', 'A short live contest to get you started. Three problems, ICPC-style penalties.', '-3 days', '2 hours', '-30 minutes', '3 hours', 'RUNNING', three);
  await addContest('Sunday Sprint', 'Registration is open. The contest starts tomorrow.', '-1 day', '1 day', '1 day', '27 hours', 'SCHEDULED', three);
  await addContest('Autumn Cup', 'A finished contest. Registered candidates can still read its problems.', '-5 days', '-3 days', '-3 days', '-70 hours', 'COMPLETED', three.slice(0, 2));

  console.log(`[seed] ${problems.length} sample problems and 3 sample contests loaded.${env.isProd ? '' : ' Demo login: demo@sodak.dev / demo12345'}`);
}
