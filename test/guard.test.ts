import { describe, expect, it } from 'vitest';
import { LoopGuard, analyzeTrajectory } from '../src/guard.js';
import { LoopGuardError, isNonProductive, type Step, type Verdict } from '../src/types.js';

/** Deterministic and obviously not a real credential. */
const uuid = (n: number): string => `${String(n).padStart(8, '0')}-1111-4111-8111-111111111111`;

const statuses = (steps: readonly Step[], guard = new LoopGuard()): string[] =>
  steps.map((step) => guard.observe(step).status);

/** The one-line detector every framework ships. Index where it first fires. */
const naiveEqualsPrevious = (steps: readonly Step[]): number => {
  for (let i = 1; i < steps.length; i++) {
    if (JSON.stringify(steps[i]) === JSON.stringify(steps[i - 1])) return i;
  }
  return -1;
};

/** Dedup on the call alone, ignoring what came back. */
const naiveActionDedup = (steps: readonly Step[]): number => {
  const seen = new Set<string>();
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    if (step === undefined) continue;
    const key = `${step.tool}${JSON.stringify(step.args ?? null)}`;
    if (seen.has(key)) return i;
    seen.add(key);
  }
  return -1;
};

/** Dedup on the raw (action, observation) pair, with no normalization. */
const naiveRawPairDedup = (steps: readonly Step[]): number => {
  const seen = new Set<string>();
  for (let i = 0; i < steps.length; i++) {
    const key = JSON.stringify(steps[i]);
    if (seen.has(key)) return i;
    seen.add(key);
  }
  return -1;
};

describe('pagination', () => {
  // A stateful paginator: the call never changes, the server advances, and the
  // only evidence of progress is in the observation.
  const drain: Step[] = [
    { tool: 'read_next', args: {}, observation: { items: ['a', 'b'], nextCursor: 'c1' } },
    { tool: 'read_next', args: {}, observation: { items: ['c', 'd'], nextCursor: 'c2' } },
    { tool: 'read_next', args: {}, observation: { items: ['e', 'f'], nextCursor: 'c3' } },
    { tool: 'read_next', args: {}, observation: { items: [], nextCursor: null } },
  ];

  it('is what dedup on (tool, args) kills', () => {
    expect(naiveActionDedup(drain)).toBe(1);
  });

  it('survives, because the progress lives in the observation', () => {
    expect(statuses(drain)).toEqual(['progress', 'progress', 'progress', 'progress']);
  });

  it('still survives when the cursor is passed back in the arguments', () => {
    const explicit: Step[] = [
      { tool: 'list', args: { cursor: null }, observation: { items: ['a'], next: 'c1' } },
      { tool: 'list', args: { cursor: 'c1' }, observation: { items: ['b'], next: 'c2' } },
      { tool: 'list', args: { cursor: 'c2' }, observation: { items: ['c'], next: null } },
    ];
    expect(statuses(explicit).every((status) => status === 'progress')).toBe(true);
  });

  it('is caught when it stops advancing but keeps re-stamping its response', () => {
    const broken: Step[] = [0, 1, 2, 3].map((n) => ({
      tool: 'read_next',
      args: {},
      observation: { items: ['a', 'b'], nextCursor: 'c1', requestId: uuid(n) },
    }));

    // Nothing repeats byte for byte, so a raw pair digest never fires at all.
    expect(naiveRawPairDedup(broken)).toBe(-1);
    expect(statuses(broken)).toEqual(['progress', 'stale', 'cycle', 'cycle']);
  });

  it('names the block it is stuck in', () => {
    const guard = new LoopGuard();
    let last: Verdict | null = null;
    for (let n = 0; n < 3; n++) {
      last = guard.observe({ tool: 'read_next', args: {}, observation: { page: 1, requestId: uuid(n) } });
    }
    expect(last?.status).toBe('cycle');
    if (last?.status === 'cycle') {
      expect(last.period).toBe(1);
      expect(last.block).toHaveLength(1);
      expect(last.block[0]).toMatch(/^read_next@/);
      expect(last.detail).toContain('admits no new information');
    }
  });
});

