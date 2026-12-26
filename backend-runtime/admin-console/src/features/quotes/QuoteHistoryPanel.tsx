import { Fragment, useCallback, useEffect, useMemo, useState } from 'react';
import type { DailyQuoteHistoryResponse } from '../../lib/apiClient';
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  Download,
  RefreshCcw,
  Search,
  X,
} from 'lucide-react';
import { SectionCard } from '../../components/SectionCard';
import {
  ApiError,
  fetchDailyQuoteHistory,
  fetchDailyQuoteHistoryDetail,
  type DailyQuoteHistoryEntry,
  type DailyQuoteHistoryRequest,
  type DailyQuoteHistorySortField,
} from '../../lib/apiClient';
import { formatNumber } from '../../lib/metrics';
import { useConfigStore, type ConfigState } from '../../store/configStore';
import {
  DEFAULT_FILTERS,
  DEFAULT_SORT,
  PAGE_SIZE_OPTIONS,
  QUOTE_HISTORY_QUERY_KEY,
  SORT_OPTIONS,
  STATUS_OPTIONS,
  WINDOW_PRESETS,
  buildHistoryCsv,
  buildHistoryRequest,
  countActiveFilters,
  formatDateTime,
  formatDuration,
  pageWindow,
  statusBadgeClass,
  statusLabel,
  validateCustomRange,
  type QuoteHistoryFilters,
  type QuoteHistorySort,
  type WindowPreset,
} from './quoteHistoryUtils';

const SEARCH_DEBOUNCE_MS = 300;
const STALE_MS = 30_000;
const EXPORT_PAGE_SIZE = 100;
const EXPORT_MAX_ROWS = 5000;

function useDebouncedValue<T>(value: T, delayMs: number): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), delayMs);
    return () => clearTimeout(timer);
  }, [value, delayMs]);
  return debounced;
}

function describeError(error: unknown): string {
  if (error instanceof ApiError) {
    const code = (error.data as { error?: unknown } | null)?.error;
    if (error.status === 403) return 'This credential is not an operator. Use the master key or an issued console token.';
    if (code === 'window_too_large') return 'The date range is too large (366 days max).';
    if (code === 'invalid_window') return 'The date range is invalid.';
    return `Request failed (${error.status}${typeof code === 'string' ? `: ${code}` : ''}).`;
  }
  return error instanceof Error ? error.message : 'Unable to load quote history.';
}

function downloadCsv(content: string, fileName: string) {
  const blob = new Blob([content], { type: 'text/csv;charset=utf-8;' });
  const url = window.URL.createObjectURL(blob);
  const link = window.document.createElement('a');
  link.href = url;
  link.download = fileName;
  window.document.body.appendChild(link);
  link.click();
  window.document.body.removeChild(link);
  window.URL.revokeObjectURL(url);
}

