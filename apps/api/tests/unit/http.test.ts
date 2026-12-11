import { createHmac, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../../src/app.js';
import { AuthService } from '../../src/modules/auth/service.js';
import { ModerationService } from '../../src/modules/moderations/service.js';
import type { ModerationRepository } from '../../src/modules/moderations/repository.js';
import { developmentSecret, readConfig } from '../../src/config/config.js';
import { apiLogger } from '../../src/shared/logger.js';
import { testConfig } from '../support.js';

const userId = randomUUID();
const otherId = randomUUID();
const created = new Date('2026-01-01T10:00:00.000Z');
const config = testConfig();
let app: FastifyInstance;
const repositories = () => ({
  create: vi.fn<ModerationRepository['create']>().mockResolvedValue(created),
  apply: vi.fn<ModerationRepository['apply']>(),
  get: vi.fn<ModerationRepository['get']>(),
  history: vi.fn<ModerationRepository['history']>().mockResolvedValue([]),
});
let repository: ReturnType<typeof repositories>;
let readiness: ReturnType<typeof vi.fn<() => Promise<boolean>>>;

beforeEach(async () => {
  repository = repositories();
  readiness = vi.fn<() => Promise<boolean>>().mockResolvedValue(true);
  app = await buildApp(
    { ...config, AUTH_RATE_LIMIT_MAX: 3, CORS_ORIGINS: ['https://school.example'] },
    {
      auth: new AuthService(
        {
          create: async (email) => ({ id: userId, email, createdAt: created }),
          findCredentials: async () => ({ id: userId, passwordHash: 'hash' }),
        },
        { hash: async () => 'hash', verify: async (password) => password === 'example-password' },
      ),
      moderations: new ModerationService(repository),
      ready: readiness,
    },
  );
  await app.ready();
});

afterEach(async () => {
  await app.close();
});

const jsonHeaders = { 'content-type': 'application/json' };
const authHeaders = () => ({ authorization: `Bearer ${app.jwt.sign({ sub: userId })}` });

function signedToken(claims: Record<string, unknown>, secret = config.JWT_SECRET) {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const data = `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode({
    sub: userId,
    iss: config.JWT_ISSUER,
    aud: config.JWT_AUDIENCE,
    exp: Math.floor(Date.now() / 1000) + 60,
    ...claims,
  })}`;
  return `${data}.${createHmac('sha256', secret).update(data).digest('base64url')}`;
}

describe('HTTP authentication and input handling', () => {
  it('registers safely and issues a JWT with the configured claims and lifetime', async () => {
    const registration = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email: ' Student@EXAMPLE.com ', password: 'example-password' },
    });
    expect(registration.statusCode).toBe(201);
    expect(registration.json()).toEqual({
      id: userId,
      email: 'student@example.com',
      createdAt: created.toISOString(),
    });
    const login = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'student@example.com', password: 'example-password' },
    });
    expect(login.statusCode).toBe(200);
    const token = login.json<{ accessToken: string; expiresIn: number }>();
    expect(token.expiresIn).toBe(config.JWT_TTL_SECONDS);
    const payload = JSON.parse(
      Buffer.from(token.accessToken.split('.')[1] ?? '', 'base64url').toString('utf8'),
    );
    expect(payload).toMatchObject({
      sub: userId,
      iss: config.JWT_ISSUER,
      aud: config.JWT_AUDIENCE,
    });
    expect(payload.exp - payload.iat).toBe(config.JWT_TTL_SECONDS);
  });

  it('rejects missing, expired, wrong issuer/audience and improperly signed tokens', async () => {
    const tokens = [
      undefined,
      signedToken({ exp: 1 }),
      signedToken({ exp: undefined }),
      signedToken({ iss: 'other' }),
      signedToken({ aud: 'other' }),
      signedToken({ sub: 5 }),
      signedToken({ sub: [userId] }),
      signedToken({}, 'other-signing-key'),
    ];
    for (const token of tokens) {
      const result = await app.inject({
        method: 'GET',
        url: '/api/v1/moderations',
        headers: token ? { authorization: `Bearer ${token}` } : {},
      });
      expect(result.statusCode).toBe(401);
      expect(result.json()).toMatchObject({ error: { code: 'AUTHENTICATION_REQUIRED' } });
    }
  });

  it('enforces schema and wire limits without logging or echoing invalid content', async () => {
    const headers = authHeaders();
    for (const payload of [
      { text: 10 },
      { text: '' },
      { text: '\u0085\u00a0' },
      { text: 'a'.repeat(2001) },
      { text: 'a\u0000b' },
      { text: 'bad\ud800' },
      { text: 'valid', extra: 'private' },
    ]) {
      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/moderations',
        headers,
        payload,
      });
      expect(response.statusCode).toBe(400);
      expect(response.body).not.toContain('private');
    }
    const malformed = await app.inject({
      method: 'POST',
      url: '/api/v1/moderations',
      headers: { ...headers, ...jsonHeaders },
      payload: '{',
    });
    expect(malformed.statusCode).toBe(400);
    const oversized = await app.inject({
      method: 'POST',
      url: '/api/v1/moderations',
      headers,
      payload: { text: 'a'.repeat(33_000) },
    });
    expect(oversized.statusCode).toBe(413);
    const plainText = await app.inject({
      method: 'POST',
      url: '/api/v1/moderations',
      headers: { ...headers, 'content-type': 'text/plain' },
      payload: 'example',
    });
    expect(plainText.statusCode).toBe(415);

    expect(repository.create).not.toHaveBeenCalled();
  });

  it('accepts 2000 Unicode code points and returns a generated correlation ID and location', async () => {
    const text = '😀'.repeat(2000);
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/moderations',
      headers: { ...authHeaders(), 'x-request-id': 'unsafe-client-value' },
      payload: { text },
    });
    expect(response.statusCode).toBe(202);
    const body = response.json<{ id: string; status: string; createdAt: string }>();
    expect(body).toMatchObject({ status: 'PENDING', createdAt: created.toISOString() });
    expect(response.headers.location).toBe(`/api/v1/moderations/${body.id}`);
    expect(repository.create).toHaveBeenCalledWith(
      userId,
      expect.objectContaining({
        jobId: body.id,
        correlationId: response.headers['x-correlation-id'],
        payload: { text },
      }),
    );
  });

  it('checks resource ownership and validates history filters and cursors', async () => {
    const lookup = await app.inject({
      url: `/api/v1/moderations/${otherId}`,
      headers: authHeaders(),
    });
    expect(lookup.statusCode).toBe(404);
    expect(repository.get).toHaveBeenCalledWith(userId, otherId);
    for (const query of ['status=INVALID', 'limit=101', 'cursor=incorrect', 'limit=3&limit=5']) {
      const response = await app.inject({
        url: `/api/v1/moderations?${query}`,
        headers: authHeaders(),
      });
      expect(response.statusCode).toBe(400);
    }
    const prior = { id: otherId, createdAt: created.toISOString() };
    const cursor = Buffer.from(JSON.stringify(prior)).toString('base64url');
    const page = await app.inject({
      url: `/api/v1/moderations?limit=1&status=COMPLETED&cursor=${cursor}`,
      headers: authHeaders(),
    });
    expect(page.json()).toEqual({ items: [], nextCursor: null });
    expect(repository.history).toHaveBeenCalledWith(userId, {
      limit: 1,
      status: 'COMPLETED',
      cursor: prior,
    });
  });

  it('rate limits authentication while returning the common error envelope', async () => {
    for (let count = 0; count <= 3; count++) {
      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: { email: 'student@example.com', password: 'wrong-password' },
      });
      expect(response.statusCode).toBe(count < 3 ? 401 : 429);
      expect(response.json()).toMatchObject({
        error: { code: count < 3 ? 'INVALID_CREDENTIALS' : 'RATE_LIMITED' },
      });
    }
  });

  it('advertises documented routes and distinguishes liveness from readiness', async () => {
    readiness.mockResolvedValue(false);
    expect((await app.inject('/health')).statusCode).toBe(200);
    expect((await app.inject('/ready')).statusCode).toBe(503);
    expect((await app.inject('/docs/')).statusCode).toBe(200);
    const spec = (await app.inject('/docs/json')).json();
    expect(spec.paths['/api/v1/moderations'].post.security).toEqual([{ bearerAuth: [] }]);
    expect(spec.paths['/api/v1/moderations'].post.responses['202']).toBeDefined();
    const publicResponse = await app.inject({
      url: '/health',
      headers: { origin: 'https://school.example' },
    });
    expect(publicResponse.headers['access-control-allow-origin']).toBe('https://school.example');
    expect(publicResponse.headers['x-content-type-options']).toBe('nosniff');
  });

  it('sanitizes dependency and unexpected errors', async () => {
    repository.get.mockRejectedValueOnce(
      Object.assign(new Error('private database details'), { code: 'ECONNREFUSED' }),
    );
    repository.get.mockRejectedValueOnce(new Error('Connection terminated unexpectedly'));
    repository.get.mockRejectedValueOnce(new Error('private details'));
    for (const [status, code] of [
      [503, 'DATABASE_UNAVAILABLE'],
      [503, 'DATABASE_UNAVAILABLE'],
      [500, 'INTERNAL_ERROR'],
    ] as const) {
      const response = await app.inject({
        url: `/api/v1/moderations/${otherId}`,
        headers: authHeaders(),
      });
      expect(response.statusCode).toBe(status);
      expect(response.body).not.toContain('private');
      expect(response.json()).toMatchObject({ error: { code } });
    }
  });

  it('rejects packaged defaults in production without disclosing their values', () => {
    expect(() =>
      readConfig({
        APP_ENV: 'production',
        JWT_SECRET: developmentSecret,
        DATABASE_URL: 'postgres://campus:campus-local@postgres/db',
        AMQP_URL: 'amqp://guest:guest@mq/',
      }),
    ).toThrow(/Invalid API configuration \(JWT_SECRET, DATABASE_URL, AMQP_URL\)/);
  });
});

it('redacts sensitive values from structured logs and validates malformed connection URLs safely', () => {
  const output: string[] = [];
  apiLogger('info', { write: (line) => output.push(line) }).info(
    {
      route: '/api/v1/moderations',
      text: 'submitted private content',
      req: { headers: { authorization: 'Bearer sensitive' } },
      err: new Error('postgres://account:secret@localhost'),
      accessToken: 'signed access token',
      password: 'a secret password',
    },
    'http_response',
  );
  expect(output.join('')).toContain('/api/v1/moderations');
  for (const secret of [
    'private content',
    'Bearer sensitive',
    'account:secret',
    'signed access token',
    'secret password',
  ]) {
    expect(output.join('')).not.toContain(secret);
  }
  expect(() =>
    readConfig({
      APP_ENV: 'production',
      DATABASE_URL: 'invalid:// value with private bits',
      AMQP_URL: 'amqp://user:%zz@localhost',
      JWT_SECRET: 'example-of-a-nondevelopment-secret-key',
    }),
  ).toThrow(/Invalid API configuration \(DATABASE_URL, AMQP_URL\)/);
});