describe('polling', () => {
  const poll = (elapsedMs: number): Step => ({
    tool: 'check_job',
    args: { job: 'j1' },
    observation: { status: 'pending', elapsedMs },
  });

  it('is not a cycle while a clock is advancing', () => {
    expect(statuses([poll(1000), poll(2000), poll(3000), poll(4000), poll(5000)])).toEqual([
      'progress',
      'waiting',
      'waiting',
      'waiting',
      'waiting',
    ]);
  });

  it('reports which field advanced', () => {
    const guard = new LoopGuard();
    guard.observe(poll(1000));
    const verdict = guard.observe(poll(2000));
    expect(verdict.status).toBe('waiting');
    if (verdict.status === 'waiting') expect(verdict.advanced).toEqual(['elapsedMs']);
  });

  it('becomes stalled once the wait budget runs out', () => {
    const guard = new LoopGuard({ maxWaitRepeats: 3 });
    const seen = [1000, 2000, 3000, 4000, 5000].map((ms) => guard.observe(poll(ms)).status);
    expect(seen).toEqual(['progress', 'waiting', 'waiting', 'waiting', 'stalled']);
  });

  it('explains that the wait budget, not the observation, is what ended it', () => {
    const guard = new LoopGuard({ maxWaitRepeats: 2 });
    let last: Verdict | null = null;
    for (const ms of [1000, 2000, 3000, 4000]) last = guard.observe(poll(ms));
    expect(last?.status).toBe('stalled');
    expect(last?.detail).toContain('measures elapsed time rather than progress');
  });

  it('resets to progress the moment the state changes', () => {
    const guard = new LoopGuard({ maxWaitRepeats: 2 });
    guard.observe(poll(1000));
    guard.observe(poll(2000));
    const verdict = guard.observe({
      tool: 'check_job',
      args: { job: 'j1' },
      observation: { status: 'running', elapsedMs: 3000 },
    });
    expect(verdict.status).toBe('progress');
  });

  it('is a cycle when the only thing that changes is a fresh request id', () => {
    const guard = new LoopGuard();
    const seen = [0, 1, 2].map((n) =>
      guard.observe({
        tool: 'check_job',
        args: { job: 'j1' },
        observation: { status: 'pending', requestId: uuid(n) },
      }).status,
    );
    // A new uuid is a change, not an advance. Treating it as liveness would
    // make every polling loop unfalsifiable.
    expect(seen).toEqual(['progress', 'stale', 'cycle']);
  });

  it('reads an ISO timestamp inside prose as a clock', () => {
    const guard = new LoopGuard();
    const at = (hour: number): Step => ({
      tool: 'tail_log',
      args: {},
      observation: `job 7 still running as of 2026-08-04T${String(hour).padStart(2, '0')}:00:00Z`,
    });
    expect([at(10), at(11), at(12)].map((step) => guard.observe(step).status)).toEqual([
      'progress',
      'waiting',
      'waiting',
    ]);
  });

  it('does not read a frozen timestamp as a clock', () => {
    const guard = new LoopGuard();
    const frozen: Step = { tool: 'tail_log', args: {}, observation: 'still running as of 2026-08-04T10:00:00Z' };
    expect([frozen, frozen, frozen].map((step) => guard.observe(step).status)).toEqual([
      'progress',
      'stale',
      'cycle',
    ]);
  });
});

