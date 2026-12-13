import { describe, expect, it } from 'vitest';
import { stepsFromMessages, stepsFromTranscript } from '../src/adapters.js';
import { analyzeTrajectory } from '../src/guard.js';
import { LoopGuardError, type Step } from '../src/types.js';

const failure = { failed: 1, message: 'expected 2, received 3' };

/** One assistant turn calling a tool and the user turn answering it, Anthropic shape. */
const anthropicTurn = (id: string, name: string, input: unknown, content: unknown, isError = false): unknown[] => [
  { role: 'assistant', content: [{ type: 'text', text: 'Trying again.' }, { type: 'tool_use', id, name, input }] },
  { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content, ...(isError ? { is_error: true } : {}) }] },
];

const codeOf = (run: () => unknown): string => {
  try {
    run();
  } catch (error) {
    if (error instanceof LoopGuardError) return error.code;
    throw error;
  }
  return 'did not throw';
};

describe('Anthropic Messages', () => {
  it('pairs tool_use with tool_result by id', () => {
    const messages = [
      { role: 'user', content: 'Fix the test.' },
      ...anthropicTurn('toolu_1', 'apply_patch', { file: 'a.ts' }, '{"applied":true}'),
    ];
    expect(stepsFromMessages(messages)).toEqual([
      { tool: 'apply_patch', args: { file: 'a.ts' }, observation: { applied: true } },
    ]);
  });

  it('finds the period-2 oscillation in a real transcript shape', () => {
    const messages: unknown[] = [{ role: 'user', content: 'Fix the test.' }];
    for (let i = 0; i < 4; i++) {
      messages.push(...anthropicTurn(`toolu_p${i}`, 'apply_patch', { file: 'a.ts' }, [{ type: 'text', text: '{"applied":true}' }]));
      messages.push(...anthropicTurn(`toolu_t${i}`, 'run_tests', {}, JSON.stringify(failure)));
    }
    const report = analyzeTrajectory(stepsFromMessages(messages));
    expect(report.firstNonProductive).not.toBeNull();
    expect(report.final).toMatchObject({ status: 'cycle', period: 2 });
  });

  // The reason results are parsed. As a string the poll has no keys to mask,
  // elapsedMs makes every observation distinct, and a dead job reads as news.
  const poll = (parse: boolean): Step[] => {
    const steps: Step[] = [];
    for (let i = 1; i <= 25; i++) {
      const text = JSON.stringify({ status: 'pending', elapsedMs: i * 1000 });
      if (parse) steps.push(...stepsFromMessages(anthropicTurn(`toolu_${i}`, 'check_job', { job: 'j1' }, text)));
      else steps.push({ tool: 'check_job', args: { job: 'j1' }, observation: text });
    }
    return steps;
  };

  it('parses JSON results, without which a dead poll is never reported', () => {
    expect(analyzeTrajectory(poll(false)).firstNonProductive).toBeNull();
    const parsed = analyzeTrajectory(poll(true));
    expect(parsed.verdicts[1]?.status).toBe('waiting');
    expect(parsed.final?.status).toBe('stalled');
  });

  it('orders parallel calls by when their results arrived', () => {
    const messages = [
      {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'a', name: 'read', input: { path: 'a' } },
          { type: 'tool_use', id: 'b', name: 'read', input: { path: 'b' } },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'b', content: 'B' },
          { type: 'tool_result', tool_use_id: 'a', content: 'A' },
        ],
      },
    ];
    expect(stepsFromMessages(messages).map((step) => step.observation)).toEqual(['B', 'A']);
  });

  it('drops a call that never got a result', () => {
    const messages = [
      ...anthropicTurn('toolu_1', 'read', { path: 'a' }, 'A'),
      { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_2', name: 'read', input: { path: 'b' } }] },
    ];
    expect(stepsFromMessages(messages)).toHaveLength(1);
  });

  it('keeps a failed call distinct from a successful one with the same text', () => {
    const [ok] = stepsFromMessages(anthropicTurn('toolu_1', 'run', {}, 'not found'));
    const [bad] = stepsFromMessages(anthropicTurn('toolu_2', 'run', {}, 'not found', true));
    expect(ok?.observation).toBe('not found');
    expect(bad?.observation).toEqual({ error: 'not found' });
  });

  it('reads a missing result body as null and keeps non-text content whole', () => {
    const image = [{ type: 'text', text: 'see' }, { type: 'image', source: { type: 'base64', data: 'AAAA' } }];
    const [empty] = stepsFromMessages(anthropicTurn('toolu_1', 'click', {}, undefined));
    const [mixed] = stepsFromMessages(anthropicTurn('toolu_2', 'screenshot', {}, image));
    expect(empty?.observation).toBeNull();
    expect(mixed?.observation).toEqual(image);
  });

  it('leaves text that only looks like JSON alone', () => {
    const [step] = stepsFromMessages(anthropicTurn('toolu_1', 'cat', {}, '{ not json'));
    const [scalar] = stepsFromMessages(anthropicTurn('toolu_2', 'count', {}, '42'));
    expect(step?.observation).toBe('{ not json');
    expect(scalar?.observation).toBe('42');
  });
});

