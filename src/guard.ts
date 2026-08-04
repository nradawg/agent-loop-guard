import { findCycle, type CycleSample } from './cycle.js';
import { compilePolicy, describe, lastSegment, normalize, type Policy } from './normalize.js';
import {
  LoopGuardError,
  type GuardConfig,
  type ResolvedConfig,
  type Step,
  type Verdict,
} from './types.js';

interface Recorded extends CycleSample {
  readonly leaves: readonly string[];
}

/** A masked value reduced to something two occurrences can be compared on. */
type LiveValue =
  | { readonly kind: 'absent' }
  | { readonly kind: 'number'; readonly at: number }
  | { readonly kind: 'time'; readonly at: number }
  | { readonly kind: 'text' }
  | { readonly kind: 'other' };

export class LoopGuard {
  readonly #config: ResolvedConfig;
  readonly #policy: Policy;
  #records: Recorded[] = [];
  /** Refcounted so eviction from the window releases a fingerprint exactly once. */
  readonly #fingerprints = new Map<string, number>();
  readonly #identityCounts = new Map<string, number>();
  readonly #lastLiveness = new Map<string, Map<string, unknown>>();
  readonly #waitRuns = new Map<string, number>();

  constructor(config: GuardConfig = {}) {
    this.#config = resolveConfig(config);
    this.#policy = compilePolicy(config);
  }

  /** Steps currently held in the window. */
  get size(): number {
    return this.#records.length;
  }

  /** Forgets every recorded step. Configuration is unchanged. */
  reset(): void {
    this.#records = [];
    this.#fingerprints.clear();
    this.#identityCounts.clear();
    this.#lastLiveness.clear();
    this.#waitRuns.clear();
  }

