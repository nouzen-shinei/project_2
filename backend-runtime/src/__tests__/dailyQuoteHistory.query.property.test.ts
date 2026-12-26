// Feature: daily-quote-history — the pure query engine behind
// POST /admin/daily-quotes/history.
//
// Properties (fast-check, real exported functions, no Firestore):
//   1. Filter soundness + completeness: `total` equals the number of entries
//      that match, and every returned entry matches.
//   2. Pagination is a lossless partition: walking every page concatenates to
//      the full sorted, filtered result with no drops or duplicates.
//   3. Sort order: consecutive entries never violate the comparator, and
//      null sort values always come last.
//   4. Summary totals equal the sums over the filtered set.
//   5. Out-of-range pages clamp to the last page.
import * as fc from 'fast-check';
import {
  DAILY_QUOTE_HISTORY_SORT_FIELDS,
  DAILY_QUOTE_HISTORY_TIMES_OF_DAY,
  DAILY_QUOTE_RUN_STATUSES,
  DAILY_QUOTE_RUN_TRIGGERS,
  MAX_HISTORY_PAGE_SIZE,
  compareDailyQuoteHistoryEntries,
  matchesDailyQuoteHistoryQuery,
  queryDailyQuoteHistory,
  type DailyQuoteHistoryEntry,
  type DailyQuoteHistoryQuery,
} from '../dailyQuoteHistory';

const BASE_MS = Date.parse('2026-01-01T00:00:00.000Z');

const entryArb = (index: number): fc.Arbitrary<DailyQuoteHistoryEntry> =>
  fc
    .record({
      // Small offset range forces startedAt ties, exercising the tie-breaks.
      offsetMin: fc.integer({ min: 0, max: 50 }),
      durationMs: fc.option(fc.integer({ min: 0, max: 60_000 }), { nil: null }),
      status: fc.constantFrom(...DAILY_QUOTE_RUN_STATUSES),
      trigger: fc.constantFrom(...DAILY_QUOTE_RUN_TRIGGERS),
      timeOfDay: fc.constantFrom(...DAILY_QUOTE_HISTORY_TIMES_OF_DAY),
      tenantId: fc.option(fc.constantFrom('tenant-a', 'tenant-b'), { nil: null }),
      dryRun: fc.boolean(),
      author: fc.option(fc.constantFrom('Seneca', 'aristotle', 'Lao Tzu', 'Maya Angelou'), { nil: null }),
      text: fc.option(fc.constantFrom('Keep going.', 'Learn daily.', 'Be kind.'), { nil: null }),
      category: fc.option(fc.constantFrom('wisdom', 'motivational'), { nil: null }),
      source: fc.option(fc.constantFrom('local', 'quotable', 'zenquotes'), { nil: null }),
      attempted: fc.integer({ min: 0, max: 40 }),
      sentShare: fc.integer({ min: 0, max: 40 }),
      failed: fc.integer({ min: 0, max: 10 }),
    })
    .map((r) => {
      const sent = Math.min(r.sentShare, r.attempted);
      return {
        id: `run-${String(index).padStart(3, '0')}`,
        startedAt: new Date(BASE_MS + r.offsetMin * 60_000).toISOString(),
        completedAt: null,
        durationMs: r.durationMs,
        status: r.status,
        trigger: r.trigger,
        reason: r.trigger === 'scheduled' ? 'slot:morning' : 'manual',
        timeOfDay: r.timeOfDay,
        requestedTimeOfDay: r.timeOfDay,
        tenantId: r.tenantId,
        dryRun: r.dryRun,
        simulatedNow: null,
        quote: { text: r.text, author: r.author, category: r.category, source: r.source },
        counts: { totalUsers: 0, totalDevices: r.attempted, eligible: r.attempted, attempted: r.attempted, sent, failed: r.failed },
        successRate: r.attempted > 0 ? Math.round((sent / r.attempted) * 1000) / 10 : null,
        targetEmailsCount: 0,
        triggeredBy: null,
        error: null,
      };
    });

const entriesArb: fc.Arbitrary<DailyQuoteHistoryEntry[]> = fc
  .nat({ max: 60 })
  .chain((n) => fc.tuple(...Array.from({ length: n }, (_, i) => entryArb(i))))
  .map((tuple) => tuple as DailyQuoteHistoryEntry[]);

