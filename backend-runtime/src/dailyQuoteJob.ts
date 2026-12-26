import fetch from 'node-fetch';
import * as admin from 'firebase-admin';
import { ensureFirebase, getFirestore } from './firebaseAdmin';
import { DAILY_QUOTES_LIBRARY } from './dailyQuotesLibrary';
import { sendExpoMessages, markPushTokensInvalid, ExpoPushMessage, PushTokenRecord } from './pushUtils';
import { matchesTenantDevice } from './tenantDeviceFilter';
import { isWebPushConfigured, sanitizeWebPushSubscription, sendWebPushNotification } from './webPush';
import {
  buildDailyQuoteHistoryRecord,
  recordDailyQuoteRun,
  resolveRunTrigger,
  shouldRecordDailyQuoteRun,
} from './dailyQuoteHistory';

export type DailyQuoteTimeOfDay = 'morning' | 'evening' | 'immediate';
export interface Quote {
  text: string;
  author: string;
  category: string;
  source?: 'local' | 'quotable' | 'zenquotes' | 'quotegarden';
  id?: string;
}

export interface DailyQuoteJobOptions {
  now?: Date;
  timeOfDay?: DailyQuoteTimeOfDay | 'auto';
  targetEmails?: string[];
  dryRun?: boolean;
  reason?: string;
  tenantId?: string;
  /** Recorded in run history. Inferred from `reason` when omitted. */
  trigger?: 'scheduled' | 'manual';
  /** Who triggered a manual run; recorded in run history. */
  triggeredBy?: { uid?: string | null; email?: string | null; tokenType?: string | null };
}

export interface DailyQuoteJobStats {
  runStartedAt: string;
  runCompletedAt: string;
  dryRun: boolean;
  reason: string;
  totalUserDocs: number;
  totalDevices: number;
  eligibleDevices: number;
  attemptedDeliveries: number;
  sent: number;
  failed: number;
  skipped: {
    notificationsDisabled: number;
    dailyQuotesDisabled: number;
    missingToken: number;
    webDevice: number;
    duplicateToken: number;
    outsideWindow: number;
    deletedDevice: number;
    offlineDevice: number;
  };
  timeOfDayBreakdown: Record<DailyQuoteTimeOfDay, { attempted: number; sent: number }>;
  quote: Quote;
  recipientsSample: { userEmail: string; deviceId: string; timeOfDay: DailyQuoteTimeOfDay; timezone?: string }[];
}

export interface DailyQuoteSchedulerStatus {
  enabled: boolean;
  schedulerStarted: boolean;
  schedulerMode: 'interval' | 'time_of_day';
  intervalMs: number;
  windowMinutes: number;
  nextRunAt: string | null;
  nextRunByTimeOfDay?: Partial<Record<Exclude<DailyQuoteTimeOfDay, 'immediate' | 'auto'>, string | null>>;
  lastRunAt: string | null;
  isRunning: boolean;
  lastRunStats: DailyQuoteJobStats | null;
}

const DEFAULT_TIMEZONE = process.env.DAILY_QUOTES_DEFAULT_TIMEZONE || 'Asia/Kolkata';
const DEBUG_PUSH_TOKEN = (process.env.DAILY_QUOTES_DEBUG_TOKEN || '').trim();
const DEBUG_DEVICE_ID = (process.env.DAILY_QUOTES_DEBUG_DEVICE_ID || '').trim();
const DEBUG_EMAIL = (process.env.DAILY_QUOTES_DEBUG_EMAIL || '').trim().toLowerCase();
const MORNING_HOUR = normalizeNumericEnv(process.env.DAILY_QUOTES_MORNING_HOUR, 8, 0, 23);
const MORNING_MINUTE = normalizeNumericEnv(process.env.DAILY_QUOTES_MORNING_MINUTE, 0, 0, 59);
const EVENING_HOUR = normalizeNumericEnv(process.env.DAILY_QUOTES_EVENING_HOUR, 20, 0, 23);
const EVENING_MINUTE = normalizeNumericEnv(process.env.DAILY_QUOTES_EVENING_MINUTE, 0, 0, 59);
const WINDOW_MINUTES = normalizeNumericEnv(process.env.DAILY_QUOTES_WINDOW_MINUTES, 90, 1, 180);
const WINDOW_EARLY_GRACE_SECONDS = normalizeNumericEnv(process.env.DAILY_QUOTES_WINDOW_EARLY_GRACE_SECONDS, 10, 0, 300);
const SCHEDULER_INTERVAL_MS = normalizeNumericEnv(process.env.DAILY_QUOTES_INTERVAL_MS, 5 * 60_000, 60_000, 6 * 60 * 60 * 1000);
const API_TIMEOUT_MS = normalizeNumericEnv(process.env.DAILY_QUOTES_API_TIMEOUT_MS, 5000, 1000, 20000);
const SCHEDULER_MODE: 'interval' | 'time_of_day' = (process.env.DAILY_QUOTES_SCHEDULER_MODE ?? 'time_of_day').toLowerCase() === 'interval'
  ? 'interval'
  : 'time_of_day';
type ScheduledSlot = Extract<DailyQuoteTimeOfDay, 'morning' | 'evening'>;
const SLOT_SEQUENCE: ScheduledSlot[] = ['morning', 'evening'];

let schedulerStarted = false;
let schedulerTimer: NodeJS.Timeout | null = null;
let nextRunAt: Date | null = null;
let lastRunAt: Date | null = null;
let lastRunStats: DailyQuoteJobStats | null = null;
let runningPromise: Promise<DailyQuoteJobStats> | null = null;
const slotTimers: Partial<Record<ScheduledSlot, NodeJS.Timeout | null>> = { morning: null, evening: null };
const nextSlotRunAt: Partial<Record<ScheduledSlot, Date | null>> = { morning: null, evening: null };

interface PendingDelivery {
  ref: admin.firestore.DocumentReference<admin.firestore.DocumentData>;
  devicePath: string;
  timeOfDay: DailyQuoteTimeOfDay;
  dateKey: string;
}

interface WebQueuedNotificationPlan {
  deviceId: string;
  userEmail: string;
  notificationData: Record<string, unknown>;
  delivery: PendingDelivery;
  meta: { timeOfDay: DailyQuoteTimeOfDay; userEmail: string; deviceId: string; timezone: string };
}

interface WebPushNotificationPlan {
  deviceId: string;
  userEmail: string;
  subscription: NonNullable<ReturnType<typeof sanitizeWebPushSubscription>>;
  payload: {
    title: string;
    body: string;
    tag?: string;
    requireInteraction?: boolean;
    clickUrl?: string;
    data?: Record<string, unknown>;
  };
  delivery: PendingDelivery;
  meta: { timeOfDay: DailyQuoteTimeOfDay; userEmail: string; deviceId: string; timezone: string };
}

