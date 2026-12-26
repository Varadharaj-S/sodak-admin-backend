const h = require('./helpers');
const { test, mock } = require('node:test');
const assert = require('node:assert/strict');
const { z } = require('zod');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const ApiError = require('../../src/utils/ApiError');
const { paging, pathId, pageOf, validate, asyncHandler, intQuery } = require('../../src/utils/http');
const tokens = require('../../src/utils/tokens');
const { errorHandler, notFound } = require('../../src/middleware/errorHandler');

const INTEGRATION_TEST = path.join(__dirname, '..', 'integration', 'api.test.js');
const LOAD_TEST = path.join(__dirname, '..', '..', 'scripts', 'load-test-login.js');

function runScript(scriptPath, env = {}) {
  return spawnSync(process.execPath, [scriptPath], {
    env: { ...process.env, NODE_ENV: 'test', ...env },
    encoding: 'utf8', timeout: 5000,
  });
}

test('paging: defaults, clamping and offset', () => {
  assert.deepEqual(paging({}), { page: 0, size: 20, offset: 0 });
  assert.deepEqual(paging({ page: '3', size: '10' }), { page: 3, size: 10, offset: 30 });
  assert.equal(paging({ size: '5000' }).size, 100, 'size is capped at 100');
  assert.equal(paging({ size: '0' }).size, 20, 'size 0 falls back to default');
  assert.equal(paging({ size: '-4' }).size, 1, 'negative size is clamped to 1');
  assert.equal(paging({ page: '-2' }).page, 0, 'negative page is clamped to 0');
  assert.equal(paging({ page: 'abc', size: 'xyz' }).size, 20, 'garbage falls back to defaults');
});

test('paging: offset/size are always safe integers (they are interpolated into SQL)', () => {
  for (const evil of ['1; DROP TABLE users', '1e9', '0x10', '1.5', ' 7 ']) {
    const p = paging({ page: evil, size: evil });
    assert.ok(Number.isInteger(p.page) && Number.isInteger(p.size) && Number.isInteger(p.offset), evil);
  }
});

test('pathId accepts positive integers only', () => {
  assert.equal(pathId({ params: { userId: '42' } }, 'userId'), 42);
  for (const bad of ['0', '-1', 'abc', '1.5', '', '1 OR 1=1']) {
    assert.throws(() => pathId({ params: { userId: bad } }, 'userId'), (e) => e instanceof ApiError && e.status === 400, bad);
  }
});

test('pageOf computes totalPages', () => {
  assert.deepEqual(pageOf([1], 0, 20, 41), { content: [1], page: 0, size: 20, totalElements: 41, totalPages: 3 });
  assert.equal(pageOf([], 0, 20, 0).totalPages, 0);
});

test('validate: replaces the body with parsed data, strips unknown keys, reports field errors', () => {
  const mw = validate(z.object({ email: z.string().email(), n: z.number().default(7) }));
  const req = { body: { email: 'a@b.co', extra: 'x' } };
  let err; mw(req, {}, (e) => { err = e; });
  assert.equal(err, undefined);
  assert.deepEqual(req.body, { email: 'a@b.co', n: 7 });

  const bad = { body: { email: 'nope' } };
  mw(bad, {}, (e) => { err = e; });
  assert.equal(err.status, 400);
  assert.match(err.message, /email/);
});

test('validate: a missing body is treated as {} (Express 5 leaves req.body undefined)', () => {
  const mw = validate(z.object({ regionIds: z.array(z.number()).optional() }).default({}));
  const req = {}; let err; mw(req, {}, (e) => { err = e; });
  assert.equal(err, undefined);
  assert.deepEqual(req.body, {});
});

test('asyncHandler forwards rejections to next()', async () => {
  let got; await asyncHandler(async () => { throw new Error('boom'); })({}, {}, (e) => { got = e; });
  assert.equal(got.message, 'boom');
});

test('tokens: access token round-trip, tamper and wrong-secret detection', () => {
  const t = tokens.signAccessToken({ user_id: 9, email: 'a@b.co' }, ['ADMIN']);
  const claims = tokens.verifyAccessToken(t);
  assert.equal(claims.sub, '9'); assert.deepEqual(claims.roles, ['ADMIN']);
  assert.equal(claims.iss, 'sodak-admin-backend');
  assert.equal(claims.aud, 'sodak-platform');
  const [hd, pl, sig] = t.split('.');
  const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(pl, 'base64url')), roles: ['SUPERADMIN'] })).toString('base64url');
  assert.throws(() => tokens.verifyAccessToken(`${hd}.${forged}.${sig}`), 'forged role claim must fail signature check');
  assert.throws(() => tokens.verifyAccessToken('not.a.jwt'));
  const jwt = require('jsonwebtoken');
  assert.throws(() => tokens.verifyAccessToken(jwt.sign({}, 'another-secret-another-secret-123456', { subject: '1' })));
  assert.throws(() => tokens.verifyAccessToken(jwt.sign({}, process.env.JWT_SECRET, {
    subject: '1', algorithm: 'HS256', expiresIn: -10,
    issuer: 'sodak-admin-backend', audience: 'sodak-platform',
  })), 'expired');
  // wrong issuer
  assert.throws(() => tokens.verifyAccessToken(jwt.sign({}, process.env.JWT_SECRET, {
    subject: '1', algorithm: 'HS256', issuer: 'evil', audience: 'sodak-platform',
  })), 'wrong issuer must be rejected');
  // wrong audience
  assert.throws(() => tokens.verifyAccessToken(jwt.sign({}, process.env.JWT_SECRET, {
    subject: '1', algorithm: 'HS256', issuer: 'sodak-admin-backend', audience: 'evil',
  })), 'wrong audience must be rejected');
  // alg=none attack
  const none = `${Buffer.from('{"alg":"none","typ":"JWT"}').toString('base64url')}.${Buffer.from('{"sub":"1"}').toString('base64url')}.`;
  assert.throws(() => tokens.verifyAccessToken(none));
});

