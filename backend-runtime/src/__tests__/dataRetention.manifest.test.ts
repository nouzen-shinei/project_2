// Data retention: the policy registry, the client / email-backend constants,
// and the TTL policies declared in firestore.indexes.json must describe the
// same set of collections. A policy without a TTL override would never delete
// anything; a TTL override without a policy would have no writer setting
// `deleteAt`. A source guard also checks that backend code creating documents
// in a TTL collection sets `deleteAt`.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import * as admin from 'firebase-admin';
import { RETENTION_POLICIES, TTL_FIELD, deleteAtFor, retentionDays, type RetentionPolicy } from '../lib/dataRetention';

const REPO_ROOT = resolve(__dirname, '../../..');
const BACKEND_SRC = resolve(__dirname, '..');

interface FieldOverride {
  collectionGroup: string;
  fieldPath: string;
  ttl?: boolean;
  indexes?: unknown[];
}

const indexes = JSON.parse(readFileSync(resolve(REPO_ROOT, 'firestore.indexes.json'), 'utf8')) as {
  fieldOverrides?: FieldOverride[];
};
const ttlOverrides = (indexes.fieldOverrides ?? []).filter((override) => override.ttl === true);
const policies = Object.entries(RETENTION_POLICIES) as Array<[string, RetentionPolicy]>;

/** Durations declared as `name: <days>` in another codebase's retention module. */
function declaredDays(file: string, name: string): number | null {
  const source = readFileSync(resolve(REPO_ROOT, file), 'utf8');
  expect(source).toContain(`TTL_FIELD = '${TTL_FIELD}'`);
  const match = source.match(new RegExp(`\\b${name}:\\s*(\\d+)`));
  return match ? Number(match[1]) : null;
}

describe('TTL manifest', () => {
  it('declares exactly one TTL override on deleteAt for every policy', () => {
    for (const [name, policy] of policies) {
      const matches = ttlOverrides.filter((o) => o.collectionGroup === policy.collectionGroup);
      expect({ name, matches: matches.map((o) => o.fieldPath) }).toEqual({ name, matches: [TTL_FIELD] });
    }
  });

  it('has no TTL override without a policy, and none on another field', () => {
    const groups = new Set<string>(policies.map(([, policy]) => policy.collectionGroup));
    for (const override of ttlOverrides) {
      expect(groups.has(override.collectionGroup)).toBe(true);
      expect(override.fieldPath).toBe(TTL_FIELD);
      // Indexing a monotonically increasing TTL timestamp only adds write cost.
      expect(override.indexes).toEqual([]);
    }
  });

  it('keeps the app client durations equal to the registry', () => {
    const clientPolicies = policies.filter(([, policy]) => policy.writers.includes('client'));
    expect(clientPolicies.length).toBeGreaterThan(0);
    for (const [name, policy] of clientPolicies) {
      expect({ name, days: declaredDays('lib/dataRetention.ts', name) }).toEqual({ name, days: policy.defaultDays });
    }
  });

  it('keeps the email-backend durations equal to the registry', () => {
    const emailPolicies = policies.filter(([, policy]) => policy.writers.includes('email-backend'));
    expect(emailPolicies.length).toBeGreaterThan(0);
    for (const [name, policy] of emailPolicies) {
      expect({ name, days: declaredDays('email-backend/src/dataRetention.ts', name) }).toEqual({
        name,
        days: policy.defaultDays,
      });
    }
  });

  it('gives env overrides only to backend-only policies', () => {
    for (const [name, policy] of policies) {
      const backendOnly = policy.writers.length === 1 && policy.writers[0] === 'backend';
      if (backendOnly) expect({ name, env: policy.env }).toEqual({ name, env: expect.stringMatching(/^RETENTION_DAYS_[A-Z_]+$/) });
      else expect({ name, env: policy.env }).toEqual({ name, env: undefined });
    }
  });
});

// ---------------------------------------------------------------------------
// Source guard: direct creates in TTL collections must set deleteAt
// ---------------------------------------------------------------------------

function listSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (entry === '__tests__' || entry === 'node_modules') continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...listSourceFiles(full));
    else if (entry.endsWith('.ts') && !entry.endsWith('.d.ts')) out.push(full);
  }
  return out;
}

/** Index just past the bracket that closes the one at `open`; skips strings and comments. */
function skipBalanced(src: string, open: number): number {
  const pairs: Record<string, string> = { '(': ')', '{': '}', '[': ']' };
  const stack: string[] = [];
  let i = open;
  while (i < src.length) {
    const c = src[i];
    if (c === '"' || c === "'" || c === '`') {
      const quote = c;
      i += 1;
      while (i < src.length && src[i] !== quote) {
        if (src[i] === '\\') i += 1;
        else if (quote === '`' && src.startsWith('${', i)) {
          i = skipBalanced(src, i + 1) - 1;
        }
        i += 1;
      }
    } else if (src.startsWith('//', i)) {
      i = src.indexOf('\n', i);
      if (i < 0) return src.length;
      continue;
    } else if (src.startsWith('/*', i)) {
      i = src.indexOf('*/', i) + 1;
    } else if (pairs[c]) {
      stack.push(pairs[c]);
    } else if (c === ')' || c === '}' || c === ']') {
      stack.pop();
      if (stack.length === 0) return i + 1;
    }
    i += 1;
  }
  return src.length;
}

