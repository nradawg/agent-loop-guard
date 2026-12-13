/**
 * The command line entry point, minus the process.
 *
 * `runCli` takes arguments and a way to read input and returns what would be
 * printed and the exit code, so it can be called from a test or an eval
 * harness without spawning anything. `bin.ts` is the part that touches
 * `process`.
 *
 * Exit codes are the contract a CI job reads:
 *
 *   0  no step in the run was `cycle` or `stalled`
 *   1  at least one was, and the report says where
 *   2  the input could not be judged at all (unreadable, not a transcript, or
 *      one of the library's refusals)
 *
 * A refusal is 2 and not 1 on purpose. "The agent looped" and "the guard
 * could not tell" are different failures and a pipeline that conflates them
 * will blame the agent for a malformed fixture.
 */

import { stepsFromTranscript } from './adapters.js';
import { analyzeTrajectory } from './guard.js';
import { LoopGuardError, type GuardConfig, type Verdict } from './types.js';

export interface CliResult {
  readonly code: 0 | 1 | 2;
  readonly stdout: string;
  readonly stderr: string;
}

export const USAGE = `Usage: agent-loop-guard [options] [file]

Replays a recorded agent run and reports whether it went in circles.
Reads JSON or JSONL from <file>, or from stdin when the file is omitted or "-".
Accepts an array of { tool, args, observation } steps, or a message array in
the Anthropic Messages, OpenAI Chat Completions, OpenAI Responses or Vercel AI
SDK shape, bare or under a "steps", "messages", "input" or "output" key.

Options:
  --window <n>            steps kept for novelty and cycle search (default 200)
  --max-period <n>        longest repeating block to look for (default 6)
  --min-repeats <n>       traversals before a block is a cycle (default 3)
  --max-wait-repeats <n>  waits before a poll is stalled (default 20)
  --mask-key <name>       extra key to treat as liveness; repeatable
  --identity-key <name>   key to keep in identity despite the mask; repeatable
  --clock-key <name>      wall-clock key: masked, and not counted as liveness; repeatable
  --skip-orphans          drop tool results whose call is not in the transcript
  --verdicts              include the verdict for every step in the report
  -h, --help              show this message

Exit status: 0 productive, 1 cycle or stalled, 2 input could not be judged.
`;

const NUMERIC: Readonly<Record<string, 'window' | 'maxPeriod' | 'minRepeats' | 'maxWaitRepeats'>> = {
  '--window': 'window',
  '--max-period': 'maxPeriod',
  '--min-repeats': 'minRepeats',
  '--max-wait-repeats': 'maxWaitRepeats',
};

/**
 * @param args  Arguments after the program name.
 * @param read  Returns the text of a path; called with `'-'` for stdin.
 */
export function runCli(args: readonly string[], read: (path: string) => string): CliResult {
  const numbers: { window?: number; maxPeriod?: number; minRepeats?: number; maxWaitRepeats?: number } = {};
  const maskKeys: string[] = [];
  const identityKeys: string[] = [];
  const clockKeys: string[] = [];
  let skipOrphans = false;
  let everyVerdict = false;
  let file: string | undefined;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    if (arg === '-h' || arg === '--help') return { code: 0, stdout: USAGE, stderr: '' };
    if (arg === '--skip-orphans') {
      skipOrphans = true;
    } else if (arg === '--verdicts') {
      everyVerdict = true;
    } else if (arg in NUMERIC || arg === '--mask-key' || arg === '--identity-key' || arg === '--clock-key') {
      const value = args[++i];
      if (value === undefined) return usageError(`${arg} needs a value.`);
      const numeric = NUMERIC[arg];
      if (numeric !== undefined) numbers[numeric] = Number(value);
      else (arg === '--mask-key' ? maskKeys : arg === '--clock-key' ? clockKeys : identityKeys).push(value);
    } else if (arg !== '-' && arg.startsWith('-')) {
      return usageError(`Unknown option ${arg}.`);
    } else if (file !== undefined) {
      return usageError(`Expected one input file, but got "${file}" and "${arg}".`);
    } else {
      file = arg;
    }
  }

  const source = file ?? '-';
  let text: string;
  try {
    text = read(source);
  } catch (error) {
    return failure('UNREADABLE_INPUT', `Could not read ${source === '-' ? 'stdin' : `"${source}"`}: ${messageOf(error)}`);
  }

  let parsed: unknown;
  try {
    parsed = parse(text);
  } catch (error) {
    return failure('INVALID_JSON', `The input is neither JSON nor JSONL: ${messageOf(error)}`);
  }

  const config: GuardConfig = { ...numbers, maskKeys, identityKeys, clockKeys };
  try {
    const steps = stepsFromTranscript(parsed, { orphans: skipOrphans ? 'skip' : 'throw' });
    const report = analyzeTrajectory(steps, config);
    const counts: Record<Verdict['status'], number> = { progress: 0, stale: 0, waiting: 0, cycle: 0, stalled: 0 };
    for (const verdict of report.verdicts) counts[verdict.status]++;
    const at = report.firstNonProductive;
    const summary = {
      steps: steps.length,
      nonProductive: at !== null,
      firstNonProductive: at,
      verdict: at === null ? report.final : (report.verdicts[at] ?? null),
      counts,
      ...(everyVerdict ? { verdicts: report.verdicts } : {}),
    };
    return { code: at === null ? 0 : 1, stdout: `${JSON.stringify(summary, null, 2)}\n`, stderr: '' };
  } catch (error) {
    if (error instanceof LoopGuardError) return failure(error.code, error.message);
    throw error;
  }
}

/** One JSON document, or failing that one JSON value per non-empty line. */
function parse(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch (whole) {
    const lines = text.split('\n').filter((line) => line.trim().length > 0);
    if (lines.length < 2) throw whole;
    return lines.map((line, index) => {
      try {
        return JSON.parse(line) as unknown;
      } catch (error) {
        throw new Error(`line ${index + 1}: ${messageOf(error)}`);
      }
    });
  }
}

function usageError(message: string): CliResult {
  return { code: 2, stdout: '', stderr: `${message}\n\n${USAGE}` };
}

function failure(code: string, message: string): CliResult {
  return { code: 2, stdout: '', stderr: `${JSON.stringify({ error: { code, message } }, null, 2)}\n` };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