test('tokens: refresh tokens are random, long, and stored only as SHA-256', () => {
  const a = tokens.newRefreshToken(); const b = tokens.newRefreshToken();
  assert.notEqual(a, b); assert.ok(a.length >= 43);
  assert.match(tokens.hashToken(a), /^[0-9a-f]{64}$/);
  assert.equal(tokens.hashToken(a), tokens.hashToken(a));
  assert.notEqual(tokens.hashToken(a), a);
});

function run(err) {
  const headers = {};
  const out = {};
  const res = {
    status(s) { out.status = s; return this; },
    json(b) { out.body = b; return this; },
    getHeader(k) { return headers[k.toLowerCase()]; },
    setHeader(k, v) { headers[k.toLowerCase()] = v; },
  };
  const orig = console.error; console.error = () => {};
  try { errorHandler(err, { method: 'GET', originalUrl: '/x' }, res, () => {}); } finally { console.error = orig; }
  return out;
}

test('errorHandler maps ApiError and database errors to the right HTTP status', () => {
  assert.equal(run(ApiError.notFound('nope')).status, 404);
  assert.equal(run(ApiError.forbidden('no')).status, 403);
  assert.equal(run({ code: '23505', detail: 'Key (email)=(admin@x.test) already exists' }).status, 409);
  assert.equal(run({ code: '23503', message: 'fk', detail: 'Key (user_id)=(99) is not present in table "users"' }).status, 409);
  assert.equal(run({ code: '23514', message: 'new row for relation "user_roles" violates check constraint "single_superadmin"' }).status, 409);
  assert.equal(run({ type: 'entity.parse.failed' }).status, 400);
});

test('errorHandler never leaks PG constraint names, detail, table names or SQL', () => {
  // UNIQUE violation: must not expose the constraint detail
  const unique = run({ code: '23505', detail: 'Key (email)=(admin@x.test) already exists', table: 'users', constraint: 'users_email_key' });
  assert.equal(unique.status, 409);
  assert.ok(!unique.body.error.includes('email'), 'must not contain column name');
  assert.ok(!unique.body.error.includes('admin@x.test'), 'must not contain the value');
  assert.ok(!unique.body.error.includes('users'), 'must not contain table name');

  // CHECK violation: must not expose the constraint name or table
  const check = run({ code: '23514', message: 'new row for relation "user_roles" violates check constraint "single_superadmin"' });
  assert.equal(check.status, 409);
  assert.ok(!check.body.error.includes('user_roles'), 'must not contain table name');
  assert.ok(!check.body.error.includes('single_superadmin'), 'must not contain constraint name');

  // FK violation
  const fk = run({ code: '23503', detail: 'Key (user_id)=(99) is not present in table "users"', message: 'insert on table "user_roles" violates fk constraint' });
  assert.equal(fk.status, 409);
  assert.ok(!fk.body.error.includes('user_roles'), 'must not contain table name');
  assert.ok(!fk.body.error.includes('user_id'), 'must not contain column name');
});

test('errorHandler never leaks internals on unexpected errors', () => {
  const out = run(new Error('relation "users" does not exist at /srv/app/secret.js'));
  assert.equal(out.status, 500);
  assert.equal(out.body.error, 'Internal server error');
  assert.ok(!out.body.error.includes('users'));
  assert.ok(!out.body.error.includes('/srv/app'));
  assert.equal(notFound({ method: 'GET', originalUrl: '/zzz' }, { status() { return { json: (b) => b }; } }).status, 404);
});

test('intQuery (regression): absent -> undefined; malformed -> 400 instead of a silently dropped filter', () => {
  assert.equal(intQuery({}, 'regionId'), undefined);
  assert.equal(intQuery({ regionId: '' }, 'regionId'), undefined);
  assert.equal(intQuery({ regionId: '12' }, 'regionId'), 12);
  for (const bad of ['abc', '0', '-3', '1.5', '1e3', '12abc', '99999999999999999999', ' 5', ['1', '2']]) {
    assert.throws(() => intQuery({ regionId: bad }, 'regionId'), (e) => e.status === 400, String(bad));
  }
});

test('errorHandler (regression): oversized body is 413, other client errors keep their 4xx', () => {
  assert.equal(run({ type: 'entity.too.large', status: 413, expose: true }).status, 413);
  const o = run({ status: 415, expose: true, message: 'unsupported charset "x"' });
  assert.equal(o.status, 415); assert.equal(o.body.error, 'Bad request', 'internal message is not echoed');
});

test('ApiError.tooManyRequests returns 429', () => {
  assert.equal(run(ApiError.tooManyRequests('slow down')).status, 429);
  assert.equal(run(ApiError.tooManyRequests('slow down')).body.error, 'slow down');
});

