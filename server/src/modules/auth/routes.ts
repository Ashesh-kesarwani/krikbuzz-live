import { Router } from 'express';
import { requireAuth } from '../../http/middleware/auth';
import { login, loginSchema, signup, signupSchema } from './service';

export const authRouter = Router();

authRouter.post('/signup', async (req, res) => {
  const input = signupSchema.parse(req.body);
  const result = await signup(input);
  res.status(201).json(result);
});

authRouter.post('/login', async (req, res) => {
  const input = loginSchema.parse(req.body);
  const result = await login(input);
  res.status(200).json(result);
});

// Convenience endpoint for the web app to restore a session and confirm the current role.
authRouter.get('/me', requireAuth, (req, res) => {
  res.status(200).json({ user: req.user });
});