export function startDailyQuoteScheduler(): void {
  if (process.env.DAILY_QUOTES_ENABLED === 'false') {
    console.log('[daily_quote_job] scheduler disabled via env');
    return;
  }

  if (schedulerStarted) return;
  schedulerStarted = true;

  const runOnStart = (process.env.DAILY_QUOTES_RUN_ON_START ?? 'false').toLowerCase() === 'true';
  if (runOnStart) {
    const startDelayRaw = normalizeNumericEnv(process.env.DAILY_QUOTES_START_DELAY_MS, 15_000, 0, 120_000);
    const timer = setTimeout(() => {
      runDailyQuoteJob({ reason: 'startup' }).catch(err => {
        console.error('[daily_quote_job] initial run failed', err);
      });
    }, startDelayRaw);
    timer.unref?.();
  }

  if (SCHEDULER_MODE === 'interval') {
    if (SCHEDULER_INTERVAL_MS > 0) {
      scheduleNextIntervalRun();
    }
  } else {
    scheduleAllSlotRuns();
  }
}

export function stopDailyQuoteScheduler(): void {
  schedulerStarted = false;
  if (schedulerTimer) {
    clearTimeout(schedulerTimer);
    schedulerTimer = null;
  }
  clearSlotTimers();
  nextRunAt = null;
}

function scheduleNextIntervalRun(): void {
  if (SCHEDULER_INTERVAL_MS <= 0 || process.env.DAILY_QUOTES_ENABLED === 'false') {
    return;
  }
  nextRunAt = new Date(Date.now() + SCHEDULER_INTERVAL_MS);
  schedulerTimer = setTimeout(() => {
    schedulerTimer = null;
    runDailyQuoteJob({ reason: 'interval' })
      .catch(err => console.error('[daily_quote_job] scheduled run failed', err))
      .finally(() => {
        if (schedulerStarted) {
          scheduleNextIntervalRun();
        }
      });
  }, SCHEDULER_INTERVAL_MS);
  schedulerTimer.unref?.();
}

function scheduleAllSlotRuns(reference = new Date()): void {
  if (process.env.DAILY_QUOTES_ENABLED === 'false') {
    return;
  }
  SLOT_SEQUENCE.forEach(slot => scheduleTimeOfDayRun(slot, reference));
}

function scheduleTimeOfDayRun(timeOfDay: ScheduledSlot, reference = new Date()): void {
  if (process.env.DAILY_QUOTES_ENABLED === 'false') {
    return;
  }
  const delay = calculateDelayUntilTimeOfDay(timeOfDay, reference);
  const scheduledFor = new Date(reference.getTime() + delay);
  nextSlotRunAt[timeOfDay] = scheduledFor;
  updateNextRunFromSlots();
  console.log('[daily_quote_job] scheduled slot run', {
    slot: timeOfDay,
    scheduledFor: scheduledFor.toISOString(),
    delayMs: delay,
  });

  const timer = setTimeout(() => {
    slotTimers[timeOfDay] = null;
    nextSlotRunAt[timeOfDay] = null;
    updateNextRunFromSlots();

    console.log('[daily_quote_job] slot timer triggered', {
      slot: timeOfDay,
      triggeredAt: new Date().toISOString(),
    });

    runDailyQuoteJob({ reason: `slot:${timeOfDay}`, timeOfDay })
      .catch(err => console.error(`[daily_quote_job] ${timeOfDay} run failed`, err))
      .finally(() => {
        if (schedulerStarted) {
          scheduleTimeOfDayRun(timeOfDay);
        }
      });
  }, delay);

  timer.unref?.();
  slotTimers[timeOfDay] = timer;
}

function clearSlotTimers(): void {
  SLOT_SEQUENCE.forEach(slot => {
    const timer = slotTimers[slot];
    if (timer) {
      clearTimeout(timer);
    }
    slotTimers[slot] = null;
    nextSlotRunAt[slot] = null;
  });
  updateNextRunFromSlots();
}

function updateNextRunFromSlots(): void {
  if (SCHEDULER_MODE !== 'time_of_day') {
    return;
  }
  const upcoming = SLOT_SEQUENCE.map(slot => nextSlotRunAt[slot]).filter((date): date is Date => date instanceof Date);
  if (upcoming.length === 0) {
    nextRunAt = null;
    return;
  }
  upcoming.sort((a, b) => a.getTime() - b.getTime());
  nextRunAt = upcoming[0];
}

function calculateDelayUntilTimeOfDay(timeOfDay: ScheduledSlot, reference = new Date(), timezone: string = DEFAULT_TIMEZONE): number {
  const targetHour = timeOfDay === 'morning' ? MORNING_HOUR : EVENING_HOUR;
  const targetMinute = timeOfDay === 'morning' ? MORNING_MINUTE : EVENING_MINUTE;
  const localParts = resolveLocalDateParts(reference, timezone);
  const targetLocal: LocalDateParts = {
    year: localParts.year,
    month: localParts.month,
    day: localParts.day,
    hour: targetHour,
    minute: targetMinute,
    second: 0,
  };

  let targetUtcMs = convertLocalDateToUtcMs(targetLocal, timezone);
  if (targetUtcMs <= reference.getTime()) {
    const tomorrowReference = new Date(reference.getTime() + 24 * 60 * 60 * 1000);
    const tomorrowParts = resolveLocalDateParts(tomorrowReference, timezone);
    const tomorrowLocal: LocalDateParts = {
      year: tomorrowParts.year,
      month: tomorrowParts.month,
      day: tomorrowParts.day,
      hour: targetHour,
      minute: targetMinute,
      second: 0,
    };
    targetUtcMs = convertLocalDateToUtcMs(tomorrowLocal, timezone);
  }

  const delay = targetUtcMs - reference.getTime();
  if (!Number.isFinite(delay) || delay <= 0) {
    return 60_000;
  }
  return delay;
}

export async function runDailyQuoteJob(options: DailyQuoteJobOptions = {}): Promise<DailyQuoteJobStats> {
  if (process.env.DAILY_QUOTES_ENABLED === 'false') {
    const now = options.now ? new Date(options.now) : new Date();
    return {
      runStartedAt: now.toISOString(),
      runCompletedAt: now.toISOString(),
      dryRun: Boolean(options.dryRun),
      reason: options.reason ?? 'disabled',
      totalUserDocs: 0,
      totalDevices: 0,
      eligibleDevices: 0,
      attemptedDeliveries: 0,
      sent: 0,
      failed: 0,
      skipped: {
        notificationsDisabled: 0,
        dailyQuotesDisabled: 0,
        missingToken: 0,
        webDevice: 0,
        duplicateToken: 0,
        outsideWindow: 0,
        deletedDevice: 0,
        offlineDevice: 0,
      },
      timeOfDayBreakdown: {
        morning: { attempted: 0, sent: 0 },
        evening: { attempted: 0, sent: 0 },
        immediate: { attempted: 0, sent: 0 },
      },
      quote: pickLocalQuote(),
      recipientsSample: [],
    };
  }

  if (runningPromise) {
    await runningPromise;
  }

  // Wall-clock start for run history (stats.runStartedAt follows `options.now`,
  // which may be a simulated time).
  const historyStartedAt = new Date();
  const execution = executeDailyQuoteJob(options);
  runningPromise = execution;

  try {
    const stats = await execution;
    lastRunAt = new Date(stats.runCompletedAt);
    lastRunStats = stats;
    await recordRunHistory(options, historyStartedAt, stats, undefined);
    return stats;
  } catch (error) {
    await recordRunHistory(options, historyStartedAt, null, error ?? new Error('daily_quote_job_failed'));
    throw error;
  } finally {
    runningPromise = null;
  }
}

