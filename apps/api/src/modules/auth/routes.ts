import type { FastifyInstance } from 'fastify';
import type { Config } from '../../config/config.js';
import { dateSchema, errors, objectSchema, uuidSchema } from '../../plugins/http-schemas.js';
import type { AuthService } from './service.js';

interface Credentials {
  email: string;
  password: string;
}

export function authRoutes(app: FastifyInstance, service: AuthService, config: Config) {
  const rateLimit = { max: config.AUTH_RATE_LIMIT_MAX, timeWindow: '1 minute' };
  const credentials = (minLength: number) => ({
    ...objectSchema({
      email: {
        type: 'string',
        minLength: 3,
        maxLength: 254,
        pattern: '^[\\t ]*[^\\s@]+@[^\\s@.]+(?:\\.[^\\s@.]+)+[\\t ]*$',
      },
      password: { type: 'string', minLength, maxLength: 128 },
    }),
    examples: [{ email: 'student@example.com', password: 'example-password' }],
  });

  app.post<{ Body: Credentials }>(
    '/api/v1/auth/register',
    {
      config: { rateLimit },
      schema: {
        tags: ['Authentication'],
        summary: 'Register a user',
        body: credentials(12),
        response: {
          201: {
            ...objectSchema({ id: uuidSchema, email: { type: 'string' }, createdAt: dateSchema }),
            examples: [
              {
                id: '00000000-0000-4000-8000-000000000001',
                email: 'student@example.com',
                createdAt: '2026-01-01T10:00:00.000Z',
              },
            ],
          },
          ...errors(400, 409, 413, 415, 429, 500, 503),
        },
      },
    },
    async (request, reply) => {
      const user = await service.register(request.body.email, request.body.password);
      return reply.code(201).send({ ...user, createdAt: user.createdAt.toISOString() });
    },
  );

  app.post<{ Body: Credentials }>(
    '/api/v1/auth/login',
    {
      config: { rateLimit },
      schema: {
        tags: ['Authentication'],
        summary: 'Issue a bearer access token',
        body: credentials(1),
        response: {
          200: {
            ...objectSchema({
              accessToken: { type: 'string' },
              tokenType: { type: 'string', enum: ['Bearer'] },
              expiresIn: { type: 'integer' },
            }),
            examples: [{ accessToken: 'eyJ...example', tokenType: 'Bearer', expiresIn: 3600 }],
          },
          ...errors(400, 401, 413, 415, 429, 500, 503),
        },
      },
    },
    async (request) => {
      const sub = await service.authenticate(request.body.email, request.body.password);
      return {
        accessToken: app.jwt.sign({ sub }),
        tokenType: 'Bearer',
        expiresIn: config.JWT_TTL_SECONDS,
      };
    },
  );
}
