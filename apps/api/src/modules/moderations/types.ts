import type { Classification, FailureCode } from '../../infrastructure/messaging/contracts.js';

export const statuses = ['PENDING', 'COMPLETED', 'FAILED'] as const;
export type Status = (typeof statuses)[number];

export interface Cursor {
  createdAt: string;
  id: string;
}

export interface HistoryQuery {
  status?: Status;
  cursor?: Cursor;
  limit: number;
}

export interface Job {
  id: string;
  status: Status;
  text: string;
  result: Classification | null;
  failure: { code: FailureCode; attempt: number } | null;
  createdAt: string;
  completedAt: string | null;
}
