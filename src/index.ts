export { LoopGuard, analyzeTrajectory } from './guard.js';
export type { TrajectoryReport } from './guard.js';

export { stepsFromMessages, stepsFromTranscript } from './adapters.js';
export type { TranscriptOptions } from './adapters.js';

export { runCli } from './cli.js';
export type { CliResult } from './cli.js';

export { findCycle } from './cycle.js';
export type { CycleFinding, CycleSample } from './cycle.js';

export {
  DEFAULT_MASK_KEYS,
  DEFAULT_MASK_PATTERNS,
  compilePolicy,
  normalize,
  normalizeKey,
} from './normalize.js';
export type { LivenessEntry, Normalized, Policy } from './normalize.js';

export { LoopGuardError, isNonProductive } from './types.js';
export type { GuardConfig, LoopGuardErrorCode, ResolvedConfig, Step, Verdict } from './types.js';
