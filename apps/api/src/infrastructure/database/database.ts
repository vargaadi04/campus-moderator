import { Pool } from 'pg';
import type { PoolClient } from 'pg';

const unavailableCodes = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ETIMEDOUT',
  'EPIPE',
  'EAI_AGAIN',
  'ENOTFOUND',
  '57P01',
  '57P02',
  '57P03',
  '53300',
  '57014',
]);
const driverTimeouts = new Set([
  'Connection terminated unexpectedly',
  'Connection terminated due to connection timeout',
  'Client has encountered a connection error and is not queryable',
  'timeout exceeded when trying to connect',
  'Query read timeout',
]);

export function isDatabaseUnavailable(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = 'code' in error ? String(error.code) : '';
  return (
    unavailableCodes.has(code) || /^08[0-9A-Z]{3}$/.test(code) || driverTimeouts.has(error.message)
  );
}

export function makePool(connectionString: string) {
  return new Pool({
    connectionString,
    connectionTimeoutMillis: 3000,
    statement_timeout: 5000,
    query_timeout: 6000,
    idle_in_transaction_session_timeout: 20_000,
  });
}

export async function transaction<T>(pool: Pool, work: (client: PoolClient) => Promise<T>) {
  const client = await pool.connect();
  let releaseError: Error | undefined;
  let connectionError: Error | undefined;
  const captureConnectionError = (error: Error) => {
    connectionError ??= error;
  };
  // The pool only listens for connection errors while a client is idle.
  client.on('error', captureConnectionError);
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    if (!connectionError) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackError) {
        releaseError =
          rollbackError instanceof Error ? rollbackError : new Error('Rollback failed');
      }
    }
    throw connectionError ?? error;
  } finally {
    client.removeListener('error', captureConnectionError);
    client.release(connectionError ?? releaseError);
  }
}
