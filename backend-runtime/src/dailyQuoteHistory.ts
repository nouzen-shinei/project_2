import * as admin from 'firebase-admin';
import { ensureFirebase, getFirestore } from './firebaseAdmin';
import type { DailyQuoteJobOptions, DailyQuoteJobStats } from './dailyQuoteJob';

/**
 * Daily quote run history.
 *
 * Every daily quote job run (scheduled slot runs, manual triggers from the
 * console or the app) is recorded as one document in `dailyQuoteHistory`. One
 * document per RUN, not per delivery: a run reaches many devices, and the
 * per-device "last quote" state already lives on each device doc.
 *
 * Reads are operator-only (Admin SDK via backend routes). The Firestore rules'
 * terminal deny-all keeps the collection closed to the client SDK.
 *
 * Query model: the volume is small (two scheduled runs per day plus manual
 * triggers, roughly 1k docs a year), so the backend loads one bounded date
 * window from Firestore (a single-field `startedAt` range, which needs no
 * composite index) and filters, sorts and paginates it in memory. That gives
 * free-text search, any sort column, exact totals and facet counts without a
 * composite index per filter combination. The window is capped at
 * MAX_HISTORY_WINDOW_DAYS and MAX_HISTORY_SCAN docs, and cached briefly per
 * process so paging and re-sorting do not re-read Firestore.
 */

export const DAILY_QUOTE_HISTORY_COLLECTION = 'dailyQuoteHistory';
export const DAILY_QUOTE_HISTORY_SCHEMA_VERSION = 1;
export const MAX_HISTORY_SCAN = 5000;
export const MAX_HISTORY_WINDOW_DAYS = 366;
export const DEFAULT_HISTORY_WINDOW_DAYS = 30;
export const MAX_HISTORY_PAGE_SIZE = 100;
export const DEFAULT_HISTORY_PAGE_SIZE = 25;
const HISTORY_CACHE_TTL_MS = 30_000;
const HISTORY_CACHE_MAX_ENTRIES = 20;
const MAX_ERROR_LENGTH = 500;
const DAY_MS = 24 * 60 * 60 * 1000;

export const DAILY_QUOTE_RUN_STATUSES = ['success', 'partial', 'failed', 'no_recipients'] as const;
export type DailyQuoteRunStatus = (typeof DAILY_QUOTE_RUN_STATUSES)[number];
export const DAILY_QUOTE_RUN_TRIGGERS = ['scheduled', 'manual'] as const;
export type DailyQuoteRunTrigger = (typeof DAILY_QUOTE_RUN_TRIGGERS)[number];
export const DAILY_QUOTE_HISTORY_TIMES_OF_DAY = ['morning', 'evening', 'immediate', 'auto'] as const;
export type DailyQuoteHistoryTimeOfDay = (typeof DAILY_QUOTE_HISTORY_TIMES_OF_DAY)[number];
export const DAILY_QUOTE_HISTORY_SORT_FIELDS = [
  'startedAt',
  'sent',
  'failed',
  'attempted',
  'successRate',
  'durationMs',
  'author',
] as const;
export type DailyQuoteHistorySortField = (typeof DAILY_QUOTE_HISTORY_SORT_FIELDS)[number];

export interface DailyQuoteRunActor {
  uid: string | null;
  email: string | null;
  tokenType: string | null;
}

/** One run as returned by the list endpoint (no recipient PII). */
export interface DailyQuoteHistoryEntry {
  id: string;
  startedAt: string;
  completedAt: string | null;
  durationMs: number | null;
  status: DailyQuoteRunStatus;
  trigger: DailyQuoteRunTrigger;
  reason: string;
  timeOfDay: DailyQuoteHistoryTimeOfDay;
  requestedTimeOfDay: DailyQuoteHistoryTimeOfDay;
  /** null for global (all-tenant) runs. */
  tenantId: string | null;
  dryRun: boolean;
  simulatedNow: string | null;
  quote: {
    text: string | null;
    author: string | null;
    category: string | null;
    source: string | null;
  };
  counts: {
    totalUsers: number;
    totalDevices: number;
    eligible: number;
    attempted: number;
    sent: number;
    failed: number;
  };
  /** sent / attempted as a percentage; null when nothing was attempted. */
  successRate: number | null;
  targetEmailsCount: number;
  triggeredBy: DailyQuoteRunActor | null;
  error: string | null;
}

