import type { Pool } from 'pg';
import { transaction } from '../../infrastructure/database/database.js';
import type { Event, Outcome } from '../../infrastructure/messaging/contracts.js';
import type { HistoryQuery, Job, Status } from './types.js';

type JobRow = Omit<Job, 'createdAt' | 'completedAt'> & {
  createdAt: Date;
  completedAt: Date | null;
};

export type OutcomeDisposition = 'applied' | 'terminal' | 'unknown' | 'correlation_mismatch';

export interface ModerationRepository {
  create(userId: string, event: Event<'ModerationRequested'>): Promise<Date>;
  get(userId: string, jobId: string): Promise<Job | undefined>;
  history(userId: string, query: HistoryQuery): Promise<Job[]>;
  apply(outcome: Outcome): Promise<OutcomeDisposition>;
}

const jobSelection = `
SELECT j.id, j.status, j.submitted_text AS text, j.created_at AS "createdAt", j.completed_at AS "completedAt",
  CASE WHEN r.job_id IS NOT NULL THEN jsonb_build_object(
    'decision', r.decision, 'categories', r.categories, 'processingTimeMs', r.processing_time_ms,
    'model', jsonb_build_object('name', r.model_name, 'revision', r.model_revision),
    'policyVersion', r.policy_version, 'attempt', r.attempt
  ) END AS result,
  CASE WHEN j.failure_code IS NOT NULL THEN jsonb_build_object(
    'code', j.failure_code, 'attempt', j.failure_attempt
  ) END AS failure
FROM moderation_jobs j LEFT JOIN moderation_results r ON r.job_id = j.id`;

const toJob = (row: JobRow): Job => ({
  ...row,
  createdAt: row.createdAt.toISOString(),
  completedAt: row.completedAt?.toISOString() ?? null,
});

export function postgresModerations(pool: Pool): ModerationRepository {
  return {
    create(userId, event) {
      return transaction(pool, async (client) => {
        const { rows } = await client.query<{ created_at: Date }>(
          `INSERT INTO moderation_jobs (id, user_id, correlation_id, submitted_text)
           VALUES ($1, $2, $3, $4) RETURNING created_at`,
          [event.jobId, userId, event.correlationId, event.payload.text],
        );
        await client.query(
          'INSERT INTO outbox_events (id, event_type, job_id, payload) VALUES ($1, $2, $3, $4)',
          [event.eventId, event.type, event.jobId, event],
        );
        if (!rows[0]) throw new Error('Missing inserted moderation job');
        return rows[0].created_at;
      });
    },
    async get(userId, jobId) {
      const { rows } = await pool.query<JobRow>(
        `${jobSelection} WHERE j.user_id = $1 AND j.id = $2`,
        [userId, jobId],
      );
      return rows[0] && toJob(rows[0]);
    },
    async history(userId, { status, cursor, limit }) {
      const parameters: (string | number)[] = [userId, limit + 1];
      const predicates = ['j.user_id = $1'];
      if (status) predicates.push(`j.status = $${parameters.push(status)}`);
      if (cursor) {
        const timestampParam = parameters.push(cursor.createdAt);
        const idParam = parameters.push(cursor.id);
        predicates.push(
          `(j.created_at, j.id) < ($${timestampParam}::timestamptz, $${idParam}::uuid)`,
        );
      }
      const { rows } = await pool.query<JobRow>(
        `${jobSelection} WHERE ${predicates.join(' AND ')}
         ORDER BY j.created_at DESC, j.id DESC LIMIT $2`,
        parameters,
      );
      return rows.map(toJob);
    },
    apply(outcome) {
      return transaction(pool, async (client) => {
        const locked = await client.query<{ status: Status; correlation_id: string }>(
          'SELECT status, correlation_id FROM moderation_jobs WHERE id = $1 FOR UPDATE',
          [outcome.jobId],
        );
        const job = locked.rows[0];
        if (!job) return 'unknown';
        if (job.correlation_id !== outcome.correlationId) return 'correlation_mismatch';
        if (job.status !== 'PENDING') return 'terminal';

        if (outcome.type === 'ModerationCompleted') {
          const result = outcome.payload;
          await client.query(
            `INSERT INTO moderation_results
             (job_id, decision, categories, model_name, model_revision, policy_version, processing_time_ms, attempt)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
            [
              outcome.jobId,
              result.decision,
              JSON.stringify(result.categories),
              result.model.name,
              result.model.revision,
              result.policyVersion,
              result.processingTimeMs,
              result.attempt,
            ],
          );
          await client.query(
            `UPDATE moderation_jobs SET status = 'COMPLETED', completed_at = now(), updated_at = now()
             WHERE id = $1`,
            [outcome.jobId],
          );
        } else {
          await client.query(
            `UPDATE moderation_jobs SET status = 'FAILED', completed_at = now(), updated_at = now(),
             failure_code = $2, failure_attempt = $3 WHERE id = $1`,
            [outcome.jobId, outcome.payload.code, outcome.payload.attempt],
          );
        }
        return 'applied';
      });
    },
  };
}
