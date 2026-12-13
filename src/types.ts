/**
 * agent-loop-guard: decide whether an agent is going in circles, without
 * killing the two loops that are supposed to repeat.
 *
 * Two detectors get reached for first, and both are wrong in a way that only
 * shows up in production.
 *
 *   EQUALITY WITH THE PREVIOUS STEP is one line and catches exactly one shape:
 *   a step that immediately repeats itself. It never fires on
 *
 *     read(config) -> edit(config) -> read(config) -> edit(config) -> ...
 *
 *   because consecutive steps differ. Period-2 and period-3 oscillation is
 *   what a stuck agent actually does; a literal freeze is rare.
 *
 *   DEDUP ON (tool, args) fires on the oscillation, and also fires on a
 *   paginator. An agent draining a stateful cursor calls read_next() with
 *   identical arguments every time and the server advances. The progress is
 *   real, it just lives in the observation rather than in the call.
 *
 * So the unit is the (action, observation) PAIR, and a cycle is a repetition
 * of that pair admitting no novel information.
 *
 * Which moves the whole problem into the observation digest. Raw bytes do not
 * work either: a poller returns {status:"pending", elapsedMs:1000} and then
 * {status:"pending", elapsedMs:2000}, so the pair never repeats and nothing
 * ever fires. The digest has to be normalized before it can be compared.
 *
 * And normalization is exactly where the paginator dies, because the obvious
 * way to normalize is to drop fields that look volatile, and an opaque
 * cursor looks extremely volatile. So this module does not drop them. A
 * masked field leaves the IDENTITY channel and enters the LIVENESS channel:
 * it can no longer make two steps look different, but it can still show that
 * something is moving. A clock that advances downgrades a cycle to a wait. A
 * request id that merely churns does not, because a fresh uuid is not news.
 */

/** One completed step of an agent loop: what was called, and what came back. */
export interface Step {
  /** Tool or action name. Part of the step's identity. */
  readonly tool: string;
  /** Arguments as passed. Normalized and folded into the action digest. */
  readonly args?: unknown;
  /**
   * What the tool returned. Required, and required even when it is `null`:
   * a cycle is defined on (action, observation) pairs, so an action with no
   * observation attached cannot be judged at all.
   */
  readonly observation: unknown;
}

export type LoopGuardErrorCode =
  | 'BAD_CONFIG'
  | 'INVALID_STEP'
  | 'MISSING_OBSERVATION'
  | 'INVALID_TRANSCRIPT'
  | 'CYCLIC_VALUE'
  | 'UNSERIALIZABLE_VALUE'
  | 'AMBIGUOUS_LIVENESS';

export class LoopGuardError extends Error {
  constructor(
    readonly code: LoopGuardErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'LoopGuardError';
  }
}

/**
 * What the guard concluded about one step.
 *
 * `progress` and `stale` are statements about information, not about
 * repetition: a step whose arguments are brand new still counts as `stale` if
 * everything the observation contained had already been seen.
 */
export type Verdict =
  | {
      readonly status: 'progress';
      /** Leaf values in this observation that had not appeared in the window. */
      readonly novel: number;
      readonly label: string;
      readonly detail: string;
    }
  | {
      readonly status: 'stale';
      /** Occurrences of this exact (action, observation) pair in the window. */
      readonly repeats: number;
      readonly label: string;
      readonly detail: string;
    }
  | {
      readonly status: 'waiting';
      readonly repeats: number;
      /** Masked fields that strictly advanced since the last identical step. */
      readonly advanced: readonly string[];
      readonly label: string;
      readonly detail: string;
    }
  | {
      readonly status: 'cycle';
      /** Length of the smallest repeating block, in steps. */
      readonly period: number;
      /** How many times that block repeats at the end of the window. */
      readonly repeats: number;
      readonly block: readonly string[];
      readonly label: string;
      readonly detail: string;
    }
  | {
      readonly status: 'stalled';
      readonly repeats: number;
      readonly advanced: readonly string[];
      readonly label: string;
      readonly detail: string;
    };

/** True for the two verdicts that mean "this run will not finish on its own". */
export function isNonProductive(verdict: Verdict): boolean {
  return verdict.status === 'cycle' || verdict.status === 'stalled';
}

export interface GuardConfig {
  /**
   * How many recent steps to keep. Novelty is measured against this window
   * only, so a value that fell out of it reads as new again.
   * Default 200.
   */
  readonly window?: number;
  /**
   * Largest repeating block to look for. Period 1 is a frozen step, 2 and 3
   * are the common oscillations. Default 6.
   */
  readonly maxPeriod?: number;
  /**
   * How many identical traversals of a block constitute a cycle. Every
   * traversal after the first must have been non-productive. Default 3.
   */
  readonly minRepeats?: number;
  /**
   * How many consecutive `waiting` verdicts for one step before it is called
   * `stalled`. Waiting is legitimate; waiting forever is not. Default 20.
   */
  readonly maxWaitRepeats?: number;
  /**
   * Extra key names to move from identity to liveness. Matched at any depth
   * against a normalized key: lowercased, with `_`, `-` and spaces removed,
   * so `requestId`, `request_id` and `REQUEST-ID` are one entry.
   */
  readonly maskKeys?: readonly string[];
  /**
   * Exact dotted paths to mask, with `*` matching a single segment.
   * Array elements are addressed by index: `items.*.fetchedAt`.
   */
  readonly maskPaths?: readonly string[];
  /**
   * Applied to string leaves. Each match is replaced by a placeholder and the
   * matched text goes to the liveness channel. Patterns are cloned with the
   * `g` flag so a non-global pattern still masks every occurrence.
   */
  readonly maskPatterns?: readonly RegExp[];
  /**
   * Key names that must stay in the identity channel, overriding both the
   * defaults and `maskKeys`. Use this when a field this module masks by
   * default is the thing that actually carries your progress.
   */
  readonly identityKeys?: readonly string[];
  /**
   * Key names that are wall clocks: `timestamp`, `date`, `finishedAt`. They
   * are removed from identity, as a masked key is, and are also kept out of
   * the liveness channel, so their advancing is not read as the tool being
   * alive. A masked timestamp that advances turns every repeat into `waiting`,
   * which is right for a poll and wrong for a patch/test oscillation whose
   * test runner stamps each result: that loop is otherwise never a `cycle`,
   * only a `stalled` after `maxWaitRepeats`. Opt-in, because for a poller
   * with no other ordered field the clock is the only sign of life. Matched
   * like `maskKeys`; naming a key in both this and `identityKeys` is refused.
   */
  readonly clockKeys?: readonly string[];
  /** Set false to start from an empty mask instead of the defaults. Default true. */
  readonly useDefaultMask?: boolean;
}

export interface ResolvedConfig {
  readonly window: number;
  readonly maxPeriod: number;
  readonly minRepeats: number;
  readonly maxWaitRepeats: number;
}
