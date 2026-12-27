// Data retention: backend writers set `deleteAt` (a Firestore Timestamp) on
// the documents their TTL policy covers. Exercised through the real exported
// writers / routes against a small in-memory Firestore.
import crypto from 'crypto';
import type { Server } from 'http';
import * as admin from 'firebase-admin';

process.env.TEST_MODE = '1';
process.env.INTERNAL_API_KEY = process.env.INTERNAL_API_KEY || 'data-retention-secret';

// Share links embed the web app URL, which normally comes from Firestore
// appSettings through the real Admin SDK handle. Pin it so nothing tries to
// reach Firebase.
jest.mock('../runtimeEndpoints', () => ({
  __esModule: true,
  ...jest.requireActual('../runtimeEndpoints'),
  getWebAppBaseUrl: async () => 'https://app.example.test',
  getEmailBackendBaseUrl: async () => null,
}));

jest.mock('../maintenanceMode', () => ({
  __esModule: true,
  ...jest.requireActual('../maintenanceMode'),
  getMaintenanceMode: async () => ({ enabled: false }),
}));

import { recordBillingOpsEvent } from '../billing/billingOps';
import { handleRazorpayWebhook } from '../billing/razorpay';
import { createApp } from '../app';

const DAY_MS = 24 * 60 * 60 * 1000;

/** Minimal in-memory Firestore: docs by path, empty query results. */
function createMemoryDb() {
  const docs = new Map<string, Record<string, any>>();
  let autoId = 0;
  const snapshot = (path: string) => ({
    id: path.split('/').pop(),
    ref: docRef(path),
    exists: docs.has(path),
    data: () => (docs.has(path) ? { ...docs.get(path) } : undefined),
    get: (field: string) => docs.get(path)?.[field],
  });
  const write = (path: string, data: Record<string, any>, merge?: boolean) => {
    docs.set(path, merge ? { ...(docs.get(path) || {}), ...data } : { ...data });
  };
  function docRef(path: string): any {
    return {
      id: path.split('/').pop(),
      path,
      get: async () => snapshot(path),
      set: async (data: Record<string, any>, options?: { merge?: boolean }) => write(path, data, options?.merge),
      update: async (data: Record<string, any>) => write(path, data, true),
      delete: async () => void docs.delete(path),
      collection: (name: string) => collectionRef(`${path}/${name}`),
    };
  }
  const readField = (data: Record<string, any>, field: string) =>
    field.split('.').reduce<any>((value, key) => (value == null ? undefined : value[key]), data);
  /** Equality filters + limit over the docs directly in `path` (or all, for a collection group). */
  function query(path: string | null, filters: Array<[string, unknown]> = [], max?: number): any {
    const run = () => {
      const matched = [...docs.entries()]
        .filter(([key]) => {
          if (path === null) return true;
          if (!key.startsWith(`${path}/`)) return false;
          return !key.slice(path.length + 1).includes('/');
        })
        .filter(([, data]) => filters.every(([field, value]) => readField(data, field) === value))
        .slice(0, max ?? Number.MAX_SAFE_INTEGER)
        .map(([key]) => snapshot(key));
      return { empty: matched.length === 0, size: matched.length, docs: matched, forEach: (fn: any) => matched.forEach(fn) };
    };
    const q: any = {
      where: (field: string, op: string, value: unknown) =>
        op === '==' ? query(path, [...filters, [field, value]], max) : query(path, filters, max),
      orderBy: () => q,
      limit: (n: number) => query(path, filters, n),
      select: () => q,
      startAfter: () => q,
      get: async () => run(),
      count: () => ({ get: async () => ({ data: () => ({ count: run().size }) }) }),
    };
    return q;
  }
  function collectionRef(path: string): any {
    return Object.assign(query(path), {
      path,
      doc: (id?: string) => docRef(`${path}/${id ?? `auto-${++autoId}`}`),
      add: async (data: Record<string, any>) => {
        const ref = docRef(`${path}/auto-${++autoId}`);
        await ref.set(data);
        return ref;
      },
    });
  }
  const db: any = {
    collection: (name: string) => collectionRef(name),
    collectionGroup: () => query(null),
    batch: () => {
      const ops: Array<() => void> = [];
      return {
        set: (ref: any, data: any, options?: any) => ops.push(() => write(ref.path, data, options?.merge)),
        update: (ref: any, data: any) => ops.push(() => write(ref.path, data, true)),
        delete: (ref: any) => ops.push(() => docs.delete(ref.path)),
        commit: async () => ops.forEach((op) => op()),
      };
    },
    runTransaction: async (fn: (tx: any) => Promise<unknown>) =>
      fn({
        get: async (ref: any) => (typeof ref.get === 'function' ? ref.get() : snapshot(ref.path)),
        getAll: async (...refs: any[]) => Promise.all(refs.map((ref) => ref.get())),
        set: (ref: any, data: any, options?: any) => write(ref.path, data, options?.merge),
        update: (ref: any, data: any) => write(ref.path, data, true),
        create: (ref: any, data: any) => write(ref.path, data),
        delete: (ref: any) => docs.delete(ref.path),
      }),
  };
  return { db, docs, docsIn: (prefix: string) => [...docs.entries()].filter(([key]) => key.startsWith(`${prefix}/`)) };
}

