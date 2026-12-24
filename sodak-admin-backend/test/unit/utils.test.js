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
  const [hd, pl, sig] = t.split('.');
  const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(pl, 'base64url')), roles: ['SUPERADMIN'] })).toString('base64url');
  assert.throws(() => tokens.verifyAccessToken(`${hd}.${forged}.${sig}`), 'forged role claim must fail signature check');
  assert.throws(() => tokens.verifyAccessToken('not.a.jwt'));
  const jwt = require('jsonwebtoken');
  assert.throws(() => tokens.verifyAccessToken(jwt.sign({}, 'another-secret-another-secret-123456', { subject: '1' })));
  assert.throws(() => tokens.verifyAccessToken(jwt.sign({}, process.env.JWT_SECRET, { subject: '1', algorithm: 'HS256', expiresIn: -10 })), 'expired');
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
  const out = {}; const res = { status(s) { out.status = s; return this; }, json(b) { out.body = b; return this; } };
  const orig = console.error; console.error = () => {};
  try { errorHandler(err, { method: 'GET', originalUrl: '/x' }, res, () => {}); } finally { console.error = orig; }
  return out;
}

test('errorHandler maps ApiError and database errors to the right HTTP status', () => {
  assert.equal(run(ApiError.notFound('nope')).status, 404);
  assert.equal(run(ApiError.forbidden('no')).status, 403);
  assert.equal(run({ code: '23505', detail: 'Key exists' }).status, 409);
  assert.equal(run({ code: '23503', message: 'fk' }).status, 409);
  assert.equal(run({ code: '23514', message: 'Only one SUPERADMIN account may exist' }).status, 409);
  assert.equal(run({ type: 'entity.parse.failed' }).status, 400);
});

test('errorHandler never leaks internals on unexpected errors', () => {
  const out = run(new Error('relation "users" does not exist at /srv/app/secret.js'));
  assert.equal(out.status, 500);
  assert.equal(out.body.error, 'Internal server error');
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