/** Full run record, returned by the detail endpoint. */
export interface DailyQuoteHistoryDetail extends DailyQuoteHistoryEntry {
  skipped: Record<string, number>;
  timeOfDayBreakdown: Record<string, { attempted: number; sent: number }>;
  recipientsSample: Array<{ userEmail: string; deviceId: string; timeOfDay: string; timezone?: string }>;
}

export interface DailyQuoteHistoryQuery {
  search?: string;
  scope?: 'all' | 'global' | 'tenant';
  tenantId?: string;
  statuses?: DailyQuoteRunStatus[];
  triggers?: DailyQuoteRunTrigger[];
  timesOfDay?: DailyQuoteHistoryTimeOfDay[];
  sources?: string[];
  categories?: string[];
  dryRun?: 'include' | 'exclude' | 'only';
  sortBy?: DailyQuoteHistorySortField;
  sortDir?: 'asc' | 'desc';
  page?: number;
  pageSize?: number;
}

export interface DailyQuoteHistorySummary {
  runs: number;
  attempted: number;
  sent: number;
  failed: number;
  successRate: number | null;
  failedRuns: number;
  dryRuns: number;
  uniqueQuotes: number;
  averageDurationMs: number | null;
  lastRunAt: string | null;
}

export interface DailyQuoteHistoryFacets {
  status: Record<string, number>;
  trigger: Record<string, number>;
  timeOfDay: Record<string, number>;
  source: Record<string, number>;
  category: Record<string, number>;
}

export interface DailyQuoteHistoryQueryResult {
  entries: DailyQuoteHistoryEntry[];
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
  summary: DailyQuoteHistorySummary;
  facets: DailyQuoteHistoryFacets;
}

// ---------------------------------------------------------------------------
// Recording
// ---------------------------------------------------------------------------

const SCHEDULED_REASONS = new Set(['startup', 'interval']);

/** Explicit trigger wins; otherwise the scheduler's reasons mark a scheduled run. */
export function resolveRunTrigger(options: Pick<DailyQuoteJobOptions, 'trigger' | 'reason'>): DailyQuoteRunTrigger {
  if (options.trigger === 'scheduled' || options.trigger === 'manual') {
    return options.trigger;
  }
  const reason = (options.reason || '').trim();
  if (SCHEDULED_REASONS.has(reason) || reason.startsWith('slot:')) {
    return 'scheduled';
  }
  return 'manual';
}

export function classifyRunStatus(
  stats: Pick<DailyQuoteJobStats, 'attemptedDeliveries' | 'sent' | 'failed'> | null,
  error?: unknown,
): DailyQuoteRunStatus {
  if (error || !stats) return 'failed';
  const attempted = toCount(stats.attemptedDeliveries);
  const sent = toCount(stats.sent);
  const failed = toCount(stats.failed);
  if (attempted === 0 && failed === 0) return 'no_recipients';
  if (failed === 0) return 'success';
  if (sent > 0) return 'partial';
  return 'failed';
}

/**
 * Interval-mode scheduling fires every few minutes and almost every tick finds
 * no device inside a delivery window. Those empty ticks are not recorded, so
 * the history is not flooded with no-op rows. Everything else is: slot runs
 * (even empty ones, since "the evening slot reached nobody" is useful), every
 * manual trigger, and every failure.
 */
export function shouldRecordDailyQuoteRun(input: {
  trigger: DailyQuoteRunTrigger;
  reason: string;
  attempted: number;
  failed: number;
  error?: unknown;
}): boolean {
  if (input.error) return true;
  if (input.trigger === 'manual') return true;
  if (input.reason === 'interval' && input.attempted === 0 && input.failed === 0) return false;
  return true;
}

function resolveEffectiveTimeOfDay(
  requested: DailyQuoteHistoryTimeOfDay,
  breakdown: DailyQuoteJobStats['timeOfDayBreakdown'] | undefined,
): DailyQuoteHistoryTimeOfDay {
  if (requested !== 'auto' || !breakdown) return requested;
  const slots = (['morning', 'evening', 'immediate'] as const).filter(
    (slot) => toCount(breakdown[slot]?.attempted) > 0,
  );
  return slots.length === 1 ? slots[0] : 'auto';
}

