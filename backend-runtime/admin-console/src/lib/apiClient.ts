import { AuthMode, resolveAuthHeader, resolveBaseUrl, useConfigStore } from '../store/configStore';
import {
  getPlanLimits,
  getUsagePercentage,
  getUsageStatus,
  type PlanId,
  type PlanLimits,
  type UsageStatus,
} from '@shared/planLimits';

export class ApiError extends Error {
  status: number;
  data: unknown;

  constructor(message: string, status: number, data: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.data = data;
  }
}

export interface RequestOptions {
  method?: string;
  body?: unknown;
  auth?: AuthMode;
  headers?: Record<string, string>;
  query?: Record<string, string | number | boolean | undefined | null>;
  responseType?: 'json' | 'text' | 'blob';
  signal?: AbortSignal;
  includeSecretHeader?: boolean;
}

export async function apiRequest<T = unknown>(path: string, options: RequestOptions = {}): Promise<T> {
  const base = resolveBaseUrl();
  const baseWithSlash = base.endsWith('/') ? base : `${base}/`;
  const normalizedPath = path.startsWith('http') ? path : `${baseWithSlash}${path.replace(/^\//, '')}`;
  const url = new URL(normalizedPath);

  if (options.query) {
    Object.entries(options.query).forEach(([key, value]) => {
      if (value === undefined || value === null || value === '') return;
      url.searchParams.set(key, String(value));
    });
  }

  const headers = new Headers(options.headers || {});
  let body: BodyInit | undefined;

  if (options.body instanceof FormData) {
    body = options.body;
  } else if (typeof options.body === 'string' || options.body instanceof Blob) {
    body = options.body;
  } else if (options.body !== undefined) {
    headers.set('Content-Type', 'application/json');
    body = JSON.stringify(options.body);
  }

  const authHeader = resolveAuthHeader(options.auth ?? 'auto');
  if (authHeader) {
    headers.set('Authorization', authHeader);
  }

  if (options.includeSecretHeader) {
    const secret = useConfigStore.getState().masterKey;
    if (secret) {
      headers.set('X-Internal-Secret', secret);
    }
  }

  const response = await fetch(url, {
    method: options.method || (body ? 'POST' : 'GET'),
    body,
    headers,
    signal: options.signal,
  });

  const responseType = options.responseType ?? 'json';
  let parsed: unknown = null;

  if (responseType === 'blob') {
    parsed = await response.blob();
  } else if (responseType === 'text') {
    parsed = await response.text();
  } else {
    const text = await response.text();
    parsed = text ? safeJsonParse(text) : null;
  }

  if (!response.ok) {
    const parsedForError =
      responseType === 'blob'
        ? await (parsed instanceof Blob
            ? parsed
                .text()
                .then((t) => (t ? safeJsonParse(t) : t))
                .catch(() => null)
            : Promise.resolve(null))
        : response.status === 503 && typeof parsed === 'string'
          ? safeJsonParse(parsed)
          : parsed;
    let message = `Request failed with status ${response.status}`;

    if (response.status === 503 && parsedForError && typeof parsedForError === 'object') {
      const candidate = parsedForError as { error?: unknown; message?: unknown };
      if (candidate.error === 'maintenance') {
        const maintenanceMessage = typeof candidate.message === 'string' ? candidate.message.trim() : '';
        message = maintenanceMessage || 'Server is in maintenance mode. Please try again shortly.';
      }
    }

    throw new ApiError(message, response.status, parsedForError);
  }

  return parsed as T;
}

export function fetchBillingInvoicePdf(query: { tenantId: string; invoiceId: string; force?: boolean }) {
  return apiRequest<Blob>('/billing/invoice/download', { query, responseType: 'blob' });
}

function safeJsonParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

export interface TokenResponse {
  token: string;
  expiresIn: number;
  expiresAt: number;
}

export function issueInternalToken() {
  return apiRequest<TokenResponse>('/internal/auth/issue', {
    method: 'POST',
    includeSecretHeader: true,
    auth: 'master',
  });
}

export function fetchHealth() {
  return apiRequest<{ status: string; uptime: number; ts: number }>('/health', { auth: 'none' });
}

export type RuntimeEndpointsDoc = {
  apiBaseUrl?: string;
  emailApiBaseUrl?: string;
  notificationsApiBaseUrl?: string;
  wabaApiBaseUrl?: string;
  chatApiBaseUrl?: string;
  webAppBaseUrl?: string;
  createdAt?: string;
  updatedAt?: string;
};

export function fetchRuntimeEndpoints() {
  return apiRequest<{ ok: true; data: RuntimeEndpointsDoc | null }>('/admin/settings/runtime-endpoints', {
    auth: 'auto',
  });
}

export function updateRuntimeEndpoints(payload: Partial<RuntimeEndpointsDoc>) {
  return apiRequest<{ ok: true; data: RuntimeEndpointsDoc | null }>('/admin/settings/runtime-endpoints', {
    method: 'POST',
    auth: 'auto',
    body: payload,
  });
}

export type MaintenanceModeDoc = {
  enabled?: boolean;
  message?: string;
  createdAt?: string;
  updatedAt?: string;
};

export function fetchMaintenanceMode() {
  return apiRequest<{ ok: true; data: MaintenanceModeDoc | null }>('/admin/settings/maintenance', {
    auth: 'auto',
  });
}

export function updateMaintenanceMode(payload: Partial<MaintenanceModeDoc>) {
  return apiRequest<{ ok: true; data: MaintenanceModeDoc | null }>('/admin/settings/maintenance', {
    method: 'POST',
    auth: 'auto',
    body: payload,
  });
}

// Global app settings (appSettings/globalSettings) — support contact, legal
// links, and the default brand name. The tenant-scoped visibility flags
// (allowNonAdminAllReminderHistory / hideAuthorizedEmailsForNonAdmins) live on
// each tenant's settings map and are NOT edited here.
export type GlobalSettingsDoc = {
  supportEmail?: string;
  supportPhone?: string;
  whatsappNumber?: string;
  bugReportFormUrl?: string;
  coachingName?: string;
  legal?: {
    privacyPolicyUrl?: string;
    termsOfServiceUrl?: string;
  };
  createdAt?: string;
  updatedAt?: string;
} & Record<string, unknown>;

export function fetchGlobalSettings() {
  return apiRequest<{ ok: true; data: GlobalSettingsDoc | null }>('/admin/settings/global-settings', {
    auth: 'auto',
  });
}

export function updateGlobalSettings(payload: Partial<GlobalSettingsDoc>) {
  return apiRequest<{ ok: true; data: GlobalSettingsDoc | null }>('/admin/settings/global-settings', {
    method: 'POST',
    auth: 'auto',
    body: payload,
  });
}

export type GlobalAdminMe = {
  ok: boolean;
  uid: string | null;
  email: string | null;
  tokenType: string | null;
  isGlobalAdmin: boolean;
};

export type GlobalAdminLookupResult = {
  ok: boolean;
  uid: string;
  email: string | null;
  admin: boolean;
  customClaims?: Record<string, unknown>;
};

export function fetchGlobalAdminMe() {
  return apiRequest<GlobalAdminMe>('/admin/auth/global-admin/me', {
    auth: 'auto',
  });
}

export function fetchGlobalAdminClaim(payload: { uid?: string; email?: string }) {
  return apiRequest<GlobalAdminLookupResult>('/admin/auth/global-admin/get', {
    method: 'POST',
    auth: 'auto',
    body: payload,
  });
}

