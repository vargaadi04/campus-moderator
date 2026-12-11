import { z } from 'zod';
import { makePool } from '../database/database.js';

const [command, candidate] = process.argv.slice(2);
const url = process.env.DATABASE_URL;
if (!url || (command !== 'status' && command !== 'retry')) {
  console.error('Set DATABASE_URL and run npm run ops -- status | retry <job-uuid>');
  process.exitCode = 1;
} else {
  const pool = makePool(url);
  pool.on('error', () => console.error('Outbox database connection lost'));
  try {
    if (command === 'status') {
      const counts = await pool.query(`
        SELECT count(*) FILTER (WHERE published_at IS NULL AND exhausted_at IS NULL)::integer AS pending,
           count(*) FILTER (WHERE exhausted_at IS NOT NULL)::integer AS exhausted,
           min(created_at) FILTER (WHERE published_at IS NULL AND exhausted_at IS NULL) AS oldest_pending
        FROM outbox_events`);
      const failures = await pool.query(`
        SELECT id, job_id, attempts, exhausted_at, last_error FROM outbox_events
        WHERE exhausted_at IS NOT NULL ORDER BY exhausted_at DESC LIMIT 50`);
      console.log(
        JSON.stringify({ counts: counts.rows[0], recentExhausted: failures.rows }, null, 2),
      );
    } else {
      const jobId = z.uuid().parse(candidate);
      const updated = await pool.query(
        `UPDATE outbox_events o SET exhausted_at = NULL, last_error = NULL, attempts = 0, next_attempt_at = now()
         FROM moderation_jobs j WHERE j.id = o.job_id AND j.id = $1 AND j.status = 'PENDING'
         AND o.exhausted_at IS NOT NULL AND o.last_error = 'PUBLISH_FAILED'`,
        [jobId],
      );
      console.log(
        updated.rowCount ? 'Outbox publication scheduled' : 'No eligible exhausted publication',
      );
      if (!updated.rowCount) process.exitCode = 1;
    }
  } catch {
    console.error('Outbox operation failed');
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}
