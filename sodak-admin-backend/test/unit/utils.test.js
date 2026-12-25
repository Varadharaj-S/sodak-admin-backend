const h = require('./helpers');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { z } = require('zod');
const ApiError = require('../../src/utils/ApiError');
const { paging, pathId, pageOf, validate, asyncHandler, intQuery } = require('../../src/utils/http');
const tokens = require('../../src/utils/tokens');
const { errorHandler, notFound } = require('../../src/middleware/errorHandler');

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
  const counter = new MemoryCounter(100, 3);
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
  const counter = new MemoryCounter(60_000, 2);
  await counter.isAllowed('a'); await counter.isAllowed('a'); await counter.isAllowed('a');
  const result = await counter.isAllowed('a');
  assert.equal(result.allowed, false);
  assert.ok(result.retryAfterMs > 0, 'retry-after must be > 0 when blocked');
  const unknown = await counter.isAllowed('newkey');
  assert.equal(unknown.allowed, true);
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