interface DirectCreate {
  location: string;
  text: string;
}

/**
 * Finds `.collection('<group>')` chains that create a document directly:
 * `.add(...)`, or `.doc(...).set(...)` / `.create(...)` without `merge: true`.
 * Writes through a stored ref (`tx.set(ref, ...)`) are covered by the writer
 * tests instead.
 */
function findDirectCreates(file: string, group: string): DirectCreate[] {
  const src = readFileSync(file, 'utf8');
  const found: DirectCreate[] = [];
  const needle = `.collection('${group}')`;
  for (let at = src.indexOf(needle); at >= 0; at = src.indexOf(needle, at + 1)) {
    let i = at + needle.length;
    const skipWs = () => {
      while (/\s/.test(src[i] ?? '')) i += 1;
    };
    skipWs();
    if (src.startsWith('.doc(', i)) {
      i = skipBalanced(src, i + '.doc'.length);
      skipWs();
    }
    const method = /^\.(add|set|create)\(/.exec(src.slice(i, i + 10));
    if (!method) continue;
    const end = skipBalanced(src, i + method[0].length - 1);
    const call = src.slice(i, end);
    if (method[1] === 'set' && /merge:\s*true/.test(call)) continue;
    const line = src.slice(0, at).split('\n').length;
    found.push({ location: `${relative(REPO_ROOT, file)}:${line}`, text: src.slice(at, end) });
  }
  return found;
}

describe('TTL source guard', () => {
  const backendFiles = listSourceFiles(BACKEND_SRC);
  const backendGroups = policies
    .filter(([, policy]) => policy.writers.includes('backend'))
    .map(([, policy]) => policy.collectionGroup);

  it('finds the known direct creates (guard self-check)', () => {
    const auditCreates = backendFiles.flatMap((file) => findDirectCreates(file, 'tenantAuditLogs'));
    expect(auditCreates.length).toBeGreaterThanOrEqual(20);
  });

  it.each(backendGroups)('every direct create in %s sets deleteAt (or is marked ttl: none)', (group) => {
    const missing = backendFiles
      .flatMap((file) => findDirectCreates(file, group))
      .filter((create) => !create.text.includes('TTL_FIELD') && !/ttl:\s*none/.test(create.text))
      .map((create) => create.location);
    expect(missing).toEqual([]);
  });
});

describe('retentionDays / deleteAtFor', () => {
  const DAY_MS = 24 * 60 * 60 * 1000;

  it('uses the default, an env override, and clamps the override', () => {
    expect(retentionDays('webhookEvents', {})).toBe(180);
    expect(retentionDays('webhookEvents', { RETENTION_DAYS_WEBHOOK_EVENTS: '30' })).toBe(30);
    expect(retentionDays('webhookEvents', { RETENTION_DAYS_WEBHOOK_EVENTS: '0' })).toBe(1);
    expect(retentionDays('webhookEvents', { RETENTION_DAYS_WEBHOOK_EVENTS: '999999' })).toBe(3650);
    expect(retentionDays('webhookEvents', { RETENTION_DAYS_WEBHOOK_EVENTS: 'abc' })).toBe(180);
    expect(retentionDays('webhookEvents', { RETENTION_DAYS_WEBHOOK_EVENTS: '  ' })).toBe(180);
    // Multi-writer policies ignore env so every codebase agrees.
    expect(retentionDays('reminderHistory', { RETENTION_DAYS_REMINDER_HISTORY: '5' } as NodeJS.ProcessEnv)).toBe(730);
  });

  it('returns a Firestore Timestamp counted from Date, ms or ISO input', () => {
    const from = Date.parse('2026-03-01T00:00:00.000Z');
    for (const input of [new Date(from), from, '2026-03-01T00:00:00.000Z']) {
      const ts = deleteAtFor('sharedFiles', input, 30);
      expect(ts).toBeInstanceOf(admin.firestore.Timestamp);
      expect(ts.toMillis()).toBe(from + 30 * DAY_MS);
    }
  });

  it('throws on an unparseable start rather than writing a record that never expires', () => {
    expect(() => deleteAtFor('sharedFiles', 'not-a-date')).toThrow(/invalid start time/);
    expect(() => deleteAtFor('sharedFiles', Number.NaN)).toThrow(/invalid start time/);
  });
});