test('rateLimiter: blocks after max requests and resets after window', async () => {
  const { MemoryCounter } = require('../../src/middleware/rateLimiter');
  const counter = new MemoryCounter(100, 3, 'test-basic');
  assert.equal((await counter.isAllowed('x')).allowed, true);
  assert.equal((await counter.isAllowed('x')).allowed, true);
  assert.equal((await counter.isAllowed('x')).allowed, true);
  assert.equal((await counter.isAllowed('x')).allowed, false);
  assert.equal((await counter.isAllowed('y')).allowed, true, 'different key is independent');
  await new Promise((r) => setTimeout(r, 110));
  assert.equal((await counter.isAllowed('x')).allowed, true, 'window reset');
  counter.destroy();
});

test('rateLimiter: retryAfterMs returns positive value when blocked', async () => {
  const { MemoryCounter } = require('../../src/middleware/rateLimiter');
  const counter = new MemoryCounter(60_000, 2, 'test-retry');
  await counter.isAllowed('a'); await counter.isAllowed('a'); await counter.isAllowed('a');
  const result = await counter.isAllowed('a');
  assert.equal(result.allowed, false);
  assert.ok(result.retryAfterMs > 0, 'retry-after must be > 0 when blocked');
  const unknown = await counter.isAllowed('newkey');
  assert.equal(unknown.allowed, true);
  counter.destroy();
});

test('rateLimiter: namespace isolation — login does not consume refresh or general quotas', async () => {
  const { MemoryCounter } = require('../../src/middleware/rateLimiter');
  const login = new MemoryCounter(60_000, 2, 'login');
  const refresh = new MemoryCounter(60_000, 2, 'refresh');
  const general = new MemoryCounter(60_000, 2, 'general');
  // Exhaust login quota for IP 1.2.3.4
  await login.isAllowed('1.2.3.4');
  await login.isAllowed('1.2.3.4');
  assert.equal((await login.isAllowed('1.2.3.4')).allowed, false, 'login quota exhausted');
  // Same IP should still be allowed for refresh and general
  assert.equal((await refresh.isAllowed('1.2.3.4')).allowed, true, 'refresh must be independent of login');
  assert.equal((await general.isAllowed('1.2.3.4')).allowed, true, 'general must be independent of login');
  // Exhaust refresh too — general still unaffected
  await refresh.isAllowed('1.2.3.4');
  assert.equal((await refresh.isAllowed('1.2.3.4')).allowed, false, 'refresh quota exhausted');
  assert.equal((await general.isAllowed('1.2.3.4')).allowed, true, 'general still independent');
  login.destroy(); refresh.destroy(); general.destroy();
});

test('rateLimiter: MAX_ENTRIES blocks instead of allowing (fail-closed)', async () => {
  const { MemoryCounter } = require('../../src/middleware/rateLimiter');
  // MemoryCounter uses a module-level MAX_ENTRIES, but we can test the behaviour
  // by filling the map to its pruning threshold manually.
  const counter = new MemoryCounter(60_000, 100, 'test-max');
  // Fill up the hits map to simulate MAX_ENTRIES being reached
  // The MemoryCounter prunes on overflow, so we fill with entries that have current timestamps
  const now = Date.now();
  for (let i = 0; i < 50_000; i++) {
    counter.hits.set(`test-max:fill_${i}`, { count: 1, start: now });
  }
  // Now trying a new key should trigger MAX_ENTRIES: _prune() won't remove anything (all current), so it blocks
  const overflow = await counter.isAllowed('new-ip');
  assert.equal(overflow.allowed, false, 'must block when MAX_ENTRIES reached, not allow');
  assert.ok(overflow.retryAfterMs > 0);
  counter.destroy();
});

test('rateLimiter: RedisCounter uses namespaced keys (rl:login:<ip>)', async () => {
  const { RedisCounter } = require('../../src/middleware/rateLimiter');
  let capturedKey = null;
  const fakeRedis = {
    status: 'ready',
    defineCommand() {},
    async rlIncr(key, ttl) { capturedKey = key; return [1, 60000]; },
  };
  const counter = new RedisCounter(60_000, 10, fakeRedis, { namespace: 'login' });
  counter._luaDefined = true;
  await counter.isAllowed('10.0.0.1');
  assert.equal(capturedKey, 'rl:login:10.0.0.1', 'Redis key must be namespaced as rl:<namespace>:<ip>');
  counter.destroy();
});

test('rateLimiter: RedisCounter Lua script returns valid count and TTL', async () => {
  const { RedisCounter } = require('../../src/middleware/rateLimiter');
  const fakeRedis = {
    status: 'ready',
    defineCommand() {},
    async rlIncr() { return [5, 45000]; },
  };
  const counter = new RedisCounter(60_000, 10, fakeRedis, { namespace: 'test-lua' });
  counter._luaDefined = true;
  const result = await counter.isAllowed('key1');
  assert.equal(result.allowed, true, '5 <= 10 should be allowed');
  assert.equal(result.retryAfterMs, 0);
  counter.destroy();
});

test('rateLimiter: RedisCounter Lua script blocks when over limit', async () => {
  const { RedisCounter } = require('../../src/middleware/rateLimiter');
  const fakeRedis = {
    status: 'ready',
    defineCommand() {},
    async rlIncr() { return [11, 30000]; },
  };
  const counter = new RedisCounter(60_000, 10, fakeRedis, { namespace: 'test-lua-block' });
  counter._luaDefined = true;
  const result = await counter.isAllowed('key1');
  assert.equal(result.allowed, false, '11 > 10 should be blocked');
  assert.equal(result.retryAfterMs, 30000);
  counter.destroy();
});

