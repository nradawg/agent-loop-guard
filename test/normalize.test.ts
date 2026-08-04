import { describe, expect, it } from 'vitest';
import { compilePolicy, normalize, normalizeKey, DEFAULT_MASK_KEYS } from '../src/normalize.js';
import { LoopGuardError } from '../src/types.js';

const defaults = compilePolicy({});
const digest = (value: unknown, policy = defaults): string => normalize(value, policy).canonical;

describe('canonical form', () => {
  it('is independent of key order', () => {
    expect(digest({ a: 1, b: 2 })).toBe(digest({ b: 2, a: 1 }));
  });

  it('is independent of key order at every depth', () => {
    expect(digest({ outer: { x: 1, y: [{ p: 1, q: 2 }] } })).toBe(
      digest({ outer: { y: [{ q: 2, p: 1 }], x: 1 } }),
    );
  });

  it('depends on array order, because a reordered list is a different answer', () => {
    expect(digest([1, 2])).not.toBe(digest([2, 1]));
  });

  it('does not confuse a delimiter inside a string with the structure around it', () => {
    expect(digest({ x: ['a,b'] })).not.toBe(digest({ x: ['a', 'b'] }));
  });

  it('separates a missing key from a key holding null', () => {
    expect(digest({ a: 1 })).not.toBe(digest({ a: 1, b: null }));
  });

  it('separates 0 from -0', () => {
    expect(digest({ drift: 0 })).not.toBe(digest({ drift: -0 }));
  });

  it('separates the number 1 from the string "1"', () => {
    expect(digest({ n: 1 })).not.toBe(digest({ n: '1' }));
  });

  it('reads a Date by its instant', () => {
    expect(digest({ at: new Date(1000) })).toBe(digest({ at: new Date(1000) }));
    expect(digest({ at: new Date(1000) })).not.toBe(digest({ at: new Date(2000) }));
  });
});

describe('leaf fingerprints', () => {
  it('qualifies values by path, so the same value elsewhere is a different fact', () => {
    const a = normalize({ left: 'x' }, defaults).leaves;
    const b = normalize({ right: 'x' }, defaults).leaves;
    expect(a).not.toEqual(b);
  });

  it('records an empty container as a fact of its own', () => {
    expect(normalize({ items: [] }, defaults).leaves).toEqual(['items\u0000A0']);
  });

  it('produces no fingerprint for a masked field', () => {
    expect(normalize({ timestamp: 5 }, defaults).leaves).toEqual([]);
  });
});

describe('masking moves a field to the liveness channel rather than deleting it', () => {
  it('drops a default-masked key out of the identity', () => {
    expect(digest({ status: 'pending', elapsedMs: 10 })).toBe(digest({ status: 'pending', elapsedMs: 99 }));
  });

  it('keeps the masked value, with its path', () => {
    expect(normalize({ status: 'pending', elapsedMs: 99 }, defaults).liveness).toEqual([
      { path: 'elapsedMs', value: 99 },
    ]);
  });

  it('treats requestId, request_id and REQUEST-ID as one field', () => {
    for (const key of ['requestId', 'request_id', 'REQUEST-ID']) {
      expect(normalize({ [key]: 'a' }, defaults).liveness).toHaveLength(1);
    }
  });

  it('leaves cursors, tokens, offsets and page numbers in the identity', () => {
    const value = { cursor: 'c1', pageToken: 't1', nextCursor: 'c2', offset: 10, page: 2, seq: 9 };
    expect(normalize(value, defaults).liveness).toEqual([]);
    expect(digest(value)).not.toBe(digest({ ...value, cursor: 'c9' }));
  });

  it('does not mask a cursor-shaped key just because the value looks random', () => {
    expect(DEFAULT_MASK_KEYS).not.toContain('cursor');
    expect(DEFAULT_MASK_KEYS).not.toContain('token');
    expect(DEFAULT_MASK_KEYS).not.toContain('offset');
  });

  it('does not descend into a masked subtree', () => {
    const normalized = normalize({ traceId: { region: 'eu', shard: 4 } }, defaults);
    expect(normalized.liveness).toEqual([{ path: 'traceId', value: { region: 'eu', shard: 4 } }]);
    expect(normalized.leaves).toEqual([]);
  });

  it('masks a nested field by key at any depth', () => {
    const normalized = normalize({ meta: { spanId: 'a', region: 'eu' } }, defaults);
    expect(normalized.liveness.map((entry) => entry.path)).toEqual(['meta.spanId']);
    expect(normalized.leaves).toEqual(['meta.region\u0000s2:eu']);
  });
});