export function updateGlobalAdminClaim(payload: { uid?: string; email?: string; admin: boolean; reason?: string }) {
  return apiRequest<{
    ok: boolean;
    uid: string;
    email: string | null;
    admin: boolean;
    previousAdmin: boolean;
    changed: boolean;
    reason: string | null;
  }>('/admin/auth/global-admin/set', {
    method: 'POST',
    auth: 'master',
    body: payload,
  });
}

export type ReminderChannelKey = 'email' | 'sms' | 'whatsapp' | 'voice';

export type TenantReminderSettingsDoc = {
  enabledChannels?: Partial<Record<ReminderChannelKey, boolean>>;
  channelMessages?: Partial<Record<ReminderChannelKey, string>>;
  hideDisabledReminderTypes?: boolean;
  createdAt?: string;
  updatedAt?: string;
} & Record<string, unknown>;

export function fetchTenantReminderSettings(query: { tenantId: string }) {
  return apiRequest<{ ok: true; data: TenantReminderSettingsDoc | null }>('/admin/tenants/reminder-settings', {
    auth: 'auto',
    query,
  });
}

export function updateTenantReminderSettings(payload: {
  tenantId: string;
  enabledChannels: Partial<Record<ReminderChannelKey, boolean>>;
  channelMessages?: Partial<Record<ReminderChannelKey, string>>;
  // null clears the tenant override (inherit global)
  hideDisabledReminderTypes?: boolean | null;
}) {
  return apiRequest<{ ok: true; data: TenantReminderSettingsDoc | null }>('/admin/tenants/reminder-settings', {
    method: 'POST',
    auth: 'auto',
    body: payload,
  });
}

export type ReminderChannelsPolicyDoc = {
  enabledChannels?: Partial<Record<ReminderChannelKey, boolean>>;
  channelMessages?: Partial<Record<ReminderChannelKey, string>>;
  hideDisabledReminderTypes?: boolean;
  createdAt?: string;
  updatedAt?: string;
} & Record<string, unknown>;

export function fetchReminderChannelsPolicy() {
  return apiRequest<{ ok: true; data: ReminderChannelsPolicyDoc | null }>('/admin/settings/reminder-channels', {
    auth: 'auto',
  });
}

export function updateReminderChannelsPolicy(payload: {
  enabledChannels?: Partial<Record<ReminderChannelKey, boolean>>;
  channelMessages?: Partial<Record<ReminderChannelKey, string>>;
  hideDisabledReminderTypes?: boolean;
}) {
  return apiRequest<{ ok: true; data: ReminderChannelsPolicyDoc | null }>('/admin/settings/reminder-channels', {
    method: 'POST',
    auth: 'auto',
    body: payload,
  });
}

export function fetchMetrics() {
  return apiRequest<string>('/metrics', { responseType: 'text' });
}

export type BillingMetricsSummary = {
  ok: true;
  provider: string;
  gauges: {
    billing_webhook_signature_failures_15m: number;
    billing_webhook_invalid_json_15m: number;
    billing_webhook_handler_failures_15m: number;
    billing_invoice_write_failures_15m: number;
    billing_state_write_failures_15m: number;
    billing_unknown_events_24h: number;
  };
  backfill: {
    schedulerEnabled: boolean;
    schedulerStarted: boolean;
    lastRunAt: string | null;
    lastRunAgeSeconds: number | null;
  };
  thresholds: {
    signatureFailures15m: number | null;
    invalidJson15m: number | null;
    handlerFailures15m: number | null;
    invoiceWriteFailures15m: number | null;
    stateWriteFailures15m: number | null;
    unknownEvents24h: number | null;
    backfillStaleHours: number | null;
  };
  alerts: {
    signatureFailures15mExceeded: boolean;
    invalidJson15mExceeded: boolean;
    handlerFailures15mExceeded: boolean;
    invoiceWriteFailures15mExceeded: boolean;
    stateWriteFailures15mExceeded: boolean;
    unknownEvents24hExceeded: boolean;
    backfillStaleExceeded: boolean;
  };
  activeAlerts: string[];
  generatedAtIso: string;
};

export function fetchBillingMetricsSummary() {
  return apiRequest<BillingMetricsSummary>('/billing/admin/metrics-summary', {
    auth: 'auto',
  });
}

export interface FeeReminderPayload {
  tenantId?: string;
  to: string;
  studentName: string;
  amount: number;
  dueDate: string;
  language?: string;
  bilingual?: boolean;
}

export interface CustomMessagePayload {
  tenantId?: string;
  to: string;
  message: string;
  language?: string;
}

export interface PaymentConfirmationPayload {
  tenantId?: string;
  to: string;
  studentName: string;
  amount: number;
  paymentDate: string;
}

export interface QueueResponse {
  jobId: string;
}

export function enqueueFeeReminder(payload: FeeReminderPayload) {
  return apiRequest<QueueResponse>('/whatsapp/queue/fee-reminder', { method: 'POST', body: payload });
}

export function enqueueCustomMessage(payload: CustomMessagePayload) {
  return apiRequest<QueueResponse>('/whatsapp/queue/custom-message', { method: 'POST', body: payload });
}

export function enqueuePaymentConfirmation(payload: PaymentConfirmationPayload) {
  return apiRequest<QueueResponse>('/whatsapp/queue/payment-confirmation', { method: 'POST', body: payload });
}

export interface JobStatusEntry {
  id: string;
  state?: string;
  status?: string;
  attemptsMade?: number;
  attempts?: number;
  failedReason?: string;
  updatedAt?: number;
  finishedOn?: number | null;
  processedOn?: number | null;
  tenantId?: string;
}

export function fetchJobStatus(params: { jobId?: string; jobIds?: string; messageId?: string; tenantId?: string }) {
  return apiRequest<{ jobs: JobStatusEntry[] }>('/whatsapp/queue/status', { query: params });
}

export interface DailyQuoteTriggerPayload {
  tenantId: string;
  timeOfDay?: 'morning' | 'evening' | 'immediate' | 'auto';
  targetEmails?: string[];
  dryRun?: boolean;
  reason?: string;
  now?: string;
}

export function triggerDailyQuotes(payload: DailyQuoteTriggerPayload) {
  return apiRequest('/notifications/daily-quotes/trigger', { method: 'POST', body: payload });
}

export interface DailyQuoteStatus {
  lastRunAt?: number | string | null;
  nextRunAt?: number | string | null;
  timeOfDay?: string;
  enabled?: boolean;
  [key: string]: unknown;
}

