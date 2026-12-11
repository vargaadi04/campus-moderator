import { randomUUID } from 'node:crypto';
import { connect } from 'amqplib';
import type { ChannelModel, ConfirmChannel } from 'amqplib';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { isDatabaseUnavailable, makePool } from '../../src/infrastructure/database/database.js';
import { migrate } from '../../src/infrastructure/database/migrate.js';
import { Broker } from '../../src/infrastructure/messaging/broker.js';
import type { Event } from '../../src/infrastructure/messaging/contracts.js';
import { confirmedPublisher } from '../../src/infrastructure/messaging/publisher.js';
import { resultHandler } from '../../src/infrastructure/messaging/result-handler.js';
import {
  assertTopology,
  deadQueueName,
  queueName,
  retryKey,
  topology,
} from '../../src/infrastructure/messaging/topology.js';
import { OutboxProcessor } from '../../src/infrastructure/outbox/processor.js';
import { postgresOutbox } from '../../src/infrastructure/outbox/repository.js';
import type { ModerationRepository } from '../../src/modules/moderations/repository.js';
import { postgresModerations } from '../../src/modules/moderations/repository.js';
import { ModerationService } from '../../src/modules/moderations/service.js';
import { postgresUsers } from '../../src/modules/users/repository.js';
import { eventually, fixture, logger, testConfig } from '../support.js';

const config = testConfig();
const userEmail = `test-${randomUUID()}@example.com`;
const pool = makePool(config.DATABASE_URL);
const repository = postgresModerations(pool);
const store = postgresOutbox(pool);
const requestFixture = fixture('ModerationRequested') as Event<'ModerationRequested'>;
const completedFixture = fixture('ModerationCompleted') as Event<'ModerationCompleted'>;
const failedFixture = fixture('ModerationFailed') as Event<'ModerationFailed'>;
let userId: string;
let connection: ChannelModel;
let channel: ConfirmChannel;
let publish: ReturnType<typeof confirmedPublisher>;
let broker: Broker | undefined;

const bytes = (event: unknown) => Buffer.from(JSON.stringify(event));

function requestEvent() {
  return {
    ...requestFixture,
    jobId: randomUUID(),
    eventId: randomUUID(),
    correlationId: randomUUID(),
  };
}

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL || !process.env.TEST_AMQP_URL) {
    throw new Error('Integration tests require isolated TEST_DATABASE_URL and TEST_AMQP_URL');
  }
  await migrate(pool);
  const user = await postgresUsers(pool).create(userEmail, 'integration-test-hash');
  if (!user) throw new Error('Failed to create integration test account');
  userId = user.id;
  connection = await connect(config.AMQP_URL);
  channel = await connection.createConfirmChannel();
  await assertTopology(channel);
  publish = confirmedPublisher(channel, 3000, () => {
    throw new Error('Test publisher timed out');
  });
});

afterAll(async () => {
  await broker?.stop();
  await connection?.close();
  if (userId) await pool.query('DELETE FROM users WHERE id = $1', [userId]);
  await pool.end();
});

it('migrates safely and enforces unique users under simultaneous registration', async () => {
  const users = postgresUsers(pool);
  expect(await migrate(pool)).toEqual([]);
  const email = `test-${randomUUID()}@example.com`;
  try {
    const inserted = await Promise.all([users.create(email, 'test'), users.create(email, 'test')]);
    expect(inserted.filter(Boolean)).toHaveLength(1);
  } finally {
    await pool.query('DELETE FROM users WHERE email = $1', [email]);
  }
});

it('commits job and outbox atomically and rolls back when the second write fails', async () => {
  const event = requestEvent();
  const created = await repository.create(userId, event);
  const orphan = { ...event, jobId: randomUUID() }; // The outbox event ID conflicts with the committed row.
  await expect(repository.create(userId, orphan)).rejects.toMatchObject({ code: '23505' });
  const result = await pool.query('SELECT job_id, payload FROM outbox_events WHERE id = $1', [
    event.eventId,
  ]);
  expect(result.rows).toEqual([{ job_id: event.jobId, payload: event }]);
  await expect(repository.get(userId, orphan.jobId)).resolves.toBeUndefined();
  await expect(repository.get(randomUUID(), event.jobId)).resolves.toBeUndefined();
  expect(await repository.get(userId, event.jobId)).toMatchObject({
    createdAt: created.toISOString(),
    status: 'PENDING',
  });
});