describe('oscillation', () => {
  const roundTrip: Step[] = [
    { tool: 'apply_patch', args: { file: 'a.ts' }, observation: { applied: true } },
    { tool: 'run_tests', args: {}, observation: { failed: 1, message: 'expected 2, received 3' } },
  ];
  const period2 = [...roundTrip, ...roundTrip, ...roundTrip];

  it('is invisible to equality with the previous step, forever', () => {
    expect(naiveEqualsPrevious(period2)).toBe(-1);
    expect(naiveEqualsPrevious([...period2, ...period2, ...period2])).toBe(-1);
  });

  it('is caught at period 2', () => {
    expect(statuses(period2)).toEqual(['progress', 'progress', 'stale', 'stale', 'stale', 'cycle']);
  });

  it('is caught at period 3', () => {
    const block: Step[] = [
      { tool: 'read', args: { file: 'a' }, observation: { text: 'alpha' } },
      { tool: 'search', args: { q: 'alpha' }, observation: { hits: 0 } },
      { tool: 'plan', args: {}, observation: { next: 'read a' } },
    ];
    const verdicts = [...block, ...block, ...block].map(
      ((guard) => (step: Step) => guard.observe(step))(new LoopGuard()),
    );
    expect(verdicts[8]?.status).toBe('cycle');
    const last = verdicts[8];
    if (last?.status === 'cycle') expect(last.period).toBe(3);
  });

  it('reports the least period rather than a multiple of it', () => {
    const guard = new LoopGuard();
    let last: Verdict | null = null;
    for (const step of [...period2, ...roundTrip, ...roundTrip]) last = guard.observe(step);
    expect(last?.status).toBe('cycle');
    if (last?.status === 'cycle') {
      expect(last.period).toBe(2);
      expect(last.repeats).toBe(5);
    }
  });

  it('is not reported while the loop is still producing new observations', () => {
    const improving: Step[] = [];
    for (let n = 0; n < 4; n++) {
      improving.push({ tool: 'apply_patch', args: { file: 'a.ts' }, observation: { applied: true } });
      improving.push({ tool: 'run_tests', args: {}, observation: { failed: 4 - n } });
    }
    expect(statuses(improving)).not.toContain('cycle');
  });
});

describe('identity', () => {
  it('separates two tools that share arguments and results', () => {
    const guard = new LoopGuard();
    const observation = { ok: true };
    expect(guard.observe({ tool: 'lint', args: {}, observation }).status).toBe('progress');
    const second = guard.observe({ tool: 'format', args: {}, observation });
    expect(second.status).toBe('stale');
    if (second.status === 'stale') expect(second.repeats).toBe(1);
  });

  it('separates two calls to one tool with different arguments', () => {
    const guard = new LoopGuard();
    guard.observe({ tool: 'read', args: { file: 'a' }, observation: { text: 'x' } });
    const second = guard.observe({ tool: 'read', args: { file: 'b' }, observation: { text: 'x' } });
    expect(second.status).toBe('stale');
    if (second.status === 'stale') expect(second.repeats).toBe(1);
  });

  it('is unaffected by argument key order', () => {
    const guard = new LoopGuard();
    guard.observe({ tool: 'q', args: { a: 1, b: 2 }, observation: { n: 0 } });
    guard.observe({ tool: 'q', args: { b: 2, a: 1 }, observation: { n: 0 } });
    const third = guard.observe({ tool: 'q', args: { a: 1, b: 2 }, observation: { n: 0 } });
    expect(third.status).toBe('cycle');
  });

  it('treats a missing args object and an explicit null the same way', () => {
    const guard = new LoopGuard();
    guard.observe({ tool: 'ping', observation: { n: 1 } });
    const second = guard.observe({ tool: 'ping', args: null, observation: { n: 1 } });
    expect(second.status).toBe('stale');
    if (second.status === 'stale') expect(second.repeats).toBe(2);
  });
});

describe('novelty', () => {
  it('counts a value new to the window, not merely different from the last step', () => {
    const guard = new LoopGuard();
    const first = guard.observe({ tool: 'read', args: { f: 1 }, observation: { text: 'shared' } });
    expect(first.status).toBe('progress');
    const second = guard.observe({ tool: 'read', args: { f: 2 }, observation: { text: 'shared' } });
    expect(second.status).toBe('stale');
  });

  it('does not count changing the arguments as learning something', () => {
    // Otherwise any loop that varies a single field would be undetectable.
    const guard = new LoopGuard({ maxPeriod: 1 });
    const seen = [1, 2, 3, 4].map(
      (n) => guard.observe({ tool: 'search', args: { attemptNumber: n }, observation: { hits: [] } }).status,
    );
    expect(seen).toEqual(['progress', 'stale', 'stale', 'stale']);
  });

  it('does not report a cycle when the arguments keep changing, and says so', () => {
    // An honest limitation: identity includes the arguments, so a scan that
    // increments an offset forever never repeats an identity.
    const guard = new LoopGuard();
    const seen = [1, 2, 3, 4, 5, 6, 7, 8].map(
      (n) => guard.observe({ tool: 'scan', args: { offset: n }, observation: { rows: [] } }).status,
    );
    expect(seen).not.toContain('cycle');
  });
});