export function getDailyQuoteStatus() {
  return apiRequest<DailyQuoteStatus>('/notifications/daily-quotes/status', {
    auth: 'master',
  });
}
export type DailyQuoteRunStatus = 'success' | 'partial' | 'failed' | 'no_recipients';
export type DailyQuoteRunTrigger = 'scheduled' | 'manual';
export type DailyQuoteHistoryTimeOfDay = 'morning' | 'evening' | 'immediate' | 'auto';
export type DailyQuoteHistorySortField =
  | 'startedAt'
  | 'sent'
  | 'failed'
  | 'attempted'
  | 'successRate'
  | 'durationMs'
  | 'author';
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
  /** null for global (all-tenant) scheduled runs. */
  tenantId: string | null;
  dryRun: boolean;
  simulatedNow: string | null;
  quote: { text: string | null; author: string | null; category: string | null; source: string | null };
  counts: { totalUsers: number; totalDevices: number; eligible: number; attempted: number; sent: number; failed: number };
  successRate: number | null;
  targetEmailsCount: number;
  triggeredBy: { uid: string | null; email: string | null; tokenType: string | null } | null;
  error: string | null;
}
export interface DailyQuoteHistoryDetail extends DailyQuoteHistoryEntry {
  skipped: Record<string, number>;
  timeOfDayBreakdown: Record<string, { attempted: number; sent: number }>;
  recipientsSample: Array<{ userEmail: string; deviceId: string; timeOfDay: string; timezone?: string }>;
}
export interface DailyQuoteHistoryRequest {
  days?: number;
  from?: string;
  to?: string;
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
  /** Skip the backend's short-lived window cache. */
  refresh?: boolean;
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
export interface DailyQuoteHistoryResponse {
  ok: true;
  entries: DailyQuoteHistoryEntry[];
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
  summary: DailyQuoteHistorySummary;
  facets: {
    status: Record<string, number>;
    trigger: Record<string, number>;
    timeOfDay: Record<string, number>;
    source: Record<string, number>;
    category: Record<string, number>;
  };
  window: { from: string; to: string };
  scanned: number;
  truncated: boolean;
  cached: boolean;
  generatedAt: string;
}
export function fetchDailyQuoteHistory(payload: DailyQuoteHistoryRequest = {}, signal?: AbortSignal) {
  return apiRequest<DailyQuoteHistoryResponse>('/admin/daily-quotes/history', {
    method: 'POST',
    body: payload,
    auth: 'auto',
    signal,
  });
}
export function fetchDailyQuoteHistoryDetail(id: string, signal?: AbortSignal) {
  return apiRequest<{ ok: true; entry: DailyQuoteHistoryDetail }>('/admin/daily-quotes/history/detail', {
    method: 'POST',
    body: { id },
    auth: 'auto',
    signal,
  });
}

export interface BillingCatalogPlanVariant {
  id: string;
  planId: PlanId;
  displayName: string;
  currency: 'INR';
  priceInr: number;
  interval: 'month';
  provider: 'razorpay';
  razorpayPlanId?: string;
  playProductId?: string;
  applyChangesMode?: 'immediate' | 'next_billing';
  decreasePolicy?: 'soft' | 'hard';
  limits?: {
    staffSeats?: number;
    students?: number;
    storageMb?: number;
    /** Notices people may post per month (automatic notices don't count). */
    noticePosts?: number;
    reminders?: {
      total?: number;
      whatsapp?: number;
      sms?: number;
      voice?: number;
      email?: number;
    };
  };
  active: boolean;
  sortOrder: number;
  updatedAt?: string;
  createdAt?: string;
}

export interface BillingCatalogCoupon {
  id: string;
  code: string;
  mapsToPlanVariantId: string;
  active: boolean;
  startsAt?: string;
  endsAt?: string;
  updatedAt?: string;
  createdAt?: string;
}

export function fetchBillingCatalogAdmin() {
  return apiRequest<{ plans: BillingCatalogPlanVariant[]; coupons: BillingCatalogCoupon[] }>('/billing/catalog/admin', {
    auth: 'auto',
  });
}

export function upsertBillingPlanVariant(payload: {
  id: string;
  planId: PlanId;
  displayName: string;
  priceInr: number;
  razorpayPlanId?: string;
  playProductId?: string;
  applyChangesMode?: 'immediate' | 'next_billing';
  decreasePolicy?: 'soft' | 'hard';
  limits?: {
    staffSeats?: number;
    students?: number;
    storageMb?: number;
    /** Notices people may post per month (automatic notices don't count). */
    noticePosts?: number;
    reminders?: {
      total?: number;
      whatsapp?: number;
      sms?: number;
      voice?: number;
      email?: number;
    };
  };
  active: boolean;
  sortOrder: number;
}) {
  return apiRequest('/billing/catalog/admin/plans/upsert', {
    method: 'POST',
    body: {
      ...payload,
      interval: 'month',
      provider: 'razorpay',
    },
    auth: 'auto',
  });
}

export function upsertBillingCoupon(payload: {
  id: string;
  code: string;
  mapsToPlanVariantId: string;
  active: boolean;
  startsAt?: string;
  endsAt?: string;
}) {
  return apiRequest('/billing/catalog/admin/coupons/upsert', {
    method: 'POST',
    body: payload,
    auth: 'auto',
  });
}

export interface BillingOpsEventRecord {
  id: string;
  provider?: string;
  type?: string;
  severity?: 'info' | 'warn' | 'error' | string;
  message?: string;
  createdAtIso?: string;
  tenantId?: string | null;
  event?: string | null;
  subscriptionId?: string | null;
  paymentId?: string | null;
  httpStatus?: number | null;
  requestPath?: string | null;
  payloadPreview?: string | null;
  metadata?: Record<string, unknown> | null;
}

export function fetchBillingOpsEvents(params: {
  limit?: number;
  before?: string;
  tenantId?: string;
}) {
  return apiRequest<{ ok: true; items: BillingOpsEventRecord[]; nextCursor: string | null }>(
    '/billing/admin/ops-events',
    {
      auth: 'auto',
      query: params,
    }
  );
}

export interface BillingBackfillRunRecord {
  id: string;
  runId?: string;
  status?: string;
  jobLabel?: string;
  runnerId?: string;
  dryRun?: boolean;
  startedAtIso?: string;
  finishedAtIso?: string;
  stats?: {
    tenantsTargeted?: number;
    tenantsProcessed?: number;
    tenantsSkipped?: number;
    subscriptionsFetched?: number;
    paymentsFetched?: number;
    invoicesUpserted?: number;
    invoicesPatched?: number;
    billingDocsUpdated?: number;
    tenantDocsUpdated?: number;
    errors?: number;
    reconciliation?: {
      scope?: string;
      maxPaymentsPerSubscription?: number;
      providerCapturedPayments?: number;
      firestorePaidInvoices?: number;
      missingPaidInvoices?: number;
      extraPaidInvoices?: number;
      missingSamples?: Array<{
        tenantId: string;
        subscriptionId: string;
        paymentId: string;
        amountInr: number | null;
        issuedAt: string | null;
      }>;
      extraSamples?: Array<{
        tenantId: string;
        subscriptionId: string;
        paymentId: string;
        status: string | null;
        issuedAt: string | null;
      }>;
    };
    reconciliationTenantsPreview?: Array<{
      tenantId: string;
      subscriptionId: string;
      providerCapturedPayments: number;
      firestorePaidInvoices: number;
      missingPaidInvoices: number;
      extraPaidInvoices: number;
      missingSamplePaymentIds: string[];
      extraSamplePaymentIds: string[];
    }>;
  };
}

export function fetchBillingBackfillRuns(params: { limit?: number; before?: string }) {
  return apiRequest<{ ok: true; items: BillingBackfillRunRecord[]; nextCursor: string | null }>(
    '/billing/admin/backfill/runs',
    {
      auth: 'auto',
      query: params,
    }
  );
}

export interface BillingBackfillSchedulerStatus {
  enabled: boolean;
  schedulerStarted: boolean;
  intervalMs: number;
  nextRunAt: string | null;
  lastRunAt: string | null;
  isRunning: boolean;
}

export function fetchBillingBackfillSchedulerStatus() {
  return apiRequest<{ ok: true; scheduler: BillingBackfillSchedulerStatus }>('/billing/admin/backfill/status', {
    auth: 'auto',
  });
}

export function triggerBillingBackfillForTenant(payload: {
  tenantId: string;
  maxPaymentsPerSubscription?: number;
  dryRun?: boolean;
  confirm?: boolean;
  verbose?: boolean;
  jobLabel?: string;
}) {
  return apiRequest(
    '/billing/admin/backfill',
    {
      method: 'POST',
      body: payload,
      auth: 'auto',
    }
  );
}

export interface BirthdayTriggerPayload {
  tenantId: string;
  email?: string;
  emails?: string[];
  deviceId?: string;
  deviceIds?: string[];
  dryRun?: boolean;
  forceSend?: boolean;
  skipWhatsApp?: boolean;
  suppressStateUpdates?: boolean;
  reason?: string;
  now?: string;
}

export function triggerBirthday(payload: BirthdayTriggerPayload) {
  return apiRequest('/notifications/birthday/trigger', { method: 'POST', body: payload });
}

export function testBirthday(payload: BirthdayTriggerPayload) {
  return apiRequest('/notifications/birthday/test', { method: 'POST', body: payload });
}

export interface TenantAdminSummary {
  id: string;
  name?: string;
  slug?: string;
  code?: string;
  status?: string;
  billingTier?: string;
  ownerEmail?: string;
  ownerUserId?: string;
  contactEmail?: string;
  contactPhone?: string;
  logoUrl?: string | null;
  heroImageUrl?: string | null;
  branding?: {
    logoUrl?: string;
    heroImageUrl?: string;
    accentImageUrl?: string;
    tagline?: string;
    missionStatement?: string;
  };
  quotas?: {
    maxStudents?: number;
    maxStaff?: number;
    maxMonthlyReminders?: number;
    maxMonthlyWhatsappReminders?: number;
    maxMonthlySmsReminders?: number;
    maxMonthlyEmailReminders?: number;
    maxMonthlyVoiceReminders?: number;
    maxStorageMb?: number;
    maxMonthlyNoticePosts?: number;
  };
  membershipCounts?: {
    total?: number;
    active?: number;
    pending?: number;
    owners?: number;
    admins?: number;
    staff?: number;
  };
  flags?: {
    allowJoinRequests?: boolean;
    notifyOnJoinRequest?: boolean;
    notifyViaEmail?: boolean;
  };
  createdAt?: string;
  updatedAt?: string;
  seatUsage?: {
    adminSeatsUsed: number | null;
    adminSeatLimit: number | null;
    remaining: number | null;
  };
}

export interface TenantSearchResponse {
  results: TenantAdminSummary[];
  total: number;
  diagnostics: {
    query?: string;
    matchedBy: string[];
    fallbackApplied: boolean;
  };
}

export interface TenantUserDeviceRecord {
  deviceId: string;
  deviceType?: string;
  isOnline?: boolean;
  lastSeen?: string;
  lastTenantPingAt?: string;
  lastActivityType?: string;
  lastPingType?: string;
  activeTenantId?: string;
  lastTenantId?: string;
  tenantIds?: string[];
  notificationsEnabled?: boolean;
  chatNotificationsEnabled?: boolean;
  pushTokenStatus?: string;
  webPushStatus?: string;
  hasExpoPushToken?: boolean;
  hasWebPushSubscription?: boolean;
  activeChatPartner?: string;
  activeChatPartnerId?: string;
  activeChatPartnerName?: string;
  activeChatIsFocused?: boolean;
  activeChatLastSeenAt?: string;
  activeChatLastMessageId?: string;
  activeChatLastMessageTimestamp?: string;
  webPushClientLastReceiptAt?: string;
  webPushClientLastReceiptType?: string;
  webPushClientLastReceiptNotificationId?: string;
  isDeleted?: boolean;
}

export interface TenantUserDevicesResponse {
  ok: boolean;
  tenantId: string;
  email: string;
  devices: TenantUserDeviceRecord[];
}

export function fetchTenantUserDevices(payload: { tenantId: string; email: string }) {
  return apiRequest<TenantUserDevicesResponse>('/admin/tenants/user-devices', {
    method: 'POST',
    body: payload,
    auth: 'master',
  });
}

export type TenantMembershipRole = 'owner' | 'admin' | 'staff' | 'member';

export interface TenantMembershipAdminRecord {
  id: string;
  tenantId: string;
  userId?: string;
  email?: string;
  displayName?: string;
  role?: TenantMembershipRole;
  status?: string;
  joinedVia?: string;
  joinCodeId?: string;
  invitedByUserId?: string;
  invitedByEmail?: string;
  createdAt?: string;
  updatedAt?: string;
  lastActivityAt?: string;
}

export interface MembershipSummaryBuckets {
  count: number;
  byRole: Record<string, number>;
  byStatus: Record<string, number>;
}

export interface TenantMembershipInspectorResponse {
  tenant: TenantAdminSummary;
  members: TenantMembershipAdminRecord[];
  total: number;
  hasMore: boolean;
  stats: {
    filtered: MembershipSummaryBuckets;
    scanned: MembershipSummaryBuckets;
    snapshot?: TenantAdminSummary['membershipCounts'];
  };
  filters: {
    limit: number;
    role: TenantMembershipRole | 'all';
    status: string;
    search?: string;
  };
}

export interface TenantMembershipInspectorRequest {
  tenantId: string;
  limit?: number;
  role?: TenantMembershipRole | 'all';
  status?: string;
  search?: string;
}

export function fetchTenantMemberships(payload: TenantMembershipInspectorRequest) {
  return apiRequest<TenantMembershipInspectorResponse>('/admin/tenants/memberships', {
    method: 'POST',
    body: payload,
  });
}

export interface TenantMembershipRoleUpdateRequest {
  tenantId: string;
  userId: string;
  role: TenantMembershipRole;
  metadata?: {
    reason?: string;
    initiatedFrom?: 'web' | 'mobile' | 'system';
    actorName?: string;
  };
}

export interface TenantMembershipRoleUpdateResponse {
  ok: boolean;
  changed: boolean;
  membership: {
    id: string;
    tenantId: string;
    userId: string;
    role: TenantMembershipRole;
    status?: string;
    updatedAt?: string;
  };
}

export function updateTenantMembershipRole(payload: TenantMembershipRoleUpdateRequest) {
  return apiRequest<TenantMembershipRoleUpdateResponse>('/admin/tenants/memberships/role', {
    method: 'POST',
    body: payload,
    auth: 'master',
  });
}

export interface TenantInviteAdminRecord {
  id: string;
  tenantId: string;
  email?: string;
  role?: string;
  status?: string;
  issuedBy?: string;
  issuedAt?: string;
  expiresAt?: string;
  acceptedAt?: string;
  acceptedBy?: string;
  lastSentAt?: string;
  lastSentBy?: string;
  invitationMessage?: string;
}

export interface TenantInviteInspectorResponse {
  tenant: TenantAdminSummary;
  invites: TenantInviteAdminRecord[];
  total: number;
  hasMore: boolean;
  stats: {
    byStatus: Record<string, number>;
  };
  filters: {
    limit: number;
    status: string;
    search?: string;
  };
}

export interface TenantInviteInspectorRequest {
  tenantId: string;
  limit?: number;
  status?: string;
  search?: string;
}

export function fetchTenantInvites(payload: TenantInviteInspectorRequest) {
  return apiRequest<TenantInviteInspectorResponse>('/admin/tenants/invites', {
    method: 'POST',
    body: payload,
  });
}

export function resendTenantInvite(inviteId: string, tenantId: string) {
  return apiRequest('/notifications/tenant-invite', {
    method: 'POST',
    body: { tenantId, inviteId },
  });
}

export interface TenantAuditAdminRecord {
  id: string;
  tenantId: string;
  action: string;
  actorId?: string;
  actorEmail?: string;
  targetId?: string;
  targetType?: string;
  metadata?: Record<string, unknown>;
  createdAt?: string;
}

export interface TenantAuditInspectorResponse {
  tenant: TenantAdminSummary;
  entries: TenantAuditAdminRecord[];
  total: number;
  hasMore: boolean;
  stats: {
    byAction: Record<string, number>;
  };
  filters: {
    limit: number;
    action: string;
    search?: string;
  };
}

export interface TenantAuditInspectorRequest {
  tenantId: string;
  limit?: number;
  action?: string;
  search?: string;
}

export function fetchTenantAuditLogs(payload: TenantAuditInspectorRequest) {
  return apiRequest<TenantAuditInspectorResponse>('/admin/tenants/audit', {
    method: 'POST',
    body: payload,
  });
}

export interface NotificationHistoryEntry {
  id: string;
  tenantId?: string | null;
  tenantName?: string | null;
  adminEmail?: string | null;
  adminName?: string | null;
  title: string;
  body?: string;
  type: string;
  priority: string;
  deliveryMethod?: string;
  totalTargets: number;
  successfulDeliveries: number;
  failedDeliveries: number;
  failureReasonSummary?: Record<string, number>;
  onlineOnly?: boolean;
  sentAt?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface NotificationHistoryResponse {
  entries: NotificationHistoryEntry[];
  hasMore: boolean;
  nextCursor?: string;
}

export interface NotificationHistoryRequest {
  tenantId?: string;
  adminEmail?: string;
  limit?: number;
  cursor?: string;
}

export interface NotificationStatsResponse {
  windowDays: number;
  startDate: string;
  totalNotifications: number;
  totalRecipients: number;
  successfulRecipients: number;
  failedRecipients: number;
  averageSuccessRate: number;
  notificationsByType: Record<string, number>;
  notificationsByPriority: Record<string, number>;
  failureReasons: Record<string, number>;
  tenantBreakdown: Array<{ tenantId: string; tenantName?: string | null; count: number; failedDeliveries: number }>;
  lastSentAt?: string;
}

export interface NotificationStatsRequest {
  tenantId?: string;
  adminEmail?: string;
  days?: number;
}

export function fetchNotificationHistory(payload: NotificationHistoryRequest = {}) {
  return apiRequest<NotificationHistoryResponse>('/admin/notifications/history', {
    method: 'POST',
    body: payload,
    auth: 'master',
  });
}

export function fetchNotificationStats(payload: NotificationStatsRequest = {}) {
  return apiRequest<NotificationStatsResponse>('/admin/notifications/stats', {
    method: 'POST',
    body: payload,
    auth: 'master',
  });
}

export interface TenantQuotaOverridePayload {
  tenantId: string;
  quotas: {
    maxStudents?: number | null;
    maxStaff?: number | null;
    maxMonthlyReminders?: number | null;
    maxMonthlyWhatsappReminders?: number | null;
    maxMonthlySmsReminders?: number | null;
    maxMonthlyEmailReminders?: number | null;
    maxMonthlyVoiceReminders?: number | null;
    maxStorageMb?: number | null;
    maxMonthlyNoticePosts?: number | null;
  };
  note?: string;
}

export interface TenantQuotaOverrideResponse {
  ok: boolean;
  tenant: TenantAdminSummary;
}

export function updateTenantQuotas(payload: TenantQuotaOverridePayload) {
  return apiRequest<TenantQuotaOverrideResponse>('/admin/tenants/quotas', {
    method: 'POST',
    body: payload,
    auth: 'master',
  });
}

export interface TenantBillingPlanVariantOverridePayload {
  tenantId: string;
  planVariantId: string;
  note?: string;
  cancelExistingSubscription?: 'none' | 'immediate' | 'end_of_cycle';
}

export interface TenantBillingPlanVariantOverrideResponse {
  ok: boolean;
  tenant: TenantAdminSummary;
}

export function overrideTenantBillingPlanVariant(payload: TenantBillingPlanVariantOverridePayload) {
  return apiRequest<TenantBillingPlanVariantOverrideResponse>('/admin/tenants/billing/plan-variant', {
    method: 'POST',
    body: payload,
    auth: 'master',
  });
}

export function searchTenants(
  payload: { query?: string; limit?: number },
  options?: { signal?: AbortSignal },
) {
  return apiRequest<TenantSearchResponse>('/admin/tenants/search', {
    method: 'POST',
    body: payload,
    auth: 'master',
    signal: options?.signal,
  });
}

export interface SmsPayload {
  to: string;
  message: string;
}

export function sendSms(payload: SmsPayload) {
  return apiRequest('/twilio/sms', { method: 'POST', body: payload });
}

export interface VoiceCallPayload {
  to: string;
  message: string;
  language?: 'english' | 'hindi' | 'both';
  voice?: string;
  hindiVoice?: string;
  englishVoice?: string;
  pauseSeconds?: number;
}

export function sendVoiceCall(payload: VoiceCallPayload) {
  return apiRequest('/twilio/voice-call', { method: 'POST', body: payload });
}

export type ExpoPushMessage = {
  to: string | string[];
  title?: string;
  body?: string;
  data?: Record<string, unknown>;
  sound?: string;
  subtitle?: string;
  channelId?: string;
  priority?: 'default' | 'normal' | 'high';
  ttl?: number;
  expiration?: number | string;
  badge?: number;
  mutableContent?: boolean;
  categoryId?: string;
  collapseId?: string;
} & Record<string, unknown>;

export type ExpoPushBatchPayload = {
  messages: ExpoPushMessage[];
  dryRun?: boolean;
};

export type ExpoPushPayload = ExpoPushMessage | ExpoPushBatchPayload;

export type TenantScopedExpoPushPayload = ExpoPushPayload & { tenantId: string };

export function proxyExpoPush(payload: TenantScopedExpoPushPayload) {
  return apiRequest('/notifications/push', { method: 'POST', body: payload });
}

export interface TeamMembershipPayload {
  tenantId: string;
  action: 'added' | 'removed' | 'role_changed';
  targetEmail: string;
  targetRole?: 'user' | 'admin';
  previousRole?: 'user' | 'admin';
  metadata?: {
    displayName?: string;
    reason?: string;
    initiatedFrom?: 'web' | 'mobile' | 'system';
    actorName?: string;
  };
}

export function sendTeamMembershipEvent(payload: TeamMembershipPayload) {
  return apiRequest('/notifications/team-membership', { method: 'POST', body: payload });
}

export interface ChatMessagePayload {
  recipientId: string;
  tenantId: string;
  text?: string;
  isSpecial?: boolean;
  fileUrl?: string;
  fileName?: string;
  fileType?: string;
  fileSize?: number;
  thumbnailUrl?: string;
  attachments?: Array<{
    url: string;
    fileName: string;
    fileType: string;
    fileSize?: number;
    thumbnailUrl?: string;
  }>;
  sticker?: {
    url: string;
    name: string;
    pack?: string;
    width?: number;
    height?: number;
  };
  gif?: {
    url: string;
    thumbnailUrl?: string;
    width?: number;
    height?: number;
    title?: string;
    source?: string;
  };
  delivered?: boolean;
  read?: boolean;
}

export function sendChatMessage(payload: ChatMessagePayload) {
  return apiRequest('/chat/messages', { method: 'POST', body: payload });
}

export function editChatMessage(id: string, payload: { text: string; tenantId: string }) {
  return apiRequest(`/chat/messages/${id}`, { method: 'PATCH', body: payload });
}

export function deleteChatMessage(id: string, tenantId: string) {
  return apiRequest(`/chat/messages/${id}?tenantId=${encodeURIComponent(tenantId)}`, {
    method: 'DELETE',
  });
}

export interface ChatDeltaRequest {
  userEmail: string;
  partnerEmail: string;
  tenantId: string;
  direction?: 'latest' | 'older' | 'newer';
  limit?: number;
  cursor?: {
    timestamp?: string;
    messageId?: string;
  };
}

export function fetchChatDelta(payload: ChatDeltaRequest) {
  return apiRequest('/chat/delta', { method: 'POST', body: payload });
}

export type UsageMetricKey = 'students' | 'staff' | 'reminders' | 'storage' | 'noticePosts';

export interface UsageStorageSource {
  label: string;
  bytes: number;
}

export interface UsageDiagnostics {
  warnings?: string[];
  generatedAt?: string;
}

export interface UsageMetricStatus {
  value: number;
  limit: number;
  percentage: number;
  status: UsageStatus;
}

export type UsageMetricStatusMap = Partial<Record<UsageMetricKey, UsageMetricStatus>>;

export interface UsageAlertRecord {
  id: string;
  metric: UsageMetricKey;
  type: 'warning' | 'critical';
  createdAt: string;
  acknowledgedAt?: string | null;
  details?: string;
  value?: number;
  limit?: number;
  ratio?: number;
}

export interface UsageSummaryResponse {
  tenantId?: string;
  month: string;
  planId: PlanId;
  planLimits: PlanLimits;
  students: number;
  studentsAdded: number;
  staff: number;
  reminders: {
    total: number;
    whatsapp: number;
    sms: number;
    email: number;
    voice?: number;
    other?: number;
  };
  paymentsReceived?: {
    count: number;
    amount: number;
  };
  noticePosts: number;
  deviceActions: number;
  chatMessages: number | null;
  storageBytes: number;
  storageSources: UsageStorageSource[];
  alerts?: UsageAlertRecord[];
  metricsVersion?: number;
  lastRefreshedAt?: string;
  diagnostics?: UsageDiagnostics;
  statuses: UsageMetricStatusMap;
}

export interface UsageHistoryPoint {
  month: string;
  students: number;
  studentsAdded?: number;
  staff: number;
  remindersTotal: number;
  remindersWhatsApp?: number;
  remindersSms?: number;
  remindersEmail?: number;
  storageBytes: number;
  noticePosts?: number;
  deviceActions?: number;
  chatMessages?: number | null;
  paymentsReceivedCount?: number;
  paymentsReceivedAmount?: number;
}

function buildUsageMetricStatus(value: number, limit: number): UsageMetricStatus {
  return {
    value,
    limit,
    percentage: getUsagePercentage(value, limit),
    status: getUsageStatus(value, limit),
  };
}

function buildUsageStatuses(summary: UsageSummaryResponse): UsageMetricStatusMap {
  const limits = summary.planLimits ?? getPlanLimits(summary.planId);
  return {
    students: buildUsageMetricStatus(summary.students, limits.students),
    staff: buildUsageMetricStatus(summary.staff, limits.staffSeats),
    reminders: buildUsageMetricStatus(summary.reminders.total, limits.reminders.total),
    storage: buildUsageMetricStatus(summary.storageBytes, limits.storageBytes),
    noticePosts: buildUsageMetricStatus(summary.noticePosts, limits.noticePosts),
  };
}

function buildUsageFallback(planId: PlanId = 'free'): UsageSummaryResponse {
  const planLimits = getPlanLimits(planId);
  const summary: UsageSummaryResponse = {
    planId,
    planLimits,
    month: new Date().toISOString().slice(0, 7),
    students: 0,
    studentsAdded: 0,
    staff: 0,
    reminders: {
      total: 0,
      whatsapp: 0,
      sms: 0,
      email: 0,
      voice: 0,
      other: 0,
    },
    noticePosts: 0,
    deviceActions: 0,
    chatMessages: 0,
    storageBytes: 0,
    storageSources: [],
    alerts: [],
    metricsVersion: 1,
    lastRefreshedAt: new Date().toISOString(),
    diagnostics: { warnings: ['Usage data not yet available'] },
    statuses: {},
  };
  summary.statuses = buildUsageStatuses(summary);
  return summary;
}

export async function fetchUsageSummary(params: { tenantId?: string; month?: string; planId?: PlanId } = {}) {
  try {
    return await apiRequest<UsageSummaryResponse>('/usage/current', { query: params });
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) {
      return buildUsageFallback(params.planId ?? 'free');
    }
    throw error;
  }
}

export async function fetchUsageHistory(params: { tenantId?: string; months?: number } = {}) {
  return apiRequest<UsageHistoryPoint[]>('/usage/history', { query: params });
}

export function acknowledgeUsageAlert(alertId: string, payload: { tenantId: string }) {
  return apiRequest(`/usage/alerts/${alertId}/ack`, { method: 'POST', body: payload });
}

export interface BillingInvoiceRecord {
  id: string;
  invoiceNumber?: string;
  amountInr: number;
  status: 'paid' | 'open' | 'failed' | 'void' | 'uncollectible';
  issuedAt?: string;
  dueAt?: string;
  downloadUrl?: string;
  provider?: string;
}

export type BillingHistoryCursor = {
  at: string;
  id: string;
};

export type BillingHistoryResponse = {
  tenantId: string;
  invoices: BillingInvoiceRecord[];
  changes: Array<{ id: string; action: string; actorEmail?: string; createdAt?: string; metadata?: Record<string, unknown> }>;
  totals?: { invoices?: number; changes?: number };
  matchingTotals?: { invoices?: number; changes?: number };
  pageInfo?: {
    invoices: { nextCursor?: BillingHistoryCursor };
    changes: { nextCursor?: BillingHistoryCursor };
  };
};

export interface BillingSummaryResponse {
  tenantId?: string;
  planId: PlanId;
  planVariantId?: string;
  status: 'trial' | 'active' | 'delinquent' | 'canceled';
  renewalDate?: string;
  checkoutRequired?: boolean;
  subscriptionProvider?: 'razorpay' | 'google_play' | 'unknown';
  subscriptionProviderStatus?: string;
  subscriptionId?: string;
  cancelAtCycleEnd?: boolean;
  invoices: BillingInvoiceRecord[];
}

function buildBillingFallback(planId: PlanId = 'free'): BillingSummaryResponse {
  const isFree = planId === 'free';
  return {
    planId,
    status: isFree ? 'trial' : 'active',
    checkoutRequired: !isFree,
    invoices: [],
  };
}

export async function fetchBillingSummary(params: { tenantId?: string; planId?: PlanId } = {}) {
  try {
    return await apiRequest<BillingSummaryResponse>('/billing/summary', { query: params });
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) {
      return buildBillingFallback(params.planId ?? 'free');
    }
    throw error;
  }
}

