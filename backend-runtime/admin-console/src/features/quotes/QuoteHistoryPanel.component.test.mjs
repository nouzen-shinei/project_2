// Feature: daily-quote-history — component tests for the Quote history panel.
//
// Renders the REAL QuoteHistoryPanel inside a QueryClientProvider against a
// mocked global `fetch` (see ../devices/componentTestHarness.mjs), so the real
// apiClient wrappers, react-query caching and the panel's state handling run
// end to end.
//
// Run (bundles the TS graph with the console's esbuild, then node --test):
//   esbuild <this file> --bundle --platform=node --format=esm --jsx=automatic \
//     --alias:@shared/planLimits=../../lib/planLimits.ts \
//     --banner:js="import { createRequire as __cr } from 'module'; const require = __cr(import.meta.url);" \
//     --external:react --external:'react/*' --external:react-dom --external:'react-dom/*' --external:jsdom \
//     --outfile=.tmp-test/test.mjs && node --test .tmp-test/test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { setup, installFetch } from '../devices/componentTestHarness.mjs';

const ctx = await setup();
const { React, mount, flush, act } = ctx;
const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query');
const { QuoteHistoryPanel } = await import('./QuoteHistoryPanel');

const LIST_PATH = '/admin/daily-quotes/history';
const DETAIL_PATH = '/admin/daily-quotes/history/detail';

function run(i, overrides = {}) {
  return {
    id: `run-${i}`,
    startedAt: new Date(Date.UTC(2026, 1, 1, 8, 0, 0) - i * 3600_000).toISOString(),
    completedAt: null,
    durationMs: 1200,
    status: 'success',
    trigger: 'scheduled',
    reason: 'slot:morning',
    timeOfDay: 'morning',
    requestedTimeOfDay: 'auto',
    tenantId: null,
    dryRun: false,
    simulatedNow: null,
    quote: { text: `Quote number ${i}`, author: 'Seneca', category: 'wisdom', source: 'local' },
    counts: { totalUsers: 2, totalDevices: 3, eligible: 3, attempted: 3, sent: 3, failed: 0 },
    successRate: 100,
    targetEmailsCount: 0,
    triggeredBy: null,
    error: null,
    ...overrides,
  };
}

function listResponse(body, { total = 30 } = {}) {
  const pageSize = body.pageSize ?? 25;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const page = Math.min(body.page ?? 1, totalPages);
  const start = (page - 1) * pageSize;
  const count = Math.max(0, Math.min(pageSize, total - start));
  return {
    ok: true,
    entries: Array.from({ length: count }, (_, k) => run(start + k)),
    page,
    pageSize,
    total,
    totalPages,
    summary: {
      runs: total,
      attempted: total * 3,
      sent: total * 3,
      failed: 0,
      successRate: total ? 100 : null,
      failedRuns: 0,
      dryRuns: 0,
      uniqueQuotes: total,
      averageDurationMs: 1200,
      lastRunAt: total ? run(0).startedAt : null,
    },
    facets: {
      status: { success: total },
      trigger: { scheduled: total },
      timeOfDay: { morning: total },
      source: { local: total },
      category: { wisdom: total },
    },
    window: { from: '2026-01-02T08:00:00.000Z', to: '2026-02-01T08:01:00.000Z' },
    scanned: total,
    truncated: false,
    cached: false,
    generatedAt: '2026-02-01T08:00:30.000Z',
  };
}

/** Installs fetch; `listImpl(body, n)` may return a response object or throw. */
function installApi({ listImpl, total } = {}) {
  const listBodies = [];
  const detailBodies = [];
  const control = installFetch(async (path, init) => {
    const body = init?.body ? JSON.parse(init.body) : {};
    if (path === LIST_PATH) {
      listBodies.push(body);
      if (listImpl) return listImpl(body, listBodies.length);
      return { status: 200, data: listResponse(body, { total }) };
    }
    if (path === DETAIL_PATH) {
      detailBodies.push(body);
      return {
        status: 200,
        data: {
          ok: true,
          entry: {
            ...run(0),
            id: body.id,
            skipped: { outsideWindow: 4 },
            timeOfDayBreakdown: { morning: { attempted: 3, sent: 3 } },
            recipientsSample: [{ userEmail: 'ada@example.com', deviceId: 'dev-1', timeOfDay: 'morning' }],
          },
        },
      };
    }
    return { status: 404, data: { error: 'unexpected' } };
  });
  return { ...control, listBodies, detailBodies };
}

async function renderPanel() {
  // gcTime: Infinity schedules no garbage-collection timers, so nothing keeps
  // the Node event loop alive after the tests finish.
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  const view = await mount(React.createElement(QueryClientProvider, { client }, React.createElement(QuoteHistoryPanel)));
  await settle();
  const unmount = view.unmount;
  view.unmount = () => {
    unmount();
    client.clear();
  };
  return view;
}

/** react-query batches notifications on timers; flush a few rounds. */
async function settle(rounds = 4) {
  for (let i = 0; i < rounds; i += 1) await flush();
}

