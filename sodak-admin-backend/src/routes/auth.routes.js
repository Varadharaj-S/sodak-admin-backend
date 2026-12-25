const router = require('express').Router();
const { z } = require('zod');
const { asyncHandler, validate } = require('../utils/http');
const { authenticate } = require('../middleware/auth');
const { authLimiter, refreshLimiter } = require('../middleware/rateLimiter');
const auth = require('../services/authService');

const loginSchema = z.object({ email: z.string().email(), password: z.string().min(1) });
const tokenSchema = z.object({ refreshToken: z.string().min(10) });

router.post('/login', authLimiter, validate(loginSchema), asyncHandler(async (req, res) => {
  res.json(await auth.login(req.body.email, req.body.password));
}));

router.post('/refresh', refreshLimiter, validate(tokenSchema), asyncHandler(async (req, res) => {
  res.json(await auth.refresh(req.body.refreshToken));
}));

router.post('/logout', authenticate, validate(tokenSchema), asyncHandler(async (req, res) => {
  await auth.logout(req.user.id, req.body.refreshToken);
  res.status(204).end();
}));

router.post('/logout-all', authenticate, asyncHandler(async (req, res) => {
  res.json(await auth.logoutAll(req.user.id));
}));

router.get('/me', authenticate, (req, res) => res.json(req.user));

module.exports = router;
