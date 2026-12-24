const ApiError = require('../utils/ApiError');

// Postgres error codes we translate into friendly HTTP errors
const PG = { UNIQUE: '23505', FK: '23503', CHECK: '23514' };

// eslint-disable-next-line no-unused-vars
function errorHandler(err, req, res, _next) {
  if (err instanceof ApiError) return res.status(err.status).json({ status: err.status, error: err.message });

  if (err && err.type === 'entity.parse.failed') return res.status(400).json({ status: 400, error: 'Malformed JSON body' });
  if (err && err.type === 'entity.too.large') return res.status(413).json({ status: 413, error: 'Request body too large' });
  if (err && err.expose && err.status >= 400 && err.status < 500) return res.status(err.status).json({ status: err.status, error: 'Bad request' });

  if (err && err.code === PG.UNIQUE) return res.status(409).json({ status: 409, error: err.detail || err.message });
  if (err && err.code === PG.CHECK)  return res.status(409).json({ status: 409, error: err.message });
  if (err && err.code === PG.FK)     return res.status(409).json({ status: 409, error: 'Referenced record does not exist or is still in use' });

  console.error(`[error] ${req.method} ${req.originalUrl}`, err);
  return res.status(500).json({ status: 500, error: 'Internal server error' });
}

const notFound = (req, res) => res.status(404).json({ status: 404, error: `No route for ${req.method} ${req.originalUrl}` });

module.exports = { errorHandler, notFound };
