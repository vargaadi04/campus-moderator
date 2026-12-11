import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { isEvent } from '../../infrastructure/messaging/contracts.js';
import type { Event } from '../../infrastructure/messaging/contracts.js';
import { AppError } from '../../shared/errors.js';
import type { ModerationRepository } from './repository.js';
import type { Cursor, HistoryQuery } from './types.js';

const cursorSchema = z.strictObject({
  id: z.string().regex(/^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/),
  createdAt: z.iso.datetime({ precision: 3 }),
});

export function parseCursor(value: string): Cursor {
  try {
    return cursorSchema.parse(JSON.parse(Buffer.from(value, 'base64url').toString('utf8')));
  } catch {
    throw new AppError(400, 'INVALID_CURSOR', 'Invalid history cursor');
  }
}

export class ModerationService {
  constructor(private readonly repository: ModerationRepository) {}

  async submit(userId: string, text: string, correlationId: string) {
    const event: Event<'ModerationRequested'> = {
      type: 'ModerationRequested',
      version: 1,
      eventId: randomUUID(),
      jobId: randomUUID(),
      correlationId,
      timestamp: new Date().toISOString(),
      payload: { text },
    };
    if (!isEvent(event, 'ModerationRequested')) {
      throw new AppError(
        400,
        'INVALID_TEXT',
        'Text must contain supported non-whitespace characters',
      );
    }
    const createdAt = await this.repository.create(userId, event);
    return { id: event.jobId, status: 'PENDING', createdAt: createdAt.toISOString() } as const;
  }

  async get(userId: string, id: string) {
    const job = await this.repository.get(userId, id);
    if (!job) throw new AppError(404, 'JOB_NOT_FOUND', 'Moderation job not found');
    return job;
  }

  async history(userId: string, query: HistoryQuery) {
    const jobs = await this.repository.history(userId, query);
    const items = jobs.slice(0, query.limit);
    const last = items.at(-1);
    const nextCursor =
      jobs.length > items.length && last
        ? Buffer.from(JSON.stringify({ id: last.id, createdAt: last.createdAt })).toString(
            'base64url',
          )
        : null;
    return { items, nextCursor };
  }
}
