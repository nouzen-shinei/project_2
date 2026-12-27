import * as admin from 'firebase-admin';

/**
 * Firestore data retention.
 *
 * Every collection listed here has a Firestore TTL policy on `deleteAt`
 * (declared in the repo-root firestore.indexes.json `fieldOverrides`). A
 * writer sets `deleteAt` to a Timestamp, and Firestore deletes the document
 * some time after that moment (usually within 24 hours; TTL is not exact).
 *
 * `deleteAt` is deliberately a separate field from any logical `expiresAt`:
 * `expiresAt` says when a record stops being valid, `deleteAt` says when it
 * may be physically removed. TTL only acts on Timestamp values, so writers
 * must store a Timestamp (or a JS Date, which the Admin SDK converts).
 *
 * Collections the app client writes take their durations from the repo-root
 * lib/dataRetention.ts, and email-backend's from email-backend/src/dataRetention.ts.
 * dataRetention.manifest.test.ts keeps all of them in sync with
 * firestore.indexes.json.
 */
export const TTL_FIELD = 'deleteAt' as const;

export type RetentionWriter = 'backend' | 'client' | 'email-backend';

export interface RetentionPolicy {
  /** Collection group the TTL policy is declared on. */
  readonly collectionGroup: string;
  /**
   * Every codebase that creates these documents. Only backend-only policies
   * get an env override, so the writers can never disagree on the duration.
   */
  readonly writers: readonly RetentionWriter[];
  readonly defaultDays: number;
  /** Env var overriding `defaultDays` (backend-only policies). */
  readonly env?: string;
  /** What `deleteAt` is counted from. */
  readonly from: string;
}