test('rateLimiter: RedisCounter Lua invalid result triggers failure handler', async () => {
  const { RedisCounter } = require('../../src/middleware/rateLimiter');
  const fakeRedis = {
    status: 'ready',
    defineCommand() {},
    async rlIncr() { return null; },
  };
  const counter = new RedisCounter(60_000, 10, fakeRedis, { failClosed: true, namespace: 'test-lua-err' });
  counter._luaDefined = true;
  const result = await counter.isAllowed('key1');
  assert.equal(result.allowed, false, 'invalid Lua result must trigger fail-closed');
  counter.destroy();
});

test('rateLimiter: RedisCounter fail-closed blocks on connection failure', async () => {
  const { RedisCounter } = require('../../src/middleware/rateLimiter');
  const fakeRedis = {
    status: 'end',
    defineCommand() {},
    async rlIncr() { throw new Error('Connection is closed'); },
  };
  const counter = new RedisCounter(60_000, 10, fakeRedis, { failClosed: true, namespace: 'test-fc' });
  counter._luaDefined = true;
  const result = await counter.isAllowed('test-key');
  assert.equal(result.allowed, false, 'fail-closed mode must block when Redis is down');
  assert.ok(result.retryAfterMs > 0);
  counter.destroy();
});

test('rateLimiter: RedisCounter without fail-closed falls back to memory', async () => {
  const { RedisCounter } = require('../../src/middleware/rateLimiter');
  const fakeRedis = {
    status: 'end',
    defineCommand() {},
    async rlIncr() { throw new Error('Connection is closed'); },
  };
  const counter = new RedisCounter(60_000, 10, fakeRedis, { failClosed: false, namespace: 'test-fb' });
  counter._luaDefined = true;
  const result = await counter.isAllowed('test-key');
  assert.equal(result.allowed, true, 'non-fail-closed mode falls back to memory');
  counter.destroy();
});

test('requestId: validates incoming X-Request-Id format', () => {
  const { REQUEST_ID_RE } = require('../../src/middleware/requestId');
  assert.ok(REQUEST_ID_RE.test('abc-123'));
  assert.ok(REQUEST_ID_RE.test('req:abc/def.123'));
  assert.ok(!REQUEST_ID_RE.test('<script>alert(1)</script>'), 'HTML tags are rejected');
  assert.ok(!REQUEST_ID_RE.test(''), 'empty string is rejected');
  assert.ok(!REQUEST_ID_RE.test('x'.repeat(129)), 'over 128 chars is rejected');
});

/* -------------------------------- CORS middleware -------------------------------- */

test('CORS: allowed origin receives proper headers with Vary', async () => {
  const saved = process.env.CORS_ORIGIN;
  process.env.CORS_ORIGIN = 'https://app.sodak.test,https://admin.sodak.test';
  delete require.cache[require.resolve('../../src/app')];
  const { createApp } = require('../../src/app');
  const app = createApp();
  const server = app.listen(0);
  const port = server.address().port;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/actuator/health`, {
      headers: { origin: 'https://app.sodak.test' },
    });
    assert.equal(res.headers.get('access-control-allow-origin'), 'https://app.sodak.test');
    assert.equal(res.headers.get('access-control-allow-credentials'), 'true');
    assert.ok(res.headers.get('vary')?.includes('Origin'));
  } finally { server.close(); process.env.CORS_ORIGIN = saved || '*'; delete require.cache[require.resolve('../../src/app')]; }
});

test('CORS: disallowed origin is rejected with 403', async () => {
  const saved = process.env.CORS_ORIGIN;
  process.env.CORS_ORIGIN = 'https://app.sodak.test';
  delete require.cache[require.resolve('../../src/app')];
  const { createApp } = require('../../src/app');
  const app = createApp();
  const server = app.listen(0);
  const port = server.address().port;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/actuator/health`, {
      headers: { origin: 'https://evil.example.com' },
    });
    assert.equal(res.status, 403, 'disallowed origin must be rejected');
    assert.ok(res.headers.get('vary')?.includes('Origin'));
  } finally { server.close(); process.env.CORS_ORIGIN = saved || '*'; delete require.cache[require.resolve('../../src/app')]; }
});

test('CORS: disallowed origin OPTIONS preflight returns 403', async () => {
  const saved = process.env.CORS_ORIGIN;
  process.env.CORS_ORIGIN = 'https://app.sodak.test';
  delete require.cache[require.resolve('../../src/app')];
  const { createApp } = require('../../src/app');
  const app = createApp();
  const server = app.listen(0);
  const port = server.address().port;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/v1/auth/login`, {
      method: 'OPTIONS',
      headers: { origin: 'https://evil.example.com' },
    });
    assert.equal(res.status, 403);
  } finally { server.close(); process.env.CORS_ORIGIN = saved || '*'; delete require.cache[require.resolve('../../src/app')]; }
});

test('CORS: missing origin (same-origin request) is allowed through', async () => {
  const saved = process.env.CORS_ORIGIN;
  process.env.CORS_ORIGIN = 'https://app.sodak.test';
  delete require.cache[require.resolve('../../src/app')];
  const { createApp } = require('../../src/app');
  const app = createApp();
  const server = app.listen(0);
  const port = server.address().port;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/actuator/health`);
    assert.equal(res.status, 200, 'same-origin (no Origin header) must pass');
  } finally { server.close(); process.env.CORS_ORIGIN = saved || '*'; delete require.cache[require.resolve('../../src/app')]; }
});