function normalizeRequestedTimeOfDay(value: unknown): DailyQuoteHistoryTimeOfDay {
  return (DAILY_QUOTE_HISTORY_TIMES_OF_DAY as readonly string[]).includes(String(value))
    ? (value as DailyQuoteHistoryTimeOfDay)
    : 'auto';
}

export function retentionDays(): number {
  const parsed = Number(process.env.DAILY_QUOTES_HISTORY_RETENTION_DAYS);
  if (!Number.isFinite(parsed)) return 365;
  return Math.min(Math.max(Math.floor(parsed), 7), 3650);
}

/**
 * Builds the Firestore document for one run. Pure: JS Dates are stored as
 * Firestore Timestamps by the Admin SDK. `expireAt` drives the collection's
 * TTL policy (see firestore.indexes.json fieldOverrides).
 */
export function buildDailyQuoteHistoryRecord(params: {
  stats: DailyQuoteJobStats | null;
  options: DailyQuoteJobOptions;
  startedAt: Date;
  completedAt: Date;
  error?: unknown;
  retentionDays?: number;
}): Record<string, unknown> {
  const { stats, options, startedAt, completedAt, error } = params;
  const trigger = resolveRunTrigger(options);
  const requestedTimeOfDay = normalizeRequestedTimeOfDay(options.timeOfDay ?? 'auto');
  const tenantId = typeof options.tenantId === 'string' && options.tenantId.trim() ? options.tenantId.trim() : null;
  const keepDays = params.retentionDays ?? retentionDays();
  const actor = options.triggeredBy;
  const errorMessage = error ? truncate(error instanceof Error ? error.message : String(error), MAX_ERROR_LENGTH) : null;
  return {
    schemaVersion: DAILY_QUOTE_HISTORY_SCHEMA_VERSION,
    startedAt,
    completedAt,
    durationMs: Math.max(0, completedAt.getTime() - startedAt.getTime()),
    status: classifyRunStatus(stats, error),
    trigger,
    reason: (stats?.reason ?? options.reason ?? (trigger === 'manual' ? 'manual' : 'scheduled')).slice(0, 200),
    requestedTimeOfDay,
    timeOfDay: resolveEffectiveTimeOfDay(requestedTimeOfDay, stats?.timeOfDayBreakdown),
    tenantId,
    dryRun: Boolean(options.dryRun),
    simulatedNow: options.now ? new Date(options.now).toISOString() : null,
    quoteText: stats?.quote?.text ?? null,
    quoteAuthor: stats?.quote?.author ?? null,
    quoteCategory: stats?.quote?.category ?? null,
    quoteSource: stats ? stats.quote?.source ?? 'local' : null,
    totalUserDocs: toCount(stats?.totalUserDocs),
    totalDevices: toCount(stats?.totalDevices),
    eligibleDevices: toCount(stats?.eligibleDevices),
    attemptedDeliveries: toCount(stats?.attemptedDeliveries),
    sent: toCount(stats?.sent),
    failed: toCount(stats?.failed),
    targetEmailsCount: Array.isArray(options.targetEmails) ? options.targetEmails.length : 0,
    triggeredBy: actor
      ? { uid: actor.uid ?? null, email: actor.email ?? null, tokenType: actor.tokenType ?? null }
      : null,
    error: errorMessage,
    skipped: stats?.skipped ?? {},
    timeOfDayBreakdown: stats?.timeOfDayBreakdown ?? {},
    recipientsSample: Array.isArray(stats?.recipientsSample) ? stats!.recipientsSample.slice(0, 20) : [],
    expireAt: new Date(startedAt.getTime() + keepDays * DAY_MS),
  };
}

