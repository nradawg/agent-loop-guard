import { LoopGuardError, type GuardConfig } from './types.js';

/**
 * Canonicalization, masking, and the two channels a normalized value feeds.
 *
 * IDENTITY is the canonical string. Two steps are "the same step" when their
 * identity strings match. Masked fields contribute a constant here, so a
 * poller that only advances a clock produces a repeating identity.
 *
 * LIVENESS is what masking removed. Deleting it outright is the mistake that
 * turns a healthy paginator into a reported cycle, because an opaque cursor
 * is indistinguishable from a request id by inspection. Keeping it in a
 * second channel means the worst a bad mask entry can do is downgrade a
 * `cycle` to a `waiting`, which is bounded and reported differently rather
 * than silently wrong.
 *
 * NOVELTY is the set of retained leaf values, fingerprinted by path. This is
 * the progress signal for pagination: page two contains items no earlier page
 * contained, so the step is productive even though the call was byte-identical
 * to the one before it.
 */

/** Placeholder left behind by a masked field. Not a value any JSON can produce. */
const MASKED = 'masked';

export interface LivenessEntry {
  readonly path: string;
  readonly value: unknown;
}

export interface Normalized {
  readonly canonical: string;
  readonly leaves: readonly string[];
  readonly liveness: readonly LivenessEntry[];
}

export interface Policy {
  readonly maskKeys: ReadonlySet<string>;
  readonly maskPaths: readonly (readonly string[])[];
  readonly maskPatterns: readonly RegExp[];
  readonly identityKeys: ReadonlySet<string>;
  /** Masked from identity and kept out of liveness. Optional so a hand-built policy stays valid. */
  readonly clockKeys?: ReadonlySet<string>;
}

/** `requestId`, `request_id` and `REQUEST-ID` are the same field. */
export function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[_\-\s]/g, '');
}

/**
 * Field names that carry motion but not information.
 *
 * This list is deliberately restricted to names that are self-describing.
 * `cursor`, `token`, `offset`, `page` and `seq` are absent on purpose: they
 * look just as volatile and they are frequently the only thing separating one
 * page from the next.
 */
export const DEFAULT_MASK_KEYS: readonly string[] = [
  'timestamp', 'timestampms', 'ts', 'time', 'now', 'servertime', 'date', 'datetime',
  'requestid', 'requestuuid', 'traceid', 'spanid', 'correlationid', 'idempotencykey',
  'elapsed', 'elapsedms', 'elapsedseconds', 'duration', 'durationms',
  'latency', 'latencyms', 'took', 'tookms', 'age', 'uptime',
  'attempt', 'attempts', 'retry', 'retries', 'retrycount', 'retryafter',
  'polledat', 'checkedat', 'updatedat', 'createdat', 'generatedat', 'receivedat', 'fetchedat',
];

/**
 * Applied to string leaves, for tools that return prose rather than JSON.
 *
 * Only two patterns, both strongly self-identifying. Anything looser — bare
 * hex runs, long base64-ish tokens — would eat cursors and content hashes,
 * which is the failure this module exists to avoid.
 */
export const DEFAULT_MASK_PATTERNS: readonly RegExp[] = [
  /\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?/g,
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi,
];

export function compilePolicy(config: GuardConfig): Policy {
  const identityKeys = new Set((config.identityKeys ?? []).map(assertKey('identityKeys')).map(normalizeKey));

  const explicit = (config.maskKeys ?? []).map(assertKey('maskKeys')).map(normalizeKey);
  for (const key of explicit) {
    // Listing a key in both places is not a preference, it is two incompatible
    // statements about the same field, and either resolution silently discards
    // one of them.
    if (identityKeys.has(key)) {
      throw new LoopGuardError(
        'BAD_CONFIG',
        `The key "${key}" appears in both maskKeys and identityKeys, which asks for it to be excluded from a step's identity and included in it at the same time. Whichever way this module resolved the conflict, half of your configuration would be silently ignored. Remove the key from one of the two lists. If your intent was to unmask a key that agent-loop-guard masks by default, list it only in identityKeys.`,
      );
    }
  }

  const clockKeys = new Set((config.clockKeys ?? []).map(assertKey('clockKeys')).map(normalizeKey));
  for (const key of clockKeys) {
    if (identityKeys.has(key)) {
      throw new LoopGuardError(
        'BAD_CONFIG',
        `The key "${key}" appears in both clockKeys and identityKeys, which asks for it to be removed from a step's identity and kept in it at the same time. Whichever way this module resolved the conflict, half of your configuration would be silently ignored. Remove the key from one of the two lists.`,
      );
    }
  }

  const base = config.useDefaultMask === false ? [] : DEFAULT_MASK_KEYS;
  const maskKeys = new Set([...base, ...explicit]);

  const maskPaths = (config.maskPaths ?? []).map((path) => {
    if (typeof path !== 'string' || path.length === 0) {
      throw new LoopGuardError(
        'BAD_CONFIG',
        `maskPaths entries must be non-empty dotted paths such as "meta.requestId" or "items.*.fetchedAt", but one entry was ${describe(path)}. An empty path cannot match anything, so it would silently do nothing. Remove the entry or give it a path.`,
      );
    }
    const segments = path.split('.');
    if (segments.some((segment) => segment.length === 0)) {
      throw new LoopGuardError(
        'BAD_CONFIG',
        `The maskPaths entry "${path}" contains an empty segment, so it can never match a real path. Remove the leading, trailing, or doubled dot.`,
      );
    }
    return segments;
  });

  const maskPatterns = (config.maskPatterns ?? DEFAULT_MASK_PATTERNS).map((pattern) => {
    if (!(pattern instanceof RegExp)) {
      throw new LoopGuardError(
        'BAD_CONFIG',
        `maskPatterns entries must be regular expressions, but one entry was ${describe(pattern)}. Pass a RegExp such as /req-\\d+/ rather than a string, so the module does not have to guess how to compile it.`,
      );
    }
    if (pattern.flags.includes('y')) {
      throw new LoopGuardError(
        'BAD_CONFIG',
        `The maskPattern ${String(pattern)} uses the sticky flag "y". A sticky pattern only matches at its own lastIndex, which changes as it is used, so the same observation would normalize differently depending on what was normalized before it. Drop the "y" flag.`,
      );
    }
    // Cloned rather than reused so a caller's non-global pattern still masks
    // every occurrence, and so `lastIndex` on the caller's object is never touched.
    return new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : pattern.flags + 'g');
  });

  return { maskKeys, maskPaths, maskPatterns, identityKeys, clockKeys };
}

