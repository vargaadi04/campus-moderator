import { setTimeout as sleep } from 'node:timers/promises';
import type { Config } from '../../config/config.js';
import type { RequestPublisher } from '../messaging/broker.js';
import { eventFields, isEvent } from '../messaging/contracts.js';
import type { EventLogger } from '../messaging/contracts.js';
import type { OutboxItem, OutboxRepository, PublishDisposition } from './repository.js';

export type OutboxConfig = Pick<
  Config,
  'OUTBOX_INTERVAL_MS' | 'OUTBOX_MAX_ATTEMPTS' | 'OUTBOX_RETRY_BASE_MS'
>;
const maxBackoffMs = 60_000;
const maxBatch = 20;

export class OutboxProcessor {
  private readonly stopping = new AbortController();
  private task: Promise<void> | undefined;

  constructor(
    private readonly store: OutboxRepository,
    private readonly broker: RequestPublisher,
    private readonly config: OutboxConfig,
    private readonly logger: EventLogger,
  ) {}

  start() {
    this.task ??= this.run();
  }

  async stop() {
    this.stopping.abort();
    await this.task;
  }

  async tick() {
    for (
      let count = 0;
      count < maxBatch && this.broker.ready && !this.stopping.signal.aborted;
      count++
    ) {
      if (!(await this.store.processNext((item) => this.publish(item)))) return;
    }
  }

  private async run() {
    while (!this.stopping.signal.aborted) {
      try {
        await this.tick();
      } catch {
        this.logger.warn({ code: 'OUTBOX_TRANSACTION_FAILED' }, 'outbox_poll_failed');
      }
      try {
        await sleep(this.config.OUTBOX_INTERVAL_MS, undefined, { signal: this.stopping.signal });
      } catch (error) {
        if (!this.stopping.signal.aborted) throw error;
      }
    }
  }

  private async publish(item: OutboxItem): Promise<PublishDisposition> {
    const event = item.payload;
    const attempt = item.attempts + 1;
    if (
      !isEvent(event, 'ModerationRequested') ||
      event.eventId !== item.id ||
      event.jobId !== item.jobId
    ) {
      const code = 'INVALID_OUTBOX_EVENT';
      this.logger.error({ eventId: item.id, jobId: item.jobId, attempt, code }, 'outbox_exhausted');
      return { kind: 'exhausted', code };
    }
    const publishStartedAtMs = Date.now();
    try {
      await this.broker.publishRequest(event);
    } catch {
      const code = 'PUBLISH_FAILED';
      if (attempt >= this.config.OUTBOX_MAX_ATTEMPTS) {
        this.logger.error({ ...eventFields(event), attempt, code }, 'outbox_exhausted');
        return { kind: 'exhausted', code };
      }
      const delayMs = Math.min(this.config.OUTBOX_RETRY_BASE_MS * 2 ** (attempt - 1), maxBackoffMs);
      this.logger.warn({ ...eventFields(event), attempt, code, delayMs }, 'outbox_retry_scheduled');
      return { kind: 'retry', delayMs };
    }
    this.logger.info(
      { ...eventFields(event), attempt, publishStartedAtMs },
      'outbox_publish_confirmed',
    );
    return { kind: 'published' };
  }
}
