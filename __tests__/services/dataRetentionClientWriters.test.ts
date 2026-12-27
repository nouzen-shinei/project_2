// Data retention, client writers: documents the app writes straight to
// Firestore must carry `deleteAt` as a real Firestore Timestamp, because the
// TTL policy ignores any other type (see lib/dataRetention.ts).
//
// The real `Timestamp` class from firebase/firestore is used on purpose: the
// admin-history bug this guards against was a helper that turned Timestamps
// into `{ seconds, nanoseconds }` maps, which a fake Timestamp would not show.

const mockAddDoc = jest.fn(async (..._args: any[]) => ({ id: 'new-doc' }));
const mockUpdateDoc = jest.fn(async (..._args: any[]) => {});
const mockGetDoc = jest.fn(async (..._args: any[]): Promise<any> => undefined);

jest.mock('firebase/firestore', () => {
  const actual = jest.requireActual('firebase/firestore');
  return {
    __esModule: true,
    ...actual,
    collection: (_db: unknown, ...segments: string[]) => ({ __type: 'collection', path: segments.join('/') }),
    doc: (_db: unknown, ...segments: string[]) => ({ __type: 'doc', path: segments.join('/') }),
    addDoc: (...args: any[]) => mockAddDoc(...args),
    updateDoc: (...args: any[]) => mockUpdateDoc(...args),
    getDoc: (...args: any[]) => mockGetDoc(...args),
  };
});
jest.mock('@/config/firebase', () => ({
  __esModule: true,
  firestore: { __mockFirestore: true },
  database: { __mockDatabase: true },
  auth: { currentUser: null },
  storage: { __mockStorage: true },
}));
jest.mock('../../config/firebase', () => ({
  __esModule: true,
  firestore: { __mockFirestore: true },
  database: { __mockDatabase: true },
  auth: { currentUser: null },
  storage: { __mockStorage: true },
}));
jest.mock('@/lib/logger', () => ({
  __esModule: true,
  logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn(), metric: jest.fn() },
}));
jest.mock('react-native', () => ({
  __esModule: true,
  Platform: { OS: 'ios' },
  Dimensions: { get: () => ({ width: 375, height: 812, scale: 2, fontScale: 1 }) },
}));
// Remaining module-scope imports of deviceTrackingService (same stubs as
// deviceTrackingRuntime.test.ts).
jest.mock('@/hooks/useAuthUnified', () => ({
  __esModule: true,
  authService: { signOut: jest.fn(async () => {}), getCurrentUser: jest.fn(() => null) },
}));
jest.mock('@/lib/expoProjectId', () => ({ __esModule: true, resolveExpoProjectId: jest.fn(() => 'project-id') }));
jest.mock('@/lib/notificationChannels', () => ({ __esModule: true, resolveNotificationChannelId: jest.fn(() => 'default') }));
jest.mock('@/services/tenantService', () => ({ __esModule: true, tenantService: {} }));
jest.mock('@/services/internalTokenManager', () => ({
  __esModule: true,
  internalTokenManager: { getToken: jest.fn(async () => 'token'), setBaseUrl: jest.fn() },
}));
jest.mock('@/services/maintenanceAlert', () => ({ __esModule: true, maybeShowMaintenanceAlertFromRaw: jest.fn() }));
jest.mock('@/services/runtimeEndpoints', () => ({
  __esModule: true,
  runtimeEndpoints: { getSnapshot: jest.fn(() => ({})), getPreferredBackendBaseUrl: jest.fn(() => undefined) },
}));
jest.mock('@/services/chatReceiptSync', () => ({
  __esModule: true,
  confirmInboundChatDeliveryFromNotificationData: jest.fn(async () => {}),
  flushPendingInboundChatDeliveryReceipts: jest.fn(async () => {}),
}));
jest.mock('expo-device', () => ({ __esModule: true, getDeviceTypeAsync: jest.fn(async () => 0), DeviceType: { PHONE: 1, TABLET: 2, DESKTOP: 3, TV: 4, UNKNOWN: 0 } }));
jest.mock('expo-notifications', () => ({ __esModule: true, getPermissionsAsync: jest.fn(async () => ({ status: 'granted' })) }));
jest.mock('expo-network', () => ({ __esModule: true, getNetworkStateAsync: jest.fn(async () => ({})) }));
jest.mock('expo-application', () => ({ __esModule: true, nativeApplicationVersion: '1.0.0' }));
jest.mock('expo-constants', () => ({ __esModule: true, default: { expoConfig: {} } }));
jest.mock('expo-localization', () => ({ __esModule: true, getLocales: jest.fn(() => []) }));
jest.mock('expo-location', () => ({ __esModule: true, getForegroundPermissionsAsync: jest.fn(async () => ({ status: 'denied' })) }));
jest.mock('expo-image-picker', () => ({ __esModule: true, getCameraPermissionsAsync: jest.fn(async () => ({ status: 'denied' })) }));
jest.mock('expo-audio', () => ({ __esModule: true, getRecordingPermissionsAsync: jest.fn(async () => ({ status: 'denied' })) }));
jest.mock('expo-secure-store', () => ({ __esModule: true, getItemAsync: jest.fn(async () => null), setItemAsync: jest.fn(async () => {}) }));
jest.mock('expo-crypto', () => ({ __esModule: true, digestStringAsync: jest.fn(async () => 'digest'), CryptoDigestAlgorithm: { SHA256: 'SHA-256' } }));
jest.mock('@react-native-async-storage/async-storage', () => ({
  __esModule: true,
  default: { getItem: jest.fn(async () => null), setItem: jest.fn(async () => {}), removeItem: jest.fn(async () => {}) },
}));
jest.mock('react-native-device-info', () => ({ __esModule: true, default: { getUniqueId: jest.fn(async () => 'unique-id') } }));
jest.mock('crypto-js/sha256', () => ({ __esModule: true, default: jest.fn(() => ({ toString: () => 'sha256-hash' })) }));

