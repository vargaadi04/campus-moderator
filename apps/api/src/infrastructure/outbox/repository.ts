import type { Pool } from 'pg';
import { transaction } from '../database/database.js';

export interface OutboxItem {
  id: string;
  jobId: string;
  payload: unknown;
  attempts: number;
}

export type PublishDisposition =
  | { kind: 'published' }
  | { kind: 'retry'; delayMs: number }
  | { kind: 'exhausted'; code: 'PUBLISH_FAILED' | 'INVALID_OUTBOX_EVENT' };

export interface OutboxRepository {
  processNext(handle: (item: OutboxItem) => Promise<PublishDisposition>): Promise<boolean>;
}

export function postgresOutbox(pool: Pool): OutboxRepository {
  return {
    processNext(handle) {
      return transaction(pool, async (client) => {
        const { rows } = await client.query<OutboxItem>(
          `SELECT id, job_id AS "jobId", payload, attempts FROM outbox_events
           WHERE published_at IS NULL AND exhausted_at IS NULL AND next_attempt_at <= now()
           ORDER BY next_attempt_at, created_at, id LIMIT 1 FOR UPDATE SKIP LOCKED`,
        );
        const item = rows[0];
        if (!item) return false;
        const outcome = await handle(item);
        switch (outcome.kind) {
          case 'published':
            await client.query(
              'UPDATE outbox_events SET attempts = attempts + 1, published_at = clock_timestamp(), last_error = NULL WHERE id = $1',
              [item.id],
            );
            break;
          case 'retry':
            await client.query(
              `UPDATE outbox_events SET attempts = attempts + 1, last_error = 'PUBLISH_FAILED',
               next_attempt_at = clock_timestamp() + $2 * interval '1 millisecond' WHERE id = $1`,
              [item.id, outcome.delayMs],
            );
            break;
          case 'exhausted':
            await client.query(
              `UPDATE outbox_events SET attempts = attempts + 1, exhausted_at = clock_timestamp(),
               last_error = $2 WHERE id = $1`,
              [item.id, outcome.code],
            );
            break;
        }
        return true;
      });
    },
  };
}
