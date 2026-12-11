import type { FastifyRequest } from 'fastify';
import { AppError } from '../shared/errors.js';

declare module '@fastify/jwt' {
  interface FastifyJWT {
    payload: { sub: string };
    user: { sub: string };
  }
}

export async function requireUser(request: FastifyRequest) {
  try {
    await request.jwtVerify();
    if (
      typeof request.user.sub !== 'string' ||
      !/^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/.test(request.user.sub)
    ) {
      throw new Error('Invalid JWT subject');
    }
  } catch {
    throw new AppError(401, 'AUTHENTICATION_REQUIRED', 'A valid access token is required');
  }
}