async function typeInto(input, value) {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
  await act(async () => {
    setter.call(input, value);
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
}

const pageBodies = (bodies, page) => bodies.filter((b) => (b.page ?? 1) === page);

test('loads the first page with default filters and prefetches the next page', async () => {
  const api = installApi();
  const view = await renderPanel();
  try {
    assert.deepEqual(api.listBodies[0], { sortBy: 'startedAt', sortDir: 'desc', page: 1, pageSize: 25, days: 30 });
    assert.match(view.text(), /Quote number 0/);
    assert.match(view.text(), /of 30 runs/);
    assert.equal(view.container.querySelectorAll('tbody tr').length, 25);
    assert.equal(pageBodies(api.listBodies, 2).length, 1, 'next page prefetched');

    // "Next" is served from the prefetched cache: no second page-2 request.
    await view.click(view.container.querySelector('[aria-label="Next page"]'));
    await settle();
    assert.match(view.text(), /Quote number 25/);
    assert.equal(pageBodies(api.listBodies, 2).length, 1);
    assert.equal(view.container.querySelector('[aria-current="page"]').textContent, '2');
  } finally {
    view.unmount();
    api.restore();
  }
});

test('column headers toggle server-side sort and reset to page 1', async () => {
  const api = installApi();
  const view = await renderPanel();
  try {
    await view.click(view.container.querySelector('[aria-label="Next page"]'));
    await settle();
    await view.click(view.findButton(/^Delivery/));
    await settle();
    // The newest body is the page-2 prefetch; the visible request is page 1.
    const sentDesc = api.listBodies.filter((b) => b.sortBy === 'sent' && b.sortDir === 'desc');
    assert.deepEqual(sentDesc.map((b) => b.page), [1, 2]);
    await view.click(view.findButton(/^Delivery/));
    await settle();
    const sentAsc = api.listBodies.filter((b) => b.sortBy === 'sent' && b.sortDir === 'asc');
    assert.deepEqual(sentAsc.map((b) => b.page), [1, 2]);
    const header = view.findButton(/^Delivery/).closest('th');
    assert.equal(header.getAttribute('aria-sort'), 'ascending');
  } finally {
    view.unmount();
    api.restore();
  }
});

test('status chips and debounced search become request filters', async () => {
  const api = installApi();
  const view = await renderPanel();
  try {
    await view.click(view.findButton(/^Failed ·/));
    await settle();
    assert.deepEqual(api.listBodies.at(-1).statuses, ['failed']);
    assert.match(view.text(), /Clear 1 filter/);

    const before = api.listBodies.length;
    const input = view.container.querySelector('input[aria-label="Search quote history"]');
    await typeInto(input, 'sen');
    await typeInto(input, 'seneca');
    await settle(1);
    assert.equal(api.listBodies.length, before, 'no request before the debounce elapses');
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 350));
    });
    await settle();
    const searched = api.listBodies.slice(before).filter((b) => b.search);
    assert.equal(searched.filter((b) => b.page === 1).length, 1);
    assert.equal(searched[0].search, 'seneca');

    const beforeReset = api.listBodies.length;
    await view.click(view.findButton(/Clear 2 filters/));
    await settle();
    // The default query is still cached from the first load, so the reset is
    // served without a request, and nothing is sent with the old search.
    const afterReset = api.listBodies.slice(beforeReset);
    assert.ok(afterReset.every((b) => b.search === undefined && b.statuses === undefined));
    assert.equal(view.findButton(/Clear \d filter/), null);
    assert.match(view.text(), /of 30 runs/);
  } finally {
    view.unmount();
    api.restore();
  }
});

test('a failed reload keeps the previous rows and shows an error with retry', async () => {
  let fail = false;
  const api = installApi({
    listImpl: (body) => (fail ? { status: 500, data: { error: 'daily_quote_history_failed' } } : { status: 200, data: listResponse(body) }),
  });
  const view = await renderPanel();
  try {
    fail = true;
    await view.click(view.findButton(/^Success/));
    await settle();
    assert.match(view.text(), /Quote history could not be loaded/);
    assert.match(view.text(), /Showing the last results that loaded/);
    assert.match(view.text(), /Quote number 0/);
    fail = false;
    await view.click(view.findButton(/^Retry$/));
    await settle();
    assert.doesNotMatch(view.text(), /could not be loaded/);
  } finally {
    view.unmount();
    api.restore();
  }
});

test('details fetch the full run once and render recipients', async () => {
  const api = installApi();
  const view = await renderPanel();
  try {
    await view.click(view.findButton(/^Details$/));
    await settle();
    assert.deepEqual(api.detailBodies, [{ id: 'run-0' }]);
    assert.match(view.text(), /outsideWindow: 4/);
    assert.match(view.text(), /ada@example.com/);
    await view.click(view.findButton(/^Hide$/));
    await view.click(view.findButton(/^Details$/));
    await settle();
    assert.equal(api.detailBodies.length, 1, 'detail served from cache');
  } finally {
    view.unmount();
    api.restore();
  }
});

test('an empty window explains that nothing was recorded', async () => {
  const api = installApi({ total: 0 });
  const view = await renderPanel();
  try {
    assert.match(view.text(), /No quote runs were recorded in this window/);
    assert.equal(view.container.querySelector('table'), null);
    assert.equal(view.container.querySelector('[aria-label="Next page"]'), null);
  } finally {
    view.unmount();
    api.restore();
  }
});
