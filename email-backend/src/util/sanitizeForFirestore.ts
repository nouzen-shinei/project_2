/**
 * Removes `undefined` values recursively, because Firestore rejects them.
 *
 * Only plain objects are treated as maps. FieldValue sentinels, Timestamps,
 * Dates and other class instances pass through untouched: copying their own
 * fields would turn `serverTimestamp()` into `{}` and a Timestamp into a
 * `{ _seconds, _nanoseconds }` map, which TTL policies and range queries ignore.
 */
export function sanitizeForFirestore(value: any): any {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (Array.isArray(value)) {
    return value.map(sanitizeForFirestore).filter((v) => v !== undefined);
  }
  if (typeof value === 'object') {
    const proto = Object.getPrototypeOf(value);
    if (proto && proto !== Object.prototype) {
      return value;
    }
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(value)) {
      const cleaned = sanitizeForFirestore(v);
      if (cleaned !== undefined) out[k] = cleaned;
    }
    return out;
  }
  return value;
}