describe('the mask can be wrong, so it has an escape hatch', () => {
  const shrinkingQueue = (age: number): Step => ({
    tool: 'queue_depth',
    args: {},
    observation: { status: 'pending', age },
  });

  it('masks a field named age by default, and a shrinking queue looks frozen', () => {
    const guard = new LoopGuard();
    expect([5, 4, 3].map((n) => guard.observe(shrinkingQueue(n)).status)).toEqual([
      'progress',
      'stale',
      'cycle',
    ]);
  });

  it('is corrected by naming the field in identityKeys', () => {
    const guard = new LoopGuard({ identityKeys: ['age'] });
    expect([5, 4, 3].map((n) => guard.observe(shrinkingQueue(n)).status)).toEqual([
      'progress',
      'progress',
      'progress',
    ]);
  });

  it('says so when an observation is nothing but masked fields', () => {
    const guard = new LoopGuard();
    const verdict = guard.observe({ tool: 'heartbeat', args: {}, observation: { timestamp: 1, traceId: 'a' } });
    expect(verdict.status).toBe('stale');
    expect(verdict.detail).toContain('reported motion and nothing else');
    expect(verdict.detail).toContain('identityKeys');
  });

  it('downgrades rather than deletes, so a bad mask entry costs a wait and not a kill', () => {
    // `duration` is masked by default. A tool whose only output is a growing
    // duration is reported as waiting, which is bounded, rather than as a
    // hard cycle.
    const guard = new LoopGuard();
    const seen = [10, 20, 30].map(
      (duration) => guard.observe({ tool: 'bench', args: {}, observation: { ok: true, duration } }).status,
    );
    expect(seen).toEqual(['progress', 'waiting', 'waiting']);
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

  it('refuses a step with no observation attached', () => {
    const guard = new LoopGuard();
    const orphan = { tool: 'read', args: {} } as unknown as Step;
    expect(codeOf(() => guard.observe(orphan))).toBe('MISSING_OBSERVATION');
  });

  it('explains why an action on its own cannot be judged', () => {
    const guard = new LoopGuard();
    try {
      guard.observe({ tool: 'read', args: {} } as unknown as Step);
    } catch (error) {
      expect((error as LoopGuardError).message).toContain('repeated (action, observation) pair');
      expect((error as LoopGuardError).message).toContain('observation: null explicitly');
    }
  });

  it('accepts an explicit null observation', () => {
    const guard = new LoopGuard();
    expect(guard.observe({ tool: 'noop', args: {}, observation: null }).status).toBe('progress');
  });

  it('refuses a step with no tool name', () => {
    const guard = new LoopGuard();
    expect(codeOf(() => guard.observe({ tool: '', observation: 1 }))).toBe('INVALID_STEP');
    expect(codeOf(() => guard.observe({ tool: 7 as unknown as string, observation: 1 }))).toBe('INVALID_STEP');
  });

  it('refuses something that is not a step at all', () => {
    const guard = new LoopGuard();
    expect(codeOf(() => guard.observe(null as unknown as Step))).toBe('INVALID_STEP');
  });

  it('refuses a masked field whose type changed between two identical steps', () => {
    const guard = new LoopGuard();
    guard.observe({ tool: 'check', args: {}, observation: { status: 'pending', elapsed: 5 } });
    expect(
      codeOf(() => guard.observe({ tool: 'check', args: {}, observation: { status: 'pending', elapsed: '5s' } })),
    ).toBe('AMBIGUOUS_LIVENESS');
  });

  it('says how to resolve an ambiguous liveness field', () => {
    const guard = new LoopGuard();
    guard.observe({ tool: 'check', args: {}, observation: { status: 'pending', elapsed: 5 } });
    try {
      guard.observe({ tool: 'check', args: {}, observation: { status: 'pending', elapsed: '5s' } });
    } catch (error) {
      expect((error as LoopGuardError).message).toContain('identityKeys');
      expect((error as LoopGuardError).message).toContain('stable type at the tool boundary');
    }
  });

  it('does not treat an absent liveness field as a type change', () => {
    const guard = new LoopGuard();
    guard.observe({ tool: 'check', args: {}, observation: { status: 'pending', elapsed: 5 } });
    expect(() =>
      guard.observe({ tool: 'check', args: {}, observation: { status: 'pending', elapsed: null } }),
    ).not.toThrow();
  });
});

describe('configuration', () => {
  it('refuses a window too small to hold the cycle it is looking for', () => {
    expect(() => new LoopGuard({ window: 10, maxPeriod: 6, minRepeats: 3 })).toThrow(LoopGuardError);
    try {
      new LoopGuard({ window: 10, maxPeriod: 6, minRepeats: 3 });
    } catch (error) {
      expect((error as LoopGuardError).code).toBe('BAD_CONFIG');
      expect((error as LoopGuardError).message).toContain('needs 18 steps');
    }
  });

  it('refuses minRepeats below two, which would fire on any first step', () => {
    expect(() => new LoopGuard({ minRepeats: 1 })).toThrow(/at least 2/);
  });

  it('refuses a non-integer window', () => {
    expect(() => new LoopGuard({ window: 12.5 })).toThrow(/must be an integer/);
  });

  it('refuses a wait budget below one', () => {
    expect(() => new LoopGuard({ maxWaitRepeats: 0 })).toThrow(/at least 1/);
  });

  it('accepts a window exactly large enough', () => {
    expect(() => new LoopGuard({ window: 18, maxPeriod: 6, minRepeats: 3 })).not.toThrow();
  });
});

describe('the window', () => {
  it('is bounded', () => {
    const guard = new LoopGuard({ window: 4, maxPeriod: 1, minRepeats: 3 });
    for (let n = 0; n < 20; n++) guard.observe({ tool: 't', args: { n }, observation: { n } });
    expect(guard.size).toBe(4);
  });

  it('forgets a value once it falls out, which is why novelty is window-relative', () => {
    const guard = new LoopGuard({ window: 4, maxPeriod: 1, minRepeats: 3 });
    for (const n of [1, 2, 3, 4, 5]) guard.observe({ tool: 't', args: {}, observation: { n } });
    // { n: 1 } was evicted, so it reads as new information again.
    expect(guard.observe({ tool: 't', args: {}, observation: { n: 1 } }).status).toBe('progress');
  });

  it('is cleared by reset', () => {
    const guard = new LoopGuard();
    for (let n = 0; n < 3; n++) guard.observe({ tool: 't', args: {}, observation: { ok: true } });
    guard.reset();
    expect(guard.size).toBe(0);
    expect(guard.observe({ tool: 't', args: {}, observation: { ok: true } }).status).toBe('progress');
  });
});

describe('reporting', () => {
  it('marks only cycle and stalled as non-productive', () => {
    const kinds: Verdict['status'][] = ['progress', 'stale', 'waiting', 'cycle', 'stalled'];
    const flags = kinds.map((status) => isNonProductive({ status, detail: '', label: 'x' } as Verdict));
    expect(flags).toEqual([false, false, false, true, true]);
  });

  it('reports where a trajectory first went non-productive', () => {
    const block: Step[] = [
      { tool: 'apply_patch', args: { file: 'a.ts' }, observation: { applied: true } },
      { tool: 'run_tests', args: {}, observation: { failed: 1 } },
    ];
    const report = analyzeTrajectory([...block, ...block, ...block, ...block]);
    expect(report.firstNonProductive).toBe(5);
    expect(report.final?.status).toBe('cycle');
    expect(report.verdicts).toHaveLength(8);
  });

  it('reports null when a trajectory never loops', () => {
    const report = analyzeTrajectory([1, 2, 3, 4, 5].map((n) => ({ tool: 't', args: {}, observation: { n } })));
    expect(report.firstNonProductive).toBeNull();
    expect(report.final?.status).toBe('progress');
  });

  it('reports null for an empty trajectory', () => {
    const report = analyzeTrajectory([]);
    expect(report.final).toBeNull();
    expect(report.firstNonProductive).toBeNull();
  });
});