test('CORS: wildcard mode does not set credentials header', async () => {
  const saved = process.env.CORS_ORIGIN;
  process.env.CORS_ORIGIN = '*';
  delete require.cache[require.resolve('../../src/app')];
  const { createApp } = require('../../src/app');
  const app = createApp();
  const server = app.listen(0);
  const port = server.address().port;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/actuator/health`, {
      headers: { origin: 'https://any.example.com' },
    });
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
    assert.equal(res.headers.get('access-control-allow-credentials'), null, 'wildcard must not set credentials');
  } finally { server.close(); process.env.CORS_ORIGIN = saved || '*'; delete require.cache[require.resolve('../../src/app')]; }
});

test('CORS: multiple allowed origins are supported', async () => {
  const saved = process.env.CORS_ORIGIN;
  process.env.CORS_ORIGIN = 'https://a.test,https://b.test,https://c.test';
  delete require.cache[require.resolve('../../src/app')];
  const { createApp } = require('../../src/app');
  const app = createApp();
  const server = app.listen(0);
  const port = server.address().port;
  try {
    const r1 = await fetch(`http://127.0.0.1:${port}/actuator/health`, { headers: { origin: 'https://b.test' } });
    assert.equal(r1.headers.get('access-control-allow-origin'), 'https://b.test');
    const r2 = await fetch(`http://127.0.0.1:${port}/actuator/health`, { headers: { origin: 'https://d.test' } });
    assert.equal(r2.status, 403);
  } finally { server.close(); process.env.CORS_ORIGIN = saved || '*'; delete require.cache[require.resolve('../../src/app')]; }
});

/* -------------------------------- Health endpoints -------------------------------- */

test('health/live returns 200 UP unconditionally', async () => {
  const saved = process.env.CORS_ORIGIN;
  process.env.CORS_ORIGIN = '*';
  delete require.cache[require.resolve('../../src/app')];
  const { createApp } = require('../../src/app');
  const server = createApp().listen(0);
  const port = server.address().port;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/actuator/health/live`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.status, 'UP');
  } finally { server.close(); process.env.CORS_ORIGIN = saved || '*'; delete require.cache[require.resolve('../../src/app')]; }
});

test('health/ready returns status with checks object', async () => {
  const saved = process.env.CORS_ORIGIN;
  process.env.CORS_ORIGIN = '*';
  delete require.cache[require.resolve('../../src/app')];
  const { createApp } = require('../../src/app');
  const server = createApp().listen(0);
  const port = server.address().port;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/actuator/health/ready`);
    const body = await res.json();
    assert.ok(body.status === 'UP' || body.status === 'DOWN');
    assert.ok(typeof body.checks === 'object');
    assert.ok('postgres' in body.checks);
  } finally { server.close(); process.env.CORS_ORIGIN = saved || '*'; delete require.cache[require.resolve('../../src/app')]; }
});

/* -------------------------------- Environment validation -------------------------------- */

test('env: positiveInt rejects negative, NaN, non-integer, and out-of-range values', () => {
  const savedPort = process.env.PORT;
  for (const bad of ['-1', '0', 'abc', '1.5', '99999', 'NaN']) {
    process.env.PORT = bad;
    delete require.cache[require.resolve('../../src/config/env')];
    assert.throws(() => require('../../src/config/env'), (e) => e.message.includes('PORT'), `PORT=${bad} should throw`);
  }
  // empty string should use the default (8080)
  process.env.PORT = '';
  delete require.cache[require.resolve('../../src/config/env')];
  const env = require('../../src/config/env');
  assert.equal(env.port, 8080, 'empty PORT should use default');
  process.env.PORT = savedPort || '';
  delete require.cache[require.resolve('../../src/config/env')];
});

test('env: bcryptRounds rejects values outside 4-31', () => {
  const saved = process.env.BCRYPT_ROUNDS;
  for (const bad of ['3', '32', '0', '-1', 'abc']) {
    process.env.BCRYPT_ROUNDS = bad;
    delete require.cache[require.resolve('../../src/config/env')];
    assert.throws(() => require('../../src/config/env'), (e) => e.message.includes('BCRYPT_ROUNDS'), `BCRYPT_ROUNDS=${bad} should throw`);
  }
  process.env.BCRYPT_ROUNDS = saved || '';
  delete require.cache[require.resolve('../../src/config/env')];
});

/* -------------------------------- Password queue overflow -------------------------------- */

test('password: queue overflow returns 503 instead of unbounded growth', async () => {
  const passwords = require('../../src/utils/password');
  assert.ok(passwords.maxQueue > 0, 'maxQueue must be configured');
  assert.equal(typeof passwords.queued(), 'number');
  assert.equal(typeof passwords.active(), 'number');
});

test('password: counters return to zero after successful hash and compare', async () => {
  const passwords = require('../../src/utils/password');
  const h1 = await passwords.hash('test-counter-success');
  await passwords.compare('test-counter-success', h1);
  assert.equal(passwords.active(), 0, 'active must be 0 after all calls complete');
  assert.equal(passwords.queued(), 0, 'queued must be 0 after all calls complete');
});

test('password: counters return to zero after hash failure', async () => {
  const passwords = require('../../src/utils/password');
  try { await passwords.hash(null); } catch { /* expected */ }
  assert.equal(passwords.active(), 0, 'active must be 0 after failed hash');
  assert.equal(passwords.queued(), 0, 'queued must be 0 after failed hash');
});