function expectDeleteAtAround(value: unknown, days: number, nowMs: number) {
  expect(value).toBeInstanceOf(admin.firestore.Timestamp);
  const ms = (value as admin.firestore.Timestamp).toMillis();
  expect(Math.abs(ms - (nowMs + days * DAY_MS))).toBeLessThan(60_000);
}

beforeEach(() => {
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

it('billingOpsEvents: recordBillingOpsEvent sets deleteAt 365 days out', async () => {
  const { db, docsIn } = createMemoryDb();
  await recordBillingOpsEvent(db, { type: 'backfill_run', status: 'ok' } as any);
  const [[, stored]] = docsIn('billingOpsEvents');
  expectDeleteAtAround(stored.deleteAt, 365, Date.now());
});

it('webhookEvents: the dedupe record carries deleteAt and keeps it through the final merge', async () => {
  const { db, docsIn } = createMemoryDb();
  const parsedBody = {
    event: 'retention.test',
    created_at: Math.floor(Date.now() / 1000),
    payload: { subscription: { entity: { id: 'sub_1', notes: { tenantId: 'tenant-1', planId: 'pro' } } } },
  };
  await handleRazorpayWebhook({ db, rawBody: JSON.stringify(parsedBody), parsedBody: parsedBody as any }).catch(
    () => undefined, // later processing may not fit the fake; the dedupe write happens first
  );
  const events = docsIn('webhookEvents');
  expect(events).toHaveLength(1);
  const [, stored] = events[0];
  expectDeleteAtAround(stored.deleteAt, 180, Date.now());
  expect(stored.processingOutcome).toBeDefined(); // the finally-block merge ran
});

describe('sharedFiles routes', () => {
  const SECRET = process.env.INTERNAL_API_KEY as string;
  const token = () => {
    const body = Buffer.from(
      JSON.stringify({ sub: 'user-1', email: 'user@example.com', exp: Math.floor(Date.now() / 1000) + 300 }),
    ).toString('base64url');
    return `${body}.${crypto.createHmac('sha256', SECRET).update(body).digest('base64url')}`;
  };
  let server: Server;
  let base: string;
  let memory: ReturnType<typeof createMemoryDb>;

  beforeAll(async () => {
    memory = createMemoryDb();
    const app = createApp({
      overrides: {
        getFirestore: () => memory.db,
        requireTenantMembershipAccess: async (_ctx: any, tenantId: string) => ({
          tenantId,
          role: 'member',
          membershipId: 'm-1',
        }),
      },
    });
    server = app.listen(0);
    await new Promise<void>((resolve) => server.once('listening', () => resolve()));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('no address');
    base = `http://127.0.0.1:${address.port}`;
  });
  afterAll(async () => {
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const create = async (extra: Record<string, unknown>) => {
    const res = await fetch(`${base}/shared-files`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token()}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tenantId: 'tenant-1',
        fileUrl: 'https://firebasestorage.googleapis.com/v0/b/x/o/tenants%2Ftenant-1%2Ff.pdf?alt=media',
        fileName: 'f.pdf',
        ...extra,
      }),
    });
    const body = await res.json();
    return { status: res.status, body };
  };

  it('sets deleteAt 30 days after an explicit expiry', async () => {
    const expiresAt = new Date(Date.now() + 7 * DAY_MS).toISOString();
    const res = await create({ expiresAt });
    expect(res.status).toBe(200);
    const stored = memory.docs.get(`sharedFiles/${res.body.token}`)!;
    expect(stored.expiresAt).toBe(expiresAt);
    expectDeleteAtAround(stored.deleteAt, 30, Date.parse(expiresAt));
  });

  it('leaves links without an expiry permanent', async () => {
    const res = await create({});
    expect(res.status).toBe(200);
    const stored = memory.docs.get(`sharedFiles/${res.body.token}`)!;
    expect(stored).not.toHaveProperty('deleteAt');
  });
});

