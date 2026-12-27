// Feature: daily-quote-history — recording runs and loading the history window.
//
// Firestore is replaced via `jest.mock('../firebaseAdmin')` with a small fake
// that covers only what these paths touch: `user_devices/{email}` gets (the
// targetEmails branch of the job), `dailyQuoteHistory.add`, `doc().get()` and
// the window query chain. `node-fetch` rejects so the job falls back to the
// local quote library and never hits the network.

let mockDb: any;
jest.mock('../firebaseAdmin', () => ({
  __esModule: true,
  ensureFirebase: () => undefined,
  getFirestore: () => mockDb,
}));
jest.mock('node-fetch', () => ({
  __esModule: true,
  default: async () => {
    throw new Error('offline');
  },
}));

import * as admin from 'firebase-admin';
import { runDailyQuoteJob } from '../dailyQuoteJob';
import {
  DAILY_QUOTE_HISTORY_COLLECTION,
  MAX_HISTORY_SCAN,
  MAX_HISTORY_WINDOW_DAYS,
  DailyQuoteHistoryWindowError,
  buildDailyQuoteHistoryRecord,
  classifyRunStatus,
  fetchDailyQuoteHistoryDetail,
  invalidateDailyQuoteHistoryCache,
  loadDailyQuoteHistoryWindow,
  recordDailyQuoteRun,
  resolveDailyQuoteHistoryWindow,
  resolveRunTrigger,
  serializeDailyQuoteHistoryDetail,
  shouldRecordDailyQuoteRun,
} from '../dailyQuoteHistory';

const DAY_MS = 24 * 60 * 60 * 1000;

interface FakeState {
  written: Record<string, unknown>[];
  userDevicesGet: () => Promise<any>;
  addImpl?: (data: Record<string, unknown>) => Promise<{ id: string }>;
  windowDocs: Array<{ id: string; data: Record<string, unknown> }>;
  windowQueries: number;
  detailDocs: Record<string, Record<string, unknown>>;
}

function buildFakeDb(state: FakeState) {
  return {
    collection(name: string) {
      if (name === 'user_devices') {
        return {
          doc: () => ({
            get: () => state.userDevicesGet(),
            collection: () => ({ get: async () => ({ docs: [] }) }),
          }),
        };
      }
      if (name === DAILY_QUOTE_HISTORY_COLLECTION) {
        const chain: any = {
          where: () => chain,
          orderBy: () => chain,
          select: () => chain,
          limit: () => chain,
          get: async () => {
            state.windowQueries += 1;
            return { docs: state.windowDocs.map((d) => ({ id: d.id, data: () => d.data })) };
          },
          add: async (data: Record<string, unknown>) => {
            if (state.addImpl) return state.addImpl(data);
            state.written.push(data);
            return { id: `hist-${state.written.length}` };
          },
          doc: (id: string) => ({
            get: async () => ({
              id,
              exists: Boolean(state.detailDocs[id]),
              data: () => state.detailDocs[id],
            }),
          }),
        };
        return chain;
      }
      throw new Error(`unexpected collection ${name}`);
    },
  };
}

let state: FakeState;
beforeEach(() => {
  state = {
    written: [],
    userDevicesGet: async () => ({ exists: false }),
    windowDocs: [],
    windowQueries: 0,
    detailDocs: {},
  };
  mockDb = buildFakeDb(state);
  invalidateDailyQuoteHistoryCache();
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  jest.restoreAllMocks();
});

describe('runDailyQuoteJob history recording', () => {
  it('records a manual run with tenant scope, actor and quote', async () => {
    const stats = await runDailyQuoteJob({
      targetEmails: ['a@example.com'],
      tenantId: 'tenant-1',
      timeOfDay: 'immediate',
      reason: 'console_test',
      trigger: 'manual',
      triggeredBy: { uid: 'system', email: 'ops@example.com', tokenType: 'master' },
    });
    expect(stats.attemptedDeliveries).toBe(0);
    expect(state.written).toHaveLength(1);
    const record = state.written[0];
    expect(record).toMatchObject({
      status: 'no_recipients',
      trigger: 'manual',
      reason: 'console_test',
      tenantId: 'tenant-1',
      timeOfDay: 'immediate',
      requestedTimeOfDay: 'immediate',
      dryRun: false,
      quoteSource: 'local',
      targetEmailsCount: 1,
      triggeredBy: { uid: 'system', email: 'ops@example.com', tokenType: 'master' },
      error: null,
    });
    expect(typeof record.quoteText).toBe('string');
    expect(record.startedAt).toBeInstanceOf(Date);
    expect(record.deleteAt).toBeInstanceOf(admin.firestore.Timestamp);
  });

  it('records a failed run and still rethrows the job error', async () => {
    state.userDevicesGet = async () => {
      throw new Error('firestore unavailable');
    };
    await expect(
      runDailyQuoteJob({ targetEmails: ['a@example.com'], reason: 'slot:evening', timeOfDay: 'evening' }),
    ).rejects.toThrow('firestore unavailable');
    expect(state.written).toHaveLength(1);
    expect(state.written[0]).toMatchObject({
      status: 'failed',
      trigger: 'scheduled',
      error: 'firestore unavailable',
      quoteText: null,
      tenantId: null,
    });
  });

  it('skips empty interval ticks', async () => {
    await runDailyQuoteJob({ targetEmails: ['a@example.com'], reason: 'interval' });
    expect(state.written).toHaveLength(0);
  });

  it('does not fail the job when the history write fails', async () => {
    state.addImpl = async () => {
      throw new Error('write denied');
    };
    await expect(runDailyQuoteJob({ targetEmails: ['a@example.com'], reason: 'manual' })).resolves.toBeDefined();
  });
});

