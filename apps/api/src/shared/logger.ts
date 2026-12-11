import pino from 'pino';
import type { DestinationStream } from 'pino';
import type { Config } from '../config/config.js';

export function apiLogger(level: Config['LOG_LEVEL'], destination?: DestinationStream) {
  return pino(
    {
      level,
      base: { service: 'api' },
      redact: {
        paths: [
          'req.headers',
          'request.headers',
          'headers',
          'authorization',
          'body',
          'payload',
          'text',
          'password',
          'passwordHash',
          'accessToken',
          'token',
          'err',
          'error.stack',
          'stack',
        ],
        remove: true,
      },
    },
    destination,
  );
}
