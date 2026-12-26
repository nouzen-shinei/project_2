import type {
  DailyQuoteHistoryEntry,
  DailyQuoteHistoryRequest,
  DailyQuoteHistorySortField,
  DailyQuoteHistoryTimeOfDay,
  DailyQuoteRunStatus,
  DailyQuoteRunTrigger,
} from '../../lib/apiClient';

/** react-query key prefix shared by the history panel and the trigger form. */
export const QUOTE_HISTORY_QUERY_KEY = 'daily-quote-history';
export const PAGE_SIZE_OPTIONS = [10, 25, 50, 100] as const;
export const WINDOW_PRESETS = [
  { value: '1', label: 'Last 24 hours' },
  { value: '7', label: 'Last 7 days' },
  { value: '30', label: 'Last 30 days' },
  { value: '90', label: 'Last 90 days' },
  { value: '180', label: 'Last 180 days' },
  { value: '365', label: 'Last 365 days' },
  { value: 'custom', label: 'Custom range' },
] as const;
export type WindowPreset = (typeof WINDOW_PRESETS)[number]['value'];

export const STATUS_OPTIONS: Array<{ value: DailyQuoteRunStatus; label: string }> = [
  { value: 'success', label: 'Success' },
  { value: 'partial', label: 'Partial' },
  { value: 'failed', label: 'Failed' },
  { value: 'no_recipients', label: 'No recipients' },
];
export const SORT_OPTIONS: Array<{ value: DailyQuoteHistorySortField; label: string }> = [
  { value: 'startedAt', label: 'Run time' },
  { value: 'sent', label: 'Sent' },
  { value: 'failed', label: 'Failed' },
  { value: 'attempted', label: 'Attempted' },
  { value: 'successRate', label: 'Success rate' },
  { value: 'durationMs', label: 'Duration' },
  { value: 'author', label: 'Author' },
];

export interface QuoteHistoryFilters {
  windowPreset: WindowPreset;
  /** yyyy-mm-dd, used when windowPreset === 'custom'. */
  fromDate: string;
  toDate: string;
  scope: 'all' | 'global' | 'tenant';
  tenantId: string;
  statuses: DailyQuoteRunStatus[];
  trigger: '' | DailyQuoteRunTrigger;
  timeOfDay: '' | DailyQuoteHistoryTimeOfDay;
  source: string;
  category: string;
  dryRun: 'include' | 'exclude' | 'only';
}

export const DEFAULT_FILTERS: QuoteHistoryFilters = {
  windowPreset: '30',
  fromDate: '',
  toDate: '',
  scope: 'all',
  tenantId: '',
  statuses: [],
  trigger: '',
  timeOfDay: '',
  source: '',
  category: '',
  dryRun: 'include',
};

export interface QuoteHistorySort {
  sortBy: DailyQuoteHistorySortField;
  sortDir: 'asc' | 'desc';
}
export const DEFAULT_SORT: QuoteHistorySort = { sortBy: 'startedAt', sortDir: 'desc' };