async function recordRunHistory(
  options: DailyQuoteJobOptions,
  startedAt: Date,
  stats: DailyQuoteJobStats | null,
  error: unknown,
): Promise<void> {
  const trigger = resolveRunTrigger(options);
  const record = shouldRecordDailyQuoteRun({
    trigger,
    reason: (options.reason ?? '').trim(),
    attempted: stats?.attemptedDeliveries ?? 0,
    failed: stats?.failed ?? 0,
    error,
  });
  if (!record) return;
  // recordDailyQuoteRun swallows its own failures.
  await recordDailyQuoteRun(
    buildDailyQuoteHistoryRecord({ stats, options, startedAt, completedAt: new Date(), error }),
  );
}

export function getDailyQuoteSchedulerStatus(): DailyQuoteSchedulerStatus {
  const nextRunByTimeOfDay =
    SCHEDULER_MODE === 'time_of_day'
      ? {
          morning: nextSlotRunAt.morning ? nextSlotRunAt.morning.toISOString() : null,
          evening: nextSlotRunAt.evening ? nextSlotRunAt.evening.toISOString() : null,
        }
      : undefined;

  return {
    enabled: process.env.DAILY_QUOTES_ENABLED !== 'false',
    schedulerStarted,
    schedulerMode: SCHEDULER_MODE,
    intervalMs: SCHEDULER_MODE === 'interval' ? SCHEDULER_INTERVAL_MS : 0,
    windowMinutes: WINDOW_MINUTES,
    nextRunAt: nextRunAt ? nextRunAt.toISOString() : null,
    nextRunByTimeOfDay,
    lastRunAt: lastRunAt ? lastRunAt.toISOString() : null,
    isRunning: Boolean(runningPromise),
    lastRunStats,
  };
}