export async function fetchBillingHistory(
  params: {
    tenantId?: string;
    pageSize?: number;
    limitInvoices?: number;
    cancelExistingSubscription?: 'none' | 'immediate' | 'end_of_cycle';
    limitChanges?: number;
    cursorInvoiceAt?: string;
    cursorInvoiceId?: string;
    cursorChangeAt?: string;
    cursorChangeId?: string;
    includeTotals?: boolean;
    invoiceStatus?: BillingInvoiceRecord['status'];
  } = {}
) {
  return apiRequest<BillingHistoryResponse>('/billing/history', { query: params });
}

export interface BillingInvoiceDownloadUrlResponse {
  ok: true;
  downloadUrl: string;
}

export function fetchBillingInvoiceDownloadUrl(query: { tenantId: string; invoiceId: string; force?: boolean }) {
  return apiRequest<BillingInvoiceDownloadUrlResponse>('/billing/invoice/download-url', { query });
}

export interface BillingCheckoutPayload {
  tenantId: string;
  planId: PlanId;
  provider?: 'stripe' | 'razorpay';
  successUrl?: string;
  cancelUrl?: string;
  metadata?: Record<string, string>;
}

export interface BillingCheckoutResponse {
  checkoutUrl: string;
  provider: string;
  sessionId?: string;
}