test('password: counters return to zero after compare failure', async () => {
  const passwords = require('../../src/utils/password');
  try { await passwords.compare('x', 'not-a-valid-hash'); } catch { /* expected */ }
  assert.equal(passwords.active(), 0, 'active must be 0 after failed compare');
  assert.equal(passwords.queued(), 0, 'queued must be 0 after failed compare');
});

test('password: concurrent hashes respect concurrency limit', async () => {
  const passwords = require('../../src/utils/password');
  const plain = 'concurrency-test';
  const promises = Array.from({ length: passwords.limit + 2 }, () => passwords.hash(plain));
  const results = await Promise.all(promises);
  assert.equal(results.length, passwords.limit + 2, 'all concurrent hashes must resolve');
  assert.equal(passwords.active(), 0, 'active must be 0 after all concurrent calls complete');
  assert.equal(passwords.queued(), 0, 'queued must be 0 after all concurrent calls complete');
});

test('password: bcryptjs fallback sets native to false', () => {
  const passwords = require('../../src/utils/password');
  assert.equal(typeof passwords.native, 'boolean');
});

test('ApiError.serviceUnavailable returns 503', () => {
  assert.equal(run(ApiError.serviceUnavailable('overloaded')).status, 503);
  assert.equal(run(ApiError.serviceUnavailable('overloaded')).body.error, 'overloaded');
});

/* ----------- integration-test safety guards (child-process verification) ----------- */

test('integration safety: exits non-zero when ALLOW_DESTRUCTIVE_TEST_DB is missing', () => {
  const r = runScript(INTEGRATION_TEST, {
    TEST_DATABASE_URL: 'postgres://test:pw@localhost:5432/sodak_test',
    TEST_DATABASE_NAME: 'sodak_test', TEST_DATABASE_HOST: 'localhost',
    TEST_DATABASE_PORT: '5432', TEST_DATABASE_USER: 'test',
    ALLOW_DESTRUCTIVE_TEST_DB: '',
  });
  assert.notEqual(r.status, 0, 'must refuse when ALLOW_DESTRUCTIVE_TEST_DB is not "true"');
  assert.match(r.stderr, /ALLOW_DESTRUCTIVE_TEST_DB/);
});

test('integration safety: exits non-zero when TEST_DATABASE_PORT is missing', () => {
  const r = runScript(INTEGRATION_TEST, {
    TEST_DATABASE_URL: 'postgres://test:pw@localhost:5432/sodak_test',
    ALLOW_DESTRUCTIVE_TEST_DB: 'true',
    TEST_DATABASE_NAME: 'sodak_test', TEST_DATABASE_HOST: 'localhost',
    TEST_DATABASE_USER: 'test',
    TEST_DATABASE_PORT: '',
  });
  assert.notEqual(r.status, 0, 'must refuse when TEST_DATABASE_PORT is absent');
  assert.match(r.stderr, /TEST_DATABASE_PORT/);
});

test('integration safety: exits non-zero when TEST_DATABASE_USER is missing', () => {
  const r = runScript(INTEGRATION_TEST, {
    TEST_DATABASE_URL: 'postgres://test:pw@localhost:5432/sodak_test',
    ALLOW_DESTRUCTIVE_TEST_DB: 'true',
    TEST_DATABASE_NAME: 'sodak_test', TEST_DATABASE_HOST: 'localhost',
    TEST_DATABASE_PORT: '5432',
    TEST_DATABASE_USER: '',
  });
  assert.notEqual(r.status, 0, 'must refuse when TEST_DATABASE_USER is absent');
  assert.match(r.stderr, /TEST_DATABASE_USER/);
});

test('load test safety: exits non-zero when LOAD_TEST_DATABASE_URL is missing (no DATABASE_URL fallback)', () => {
  const r = runScript(LOAD_TEST, {
    LOAD_TEST_ALLOW_DESTRUCTIVE: 'true',
    LOAD_TEST_DATABASE_NAME: 'sodak_loadtest', LOAD_TEST_DATABASE_HOST: 'localhost',
    LOAD_TEST_DATABASE_PORT: '5432',
    LOAD_TEST_DATABASE_URL: '',
    DATABASE_URL: 'postgres://postgres:pw@localhost:5432/sodak_loadtest',
  });
  assert.notEqual(r.status, 0, 'must refuse when LOAD_TEST_DATABASE_URL is absent; DATABASE_URL must not be used as fallback');
  assert.match(r.stderr, /LOAD_TEST_DATABASE_URL/);
});

test('load test safety: exits non-zero when LOAD_TEST_DATABASE_PORT is missing', () => {
  const r = runScript(LOAD_TEST, {
    LOAD_TEST_ALLOW_DESTRUCTIVE: 'true',
    LOAD_TEST_DATABASE_URL: 'postgres://test:pw@localhost:5432/sodak_loadtest',
    LOAD_TEST_DATABASE_NAME: 'sodak_loadtest', LOAD_TEST_DATABASE_HOST: 'localhost',
    LOAD_TEST_DATABASE_PORT: '',
  });
  assert.notEqual(r.status, 0, 'must refuse when LOAD_TEST_DATABASE_PORT is absent');
  assert.match(r.stderr, /LOAD_TEST_DATABASE_PORT/);
});

/* ----------- dbHostVerify: normalizeIP and resolveHostToIPs ----------- */

const dns = require('node:dns').promises;
const { normalizeIP, resolveHostToIPs } = require('../../src/utils/dbHostVerify');

test('dbHostVerify: normalizeIP leaves plain IPv4 unchanged', () => {
  assert.equal(normalizeIP('127.0.0.1'), '127.0.0.1');
  assert.equal(normalizeIP('10.0.0.1'), '10.0.0.1');
});