const queryArb: fc.Arbitrary<DailyQuoteHistoryQuery> = fc.record(
  {
    search: fc.constantFrom('', 'keep', 'SENECA', 'tenant-a', 'nothing-matches'),
    scope: fc.constantFrom('all' as const, 'global' as const, 'tenant' as const),
    tenantId: fc.constantFrom('tenant-a', 'tenant-b'),
    statuses: fc.subarray([...DAILY_QUOTE_RUN_STATUSES]),
    triggers: fc.subarray([...DAILY_QUOTE_RUN_TRIGGERS]),
    timesOfDay: fc.subarray([...DAILY_QUOTE_HISTORY_TIMES_OF_DAY]),
    sources: fc.subarray(['local', 'quotable', 'zenquotes', 'unknown']),
    categories: fc.subarray(['wisdom', 'motivational', 'unknown']),
    dryRun: fc.constantFrom('include' as const, 'exclude' as const, 'only' as const),
    sortBy: fc.constantFrom(...DAILY_QUOTE_HISTORY_SORT_FIELDS),
    sortDir: fc.constantFrom('asc' as const, 'desc' as const),
    pageSize: fc.integer({ min: 1, max: MAX_HISTORY_PAGE_SIZE }),
  },
  { requiredKeys: [] },
);

const RUNS = { numRuns: 200 };

describe('queryDailyQuoteHistory', () => {
  it('Property 1: total counts exactly the matching entries and every returned entry matches', () => {
    fc.assert(
      fc.property(entriesArb, queryArb, (entries, query) => {
        const result = queryDailyQuoteHistory(entries, query);
        const expected = entries.filter((e) => matchesDailyQuoteHistoryQuery(e, query)).length;
        expect(result.total).toBe(expected);
        for (const entry of result.entries) {
          expect(matchesDailyQuoteHistoryQuery(entry, query)).toBe(true);
        }
      }),
      RUNS,
    );
  });

  it('Property 2: walking all pages is a lossless partition of the sorted result', () => {
    fc.assert(
      fc.property(entriesArb, queryArb, (entries, query) => {
        const first = queryDailyQuoteHistory(entries, { ...query, page: 1 });
        const seen: string[] = [];
        for (let page = 1; page <= first.totalPages; page += 1) {
          const result = queryDailyQuoteHistory(entries, { ...query, page });
          expect(result.page).toBe(page);
          expect(result.entries.length).toBeLessThanOrEqual(result.pageSize);
          seen.push(...result.entries.map((e) => e.id));
        }
        expect(seen.length).toBe(first.total);
        expect(new Set(seen).size).toBe(seen.length);
        const expectedOrder = entries
          .filter((e) => matchesDailyQuoteHistoryQuery(e, query))
          .sort((a, b) => compareDailyQuoteHistoryEntries(a, b, query.sortBy, query.sortDir))
          .map((e) => e.id);
        expect(seen).toEqual(expectedOrder);
      }),
      RUNS,
    );
  });

  it('Property 3: results are ordered by the comparator and nulls sort last', () => {
    fc.assert(
      fc.property(entriesArb, queryArb, (entries, query) => {
        const result = queryDailyQuoteHistory(entries, { ...query, pageSize: MAX_HISTORY_PAGE_SIZE, page: 1 });
        const sortBy = query.sortBy ?? 'startedAt';
        const sortDir = query.sortDir ?? 'desc';
        for (let i = 1; i < result.entries.length; i += 1) {
          expect(compareDailyQuoteHistoryEntries(result.entries[i - 1], result.entries[i], sortBy, sortDir)).toBeLessThan(0);
        }
        if (sortBy === 'successRate' || sortBy === 'durationMs' || sortBy === 'author') {
          const isNull = (e: DailyQuoteHistoryEntry) =>
            sortBy === 'successRate' ? e.successRate === null : sortBy === 'durationMs' ? e.durationMs === null : e.quote.author === null;
          const firstNull = result.entries.findIndex(isNull);
          if (firstNull >= 0) {
            expect(result.entries.slice(firstNull).every(isNull)).toBe(true);
          }
        }
      }),
      RUNS,
    );
  });

  it('Property 4: summary totals equal sums over the filtered set', () => {
    fc.assert(
      fc.property(entriesArb, queryArb, (entries, query) => {
        const result = queryDailyQuoteHistory(entries, query);
        const filtered = entries.filter((e) => matchesDailyQuoteHistoryQuery(e, query));
        expect(result.summary.runs).toBe(filtered.length);
        expect(result.summary.sent).toBe(filtered.reduce((s, e) => s + e.counts.sent, 0));
        expect(result.summary.failed).toBe(filtered.reduce((s, e) => s + e.counts.failed, 0));
        expect(result.summary.attempted).toBe(filtered.reduce((s, e) => s + e.counts.attempted, 0));
        expect(result.summary.dryRuns).toBe(filtered.filter((e) => e.dryRun).length);
        // Facets describe the whole window, independent of filters.
        const facetTotal = Object.values(result.facets.status).reduce((s, n) => s + n, 0);
        expect(facetTotal).toBe(entries.length);
      }),
      RUNS,
    );
  });

  it('Property 5: a page past the end clamps to the last page', () => {
    fc.assert(
      fc.property(entriesArb, queryArb, fc.integer({ min: 1, max: 1000 }), (entries, query, extra) => {
        const last = queryDailyQuoteHistory(entries, { ...query, page: 1 }).totalPages;
        const result = queryDailyQuoteHistory(entries, { ...query, page: last + extra });
        expect(result.page).toBe(last);
      }),
      RUNS,
    );
  });
});

