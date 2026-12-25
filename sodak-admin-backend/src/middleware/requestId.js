const crypto = require('crypto');

const REQUEST_ID_RE = /^[a-zA-Z0-9._:/-]{1,128}$/;

function requestId(req, res, next) {
  const incoming = req.headers['x-request-id'];
  const id = incoming && REQUEST_ID_RE.test(incoming) ? incoming : crypto.randomUUID();
  req.id = id;
  res.setHeader('X-Request-Id', id);
  next();
}

module.exports = { requestId, REQUEST_ID_RE };
