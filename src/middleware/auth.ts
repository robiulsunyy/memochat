import { NextFunction, Request, Response } from 'express';
import jwt, { SignOptions } from 'jsonwebtoken';
import { config } from '../config.js';
import { UserProfile, UserRole } from '../types/index.js';

export interface AuthPayload {
  sub: string;
  email: string;
  role: UserRole;
  name: string;
}

declare global {
  namespace Express {
    interface Request {
      authUser?: AuthPayload;
    }
  }
}

export function signAccessToken(user: Pick<UserProfile, 'id' | 'email' | 'role' | 'name'>): string {
  const payload: AuthPayload = {
    sub: user.id,
    email: user.email,
    role: user.role,
    name: user.name,
  };
  const options: SignOptions = {
    expiresIn: config.JWT_EXPIRES_IN as SignOptions['expiresIn'],
    issuer: 'memochat-api',
  };
  return jwt.sign(payload, config.JWT_SECRET, options);
}

export function verifyAccessToken(token: string): AuthPayload {
  const decoded = jwt.verify(token, config.JWT_SECRET, {
    issuer: 'memochat-api',
  }) as AuthPayload;
  if (!decoded || typeof decoded.sub !== 'string') {
    throw new Error('Invalid token payload');
  }
  return decoded;
}

export function requireAuth(req: Request, res: Response, next: NextFunction): void {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) {
    res.status(401).json({
      error: 'Authentication required',
      code: 'UNAUTHORIZED',
      hint: 'Pass Authorization: Bearer <jwt_token>',
    });
    return;
  }

  const token = header.slice(7).trim();
  try {
    req.authUser = verifyAccessToken(token);
    next();
  } catch {
    res.status(401).json({
      error: 'Invalid or expired access token',
      code: 'INVALID_TOKEN',
    });
  }
}

export function requireTenantAccess(req: Request, res: Response, next: NextFunction): void {
  if (!req.authUser) {
    res.status(401).json({ error: 'Authentication required', code: 'UNAUTHORIZED' });
    return;
  }
  const targetUserId = req.params.userId;
  if (targetUserId && targetUserId !== req.authUser.sub && req.authUser.role !== 'admin') {
    res.status(403).json({
      error: 'Forbidden: cross-tenant access denied',
      code: 'FORBIDDEN_TENANT',
    });
    return;
  }
  next();
}
