/**
 * Periodic repetition over a sequence of step identities.
 *
 * The detector that ships in most agent frameworks is
 *
 *   if (identity === previousIdentity) halt();
 *
 * which is the period-1 special case. Stuck agents rarely freeze on one step.
 * They ping-pong: propose a patch, run the tests, read the same failure,
 * propose the same patch. That is period 2 and equality-with-previous is blind
 * to it forever.
 *
 * So the tail of the sequence is searched for the smallest block that repeats.
 */

export interface CycleSample {
  readonly identity: string;
  readonly label: string;
  /** Whether this step contributed no information when it happened. */
  readonly stale: boolean;
}

export interface CycleFinding {
  readonly period: number;
  readonly repeats: number;
  readonly block: readonly string[];
}

/**
 * Finds the smallest non-productive cycle at the end of `sequence`, or null.
 *
 * Two rules make this a claim rather than a coincidence.
 *
 * SMALLEST PERIOD. `A B A B A B` is explained by period 2 and also by period
 * 6, and reporting 6 would tell the caller to look for a six-step loop that
 * does not exist. Periods are tried in ascending order so the reported one is
 * the least, which by Fine and Wilf's theorem is the only period any longer
 * explanation is built out of.
 *
 * EVERY TRAVERSAL AFTER THE FIRST WAS STALE. Repetition alone is not a cycle.
 * The first pass through a block is where the agent learns the block exists;
 * it is the passes after it that have to have been empty. Requiring staleness
 * over the whole tail would be wrong in the opposite direction, since the
 * first traversal is normally full of novel observations.
 */
export function findCycle(
  sequence: readonly CycleSample[],
  maxPeriod: number,
  minRepeats: number,
): CycleFinding | null {
  const length = sequence.length;
  const limit = Math.min(maxPeriod, Math.floor(length / minRepeats));

  for (let period = 1; period <= limit; period++) {
    if (!blocksMatch(sequence, period, minRepeats)) continue;
    if (!tailIsStale(sequence, period * (minRepeats - 1))) continue;

    // Report the full extent, which is what tells a caller whether this just
    // started or has been going on for thirty steps.
    let repeats = minRepeats;
    while (blocksMatch(sequence, period, repeats + 1)) repeats++;

    return { period, repeats, block: sequence.slice(length - period).map((sample) => sample.label) };
  }
  return null;
}

/** True when the last `period * count` samples are `count` identical blocks. */
function blocksMatch(sequence: readonly CycleSample[], period: number, count: number): boolean {
  const length = sequence.length;
  if (length < period * count) return false;
  for (let offset = 0; offset < period * (count - 1); offset++) {
    const recent = sequence[length - 1 - offset];
    const earlier = sequence[length - 1 - offset - period];
    if (recent === undefined || earlier === undefined) return false;
    if (recent.identity !== earlier.identity) return false;
  }
  return true;
}

function tailIsStale(sequence: readonly CycleSample[], count: number): boolean {
  const length = sequence.length;
  if (length < count) return false;
  for (let offset = 0; offset < count; offset++) {
    const sample = sequence[length - 1 - offset];
    if (sample === undefined || !sample.stale) return false;
  }
  return true;
}
