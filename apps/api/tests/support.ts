import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { vi } from 'vitest';
import { contractsDirectory } from '../src/shared/paths.js';
import { readConfig } from '../src/config/config.js';

export const testConfig = () =>
  readConfig({
    APP_ENV: 'test',
    LOG_LEVEL: 'silent',
    DATABASE_URL:
      process.env.TEST_DATABASE_URL ??
      'postgres://campus:campus-local@127.0.0.1:5432/campus_moderator',
    AMQP_URL: process.env.TEST_AMQP_URL ?? 'amqp://campus:campus-local@127.0.0.1:5672/',
    JWT_SECRET: 'test-key-used-only-for-campus-moderator',
    OUTBOX_INTERVAL_MS: '100',
  });

export const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

export const fixture = (event: string, variant = 'valid'): unknown =>
  JSON.parse(
    readFileSync(join(contractsDirectory, 'examples', `${event}.${variant}.json`), 'utf8'),
  );

export async function eventually<T>(
  probe: () => Promise<T | undefined>,
  timeout = 15_000,
): Promise<T> {
  const expiry = Date.now() + timeout;
  do {
    const value = await probe();
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, 75));
  } while (Date.now() < expiry);
  throw new Error('Timed out waiting for the expected state');
}