describe('tenant onboarding routes: invites, join codes, join requests, audit logs', () => {
  const SECRET = process.env.INTERNAL_API_KEY as string;
  const TENANT = 'tenant-onboard';
  const tokenFor = (sub: string, email: string) => {
    const body = Buffer.from(JSON.stringify({ sub, email, exp: Math.floor(Date.now() / 1000) + 300 })).toString(
      'base64url',
    );
    return `${body}.${crypto.createHmac('sha256', SECRET).update(body).digest('base64url')}`;
  };
  let server: Server;
  let base: string;
  let memory: ReturnType<typeof createMemoryDb>;

  beforeAll(async () => {
    memory = createMemoryDb();
    memory.docs.set(`tenants/${TENANT}`, { name: 'Onboard Academy', slug: 'onboard', status: 'active' });
    const app = createApp({
      overrides: {
        getFirestore: () => memory.db,
        requireTenantMembershipAccess: async (_ctx: any, tenantId: string) => ({
          tenantId,
          role: 'owner',
          membershipId: `${tenantId}_admin-1`,
        }),
        isTenantEmailActiveMember: async () => false,
        logTenantAuditEvent: async () => undefined,
        sendTenantJoinRequestNotification: async () => undefined,
      } as any,
    });
    server = app.listen(0);
    await new Promise<void>((resolve) => server.once('listening', () => resolve()));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('no address');
    base = `http://127.0.0.1:${address.port}`;
  });
  afterAll(async () => {
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const post = async (path: string, body: unknown, token = tokenFor('admin-1', 'admin@example.com')) => {
    const res = await fetch(`${base}${path}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  const auditFor = (action: string) =>
    memory.docsIn('tenantAuditLogs').find(([, data]) => data.action === action)?.[1];

  it('invite: deleteAt 90 days after expiresAt, kept out of the API response; audit entry 1095 days', async () => {
    const res = await post(`/tenants/${TENANT}/invites`, { email: 'new@example.com', role: 'member', expiresInDays: 7 });
    expect(res.status).toBe(200);
    expect(res.body.invite).not.toHaveProperty('deleteAt');
    const stored = memory.docs.get(`tenantInvites/${res.body.invite.id}`)!;
    expectDeleteAtAround(stored.deleteAt, 90, Date.parse(stored.expiresAt));
    expectDeleteAtAround(auditFor('membership_invited')?.deleteAt, 1095, Date.now());
  });

  it('join code: deleteAt follows expiry, is absent without one, and is set on revocation', async () => {
    const expiring = await post(`/tenants/${TENANT}/codes`, { expiresInDays: 7 });
    expect(expiring.status).toBe(200);
    const permanent = await post(`/tenants/${TENANT}/codes`, {});
    expect(permanent.status).toBe(200);
    const codes = memory.docsIn('tenantCodes');
    const withExpiry = codes.find(([, data]) => typeof data.expiresAt === 'string')!;
    const withoutExpiry = codes.find(([, data]) => data.expiresAt === undefined)!;
    expectDeleteAtAround(withExpiry[1].deleteAt, 90, Date.parse(withExpiry[1].expiresAt));
    expect(withoutExpiry[1]).not.toHaveProperty('deleteAt');

    const codeId = withoutExpiry[0].split('/').pop();
    const revoked = await post(`/tenants/${TENANT}/codes/${codeId}/revoke`, {});
    expect(revoked.status).toBe(200);
    const after = memory.docs.get(withoutExpiry[0])!;
    expect(after.status).toBe('revoked');
    expectDeleteAtAround(after.deleteAt, 90, Date.now());
  });

  it('join request: deleteAt 90 days after its 30-day expiry', async () => {
    const code = memory.docsIn('tenantCodes').find(([, data]) => data.status === 'active')![1].code;
    const res = await post('/tenants/join-code/claim', { code }, tokenFor('joiner-1', 'joiner@example.com'));
    expect(res.status).toBe(200);
    const requests = memory.docsIn('tenantJoinRequests');
    expect(requests).toHaveLength(1);
    const [, request] = requests[0];
    expect(Date.parse(request.expiresAt) - Date.now()).toBeGreaterThan(29.9 * DAY_MS);
    expectDeleteAtAround(request.deleteAt, 90, Date.parse(request.expiresAt));
  });
});