export async function startBillingCheckout(payload: BillingCheckoutPayload) {
  try {
    return await apiRequest<BillingCheckoutResponse>('/billing/checkout', { method: 'POST', body: payload });
  } catch (error) {
    if (error instanceof ApiError) {
      if (error.status === 404) {
        return {
          checkoutUrl: '#',
          provider: payload.provider ?? 'stripe',
          sessionId: 'preview-only',
        } satisfies BillingCheckoutResponse;
      }

      if (error.status === 409 && error.data && typeof error.data === 'object') {
        const data = error.data as { checkoutUrl?: unknown; provider?: unknown; sessionId?: unknown };
        const checkoutUrl = typeof data.checkoutUrl === 'string' ? data.checkoutUrl : '';
        if (checkoutUrl) {
          const provider = typeof data.provider === 'string' ? data.provider : payload.provider ?? 'razorpay';
          const sessionId = typeof data.sessionId === 'string' ? data.sessionId : undefined;
          return {
            checkoutUrl,
            provider,
            ...(sessionId ? { sessionId } : {}),
          } satisfies BillingCheckoutResponse;
        }
      }
    }
    throw error;
  }
}
// ---------------------------------------------------------------------------
// Device Console — Device Admin API client wrappers
// ---------------------------------------------------------------------------
//
// Typed wrappers over the 13 `POST /admin/tenants/devices/...` endpoints
// registered in `backend-runtime/src/app.ts` and orchestrated by
// `backend-runtime/src/deviceAdminService.ts`. All calls use `auth: 'master'`
// (mirroring `fetchTenantUserDevices`) and are POSTs with a JSON body.
//
// The record/result interfaces below are LOCAL MIRRORS of the backend's
// `DeviceAdminRecord`, `DeviceCounts`, `DeviceActionOutcome`, `AuditEntryRecord`,
// `FetchHistoryResult`, and `FetchTimelineResult` types. The admin console is a
// separate package, so they are re-declared here (not imported from
// `backend-runtime/src`) and kept field-for-field aligned with that service.
//
// Errors surface as `ApiError` (thrown by `apiRequest`), which carries the HTTP
// `status` and parsed `data` so callers can branch on the backend error codes
// (e.g. `not_authorized`, `validation_failed`, `device_not_found`,
// `already_deleted`, `not_deleted`, `active_ban_exists`, `no_active_ban`,
// `tenant_scope_violation`, `too_many_targets`, `invalid_reason`,
// `invalid_expiration`, `invalid_title`, `invalid_message`, `empty_recipients`,
// `signal_write_failed`, `delete_rolled_back`, `history_failed`).

