import { Timestamp } from 'firebase-admin/firestore';

/**
 * Retention for Firestore documents email-backend creates.
 *
 * `deleteAt` drives the collection's Firestore TTL policy
 * (firestore.indexes.json). The full list of TTL collections, and the check
 * that these durations match it, live in backend-runtime/src/lib/dataRetention.ts
 * and its manifest test.
 */
export const TTL_FIELD = 'deleteAt' as const;

export const EMAIL_BACKEND_RETENTION_DAYS = {
  reminderHistory: 730,
} as const;

const DAY_MS = 24 * 60 * 60 * 1000;

export function ttlDeleteAt(
  policy: keyof typeof EMAIL_BACKEND_RETENTION_DAYS,
  fromMs: number = Date.now(),
): Timestamp {
  return Timestamp.fromMillis(fromMs + EMAIL_BACKEND_RETENTION_DAYS[policy] * DAY_MS);
}