describe('matchesDailyQuoteHistoryQuery examples', () => {
  const sample = (overrides: Partial<DailyQuoteHistoryEntry> = {}): DailyQuoteHistoryEntry => ({
    id: 'abc123',
    startedAt: '2026-02-01T08:00:00.000Z',
    completedAt: '2026-02-01T08:00:02.000Z',
    durationMs: 2000,
    status: 'success',
    trigger: 'scheduled',
    reason: 'slot:morning',
    timeOfDay: 'morning',
    requestedTimeOfDay: 'morning',
    tenantId: null,
    dryRun: false,
    simulatedNow: null,
    quote: { text: 'Learning never exhausts the mind.', author: 'Leonardo da Vinci', category: 'educational', source: 'local' },
    counts: { totalUsers: 3, totalDevices: 4, eligible: 4, attempted: 4, sent: 4, failed: 0 },
    successRate: 100,
    targetEmailsCount: 0,
    triggeredBy: { uid: 'u1', email: 'ops@example.com', tokenType: 'master' },
    error: null,
    ...overrides,
  });

  it('searches quote text, author, actor email and id case-insensitively', () => {
    expect(matchesDailyQuoteHistoryQuery(sample(), { search: 'EXHAUSTS' })).toBe(true);
    expect(matchesDailyQuoteHistoryQuery(sample(), { search: 'da vinci' })).toBe(true);
    expect(matchesDailyQuoteHistoryQuery(sample(), { search: 'ops@example' })).toBe(true);
    expect(matchesDailyQuoteHistoryQuery(sample(), { search: 'abc12' })).toBe(true);
    expect(matchesDailyQuoteHistoryQuery(sample(), { search: 'churchill' })).toBe(false);
  });

  it('separates global runs from tenant-scoped runs', () => {
    const global = sample();
    const scoped = sample({ tenantId: 'tenant-x' });
    expect(matchesDailyQuoteHistoryQuery(global, { scope: 'global' })).toBe(true);
    expect(matchesDailyQuoteHistoryQuery(scoped, { scope: 'global' })).toBe(false);
    expect(matchesDailyQuoteHistoryQuery(scoped, { scope: 'tenant', tenantId: 'tenant-x' })).toBe(true);
    expect(matchesDailyQuoteHistoryQuery(global, { scope: 'tenant', tenantId: 'tenant-x' })).toBe(false);
    expect(matchesDailyQuoteHistoryQuery(scoped, { scope: 'tenant' })).toBe(false);
  });

  it('applies the dry-run mode', () => {
    expect(matchesDailyQuoteHistoryQuery(sample({ dryRun: true }), { dryRun: 'exclude' })).toBe(false);
    expect(matchesDailyQuoteHistoryQuery(sample({ dryRun: false }), { dryRun: 'only' })).toBe(false);
    expect(matchesDailyQuoteHistoryQuery(sample({ dryRun: true }), { dryRun: 'only' })).toBe(true);
  });

  it('matches missing source/category under "unknown"', () => {
    const bare = sample({ quote: { text: null, author: null, category: null, source: null } });
    expect(matchesDailyQuoteHistoryQuery(bare, { sources: ['unknown'], categories: ['unknown'] })).toBe(true);
    expect(matchesDailyQuoteHistoryQuery(bare, { sources: ['local'] })).toBe(false);
  });
});
