import type { ModerationRepository } from '../../modules/moderations/repository.js';
import { decodeOutcome, eventFields } from './contracts.js';
import type { EventLogger } from './contracts.js';

export interface ResultDelivery {
  body: Buffer;
  retries: unknown;
  ack(): void;
  reject(): void;
  retry(count: number): Promise<void>;
}

export function resultHandler(
  repository: Pick<ModerationRepository, 'apply'>,
  retryLimit: number,
  logger: EventLogger,
) {
  return async (delivery: ResultDelivery) => {
    const event = decodeOutcome(delivery.body);
    const retries = delivery.retries === undefined ? 0 : delivery.retries;
    if (
      !event ||
      typeof retries !== 'number' ||
      !Number.isInteger(retries) ||
      retries < 0 ||
      retries > 3
    ) {
      logger.warn({ code: 'INVALID_RESULT_MESSAGE' }, 'result_dead_lettered');
      delivery.reject();
      return;
    }
    const fields = { ...eventFields(event), attempt: retries + 1 };
    let disposition;
    try {
      disposition = await repository.apply(event);
    } catch {
      if (retries < retryLimit) {
        await delivery.retry(retries + 1);
        delivery.ack();
        logger.warn({ ...fields, code: 'RESULT_PERSISTENCE_FAILED' }, 'result_retry_scheduled');
      } else {
        delivery.reject();
        logger.error({ ...fields, code: 'RESULT_PERSISTENCE_EXHAUSTED' }, 'result_dead_lettered');
      }
      return;
    }

    if (disposition === 'unknown' || disposition === 'correlation_mismatch') {
      delivery.reject();
      logger.warn({ ...fields, code: disposition }, 'result_dead_lettered');
      return;
    }
    delivery.ack();
    logger.info(
      event.type === 'ModerationCompleted'
        ? {
            ...fields,
            disposition,
            type: event.type,
            processingTimeMs: event.payload.processingTimeMs,
          }
        : { ...fields, disposition, type: event.type, code: event.payload.code },
      'result_handled',
    );
  };
}