/** Device form factor (mirrors `DeviceAdminRecord.deviceType`). */
export type DeviceType = 'mobile' | 'web' | 'tablet';

/** Logout classification (mirrors `DeviceAdminRecord.logoutType`). */
export type DeviceLogoutType = 'manual' | 'forced' | 'auto';

/** Expo push token sync status (mirrors `DeviceAdminRecord.pushTokenStatus`). */
export type DevicePushTokenStatus = 'synced' | 'missing' | 'requested' | 'unknown';

/** Web push subscription status (mirrors `DeviceAdminRecord.webPushStatus`). */
export type DeviceWebPushStatus =
  | 'subscribed'
  | 'unsubscribed'
  | 'unsupported'
  | 'permission_denied'
  | 'sync_required'
  | 'error';

/** The ten device filters surfaced by the Device Console (Requirement 5.1). */
export type DeviceFilter =
  | 'all'
  | 'online'
  | 'offline'
  | 'web'
  | 'mobile'
  | 'tablet'
  | 'deleted'
  | 'logged_out'
  | 'force_logged_out'
  | 'hard_banned';

/** The sort options offered by the Device Console (Requirement 5.3). */
export type DeviceSort = 'name' | 'lastSeen' | 'deviceType' | 'status';

/** Notification priority accepted by the notify endpoint. */
export type DeviceNotifyPriority = 'high' | 'normal' | 'low';

