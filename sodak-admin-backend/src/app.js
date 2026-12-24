const express = require('express');
const helmet = require('helmet');
const morgan = require('morgan');
const { errorHandler, notFound } = require('./middleware/errorHandler');

function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.use(helmet());
  if (process.env.NODE_ENV !== 'test') app.use(morgan('tiny'));
  app.use(express.json({ limit: '100kb' }));

  app.get('/actuator/health', (_req, res) => res.json({ status: 'UP' }));
  app.use('/api/v1/auth', require('./routes/auth.routes'));
  app.use('/api/v1/superadmin', require('./routes/superadmin.routes'));
  app.use('/api/v1/admin', require('./routes/admin.routes'));

  app.use(notFound);
  app.use(errorHandler);
  return app;
}

module.exports = { createApp };
