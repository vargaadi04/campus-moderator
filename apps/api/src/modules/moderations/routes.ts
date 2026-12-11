import type { FastifyInstance } from 'fastify';
import { maxTextLength } from '../../infrastructure/messaging/contracts.js';
import { requireUser } from '../../plugins/authentication.js';
import {
  authenticated,
  dateSchema,
  errors,
  objectSchema,
  uuidSchema,
} from '../../plugins/http-schemas.js';
import { parseCursor } from './service.js';
import type { ModerationService } from './service.js';
import { statuses } from './types.js';
import type { Status } from './types.js';

const statusSchema = { type: 'string', enum: statuses };
const classificationSchema = objectSchema({
  decision: { type: 'string', enum: ['ALLOW', 'REVIEW', 'BLOCK'] },
  categories: {
    type: 'array',
    items: objectSchema({
      label: { type: 'string' },
      score: { type: 'number', minimum: 0, maximum: 1 },
    }),
  },
  model: objectSchema({ name: { type: 'string' }, revision: { type: 'string' } }),
  policyVersion: { type: 'string' },
  processingTimeMs: { type: 'integer', minimum: 0 },
  attempt: { type: 'integer', minimum: 1, maximum: 4 },
});
const nullable = (schema: Record<string, unknown>) => ({ ...schema, nullable: true });
const jobSchema = objectSchema({
  id: uuidSchema,
  status: statusSchema,
  text: { type: 'string' },
  result: nullable(classificationSchema),
  failure: nullable(objectSchema({ code: { type: 'string' }, attempt: { type: 'integer' } })),
  createdAt: dateSchema,
  completedAt: nullable(dateSchema),
});
const jobExample = {
  id: '00000000-0000-4000-8000-000000000001',
  status: 'PENDING',
  text: 'The campus library opens at nine.',
  result: null,
  failure: null,
  createdAt: '2026-01-01T10:00:00.000Z',
  completedAt: null,
};

const completedExample = {
  ...jobExample,
  status: 'COMPLETED',
  completedAt: '2026-01-01T10:00:01.000Z',
  result: {
    decision: 'ALLOW',
    categories: ['toxic', 'severe_toxic', 'obscene', 'threat', 'insult', 'identity_hate'].map(
      (label) => ({ label, score: 0.01 }),
    ),
    model: { name: 'unitary/toxic-bert', revision: '4d6c22e74ba2fdd26bc4f7238f50766b045a0d94' },
    policyVersion: 'baseline-v1',
    processingTimeMs: 42,
    attempt: 1,
  },
};

export function moderationRoutes(app: FastifyInstance, service: ModerationService) {
  const common = { tags: ['Moderations'], security: authenticated };
  app.post<{ Body: { text: string } }>(
    '/api/v1/moderations',
    {
      onRequest: requireUser,
      schema: {
        ...common,
        summary: 'Submit text for asynchronous moderation',
        body: {
          ...objectSchema({ text: { type: 'string', minLength: 1, maxLength: maxTextLength } }),
          examples: [{ text: jobExample.text }],
        },
        response: {
          202: {
            ...objectSchema({
              id: uuidSchema,
              status: { type: 'string', enum: ['PENDING'] },
              createdAt: dateSchema,
            }),
            examples: [
              { id: jobExample.id, status: jobExample.status, createdAt: jobExample.createdAt },
            ],
          },
          ...errors(400, 401, 413, 415, 429, 500, 503),
        },
      },
    },
    async (request, reply) => {
      const job = await service.submit(request.user.sub, request.body.text, request.id);
      request.log.info({ jobId: job.id, correlationId: request.id }, 'moderation_submitted');
      return reply.header('location', `/api/v1/moderations/${job.id}`).code(202).send(job);
    },
  );

  app.get<{ Params: { id: string } }>(
    '/api/v1/moderations/:id',
    {
      onRequest: requireUser,
      schema: {
        ...common,
        summary: 'Retrieve an owned moderation job',
        params: objectSchema({ id: uuidSchema }),
        response: {
          200: { ...jobSchema, examples: [completedExample, jobExample] },
          ...errors(400, 401, 404, 429, 500, 503),
        },
      },
    },
    async (request) => service.get(request.user.sub, request.params.id),
  );

  app.get<{ Querystring: { limit?: string; status?: Status; cursor?: string } }>(
    '/api/v1/moderations',
    {
      onRequest: requireUser,
      schema: {
        ...common,
        summary: 'List owned jobs in reverse creation order',
        querystring: objectSchema(
          {
            limit: {
              type: 'string',
              pattern: '^(?:[1-9]|[1-9][0-9]|100)$',
              description: 'Page size, defaults to 20',
            },
            status: statusSchema,
            cursor: { type: 'string', pattern: '^[A-Za-z0-9_-]+$', maxLength: 160 },
          },
          [],
        ),
        response: {
          200: {
            ...objectSchema({
              items: { type: 'array', items: jobSchema },
              nextCursor: nullable({ type: 'string' }),
            }),
            examples: [{ items: [jobExample], nextCursor: null }],
          },
          ...errors(400, 401, 429, 500, 503),
        },
      },
    },
    async (request) => {
      const { limit, cursor, status } = request.query;
      return service.history(request.user.sub, {
        limit: limit ? Number(limit) : 20,
        ...(cursor ? { cursor: parseCursor(cursor) } : {}),
        ...(status ? { status } : {}),
      });
    },
  );
}