describe('record building', () => {
  const baseStats: any = {
    runStartedAt: '2026-03-01T08:00:00.000Z',
    runCompletedAt: '2026-03-01T08:00:01.000Z',
    dryRun: false,
    reason: 'slot:morning',
    totalUserDocs: 5,
    totalDevices: 7,
    eligibleDevices: 6,
    attemptedDeliveries: 6,
    sent: 5,
    failed: 1,
    skipped: { outsideWindow: 1 },
    timeOfDayBreakdown: {
      morning: { attempted: 6, sent: 5 },
      evening: { attempted: 0, sent: 0 },
      immediate: { attempted: 0, sent: 0 },
    },
    quote: { text: 'Be kind.', author: 'Anon', category: 'wisdom', source: 'zenquotes' },
    recipientsSample: Array.from({ length: 25 }, (_, i) => ({ userEmail: `u${i}@x.com`, deviceId: `d${i}`, timeOfDay: 'morning' })),
  };

  it('resolves auto runs to the single slot that was delivered and applies retention', () => {
    const startedAt = new Date('2026-03-01T08:00:00.000Z');
    const record = buildDailyQuoteHistoryRecord({
      stats: baseStats,
      options: { reason: 'slot:morning' },
      startedAt,
      completedAt: new Date('2026-03-01T08:00:01.500Z'),
      retentionDays: 30,
    });
    expect(record.timeOfDay).toBe('morning');
    expect(record.requestedTimeOfDay).toBe('auto');
    expect(record.status).toBe('partial');
    expect(record.durationMs).toBe(1500);
    expect((record.recipientsSample as unknown[]).length).toBe(20);
    expect((record.deleteAt as admin.firestore.Timestamp).toMillis()).toBe(startedAt.getTime() + 30 * DAY_MS);
  });

  it('serializes a stored record back into a detail entry', () => {
    const record = buildDailyQuoteHistoryRecord({
      stats: baseStats,
      options: { reason: 'slot:morning', tenantId: ' t-9 ' },
      startedAt: new Date('2026-03-01T08:00:00.000Z'),
      completedAt: new Date('2026-03-01T08:00:01.000Z'),
    });
    const detail = serializeDailyQuoteHistoryDetail('doc-1', record);
    expect(detail).toMatchObject({
      id: 'doc-1',
      startedAt: '2026-03-01T08:00:00.000Z',
      tenantId: 't-9',
      successRate: 83.3,
      counts: { totalUsers: 5, totalDevices: 7, eligible: 6, attempted: 6, sent: 5, failed: 1 },
      quote: { text: 'Be kind.', author: 'Anon', category: 'wisdom', source: 'zenquotes' },
      skipped: { outsideWindow: 1 },
    });
    expect(detail.timeOfDayBreakdown.morning).toEqual({ attempted: 6, sent: 5 });
  });

  it('truncates long error messages', () => {
    const record = buildDailyQuoteHistoryRecord({
      stats: null,
      options: {},
      startedAt: new Date(),
      completedAt: new Date(),
      error: new Error('x'.repeat(2000)),
    });
    expect((record.error as string).length).toBe(500);
  });

  it('classifies statuses', () => {
    expect(classifyRunStatus({ attemptedDeliveries: 0, sent: 0, failed: 0 })).toBe('no_recipients');
    expect(classifyRunStatus({ attemptedDeliveries: 3, sent: 3, failed: 0 })).toBe('success');
    expect(classifyRunStatus({ attemptedDeliveries: 3, sent: 2, failed: 1 })).toBe('partial');
    expect(classifyRunStatus({ attemptedDeliveries: 3, sent: 0, failed: 3 })).toBe('failed');
    expect(classifyRunStatus(null, new Error('boom'))).toBe('failed');
  });

  it('infers the trigger from the scheduler reasons unless given explicitly', () => {
    expect(resolveRunTrigger({ reason: 'slot:evening' })).toBe('scheduled');
    expect(resolveRunTrigger({ reason: 'startup' })).toBe('scheduled');
    expect(resolveRunTrigger({ reason: 'interval' })).toBe('scheduled');
    expect(resolveRunTrigger({ reason: 'manual_trigger' })).toBe('manual');
    expect(resolveRunTrigger({ reason: 'interval', trigger: 'manual' })).toBe('manual');
    expect(resolveRunTrigger({})).toBe('manual');
  });

  it('records everything except empty interval ticks', () => {
    const base = { attempted: 0, failed: 0 };
    expect(shouldRecordDailyQuoteRun({ ...base, trigger: 'scheduled', reason: 'interval' })).toBe(false);
    expect(shouldRecordDailyQuoteRun({ ...base, trigger: 'scheduled', reason: 'interval', attempted: 1 })).toBe(true);
    expect(shouldRecordDailyQuoteRun({ ...base, trigger: 'scheduled', reason: 'interval', error: new Error('x') })).toBe(true);
    expect(shouldRecordDailyQuoteRun({ ...base, trigger: 'scheduled', reason: 'slot:morning' })).toBe(true);
    expect(shouldRecordDailyQuoteRun({ ...base, trigger: 'manual', reason: 'interval' })).toBe(true);
  });
});