export const RETENTION_POLICIES = {
  dailyQuoteHistory: {
    collectionGroup: 'dailyQuoteHistory',
    writers: ['backend'],
    defaultDays: 365,
    env: 'RETENTION_DAYS_DAILY_QUOTE_HISTORY',
    from: 'run start',
  },
  // tenantReminderReservations/{tenantId}/months/{monthId}/batches/{batchId}.
  // A reservation is usable for 10 minutes; the extra days only help debugging.
  reminderReservations: {
    collectionGroup: 'batches',
    writers: ['backend'],
    defaultDays: 7,
    env: 'RETENTION_DAYS_REMINDER_RESERVATIONS',
    from: 'reservation creation',
  },
  // Razorpay retries a webhook for about 24 hours, so the dedupe record is only
  // needed briefly; the rest covers billing support questions.
  webhookEvents: {
    collectionGroup: 'webhookEvents',
    writers: ['backend'],
    defaultDays: 180,
    env: 'RETENTION_DAYS_WEBHOOK_EVENTS',
    from: 'first receipt',
  },
  usageRefreshRequests: {
    collectionGroup: 'tenantUsageRefreshRequests',
    writers: ['backend'],
    defaultDays: 30,
    env: 'RETENTION_DAYS_USAGE_REFRESH_REQUESTS',
    from: 'request creation',
  },
  billingOpsEvents: {
    collectionGroup: 'billingOpsEvents',
    writers: ['backend'],
    defaultDays: 365,
    env: 'RETENTION_DAYS_BILLING_OPS_EVENTS',
    from: 'event time',
  },
  // Sessions are never updated after creation; later reads are the 15-minute
  // checkout reuse window and a legacy subscription-id fallback.
  billingCheckoutSessions: {
    collectionGroup: 'billingCheckoutSessions',
    writers: ['backend'],
    defaultDays: 180,
    env: 'RETENTION_DAYS_BILLING_CHECKOUT_SESSIONS',
    from: 'session creation',
  },
  // Only shares with an explicit `expiresAt` get `deleteAt`; links without an
  // expiry are permanent by design.
  sharedFiles: {
    collectionGroup: 'sharedFiles',
    writers: ['backend'],
    defaultDays: 30,
    env: 'RETENTION_DAYS_SHARED_FILES_AFTER_EXPIRY',
    from: 'share expiry',
  },
  adminNotificationHistory: {
    collectionGroup: 'admin_notification_history',
    writers: ['client'],
    defaultDays: 365,
    from: 'entry creation',
  },
  deviceActions: {
    collectionGroup: 'device_actions',
    writers: ['client'],
    defaultDays: 365,
    from: 'action time',
  },
  // Invites, join requests and join codes: the expiry sweeps only mark them
  // `expired`; TTL removes them this long after their `expiresAt`.
  tenantInvites: {
    collectionGroup: 'tenantInvites',
    writers: ['backend'],
    defaultDays: 90,
    env: 'RETENTION_DAYS_TENANT_INVITES',
    from: 'invite expiry',
  },
  tenantJoinRequests: {
    collectionGroup: 'tenantJoinRequests',
    writers: ['backend'],
    defaultDays: 90,
    env: 'RETENTION_DAYS_TENANT_JOIN_REQUESTS',
    from: 'request expiry',
  },
  // Codes without an expiry are active until revoked, so they get `deleteAt`
  // only on revocation.
  tenantCodes: {
    collectionGroup: 'tenantCodes',
    writers: ['backend'],
    defaultDays: 90,
    env: 'RETENTION_DAYS_TENANT_JOIN_CODES',
    from: 'code expiry or revocation',
  },
  // Only CONSUMED signals expire (the device sets `deleteAt` when it consumes
  // one). An unconsumed signal must stay until the device sees it, or a
  // force-logged-out device that returns late would stay signed in.
  logoutSignals: {
    collectionGroup: 'logout_signals',
    writers: ['client'],
    defaultDays: 30,
    from: 'consumption by the device',
  },
  reminderHistory: {
    collectionGroup: 'reminderHistory',
    writers: ['backend', 'client', 'email-backend'],
    defaultDays: 730,
    from: 'reminder creation',
  },
  reminderBatches: {
    collectionGroup: 'reminderBatches',
    writers: ['client'],
    defaultDays: 730,
    from: 'batch creation',
  },
  tenantAuditLogs: {
    collectionGroup: 'tenantAuditLogs',
    writers: ['backend'],
    defaultDays: 1095,
    env: 'RETENTION_DAYS_TENANT_AUDIT_LOGS',
    from: 'event time',
  },
} as const satisfies Record<string, RetentionPolicy>;

export type RetentionPolicyName = keyof typeof RETENTION_POLICIES;

const MIN_DAYS = 1;
const MAX_DAYS = 3650;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Effective retention in whole days: env override (clamped) or the default. */
export function retentionDays(name: RetentionPolicyName, env: NodeJS.ProcessEnv = process.env): number {
  const policy: RetentionPolicy = RETENTION_POLICIES[name];
  const raw = policy.env ? env[policy.env] : undefined;
  if (raw !== undefined && raw.trim() !== '') {
    const parsed = Number(raw);
    if (Number.isFinite(parsed)) {
      return Math.min(Math.max(Math.floor(parsed), MIN_DAYS), MAX_DAYS);
    }
  }
  return policy.defaultDays;
}

/**
 * The `deleteAt` Timestamp for a document of this policy, counted from `from`
 * (a Date, epoch ms, or ISO string; defaults to now). Throws on an unparseable
 * `from`, so a bad input never silently produces a record that never expires.
 */
export function deleteAtFor(
  name: RetentionPolicyName,
  from: Date | number | string = Date.now(),
  days: number = retentionDays(name),
): admin.firestore.Timestamp {
  const fromMs = from instanceof Date ? from.getTime() : typeof from === 'string' ? Date.parse(from) : from;
  if (!Number.isFinite(fromMs)) {
    throw new Error(`deleteAtFor(${name}): invalid start time`);
  }
  return admin.firestore.Timestamp.fromMillis(fromMs + days * DAY_MS);
}
