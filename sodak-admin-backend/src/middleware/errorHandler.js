const ApiError = require('../utils/ApiError');

const PG = { UNIQUE: '23505', FK: '23503', CHECK: '23514' };

const SENSITIVE_RE = /password|token|secret|authorization|credential/gi;

function sanitizeForLog(msg) {
  if (!msg) return '';
  return msg.replace(SENSITIVE_RE, '[REDACTED]');
}

// eslint-disable-next-line no-unused-vars
function errorHandler(err, req, res, _next) {
  if (err instanceof ApiError) {
    const body = { status: err.status, error: err.message };
    if (err.status === 429 && res.getHeader('Retry-After')) body.retryAfter = Number(res.getHeader('Retry-After'));
    return res.status(err.status).json(body);
  }

  if (err && err.type === 'entity.parse.failed') return res.status(400).json({ status: 400, error: 'Malformed JSON body' });
  if (err && err.type === 'entity.too.large') return res.status(413).json({ status: 413, error: 'Request body too large' });
  if (err && err.expose && err.status >= 400 && err.status < 500) return res.status(err.status).json({ status: err.status, error: 'Bad request' });

  if (err && err.code === PG.UNIQUE) {
    console.error(`[pg] ${req.id || '-'} UNIQUE violation: ${sanitizeForLog(err.detail)}`);
    return res.status(409).json({ status: 409, error: 'A record with that value already exists' });
  }
  if (err && err.code === PG.CHECK) {
    console.error(`[pg] ${req.id || '-'} CHECK violation: ${sanitizeForLog(err.message)}`);
    return res.status(409).json({ status: 409, error: 'The operation violates a data constraint' });
  }
  if (err && err.code === PG.FK) {
    console.error(`[pg] ${req.id || '-'} FK violation: ${sanitizeForLog(err.detail)}`);
    return res.status(409).json({ status: 409, error: 'Referenced record does not exist or is still in use' });
  }

  console.error(`[error] ${req.id || '-'} ${req.method} ${req.originalUrl} ${sanitizeForLog(err && err.message)}`);
  return res.status(500).json({ status: 500, error: 'Internal server error' });
}

const notFound = (req, res) => res.status(404).json({ status: 404, error: `No route for ${req.method} ${req.originalUrl}` });

module.exports = { errorHandler, notFound };