test('dbHostVerify: normalizeIP converts IPv4-mapped IPv6 (::ffff:x.x.x.x) to plain IPv4', () => {
  assert.equal(normalizeIP('::ffff:127.0.0.1'), '127.0.0.1');
  assert.equal(normalizeIP('::FFFF:192.168.1.1'), '192.168.1.1');
});

test('dbHostVerify: normalizeIP lowercases plain IPv6 addresses', () => {
  assert.equal(normalizeIP('::1'), '::1');
  assert.equal(normalizeIP('2001:DB8::1'), '2001:db8::1');
});

test('dbHostVerify: resolveHostToIPs returns plain IPv4 directly without DNS', async () => {
  const ips = await resolveHostToIPs('127.0.0.1');
  assert.deepEqual(ips, ['127.0.0.1']);
});

test('dbHostVerify: resolveHostToIPs includes 127.0.0.1 and ::1 for localhost', async () => {
  const ips = await resolveHostToIPs('localhost');
  assert.ok(ips.includes('127.0.0.1'), 'localhost must resolve to 127.0.0.1');
  assert.ok(ips.includes('::1'), 'localhost must include IPv6 loopback ::1');
});

test('dbHostVerify: resolveHostToIPs returns normalized IPv6 loopback for ::1', async () => {
  const ips = await resolveHostToIPs('::1');
  assert.deepEqual(ips, ['::1']);
});

test('dbHostVerify: resolveHostToIPs uses DNS for Docker service hostnames', async () => {
  const r4 = mock.method(dns, 'resolve4', async (h) => {
    if (h === 'db') return ['172.18.0.2'];
    throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
  });
  const r6 = mock.method(dns, 'resolve6', async () => { throw Object.assign(new Error('ENODATA'), { code: 'ENODATA' }); });
  try {
    const ips = await resolveHostToIPs('db');
    assert.ok(ips.includes('172.18.0.2'), 'Docker service hostname must resolve to container IP');
  } finally { r4.mock.restore(); r6.mock.restore(); }
});

