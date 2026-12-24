const { z } = require('zod');
const ApiError = require('./ApiError');

/** Wrap async route handlers so rejected promises reach the error middleware. */
const asyncHandler = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

/** Validate req[part] with a zod schema and replace it with the parsed value. */
const validate = (schema, part = 'body') => (req, _res, next) => {
  const parsed = schema.safeParse(req[part] ?? {});
  if (!parsed.success) {
    const msg = parsed.error.issues.map((i) => `${i.path.join('.') || part}: ${i.message}`).join('; ');
    return next(ApiError.badRequest(msg));
  }
  Object.defineProperty(req, part, { value: parsed.data, writable: true, configurable: true });
  next();
};

/** Parse a numeric path param (e.g. :userId) or throw 400. */
function pathId(req, name) {
  const n = Number(req.params[name]);
  if (!Number.isInteger(n) || n <= 0) throw ApiError.badRequest(`${name} must be a positive integer`);
  return n;
}

/** Optional positive-integer query parameter: undefined when absent, 400 when present but malformed. */
function intQuery(query, name) {
  const raw = query[name];
  if (raw === undefined || raw === '') return undefined;
  const n = Number(raw);
  if (!/^\d+$/.test(String(raw)) || !Number.isSafeInteger(n) || n <= 0) throw ApiError.badRequest(`${name} must be a positive integer`);
  return n;
}

function paging(query) {
  const page = Math.max(0, parseInt(query.page, 10) || 0);
  const size = Math.min(100, Math.max(1, parseInt(query.size, 10) || 20));
  return { page, size, offset: page * size };
}

const pageOf = (content, page, size, total) => ({
  content, page, size, totalElements: total, totalPages: Math.ceil(total / size),
});

module.exports = { asyncHandler, validate, pathId, intQuery, paging, pageOf };