function assertKey(field: string): (key: unknown) => string {
  return (key: unknown): string => {
    if (typeof key !== 'string' || key.length === 0) {
      throw new LoopGuardError(
        'BAD_CONFIG',
        `${field} entries must be non-empty key names, but one entry was ${describe(key)}. An empty name matches no field, so it would quietly have no effect. Remove it or supply the key you meant.`,
      );
    }
    return key;
  };
}

interface Walk {
  readonly policy: Policy;
  readonly leaves: string[];
  readonly liveness: LivenessEntry[];
  readonly stack: Set<object>;
}

export function normalize(value: unknown, policy: Policy): Normalized {
  const walk: Walk = { policy, leaves: [], liveness: [], stack: new Set() };
  const canonical = descend(value, [], null, walk);
  return { canonical, leaves: walk.leaves, liveness: walk.liveness };
}

function isMasked(key: string, segments: readonly string[], policy: Policy): boolean {
  const normalized = normalizeKey(key);
  if (policy.identityKeys.has(normalized)) return false;
  if (policy.maskKeys.has(normalized)) return true;
  return policy.maskPaths.some((pattern) => pathMatches(pattern, segments));
}

function pathMatches(pattern: readonly string[], segments: readonly string[]): boolean {
  if (pattern.length !== segments.length) return false;
  for (let i = 0; i < pattern.length; i++) {
    const part = pattern[i];
    if (part === '*') continue;
    if (part !== segments[i]) return false;
  }
  return true;
}

function descend(value: unknown, segments: readonly string[], key: string | null, walk: Walk): string {
  const path = segments.join('.');

  // A wall clock advances whether or not anything is happening, so it leaves
  // identity like any masked field and, unlike one, is not recorded as
  // liveness: it must not be able to turn a cycle into a wait.
  if (key !== null && walk.policy.clockKeys?.has(normalizeKey(key)) === true) return MASKED;

  if (key !== null && isMasked(key, segments, walk.policy)) {
    walk.liveness.push({ path, value });
    return MASKED;
  }

  if (value === null) return leaf(walk, path, 'z');

  const type = typeof value;
  if (type === 'function' || type === 'symbol') {
    throw new LoopGuardError(
      'UNSERIALIZABLE_VALUE',
      `The value at ${where(path)} is a ${type}, which has no stable textual form: two ${type}s that behave identically still compare as different, so every step containing one would look novel and no cycle would ever be detected. Replace it with the data it represents before recording the step.`,
    );
  }

  if (type === 'string') {
    const masked = applyPatterns(value as string, path, walk);
    // Length-prefixed so a string containing the structural delimiters cannot
    // be confused with the structure around it.
    return leaf(walk, path, `s${masked.length}:${masked}`);
  }

  if (type !== 'object') return leaf(walk, path, primitive(value));

  const object = value as object;
  if (object instanceof Date) {
    const time = object.getTime();
    return leaf(walk, path, Number.isNaN(time) ? 'Dinvalid' : `D${time}`);
  }

  rejectOpaque(object, path);

  if (walk.stack.has(object)) {
    throw new LoopGuardError(
      'CYCLIC_VALUE',
      `The value at ${where(path)} refers back to an object that already encloses it, so serializing it would not terminate. A step's identity is a digest of its full structure and a cyclic structure has no finite digest. Break the cycle before recording the step, for example by replacing the back-reference with the referenced object's id.`,
    );
  }
  walk.stack.add(object);
  try {
    if (Array.isArray(object)) {
      if (object.length === 0) return leaf(walk, path, 'A0');
      const parts: string[] = [];
      for (let i = 0; i < object.length; i++) {
        const index = String(i);
        parts.push(descend(object[i], [...segments, index], index, walk));
      }
      return `A${object.length}(${parts.join(',')})`;
    }

    const record = object as Record<string, unknown>;
    // Sorted, because two observations that differ only in key order are the
    // same observation, and a JSON.stringify digest would call them different.
    const keys = Object.keys(record).sort();
    if (keys.length === 0) return leaf(walk, path, 'O0');
    const parts: string[] = [];
    for (const name of keys) {
      parts.push(`${name.length}:${name}=${descend(record[name], [...segments, name], name, walk)}`);
    }
    return `O${keys.length}(${parts.join(',')})`;
  } finally {
    walk.stack.delete(object);
  }
}