  observe(step: Step): Verdict {
    assertStep(step);

    // Action and observation are normalized separately so a maskPaths entry
    // means the same thing in both, rather than needing an "args." prefix in
    // one of them.
    const action = normalize(step.args === undefined ? null : step.args, this.#policy);
    const observation = normalize(step.observation, this.#policy);
    const actionDigest = `${step.tool}${action.canonical}`;
    const identity = `${actionDigest}${observation.canonical}`;
    const label = `${step.tool}@${fingerprint(actionDigest)}/${fingerprint(observation.canonical)}`;

    // Novelty is measured on the OBSERVATION only. Changing the arguments is
    // the agent trying something, not the agent learning something, and
    // counting it as progress would make any loop that varies one argument
    // permanently undetectable.
    let novel = 0;
    for (const value of observation.leaves) {
      if (!this.#fingerprints.has(value)) novel++;
    }

    const repeats = (this.#identityCounts.get(identity) ?? 0) + 1;
    const before = this.#lastLiveness.get(identity);
    const liveness = new Map<string, unknown>();
    for (const entry of observation.liveness) liveness.set(entry.path, entry.value);
    const advanced = before === undefined ? [] : advancedFields(before, liveness, label);

    const stale = novel === 0 && advanced.length === 0;
    this.#commit({ identity, label, stale, leaves: observation.leaves }, liveness);

    let waited = 0;
    if (novel === 0 && advanced.length > 0) {
      waited = (this.#waitRuns.get(identity) ?? 0) + 1;
      this.#waitRuns.set(identity, waited);
    } else {
      this.#waitRuns.delete(identity);
    }

    const cycle = findCycle(this.#records, this.#config.maxPeriod, this.#config.minRepeats);
    if (cycle !== null) {
      const traversed = cycle.period * (this.#config.minRepeats - 1);
      return {
        status: 'cycle',
        period: cycle.period,
        repeats: cycle.repeats,
        block: cycle.block,
        label,
        detail:
          `The last ${traversed} step${traversed === 1 ? '' : 's'} repeated a block of ${cycle.period} step${cycle.period === 1 ? '' : 's'} (${cycle.block.join(' -> ')}) that has now run ${cycle.repeats} times, and every traversal after the first produced an observation whose every value had already been seen. ` +
          `A repeated (action, observation) pair admits no new information, so the next traversal produces the same pair again and the run does not terminate on its own. ` +
          `Stop the run, or change something the next action depends on: different arguments, a different tool, or a re-plan that is told this block was already tried. ` +
          `If the loop legitimately re-reads a resource that changes out of band, surface the changing value in the observation instead of leaving it in a masked field, or raise minRepeats above ${this.#config.minRepeats}.`,
      };
    }

    if (novel > 0) {
      return {
        status: 'progress',
        novel,
        label,
        detail: `This observation contained ${novel} value${novel === 1 ? '' : 's'} that had not appeared anywhere in the window.`,
      };
    }

    if (advanced.length > 0) {
      if (waited > this.#config.maxWaitRepeats) {
        return {
          status: 'stalled',
          repeats,
          advanced,
          label,
          detail:
            `The step ${label} has returned the same state ${waited} times in a row, exceeding the wait budget of ${this.#config.maxWaitRepeats}. ` +
            `The only thing that changed across those attempts is ${advanced.join(', ')}, which measures elapsed time rather than progress, so nothing in the observation suggests the state will ever change. ` +
            `Give the wait a deadline outside this guard, treat the work as failed, or raise maxWaitRepeats above ${this.#config.maxWaitRepeats} if waits this long are expected here.`,
        };
      }
      return {
        status: 'waiting',
        repeats,
        advanced,
        label,
        detail: `The step ${label} returned the same state for the ${ordinal(waited + 1)} time, with ${advanced.join(', ')} advancing. That is a wait rather than a cycle, and it spends ${waited} of the ${this.#config.maxWaitRepeats} allowed.`,
      };
    }

    return {
      status: 'stale',
      repeats,
      label,
      detail: staleDetail(label, repeats, observation.leaves.length, this.#config.minRepeats),
    };
  }

  #commit(record: Recorded, liveness: Map<string, unknown>): void {
    this.#records.push(record);
    for (const value of record.leaves) {
      this.#fingerprints.set(value, (this.#fingerprints.get(value) ?? 0) + 1);
    }
    this.#identityCounts.set(record.identity, (this.#identityCounts.get(record.identity) ?? 0) + 1);
    this.#lastLiveness.set(record.identity, liveness);

    while (this.#records.length > this.#config.window) {
      const evicted = this.#records.shift();
      if (evicted === undefined) break;
      for (const value of evicted.leaves) {
        const left = (this.#fingerprints.get(value) ?? 0) - 1;
        if (left <= 0) this.#fingerprints.delete(value);
        else this.#fingerprints.set(value, left);
      }
      const left = (this.#identityCounts.get(evicted.identity) ?? 0) - 1;
      if (left <= 0) {
        this.#identityCounts.delete(evicted.identity);
        this.#lastLiveness.delete(evicted.identity);
        this.#waitRuns.delete(evicted.identity);
      } else {
        this.#identityCounts.set(evicted.identity, left);
      }
    }
  }
}

export interface TrajectoryReport {
  readonly verdicts: readonly Verdict[];
  /** Index of the first `cycle` or `stalled` verdict, or null. */
  readonly firstNonProductive: number | null;
  readonly final: Verdict | null;
}

/** Replays a recorded trajectory through a fresh guard. */
export function analyzeTrajectory(steps: readonly Step[], config: GuardConfig = {}): TrajectoryReport {
  const guard = new LoopGuard(config);
  const verdicts: Verdict[] = [];
  let firstNonProductive: number | null = null;
  for (const step of steps) {
    const verdict = guard.observe(step);
    if (firstNonProductive === null && (verdict.status === 'cycle' || verdict.status === 'stalled')) {
      firstNonProductive = verdicts.length;
    }
    verdicts.push(verdict);
  }
  return { verdicts, firstNonProductive, final: verdicts[verdicts.length - 1] ?? null };
}

function staleDetail(label: string, repeats: number, leaves: number, minRepeats: number): string {
  if (leaves === 0) {
    return `Every field in the observation of step ${label} is masked, so the tool reported motion and nothing else: there is no value in it that could distinguish this call from the last one. If one of those fields is the result you actually care about, name it in identityKeys so it counts as part of the step's identity.`;
  }
  if (repeats > 1) {
    return `The step ${label} has now occurred ${repeats} times, its observation held no value that had not been seen before, and no masked field advanced. ${minRepeats} traversals are required before this is reported as a cycle.`;
  }
  return `The step ${label} is new, but every value in its observation had already been seen elsewhere in the window, so it added nothing.`;
}

/**
 * Which masked fields moved forward between two occurrences of the same step.
 *
 * Only an ordered value can advance. A request id that churns on every call is
 * a change and not an advance, and reading it as one would make polling loops
 * unfalsifiable: the guard would wait indefinitely on a tool doing nothing but
 * re-stamping its own response.
 */
function advancedFields(
  before: ReadonlyMap<string, unknown>,
  now: ReadonlyMap<string, unknown>,
  label: string,
): string[] {
  const advanced: string[] = [];
  for (const [path, value] of now) {
    const previous = classify(before.get(path));
    const current = classify(value);
    if (previous.kind === 'absent' || current.kind === 'absent') continue;
    if (previous.kind !== current.kind) {
      throw new LoopGuardError(
        'AMBIGUOUS_LIVENESS',
        `The field "${path}" of step ${label} is masked, so it is read as a sign of liveness rather than as part of the step's identity. Between two occurrences of that otherwise identical step its value changed type: it was ${describe(before.get(path))} and is now ${describe(value)}. ` +
          `A type change is not something this module can read as forward progress or as a stalled loop, and guessing one way would hide a real cycle while guessing the other would halt a healthy wait. ` +
          `Give the field a stable type at the tool boundary, or list "${lastSegment(path)}" in identityKeys so its value takes part in the step's identity instead.`,
      );
    }
    if (previous.kind === 'number' && current.kind === 'number' && current.at > previous.at) advanced.push(path);
    if (previous.kind === 'time' && current.kind === 'time' && current.at > previous.at) advanced.push(path);
  }
  return advanced;
}

const ISO_PREFIX = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/;
const NUMERIC = /^-?\d+(?:\.\d+)?$/;

function classify(value: unknown): LiveValue {
  if (value === undefined || value === null) return { kind: 'absent' };
  if (typeof value === 'number') return Number.isFinite(value) ? { kind: 'number', at: value } : { kind: 'other' };
  if (typeof value === 'bigint') return { kind: 'number', at: Number(value) };
  if (typeof value === 'string') {
    if (ISO_PREFIX.test(value)) {
      const at = Date.parse(value);
      return Number.isNaN(at) ? { kind: 'text' } : { kind: 'time', at };
    }
    return NUMERIC.test(value) ? { kind: 'number', at: Number(value) } : { kind: 'text' };
  }
  if (value instanceof Date) {
    const at = value.getTime();
    return Number.isNaN(at) ? { kind: 'other' } : { kind: 'time', at };
  }
  // Objects and booleans compare on kind alone. Nothing here is serialized, so
  // a masked subtree containing a reference cycle cannot crash the comparison.
  return { kind: 'other' };
}

function assertStep(step: Step): void {
  const raw: unknown = step;
  if (raw === null || typeof raw !== 'object') {
    throw new LoopGuardError(
      'INVALID_STEP',
      `observe() takes a step of the shape { tool, args?, observation }, but received ${describe(raw)}. Without a tool name and an observation there is nothing to compare against the steps already recorded.`,
    );
  }
  const fields = raw as { tool?: unknown };
  if (typeof fields.tool !== 'string' || fields.tool.length === 0) {
    throw new LoopGuardError(
      'INVALID_STEP',
      `A step's "tool" must be a non-empty string, but it was ${describe(fields.tool)}. The tool name is part of a step's identity, and without it two calls to different tools that happen to share arguments and results would be indistinguishable and would be reported as a cycle.`,
    );
  }
  if (!('observation' in raw)) {
    throw new LoopGuardError(
      'MISSING_OBSERVATION',
      `The step for tool "${fields.tool}" has no "observation" property. A cycle is a repeated (action, observation) pair, so an action on its own is evidence of nothing: repeating a call is ordinary when the answers differ and is a loop when they do not. Record the step after the tool returns, and pass observation: null explicitly if the tool genuinely returns nothing.`,
    );
  }
}

function resolveConfig(config: GuardConfig): ResolvedConfig {
  const window = integer(config.window, 200, 'window', 4);
  const maxPeriod = integer(config.maxPeriod, 6, 'maxPeriod', 1);
  const minRepeats = integer(config.minRepeats, 3, 'minRepeats', 2);
  const maxWaitRepeats = integer(config.maxWaitRepeats, 20, 'maxWaitRepeats', 1);

  if (window < maxPeriod * minRepeats) {
    throw new LoopGuardError(
      'BAD_CONFIG',
      `window is ${window}, but seeing a period-${maxPeriod} block repeat ${minRepeats} times needs ${maxPeriod * minRepeats} steps to be held at once. As configured the longest cycles could never be found, and the guard would keep reporting progress on a run that is plainly looping. Raise window to at least ${maxPeriod * minRepeats}, or lower maxPeriod or minRepeats.`,
    );
  }
  return { window, maxPeriod, minRepeats, maxWaitRepeats };
}

function integer(value: number | undefined, fallback: number, name: string, minimum: number): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < minimum) {
    throw new LoopGuardError(
      'BAD_CONFIG',
      `${name} must be an integer of at least ${minimum}, but it was ${describe(value)}. Below that the setting has no coherent meaning: ${explain(name)} Pass a valid value, or omit the option to use the default of ${fallback}.`,
    );
  }
  return value;
}

function explain(name: string): string {
  switch (name) {
    case 'window':
      return 'a window of fewer than four steps cannot hold even the smallest cycle over the repetitions required to call it one.';
    case 'maxPeriod':
      return 'a maximum period below one excludes the frozen-step case, which is the one cycle every detector agrees on.';
    case 'minRepeats':
      return 'a single traversal of a block is not a repetition, so requiring fewer than two would report a cycle the first time any step ran.';
    default:
      return 'a wait budget below one reports every wait as stalled before it has waited at all.';
  }
}

function ordinal(value: number): string {
  const tens = value % 100;
  if (tens >= 11 && tens <= 13) return `${value}th`;
  switch (value % 10) {
    case 1:
      return `${value}st`;
    case 2:
      return `${value}nd`;
    case 3:
      return `${value}rd`;
    default:
      return `${value}th`;
  }
}

/** FNV-1a, for short readable step labels. Never load-bearing for correctness. */
function fingerprint(value: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(36).padStart(7, '0').slice(-7);
}
