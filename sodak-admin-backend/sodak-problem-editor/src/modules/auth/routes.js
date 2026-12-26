import { Router } from 'express';
import { z } from 'zod';
import { requireAuth } from '../../middleware/auth.js';
import { authIpLimiter, loginAccountLimiter, registerIpLimiter } from '../../middleware/limits.js';
import { validate } from '../../middleware/validate.js';
import { authService } from './service.js';

const router = Router();

const registerBody = z.object({
  email: z.string().trim().email().max(255).transform((s) => s.toLowerCase()),
  password: z.string().min(8, 'Use at least 8 characters').max(100),
  firstName: z.string().trim().min(1).max(100),
  lastName: z.string().trim().min(1).max(100),
});
const loginBody = z.object({
  email: z.string().trim().email().transform((s) => s.toLowerCase()),
  password: z.string().min(1),
});
const tokenBody = z.object({ refreshToken: z.string().min(10) });

router.post('/auth/register', registerIpLimiter, validate(registerBody), async (req, res) => {
  res.status(201).json(await authService.register(req.valid.body));
});
router.post('/auth/login', authIpLimiter, loginAccountLimiter, validate(loginBody), async (req, res) => {
  res.json(await authService.login(req.valid.body));
});
router.post('/auth/refresh', authIpLimiter, validate(tokenBody), async (req, res) => {
  res.json(await authService.refresh(req.valid.body.refreshToken));
});
router.post('/auth/logout', validate(z.object({ refreshToken: z.string().optional() })), async (req, res) => {
  await authService.logout(req.valid.body.refreshToken);
  res.status(204).end();
});
router.get('/me', requireAuth, async (req, res) => {
  res.json(await authService.me(req.user.userId));
});

export default router;