/** Tenant membership summary as stored on a device document. */
export interface DeviceTenantMembership {
  tenantId: string;
  role?: string;
  status?: string;
}

/** Web push subscription shape (mirrors `DeviceAdminRecord.webPushSubscription`). */
export interface DeviceWebPushSubscription {
  endpoint: string;
  expirationTime?: number | null;
  keys: {
    p256dh: string;
    auth: string;
  };
}

/**
 * Projected device record surfaced by the Device Admin API. Local mirror of the
 * backend `DeviceAdminRecord`: timestamp fields are ISO 8601 strings, with
 * `*Ms` epoch-ms companions where deterministic ordering/classification matters.
 */
export interface DeviceAdminRecord {
  // Identity
  deviceId: string;
  deviceType?: DeviceType;

  // Hardware / model metadata
  deviceName?: string;
  modelName?: string;
  manufacturer?: string;
  brand?: string;

  // Platform / OS metadata
  platformOS?: string;
  osName?: string;
  osVersion?: string;

  // Browser metadata (web only)
  browserName?: string;
  browserVersion?: string;
  userAgent?: string;

  // Network metadata
  ipAddress?: string;
  networkType?: string;
  carrierName?: string;
  countryCode?: string;

  // Presence / activity
  lastSeen?: string | null;
  lastSeenMs?: number | null;
  isOnline?: boolean;
  sessionActive?: boolean;
  lastActivityType?: string;
  logoutType?: DeviceLogoutType;

  // Soft-delete provenance
  isDeleted?: boolean;
  deletedAt?: string | null;
  deletedBy?: string;
  deletedByName?: string;
  deletionReason?: string;
  isRestored?: boolean;
  restoredAt?: string | null;

  // Force-logout provenance
  forcedLogoutBy?: string;
  forcedLogoutByName?: string;
  forcedLogoutAt?: string | null;
  forcedLogoutReason?: string;
  logoutSignal?: boolean;

  // Ban state
  isHardBanned?: boolean;

  // Tenant scoping
  tenantIds?: string[];
  activeTenantId?: string | null;
  lastTenantId?: string | null;
  tenantMemberships?: DeviceTenantMembership[];

  // Owner attribution (derived from the parent `user_devices/{email}` doc)
  ownerEmail?: string | null;
  ownerDisplayName?: string | null;

  // Push targeting
  expoPushToken?: string;
  webPushSubscription?: DeviceWebPushSubscription;
  pushTokenStatus?: DevicePushTokenStatus;
  webPushStatus?: DeviceWebPushStatus;
}

/** Total / online / offline device counts for a tenant (mirrors `DeviceCounts`). */
export interface DeviceCounts {
  total: number;
  online: number;
  offline: number;
}

/** A single notification / bulk-action recipient. */
export interface DeviceTarget {
  email: string;
  deviceId: string;
}

/**
 * Per-target outcome for a bulk/notify action (mirrors `DeviceActionOutcome`).
 * `ok` marks a successful delivery (notify) or force-logout (bulk); `error`
 * carries a stable code or message when `ok` is false.
 */
export interface DeviceActionOutcome {
  email: string;
  deviceId: string;
  ok: boolean;
  error?: string;
}

/** Audit outcome classification (mirrors backend `DeviceAuditOutcome`). */
export type DeviceAuditOutcome = 'success' | 'partial' | 'failure';