async function executeDailyQuoteJob(options: DailyQuoteJobOptions): Promise<DailyQuoteJobStats> {
  ensureFirebase();
  const db = getFirestore();
  const startedAt = options.now ? new Date(options.now) : new Date();
  const now = startedAt;
  const dryRun = Boolean(options.dryRun);
  const reason = options.reason ?? 'manual';
  const requestedTimeOfDay = options.timeOfDay ?? 'auto';
  const tenantId = typeof options.tenantId === 'string' ? options.tenantId.trim() : '';
  const logMetaBase = {
    reason,
    requestedTimeOfDay,
    dryRun,
    targetEmailsCount: options.targetEmails?.length ?? 0,
    tenantId: tenantId || undefined,
  };
  console.log('[daily_quote_job] execution start', {
    ...logMetaBase,
    startedAt: startedAt.toISOString(),
  });

  const quote = await selectQuote();

  const stats: DailyQuoteJobStats = {
    runStartedAt: startedAt.toISOString(),
    runCompletedAt: '',
    dryRun,
    reason,
    totalUserDocs: 0,
    totalDevices: 0,
    eligibleDevices: 0,
    attemptedDeliveries: 0,
    sent: 0,
    failed: 0,
    skipped: {
      notificationsDisabled: 0,
      dailyQuotesDisabled: 0,
      missingToken: 0,
      webDevice: 0,
      duplicateToken: 0,
      outsideWindow: 0,
      deletedDevice: 0,
      offlineDevice: 0,
    },
    timeOfDayBreakdown: {
      morning: { attempted: 0, sent: 0 },
      evening: { attempted: 0, sent: 0 },
      immediate: { attempted: 0, sent: 0 },
    },
    quote,
    recipientsSample: [],
  };

  let messages: ExpoPushMessage[] = [];
  let expoPendingDeliveries: PendingDelivery[] = [];
  const webQueuedNotifications: WebQueuedNotificationPlan[] = [];
  const webPushNotifications: WebPushNotificationPlan[] = [];
  let tokenRecords: PushTokenRecord[] = [];
  const tokenRecordByToken = new Map<string, PushTokenRecord>();
  const tokensSeen = new Set<string>();
  const disabledTokens = new Set<string>();
  const messageIndexByToken = new Map<string, number>();
  let messageMeta: { timeOfDay: DailyQuoteTimeOfDay; userEmail: string; deviceId: string; timezone: string }[] = [];
  const suppressedMessageIndices = new Set<number>();
  const tokenPreferenceState = new Map<string, { state: 'enabled' | 'disabled'; timestamp: number; messageIndex?: number }>();
  const tokenFirstSeenMeta = new Map<string, { userEmail: string; deviceId: string; devicePath: string; timestamp: number }>();

  const targetEmails = options.targetEmails ? Array.from(new Set(options.targetEmails.map(normalizeEmail))).filter(Boolean) : null;

  const processDeviceDocs = async (
    userEmail: string,
    deviceDocs: admin.firestore.QueryDocumentSnapshot<admin.firestore.DocumentData>[]
  ) => {
    const scopedDeviceDocs = tenantId
      ? deviceDocs.filter(doc => matchesTenantDevice(doc.data() || {}, tenantId))
      : deviceDocs;
    stats.totalDevices += scopedDeviceDocs.length;

    const resolvePreferenceTimestamp = (data: admin.firestore.DocumentData): number => {
      const candidates = [
        toMillis(data.preferencesSyncedAt),
        toMillis(data.updatedAt),
        toMillis(data.lastSeen),
        toMillis(data.lastHeartbeatAt),
        toMillis(data.createdAt),
      ];
      for (const value of candidates) {
        if (typeof value === 'number' && Number.isFinite(value)) {
          return value;
        }
      }
      return 0;
    };

    const suppressToken = (token: string | null | undefined, timestamp: number) => {
      if (!token) return;
      const existing = tokenPreferenceState.get(token);
      if (existing && existing.timestamp > timestamp) {
        // A newer preference already exists; ignore this suppression.
        return;
      }

      if (DEBUG_PUSH_TOKEN && token === DEBUG_PUSH_TOKEN) {
        console.log('[daily_quote_job] debug suppressToken', {
          token,
          userEmail,
          timestamp,
          existing,
        });
      }

      disabledTokens.add(token);
      tokenPreferenceState.set(token, { state: 'disabled', timestamp });

      if (existing && typeof existing.messageIndex === 'number') {
        suppressedMessageIndices.add(existing.messageIndex);
        messageIndexByToken.delete(token);
      }
      tokensSeen.delete(token);
    };

    const orderedDeviceDocs = [...scopedDeviceDocs].sort((a, b) => {
      const aTs = resolvePreferenceTimestamp(a.data() || {});
      const bTs = resolvePreferenceTimestamp(b.data() || {});
      return bTs - aTs;
    });

    for (const deviceDoc of orderedDeviceDocs) {
      const deviceData = deviceDoc.data() || {};
      const deviceId = deviceDoc.id;
      const expoPushTokenRaw = typeof deviceData.expoPushToken === 'string' ? deviceData.expoPushToken.trim() : '';
      const preferenceTimestamp = resolvePreferenceTimestamp(deviceData);

      const debugMatch =
        (DEBUG_EMAIL && userEmail === DEBUG_EMAIL) ||
        (DEBUG_DEVICE_ID && deviceId === DEBUG_DEVICE_ID) ||
        (DEBUG_PUSH_TOKEN && expoPushTokenRaw && expoPushTokenRaw === DEBUG_PUSH_TOKEN);

      if (deviceData.isDeleted === true) {
        stats.skipped.deletedDevice += 1;
        suppressToken(expoPushTokenRaw, preferenceTimestamp);
        if (debugMatch) {
          console.log('[daily_quote_job] debug skipped deletedDevice', {
            userEmail,
            deviceId,
            token: expoPushTokenRaw,
            preferenceTimestamp,
          });
        }
        continue;
      }

      if (
        deviceData.sessionActive === false ||
        deviceData.logoutType === 'manual' ||
        deviceData.logoutType === 'forced'
      ) {
        stats.skipped.deletedDevice += 1;
        suppressToken(expoPushTokenRaw, preferenceTimestamp);
        if (debugMatch) {
          console.log('[daily_quote_job] debug skipped loggedOutDevice', {
            userEmail,
            deviceId,
            token: expoPushTokenRaw,
            sessionActive: deviceData.sessionActive,
            logoutType: deviceData.logoutType,
          });
        }
        continue;
      }

      const deviceIsOnline = deviceData.isOnline === true;
      if (!deviceIsOnline && debugMatch) {
        // Do not hard-skip quotes for offline devices: push can still deliver while app/browser is backgrounded.
        console.log('[daily_quote_job] debug offlineDeviceIncluded', {
          userEmail,
          deviceId,
          token: expoPushTokenRaw,
        });
      }

      if (deviceData.notificationsEnabled === false) {
        stats.skipped.notificationsDisabled += 1;
        suppressToken(expoPushTokenRaw, preferenceTimestamp);
        if (debugMatch) {
          console.log('[daily_quote_job] debug skipped notificationsDisabled', {
            userEmail,
            deviceId,
            token: expoPushTokenRaw,
            preferenceTimestamp,
          });
        }
        continue;
      }

      if (deviceData.dailyQuotesEnabled === false) {
        stats.skipped.dailyQuotesDisabled += 1;
        suppressToken(expoPushTokenRaw, preferenceTimestamp);
        if (debugMatch) {
          console.log('[daily_quote_job] debug skipped dailyQuotesDisabled', {
            userEmail,
            deviceId,
            token: expoPushTokenRaw,
            preferenceTimestamp,
          });
        }
        continue;
      }

      const isWebDevice = (deviceData.deviceType || '').toLowerCase() === 'web';
      if (isWebDevice) {
        const timezoneRaw = typeof deviceData.timezone === 'string' ? deviceData.timezone.trim() : '';
        const timezone = timezoneRaw || DEFAULT_TIMEZONE;

        const due = evaluateDeliveryWindow(now, timezone, deviceData, requestedTimeOfDay);
        if (!due) {
          stats.skipped.outsideWindow += 1;
          if (debugMatch) {
            const local = resolveLocalTime(now, timezone);
            const localMinutes = local.hour * 60 + local.minute;
            const morningTarget = MORNING_HOUR * 60 + MORNING_MINUTE;
            const eveningTarget = EVENING_HOUR * 60 + EVENING_MINUTE;
            console.log('[daily_quote_job] debug skipped outsideWindow', {
              userEmail,
              deviceId,
              token: expoPushTokenRaw,
              timezone,
              requestedTimeOfDay,
              local,
              localMinutes,
              morningDiff: localMinutes - morningTarget,
              eveningDiff: localMinutes - eveningTarget,
              windowMinutes: WINDOW_MINUTES,
              lastMorning: deviceData.lastDailyQuoteMorningDateKey,
              lastEvening: deviceData.lastDailyQuoteEveningDateKey,
            });
          }
          continue;
        }

        stats.eligibleDevices += 1;
        stats.attemptedDeliveries += 1;
        stats.timeOfDayBreakdown[due.timeOfDay].attempted += 1;

        if (stats.recipientsSample.length < 20) {
          stats.recipientsSample.push({
            userEmail,
            deviceId,
            timeOfDay: due.timeOfDay,
            timezone,
          });
        }

        const body = composeQuoteBody(quote);
        const dataPayload = {
          type: 'daily_quote',
          time: due.timeOfDay,
          category: quote.category,
          author: quote.author,
          source: quote.source ?? 'local',
          quote: quote.text,
          deepLink: '/(tabs)',
        };

        const devicePath = `user_devices/${userEmail}/devices/${deviceId}`;
        const notificationId = createDailyQuoteNotificationId(userEmail, deviceId, due.timeOfDay, due.dateKey);
        const payloadData = {
          ...dataPayload,
          notificationId,
          deviceId,
          userEmail,
        };
        const webPushSubscription = sanitizeWebPushSubscription(deviceData.webPushSubscription);

        if (webPushSubscription && isWebPushConfigured()) {
          webPushNotifications.push({
            deviceId,
            userEmail,
            subscription: webPushSubscription,
            payload: {
              title: 'Daily Quote',
              body,
              tag: `daily-quote:${deviceId}:${due.timeOfDay}`,
              requireInteraction: true,
              clickUrl: '/(tabs)',
              data: payloadData,
            },
            delivery: {
              ref: deviceDoc.ref,
              devicePath,
              timeOfDay: due.timeOfDay,
              dateKey: due.dateKey,
            },
            meta: { timeOfDay: due.timeOfDay, userEmail, deviceId, timezone },
          });

          if (debugMatch) {
            console.log('[daily_quote_job] queued web push daily quote', {
              userEmail,
              deviceId,
              notificationId,
              timeOfDay: due.timeOfDay,
              timezone,
            });
          }

          continue;
        }

        webQueuedNotifications.push({
          deviceId,
          userEmail,
          notificationData: {
            title: 'Daily Quote',
            body,
            data: {
              ...payloadData,
            },
            deviceId,
            userEmail,
            timestamp: startedAt.toISOString(),
            id: notificationId,
            type: 'daily_quote',
          },
          delivery: {
            ref: deviceDoc.ref,
            devicePath,
            timeOfDay: due.timeOfDay,
            dateKey: due.dateKey,
          },
          meta: { timeOfDay: due.timeOfDay, userEmail, deviceId, timezone },
        });

        if (debugMatch) {
          console.log('[daily_quote_job] queued web daily quote', {
            userEmail,
            deviceId,
            notificationId,
            timeOfDay: due.timeOfDay,
            timezone,
          });
        }

        continue;
      }

      if (!expoPushTokenRaw) {
        stats.skipped.missingToken += 1;
        if (debugMatch) {
          console.log('[daily_quote_job] debug skipped missingToken', { userEmail, deviceId });
        }
        continue;
      }

      if (disabledTokens.has(expoPushTokenRaw)) {
        const state = tokenPreferenceState.get(expoPushTokenRaw);
        if (state && state.state === 'disabled' && state.timestamp >= preferenceTimestamp) {
          if (debugMatch) {
            console.log('[daily_quote_job] debug skipped tokenSuppressedByNewerDisable', {
              userEmail,
              deviceId,
              token: expoPushTokenRaw,
              preferenceTimestamp,
              state,
            });
          }
          continue;
        }
        disabledTokens.delete(expoPushTokenRaw);
      }

      if (tokensSeen.has(expoPushTokenRaw)) {
        const existing = tokenPreferenceState.get(expoPushTokenRaw);
        // Important: a token can appear in multiple device docs (multi-login, stale docs, etc).
        // Prefer the newest *enabled* record, otherwise the wrong device can "win" and the
        // intended device will never receive the daily quote.
        const canReplace =
          existing &&
          existing.state === 'enabled' &&
          typeof existing.timestamp === 'number' &&
          existing.timestamp < preferenceTimestamp;

        if (canReplace) {
          if (typeof existing.messageIndex === 'number') {
            suppressedMessageIndices.add(existing.messageIndex);
          }
          messageIndexByToken.delete(expoPushTokenRaw);
          tokensSeen.delete(expoPushTokenRaw);
          if (debugMatch) {
            console.log('[daily_quote_job] debug duplicateToken replacedByNewer', {
              userEmail,
              deviceId,
              token: expoPushTokenRaw,
              previous: existing,
              preferenceTimestamp,
              previousFirstSeen: tokenFirstSeenMeta.get(expoPushTokenRaw),
            });
          }
        } else {
          stats.skipped.duplicateToken += 1;
          if (debugMatch) {
            console.log('[daily_quote_job] debug skipped duplicateToken', {
              userEmail,
              deviceId,
              token: expoPushTokenRaw,
              preferenceTimestamp,
              existing,
              firstSeen: tokenFirstSeenMeta.get(expoPushTokenRaw),
            });
          }
          continue;
        }
      }

      const timezoneRaw = typeof deviceData.timezone === 'string' ? deviceData.timezone.trim() : '';
      const timezone = timezoneRaw || DEFAULT_TIMEZONE;

      const due = evaluateDeliveryWindow(now, timezone, deviceData, requestedTimeOfDay);
      if (!due) {
        stats.skipped.outsideWindow += 1;
        if (debugMatch) {
          const local = resolveLocalTime(now, timezone);
          const localMinutes = local.hour * 60 + local.minute;
          const morningTarget = MORNING_HOUR * 60 + MORNING_MINUTE;
          const eveningTarget = EVENING_HOUR * 60 + EVENING_MINUTE;
          console.log('[daily_quote_job] debug skipped outsideWindow', {
            userEmail,
            deviceId,
            token: expoPushTokenRaw,
            timezone,
            requestedTimeOfDay,
            local,
            localMinutes,
            morningDiff: localMinutes - morningTarget,
            eveningDiff: localMinutes - eveningTarget,
            windowMinutes: WINDOW_MINUTES,
            lastMorning: deviceData.lastDailyQuoteMorningDateKey,
            lastEvening: deviceData.lastDailyQuoteEveningDateKey,
          });
        }
        continue;
      }
      tokensSeen.add(expoPushTokenRaw);

      stats.eligibleDevices += 1;
      stats.attemptedDeliveries += 1;
      stats.timeOfDayBreakdown[due.timeOfDay].attempted += 1;

      if (stats.recipientsSample.length < 20) {
        stats.recipientsSample.push({
          userEmail,
          deviceId,
          timeOfDay: due.timeOfDay,
          timezone,
        });
      }

      const body = composeQuoteBody(quote);
      const dataPayload = {
        type: 'daily_quote',
        time: due.timeOfDay,
        category: quote.category,
        author: quote.author,
        source: quote.source ?? 'local',
        quote: quote.text,
        deepLink: '/(tabs)',
      };

      const devicePath = `user_devices/${userEmail}/devices/${deviceId}`;

      const message: ExpoPushMessage = {
        to: expoPushTokenRaw,
        sound: 'default',
        priority: 'high',
        title: 'Daily Quote',
        body,
        channelId: 'daily_quotes',
        data: dataPayload,
      };

      const messageIndex = messages.length;
      messages.push(message);
      messageIndexByToken.set(expoPushTokenRaw, messageIndex);
      messageMeta.push({ timeOfDay: due.timeOfDay, userEmail, deviceId, timezone });

      const record: PushTokenRecord = { token: expoPushTokenRaw, deviceDocPath: devicePath };
      tokenRecords.push(record);
      tokenRecordByToken.set(expoPushTokenRaw, record);

      if (!tokenFirstSeenMeta.has(expoPushTokenRaw)) {
        tokenFirstSeenMeta.set(expoPushTokenRaw, { userEmail, deviceId, devicePath, timestamp: preferenceTimestamp });
      }

      tokenPreferenceState.set(expoPushTokenRaw, {
        state: 'enabled',
        timestamp: preferenceTimestamp,
        messageIndex,
      });

      expoPendingDeliveries.push({
        ref: deviceDoc.ref,
        devicePath,
        timeOfDay: due.timeOfDay,
        dateKey: due.dateKey,
      });
    }
  };

  if (targetEmails && targetEmails.length > 0) {
    stats.totalUserDocs = targetEmails.length;
    for (const email of targetEmails) {
      const docRef = db.collection('user_devices').doc(email);
      const docSnap = await docRef.get();
      if (!docSnap.exists) continue;
      const devicesSnap = await docRef.collection('devices').get();
      await processDeviceDocs(email, devicesSnap.docs);
    }
  } else {
    // PERF (P12): page a single `collectionGroup('devices')` ordered by document
    // id instead of reading every `user_devices` parent doc and then issuing one
    // `devices` subcollection get per user (the old 1 + N pattern — one parent
    // scan plus a serial subcollection read per user). Ordering by `__name__`
    // groups a user's device docs contiguously (they share the
    // `user_devices/{email}/devices/...` path prefix), so we buffer the current
    // user's docs and flush the group whenever the parent email changes. This
    // preserves the exact per-user processing — the per-user preference sort AND
    // the global cross-device token dedup — with no behaviour change, while
    // dropping the N parent-doc reads and N extra round-trips.
    const scanPageSize = normalizeNumericEnv(process.env.DAILY_QUOTES_DEVICE_SCAN_PAGE_SIZE, 500, 50, 2000);
    let cursor: admin.firestore.QueryDocumentSnapshot<admin.firestore.DocumentData> | null = null;
    let currentEmail: string | null = null;
    let currentDocs: admin.firestore.QueryDocumentSnapshot<admin.firestore.DocumentData>[] = [];

    const flushCurrentGroup = async () => {
      if (currentEmail === null) return;
      stats.totalUserDocs += 1;
      await processDeviceDocs(currentEmail, currentDocs);
      currentEmail = null;
      currentDocs = [];
    };

    // eslint-disable-next-line no-constant-condition
    while (true) {
      let query: admin.firestore.Query = db
        .collectionGroup('devices')
        .orderBy(admin.firestore.FieldPath.documentId())
        .limit(scanPageSize);
      if (cursor) {
        query = query.startAfter(cursor);
      }

      const pageSnap = await query.get();
      if (pageSnap.empty) {
        break;
      }

      for (const deviceDoc of pageSnap.docs) {
        // `devices` only ever lives under `user_devices/{email}` — the parent of
        // the `devices` collection is the user doc whose id is the email.
        const parentEmail = normalizeEmail(deviceDoc.ref.parent.parent?.id);
        if (!parentEmail) {
          continue;
        }
        if (parentEmail !== currentEmail) {
          await flushCurrentGroup();
          currentEmail = parentEmail;
          currentDocs = [];
        }
        currentDocs.push(deviceDoc);
      }

      cursor = pageSnap.docs[pageSnap.docs.length - 1];
      if (pageSnap.size < scanPageSize) {
        break;
      }
    }

    await flushCurrentGroup();
  }

  if (suppressedMessageIndices.size > 0) {
    const filteredMessages: ExpoPushMessage[] = [];
    const filteredDeliveries: PendingDelivery[] = [];
    const filteredTokenRecords: PushTokenRecord[] = [];
    const filteredMeta: typeof messageMeta = [];

    messages.forEach((msg, idx) => {
      if (suppressedMessageIndices.has(idx)) {
        return;
      }
      filteredMessages.push(msg);
      filteredDeliveries.push(expoPendingDeliveries[idx]);
      filteredTokenRecords.push(tokenRecords[idx]);
      filteredMeta.push(messageMeta[idx]);
    });

    messages = filteredMessages;
    expoPendingDeliveries = filteredDeliveries;
    tokenRecords = filteredTokenRecords;
    messageMeta = filteredMeta;
    tokenRecordByToken.clear();
    tokenRecords.forEach(record => tokenRecordByToken.set(record.token, record));
  }

  const combinedMeta = [
    ...messageMeta,
    ...webQueuedNotifications.map(item => item.meta),
    ...webPushNotifications.map(item => item.meta),
  ];

  stats.attemptedDeliveries = messages.length + webQueuedNotifications.length + webPushNotifications.length;
  stats.eligibleDevices = messages.length + webQueuedNotifications.length + webPushNotifications.length;
  stats.timeOfDayBreakdown = {
    morning: { attempted: 0, sent: 0 },
    evening: { attempted: 0, sent: 0 },
    immediate: { attempted: 0, sent: 0 },
  };

  const activeDeviceKeys = new Set<string>();
  combinedMeta.forEach(meta => {
    if (!meta) return;
    stats.timeOfDayBreakdown[meta.timeOfDay].attempted += 1;
    activeDeviceKeys.add(`${meta.userEmail}::${meta.deviceId}`);
  });

  if (stats.recipientsSample.length > 0) {
    stats.recipientsSample = stats.recipientsSample.filter(entry =>
      activeDeviceKeys.has(`${entry.userEmail}::${entry.deviceId}`)
    );
  }

  const successfulPendingDeliveries: PendingDelivery[] = [];

  if (messages.length > 0) {
    if (dryRun) {
      stats.sent = messages.length;
      successfulPendingDeliveries.push(...expoPendingDeliveries);
      stats.timeOfDayBreakdown.morning.sent += stats.timeOfDayBreakdown.morning.attempted;
      stats.timeOfDayBreakdown.evening.sent += stats.timeOfDayBreakdown.evening.attempted;
      stats.timeOfDayBreakdown.immediate.sent += stats.timeOfDayBreakdown.immediate.attempted;
    } else {
      const result = await sendExpoMessages(messages, { context: 'daily_quote_job' });
      stats.sent = result.sent;
      stats.failed = result.failed;
      successfulPendingDeliveries.push(...expoPendingDeliveries);
      if (result.invalidTokens.length > 0) {
        const invalidRecords = result.invalidTokens
          .map(token => tokenRecordByToken.get(token))
          .filter((record): record is PushTokenRecord => Boolean(record));
        if (invalidRecords.length > 0) {
          await markPushTokensInvalid(invalidRecords, { context: 'daily_quote_job' });
        }
      }
      stats.timeOfDayBreakdown.morning.sent += stats.timeOfDayBreakdown.morning.attempted;
      stats.timeOfDayBreakdown.evening.sent += stats.timeOfDayBreakdown.evening.attempted;
      stats.timeOfDayBreakdown.immediate.sent += stats.timeOfDayBreakdown.immediate.attempted;
    }
  }

  if (webQueuedNotifications.length > 0) {
    if (dryRun) {
      stats.sent += webQueuedNotifications.length;
      successfulPendingDeliveries.push(...webQueuedNotifications.map(item => item.delivery));
      webQueuedNotifications.forEach(({ meta }) => {
        stats.timeOfDayBreakdown[meta.timeOfDay].sent += 1;
      });
    } else {
      const webQueueResult = await queueWebDailyQuoteNotifications(webQueuedNotifications);
      stats.sent += webQueueResult.sent;
      stats.failed += webQueueResult.failed;
      successfulPendingDeliveries.push(...webQueueResult.successfulDeliveries);
      webQueueResult.sentMeta.forEach((meta) => {
        stats.timeOfDayBreakdown[meta.timeOfDay].sent += 1;
      });
    }
  }

  if (webPushNotifications.length > 0) {
    if (dryRun) {
      stats.sent += webPushNotifications.length;
      successfulPendingDeliveries.push(...webPushNotifications.map(item => item.delivery));
      webPushNotifications.forEach(({ meta }) => {
        stats.timeOfDayBreakdown[meta.timeOfDay].sent += 1;
      });
    } else {
      const webPushResult = await sendWebPushDailyQuoteNotifications(webPushNotifications);
      stats.sent += webPushResult.sent;
      stats.failed += webPushResult.failed;
      successfulPendingDeliveries.push(...webPushResult.successfulDeliveries);
      webPushResult.sentMeta.forEach((meta) => {
        stats.timeOfDayBreakdown[meta.timeOfDay].sent += 1;
      });
    }
  }

  if (!dryRun && successfulPendingDeliveries.length > 0) {
    await commitPendingUpdates(db, successfulPendingDeliveries, quote);
  }

  stats.runCompletedAt = new Date().toISOString();
  console.log('[daily_quote_job] execution complete', {
    ...logMetaBase,
    durationMs: new Date(stats.runCompletedAt).getTime() - startedAt.getTime(),
    attempted: stats.attemptedDeliveries,
    sent: stats.sent,
    failed: stats.failed,
    recipientsSample: stats.recipientsSample.length,
  });
  return stats;
}

