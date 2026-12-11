import { describe, expect, it, vi } from 'vitest';
import {
  decodeOutcome,
  eventTypes,
  isEvent,
} from '../../src/infrastructure/messaging/contracts.js';
import type { Event } from '../../src/infrastructure/messaging/contracts.js';
import { resultHandler } from '../../src/infrastructure/messaging/result-handler.js';
import { OutboxProcessor } from '../../src/infrastructure/outbox/processor.js';
import type { OutboxRepository } from '../../src/infrastructure/outbox/repository.js';
import type { ModerationRepository } from '../../src/modules/moderations/repository.js';
import { fixture, logger } from '../support.js';

const request = fixture('ModerationRequested') as Event<'ModerationRequested'>;
const completed = fixture('ModerationCompleted') as Event<'ModerationCompleted'>;
const bytes = (value: unknown) => Buffer.from(JSON.stringify(value));

describe('shared contracts', () => {
  it.each(eventTypes)('validates %s fixtures and rejects unsupported versions', (type) => {
    expect(isEvent(fixture(type), type)).toBe(true);
    expect(isEvent(fixture(type, 'invalid'), type)).toBe(false);
  });

  it('rejects invalid bytes, oversize messages and repeated labels', () => {
    expect(decodeOutcome(Buffer.alloc(32_769))).toBeUndefined();
    expect(decodeOutcome(Buffer.from([0xff]))).toBeUndefined();
    const invalid = structuredClone(completed);
    const first = invalid.payload.categories[0];
    if (!first) throw new Error('Invalid fixture');
    invalid.payload.categories[1] = first;
    expect(decodeOutcome(bytes(invalid))).toBeUndefined();
  });
});

describe('result disposition', () => {
  const delivery = (retries: unknown = 0, body = bytes(completed)) => ({
    body,
    retries,
    ack: vi.fn(),
    reject: vi.fn(),
    retry: vi.fn().mockResolvedValue(undefined),
  });

  it('acknowledges duplicates and new outcomes only after persistence finishes', async () => {
    for (const disposition of ['applied', 'terminal'] as const) {
      const received = delivery();
      const transaction = Promise.withResolvers<typeof disposition>();
      const handle = resultHandler(
        { apply: vi.fn().mockReturnValue(transaction.promise) },
        3,
        logger,
      );
      const pending = handle(received);
      expect(received.ack).not.toHaveBeenCalled();
      transaction.resolve(disposition);
      await pending;
      expect(received.ack).toHaveBeenCalledOnce();
    }
  });

  it('rejects invalid, mismatched and unknown messages', async () => {
    const apply = vi.fn<ModerationRepository['apply']>();
    const handle = resultHandler({ apply }, 3, logger);
    for (const received of [delivery('bad'), delivery(0, bytes({})), delivery(4)]) {
      await handle(received);
      expect(received.reject).toHaveBeenCalledOnce();
    }
    expect(apply).not.toHaveBeenCalled();
    for (const disposition of ['unknown', 'correlation_mismatch'] as const) {
      apply.mockResolvedValueOnce(disposition);
      const received = delivery();
      await handle(received);
      expect(received.reject).toHaveBeenCalledOnce();
      expect(received.ack).not.toHaveBeenCalled();
    }
  });

  it('schedules a confirmed retry or dead-letters after the last database failure', async () => {
    const handle = resultHandler(
      { apply: vi.fn().mockRejectedValue(new Error('db failure')) },
      2,
      logger,
    );
    const received = delivery(1);
    const confirmed = Promise.withResolvers<void>();
    received.retry.mockReturnValueOnce(confirmed.promise);
    const pending = handle(received);
    await Promise.resolve();
    expect(received.retry).toHaveBeenCalledWith(2);
    expect(received.ack).not.toHaveBeenCalled();
    confirmed.resolve();
    await pending;
    expect(received.ack).toHaveBeenCalledOnce();

    const exhausted = delivery(2);
    await handle(exhausted);
    expect(exhausted.reject).toHaveBeenCalledOnce();

    const interrupted = delivery();
    interrupted.retry.mockRejectedValueOnce(new Error('broker disconnected'));
    await expect(handle(interrupted)).rejects.toThrow('broker disconnected');
    expect(interrupted.ack).not.toHaveBeenCalled();
  });
});

describe('outbox publication', () => {
  const item = { id: request.eventId, jobId: request.jobId, payload: request, attempts: 0 };
  const config = { OUTBOX_INTERVAL_MS: 100, OUTBOX_MAX_ATTEMPTS: 2, OUTBOX_RETRY_BASE_MS: 500 };

  it('only returns a published disposition after confirmation', async () => {
    const publish = Promise.withResolvers<void>();
    const publishRequest = vi.fn().mockReturnValue(publish.promise);
    let disposition: unknown;
    const processNext = vi
      .fn<OutboxRepository['processNext']>()
      .mockImplementationOnce(async (handle) => {
        disposition = await handle(item);
        return true;
      })
      .mockResolvedValue(false);
    const processor = new OutboxProcessor(
      { processNext },
      { ready: true, publishRequest },
      config,
      logger,
    );
    const tick = processor.tick();
    expect(disposition).toBeUndefined();
    expect(publishRequest).toHaveBeenCalledWith(request);
    publish.resolve();
    await tick;
    expect(disposition).toEqual({ kind: 'published' });
  });

  it('skips disconnected brokers and classifies retry, exhaustion and invalid events', async () => {
    const producer = {
      ready: false,
      publishRequest: vi.fn().mockRejectedValue(new Error('no confirm')),
    };
    const processNext = vi.fn<OutboxRepository['processNext']>().mockResolvedValue(false);
    const processor = new OutboxProcessor({ processNext }, producer, config, logger);
    await processor.tick();
    expect(processNext).not.toHaveBeenCalled();
    producer.ready = true;
    const processed: unknown[] = [];
    processNext.mockImplementationOnce(async (handle) => {
      for (const current of [item, { ...item, attempts: 1 }, { ...item, payload: {} }]) {
        processed.push(await handle(current));
      }
      return true;
    });
    await processor.tick();
    expect(processed).toEqual([
      { kind: 'retry', delayMs: 500 },
      { kind: 'exhausted', code: 'PUBLISH_FAILED' },
      { kind: 'exhausted', code: 'INVALID_OUTBOX_EVENT' },
    ]);
  });
});