/** Local-midnight boundaries for a yyyy-mm-dd date input. */
function localDayBoundary(value: string, end: boolean): string | undefined {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return undefined;
  const [y, m, d] = value.split('-').map(Number);
  const date = end ? new Date(y, m - 1, d, 23, 59, 59, 999) : new Date(y, m - 1, d, 0, 0, 0, 0);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

/**
 * Builds the API request from UI state. Empty filters are omitted so equal
 * requests produce equal react-query keys (and equal backend cache keys).
 */
export function buildHistoryRequest(params: {
  filters: QuoteHistoryFilters;
  search: string;
  sort: QuoteHistorySort;
  page: number;
  pageSize: number;
}): DailyQuoteHistoryRequest {
  const { filters, sort } = params;
  const request: DailyQuoteHistoryRequest = {
    sortBy: sort.sortBy,
    sortDir: sort.sortDir,
    page: Math.max(1, Math.floor(params.page)),
    pageSize: params.pageSize,
  };
  if (filters.windowPreset === 'custom') {
    const from = localDayBoundary(filters.fromDate, false);
    const to = localDayBoundary(filters.toDate, true);
    if (from) request.from = from;
    if (to) request.to = to;
    if (!from && !to) request.days = 30;
  } else {
    request.days = Number(filters.windowPreset);
  }
  const search = params.search.trim();
  if (search) request.search = search;
  const tenantId = filters.tenantId.trim();
  if (filters.scope === 'global') request.scope = 'global';
  if (filters.scope === 'tenant' && tenantId) {
    request.scope = 'tenant';
    request.tenantId = tenantId;
  }
  if (filters.statuses.length) request.statuses = [...filters.statuses].sort();
  if (filters.trigger) request.triggers = [filters.trigger];
  if (filters.timeOfDay) request.timesOfDay = [filters.timeOfDay];
  if (filters.source) request.sources = [filters.source];
  if (filters.category) request.categories = [filters.category];
  if (filters.dryRun !== 'include') request.dryRun = filters.dryRun;
  return request;
}

/** Returns a custom-range validation message, or null when the range is usable. */
export function validateCustomRange(filters: QuoteHistoryFilters): string | null {
  if (filters.windowPreset !== 'custom') return null;
  if (!filters.fromDate && !filters.toDate) return 'Pick a start or end date.';
  if (filters.fromDate && filters.toDate && filters.fromDate > filters.toDate) {
    return 'The start date is after the end date.';
  }
  const from = localDayBoundary(filters.fromDate, false);
  const to = localDayBoundary(filters.toDate, true);
  if (from && to && Date.parse(to) - Date.parse(from) > 366 * 24 * 60 * 60 * 1000) {
    return 'Custom ranges can span at most 366 days.';
  }
  return null;
}

/**
 * Page numbers to render around the current page. `null` marks a gap.
 * Always includes the first and last page.
 */
export function pageWindow(current: number, total: number, radius = 1): Array<number | null> {
  if (total <= 1) return [1];
  const pages = new Set<number>([1, total]);
  for (let p = current - radius; p <= current + radius; p += 1) {
    if (p >= 1 && p <= total) pages.add(p);
  }
  const sorted = [...pages].sort((a, b) => a - b);
  const out: Array<number | null> = [];
  sorted.forEach((p, i) => {
    if (i > 0 && p - sorted[i - 1] > 1) out.push(null);
    out.push(p);
  });
  return out;
}

/**
 * CSV cell escaping. Quotes come from third-party APIs, so a value starting
 * with = + - @ (or tab / CR) is prefixed with ' to stop spreadsheet apps from
 * evaluating it as a formula.
 */
export function csvCell(value: unknown): string {
  if (value === undefined || value === null) return '""';
  let text = String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
}

export const CSV_COLUMNS: Array<{ label: string; value: (entry: DailyQuoteHistoryEntry) => unknown }> = [
  { label: 'Run ID', value: (e) => e.id },
  { label: 'Started At (UTC)', value: (e) => e.startedAt },
  { label: 'Completed At (UTC)', value: (e) => e.completedAt },
  { label: 'Duration (ms)', value: (e) => e.durationMs },
  { label: 'Status', value: (e) => e.status },
  { label: 'Trigger', value: (e) => e.trigger },
  { label: 'Reason', value: (e) => e.reason },
  { label: 'Time of Day', value: (e) => e.timeOfDay },
  { label: 'Scope', value: (e) => e.tenantId ?? 'global' },
  { label: 'Dry Run', value: (e) => (e.dryRun ? 'yes' : 'no') },
  { label: 'Quote', value: (e) => e.quote.text },
  { label: 'Author', value: (e) => e.quote.author },
  { label: 'Category', value: (e) => e.quote.category },
  { label: 'Source', value: (e) => e.quote.source },
  { label: 'Devices Scanned', value: (e) => e.counts.totalDevices },
  { label: 'Attempted', value: (e) => e.counts.attempted },
  { label: 'Sent', value: (e) => e.counts.sent },
  { label: 'Failed', value: (e) => e.counts.failed },
  { label: 'Success %', value: (e) => e.successRate },
  { label: 'Triggered By', value: (e) => e.triggeredBy?.email ?? e.triggeredBy?.uid ?? '' },
  { label: 'Error', value: (e) => e.error },
];

export function buildHistoryCsv(entries: DailyQuoteHistoryEntry[], metadata: Array<[string, string]>): string {
  const lines = metadata.map(([key, value]) => `${csvCell(key)},${csvCell(value)}`);
  if (lines.length) lines.push('');
  lines.push(CSV_COLUMNS.map((column) => csvCell(column.label)).join(','));
  for (const entry of entries) {
    lines.push(CSV_COLUMNS.map((column) => csvCell(column.value(entry))).join(','));
  }
  return lines.join('\n');
}

export function formatDuration(ms: number | null): string {
  if (ms === null) return '—';
  if (ms < 1000) return `${ms} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  return `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`;
}

export function formatDateTime(value: string | null | undefined): string {
  if (!value) return '—';
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? value : parsed.toLocaleString();
}

export function statusLabel(status: DailyQuoteRunStatus): string {
  return STATUS_OPTIONS.find((option) => option.value === status)?.label ?? status;
}

/** Badge class for a run status, reusing the console's existing badge colours. */
export function statusBadgeClass(status: DailyQuoteRunStatus): string {
  switch (status) {
    case 'success':
      return 'badge online';
    case 'partial':
      return 'badge warning';
    case 'failed':
      return 'badge offline';
    default:
      return 'badge priority-normal';
  }
}

export function countActiveFilters(filters: QuoteHistoryFilters, search: string): number {
  let count = 0;
  if (search.trim()) count += 1;
  if (filters.windowPreset !== DEFAULT_FILTERS.windowPreset) count += 1;
  if (filters.scope !== 'all') count += 1;
  if (filters.statuses.length) count += 1;
  if (filters.trigger) count += 1;
  if (filters.timeOfDay) count += 1;
  if (filters.source) count += 1;
  if (filters.category) count += 1;
  if (filters.dryRun !== 'include') count += 1;
  return count;
}