async function commitPendingUpdates(
  db: admin.firestore.Firestore,
  pending: PendingDelivery[],
  quote: Quote
): Promise<void> {
  if (pending.length === 0) return;

  let batch = db.batch();
  let batchCount = 0;

  const flush = async () => {
    if (batchCount === 0) return;
    await batch.commit();
    batch = db.batch();
    batchCount = 0;
  };

  for (const item of pending) {
    const update: Record<string, unknown> = {
      lastDailyQuoteQueuedAt: admin.firestore.FieldValue.serverTimestamp(),
      lastDailyQuoteQueuedTimeOfDay: item.timeOfDay,
      lastDailyQuoteQuote: quote.text,
      lastDailyQuoteAuthor: quote.author,
      lastDailyQuoteCategory: quote.category,
      lastDailyQuoteSource: quote.source ?? 'local',
      lastDailyQuoteDateKey: item.dateKey,
    };

    if (item.timeOfDay === 'morning') {
      (update as any).lastDailyQuoteMorningDateKey = item.dateKey;
    } else if (item.timeOfDay === 'evening') {
      (update as any).lastDailyQuoteEveningDateKey = item.dateKey;
    } else {
      (update as any).lastDailyQuoteImmediateDateKey = item.dateKey;
    }

    batch.set(item.ref, update, { merge: true });
    batchCount += 1;

    if (batchCount >= 400) {
      await flush();
    }
  }

  await flush();
}