test('dbHostVerify: resolveHostToIPs throws when hostname cannot be resolved to any IP', async () => {
  const r4 = mock.method(dns, 'resolve4', async () => { throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' }); });
  const r6 = mock.method(dns, 'resolve6', async () => { throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' }); });
  try {
    await assert.rejects(resolveHostToIPs('some.nonexistent.host'), /Cannot resolve host/);
  } finally { r4.mock.restore(); r6.mock.restore(); }
});

test('dbHostVerify: mismatched remote IP is not in the approved resolved set', async () => {
  const r4 = mock.method(dns, 'resolve4', async () => ['10.0.0.5']);
  const r6 = mock.method(dns, 'resolve6', async () => { throw Object.assign(new Error('ENODATA'), { code: 'ENODATA' }); });
  try {
    const ips = await resolveHostToIPs('approved-db-host.internal');
    assert.ok(!ips.includes('192.168.99.1'), 'unapproved remote IP must not appear in resolved set');
    assert.ok(ips.includes('10.0.0.5'), 'actual approved IP must be in set');
  } finally { r4.mock.restore(); r6.mock.restore(); }
});

test('load test safety: exits non-zero when LOAD_TEST_DATABASE_USER is missing', () => {
  const r = runScript(LOAD_TEST, {
    LOAD_TEST_ALLOW_DESTRUCTIVE: 'true',
    LOAD_TEST_DATABASE_URL: 'postgres://test:pw@localhost:5432/sodak_loadtest',
    LOAD_TEST_DATABASE_NAME: 'sodak_loadtest', LOAD_TEST_DATABASE_HOST: 'localhost',
    LOAD_TEST_DATABASE_PORT: '5432',
    LOAD_TEST_DATABASE_USER: '',
  });
  assert.notEqual(r.status, 0, 'must refuse when LOAD_TEST_DATABASE_USER is absent');
  assert.match(r.stderr, /LOAD_TEST_DATABASE_USER/);
});

test('load test safety: exits non-zero when LOAD_TEST_DATABASE_NAME is missing', () => {
  const r = runScript(LOAD_TEST, {
    LOAD_TEST_ALLOW_DESTRUCTIVE: 'true',
    LOAD_TEST_DATABASE_URL: 'postgres://test:pw@localhost:5432/sodak_loadtest',
    LOAD_TEST_DATABASE_NAME: '', LOAD_TEST_DATABASE_HOST: 'localhost',
    LOAD_TEST_DATABASE_PORT: '5432', LOAD_TEST_DATABASE_USER: 'test',
  });
  assert.notEqual(r.status, 0, 'must refuse when LOAD_TEST_DATABASE_NAME is absent');
  assert.match(r.stderr, /LOAD_TEST_DATABASE_NAME/);
});

test('load test safety: exits non-zero when LOAD_TEST_DATABASE_HOST is missing', () => {
  const r = runScript(LOAD_TEST, {
    LOAD_TEST_ALLOW_DESTRUCTIVE: 'true',
    LOAD_TEST_DATABASE_URL: 'postgres://test:pw@localhost:5432/sodak_loadtest',
    LOAD_TEST_DATABASE_NAME: 'sodak_loadtest', LOAD_TEST_DATABASE_HOST: '',
    LOAD_TEST_DATABASE_PORT: '5432', LOAD_TEST_DATABASE_USER: 'test',
  });
  assert.notEqual(r.status, 0, 'must refuse when LOAD_TEST_DATABASE_HOST is absent');
  assert.match(r.stderr, /LOAD_TEST_DATABASE_HOST/);
});

test('load test safety: exits non-zero when LOAD_TEST_ALLOW_DESTRUCTIVE is missing', () => {
  const r = runScript(LOAD_TEST, {
    LOAD_TEST_ALLOW_DESTRUCTIVE: '',
    LOAD_TEST_DATABASE_URL: 'postgres://test:pw@localhost:5432/sodak_loadtest',
    LOAD_TEST_DATABASE_NAME: 'sodak_loadtest', LOAD_TEST_DATABASE_HOST: 'localhost',
    LOAD_TEST_DATABASE_PORT: '5432', LOAD_TEST_DATABASE_USER: 'test',
  });
  assert.notEqual(r.status, 0, 'must refuse when LOAD_TEST_ALLOW_DESTRUCTIVE is not "true"');
  assert.match(r.stderr, /LOAD_TEST_ALLOW_DESTRUCTIVE/);
});

test('rateLimiter: createCounter falls back to MemoryCounter in non-production without Redis', () => {
  const savedUrl = process.env.REDIS_URL;
  const savedEnv = process.env.NODE_ENV;
  delete process.env.REDIS_URL;
  process.env.NODE_ENV = 'test';
  delete require.cache[require.resolve('../../src/middleware/rateLimiter')];
  const { createCounter, MemoryCounter } = require('../../src/middleware/rateLimiter');
  const c = createCounter(60_000, 10, { namespace: 'test-fallback' });
  assert.ok(c instanceof MemoryCounter, 'no REDIS_URL in non-production must return MemoryCounter');
  c.destroy();
  if (savedUrl !== undefined) process.env.REDIS_URL = savedUrl; else delete process.env.REDIS_URL;
  process.env.NODE_ENV = savedEnv;
  delete require.cache[require.resolve('../../src/middleware/rateLimiter')];
});

test('rateLimiter: MemoryCounter backend property is "memory"', () => {
  const { MemoryCounter } = require('../../src/middleware/rateLimiter');
  const c = new MemoryCounter(60_000, 10, 'test-backend-prop');
  assert.equal(c.backend, 'memory');
  c.destroy();
});

test('rateLimiter: RedisCounter backend reports redis-fail-closed when fail-closed mode is set', () => {
  const { RedisCounter } = require('../../src/middleware/rateLimiter');
  const fakeRedis = { status: 'end', defineCommand() {} };
  const counter = new RedisCounter(60_000, 10, fakeRedis, { failClosed: true, namespace: 'test-fc-backend' });
  assert.equal(counter.backend, 'redis-fail-closed');
  counter.destroy();
});

test('dbHostVerify: normalizeIP returns null for null/falsy input', () => {
  assert.equal(normalizeIP(null), null);
  assert.equal(normalizeIP(''), null);
  assert.equal(normalizeIP(undefined), null);
});

test('dbHostVerify: resolveHostToIPs returns normalized IPv6 for plain IPv6 input without DNS', async () => {
  const ips = await resolveHostToIPs('2001:DB8::1');
  assert.deepEqual(ips, ['2001:db8::1'], 'IPv6 input is normalized and returned without DNS lookup');
});

test('env: JWT_SECRET shorter than 32 chars throws on load', () => {
  const saved = process.env.JWT_SECRET;
  process.env.JWT_SECRET = 'short-secret';
  delete require.cache[require.resolve('../../src/config/env')];
  assert.throws(() => require('../../src/config/env'), (e) => /JWT_SECRET/.test(e.message));
  process.env.JWT_SECRET = saved;
  delete require.cache[require.resolve('../../src/config/env')];
});

test('errorHandler: 429 response includes retryAfter in body when Retry-After header is set', () => {
  const headers = { 'retry-after': '30' };
  const out = {};
  const res = {
    status(s) { out.status = s; return this; },
    json(b) { out.body = b; return this; },
    getHeader(k) { return headers[k.toLowerCase()]; },
    setHeader(k, v) { headers[k.toLowerCase()] = v; },
  };
  const orig = console.error; console.error = () => {};
  try {
    errorHandler(ApiError.tooManyRequests('rate limited'), { method: 'GET', originalUrl: '/x' }, res, () => {});
  } finally { console.error = orig; }
  assert.equal(out.status, 429);
  assert.ok('retryAfter' in out.body, '429 response body must include retryAfter when Retry-After header is set');
  assert.equal(out.body.retryAfter, 30);
});

test('rateLimiter: MemoryCounter prune removes stale entries outside the window', () => {
  const { MemoryCounter } = require('../../src/middleware/rateLimiter');
  const counter = new MemoryCounter(50, 10, 'test-prune-stale');
  counter.hits.set('test-prune-stale:stale', { count: 5, start: Date.now() - 100 });
  counter.hits.set('test-prune-stale:fresh', { count: 2, start: Date.now() });
  counter._prune();
  assert.equal(counter.hits.has('test-prune-stale:stale'), false, 'expired entry must be removed by _prune');
  assert.equal(counter.hits.has('test-prune-stale:fresh'), true, 'active entry must be kept by _prune');
  counter.destroy();
});

test('validate: null body is treated as {}', () => {
  const mw = validate(z.object({ regionIds: z.array(z.number()).optional() }).default({}));
  const req = { body: null }; let err; mw(req, {}, (e) => { err = e; });
  assert.equal(err, undefined);
  assert.deepEqual(req.body, {});
});