it('pages deterministic history, including timestamp ties and status filtering', async () => {
  const jobs = [requestEvent(), requestEvent(), requestEvent()];
  for (const event of jobs) await repository.create(userId, event);
  const ids = jobs.map((event) => event.jobId);
  await pool.query(
    "UPDATE moderation_jobs SET created_at = '2030-01-01' WHERE id = ANY($1::uuid[])",
    [ids],
  );
  const service = new ModerationService(repository);
  const first = await service.history(userId, { limit: 1, status: 'PENDING' });
  expect(first.items[0]?.id).toBe(ids.toSorted().at(-1));
  const last = first.items[0];
  if (!last || !first.nextCursor) throw new Error('Expected more history');
  const second = await service.history(userId, {
    limit: 2,
    status: 'PENDING',
    cursor: {
      id: last.id,
      createdAt: last.createdAt,
    },
  });
  expect(second.items.map((item) => item.id)).toEqual(ids.toSorted().reverse().slice(1));
  expect((await service.history(userId, { limit: 2, status: 'FAILED' })).items).toHaveLength(0);
});

it('preserves one first-committed terminal outcome during concurrent duplicate and conflicting results', async () => {
  const event = requestEvent();
  await repository.create(userId, event);
  const complete = { ...completedFixture, jobId: event.jobId, correlationId: event.correlationId };
  const failed = { ...failedFixture, jobId: event.jobId, correlationId: event.correlationId };
  expect(await repository.apply({ ...complete, correlationId: randomUUID() })).toBe(
    'correlation_mismatch',
  );
  const dispositions = await Promise.all([
    repository.apply(complete),
    repository.apply(complete),
    repository.apply(complete),
  ]);
  expect(dispositions.toSorted()).toEqual(['applied', 'terminal', 'terminal']);
  expect(await repository.apply(failed)).toBe('terminal');
  expect(await repository.get(userId, event.jobId)).toMatchObject({
    status: 'COMPLETED',
    result: complete.payload,
    failure: null,
  });
  const result = await pool.query(
    'SELECT count(*)::integer AS count FROM moderation_results WHERE job_id = $1',
    [event.jobId],
  );
  expect(result.rows[0]?.count).toBe(1);
});

it('replays the same event after an interrupted outbox DB transaction and skips locked work', async () => {
  const event = requestEvent();
  // Temporarily defer earlier unprocessed rows created by this suite.
  await pool.query(
    "UPDATE outbox_events SET next_attempt_at = now() + interval '1 hour' WHERE job_id IN (SELECT id FROM moderation_jobs WHERE user_id = $1)",
    [userId],
  );
  await repository.create(userId, event);
  await expect(
    store.processNext(async (item) => {
      expect(item.id).toBe(event.eventId);
      expect(
        await store.processNext(async () => {
          throw new Error('Locked work was selected');
        }),
      ).toBe(false);
      await publish(topology.exchange, 'request', bytes(item.payload));
      throw new Error('Simulated crash after publication');
    }),
  ).rejects.toThrow('Simulated crash');
  const outbox = new OutboxProcessor(
    store,
    {
      ready: true,
      publishRequest: (message) => publish(topology.exchange, 'request', bytes(message)),
    },
    config,
    logger,
  );
  await outbox.tick();
  const record = (
    await pool.query('SELECT published_at, attempts FROM outbox_events WHERE id = $1', [
      event.eventId,
    ])
  ).rows[0];
  expect(record.published_at).toBeInstanceOf(Date);
  expect(record.attempts).toBe(1);

  for (let count = 0; count < 2; count++) {
    const received = await eventually(
      async () => (await channel.get(queueName('request'))) || undefined,
    );
    expect(JSON.parse(received.content.toString())).toEqual(event);
    channel.ack(received);
  }
  await expect(channel.get(queueName('request'))).resolves.toBe(false);
});