import { Timestamp } from 'firebase/firestore';
import { CLIENT_RETENTION_DAYS } from '../../lib/dataRetention';
import { adminNotificationHistoryService } from '../../services/adminNotificationHistoryService';
import { deviceTrackingService } from '../../services/deviceTrackingService';
import { reminderHistoryService } from '../../services/reminderHistoryService';

const DAY_MS = 24 * 60 * 60 * 1000;

function expectDeleteAtAround(value: unknown, days: number) {
  expect(value).toBeInstanceOf(Timestamp);
  const daysOut = ((value as Timestamp).toMillis() - Date.now()) / DAY_MS;
  expect(daysOut).toBeGreaterThan(days - 0.01);
  expect(daysOut).toBeLessThanOrEqual(days);
}

beforeEach(() => {
  mockAddDoc.mockClear();
  mockUpdateDoc.mockReset();
  mockUpdateDoc.mockImplementation(async () => {});
  mockGetDoc.mockReset();
});

describe('admin_notification_history', () => {
  it('stores deleteAt and keeps sentAt/createdAt as real Timestamps', async () => {
    const sentAt = Timestamp.fromMillis(Date.now() - 60_000);
    const id = await adminNotificationHistoryService.saveNotificationHistory(
      {
        adminEmail: 'admin@example.com',
        adminName: 'Admin',
        title: 'Hello',
        body: 'World',
        type: 'info',
        priority: 'normal',
        targetUsers: ['a@example.com'],
        targetDevices: [],
        totalTargets: 1,
        successfulDeliveries: 1,
        failedDeliveries: 0,
        userResults: [],
        deviceResults: [],
        deliveryMethod: 'push',
        onlineOnly: false,
        data: { nested: { keep: true, drop: undefined } },
        sentAt,
      } as any,
      { tenantId: 'tenant-1', tenantName: 'Tenant One' },
    );
    expect(id).toBe('new-doc');
    expect(mockAddDoc).toHaveBeenCalledTimes(1);
    const [target, stored] = mockAddDoc.mock.calls[0];
    expect(target).toEqual({ __type: 'collection', path: 'admin_notification_history' });
    expectDeleteAtAround(stored.deleteAt, CLIENT_RETENTION_DAYS.adminNotificationHistory);
    expect(stored.sentAt).toBeInstanceOf(Timestamp);
    expect(stored.sentAt.toMillis()).toBe(sentAt.toMillis());
    expect(stored.createdAt).toBeInstanceOf(Timestamp);
    expect(stored.updatedAt).toBeInstanceOf(Timestamp);
    // The cleaner still drops undefined values inside plain objects.
    expect(stored.data).toEqual({ nested: { keep: true } });
  });
});

