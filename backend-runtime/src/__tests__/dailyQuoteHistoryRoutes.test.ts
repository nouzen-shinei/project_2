// Feature: daily-quote-history — route layer for
//   POST /admin/daily-quotes/history
//   POST /admin/daily-quotes/history/detail
//
// The Firestore loaders are replaced through createApp overrides; the real
// pure query engine runs. Auth uses HMAC-signed internal tokens (same scheme
// as deviceAdminRoutes.test.ts), so no Firebase credentials are needed.
import crypto from 'crypto';
import type { Server } from 'http';

process.env.TEST_MODE = '1';
process.env.INTERNAL_API_KEY = process.env.INTERNAL_API_KEY || 'daily-quote-history-secret';

import { createApp } from '../app';
import type { DailyQuoteHistoryEntry } from '../dailyQuoteHistory';

const SECRET = process.env.INTERNAL_API_KEY as string;

function signToken(payload: Record<string, unknown>): string {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', SECRET).update(body).digest('base64url');
  return `${body}.${sig}`;
}
const exp = () => Math.floor(Date.now() / 1000) + 300;
const operatorToken = () => signToken({ sub: 'system', master: true, exp: exp() });
const systemToken = () => signToken({ sub: 'system', exp: exp() });
const userToken = () => signToken({ sub: 'user-1', email: 'user@example.com', exp: exp() });

function entry(id: string, overrides: Partial<DailyQuoteHistoryEntry> = {}): DailyQuoteHistoryEntry {
  return {
    id,
    startedAt: '2026-02-01T08:00:00.000Z',
    completedAt: '2026-02-01T08:00:01.000Z',
    durationMs: 1000,
    status: 'success',
    trigger: 'scheduled',
    reason: 'slot:morning',
    timeOfDay: 'morning',
    requestedTimeOfDay: 'morning',
    tenantId: null,
    dryRun: false,
    simulatedNow: null,
    quote: { text: 'Keep going.', author: 'Anon', category: 'motivational', source: 'local' },
    counts: { totalUsers: 1, totalDevices: 2, eligible: 2, attempted: 2, sent: 2, failed: 0 },
    successRate: 100,
    targetEmailsCount: 0,
    triggeredBy: null,
    error: null,
    ...overrides,
  };
}

const windowCalls: Array<{ window: { from: Date; to: Date }; options: any }> = [];
let windowEntries: DailyQuoteHistoryEntry[] = [];
let windowFailure: Error | null = null;
const detailCalls: string[] = [];

let server: Server;
let base: string;