async function queueWebDailyQuoteNotifications(
  plans: WebQueuedNotificationPlan[]
): Promise<{
  sent: number;
  failed: number;
  successfulDeliveries: PendingDelivery[];
  sentMeta: WebQueuedNotificationPlan['meta'][];
}> {
  if (plans.length === 0) {
    return { sent: 0, failed: 0, successfulDeliveries: [], sentMeta: [] };
  }

  ensureFirebase();

  let realtimeDb: admin.database.Database;
  try {
    realtimeDb = admin.database();
  } catch (error) {
    console.warn('[daily_quote_job] realtime database unavailable for web quote delivery', error);
    return {
      sent: 0,
      failed: plans.length,
      successfulDeliveries: [],
      sentMeta: [],
    };
  }

  let sent = 0;
  let failed = 0;
  const successfulDeliveries: PendingDelivery[] = [];
  const sentMeta: WebQueuedNotificationPlan['meta'][] = [];

  for (const batch of chunkPlans(plans, 25)) {
    await Promise.all(
      batch.map(async (plan) => {
        try {
          await realtimeDb.ref(`device_notifications/${plan.deviceId}`).push(plan.notificationData);
          sent += 1;
          successfulDeliveries.push(plan.delivery);
          sentMeta.push(plan.meta);
        } catch (error) {
          failed += 1;
          console.warn('[daily_quote_job] failed to queue web daily quote', {
            userEmail: plan.userEmail,
            deviceId: plan.deviceId,
            error: error instanceof Error ? error.message : error,
          });
        }
      })
    );
  }

  return { sent, failed, successfulDeliveries, sentMeta };
}

