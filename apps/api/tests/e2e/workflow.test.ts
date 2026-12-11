import { randomUUID } from 'node:crypto';
import { connect } from 'amqplib';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { makePool } from '../../src/infrastructure/database/database.js';
import { confirmedPublisher } from '../../src/infrastructure/messaging/publisher.js';
import { deadQueueName, topology } from '../../src/infrastructure/messaging/topology.js';
import type { Event } from '../../src/infrastructure/messaging/contracts.js';
import type { Job } from '../../src/modules/moderations/types.js';
import { eventually, fixture, testConfig } from '../support.js';

const config = testConfig();
const pool = makePool(config.DATABASE_URL);
const base = process.env.TEST_API_URL ?? 'http://127.0.0.1:3000';
const model = process.env.TEST_MODEL === 'real';
const password = 'example-test-password';
const emails: string[] = [];
let token: string;
let secondToken: string;

function call(path: string, method = 'GET', body?: object, accessToken?: string) {
  return fetch(new URL(path, base), {
    method,
    headers: {
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(6000),
  });
}

async function registerAndLogin() {
  const email = `workflow-${randomUUID()}@example.com`;
  emails.push(email);
  const response = await call('/api/v1/auth/register', 'POST', { email, password });
  expect(response.status).toBe(201);
  expect(await response.json()).toMatchObject({ email });
  const loggedIn = await call('/api/v1/auth/login', 'POST', { email, password });
  expect(loggedIn.status).toBe(200);
  return ((await loggedIn.json()) as { accessToken: string }).accessToken;
}

async function submit(text: string) {
  const response = await call('/api/v1/moderations', 'POST', { text }, token);
  expect(response.status).toBe(202);
  const accepted = (await response.json()) as { id: string; status: string };
  expect(accepted.status).toBe('PENDING');
  return {
    id: accepted.id,
    correlationId: response.headers.get('x-correlation-id'),
  };
}

async function terminal(id: string) {
  return eventually(async () => {
    const response = await call(`/api/v1/moderations/${id}`, 'GET', undefined, token);
    expect(response.status).toBe(200);
    const job = (await response.json()) as Job;
    return job.status !== 'PENDING' ? job : undefined;
  }, 20_000);
}

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL || !process.env.TEST_AMQP_URL || !process.env.TEST_API_URL) {
    throw new Error(
      'Set TEST_DATABASE_URL, TEST_AMQP_URL, and TEST_API_URL for the isolated E2E stack',
    );
  }
  await eventually(async () => {
    try {
      return (await call('/ready')).ok || undefined;
    } catch {
      return undefined;
    }
  });
  token = await registerAndLogin();
  secondToken = await registerAndLogin();
});

afterAll(async () => {
  if (emails.length) await pool.query('DELETE FROM users WHERE email = ANY($1::text[])', [emails]);
  await pool.end();
});

it('submits, retrieves an owned completed result, and scopes paginated history', async () => {
  const text = 'The campus library opens at nine.';
  const { id } = await submit(text);
  const job = await terminal(id);
  expect(job).toMatchObject({
    id,
    status: 'COMPLETED',
    text,
    result: {
      model: model
        ? { name: 'unitary/toxic-bert', revision: '4d6c22e74ba2fdd26bc4f7238f50766b045a0d94' }
        : { name: 'test/fake-classifier', revision: 'test-fixture-v1' },
      decision: 'ALLOW',
    },
  });
  expect(job.result?.categories.map(({ label }) => label)).toEqual([
    'toxic',
    'severe_toxic',
    'obscene',
    'threat',
    'insult',
    'identity_hate',
  ]);
  for (const { score } of job.result?.categories ?? []) {
    expect(score).toBeGreaterThanOrEqual(0);
    expect(score).toBeLessThanOrEqual(1);
  }
  expect(job.result?.processingTimeMs).toBeGreaterThanOrEqual(0);
  expect((await call(`/api/v1/moderations/${id}`, 'GET', undefined, secondToken)).status).toBe(404);
  expect((await call('/api/v1/moderations')).status).toBe(401);
  expect((await call('/api/v1/moderations', 'POST', { text: '   ' }, token)).status).toBe(400);
  const history = await call(
    '/api/v1/moderations?limit=1&status=COMPLETED',
    'GET',
    undefined,
    token,
  );
  expect(await history.json()).toMatchObject({ items: [{ id }] });
});

it('persists permanent worker failures without exposing classifier internals', async () => {
  const { id } = await submit(model ? 'a '.repeat(511) : '__TEST_PERMANENT__');
  expect(await terminal(id)).toMatchObject({
    status: 'FAILED',
    result: null,
    failure: { code: 'TEXT_TOO_LONG', attempt: 1 },
  });
});

it.skipIf(!model)(
  'completes inference at exactly 512 tokens, including BERT special tokens',
  async () => {
    const { id } = await submit('a '.repeat(510));
    expect(await terminal(id)).toMatchObject({
      status: 'COMPLETED',
      result: { model: { name: 'unitary/toxic-bert' } },
      failure: null,
    });
  },
);
it.skipIf(model)(
  'retries temporary inference failures through the broker before recording exhaustion',
  async () => {
    const { id } = await submit('__TEST_RETRY__');
    expect(await terminal(id)).toMatchObject({
      status: 'FAILED',
      result: null,
      failure: { code: 'INFERENCE_RETRIES_EXHAUSTED', attempt: 3 },
    });
  },
);

it('acknowledges duplicates and parks invalid requests without overwriting the result', async () => {
  const { id, correlationId } = await submit('The lecture starts at noon.');
  const completed = await terminal(id);
  const connection = await connect(config.AMQP_URL);
  try {
    const channel = await connection.createConfirmChannel();
    const publish = confirmedPublisher(channel, 3000, () => {
      void connection.close();
    });
    const initial = fixture('ModerationCompleted') as Event<'ModerationCompleted'>;
    const duplicate = {
      ...initial,
      jobId: id,
      correlationId,
      payload: { ...initial.payload, decision: 'BLOCK' },
    };
    const stats = await pool.query('SELECT payload FROM outbox_events WHERE job_id = $1', [id]);
    const request = stats.rows[0]?.payload as Event<'ModerationRequested'>;
    await publish(topology.exchange, 'request', Buffer.from(JSON.stringify(request)));
    await Promise.all(
      [1, 2].map(() =>
        publish(topology.exchange, 'result', Buffer.from(JSON.stringify(duplicate))),
      ),
    );

    const invalidBody = Buffer.from('{"version":99}');
    await publish(topology.exchange, 'request', invalidBody);
    const dead = await eventually(
      async () => (await channel.get(deadQueueName('request'))) || undefined,
    );
    expect(dead.content).toEqual(invalidBody);
    channel.ack(dead);
    const result = await pool.query(
      'SELECT count(*)::integer AS count FROM moderation_results WHERE job_id = $1',
      [id],
    );
    expect(result.rows[0]?.count).toBe(1);
    expect(await terminal(id)).toEqual(completed);
  } finally {
    await connection.close();
  }
});
