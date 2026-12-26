// Feature: daily-quote-history — unit tests for the panel's pure helpers.
// Run the same way as QuoteHistoryPanel.component.test.mjs (esbuild bundle,
// then node --test).
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_FILTERS,
  DEFAULT_SORT,
  buildHistoryCsv,
  buildHistoryRequest,
  csvCell,
  pageWindow,
  validateCustomRange,
} from './quoteHistoryUtils';

const base = { filters: DEFAULT_FILTERS, search: '', sort: DEFAULT_SORT, page: 1, pageSize: 25 };

test('buildHistoryRequest omits empty filters so equal states share a cache key', () => {
  assert.deepEqual(buildHistoryRequest(base), { sortBy: 'startedAt', sortDir: 'desc', page: 1, pageSize: 25, days: 30 });
  const a = buildHistoryRequest({ ...base, filters: { ...DEFAULT_FILTERS, statuses: ['failed', 'partial'] } });
  const b = buildHistoryRequest({ ...base, filters: { ...DEFAULT_FILTERS, statuses: ['partial', 'failed'] } });
  assert.deepEqual(a, b);
});

test('buildHistoryRequest maps every filter', () => {
  const request = buildHistoryRequest({
    ...base,
    search: '  seneca ',
    page: 3,
    filters: {
      ...DEFAULT_FILTERS,
      windowPreset: '7',
      scope: 'tenant',
      tenantId: ' t-1 ',
      trigger: 'manual',
      timeOfDay: 'evening',
      source: 'zenquotes',
      category: 'wisdom',
      dryRun: 'exclude',
    },
  });
  assert.deepEqual(request, {
    sortBy: 'startedAt',
    sortDir: 'desc',
    page: 3,
    pageSize: 25,
    days: 7,
    search: 'seneca',
    scope: 'tenant',
    tenantId: 't-1',
    triggers: ['manual'],
    timesOfDay: ['evening'],
    sources: ['zenquotes'],
    categories: ['wisdom'],
    dryRun: 'exclude',
  });
  // Tenant scope without an ID is not sent (backend would reject it).
  const noTenant = buildHistoryRequest({ ...base, filters: { ...DEFAULT_FILTERS, scope: 'tenant', tenantId: ' ' } });
  assert.equal(noTenant.scope, undefined);
});

test('custom ranges use local day boundaries and are validated', () => {
  const filters = { ...DEFAULT_FILTERS, windowPreset: 'custom', fromDate: '2026-01-01', toDate: '2026-01-31' };
  const request = buildHistoryRequest({ ...base, filters });
  assert.equal(request.days, undefined);
  assert.equal(new Date(request.from).getHours(), 0);
  assert.equal(new Date(request.to).getHours(), 23);
  assert.equal(validateCustomRange(filters), null);
  assert.match(validateCustomRange({ ...filters, fromDate: '2026-02-01' }), /after the end/);
  assert.match(validateCustomRange({ ...filters, fromDate: '2024-01-01' }), /366 days/);
  assert.match(validateCustomRange({ ...filters, fromDate: '', toDate: '' }), /Pick a start/);
});

test('pageWindow keeps first/last pages and marks gaps', () => {
  assert.deepEqual(pageWindow(1, 1), [1]);
  assert.deepEqual(pageWindow(1, 3), [1, 2, 3]);
  assert.deepEqual(pageWindow(5, 10), [1, null, 4, 5, 6, null, 10]);
  assert.deepEqual(pageWindow(10, 10), [1, null, 9, 10]);
});

test('csvCell escapes quotes and neutralises spreadsheet formulas', () => {
  assert.equal(csvCell('say "hi"'), '"say ""hi"""');
  assert.equal(csvCell('=HYPERLINK("x")'), `"'=HYPERLINK(""x"")"`);
  assert.equal(csvCell('+1'), `"'+1"`);
  assert.equal(csvCell('-2'), `"'-2"`);
  assert.equal(csvCell('@cmd'), `"'@cmd"`);
  assert.equal(csvCell(null), '""');
  assert.equal(csvCell(42), '"42"');
});

test('buildHistoryCsv writes metadata, header and one line per run', () => {
  const entry = {
    id: 'r1',
    startedAt: '2026-01-01T08:00:00.000Z',
    completedAt: null,
    durationMs: 10,
    status: 'success',
    trigger: 'manual',
    reason: 'manual',
    timeOfDay: 'immediate',
    requestedTimeOfDay: 'immediate',
    tenantId: null,
    dryRun: true,
    simulatedNow: null,
    quote: { text: 'Be kind.', author: 'Anon', category: 'wisdom', source: 'local' },
    counts: { totalUsers: 1, totalDevices: 1, eligible: 1, attempted: 1, sent: 1, failed: 0 },
    successRate: 100,
    targetEmailsCount: 0,
    triggeredBy: { uid: 'system', email: null, tokenType: 'master' },
    error: null,
  };
  const csv = buildHistoryCsv([entry], [['Rows', '1 of 1']]).split('\n');
  assert.equal(csv[0], '"Rows","1 of 1"');
  assert.equal(csv[1], '');
  assert.match(csv[2], /^"Run ID","Started At \(UTC\)"/);
  assert.match(csv[3], /^"r1","2026-01-01T08:00:00.000Z"/);
  assert.match(csv[3], /"global","yes","Be kind\."/);
  assert.equal(csv.length, 4);
});