async function sendWebPushDailyQuoteNotifications(
  plans: WebPushNotificationPlan[]
): Promise<{
  sent: number;
  failed: number;
  successfulDeliveries: PendingDelivery[];
  sentMeta: WebPushNotificationPlan['meta'][];
}> {
  let sent = 0;
  let failed = 0;
  const successfulDeliveries: PendingDelivery[] = [];
  const sentMeta: WebPushNotificationPlan['meta'][] = [];

  for (const plan of plans) {
    const result = await sendWebPushNotification({
      subscription: plan.subscription,
      payload: plan.payload,
      ttl: 60,
      urgency: 'high',
    });

    if (result.ok) {
      sent += 1;
      successfulDeliveries.push(plan.delivery);
      sentMeta.push(plan.meta);
      continue;
    }

    failed += 1;

    if (result.shouldDeleteSubscription) {
      await plan.delivery.ref.set({
        webPushSubscription: admin.firestore.FieldValue.delete(),
        webPushStatus: 'unsubscribed',
        webPushLastErrorAt: admin.firestore.FieldValue.serverTimestamp(),
        webPushLastErrorCode: result.errorCode || 'subscription_gone',
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      }, { merge: true });
    } else {
      await plan.delivery.ref.set({
        webPushStatus: 'error',
        webPushLastErrorAt: admin.firestore.FieldValue.serverTimestamp(),
        webPushLastErrorCode: result.errorCode || 'web_push_failed',
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      }, { merge: true });
    }
  }

  return { sent, failed, successfulDeliveries, sentMeta };
}

function chunkPlans<T>(plans: T[], size: number): T[][] {
  if (size <= 0) return [plans];
  const chunks: T[][] = [];
  for (let index = 0; index < plans.length; index += size) {
    chunks.push(plans.slice(index, index + size));
  }
  return chunks;
}

function createDailyQuoteNotificationId(
  userEmail: string,
  deviceId: string,
  timeOfDay: DailyQuoteTimeOfDay,
  dateKey: string
): string {
  return ['daily_quote', normalizeEmail(userEmail), deviceId, timeOfDay, dateKey].join(':');
}

function toMillis(input: any): number | null {
  if (input == null) return null;
  if (typeof input === 'number') {
    return Number.isFinite(input) ? input : null;
  }
  if (typeof input === 'string') {
    const parsedDate = Date.parse(input);
    if (!Number.isNaN(parsedDate)) {
      return parsedDate;
    }
    const numeric = Number(input);
    return Number.isFinite(numeric) ? numeric : null;
  }
  if (input instanceof Date) {
    return input.getTime();
  }
  if (typeof input === 'object') {
    const candidate: any = input;
    if (typeof candidate.toDate === 'function') {
      try {
        return candidate.toDate().getTime();
      } catch {
        return null;
      }
    }
    const seconds = typeof candidate.seconds === 'number'
      ? candidate.seconds
      : typeof candidate._seconds === 'number'
        ? candidate._seconds
        : null;
    if (seconds !== null) {
      const nanos = typeof candidate.nanoseconds === 'number'
        ? candidate.nanoseconds
        : typeof candidate._nanoseconds === 'number'
          ? candidate._nanoseconds
          : 0;
      return seconds * 1000 + Math.floor(nanos / 1e6);
    }
  }
  return null;
}

function evaluateDeliveryWindow(
  now: Date,
  timezone: string,
  deviceData: admin.firestore.DocumentData,
  requested: DailyQuoteTimeOfDay | 'auto'
): { shouldSend: true; timeOfDay: DailyQuoteTimeOfDay; dateKey: string } | null {
  if (requested === 'immediate') {
    const local = resolveLocalTime(now, timezone);
    return { shouldSend: true, timeOfDay: 'immediate', dateKey: local.dateKey };
  }

  const local = resolveLocalTime(now, timezone);
  const localSeconds = local.hour * 60 * 60 + local.minute * 60 + local.second;

  const windows: { key: DailyQuoteTimeOfDay; hour: number; minute: number; lastKeyField: string }[] = [
    { key: 'morning', hour: MORNING_HOUR, minute: MORNING_MINUTE, lastKeyField: 'lastDailyQuoteMorningDateKey' },
    { key: 'evening', hour: EVENING_HOUR, minute: EVENING_MINUTE, lastKeyField: 'lastDailyQuoteEveningDateKey' },
  ];

  const targets = requested === 'auto' ? windows : windows.filter(w => w.key === requested);

  for (const window of targets) {
    const lastKeyRaw = typeof deviceData[window.lastKeyField] === 'string' ? String(deviceData[window.lastKeyField]) : null;
    if (lastKeyRaw === local.dateKey) {
      continue;
    }

    const targetSeconds = window.hour * 60 * 60 + window.minute * 60;
    if (isWithinWindowSeconds(localSeconds, targetSeconds, WINDOW_MINUTES, WINDOW_EARLY_GRACE_SECONDS)) {
      return { shouldSend: true, timeOfDay: window.key, dateKey: local.dateKey };
    }
  }

  return null;
}

