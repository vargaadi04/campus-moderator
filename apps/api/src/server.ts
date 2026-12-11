import { buildApp } from './app.js';
import { readConfig } from './config/config.js';
import { makePool } from './infrastructure/database/database.js';
import { Broker } from './infrastructure/messaging/broker.js';
import { resultHandler } from './infrastructure/messaging/result-handler.js';
import { OutboxProcessor } from './infrastructure/outbox/processor.js';
import { postgresOutbox } from './infrastructure/outbox/repository.js';
import { passwords } from './modules/auth/passwords.js';
import { AuthService } from './modules/auth/service.js';
import { postgresModerations } from './modules/moderations/repository.js';
import { apiLogger } from './shared/logger.js';
import { ModerationService } from './modules/moderations/service.js';
import { postgresUsers } from './modules/users/repository.js';

async function main() {
  const config = readConfig();
  const logger = apiLogger(config.LOG_LEVEL);
  const pool = makePool(config.DATABASE_URL);
  pool.on('error', () =>
    logger.warn({ code: 'POSTGRES_CONNECTION_LOST' }, 'database_connection_lost'),
  );

  const repository = postgresModerations(pool);
  const broker = new Broker(
    config,
    resultHandler(repository, config.AMQP_RETRY_LIMIT, logger),
    logger,
  );
  const outbox = new OutboxProcessor(postgresOutbox(pool), broker, config, logger);
  let closing = false;
  const app = await buildApp(config, {
    logger,
    auth: new AuthService(postgresUsers(pool), passwords),
    moderations: new ModerationService(repository),
    async ready() {
      if (closing || !broker.ready) return false;
      const result = await pool.query<{ ready: boolean }>(
        "SELECT to_regclass('moderation_jobs') IS NOT NULL AND to_regclass('outbox_events') IS NOT NULL AS ready",
      );
      return broker.ready && !closing && result.rows[0]?.ready === true;
    },
  });

  const shutdown = async () => {
    if (closing) return;
    closing = true;
    logger.info('api_stopping');
    const deadline = setTimeout(() => {
      logger.error({ code: 'SHUTDOWN_TIMEOUT' }, 'api_shutdown_incomplete');
      process.exit(1);
    }, 30_000);
    deadline.unref();
    try {
      await Promise.all([app.close(), outbox.stop()]);
      await broker.stop();
      await pool.end();
    } finally {
      clearTimeout(deadline);
    }
  };

  await app.listen({ host: config.API_HOST, port: config.API_PORT });
  broker.start();
  outbox.start();
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
      void shutdown().catch(() => {
        logger.error({ code: 'SHUTDOWN_FAILED' }, 'api_shutdown_failed');
        process.exit(1);
      });
    });
  }
}

try {
  await main();
} catch (error) {
  const message =
    error instanceof Error && error.message.startsWith('Invalid API configuration')
      ? error.message
      : 'API startup failed';
  process.stderr.write(JSON.stringify({ level: 'error', service: 'api', message }) + '\n');
  process.exitCode = 1;
}
