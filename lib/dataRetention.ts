import { Timestamp } from 'firebase/firestore';

/**
 * Retention for Firestore collections the app client writes directly.
 *
 * Each collection has a Firestore TTL policy on `deleteAt`
 * (firestore.indexes.json). Firestore deletes a document some time after its
 * `deleteAt` (usually within 24 hours). The value must be a Firestore
 * Timestamp: TTL ignores strings, numbers and maps.
 *
 * The full list of TTL collections lives in
 * backend-runtime/src/lib/dataRetention.ts, whose manifest test checks that the
 * durations here match it.
 */
export const TTL_FIELD = 'deleteAt' as const;

export const CLIENT_RETENTION_DAYS = {
  adminNotificationHistory: 365,
  deviceActions: 365,
  /** Counted from when the device consumes the signal. */
  logoutSignals: 30,
  reminderHistory: 730,
  reminderBatches: 730,
} as const;

export type ClientRetentionPolicy = keyof typeof CLIENT_RETENTION_DAYS;

const DAY_MS = 24 * 60 * 60 * 1000;

export function ttlDeleteAt(policy: ClientRetentionPolicy, fromMs: number = Date.now()): Timestamp {
  return Timestamp.fromMillis(fromMs + CLIENT_RETENTION_DAYS[policy] * DAY_MS);
}
