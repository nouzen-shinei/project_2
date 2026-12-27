import { describe, expect, it } from 'vitest';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { sanitizeForFirestore } from './sanitizeForFirestore.js';
import { EMAIL_BACKEND_RETENTION_DAYS, TTL_FIELD, ttlDeleteAt } from '../dataRetention.js';

describe('sanitizeForFirestore', () => {
  it('drops undefined values in nested plain objects and arrays', () => {
    expect(sanitizeForFirestore({ a: 1, b: undefined, c: { d: undefined, e: [1, undefined, 2] } })).toEqual({
      a: 1,
      c: { e: [1, 2] },
    });
  });

  it('passes FieldValue sentinels, Timestamps and Dates through untouched', () => {
    const serverTs = FieldValue.serverTimestamp();
    const increment = FieldValue.increment(1);
    const ts = Timestamp.now();
    const date = new Date();
    const out = sanitizeForFirestore({ createdAt: serverTs, n: increment, [TTL_FIELD]: ts, at: date });
    expect(out.createdAt).toBe(serverTs);
    expect(out.n).toBe(increment);
    expect(out[TTL_FIELD]).toBe(ts);
    expect(out.at).toBe(date);
  });
});

describe('ttlDeleteAt', () => {
  it('returns a Timestamp reminderHistory days out', () => {
    const from = Date.parse('2026-01-01T00:00:00.000Z');
    const ts = ttlDeleteAt('reminderHistory', from);
    expect(ts).toBeInstanceOf(Timestamp);
    expect(ts.toMillis()).toBe(from + EMAIL_BACKEND_RETENTION_DAYS.reminderHistory * 24 * 60 * 60 * 1000);
  });
});