describe('device_actions', () => {
  it('stores deleteAt on every logged device action', async () => {
    await (deviceTrackingService as any).logDeviceAction({
      actionType: 'logout',
      deviceId: 'device-1',
      userId: 'user@example.com',
    });
    expect(mockAddDoc).toHaveBeenCalledTimes(1);
    const [target, stored] = mockAddDoc.mock.calls[0];
    expect(target).toEqual({ __type: 'collection', path: 'device_actions' });
    expect(stored).toMatchObject({ actionType: 'logout', deviceId: 'device-1', userId: 'user@example.com' });
    expect(stored.timestamp).toBeInstanceOf(Timestamp);
    expectDeleteAtAround(stored.deleteAt, CLIENT_RETENTION_DAYS.deviceActions);
  });
});

describe('logout_signals', () => {
  const unconsumed = { exists: () => true, data: () => ({ consumed: false, userEmail: 'user@example.com' }) };

  it('sets deleteAt only when the device consumes the signal', async () => {
    mockGetDoc.mockResolvedValue(unconsumed);
    await expect(deviceTrackingService.checkLogoutSignal('user@example.com', 'device-1')).resolves.toBe(true);
    expect(mockUpdateDoc).toHaveBeenCalledTimes(1);
    const [target, patch] = mockUpdateDoc.mock.calls[0];
    expect(target).toEqual({ __type: 'doc', path: 'logout_signals/user@example.com_device-1' });
    expect(patch.consumed).toBe(true);
    expect(patch.consumedAt).toBeInstanceOf(Timestamp);
    expectDeleteAtAround(patch.deleteAt, CLIENT_RETENTION_DAYS.logoutSignals);
  });

  it('still consumes the signal when the update with deleteAt is rejected', async () => {
    mockGetDoc.mockResolvedValue(unconsumed);
    mockUpdateDoc.mockRejectedValueOnce(Object.assign(new Error('denied'), { code: 'permission-denied' }));
    await expect(deviceTrackingService.checkLogoutSignal('user@example.com', 'device-1')).resolves.toBe(true);
    expect(mockUpdateDoc).toHaveBeenCalledTimes(2);
    const [, retryPatch] = mockUpdateDoc.mock.calls[1];
    expect(retryPatch.consumed).toBe(true);
    expect(retryPatch).not.toHaveProperty('deleteAt');
  });

  it('does not touch an already consumed signal', async () => {
    mockGetDoc.mockResolvedValue({ exists: () => true, data: () => ({ consumed: true }) });
    await expect(deviceTrackingService.checkLogoutSignal('user@example.com', 'device-1')).resolves.toBe(false);
    expect(mockUpdateDoc).not.toHaveBeenCalled();
  });
});

describe('reminderHistory / reminderBatches', () => {
  const reminder = (overrides: Record<string, unknown> = {}) =>
    ({
      tenantId: 'tenant-1',
      userId: 'user-1',
      studentId: 'student-1',
      studentName: 'Student',
      reminderType: 'email',
      status: 'success',
      settings: { teacherName: 'Teacher', coachingName: undefined },
      ...overrides,
    }) as any;

  beforeEach(() => {
    jest.spyOn(reminderHistoryService as any, 'ensureTenantId').mockImplementation((id: unknown) => id);
  });
  afterEach(() => jest.restoreAllMocks());

  it('saveReminder stores deleteAt 730 days out', async () => {
    await reminderHistoryService.saveReminder(reminder());
    const [target, stored] = mockAddDoc.mock.calls[0];
    expect(target).toEqual({ __type: 'collection', path: 'reminderHistory' });
    expectDeleteAtAround(stored.deleteAt, CLIENT_RETENTION_DAYS.reminderHistory);
    expect(stored.createdAt).toBeInstanceOf(Timestamp);
  });

  it('saveReminderBatch stores deleteAt on the batch and on every reminder', async () => {
    mockAddDoc.mockResolvedValueOnce({ id: 'batch-1' });
    await reminderHistoryService.saveReminderBatch(
      { tenantId: 'tenant-1', userId: 'user-1', settings: { teacherName: 'Teacher' } } as any,
      [reminder({ studentId: 's-1' }), reminder({ studentId: 's-2' })],
    );
    expect(mockAddDoc).toHaveBeenCalledTimes(3);
    const [[batchTarget, batch], ...rest] = mockAddDoc.mock.calls;
    expect(batchTarget).toEqual({ __type: 'collection', path: 'reminderBatches' });
    expectDeleteAtAround(batch.deleteAt, CLIENT_RETENTION_DAYS.reminderBatches);
    for (const [target, stored] of rest) {
      expect(target).toEqual({ __type: 'collection', path: 'reminderHistory' });
      expect(stored.batchId).toBe('batch-1');
      expectDeleteAtAround(stored.deleteAt, CLIENT_RETENTION_DAYS.reminderHistory);
    }
  });
});