it('handles mandatory returns, delayed retries, and broker dead-letter routing', async () => {
  await expect(publish(topology.exchange, 'unbound', bytes(requestFixture))).rejects.toThrow(
    'unroutable',
  );
  await publish(topology.retryExchange, retryKey('request', 1), bytes(requestFixture), 1);
  await expect(channel.get(queueName('request'))).resolves.toBe(false);
  const retried = await eventually(
    async () => (await channel.get(queueName('request'))) || undefined,
    6000,
  );
  expect(retried.properties.headers?.['campus-retries']).toBe(1);
  channel.reject(retried, false);
  const parked = await eventually(
    async () => (await channel.get(deadQueueName('request'))) || undefined,
  );
  expect(parked.content).toEqual(retried.content);
  channel.ack(parked);
});

it('keeps an event replayable when its PostgreSQL connection dies after broker confirmation', async () => {
  const event = requestEvent();
  const application = `outbox-disconnect-${randomUUID()}`;
  const url = new URL(config.DATABASE_URL);
  url.searchParams.set('application_name', application);
  const interruptedPool = makePool(url.toString());
  const interruptedOutbox = postgresOutbox(interruptedPool);
  await repository.create(userId, event);

  try {
    await expect(
      interruptedOutbox.processNext(async (item) => {
        expect(item.id).toBe(event.eventId);
        await publish(topology.exchange, 'request', bytes(item.payload));
        const { rows } = await pool.query<{ terminated: boolean }>(
          `SELECT pg_terminate_backend(pid, 2000) AS terminated FROM pg_stat_activity
           WHERE application_name = $1 AND state = 'idle in transaction'`,
          [application],
        );
        expect(rows).toEqual([{ terminated: true }]);
        return { kind: 'published' };
      }),
    ).rejects.toSatisfy(isDatabaseUnavailable);
    const record = await pool.query(
      'SELECT published_at, attempts FROM outbox_events WHERE id = $1',
      [event.eventId],
    );
    expect(record.rows).toEqual([{ published_at: null, attempts: 0 }]);
    expect(await interruptedPool.query('SELECT 1')).toMatchObject({ rowCount: 1 });
    expect(
      await store.processNext(async (item) => {
        expect(item.id).toBe(event.eventId);
        await publish(topology.exchange, 'request', bytes(item.payload));
        return { kind: 'published' };
      }),
    ).toBe(true);

    for (let count = 0; count < 2; count++) {
      const delivery = await eventually(
        async () => (await channel.get(queueName('request'))) || undefined,
      );
      expect(JSON.parse(delivery.content.toString())).toEqual(event);
      channel.ack(delivery);
    }
  } finally {
    await interruptedPool.end();
  }
});

it('redelivers an outcome after commit when its acknowledgement is lost', async () => {
  const event = requestEvent();
  await repository.create(userId, event);
  const outcome = { ...completedFixture, jobId: event.jobId, correlationId: event.correlationId };
  await publish(topology.exchange, 'result', bytes(outcome));
  const consumer = await connection.createChannel();
  const incoming = await eventually(
    async () => (await consumer.get(queueName('result'))) || undefined,
  );
  const interrupted = resultHandler(
    {
      async apply(result) {
        const disposition = await repository.apply(result);
        await consumer.close();
        return disposition;
      },
    },
    1,
    logger,
  );
  await expect(
    interrupted({
      body: incoming.content,
      retries: 0,
      ack: () => consumer.ack(incoming),
      reject: vi.fn(),
      retry: vi.fn(),
    }),
  ).rejects.toThrow();
  const committed = await repository.get(userId, event.jobId);
  expect(committed?.status).toBe('COMPLETED');

  const replay = await eventually(
    async () => (await channel.get(queueName('result'))) || undefined,
  );
  expect(replay.fields.redelivered).toBe(true);
  expect(replay.content).toEqual(incoming.content);
  const retry = vi.fn();
  const reject = vi.fn();
  await resultHandler(
    repository,
    1,
    logger,
  )({
    body: replay.content,
    retries: 0,
    ack: () => channel.ack(replay),
    reject,
    retry,
  });
  expect(retry).not.toHaveBeenCalled();
  expect(reject).not.toHaveBeenCalled();
  expect(await repository.get(userId, event.jobId)).toEqual(committed);
  const stored = await pool.query('SELECT job_id FROM moderation_results WHERE job_id = $1', [
    event.jobId,
  ]);
  expect(stored.rows).toEqual([{ job_id: event.jobId }]);
});