async function post(path: string, body: unknown, token: string | null = operatorToken()) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${base}${path}`, { method: 'POST', headers, body: JSON.stringify(body ?? {}) });
  let parsed: any = null;
  try {
    parsed = await res.json();
  } catch {
    parsed = null;
  }
  return { status: res.status, body: parsed };
}

beforeAll(async () => {
  const app = createApp({
    overrides: {
      requireTenantMembershipAccess: async (_ctx: any, tenantId: string) => ({ tenantId, role: 'owner', membershipId: null }),
      getFirestore: () => ({} as any),
      loadDailyQuoteHistoryWindow: async (window: any, options: any) => {
        windowCalls.push({ window, options });
        if (windowFailure) throw windowFailure;
        return { entries: windowEntries, truncated: false, cached: false };
      },
      fetchDailyQuoteHistoryDetail: async (id: string) => {
        detailCalls.push(id);
        if (id === 'missing') return null;
        return { ...entry(id), skipped: {}, timeOfDayBreakdown: {}, recipientsSample: [] };
      },
    },
  });
  server = app.listen(0);
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('server address unavailable');
  base = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  windowCalls.length = 0;
  detailCalls.length = 0;
  windowEntries = [];
  windowFailure = null;
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('POST /admin/daily-quotes/history', () => {
  it('requires an operator: rejects missing auth and plain user tokens', async () => {
    expect((await post('/admin/daily-quotes/history', {}, null)).status).toBe(401);
    const user = await post('/admin/daily-quotes/history', {}, userToken());
    expect(user.status).toBe(403);
    expect(user.body).toEqual({ error: 'not_authorized' });
    expect(windowCalls).toHaveLength(0);
  });

  it('accepts the master-minted system token', async () => {
    expect((await post('/admin/daily-quotes/history', {}, systemToken())).status).toBe(200);
  });

  it('validates the body', async () => {
    for (const body of [
      { pageSize: 500 },
      { sortBy: 'tenantId' },
      { statuses: ['bogus'] },
      { scope: 'tenant' },
      { unknownField: true },
      { days: 0 },
    ]) {
      const res = await post('/admin/daily-quotes/history', body);
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('validation_failed');
    }
    const window = await post('/admin/daily-quotes/history', { from: '2026-02-10', to: '2026-02-01' });
    expect(window.status).toBe(400);
    expect(window.body.error).toBe('invalid_window');
    expect(windowCalls).toHaveLength(0);
  });

  it('filters, sorts and paginates the loaded window', async () => {
    windowEntries = [
      entry('a', { startedAt: '2026-02-01T08:00:00.000Z', counts: { totalUsers: 1, totalDevices: 9, eligible: 9, attempted: 9, sent: 9, failed: 0 } }),
      entry('b', { startedAt: '2026-02-02T08:00:00.000Z', tenantId: 'tenant-x', trigger: 'manual' }),
      entry('c', { startedAt: '2026-02-03T08:00:00.000Z', counts: { totalUsers: 1, totalDevices: 5, eligible: 5, attempted: 5, sent: 5, failed: 0 } }),
      entry('d', { startedAt: '2026-02-04T08:00:00.000Z', status: 'failed', error: 'boom' }),
    ];
    const res = await post('/admin/daily-quotes/history', {
      days: 30,
      scope: 'global',
      statuses: ['success'],
      sortBy: 'sent',
      sortDir: 'desc',
      pageSize: 1,
      page: 2,
      refresh: true,
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      ok: true,
      total: 2,
      page: 2,
      pageSize: 1,
      totalPages: 2,
      scanned: 4,
      truncated: false,
      cached: false,
    });
    expect(res.body.entries.map((e: any) => e.id)).toEqual(['c']);
    expect(res.body.summary).toMatchObject({ runs: 2, sent: 14 });
    expect(res.body.facets.status).toEqual({ success: 3, failed: 1 });
    expect(windowCalls).toHaveLength(1);
    expect(windowCalls[0].options).toEqual({ bypassCache: true });
    const { from, to } = windowCalls[0].window;
    expect(to.getTime() - from.getTime()).toBe(30 * 24 * 60 * 60 * 1000);
  });

  it('maps loader failures to a 500 without partial data', async () => {
    windowFailure = new Error('firestore down');
    const res = await post('/admin/daily-quotes/history', {});
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: 'daily_quote_history_failed' });
  });
});

describe('POST /admin/daily-quotes/history/detail', () => {
  it('requires an operator', async () => {
    expect((await post('/admin/daily-quotes/history/detail', { id: 'abc' }, userToken())).status).toBe(403);
  });

  it('rejects ids with path characters', async () => {
    for (const id of ['', 'a/b', '../x', 'x'.repeat(200)]) {
      expect((await post('/admin/daily-quotes/history/detail', { id })).status).toBe(400);
    }
    expect(detailCalls).toHaveLength(0);
  });

  it('returns the run or 404', async () => {
    const ok = await post('/admin/daily-quotes/history/detail', { id: 'run_1' });
    expect(ok.status).toBe(200);
    expect(ok.body.ok).toBe(true);
    expect(ok.body.entry.id).toBe('run_1');
    const missing = await post('/admin/daily-quotes/history/detail', { id: 'missing' });
    expect(missing.status).toBe(404);
    expect(missing.body).toEqual({ error: 'daily_quote_run_not_found' });
  });
});
