import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Ajv } from 'ajv';
import { default as formatsModule } from 'ajv-formats';
import type { FastifyBaseLogger } from 'fastify';
import { contractsDirectory } from '../../shared/paths.js';

export const eventTypes = [
  'ModerationRequested',
  'ModerationCompleted',
  'ModerationFailed',
] as const;
export type EventType = (typeof eventTypes)[number];
export type Decision = 'ALLOW' | 'REVIEW' | 'BLOCK';
export type FailureCode = 'TEXT_TOO_LONG' | 'INFERENCE_REJECTED' | 'INFERENCE_RETRIES_EXHAUSTED';

export interface Classification {
  decision: Decision;
  categories: { label: string; score: number }[];
  model: { name: string; revision: string };
  policyVersion: string;
  processingTimeMs: number;
  attempt: number;
}

interface Payloads {
  ModerationRequested: { text: string };
  ModerationCompleted: Classification;
  ModerationFailed: { code: FailureCode; attempt: number };
}

export interface Event<T extends EventType> {
  eventId: string;
  type: T;
  version: 1;
  correlationId: string;
  jobId: string;
  timestamp: string;
  payload: Payloads[T];
}

export type Outcome = Event<'ModerationCompleted'> | Event<'ModerationFailed'>;
export type EventLogger = Pick<FastifyBaseLogger, 'info' | 'warn' | 'error'>;

const ajv = new Ajv({ unicodeRegExp: true, strictNumbers: true });
const addFormats = formatsModule as unknown as typeof formatsModule.default;
addFormats(ajv);
function loadSchema(type: EventType): object {
  return JSON.parse(
    readFileSync(join(contractsDirectory, 'schemas', `${type}.v1.json`), 'utf8'),
  ) as object;
}

const requestedSchema = loadSchema('ModerationRequested') as {
  properties: { payload: { properties: { text: { maxLength: number } } } };
};
const validators = {
  ModerationRequested: ajv.compile<unknown>(requestedSchema),
  ModerationCompleted: ajv.compile<unknown>(loadSchema('ModerationCompleted')),
  ModerationFailed: ajv.compile<unknown>(loadSchema('ModerationFailed')),
};

export const maxTextLength = requestedSchema.properties.payload.properties.text.maxLength;

export function isEvent<T extends EventType>(value: unknown, type: T): value is Event<T> {
  return validators[type](value);
}

const maxMessageBytes = 32_768;

export function decodeOutcome(body: Buffer): Outcome | undefined {
  if (body.length > maxMessageBytes) return;
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
  } catch {
    return;
  }
  if (isEvent(value, 'ModerationCompleted') || isEvent(value, 'ModerationFailed')) return value;
  return undefined;
}

export function eventFields(event: Event<EventType>) {
  return { eventId: event.eventId, jobId: event.jobId, correlationId: event.correlationId };
}