export function QuoteHistoryPanel() {
  const enabled = useConfigStore((state: ConfigState) => Boolean(state.baseUrl));
  const queryClient = useQueryClient();
  const [filters, setFilters] = useState<QuoteHistoryFilters>(DEFAULT_FILTERS);
  const [searchInput, setSearchInput] = useState('');
  const [tenantInput, setTenantInput] = useState('');
  const [sort, setSort] = useState<QuoteHistorySort>(DEFAULT_SORT);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState<number>(25);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  // Text inputs are debounced so typing does not fire one request per key.
  // Clearing a field applies at once (no stale request with the old text).
  const debouncedSearch = useDebouncedValue(searchInput, SEARCH_DEBOUNCE_MS);
  const debouncedTenant = useDebouncedValue(tenantInput, SEARCH_DEBOUNCE_MS);
  const search = searchInput.trim() ? debouncedSearch : '';
  const tenantId = tenantInput.trim() ? debouncedTenant : '';
  useEffect(() => {
    setPage(1);
  }, [search, tenantId]);

  const effectiveFilters = useMemo(() => ({ ...filters, tenantId }), [filters, tenantId]);
  const rangeError = validateCustomRange(effectiveFilters);
  const request = useMemo(
    () => buildHistoryRequest({ filters: effectiveFilters, search, sort, page, pageSize }),
    [effectiveFilters, search, sort, page, pageSize],
  );

  const historyQuery = useQuery({
    queryKey: [QUOTE_HISTORY_QUERY_KEY, request],
    queryFn: ({ signal }) => fetchDailyQuoteHistory(request, signal),
    enabled: enabled && !rangeError,
    // Keep the current rows on screen while the next page / sort loads.
    placeholderData: keepPreviousData,
    staleTime: STALE_MS,
  });
  const liveData = historyQuery.data;
  // When a reload fails, keep showing the last successful result (flagged by
  // the error banner) instead of blanking the table.
  const [lastSuccess, setLastSuccess] = useState<DailyQuoteHistoryResponse | undefined>(undefined);
  useEffect(() => {
    if (liveData && !historyQuery.isPlaceholderData) setLastSuccess(liveData);
  }, [liveData, historyQuery.isPlaceholderData]);
  const data = liveData ?? (historyQuery.isError ? lastSuccess : undefined);

  // The backend clamps out-of-range pages (e.g. after a filter shrinks the
  // result); follow it so the pager and the rows agree.
  useEffect(() => {
    if (liveData && !historyQuery.isPlaceholderData && liveData.page !== page) {
      setPage(liveData.page);
    }
  }, [liveData, historyQuery.isPlaceholderData, page]);

  // Prefetch the next page so "Next" is instant.
  useEffect(() => {
    if (!liveData || historyQuery.isPlaceholderData || liveData.page >= liveData.totalPages) return;
    const nextRequest: DailyQuoteHistoryRequest = { ...request, page: liveData.page + 1 };
    void queryClient.prefetchQuery({
      queryKey: [QUOTE_HISTORY_QUERY_KEY, nextRequest],
      queryFn: ({ signal }) => fetchDailyQuoteHistory(nextRequest, signal),
      staleTime: STALE_MS,
    });
  }, [liveData, historyQuery.isPlaceholderData, queryClient, request]);

  const updateFilters = useCallback((patch: Partial<QuoteHistoryFilters>) => {
    setFilters((prev) => ({ ...prev, ...patch }));
    setPage(1);
    setExpandedId(null);
  }, []);

  const toggleStatus = (value: QuoteHistoryFilters['statuses'][number]) => {
    updateFilters({
      statuses: filters.statuses.includes(value)
        ? filters.statuses.filter((s) => s !== value)
        : [...filters.statuses, value],
    });
  };

  const handleSortColumn = (field: DailyQuoteHistorySortField) => {
    setSort((prev) =>
      prev.sortBy === field
        ? { sortBy: field, sortDir: prev.sortDir === 'desc' ? 'asc' : 'desc' }
        : { sortBy: field, sortDir: field === 'author' ? 'asc' : 'desc' },
    );
    setPage(1);
  };

  const handleReset = () => {
    setFilters(DEFAULT_FILTERS);
    setSearchInput('');
    setTenantInput('');
    setSort(DEFAULT_SORT);
    setPage(1);
    setExpandedId(null);
  };

  const handleRefresh = async () => {
    if (rangeError) return;
    setRefreshing(true);
    try {
      // Mark every cached page stale, then reload this one past the backend cache.
      await queryClient.invalidateQueries({ queryKey: [QUOTE_HISTORY_QUERY_KEY], refetchType: 'none' });
      await queryClient.fetchQuery({
        queryKey: [QUOTE_HISTORY_QUERY_KEY, request],
        queryFn: ({ signal }) => fetchDailyQuoteHistory({ ...request, refresh: true }, signal),
        staleTime: 0,
      });
    } catch {
      // The query's own error state renders the failure.
    } finally {
      setRefreshing(false);
    }
  };

  const handleExport = async () => {
    if (!data || data.total === 0) return;
    setExporting(true);
    setExportError(null);
    try {
      const rows: DailyQuoteHistoryEntry[] = [];
      const limit = Math.min(data.total, EXPORT_MAX_ROWS);
      for (let p = 1; rows.length < limit; p += 1) {
        const chunk = await queryClient.fetchQuery({
          queryKey: [QUOTE_HISTORY_QUERY_KEY, { ...request, page: p, pageSize: EXPORT_PAGE_SIZE }],
          queryFn: ({ signal }) =>
            fetchDailyQuoteHistory({ ...request, page: p, pageSize: EXPORT_PAGE_SIZE }, signal),
          staleTime: STALE_MS,
        });
        rows.push(...chunk.entries);
        if (chunk.entries.length === 0 || p >= chunk.totalPages) break;
      }
      const csv = buildHistoryCsv(rows.slice(0, limit), [
        ['Window', `${data.window.from} → ${data.window.to}`],
        ['Search', search || '—'],
        ['Scope', effectiveFilters.scope === 'tenant' ? `tenant ${effectiveFilters.tenantId}` : effectiveFilters.scope],
        ['Statuses', effectiveFilters.statuses.join(', ') || 'any'],
        ['Sort', `${sort.sortBy} ${sort.sortDir}`],
        ['Rows', `${Math.min(rows.length, limit)} of ${data.total}`],
        ['Exported At', new Date().toISOString()],
      ]);
      downloadCsv(csv, `quote-history-${Date.now()}.csv`);
    } catch (error) {
      setExportError(describeError(error));
    } finally {
      setExporting(false);
    }
  };

  const summary = data?.summary;
  const facets = data?.facets;
  const total = data?.total ?? 0;
  const currentPage = data?.page ?? page;
  const totalPages = data?.totalPages ?? 1;
  const firstRow = total === 0 ? 0 : (currentPage - 1) * (data?.pageSize ?? pageSize) + 1;
  const lastRow = Math.min(total, currentPage * (data?.pageSize ?? pageSize));
  const activeFilterCount = countActiveFilters(effectiveFilters, search);
  const sourceOptions = useMemo(() => Object.keys(facets?.source ?? {}).sort(), [facets]);
  const categoryOptions = useMemo(() => Object.keys(facets?.category ?? {}).sort(), [facets]);
  const busy = historyQuery.isFetching || refreshing;

  const sortIcon = (field: DailyQuoteHistorySortField) => {
    if (sort.sortBy !== field) return <ArrowUpDown size={12} aria-hidden />;
    return sort.sortDir === 'asc' ? <ArrowUp size={12} aria-hidden /> : <ArrowDown size={12} aria-hidden />;
  };
  const ariaSort = (field: DailyQuoteHistorySortField): 'ascending' | 'descending' | 'none' =>
    sort.sortBy === field ? (sort.sortDir === 'asc' ? 'ascending' : 'descending') : 'none';
  // A render function, not an inner component: an inner component gets a new
  // identity every render, which remounts the header and drops button focus.
  const renderSortHeader = (field: DailyQuoteHistorySortField, label: string, width?: string) => (
    <th key={field} aria-sort={ariaSort(field)} style={width ? { width } : undefined}>
      <button type="button" className="text-button quote-history-sort" onClick={() => handleSortColumn(field)}>
        {label} {sortIcon(field)}
      </button>
    </th>
  );

  return (
    <SectionCard
      title="Quote history"
      description="Every recorded daily quote run: the quote sent, who it targeted, delivery counts, and failures."
      headerExtra={
        <div className="tenant-membership-filter-actions">
          <button type="button" className="text-button" onClick={() => void handleRefresh()} disabled={busy || Boolean(rangeError)}>
            <RefreshCcw size={14} /> {refreshing ? 'Refreshing…' : 'Refresh'}
          </button>
          <button
            type="button"
            className="text-button"
            onClick={() => void handleExport()}
            disabled={exporting || total === 0}
          >
            <Download size={14} /> {exporting ? 'Preparing CSV…' : 'Export CSV'}
          </button>
        </div>
      }
    >
      <div className="notification-filter-grid quote-history-filters">
        <label className="quote-history-search">
          Search
          <span className="tenant-search-input">
            <Search size={14} aria-hidden />
            <input
              value={searchInput}
              onChange={(event) => setSearchInput(event.target.value)}
              placeholder="Quote text, author, reason, tenant, operator email, run ID"
              aria-label="Search quote history"
              maxLength={200}
            />
            {searchInput && (
              <button type="button" className="text-button" onClick={() => setSearchInput('')} aria-label="Clear search">
                <X size={14} />
              </button>
            )}
          </span>
        </label>
        <label>
          Time window
          <select
            value={filters.windowPreset}
            onChange={(event) => updateFilters({ windowPreset: event.target.value as WindowPreset })}
          >
            {WINDOW_PRESETS.map((preset) => (
              <option key={preset.value} value={preset.value}>
                {preset.label}
              </option>
            ))}
          </select>
        </label>
        {filters.windowPreset === 'custom' && (
          <>
            <label>
              From
              <input type="date" value={filters.fromDate} onChange={(event) => updateFilters({ fromDate: event.target.value })} />
            </label>
            <label>
              To
              <input type="date" value={filters.toDate} onChange={(event) => updateFilters({ toDate: event.target.value })} />
            </label>
          </>
        )}
        <label>
          Scope
          <select
            value={filters.scope}
            onChange={(event) => updateFilters({ scope: event.target.value as QuoteHistoryFilters['scope'] })}
          >
            <option value="all">All runs</option>
            <option value="global">Global scheduled runs</option>
            <option value="tenant">One tenant</option>
          </select>
        </label>
        {filters.scope === 'tenant' && (
          <label>
            Tenant ID
            <input value={tenantInput} onChange={(event) => setTenantInput(event.target.value)} placeholder="tenant_abc123" />
          </label>
        )}
        <label>
          Trigger
          <select
            value={filters.trigger}
            onChange={(event) => updateFilters({ trigger: event.target.value as QuoteHistoryFilters['trigger'] })}
          >
            <option value="">Any trigger</option>
            <option value="scheduled">Scheduled ({formatNumber(facets?.trigger.scheduled ?? 0)})</option>
            <option value="manual">Manual ({formatNumber(facets?.trigger.manual ?? 0)})</option>
          </select>
        </label>
        <label>
          Time of day
          <select
            value={filters.timeOfDay}
            onChange={(event) => updateFilters({ timeOfDay: event.target.value as QuoteHistoryFilters['timeOfDay'] })}
          >
            <option value="">Any time</option>
            {(['morning', 'evening', 'immediate', 'auto'] as const).map((slot) => (
              <option key={slot} value={slot}>
                {slot} ({formatNumber(facets?.timeOfDay[slot] ?? 0)})
              </option>
            ))}
          </select>
        </label>
        <label>
          Source
          <select value={filters.source} onChange={(event) => updateFilters({ source: event.target.value })}>
            <option value="">Any source</option>
            {sourceOptions.map((source) => (
              <option key={source} value={source}>
                {source} ({formatNumber(facets?.source[source] ?? 0)})
              </option>
            ))}
            {filters.source && !sourceOptions.includes(filters.source) && <option value={filters.source}>{filters.source}</option>}
          </select>
        </label>
        <label>
          Category
          <select value={filters.category} onChange={(event) => updateFilters({ category: event.target.value })}>
            <option value="">Any category</option>
            {categoryOptions.map((category) => (
              <option key={category} value={category}>
                {category} ({formatNumber(facets?.category[category] ?? 0)})
              </option>
            ))}
            {filters.category && !categoryOptions.includes(filters.category) && (
              <option value={filters.category}>{filters.category}</option>
            )}
          </select>
        </label>
        <label>
          Dry runs
          <select
            value={filters.dryRun}
            onChange={(event) => updateFilters({ dryRun: event.target.value as QuoteHistoryFilters['dryRun'] })}
          >
            <option value="include">Include dry runs</option>
            <option value="exclude">Exclude dry runs</option>
            <option value="only">Only dry runs</option>
          </select>
        </label>
        <label>
          Sort by
          <span className="quote-history-sort-control">
            <select
              value={sort.sortBy}
              onChange={(event) => {
                setSort((prev) => ({ ...prev, sortBy: event.target.value as DailyQuoteHistorySortField }));
                setPage(1);
              }}
            >
              {SORT_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
            <button
              type="button"
              className="secondary-button"
              onClick={() => {
                setSort((prev) => ({ ...prev, sortDir: prev.sortDir === 'desc' ? 'asc' : 'desc' }));
                setPage(1);
              }}
              aria-label={`Sort ${sort.sortDir === 'desc' ? 'ascending' : 'descending'}`}
            >
              {sort.sortDir === 'desc' ? <ArrowDown size={14} /> : <ArrowUp size={14} />}
              {sort.sortDir === 'desc' ? 'Desc' : 'Asc'}
            </button>
          </span>
        </label>
      </div>

      <div className="quote-history-status-row" role="group" aria-label="Filter by status">
        {STATUS_OPTIONS.map((option) => {
          const active = filters.statuses.includes(option.value);
          return (
            <button
              key={option.value}
              type="button"
              className={active ? 'quote-history-chip active' : 'quote-history-chip'}
              aria-pressed={active}
              onClick={() => toggleStatus(option.value)}
            >
              {option.label} · {formatNumber(facets?.status[option.value] ?? 0)}
            </button>
          );
        })}
        {activeFilterCount > 0 && (
          <button type="button" className="text-button" onClick={handleReset}>
            <X size={14} /> Clear {activeFilterCount} filter{activeFilterCount === 1 ? '' : 's'}
          </button>
        )}
      </div>

      {rangeError && <div className="tenant-error">{rangeError}</div>}
      {historyQuery.isError && (
        <div className="tenant-error" role="alert">
          <strong>Quote history could not be loaded.</strong> {describeError(historyQuery.error)}
          {data ? ' Showing the last results that loaded.' : ''}{' '}
          <button type="button" className="text-button small-link" onClick={() => void historyQuery.refetch()}>
            Retry
          </button>
        </div>
      )}
      {exportError && <div className="tenant-error">Export failed: {exportError}</div>}
      {data?.truncated && (
        <div className="tenant-error">
          This window holds more than {formatNumber(data.scanned)} runs; only the most recent {formatNumber(data.scanned)} are
          included. Narrow the date range to see older runs.
        </div>
      )}

      {summary && (
        <div className="stat-grid quote-history-stats">
          <div className="stat-card">
            <span className="stat-card__title">Runs</span>
            <div className="stat-card__value stat-value">{formatNumber(summary.runs)}</div>
            <p className="stat-card__subtitle">
              {formatNumber(summary.uniqueQuotes)} unique quotes · {formatNumber(summary.dryRuns)} dry runs
            </p>
          </div>
          <div className="stat-card">
            <span className="stat-card__title">Deliveries sent</span>
            <div className="stat-card__value stat-value">{formatNumber(summary.sent)}</div>
            <p className="stat-card__subtitle">
              of {formatNumber(summary.attempted)} attempted · {formatNumber(summary.failed)} failed
            </p>
          </div>
          <div className="stat-card">
            <span className="stat-card__title">Success rate</span>
            <div className="stat-card__value stat-value">
              {summary.successRate === null ? '—' : `${summary.successRate.toFixed(1)}%`}
            </div>
            <p className="stat-card__subtitle">Average run {formatDuration(summary.averageDurationMs)}</p>
          </div>
          <div className="stat-card">
            <span className="stat-card__title">Failed runs</span>
            <div className="stat-card__value stat-value">{formatNumber(summary.failedRuns)}</div>
            <p className="stat-card__subtitle">Last run {formatDateTime(summary.lastRunAt)}</p>
          </div>
        </div>
      )}

      <div className="quote-history-meta muted small-text" aria-live="polite">
        {rangeError && !data
          ? 'Fix the date range to load results.'
          : historyQuery.isPending && !data
          ? 'Loading quote history…'
          : `Showing ${formatNumber(firstRow)}–${formatNumber(lastRow)} of ${formatNumber(total)} runs`}
        {busy && data ? ' · Updating…' : ''}
        {data ? ` · ${formatDateTime(data.window.from)} → ${formatDateTime(data.window.to)}` : ''}
      </div>

      {data && total === 0 && !historyQuery.isError && (
        <p className="muted">
          {data.scanned === 0
            ? 'No quote runs were recorded in this window. Runs are recorded from the moment this feature was deployed.'
            : 'No runs match these filters.'}
        </p>
      )}

      {data && data.entries.length > 0 && (
        <div className="tenant-membership-table-wrapper" style={{ opacity: historyQuery.isPlaceholderData ? 0.6 : 1 }}>
          <table className="table quote-history-table">
            <thead>
              <tr>
                {renderSortHeader('startedAt', 'Run', '16%')}
                {renderSortHeader('author', 'Quote', '34%')}
                <th style={{ width: '14%' }}>Scope</th>
                {renderSortHeader('sent', 'Delivery', '14%')}
                {renderSortHeader('successRate', 'Success', '9%')}
                {renderSortHeader('durationMs', 'Duration', '8%')}
                <th style={{ width: '5%' }} aria-label="Details" />
              </tr>
            </thead>
            <tbody>
              {data.entries.map((entry) => {
                const expanded = expandedId === entry.id;
                return (
                  <Fragment key={entry.id}>
                    <tr>
                      <td>
                        <strong>{formatDateTime(entry.startedAt)}</strong>
                        <p className="muted small-text">
                          {entry.trigger} · {entry.timeOfDay}
                        </p>
                        <span className={statusBadgeClass(entry.status)}>{statusLabel(entry.status)}</span>
                        {entry.dryRun && <span className="badge priority-low quote-history-dry">dry run</span>}
                      </td>
                      <td>
                        {entry.quote.text ? (
                          <p className="quote-history-quote">“{entry.quote.text}”</p>
                        ) : (
                          <p className="muted small-text">No quote (run failed before selection)</p>
                        )}
                        <p className="muted small-text">
                          {entry.quote.author ?? '—'} · {entry.quote.category ?? '—'} · {entry.quote.source ?? '—'}
                        </p>
                        {entry.error && <p className="small-text quote-history-error">{entry.error}</p>}
                      </td>
                      <td>
                        <p>{entry.tenantId ?? 'All tenants'}</p>
                        <p className="muted small-text" style={{ overflowWrap: 'anywhere' }}>
                          {entry.triggeredBy?.email ?? (entry.trigger === 'scheduled' ? 'Scheduler' : entry.triggeredBy?.uid ?? '—')}
                        </p>
                      </td>
                      <td>
                        <p>
                          {formatNumber(entry.counts.sent)} / {formatNumber(entry.counts.attempted)}
                        </p>
                        <p className="muted small-text">
                          {formatNumber(entry.counts.failed)} failed · {formatNumber(entry.counts.totalDevices)} devices
                        </p>
                      </td>
                      <td>{entry.successRate === null ? '—' : `${entry.successRate.toFixed(1)}%`}</td>
                      <td>{formatDuration(entry.durationMs)}</td>
                      <td>
                        <button
                          type="button"
                          className="text-button small-link"
                          aria-expanded={expanded}
                          onClick={() => setExpandedId(expanded ? null : entry.id)}
                        >
                          {expanded ? 'Hide' : 'Details'}
                        </button>
                      </td>
                    </tr>
                    {expanded && (
                      <tr className="quote-history-detail-row">
                        <td colSpan={7}>
                          <QuoteRunDetail id={entry.id} />
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {data && total > 0 && (
        <nav className="quote-history-pager" aria-label="Quote history pages">
          <label className="quote-history-page-size">
            Rows per page
            <select
              value={pageSize}
              onChange={(event) => {
                setPageSize(Number(event.target.value));
                setPage(1);
              }}
            >
              {PAGE_SIZE_OPTIONS.map((size) => (
                <option key={size} value={size}>
                  {size}
                </option>
              ))}
            </select>
          </label>
          <div className="quote-history-pager__buttons">
            <button type="button" className="secondary-button" onClick={() => setPage(1)} disabled={currentPage <= 1} aria-label="First page">
              <ChevronsLeft size={14} />
            </button>
            <button
              type="button"
              className="secondary-button"
              onClick={() => setPage(Math.max(1, currentPage - 1))}
              disabled={currentPage <= 1}
              aria-label="Previous page"
            >
              <ChevronLeft size={14} />
            </button>
            {pageWindow(currentPage, totalPages).map((p, index) =>
              p === null ? (
                <span key={`gap-${index}`} className="muted">
                  …
                </span>
              ) : (
                <button
                  key={p}
                  type="button"
                  className={p === currentPage ? 'quote-history-chip active' : 'quote-history-chip'}
                  aria-current={p === currentPage ? 'page' : undefined}
                  onClick={() => setPage(p)}
                >
                  {p}
                </button>
              ),
            )}
            <button
              type="button"
              className="secondary-button"
              onClick={() => setPage(Math.min(totalPages, currentPage + 1))}
              disabled={currentPage >= totalPages}
              aria-label="Next page"
            >
              <ChevronRight size={14} />
            </button>
            <button
              type="button"
              className="secondary-button"
              onClick={() => setPage(totalPages)}
              disabled={currentPage >= totalPages}
              aria-label="Last page"
            >
              <ChevronsRight size={14} />
            </button>
          </div>
        </nav>
      )}
    </SectionCard>
  );
}

function QuoteRunDetail({ id }: { id: string }) {
  const detailQuery = useQuery({
    queryKey: [QUOTE_HISTORY_QUERY_KEY, 'detail', id],
    queryFn: ({ signal }) => fetchDailyQuoteHistoryDetail(id, signal),
    // Run records never change after they are written.
    staleTime: Infinity,
  });
  const [copied, setCopied] = useState(false);
  if (detailQuery.isPending) return <p className="muted small-text">Loading run details…</p>;
  if (detailQuery.isError) {
    return (
      <div className="tenant-error">
        Run details could not be loaded. {describeError(detailQuery.error)}{' '}
        <button type="button" className="text-button small-link" onClick={() => void detailQuery.refetch()}>
          Retry
        </button>
      </div>
    );
  }
  const entry = detailQuery.data.entry;
  const skipped = Object.entries(entry.skipped).filter(([, count]) => count > 0);
  const slots = Object.entries(entry.timeOfDayBreakdown).filter(([, value]) => value.attempted > 0 || value.sent > 0);
  const copyQuote = async () => {
    if (!entry.quote.text || !navigator.clipboard) return;
    await navigator.clipboard.writeText(`“${entry.quote.text}” — ${entry.quote.author ?? 'Unknown'}`);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };
  return (
    <div className="quote-history-detail">
      <dl className="quote-history-detail__grid">
        <div>
          <dt className="muted small-text">Run ID</dt>
          <dd>
            <code>{entry.id}</code>
          </dd>
        </div>
        <div>
          <dt className="muted small-text">Reason</dt>
          <dd>{entry.reason || '—'}</dd>
        </div>
        <div>
          <dt className="muted small-text">Requested slot</dt>
          <dd>{entry.requestedTimeOfDay}</dd>
        </div>
        <div>
          <dt className="muted small-text">Completed</dt>
          <dd>{formatDateTime(entry.completedAt)}</dd>
        </div>
        {entry.simulatedNow && (
          <div>
            <dt className="muted small-text">Simulated “now”</dt>
            <dd>{formatDateTime(entry.simulatedNow)}</dd>
          </div>
        )}
        <div>
          <dt className="muted small-text">Users / eligible devices</dt>
          <dd>
            {formatNumber(entry.counts.totalUsers)} / {formatNumber(entry.counts.eligible)}
          </dd>
        </div>
        {entry.targetEmailsCount > 0 && (
          <div>
            <dt className="muted small-text">Targeted emails</dt>
            <dd>{formatNumber(entry.targetEmailsCount)}</dd>
          </div>
        )}
        <div>
          <dt className="muted small-text">Triggered by</dt>
          <dd style={{ overflowWrap: 'anywhere' }}>
            {entry.triggeredBy
              ? `${entry.triggeredBy.email ?? entry.triggeredBy.uid ?? 'unknown'} (${entry.triggeredBy.tokenType ?? 'n/a'})`
              : 'Scheduler'}
          </dd>
        </div>
      </dl>
      {entry.quote.text && (
        <button type="button" className="text-button small-link" onClick={() => void copyQuote()}>
          {copied ? 'Copied' : 'Copy quote'}
        </button>
      )}
      <div className="notification-chip-grid">
        <div>
          <p className="muted small-text">Skipped devices</p>
          <div className="notification-chip-group">
            {skipped.length === 0 && <span className="muted small-text">None</span>}
            {skipped.map(([reason, count]) => (
              <span key={reason} className="notification-chip">
                {reason}: {formatNumber(count)}
              </span>
            ))}
          </div>
        </div>
        <div>
          <p className="muted small-text">By slot (sent / attempted)</p>
          <div className="notification-chip-group">
            {slots.length === 0 && <span className="muted small-text">No deliveries</span>}
            {slots.map(([slot, value]) => (
              <span key={slot} className="notification-chip">
                {slot}: {formatNumber(value.sent)} / {formatNumber(value.attempted)}
              </span>
            ))}
          </div>
        </div>
      </div>
      {entry.recipientsSample.length > 0 && (
        <details>
          <summary className="small-text">Recipient sample ({entry.recipientsSample.length}, capped at 20)</summary>
          <ul className="quote-history-recipients small-text">
            {entry.recipientsSample.map((recipient) => (
              <li key={`${recipient.userEmail}:${recipient.deviceId}`}>
                {recipient.userEmail} · <code>{recipient.deviceId}</code> · {recipient.timeOfDay}
                {recipient.timezone ? ` · ${recipient.timezone}` : ''}
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}