describe('window resolution', () => {
  const now = Date.parse('2026-04-10T12:34:56.789Z');

  it('ends day windows at the next whole minute', () => {
    const window = resolveDailyQuoteHistoryWindow({ days: 7 }, now);
    expect(window.to.toISOString()).toBe('2026-04-10T12:35:00.000Z');
    expect(window.to.getTime() - window.from.getTime()).toBe(7 * DAY_MS);
    // Same minute -> same window (stable cache key).
    expect(resolveDailyQuoteHistoryWindow({ days: 7 }, now + 2000)).toEqual(window);
  });

  it('rejects inverted, invalid and oversized custom windows', () => {
    const expectCode = (input: Record<string, string>, code: string) => {
      try {
        resolveDailyQuoteHistoryWindow(input, now);
        throw new Error('expected failure');
      } catch (error) {
        expect(error).toBeInstanceOf(DailyQuoteHistoryWindowError);
        expect((error as DailyQuoteHistoryWindowError).code).toBe(code);
      }
    };
    expectCode({ from: '2026-04-10', to: '2026-04-01' }, 'invalid_window');
    expectCode({ from: 'not-a-date' }, 'invalid_window');
    expectCode({ from: '2024-01-01', to: '2026-01-01' }, 'window_too_large');
    const ok = resolveDailyQuoteHistoryWindow({ from: '2026-01-01T00:00:00Z', to: '2026-01-31T23:59:59Z' }, now);
    expect(ok.from.toISOString()).toBe('2026-01-01T00:00:00.000Z');
    expect(MAX_HISTORY_WINDOW_DAYS).toBeGreaterThanOrEqual(365);
  });
});

describe('loadDailyQuoteHistoryWindow', () => {
  const window = { from: new Date('2026-01-01T00:00:00Z'), to: new Date('2026-02-01T00:00:00Z') };
  const doc = (id: string) => ({
    id,
    data: { startedAt: new Date('2026-01-15T08:00:00Z'), status: 'success', trigger: 'scheduled', sent: 1, attemptedDeliveries: 1 },
  });

  it('caches a window and invalidates the cache when a run is recorded', async () => {
    state.windowDocs = [doc('a'), doc('b')];
    const first = await loadDailyQuoteHistoryWindow(window);
    expect(first).toMatchObject({ cached: false, truncated: false });
    expect(first.entries.map((e) => e.id)).toEqual(['a', 'b']);
    const second = await loadDailyQuoteHistoryWindow(window);
    expect(second.cached).toBe(true);
    expect(state.windowQueries).toBe(1);

    await recordDailyQuoteRun({ status: 'success' });
    const third = await loadDailyQuoteHistoryWindow(window);
    expect(third.cached).toBe(false);
    expect(state.windowQueries).toBe(2);

    const bypass = await loadDailyQuoteHistoryWindow(window, { bypassCache: true });
    expect(bypass.cached).toBe(false);
    expect(state.windowQueries).toBe(3);
  });

  it('flags truncation past the scan cap', async () => {
    state.windowDocs = Array.from({ length: MAX_HISTORY_SCAN + 1 }, (_, i) => doc(`d${i}`));
    const result = await loadDailyQuoteHistoryWindow(window);
    expect(result.truncated).toBe(true);
    expect(result.entries).toHaveLength(MAX_HISTORY_SCAN);
  });

  it('returns null for a missing detail doc', async () => {
    state.detailDocs = { present: { startedAt: new Date('2026-01-15T08:00:00Z'), status: 'success' } };
    await expect(fetchDailyQuoteHistoryDetail('missing')).resolves.toBeNull();
    await expect(fetchDailyQuoteHistoryDetail('present')).resolves.toMatchObject({ id: 'present', status: 'success' });
  });
});