describe('policy configuration', () => {
  it('extends the defaults with maskKeys', () => {
    const policy = compilePolicy({ maskKeys: ['hostname'] });
    expect(normalize({ hostname: 'a', ts: 1 }, policy).liveness.map((e) => e.path)).toEqual(['hostname', 'ts']);
  });

  it('starts from nothing when useDefaultMask is false', () => {
    const policy = compilePolicy({ useDefaultMask: false, maskKeys: ['hostname'] });
    expect(normalize({ hostname: 'a', ts: 1 }, policy).liveness.map((e) => e.path)).toEqual(['hostname']);
  });

  it('lets identityKeys pull a default-masked key back into the identity', () => {
    const policy = compilePolicy({ identityKeys: ['age'] });
    expect(normalize({ age: 3 }, policy).liveness).toEqual([]);
    expect(normalize({ age: 3 }, policy).canonical).not.toBe(normalize({ age: 4 }, policy).canonical);
  });

  it('matches a dotted path with a wildcard segment, and only that path', () => {
    const policy = compilePolicy({ maskPaths: ['items.*.rank'] });
    const normalized = normalize({ rank: 1, items: [{ rank: 2 }, { rank: 3 }] }, policy);
    expect(normalized.liveness.map((e) => e.path)).toEqual(['items.0.rank', 'items.1.rank']);
  });

  it('refuses a key listed as both masked and identifying', () => {
    expect(() => compilePolicy({ maskKeys: ['cursor'], identityKeys: ['cursor'] })).toThrow(LoopGuardError);
    try {
      compilePolicy({ maskKeys: ['cursor'], identityKeys: ['cursor'] });
    } catch (error) {
      expect((error as LoopGuardError).code).toBe('BAD_CONFIG');
      expect((error as LoopGuardError).message).toContain('Remove the key from one of the two lists');
    }
  });

  it('refuses an empty key name', () => {
    expect(() => compilePolicy({ maskKeys: [''] })).toThrow(/non-empty key names/);
  });

  it('refuses a path with an empty segment', () => {
    expect(() => compilePolicy({ maskPaths: ['a..b'] })).toThrow(/empty segment/);
  });

  it('refuses a sticky mask pattern, whose matches depend on what ran before it', () => {
    expect(() => compilePolicy({ maskPatterns: [/x/y] })).toThrow(/sticky flag/);
  });

  it('refuses a string where a RegExp was required', () => {
    expect(() => compilePolicy({ maskPatterns: ['x' as unknown as RegExp] })).toThrow(/regular expressions/);
  });
});

describe('string patterns', () => {
  it('masks an ISO timestamp embedded in prose', () => {
    const a = digest('job 7 pending as of 2026-08-04T10:00:00Z');
    const b = digest('job 7 pending as of 2026-08-04T11:30:00Z');
    expect(a).toBe(b);
  });

  it('sends the matched timestamp to liveness with an occurrence-qualified path', () => {
    const normalized = normalize({ line: 'at 2026-08-04T10:00:00Z and 2026-08-04T11:00:00Z' }, defaults);
    expect(normalized.liveness.map((e) => e.value)).toEqual(['2026-08-04T10:00:00Z', '2026-08-04T11:00:00Z']);
    expect(normalized.liveness.map((e) => e.path)).toEqual(['line#p0.0', 'line#p0.1']);
  });

  it('masks a uuid embedded in prose', () => {
    expect(digest('req 11111111-2222-4333-8444-555555555555 ok')).toBe(
      digest('req 99999999-2222-4333-8444-555555555555 ok'),
    );
  });

  it('leaves the rest of the prose in the identity', () => {
    expect(digest('job 7 pending as of 2026-08-04T10:00:00Z')).not.toBe(
      digest('job 8 pending as of 2026-08-04T10:00:00Z'),
    );
  });

  it('masks every occurrence even when the caller passes a non-global pattern', () => {
    const policy = compilePolicy({ maskPatterns: [/n\d/] });
    expect(normalize('n1 and n2', policy).canonical).toBe(normalize('n7 and n8', policy).canonical);
  });
});

describe('refusals', () => {
  const codeOf = (thunk: () => unknown): string => {
    try {
      thunk();
    } catch (error) {
      return (error as LoopGuardError).code;
    }
    return 'no error';
  };

  it('refuses a structure that refers back to itself', () => {
    const value: Record<string, unknown> = { name: 'a' };
    value['self'] = value;
    expect(codeOf(() => digest(value))).toBe('CYCLIC_VALUE');
  });

  it('accepts the same object appearing twice side by side', () => {
    const shared = { id: 1 };
    expect(() => digest({ left: shared, right: shared })).not.toThrow();
  });

  it('refuses a function, which has no stable textual form', () => {
    expect(codeOf(() => digest({ onDone: () => 1 }))).toBe('UNSERIALIZABLE_VALUE');
  });

  it('refuses an Error, whose enumerable keys render every failure identical', () => {
    expect(codeOf(() => digest({ error: new Error('boom') }))).toBe('UNSERIALIZABLE_VALUE');
    try {
      digest({ error: new Error('boom') });
    } catch (error) {
      expect((error as LoopGuardError).message).toContain('report a cycle the agent is not in');
    }
  });

  it('refuses a Map and a Set', () => {
    expect(codeOf(() => digest({ m: new Map([['a', 1]]) }))).toBe('UNSERIALIZABLE_VALUE');
    expect(codeOf(() => digest({ s: new Set([1]) }))).toBe('UNSERIALIZABLE_VALUE');
  });

  it('refuses binary data', () => {
    expect(codeOf(() => digest({ bytes: new Uint8Array([1, 2]) }))).toBe('UNSERIALIZABLE_VALUE');
  });

  it('refuses a promise, which means the observation was recorded before the tool finished', () => {
    const pending = { then: () => undefined };
    expect(codeOf(() => digest({ result: pending }))).toBe('UNSERIALIZABLE_VALUE');
  });
});

describe('normalizeKey', () => {
  it('collapses case and separators', () => {
    expect(normalizeKey('Request_Id')).toBe('requestid');
    expect(normalizeKey('elapsed-ms')).toBe('elapsedms');
    expect(normalizeKey('polled at')).toBe('polledat');
  });
});
