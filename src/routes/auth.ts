import bcrypt from 'bcryptjs';
import { Router } from 'express';
import { z } from 'zod';
import { IMemoryStore } from '../db/store.js';
import { SemanticMemoryCache } from '../cache/memoryCache.js';
import { requireAuth, signAccessToken } from '../middleware/auth.js';

const RegisterSchema = z.object({
  email: z.string().email().max(120),
  password: z.string().min(8).max(128),
  name: z.string().min(2).max(80),
  bio: z.string().max(240).optional().default(''),
});

const LoginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

export function createAuthRouter(deps: {
  store: IMemoryStore;
  cache: SemanticMemoryCache;
}) {
  const api = Router();
  const { store, cache } = deps;

  api.post('/auth/register', async (req, res) => {
    const parsed = RegisterSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid registration payload', details: parsed.error.flatten() });
    }

    const { email, password, name, bio } = parsed.data;
    const existing = await store.getUserByEmail(email);
    if (existing) {
      return res.status(409).json({ error: 'An account with this email already exists', code: 'EMAIL_EXISTS' });
    }

    const passwordHash = await bcrypt.hash(password, 10);
    const user = await store.createUser({
      email,
      passwordHash,
      name,
      bio,
      avatarColor: '#15803d',
    });

    const token = signAccessToken(user);
    return res.status(201).json({ token, user });
  });

  api.post('/auth/login', async (req, res) => {
    const parsed = LoginSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid login payload', details: parsed.error.flatten() });
    }

    const { email, password } = parsed.data;
    const userRecord = await store.getUserByEmail(email);
    if (!userRecord || !userRecord.passwordHash) {
      return res.status(401).json({ error: 'Invalid email or password', code: 'INVALID_CREDENTIALS' });
    }

    const valid = await bcrypt.compare(password, userRecord.passwordHash);
    if (!valid) {
      return res.status(401).json({ error: 'Invalid email or password', code: 'INVALID_CREDENTIALS' });
    }

    const { passwordHash: _ph, ...user } = userRecord;
    const token = signAccessToken(user);
    return res.json({ token, user });
  });

  api.get('/auth/me', requireAuth, async (req, res) => {
    const user = await store.getUser(req.authUser!.sub);
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }
    return res.json({ user });
  });

  /**
   * GDPR / CCPA "Right to be Forgotten"
   * Permanently purges user profile, conversations, messages, vector memories, entities, audit logs, and Redis cache.
   */
  api.delete('/auth/me', requireAuth, async (req, res) => {
    const userId = req.authUser!.sub;
    const purged = await store.purgeUserData(userId);
    await cache.invalidateUser(userId);
    if (!purged) {
      return res.status(404).json({ error: 'User not found' });
    }
    return res.json({
      purged: true,
      userId,
      compliance: 'GDPR_ARTICLE_17_ERASURE_COMPLETE',
      timestamp: new Date().toISOString(),
    });
  });

  return api;
}