function leaf(walk: Walk, path: string, canonical: string): string {
  // Fingerprints are path-qualified: the same value arriving at a different
  // place in the structure is a different fact about the world.
  walk.leaves.push(`${path} ${canonical}`);
  return canonical;
}

function primitive(value: unknown): string {
  switch (typeof value) {
    case 'boolean':
      return value ? 'T' : 'F';
    case 'bigint':
      return `B${value.toString()}`;
    case 'undefined':
      return 'u';
    case 'number': {
      if (Number.isNaN(value)) return 'NaN';
      if (value === Number.POSITIVE_INFINITY) return '+Inf';
      if (value === Number.NEGATIVE_INFINITY) return '-Inf';
      // -0 and 0 are `===` but are not the same reading from a sensor.
      return Object.is(value, -0) ? '#-0' : `#${String(value)}`;
    }
    default:
      return 'unknown';
  }
}

function applyPatterns(text: string, path: string, walk: Walk): string {
  let out = text;
  for (let index = 0; index < walk.policy.maskPatterns.length; index++) {
    const pattern = walk.policy.maskPatterns[index];
    if (pattern === undefined) continue;
    let occurrence = 0;
    out = out.replace(pattern, (match) => {
      walk.liveness.push({ path: `${path}#p${index}.${occurrence}`, value: match });
      occurrence++;
      return `p${index}`;
    });
  }
  return out;
}

/**
 * Types whose enumerable keys do not describe them.
 *
 * An Error has no own enumerable properties, so `Object.keys` renders every
 * distinct failure as the same empty object. That is worse than an exception:
 * ten different errors would digest identically and be reported as a cycle
 * the agent is not actually in.
 */
function rejectOpaque(object: object, path: string): void {
  const advice = (kind: string, fix: string): never => {
    throw new LoopGuardError(
      'UNSERIALIZABLE_VALUE',
      `The value at ${where(path)} is ${kind}, whose enumerable properties do not describe it. Digesting it would render values that differ as identical, and this module would then report a cycle the agent is not in. ${fix}`,
    );
  };

  if (object instanceof Error) advice('an Error', 'Record the fields you care about instead, such as { name: error.name, message: error.message }.');
  if (object instanceof Map) advice('a Map', 'Convert it with Object.fromEntries(map) first, or to an array of pairs if the keys are not strings.');
  if (object instanceof Set) advice('a Set', 'Convert it with [...set] first, sorted if the insertion order is not meaningful.');
  if (object instanceof RegExp) advice('a RegExp', 'Record String(pattern) instead.');
  if (object instanceof WeakMap || object instanceof WeakSet) advice('a weak collection', 'Its contents cannot be enumerated at all. Record the data the step actually observed.');
  if (object instanceof ArrayBuffer || ArrayBuffer.isView(object)) advice('binary data', 'Decode it, or record a hash of the bytes together with their length.');
  if (typeof (object as { then?: unknown }).then === 'function') {
    throw new LoopGuardError(
      'UNSERIALIZABLE_VALUE',
      `The value at ${where(path)} is a promise, which means the observation was recorded before the tool finished. Every pending promise digests the same way, so identical steps and completely different ones would be indistinguishable. Await the result and record the resolved value.`,
    );
  }
}

function where(path: string): string {
  return path === '' ? 'the top level of this value' : `"${path}"`;
}

export function describe(value: unknown): string {
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (typeof value === 'string') return `the string ${JSON.stringify(value)}`;
  if (typeof value === 'number' || typeof value === 'boolean') return `the ${typeof value} ${String(value)}`;
  if (Array.isArray(value)) return 'an array';
  return `a ${typeof value}`;
}

export function lastSegment(path: string): string {
  const cut = path.indexOf('#');
  const bare = cut === -1 ? path : path.slice(0, cut);
  const parts = bare.split('.');
  return parts[parts.length - 1] ?? bare;
}
