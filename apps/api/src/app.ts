import { randomUUID } from 'node:crypto';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import jwt from '@fastify/jwt';
import rateLimit from '@fastify/rate-limit';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import Fastify, { LogController } from 'fastify';
import type { FastifyBaseLogger } from 'fastify';
import type { Config } from './config/config.js';
import { isDatabaseUnavailable } from './infrastructure/database/database.js';
import { authRoutes } from './modules/auth/routes.js';
import type { AuthService } from './modules/auth/service.js';
import { moderationRoutes } from './modules/moderations/routes.js';
import type { ModerationService } from './modules/moderations/service.js';
import { dateSchema, objectSchema } from './plugins/http-schemas.js';
import { AppError } from './shared/errors.js';
import { apiLogger } from './shared/logger.js';

interface AppDependencies {
  auth: AuthService;
  moderations: ModerationService;
  ready: () => Promise<boolean>;
  logger?: FastifyBaseLogger;
}

const clientErrors: Record<string, [number, string, string]> = {
  FST_ERR_CTP_BODY_TOO_LARGE: [413, 'REQUEST_TOO_LARGE', 'Request body is too large'],
  FST_ERR_CTP_INVALID_MEDIA_TYPE: [415, 'UNSUPPORTED_MEDIA_TYPE', 'Expected application/json'],
  FST_ERR_CTP_EMPTY_JSON_BODY: [400, 'INVALID_REQUEST', 'A JSON request body is required'],
  FST_ERR_CTP_INVALID_JSON_BODY: [400, 'INVALID_REQUEST', 'Malformed JSON request body'],
  FST_ERR_CTP_INVALID_CONTENT_LENGTH: [400, 'INVALID_REQUEST', 'Invalid content length'],
};

export async function buildApp(config: Config, dependencies: AppDependencies) {
  const app = Fastify({
    loggerInstance: dependencies.logger ?? apiLogger(config.LOG_LEVEL),
    genReqId: () => randomUUID(),
    requestIdHeader: false,
    logController: new LogController({ disableRequestLogging: true }),
    bodyLimit: config.REQUEST_BODY_LIMIT,
    requestTimeout: 15_000,
    forceCloseConnections: 'idle',
    ajv: { customOptions: { coerceTypes: false, removeAdditional: false, useDefaults: false } },
  });

  app.removeContentTypeParser('text/plain');

  app.addHook('onRequest', (request, reply, done) => {
    reply.header('x-correlation-id', request.id);
    done();
  });
  app.addHook('onResponse', (request, reply, done) => {
    request.log.info(
      {
        correlationId: request.id,
        method: request.method,
        route: request.routeOptions.url,
        statusCode: reply.statusCode,
        durationMs: Math.round(reply.elapsedTime),
      },
      'http_response',
    );
    done();
  });
  app.setErrorHandler((error, request, reply) => {
    let sanitized = error instanceof AppError ? error : undefined;
    if (!sanitized) {
      const code = error instanceof Error && 'code' in error ? String(error.code) : '';
      const known = clientErrors[code];
      if (known) sanitized = new AppError(...known);
      else if (error instanceof Error && 'validation' in error) {
        sanitized = new AppError(400, 'INVALID_REQUEST', 'Request validation failed');
      } else if (isDatabaseUnavailable(error)) {
        sanitized = new AppError(503, 'DATABASE_UNAVAILABLE', 'Service temporarily unavailable');
      } else {
        sanitized = new AppError(500, 'INTERNAL_ERROR', 'An unexpected error occurred');
      }
    }
    if (sanitized.statusCode >= 500) {
      request.log.error({ correlationId: request.id, code: sanitized.code }, 'http_failure');
    }
    return reply.code(sanitized.statusCode).send({
      error: { code: sanitized.code, message: sanitized.message, requestId: request.id },
    });
  });
  app.setNotFoundHandler((request, reply) => {
    return reply.code(404).send({
      error: { code: 'NOT_FOUND', message: 'Route not found', requestId: request.id },
    });
  });

  await app.register(helmet);
  if (config.CORS_ORIGINS.length) await app.register(cors, { origin: config.CORS_ORIGINS });
  await app.register(rateLimit, {
    max: config.RATE_LIMIT_MAX,
    timeWindow: '1 minute',
    errorResponseBuilder: () => new AppError(429, 'RATE_LIMITED', 'Too many requests'),
  });
  await app.register(jwt, {
    secret: config.JWT_SECRET,
    sign: {
      algorithm: 'HS256',
      iss: config.JWT_ISSUER,
      aud: config.JWT_AUDIENCE,
      expiresIn: `${config.JWT_TTL_SECONDS}s`,
    },
    verify: {
      algorithms: ['HS256'],
      allowedIss: config.JWT_ISSUER,
      allowedAud: config.JWT_AUDIENCE,
      requiredClaims: ['iss', 'aud', 'sub', 'exp'],
    },
  });
  await app.register(swagger, {
    openapi: {
      openapi: '3.0.3',
      info: {
        title: 'Campus Moderator',
        version: '1.0.0',
        description:
          'Submit text for asynchronous classification and retrieve the outcome with a bearer access token.',
      },
      components: {
        securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } },
      },
    },
  });
  await app.register(swaggerUi, { routePrefix: '/docs', staticCSP: true });

  const probeSchema = objectSchema({ status: { type: 'string' }, timestamp: dateSchema });
  app.get(
    '/health',
    {
      config: { rateLimit: false },
      schema: { tags: ['Health'], summary: 'Process liveness', response: { 200: probeSchema } },
    },
    async () => ({ status: 'ok', timestamp: new Date().toISOString() }),
  );
  app.get(
    '/ready',
    {
      config: { rateLimit: false },
      schema: {
        tags: ['Health'],
        summary: 'PostgreSQL and RabbitMQ readiness',
        response: { 200: probeSchema, 503: probeSchema },
      },
    },
    async (_request, reply) => {
      const ready = await dependencies.ready().catch(() => false);
      return reply.code(ready ? 200 : 503).send({
        status: ready ? 'ready' : 'unavailable',
        timestamp: new Date().toISOString(),
      });
    },
  );

  authRoutes(app, dependencies.auth, config);
  moderationRoutes(app, dependencies.moderations);
  return app;
}
