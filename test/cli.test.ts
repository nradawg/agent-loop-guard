import { describe, expect, it } from 'vitest';
import { runCli } from '../src/cli.js';
import type { Step } from '../src/types.js';

const failure = { failed: 1, message: 'expected 2, received 3' };

const oscillation: Step[] = [];
for (let i = 0; i < 4; i++) {
  oscillation.push({ tool: 'apply_patch', args: { file: 'a.ts' }, observation: { applied: true } });
  oscillation.push({ tool: 'run_tests', args: {}, observation: failure });
}

const drain: Step[] = [
  { tool: 'read_next', args: {}, observation: { items: ['a', 'b'], nextCursor: 'c1' } },
  { tool: 'read_next', args: {}, observation: { items: ['c', 'd'], nextCursor: 'c2' } },
  { tool: 'read_next', args: {}, observation: { items: [], nextCursor: null } },
];

const run = (args: string[], input: unknown) =>
  runCli(args, () => (typeof input === 'string' ? input : JSON.stringify(input)));

describe('exit status', () => {
  it('is 0 for a healthy paginator', () => {
    const result = run([], drain);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ steps: 3, nonProductive: false, firstNonProductive: null });
  });

  it('is 1 for a cycle, and the report says where and what', () => {
    const result = run([], oscillation);
    const report = JSON.parse(result.stdout);
    expect(result.code).toBe(1);
    expect(report.nonProductive).toBe(true);
    expect(report.verdict).toMatchObject({ status: 'cycle', period: 2 });
    expect(report.firstNonProductive).toBe(report.steps - report.counts.cycle);
    expect(report.verdicts).toBeUndefined();
  });

  it('is 2, not 1, when the guard refuses, so a bad fixture is not blamed on the agent', () => {
    const refused = run([], [{ tool: 'read', args: {} }]);
    expect(refused.code).toBe(2);
    expect(refused.stdout).toBe('');
    expect(JSON.parse(refused.stderr).error.code).toBe('MISSING_OBSERVATION');
  });

  it('is 2 for input that is not JSON, not a transcript, or not readable', () => {
    expect(JSON.parse(run([], 'not json').stderr).error.code).toBe('INVALID_JSON');
    expect(JSON.parse(run([], { run: 1 }).stderr).error.code).toBe('INVALID_TRANSCRIPT');
    const missing = runCli(['nope.json'], () => {
      throw new Error('ENOENT');
    });
    expect(missing.code).toBe(2);
    expect(JSON.parse(missing.stderr).error.code).toBe('UNREADABLE_INPUT');
  });
});

describe('input', () => {
  it('reads stdin when no file is named, and the file when one is', () => {
    const paths: string[] = [];
    const read = (path: string): string => {
      paths.push(path);
      return JSON.stringify(drain);
    };
    runCli([], read);
    runCli(['-'], read);
    runCli(['--window', '50', 'run.json'], read);
    expect(paths).toEqual(['-', '-', 'run.json']);
  });

  it('reads JSONL, one step or message per line', () => {
    const result = run([], `${oscillation.map((step) => JSON.stringify(step)).join('\n')}\n`);
    expect(result.code).toBe(1);
  });

  it('reads a provider transcript wrapped in a request body', () => {
    const messages: unknown[] = [];
    oscillation.forEach((step, i) => {
      messages.push({ role: 'assistant', content: [{ type: 'tool_use', id: `t${i}`, name: step.tool, input: step.args }] });
      messages.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: `t${i}`, content: JSON.stringify(step.observation) }] });
    });
    const result = run([], { model: 'some-model', messages });
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stdout).verdict.period).toBe(2);
  });

  it('refuses a truncated transcript unless told to skip orphans', () => {
    const messages = [
      { role: 'tool', tool_call_id: 'gone', content: 'x' },
      { role: 'assistant', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'f', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'c1', content: 'y' },
    ];
    expect(run([], messages).code).toBe(2);
    expect(JSON.parse(run(['--skip-orphans'], messages).stdout).steps).toBe(1);
  });
});

describe('options', () => {
  it('passes thresholds through to the guard', () => {
    expect(run(['--min-repeats', '5'], oscillation).code).toBe(0);
    expect(run(['--min-repeats', '2'], oscillation).code).toBe(1);
  });

  it('passes mask and identity keys through', () => {
    const steps: Step[] = [1, 2, 3, 4].map((n) => ({ tool: 'poll', args: {}, observation: { state: 'pending', tick: `t${n}` } }));
    expect(run([], steps).code).toBe(0);
    expect(run(['--mask-key', 'tick'], steps).code).toBe(1);
    // requestId is masked by default; naming it as identity makes each poll distinct again.
    const stamped: Step[] = [1, 2, 3, 4].map((n) => ({ tool: 'poll', args: {}, observation: { state: 'pending', requestId: `r${n}` } }));
    expect(run([], stamped).code).toBe(1);
    expect(run(['--identity-key', 'requestId'], stamped).code).toBe(0);
    expect(JSON.parse(run(['--mask-key', 'tick', '--identity-key', 'tick'], steps).stderr).error.code).toBe('BAD_CONFIG');
  });

  it('includes every verdict only when asked', () => {
    const report = JSON.parse(run(['--verdicts'], drain).stdout);
    expect(report.verdicts.map((verdict: { status: string }) => verdict.status)).toEqual(['progress', 'progress', 'progress']);
  });

  it('reports a bad threshold as a refusal rather than guessing', () => {
    const result = run(['--window', 'lots'], drain);
    expect(result.code).toBe(2);
    expect(JSON.parse(result.stderr).error.code).toBe('BAD_CONFIG');
  });

  it('rejects unknown options, missing values and extra files with usage', () => {
    for (const args of [['--nope'], ['--window'], ['a.json', 'b.json']]) {
      const result = run(args, drain);
      expect(result.code).toBe(2);
      expect(result.stderr).toContain('Usage: agent-loop-guard');
    }
  });

  it('prints usage for --help', () => {
    const result = run(['--help'], drain);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('Exit status');
  });
});
