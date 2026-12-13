// A tool loop with the guard in it, runnable offline:
//
//   npm run build && node examples/agent-loop.mjs
//
// The "model" here is a script that gets stuck the way real ones do: it
// patches a file, runs the tests, reads the same failure, and patches the
// file again. Swap `nextCall` for a call to your provider and `execute` for
// your tool dispatch; the guard lines stay the same.
import { LoopGuard, isNonProductive, stepsFromMessages } from '../dist/index.js';

const tools = {
  apply_patch: () => ({ applied: true }),
  run_tests: () => ({ failed: 1, message: 'expected 2, received 3' }),
};

/** Stands in for the model: alternates the same two calls forever. */
const nextCall = (turn) =>
  turn % 2 === 0
    ? { type: 'tool_use', id: `toolu_${turn}`, name: 'apply_patch', input: { file: 'a.ts' } }
    : { type: 'tool_use', id: `toolu_${turn}`, name: 'run_tests', input: {} };

const execute = (call) => tools[call.name](call.input);

const guard = new LoopGuard();
const messages = [{ role: 'user', content: 'Make the failing test pass.' }];

for (let turn = 0; turn < 50; turn++) {
  const call = nextCall(turn);
  const observation = execute(call);
  messages.push({ role: 'assistant', content: [call] });
  messages.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: call.id, content: JSON.stringify(observation) }] });

  const verdict = guard.observe({ tool: call.name, args: call.input, observation });
  console.log(`turn ${turn}: ${call.name} -> ${verdict.status}`);

  if (isNonProductive(verdict)) {
    // Halting is one option. Another is to hand verdict.detail back to the
    // model as the next user message and let it change course.
    console.log(`\nhalted: ${verdict.detail}`);
    break;
  }
}

// The same run, judged after the fact from the transcript alone. This is what
// `npx agent-loop-guard transcript.json` does in CI.
const replay = new LoopGuard();
const verdicts = stepsFromMessages(messages).map((step) => replay.observe(step));
console.log(`\nreplayed ${verdicts.length} steps from the transcript: final verdict ${verdicts.at(-1).status}`);
