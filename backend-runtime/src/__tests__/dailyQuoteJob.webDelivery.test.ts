// Daily quote delivery to web devices: Web Push only.
//
// The job used to fall back to a Realtime Database `device_notifications`
// queue for web devices without a usable push subscription. The client could
// never read that path (no rule in database.rules.json), so entries piled up
// forever. These tests pin the replacement behaviour: no Realtime Database
// access at all, and such devices are counted under `skipped.webDevice`.
import * as admin from 'firebase-admin';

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
const mockWebPushConfigured = jest.fn(() => true);
const mockSendWebPush = jest.fn(async () => ({ ok: true }));
jest.mock('../webPush', () => {
  const actual = jest.requireActual('../webPush');
  return {
    __esModule: true,
    ...actual,
    isWebPushConfigured: () => mockWebPushConfigured(),
    sendWebPushNotification: (...args: unknown[]) => (mockSendWebPush as any)(...args),
  };
});

import { runDailyQuoteJob } from '../dailyQuoteJob';

const SUBSCRIPTION = {
  endpoint: 'https://push.example.test/sub/abc',
  keys: { p256dh: 'p256dh-key', auth: 'auth-key' },
};

function deviceDoc(id: string, data: Record<string, unknown>) {
  return { id, data: () => data, ref: { path: `user_devices/a@example.com/devices/${id}`, set: jest.fn() } };
}

let batchSets: unknown[];
function buildDb(devices: ReturnType<typeof deviceDoc>[]) {
  batchSets = [];
  return {
    collection(name: string) {
      if (name === 'user_devices') {
        return {
          doc: () => ({
            get: async () => ({ exists: true }),
            collection: () => ({ get: async () => ({ docs: devices }) }),
          }),
        };
      }
      if (name === 'dailyQuoteHistory') {
        return { add: async () => ({ id: 'hist-1' }) };
      }
      throw new Error(`unexpected collection ${name}`);
    },
    batch: () => ({
      set: (ref: unknown) => batchSets.push(ref),
      commit: async () => undefined,
    }),
  };
}

let databaseSpy: jest.SpyInstance;
beforeEach(() => {
  mockWebPushConfigured.mockReturnValue(true);
  mockSendWebPush.mockClear();
  databaseSpy = jest.spyOn(admin, 'database').mockImplementation(() => {
    throw new Error('Realtime Database must not be used for daily quotes');
  });
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

const webDevices = () => [
  deviceDoc('web-with-push', { deviceType: 'web', webPushSubscription: SUBSCRIPTION }),
  deviceDoc('web-no-push', { deviceType: 'web' }),
];

it('sends to web devices with a subscription and skips the rest without touching RTDB', async () => {
  mockDb = buildDb(webDevices());
  const stats = await runDailyQuoteJob({ targetEmails: ['a@example.com'], timeOfDay: 'immediate', reason: 'test' });
  expect(stats.skipped.webDevice).toBe(1);
  expect(stats.attemptedDeliveries).toBe(1);
  expect(stats.eligibleDevices).toBe(1);
  expect(stats.sent).toBe(1);
  expect(stats.recipientsSample.map((r) => r.deviceId)).toEqual(['web-with-push']);
  expect(mockSendWebPush).toHaveBeenCalledTimes(1);
  expect(databaseSpy).not.toHaveBeenCalled();
  // Only the delivered device gets its "last quote" markers updated.
  expect(batchSets).toHaveLength(1);
});

it('skips every web device when web push is not configured', async () => {
  mockWebPushConfigured.mockReturnValue(false);
  mockDb = buildDb(webDevices());
  const stats = await runDailyQuoteJob({ targetEmails: ['a@example.com'], timeOfDay: 'immediate', reason: 'test' });
  expect(stats.skipped.webDevice).toBe(2);
  expect(stats.attemptedDeliveries).toBe(0);
  expect(stats.sent).toBe(0);
  expect(mockSendWebPush).not.toHaveBeenCalled();
  expect(databaseSpy).not.toHaveBeenCalled();
  expect(batchSets).toHaveLength(0);
});