it('consumes a persisted result after the consumer is replaced and parks unknown or malformed messages', async () => {
  const event = requestEvent();
  await repository.create(userId, event);
  const failed = { ...failedFixture, jobId: event.jobId, correlationId: event.correlationId };
  broker = new Broker(config, resultHandler(repository, 1, logger), logger);
  broker.start();
  await eventually(async () => broker?.ready || undefined);
  await broker.stop();
  await publish(topology.exchange, 'result', bytes(failed));
  expect(await repository.get(userId, event.jobId)).toMatchObject({ status: 'PENDING' });

  const apply = vi
    .fn<ModerationRepository['apply']>()
    .mockRejectedValueOnce(new Error('temporary postgres failure'))
    .mockImplementation((outcome) => repository.apply(outcome));
  broker = new Broker(config, resultHandler({ apply }, 1, logger), logger);
  broker.start();
  expect(
    await eventually(async () => {
      const job = await repository.get(userId, event.jobId);
      return job?.status === 'FAILED' ? job : undefined;
    }),
  ).toMatchObject({ failure: failed.payload, result: null });
  expect(apply).toHaveBeenCalledTimes(2);
  expect(
    await repository.apply({
      ...completedFixture,
      jobId: event.jobId,
      correlationId: event.correlationId,
    }),
  ).toBe('terminal');

  for (const payload of [bytes({ invalid: true }), bytes({ ...failed, jobId: randomUUID() })]) {
    await publish(topology.exchange, 'result', payload);
    const dead = await eventually(
      async () => (await channel.get(deadQueueName('result'))) || undefined,
    );
    expect(dead.content).toEqual(payload);
    channel.ack(dead);
  }
});

it('records delayed publication and bounded exhaustion in PostgreSQL', async () => {
  const due = requestEvent();
  await pool.query(
    "UPDATE outbox_events SET next_attempt_at = now() + interval '1 hour' WHERE job_id IN (SELECT id FROM moderation_jobs WHERE user_id = $1) AND published_at IS NULL",
    [userId],
  );
  await repository.create(userId, due);
  const publisher = {
    ready: true,
    publishRequest: vi.fn().mockRejectedValue(new Error('unroutable')),
  };
  const outbox = new OutboxProcessor(
    store,
    publisher,
    {
      OUTBOX_INTERVAL_MS: 100,
      OUTBOX_MAX_ATTEMPTS: 2,
      OUTBOX_RETRY_BASE_MS: 5000,
    },
    logger,
  );
  await outbox.tick();
  await outbox.tick();
  expect(publisher.publishRequest).toHaveBeenCalledOnce();
  const afterFirst = await pool.query(
    'SELECT attempts, published_at, exhausted_at, last_error, next_attempt_at > now() AS delayed FROM outbox_events WHERE id = $1',
    [due.eventId],
  );
  expect(afterFirst.rows[0]).toEqual({
    attempts: 1,
    published_at: null,
    exhausted_at: null,
    last_error: 'PUBLISH_FAILED',
    delayed: true,
  });
  await pool.query('UPDATE outbox_events SET next_attempt_at = now() WHERE id = $1', [due.eventId]);
  await outbox.tick();
  await outbox.tick();
  expect(publisher.publishRequest).toHaveBeenCalledTimes(2);
  const afterSecond = await pool.query(
    'SELECT attempts, published_at, exhausted_at FROM outbox_events WHERE id = $1',
    [due.eventId],
  );
  expect(afterSecond.rows[0]).toEqual({
    attempts: 2,
    published_at: null,
    exhausted_at: expect.any(Date),
  });
  expect(await repository.get(userId, due.jobId)).toMatchObject({ status: 'PENDING' });
});
