import { describe, expect, it } from 'vitest';
import { runCli } from '../src/cli.js';
import { LoopGuard, analyzeTrajectory } from '../src/guard.js';
import { LoopGuardError, type Step } from '../src/types.js';

// The ping-pong from the README, except the test runner stamps every result
// with the wall clock, which is what real tools do.
const oscillation: Step[] = [];
for (let i = 0; i < 30; i++) {
  oscillation.push({ tool: 'apply_patch', args: { file: 'a.ts' }, observation: { applied: true } });
  oscillation.push({
    tool: 'run_tests',
    args: {},
    observation: { failed: 1, message: 'expected 2, received 3', timestamp: new Date(1_700_000_000_000 + i * 60_000).toISOString() },
  });
}

describe('clockKeys', () => {
  it('without it, a wall clock reads as liveness and the cycle is only ever a late stall', () => {
    const report = analyzeTrajectory(oscillation);
    expect(report.verdicts[5]?.status).toBe('waiting');
    expect(report.verdicts.some((verdict) => verdict.status === 'cycle')).toBe(false);
  });

  it('reports the oscillation as a cycle on the third traversal', () => {
    const report = analyzeTrajectory(oscillation, { clockKeys: ['timestamp'] });
    expect(report.firstNonProductive).toBe(5);
    expect(report.verdicts[5]).toMatchObject({ status: 'cycle', period: 2, repeats: 3 });
  });

  it('matches keys the way maskKeys does', () => {
    const report = analyzeTrajectory(oscillation, { clockKeys: ['TIME_STAMP'] });
    expect(report.firstNonProductive).toBe(5);
  });

  it('leaves other ordered fields alone, so a real wait is still a wait', () => {
    const guard = new LoopGuard({ clockKeys: ['timestamp'] });
    const poll = (n: number): Step => ({
      tool: 'check_job',
      args: { job: 'j1' },
      observation: { status: 'pending', elapsedMs: n * 1000, timestamp: new Date(1_700_000_000_000 + n).toISOString() },
    });
    expect([1, 2, 3, 4].map((n) => guard.observe(poll(n)).status)).toEqual(['progress', 'waiting', 'waiting', 'waiting']);
  });

  it('refuses a key that is also named as identity, and a key that is not a string', () => {
    const codeOf = (run: () => unknown): string => {
      try {
        run();
      } catch (error) {
        if (error instanceof LoopGuardError) return error.code;
        throw error;
      }
      return 'did not throw';
    };
    expect(codeOf(() => new LoopGuard({ clockKeys: ['timestamp'], identityKeys: ['timestamp'] }))).toBe('BAD_CONFIG');
    expect(codeOf(() => new LoopGuard({ clockKeys: [7 as unknown as string] }))).toBe('BAD_CONFIG');
  });

  it('is --clock-key on the command line', () => {
    const read = (): string => JSON.stringify(oscillation.slice(0, 12));
    expect(runCli([], read).code).toBe(0);
    const result = runCli(['--clock-key', 'timestamp'], read);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stdout).firstNonProductive).toBe(5);
  });
});