interface LocalDateParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

function resolveLocalTime(date: Date, timezone: string) {
  const parts = resolveLocalDateParts(date, timezone);
  const month = `${parts.month}`.padStart(2, '0');
  const day = `${parts.day}`.padStart(2, '0');
  return {
    hour: parts.hour,
    minute: parts.minute,
    second: parts.second,
    dateKey: `${parts.year}-${month}-${day}`,
  };
}

function resolveLocalDateParts(date: Date, timezone: string): LocalDateParts {
  const tz = timezone || DEFAULT_TIMEZONE;
  try {
    const formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hour12: false,
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    const parts = formatter.formatToParts(date);
    const map = parts.reduce<Record<string, string>>((acc, part) => {
      acc[part.type] = part.value;
      return acc;
    }, {});
    return {
      year: Number(map.year ?? date.getUTCFullYear()),
      month: Number(map.month ?? `${date.getUTCMonth() + 1}`.padStart(2, '0')),
      day: Number(map.day ?? `${date.getUTCDate()}`.padStart(2, '0')),
      hour: Number(map.hour ?? date.getUTCHours()),
      minute: Number(map.minute ?? date.getUTCMinutes()),
      second: Number(map.second ?? date.getUTCSeconds()),
    };
  } catch {
    if (tz !== DEFAULT_TIMEZONE) {
      return resolveLocalDateParts(date, DEFAULT_TIMEZONE);
    }
    return {
      year: date.getUTCFullYear(),
      month: date.getUTCMonth() + 1,
      day: date.getUTCDate(),
      hour: date.getUTCHours(),
      minute: date.getUTCMinutes(),
      second: date.getUTCSeconds(),
    };
  }
}

function getTimezoneOffsetMsFor(date: Date, timezone: string): number {
  const parts = resolveLocalDateParts(date, timezone);
  const asUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second, 0);
  return asUtc - date.getTime();
}

function convertLocalDateToUtcMs(local: LocalDateParts, timezone: string): number {
  const guessUtc = Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute, local.second, 0);
  let offset = getTimezoneOffsetMsFor(new Date(guessUtc), timezone);
  let corrected = guessUtc - offset;

  for (let i = 0; i < 2; i += 1) {
    const newOffset = getTimezoneOffsetMsFor(new Date(corrected), timezone);
    if (newOffset === offset) {
      break;
    }
    offset = newOffset;
    corrected = guessUtc - offset;
  }

  return corrected;
}

function isWithinWindowSeconds(
  localSeconds: number,
  targetSeconds: number,
  windowMinutes: number,
  earlyGraceSeconds: number
): boolean {
  const diffSeconds = localSeconds - targetSeconds;
  return diffSeconds >= -earlyGraceSeconds && diffSeconds < windowMinutes * 60;
}

// Exposed only for unit tests.
export function __testEvaluateDeliveryWindow(
  now: Date,
  timezone: string,
  deviceData: admin.firestore.DocumentData,
  requested: DailyQuoteTimeOfDay | 'auto'
): { shouldSend: true; timeOfDay: DailyQuoteTimeOfDay; dateKey: string } | null {
  return evaluateDeliveryWindow(now, timezone, deviceData, requested);
}

async function selectQuote(): Promise<Quote> {
  const apiQuote = await fetchRemoteQuote();
  if (apiQuote) {
    return apiQuote;
  }
  return pickLocalQuote();
}

function pickLocalQuote(): Quote {
  if (DAILY_QUOTES_LIBRARY.length === 0) {
    return {
      text: 'Learning never stops, and neither should your curiosity.',
      author: 'Tuition Manager',
      category: 'inspirational',
      source: 'local',
    };
  }
  const index = Math.floor(Math.random() * DAILY_QUOTES_LIBRARY.length);
  const base = DAILY_QUOTES_LIBRARY[index];
  return { ...base };
}

async function fetchRemoteQuote(): Promise<Quote | null> {
  const apis: {
    name: Quote['source'];
    url: string;
    parser: (data: any) => Quote | null;
  }[] = [
    {
      name: 'quotable',
      url: 'https://api.quotable.io/random',
      parser: (data: any) => {
        if (!data?.content || !data?.author) return null;
        return {
          text: String(data.content),
          author: String(data.author),
          category: mapQuotableCategory(Array.isArray(data.tags) && data.tags.length ? data.tags[0] : 'inspirational'),
          source: 'quotable',
          id: typeof data._id === 'string' ? data._id : undefined,
        };
      },
    },
    {
      name: 'zenquotes',
      url: 'https://zenquotes.io/api/random',
      parser: (data: any) => {
        if (!Array.isArray(data) || data.length === 0) return null;
        const item = data[0];
        if (!item?.q || !item?.a) return null;
        return {
          text: String(item.q),
          author: String(item.a),
          category: 'inspirational',
          source: 'zenquotes',
          id: typeof item.h === 'string' ? item.h : undefined,
        };
      },
    },
    {
      name: 'quotegarden',
      url: 'https://quotegarden.herokuapp.com/api/v3/quotes/random',
      parser: (data: any) => {
        if (!data?.data || !Array.isArray(data.data) || data.data.length === 0) return null;
        const item = data.data[0];
        const text = item?.quoteText;
        const author = item?.quoteAuthor;
        if (!text || !author) return null;
        return {
          text: String(text),
          author: String(author),
          category: 'inspirational',
          source: 'quotegarden',
          id: typeof item._id === 'string' ? item._id : undefined,
        };
      },
    },
  ];

  for (const api of apis) {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), API_TIMEOUT_MS);
      try {
        const response = await fetch(api.url, { signal: controller.signal, headers: { Accept: 'application/json' } });
        if (!response.ok) {
          continue;
        }
        const data = await response.json();
        const quote = api.parser(data);
        if (quote) {
          return quote;
        }
      } finally {
        clearTimeout(timeout);
      }
    } catch {
      continue;
    }
  }

  return null;
}

function mapQuotableCategory(tag: string): string {
  const map: Record<string, string> = {
    motivational: 'motivational',
    inspirational: 'inspirational',
    wisdom: 'wisdom',
    success: 'success',
    life: 'life',
    leadership: 'leadership',
    education: 'educational',
    happiness: 'happiness',
    perseverance: 'perseverance',
    creativity: 'creativity',
    'famous-quotes': 'inspirational',
    philosophy: 'wisdom',
    science: 'educational',
    technology: 'creativity',
  };
  const key = typeof tag === 'string' ? tag.toLowerCase() : '';
  return map[key] || 'inspirational';
}

function composeQuoteBody(quote: Quote): string {
  if (quote.author) {
    return `"${quote.text}"\n- ${quote.author}`;
  }
  return quote.text;
}

function normalizeEmail(email: string | undefined | null): string {
  return (email || '').trim().toLowerCase();
}

function normalizeNumericEnv(value: string | undefined, fallback: number, min: number, max: number): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(Math.max(parsed, min), max);
}