describe('OpenAI', () => {
  it('reads Chat Completions tool_calls and role:tool messages', () => {
    const messages = [
      { role: 'system', content: 'You are an agent.' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          { id: 'call_1', type: 'function', function: { name: 'search', arguments: '{"q":"cats"}' } },
          { id: 'call_2', type: 'function', function: { name: 'search', arguments: 'q=dogs' } },
        ],
      },
      { role: 'tool', tool_call_id: 'call_1', content: '{"hits":["a"]}' },
      { role: 'tool', tool_call_id: 'call_2', content: [{ type: 'text', text: 'none' }] },
    ];
    expect(stepsFromMessages(messages)).toEqual([
      { tool: 'search', args: { q: 'cats' }, observation: { hits: ['a'] } },
      { tool: 'search', args: 'q=dogs', observation: 'none' },
    ]);
  });

  it('reads Responses API function_call and function_call_output items', () => {
    const items = [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'go' }] },
      { type: 'reasoning', id: 'rs_1', summary: [] },
      { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'check_job', arguments: '{"job":"j1"}' },
      { type: 'function_call_output', call_id: 'call_1', output: '{"status":"pending"}' },
    ];
    expect(stepsFromMessages(items)).toEqual([
      { tool: 'check_job', args: { job: 'j1' }, observation: { status: 'pending' } },
    ]);
  });
});

describe('Vercel AI SDK', () => {
  it('reads tool-call and tool-result parts, in both the current and the older field names', () => {
    const messages = [
      {
        role: 'assistant',
        content: [
          { type: 'tool-call', toolCallId: 'c1', toolName: 'weather', input: { city: 'Oslo' } },
          { type: 'tool-call', toolCallId: 'c2', toolName: 'weather', args: { city: 'Rome' } },
          { type: 'tool-call', toolCallId: 'c3', toolName: 'weather', input: { city: 'Atlantis' } },
        ],
      },
      {
        role: 'tool',
        content: [
          { type: 'tool-result', toolCallId: 'c1', toolName: 'weather', output: { type: 'json', value: { tempC: 4 } } },
          { type: 'tool-result', toolCallId: 'c2', toolName: 'weather', result: { tempC: 19 } },
          { type: 'tool-result', toolCallId: 'c3', toolName: 'weather', output: { type: 'error-text', value: 'no such city' } },
        ],
      },
    ];
    expect(stepsFromMessages(messages)).toEqual([
      { tool: 'weather', args: { city: 'Oslo' }, observation: { tempC: 4 } },
      { tool: 'weather', args: { city: 'Rome' }, observation: { tempC: 19 } },
      { tool: 'weather', args: { city: 'Atlantis' }, observation: { error: 'no such city' } },
    ]);
  });
});

describe('refusals', () => {
  const orphan = [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'gone', content: 'x' }] }];

  it('refuses a result whose call is not in the transcript', () => {
    expect(codeOf(() => stepsFromMessages(orphan))).toBe('INVALID_TRANSCRIPT');
    expect(codeOf(() => stepsFromMessages([{ role: 'tool', tool_call_id: 'gone', content: 'x' }]))).toBe('INVALID_TRANSCRIPT');
  });

  it('refuses a second result for a call already answered', () => {
    const twice = [...anthropicTurn('toolu_1', 'read', {}, 'A'), ...orphan.map(() => anthropicTurn('toolu_1', 'read', {}, 'A')[1])];
    expect(codeOf(() => stepsFromMessages(twice))).toBe('INVALID_TRANSCRIPT');
  });

  it('drops orphans instead when asked to, for transcripts truncated at the front', () => {
    const messages = [...orphan, ...anthropicTurn('toolu_1', 'read', {}, 'A')];
    expect(stepsFromMessages(messages, { orphans: 'skip' })).toHaveLength(1);
  });

  it('refuses a call with no id or no name, and anything that is not an array', () => {
    const noName = [{ role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', input: {} }] }];
    const noId = [{ role: 'assistant', tool_calls: [{ type: 'function', function: { name: 'f', arguments: '{}' } }] }];
    expect(codeOf(() => stepsFromMessages(noName))).toBe('INVALID_TRANSCRIPT');
    expect(codeOf(() => stepsFromMessages(noId))).toBe('INVALID_TRANSCRIPT');
    expect(codeOf(() => stepsFromMessages({ messages: [] } as unknown as unknown[]))).toBe('INVALID_TRANSCRIPT');
  });
});

describe('stepsFromTranscript', () => {
  const steps: Step[] = [{ tool: 'read', args: {}, observation: 'A' }];
  const messages = anthropicTurn('toolu_1', 'read', {}, 'A');

  it('passes steps through and converts messages, bare or wrapped', () => {
    expect(stepsFromTranscript(steps)).toEqual(steps);
    expect(stepsFromTranscript({ steps })).toEqual(steps);
    expect(stepsFromTranscript(messages)).toEqual(steps);
    expect(stepsFromTranscript({ model: 'm', messages })).toEqual(steps);
    expect(stepsFromTranscript([])).toEqual([]);
  });

  it('refuses what is not a transcript', () => {
    expect(codeOf(() => stepsFromTranscript('read'))).toBe('INVALID_TRANSCRIPT');
    expect(codeOf(() => stepsFromTranscript({ run: 1 }))).toBe('INVALID_TRANSCRIPT');
    expect(codeOf(() => stepsFromTranscript(null))).toBe('INVALID_TRANSCRIPT');
  });
});
