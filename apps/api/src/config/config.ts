import { z } from 'zod';

const numberFromEnv = (min: number, max: number, fallback: number) =>
  z.coerce.number().int().min(min).max(max).default(fallback);

const urlFor = (...schemes: string[]) =>
  z.string().refine((value) => {
    if (!URL.canParse(value)) return false;
    const url = new URL(value);
    return schemes.includes(url.protocol) && Boolean(url.hostname);
  }, 'Expected a connection URL with a supported protocol and host');

export const developmentSecret = 'local-campus-moderator-only-change-me-24';
const developmentPassword = 'campus-local';

const settings = z
  .object({
    APP_ENV: z.enum(['development', 'test', 'production']).default('development'),
    API_HOST: z.string().min(1).default('127.0.0.1'),
    API_PORT: numberFromEnv(1, 65535, 3000),
    LOG_LEVEL: z
      .enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'silent'])
      .default('info'),
    DATABASE_URL: urlFor('postgres:', 'postgresql:'),
    AMQP_URL: urlFor('amqp:', 'amqps:'),
    JWT_SECRET: z.string().min(32),
    JWT_TTL_SECONDS: numberFromEnv(60, 86400, 3600),
    JWT_ISSUER: z.string().min(1).default('campus-moderator'),
    JWT_AUDIENCE: z.string().min(1).default('campus-moderator-api'),
    CORS_ORIGINS: z
      .string()
      .default('')
      .transform((value) =>
        value
          .split(',')
          .map((origin) => origin.trim())
          .filter(Boolean),
      )
      .refine(
        (origins) =>
          origins.every((origin) => {
            try {
              const url = new URL(origin);
              return ['http:', 'https:'].includes(url.protocol) && url.origin === origin;
            } catch {
              return false;
            }
          }),
        'Expected a comma-separated list of exact HTTP origins',
      ),
    RATE_LIMIT_MAX: numberFromEnv(1, 100000, 120),
    AUTH_RATE_LIMIT_MAX: numberFromEnv(1, 100000, 10),
    REQUEST_BODY_LIMIT: numberFromEnv(16384, 1048576, 32768),
    CONSUMER_PREFETCH: numberFromEnv(1, 100, 4),
    AMQP_RETRY_LIMIT: numberFromEnv(0, 3, 3),
    AMQP_CONNECT_MS: numberFromEnv(500, 30000, 3000),
    AMQP_CONFIRM_MS: numberFromEnv(500, 15000, 3000),
    OUTBOX_INTERVAL_MS: numberFromEnv(100, 60000, 500),
    OUTBOX_MAX_ATTEMPTS: numberFromEnv(1, 100, 16),
    OUTBOX_RETRY_BASE_MS: numberFromEnv(100, 60000, 1000),
  })
  .superRefine((value, context) => {
    if (value.APP_ENV !== 'production') return;
    if (value.JWT_SECRET === developmentSecret || new Set(value.JWT_SECRET).size < 12) {
      context.addIssue({ code: 'custom', path: ['JWT_SECRET'], message: 'Weak production secret' });
    }
    for (const key of ['DATABASE_URL', 'AMQP_URL'] as const) {
      try {
        const password = decodeURIComponent(new URL(value[key]).password);
        if (!['', developmentPassword, 'guest', 'postgres'].includes(password)) continue;
      } catch {
        context.addIssue({ code: 'custom', path: [key], message: 'Invalid connection URL' });
        continue;
      }
      context.addIssue({ code: 'custom', path: [key], message: 'Development credentials' });
    }
  });

export type Config = z.infer<typeof settings>;

export function readConfig(environment: NodeJS.ProcessEnv = process.env): Config {
  const validated = settings.safeParse(environment);
  if (!validated.success) {
    const keys = [...new Set(validated.error.issues.map((issue) => issue.path.join('.')))];
    throw new Error(`Invalid API configuration (${keys.join(', ')})`);
  }
  return validated.data;
}