/**
 * A single audit entry surfaced by the history/timeline reads (local mirror of
 * the backend `AuditEntryRecord`). `id` doubles as the stable tie-break key for
 * equal `actionTimeMs`; `actionTimeMs` is the primary sort key and `createdAt`
 * is an ISO 8601 timestamp with timezone.
 */
export interface AuditEntryRecord {
  id: string;
  tenantId: string;
  action: string;
  actorId?: string;
  actorEmail?: string;
  actorName?: string;
  targetDeviceId?: string;
  targetUserEmail?: string;
  reason?: string;
  affectedCount?: number;
  outcome?: DeviceAuditOutcome;
  metadata?: Record<string, unknown>;
  actionTimeMs: number;
  createdAt: string;
}

/** Request body for {@link fetchTenantDevices} (#1 list/search/filter/sort). */
export interface DeviceListRequest {
  tenantId: string;
  search?: string;
  filter?: DeviceFilter;
  sort?: DeviceSort;
  hideInactive?: boolean;
  limit?: number;
  cursor?: string;
}

/**
 * Success response for {@link fetchTenantDevices} (flat devices + counts).
 *
 * `counts` always reflect the full tenant set; `devices` is a single page of
 * the ordered result. `hasMore` / `nextCursor` implement result-set pagination
 * (Recommendation #2): pass `nextCursor` back as {@link DeviceListRequest.cursor}
 * to load the following page.
 */
export interface DeviceListResponse {
  ok: true;
  tenantId: string;
  counts: DeviceCounts;
  devices: DeviceAdminRecord[];
  hasMore?: boolean;
  nextCursor?: string;
}

/** Success response for {@link fetchDeviceDetail} (#2). */
export interface DeviceDetailResponse {
  ok: true;
  device: DeviceAdminRecord;
}

/** Success response for {@link forceLogoutAllUserDevices} (#4). */
export interface ForceLogoutAllResponse {
  ok: true;
  affected: number;
}

/** Success response for {@link bulkForceLogoutDevices} (#5). */
export interface BulkForceLogoutResponse {
  ok: true;
  succeeded: number;
  failed: number;
  results: DeviceActionOutcome[];
}

/** Success response for {@link banDevice} (#6). */
export interface BanDeviceResponse {
  ok: true;
  banId: string;
}

/** Success response for {@link notifyDevices} (#11). */
export interface NotifyDevicesResponse {
  ok: true;
  successful: number;
  failed: number;
  results: DeviceActionOutcome[];
}

/** Success response for {@link fetchDeviceHistory} (#12). */
export interface DeviceHistoryResponse {
  ok: true;
  entries: AuditEntryRecord[];
  hasMore: boolean;
  nextCursor?: string;
}

/** Success response for {@link fetchDeviceTimeline} (#13). */
export interface DeviceTimelineResponse {
  ok: true;
  entries: AuditEntryRecord[];
}

/** Generic `{ ok: true }` acknowledgement returned by the action endpoints. */
export interface DeviceActionAck {
  ok: true;
}

/** #1 — List/search/filter/sort a tenant's devices with online/offline counts. */
export function fetchTenantDevices(payload: DeviceListRequest) {
  return apiRequest<DeviceListResponse>('/admin/tenants/devices', {
    method: 'POST',
    body: payload,
    auth: 'master',
  });
}

/** #2 — Full device detail + provenance for one device. */
export function fetchDeviceDetail(payload: { tenantId: string; email: string; deviceId: string }) {
  return apiRequest<DeviceDetailResponse>('/admin/tenants/devices/detail', {
    method: 'POST',
    body: payload,
    auth: 'master',
  });
}

/** #3 — Force logout a single device. */
export function forceLogoutDevice(payload: {
  tenantId: string;
  email: string;
  deviceId: string;
  reason?: string;
}) {
  return apiRequest<DeviceActionAck>('/admin/tenants/devices/force-logout', {
    method: 'POST',
    body: payload,
    auth: 'master',
  });
}

/** #4 — Force logout all active in-tenant devices of a user. */
export function forceLogoutAllUserDevices(payload: {
  tenantId: string;
  email: string;
  reason?: string;
}) {
  return apiRequest<ForceLogoutAllResponse>('/admin/tenants/devices/force-logout-all', {
    method: 'POST',
    body: payload,
    auth: 'master',
  });
}

/** #5 — Bulk force-logout up to 500 selected devices. */
export function bulkForceLogoutDevices(payload: {
  tenantId: string;
  targets: DeviceTarget[];
  reason?: string;
}) {
  return apiRequest<BulkForceLogoutResponse>('/admin/tenants/devices/bulk/force-logout', {
    method: 'POST',
    body: payload,
    auth: 'master',
  });
}

/** #6 — Create a hard ban for a single device by fingerprint. */
export function banDevice(payload: {
  tenantId: string;
  email: string;
  deviceId: string;
  reason: string;
  expiresAt?: string | number | null;
}) {
  return apiRequest<BanDeviceResponse>('/admin/tenants/devices/ban', {
    method: 'POST',
    body: payload,
    auth: 'master',
  });
}

/** #7 — Remove an active ban and restore access for a single device. */
export function unbanDevice(payload: {
  tenantId: string;
  email: string;
  deviceId: string;
  reason?: string;
}) {
  return apiRequest<DeviceActionAck>('/admin/tenants/devices/unban', {
    method: 'POST',
    body: payload,
    auth: 'master',
  });
}

/** #8 — Soft-delete a single device (records a force-logout signal). */
export function deleteDevice(payload: {
  tenantId: string;
  email: string;
  deviceId: string;
  reason: string;
}) {
  return apiRequest<DeviceActionAck>('/admin/tenants/devices/delete', {
    method: 'POST',
    body: payload,
    auth: 'master',
  });
}

/** #9 — Restore a soft-deleted device. */
export function restoreDevice(payload: {
  tenantId: string;
  email: string;
  deviceId: string;
  reason?: string;
}) {
  return apiRequest<DeviceActionAck>('/admin/tenants/devices/restore', {
    method: 'POST',
    body: payload,
    auth: 'master',
  });
}

/** #10 — Permanently delete a device + related tracking records (atomic). */
export function permanentlyDeleteDevice(payload: {
  tenantId: string;
  email: string;
  deviceId: string;
  reason: string;
}) {
  return apiRequest<DeviceActionAck>('/admin/tenants/devices/permanent-delete', {
    method: 'POST',
    body: payload,
    auth: 'master',
  });
}

/** #11 — Compose + send a notification to selected devices. */
export function notifyDevices(payload: {
  tenantId: string;
  title: string;
  body: string;
  targets: DeviceTarget[];
  priority?: DeviceNotifyPriority;
}) {
  return apiRequest<NotifyDevicesResponse>('/admin/tenants/devices/notify', {
    method: 'POST',
    body: payload,
    auth: 'master',
  });
}

/** #12 — Tenant-scoped action + notification history (most-recent-first). */
export function fetchDeviceHistory(payload: {
  tenantId: string;
  limit?: number;
  cursor?: string;
  action?: string;
}) {
  return apiRequest<DeviceHistoryResponse>('/admin/tenants/devices/history', {
    method: 'POST',
    body: payload,
    auth: 'master',
  });
}

/** #13 — Per-device activity timeline (oldest-first, stable tie-break). */
export function fetchDeviceTimeline(payload: { tenantId: string; email: string; deviceId: string }) {
  return apiRequest<DeviceTimelineResponse>('/admin/tenants/devices/timeline', {
    method: 'POST',
    body: payload,
    auth: 'master',
  });
}