/** Writes one run record. Never throws: history must not break delivery. */
export async function recordDailyQuoteRun(
  record: Record<string, unknown>,
  db?: admin.firestore.Firestore,
): Promise<string | null> {
  try {
    let firestore = db;
    if (!firestore) {
      ensureFirebase();
      firestore = getFirestore();
    }
    const ref = await firestore.collection(DAILY_QUOTE_HISTORY_COLLECTION).add(record);
    invalidateDailyQuoteHistoryCache();
    return ref.id;
  } catch (error) {
    console.warn('[daily_quote_history] failed to record run', {
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

// ---------------------------------------------------------------------------
// Serialization
// ---------------------------------------------------------------------------

/** Fields the list view needs. Detail-only fields (recipient emails) are left out. */
export const DAILY_QUOTE_HISTORY_LIST_FIELDS = [
  'startedAt',
  'completedAt',
  'durationMs',
  'status',
  'trigger',
  'reason',
  'timeOfDay',
  'requestedTimeOfDay',
  'tenantId',
  'dryRun',
  'simulatedNow',
  'quoteText',
  'quoteAuthor',
  'quoteCategory',
  'quoteSource',
  'totalUserDocs',
  'totalDevices',
  'eligibleDevices',
  'attemptedDeliveries',
  'sent',
  'failed',
  'targetEmailsCount',
  'triggeredBy',
  'error',
] as const;

export function serializeDailyQuoteHistoryEntry(id: string, data: Record<string, any>): DailyQuoteHistoryEntry {
  const attempted = toCount(data.attemptedDeliveries);
  const sent = toCount(data.sent);
  const status = (DAILY_QUOTE_RUN_STATUSES as readonly string[]).includes(data.status) ? data.status : 'failed';
  const trigger = (DAILY_QUOTE_RUN_TRIGGERS as readonly string[]).includes(data.trigger) ? data.trigger : 'manual';
  const actor = data.triggeredBy && typeof data.triggeredBy === 'object' ? data.triggeredBy : null;
  return {
    id,
    startedAt: toIso(data.startedAt) ?? new Date(0).toISOString(),
    completedAt: toIso(data.completedAt),
    durationMs: typeof data.durationMs === 'number' && Number.isFinite(data.durationMs) ? data.durationMs : null,
    status,
    trigger,
    reason: typeof data.reason === 'string' ? data.reason : '',
    timeOfDay: normalizeRequestedTimeOfDay(data.timeOfDay),
    requestedTimeOfDay: normalizeRequestedTimeOfDay(data.requestedTimeOfDay),
    tenantId: typeof data.tenantId === 'string' && data.tenantId ? data.tenantId : null,
    dryRun: data.dryRun === true,
    simulatedNow: typeof data.simulatedNow === 'string' ? data.simulatedNow : null,
    quote: {
      text: typeof data.quoteText === 'string' ? data.quoteText : null,
      author: typeof data.quoteAuthor === 'string' ? data.quoteAuthor : null,
      category: typeof data.quoteCategory === 'string' ? data.quoteCategory : null,
      source: typeof data.quoteSource === 'string' ? data.quoteSource : null,
    },
    counts: {
      totalUsers: toCount(data.totalUserDocs),
      totalDevices: toCount(data.totalDevices),
      eligible: toCount(data.eligibleDevices),
      attempted,
      sent,
      failed: toCount(data.failed),
    },
    successRate: attempted > 0 ? round1((Math.min(sent, attempted) / attempted) * 100) : null,
    targetEmailsCount: toCount(data.targetEmailsCount),
    triggeredBy: actor
      ? {
          uid: typeof actor.uid === 'string' ? actor.uid : null,
          email: typeof actor.email === 'string' ? actor.email : null,
          tokenType: typeof actor.tokenType === 'string' ? actor.tokenType : null,
        }
      : null,
    error: typeof data.error === 'string' && data.error ? data.error : null,
  };
}

export function serializeDailyQuoteHistoryDetail(id: string, data: Record<string, any>): DailyQuoteHistoryDetail {
  const counts = (value: unknown): Record<string, number> => {
    if (!value || typeof value !== 'object') return {};
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, toCount(v)]));
  };
  const breakdown: Record<string, { attempted: number; sent: number }> = {};
  if (data.timeOfDayBreakdown && typeof data.timeOfDayBreakdown === 'object') {
    for (const [slot, value] of Object.entries(data.timeOfDayBreakdown as Record<string, any>)) {
      breakdown[slot] = { attempted: toCount(value?.attempted), sent: toCount(value?.sent) };
    }
  }
  const sample = Array.isArray(data.recipientsSample) ? data.recipientsSample : [];
  return {
    ...serializeDailyQuoteHistoryEntry(id, data),
    skipped: counts(data.skipped),
    timeOfDayBreakdown: breakdown,
    recipientsSample: sample
      .filter((item: any) => item && typeof item === 'object')
      .map((item: any) => ({
        userEmail: String(item.userEmail ?? ''),
        deviceId: String(item.deviceId ?? ''),
        timeOfDay: String(item.timeOfDay ?? ''),
        ...(typeof item.timezone === 'string' ? { timezone: item.timezone } : {}),
      })),
  };
}

// ---------------------------------------------------------------------------
// Pure query engine: filter -> sort -> paginate, plus summary + facets
// ---------------------------------------------------------------------------

export function matchesDailyQuoteHistoryQuery(entry: DailyQuoteHistoryEntry, query: DailyQuoteHistoryQuery): boolean {
  const scope = query.scope ?? 'all';
  if (scope === 'global' && entry.tenantId !== null) return false;
  if (scope === 'tenant') {
    const tenantId = (query.tenantId || '').trim();
    if (!tenantId || entry.tenantId !== tenantId) return false;
  }
  if (query.statuses?.length && !query.statuses.includes(entry.status)) return false;
  if (query.triggers?.length && !query.triggers.includes(entry.trigger)) return false;
  if (query.timesOfDay?.length && !query.timesOfDay.includes(entry.timeOfDay)) return false;
  if (query.sources?.length && !query.sources.includes(entry.quote.source ?? 'unknown')) return false;
  if (query.categories?.length && !query.categories.includes(entry.quote.category ?? 'unknown')) return false;
  const dryRun = query.dryRun ?? 'include';
  if (dryRun === 'exclude' && entry.dryRun) return false;
  if (dryRun === 'only' && !entry.dryRun) return false;
  const search = (query.search || '').trim().toLowerCase();
  if (search) {
    const haystack = [
      entry.id,
      entry.quote.text,
      entry.quote.author,
      entry.quote.category,
      entry.reason,
      entry.tenantId,
      entry.triggeredBy?.email,
      entry.error,
    ]
      .filter((value): value is string => typeof value === 'string' && value.length > 0)
      .join('\n')
      .toLowerCase();
    if (!haystack.includes(search)) return false;
  }
  return true;
}

function sortValue(entry: DailyQuoteHistoryEntry, field: DailyQuoteHistorySortField): number | string | null {
  switch (field) {
    case 'startedAt':
      return Date.parse(entry.startedAt);
    case 'sent':
      return entry.counts.sent;
    case 'failed':
      return entry.counts.failed;
    case 'attempted':
      return entry.counts.attempted;
    case 'successRate':
      return entry.successRate;
    case 'durationMs':
      return entry.durationMs;
    case 'author':
      return entry.quote.author ? entry.quote.author.toLowerCase() : null;
    default:
      return null;
  }
}

/**
 * Deterministic total order: the chosen column (nulls always last), then
 * newest first, then id. Stable order keeps pages from overlapping or skipping.
 */
export function compareDailyQuoteHistoryEntries(
  a: DailyQuoteHistoryEntry,
  b: DailyQuoteHistoryEntry,
  sortBy: DailyQuoteHistorySortField = 'startedAt',
  sortDir: 'asc' | 'desc' = 'desc',
): number {
  const av = sortValue(a, sortBy);
  const bv = sortValue(b, sortBy);
  if (av !== bv) {
    if (av === null) return 1;
    if (bv === null) return -1;
    const cmp = typeof av === 'string' && typeof bv === 'string' ? av.localeCompare(bv) : (av as number) - (bv as number);
    if (cmp !== 0) return sortDir === 'asc' ? cmp : -cmp;
  }
  if (sortBy !== 'startedAt') {
    const timeCmp = Date.parse(b.startedAt) - Date.parse(a.startedAt);
    if (timeCmp !== 0) return timeCmp;
  }
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

export function summarizeDailyQuoteHistory(entries: DailyQuoteHistoryEntry[]): DailyQuoteHistorySummary {
  let attempted = 0;
  let sent = 0;
  let failed = 0;
  let failedRuns = 0;
  let dryRuns = 0;
  let durationTotal = 0;
  let durationCount = 0;
  let lastRunMs: number | null = null;
  const quotes = new Set<string>();
  for (const entry of entries) {
    attempted += entry.counts.attempted;
    sent += entry.counts.sent;
    failed += entry.counts.failed;
    if (entry.status === 'failed') failedRuns += 1;
    if (entry.dryRun) dryRuns += 1;
    if (entry.durationMs !== null) {
      durationTotal += entry.durationMs;
      durationCount += 1;
    }
    if (entry.quote.text) quotes.add(entry.quote.text.trim().toLowerCase());
    const startedMs = Date.parse(entry.startedAt);
    if (Number.isFinite(startedMs) && (lastRunMs === null || startedMs > lastRunMs)) lastRunMs = startedMs;
  }
  return {
    runs: entries.length,
    attempted,
    sent,
    failed,
    successRate: attempted > 0 ? round1((Math.min(sent, attempted) / attempted) * 100) : null,
    failedRuns,
    dryRuns,
    uniqueQuotes: quotes.size,
    averageDurationMs: durationCount > 0 ? Math.round(durationTotal / durationCount) : null,
    lastRunAt: lastRunMs === null ? null : new Date(lastRunMs).toISOString(),
  };
}

/** Facet counts over the whole window, so filter options stay stable while filtering. */
export function buildDailyQuoteHistoryFacets(entries: DailyQuoteHistoryEntry[]): DailyQuoteHistoryFacets {
  const facets: DailyQuoteHistoryFacets = { status: {}, trigger: {}, timeOfDay: {}, source: {}, category: {} };
  const bump = (map: Record<string, number>, key: string) => {
    map[key] = (map[key] ?? 0) + 1;
  };
  for (const entry of entries) {
    bump(facets.status, entry.status);
    bump(facets.trigger, entry.trigger);
    bump(facets.timeOfDay, entry.timeOfDay);
    bump(facets.source, entry.quote.source ?? 'unknown');
    bump(facets.category, entry.quote.category ?? 'unknown');
  }
  return facets;
}

export function queryDailyQuoteHistory(
  entries: DailyQuoteHistoryEntry[],
  query: DailyQuoteHistoryQuery,
): DailyQuoteHistoryQueryResult {
  const pageSize = clampInt(query.pageSize ?? DEFAULT_HISTORY_PAGE_SIZE, 1, MAX_HISTORY_PAGE_SIZE);
  const filtered = entries.filter((entry) => matchesDailyQuoteHistoryQuery(entry, query));
  const sortBy = query.sortBy ?? 'startedAt';
  const sortDir = query.sortDir ?? 'desc';
  const sorted = [...filtered].sort((a, b) => compareDailyQuoteHistoryEntries(a, b, sortBy, sortDir));
  const total = sorted.length;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  // Out-of-range pages clamp to the last page rather than returning an empty
  // page, e.g. when a filter change shrinks the result under the current page.
  const page = clampInt(query.page ?? 1, 1, totalPages);
  const start = (page - 1) * pageSize;
  return {
    entries: sorted.slice(start, start + pageSize),
    page,
    pageSize,
    total,
    totalPages,
    summary: summarizeDailyQuoteHistory(filtered),
    facets: buildDailyQuoteHistoryFacets(entries),
  };
}

// ---------------------------------------------------------------------------
// Window resolution + cached Firestore loading
// ---------------------------------------------------------------------------

export interface DailyQuoteHistoryWindow {
  from: Date;
  to: Date;
}

export class DailyQuoteHistoryWindowError extends Error {
  constructor(public readonly code: 'invalid_window' | 'window_too_large') {
    super(code);
    this.name = 'DailyQuoteHistoryWindowError';
  }
}

/**
 * Resolves the requested date window. `days` windows end at the next whole
 * minute, so repeated requests within a minute share one cache key while still
 * covering everything recorded up to now.
 */
export function resolveDailyQuoteHistoryWindow(
  input: { days?: number; from?: string; to?: string },
  nowMs: number = Date.now(),
): DailyQuoteHistoryWindow {
  if (input.from || input.to) {
    const from = input.from ? new Date(input.from) : new Date(nowMs - DEFAULT_HISTORY_WINDOW_DAYS * DAY_MS);
    const to = input.to ? new Date(input.to) : new Date(Math.ceil(nowMs / 60_000) * 60_000);
    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || from.getTime() > to.getTime()) {
      throw new DailyQuoteHistoryWindowError('invalid_window');
    }
    if (to.getTime() - from.getTime() > MAX_HISTORY_WINDOW_DAYS * DAY_MS) {
      throw new DailyQuoteHistoryWindowError('window_too_large');
    }
    return { from, to };
  }
  const days = clampInt(input.days ?? DEFAULT_HISTORY_WINDOW_DAYS, 1, MAX_HISTORY_WINDOW_DAYS);
  const toMs = Math.ceil(nowMs / 60_000) * 60_000;
  return { from: new Date(toMs - days * DAY_MS), to: new Date(toMs) };
}

export interface DailyQuoteHistoryWindowResult {
  entries: DailyQuoteHistoryEntry[];
  truncated: boolean;
  cached: boolean;
}

const windowCache = new Map<string, { expiresAt: number; entries: DailyQuoteHistoryEntry[]; truncated: boolean }>();

export function invalidateDailyQuoteHistoryCache(): void {
  windowCache.clear();
}

export async function loadDailyQuoteHistoryWindow(
  window: DailyQuoteHistoryWindow,
  options: { db?: admin.firestore.Firestore; bypassCache?: boolean; nowMs?: number } = {},
): Promise<DailyQuoteHistoryWindowResult> {
  const nowMs = options.nowMs ?? Date.now();
  const key = `${window.from.toISOString()}|${window.to.toISOString()}`;
  const hit = windowCache.get(key);
  if (!options.bypassCache && hit && hit.expiresAt > nowMs) {
    return { entries: hit.entries, truncated: hit.truncated, cached: true };
  }
  let db = options.db;
  if (!db) {
    ensureFirebase();
    db = getFirestore();
  }
  const snap = await db
    .collection(DAILY_QUOTE_HISTORY_COLLECTION)
    .where('startedAt', '>=', admin.firestore.Timestamp.fromDate(window.from))
    .where('startedAt', '<=', admin.firestore.Timestamp.fromDate(window.to))
    .orderBy('startedAt', 'desc')
    .select(...DAILY_QUOTE_HISTORY_LIST_FIELDS)
    .limit(MAX_HISTORY_SCAN + 1)
    .get();
  const truncated = snap.docs.length > MAX_HISTORY_SCAN;
  const docs = truncated ? snap.docs.slice(0, MAX_HISTORY_SCAN) : snap.docs;
  const entries = docs.map((doc) => serializeDailyQuoteHistoryEntry(doc.id, doc.data() || {}));
  if (windowCache.size >= HISTORY_CACHE_MAX_ENTRIES) {
    const oldestKey = windowCache.keys().next().value;
    if (oldestKey !== undefined) windowCache.delete(oldestKey);
  }
  windowCache.set(key, { expiresAt: nowMs + HISTORY_CACHE_TTL_MS, entries, truncated });
  return { entries, truncated, cached: false };
}

export async function fetchDailyQuoteHistoryDetail(
  id: string,
  options: { db?: admin.firestore.Firestore } = {},
): Promise<DailyQuoteHistoryDetail | null> {
  let db = options.db;
  if (!db) {
    ensureFirebase();
    db = getFirestore();
  }
  const snap = await db.collection(DAILY_QUOTE_HISTORY_COLLECTION).doc(id).get();
  if (!snap.exists) return null;
  return serializeDailyQuoteHistoryDetail(snap.id, snap.data() || {});
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function toCount(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function clampInt(value: number, min: number, max: number): number {
  const n = Number.isFinite(value) ? Math.floor(value) : min;
  return Math.min(Math.max(n, min), max);
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

function toIso(value: unknown): string | null {
  if (value == null) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? null : new Date(parsed).toISOString();
  }
  if (typeof value === 'object' && typeof (value as any).toDate === 'function') {
    try {
      return (value as any).toDate().toISOString();
    } catch {
      return null;
    }
  }
  return null;
}
