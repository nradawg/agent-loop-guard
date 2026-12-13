# agent-loop-guard

Decide whether an agent is going in circles, without halting the two loops that are supposed to repeat.

```ts
import { LoopGuard, isNonProductive } from 'agent-loop-guard';

const guard = new LoopGuard();

for (const step of run) {
  const result = await execute(step);
  const verdict = guard.observe({ tool: step.tool, args: step.args, observation: result });

  if (isNonProductive(verdict)) {
    throw new Error(verdict.detail);   // 'cycle' or 'stalled'
  }
}
```

Every verdict is one of `progress`, `stale`, `waiting`, `cycle`, `stalled`, and carries a `detail` string written to be shown to whoever has to act on it.

## The one-line detector is blind to what stuck agents actually do

```ts
if (identity === previousIdentity) halt();
```

This is the period-1 case: a step that immediately repeats itself. Agents rarely freeze that way. They ping-pong:

```
apply_patch(a.ts)  ->  { applied: true }
run_tests()        ->  { failed: 1, message: 'expected 2, received 3' }
apply_patch(a.ts)  ->  { applied: true }
run_tests()        ->  { failed: 1, message: 'expected 2, received 3' }
...
```

No step ever equals the one before it, so equality-with-previous never fires, no matter how long the run goes. That is period 2. Three-step versions (read, search, re-plan, read, search, re-plan) are just as common.

## Deduping on (tool, args) fires on a paginator

The obvious fix is to keep a set of every `(tool, args)` pair seen. That catches the oscillation above, and it also kills this:

```
read_next({})  ->  { items: ['a','b'], nextCursor: 'c1' }
read_next({})  ->  { items: ['c','d'], nextCursor: 'c2' }
read_next({})  ->  { items: ['e','f'], nextCursor: 'c3' }
```

The paginator is stateful. The call is byte-identical every time, the server advances the cursor, and all of the progress is in the observation. `(tool, args)` dedup halts on the second call.

So the unit is the **(action, observation) pair**, and a cycle is a repetition of that pair admitting no new information.

## Which moves the whole problem into the observation digest

Raw bytes do not work either. A poller returns:

```
check_job({job:'j1'})  ->  { status: 'pending', elapsedMs: 1000 }
check_job({job:'j1'})  ->  { status: 'pending', elapsedMs: 2000 }
check_job({job:'j1'})  ->  { status: 'pending', elapsedMs: 3000 }
```

The pair never repeats, because `elapsedMs` never repeats. Nothing ever fires and the agent polls a dead job until the budget runs out. The observation has to be normalized before it can be compared, or the detector is decorative.

And normalization is exactly where the paginator dies a second time, because the obvious way to normalize is to drop fields that look volatile. An opaque cursor looks extremely volatile. Strip `nextCursor` alongside `requestId` and the healthy paginator above collapses into three identical steps.

## So a masked field is moved, not deleted

Normalization here splits a value into two channels.

**Identity** is the canonical string. Two steps are the same step when their identity matches. A masked field contributes a constant, so the poller above produces a repeating identity and becomes visible.

**Liveness** is everything masking removed, kept with its path. It cannot make two steps look different, but it can show that something is moving.

The worst a wrong mask entry can do is downgrade a `cycle` to a `waiting`, which is bounded by a budget and reported as a different thing, instead of silently deleting the evidence.

Liveness distinguishes advancing from changing:

- `elapsedMs: 1000 -> 2000` is an **advance**. Numbers and parseable ISO-8601 timestamps are ordered, and a strict increase means the tool is alive. Verdict: `waiting`.
- `requestId: <uuid> -> <different uuid>` is a **change**. Strings are not ordered, and a fresh request id is not news. Verdict: `stale`, and after enough repetitions, `cycle`.

That second rule is what makes polling falsifiable. If any difference counted as liveness, a tool doing nothing but re-stamping its own response would wait forever.

## Novelty is what saves pagination

Separately from identity, every retained leaf value is fingerprinted by its path, and a step is `stale` only when its observation contained nothing the window had not already seen.

Page two contains items no earlier page contained, so the paginator is `progress` even though the call was identical to the one before it. A paginator that gets stuck returning page one forever contains nothing new, so it is `stale`, and the fresh `requestId` on each response does not rescue it.

Novelty is measured on the observation only. Changing an argument is the agent trying something, not the agent learning something, and counting it as progress would make any loop that varies one field permanently undetectable.

## Two rules turn repetition into a claim

`findCycle` searches the tail of the identity sequence for the smallest repeating block.

**The least period.** `A B A B A B` is explained by period 2 and also by period 6, and reporting 6 would send someone looking for a six-step loop that does not exist. Periods are tried in ascending order, so the reported one is the least, which by Fine and Wilf's theorem is the period any longer explanation is built out of.

**Every traversal after the first was stale.** Repetition alone is not a cycle. The first pass through a block is where the agent learns the block exists; the passes after it are the ones that have to have been empty. Requiring staleness across the whole tail would be wrong in the other direction, since the first traversal is normally full of novel observations, and the cycle could only ever be reported one traversal later than the evidence supports.

## Transcripts you already have

Nobody logs `{ tool, args, observation }`. What is in the trace store is the provider's message array, with the call in one message and its result in another. `stepsFromMessages` joins them by id:

```ts
import { analyzeTrajectory, stepsFromMessages } from 'agent-loop-guard';

const report = analyzeTrajectory(stepsFromMessages(messages));
if (report.firstNonProductive !== null) {
  console.error(report.verdicts[report.firstNonProductive]?.detail);
}
```

It reads four shapes, and they can be mixed in one array:

| Source | Call | Result |
| --- | --- | --- |
| Anthropic Messages | `tool_use` block | `tool_result` block, by `tool_use_id` |
| OpenAI Chat Completions | `tool_calls[]` | `role: 'tool'` message, by `tool_call_id` |
| OpenAI Responses | `function_call` item | `function_call_output` item, by `call_id` |
| Vercel AI SDK | `tool-call` part | `tool-result` part, by `toolCallId` |

Two things it does are the ones a hand-written converter gets wrong, and both blind the guard without breaking it.

**A result that is a JSON string is parsed.** Masking works on keys. `'{"status":"pending","elapsedMs":2000}'` passed through as a string has no keys, so `elapsedMs` makes every poll look like news and a dead job is never reported. Arguments get the same treatment, which is what OpenAI's `arguments` string needs anyway. Text that is not a JSON object or array is left as text.

**A step sits where its result arrived.** With parallel tool calls the model emits three calls and the results land in whatever order they finish. The pair is complete when the observation exists, so that is its place in the sequence.

A call with no result yet is dropped, since it is still in flight. A failed Anthropic or Vercel result becomes `{ error: ... }`, so a tool that fails with the text it once succeeded with is not the same step.

## In CI

The package installs a command that replays a recorded run and exits non-zero when it looped:

```bash
npx agent-loop-guard transcript.json
cat run.jsonl | npx agent-loop-guard --min-repeats 2
```

Input is JSON or JSONL: an array of steps, or a message array in any shape above, bare or under a `steps`, `messages`, `input` or `output` key, so a saved request body works as it is. The report goes to stdout:

```json
{
  "steps": 6,
  "nonProductive": true,
  "firstNonProductive": 5,
  "verdict": { "status": "cycle", "period": 2, "repeats": 3, "...": "..." },
  "counts": { "progress": 2, "stale": 3, "waiting": 0, "cycle": 1, "stalled": 0 }
}
```

`verdict` is the first non-productive one, or the final one when the run was clean. `--verdicts` adds every step's verdict; `--help` lists the threshold and mask options.

| Exit | Meaning |
| --- | --- |
| 0 | No step was `cycle` or `stalled`. |
| 1 | At least one was. |
| 2 | The input could not be judged: unreadable, not a transcript, or one of the refusals below. The reason is JSON on stderr. |

A refusal is 2 and not 1 on purpose. "The agent looped" and "the guard could not tell" are different failures, and a pipeline that conflates them blames the agent for a malformed fixture.

`runCli(args, read)` is the same thing as a function, for an eval harness that would rather not spawn a process. [`examples/agent-loop.mjs`](examples/agent-loop.mjs) shows the guard inside a live tool loop and then replays the transcript it produced.

## Refusals

The module fails rather than guessing when guessing would be a coin flip.

- **A step with no `observation`.** A cycle is defined on pairs, so an action alone is evidence of nothing: repeating a call is ordinary when the answers differ and is a loop when they do not. Pass `observation: null` explicitly if the tool genuinely returns nothing.
- **A masked field that changed type** between two occurrences of an otherwise identical step (`elapsed: 5` then `elapsed: '5s'`). Reading it as an advance hides a real cycle; reading it as a stall halts a healthy wait.
- **An `Error`, `Map`, `Set`, typed array or promise in an observation.** Their enumerable keys do not describe them. Ten distinct errors would digest identically and be reported as a cycle the agent is not in, which is worse than an exception.
- **A structure that refers back to itself**, which has no finite digest.
- **A tool result whose call is not in the transcript**, when converting messages. Without the call there is no tool name to attach the observation to, and inventing one would merge unrelated steps into a single identity. A log truncated at the front looks like this; pass `{ orphans: 'skip' }` or `--skip-orphans` to drop such results.
- **A window too small to hold the cycle it is configured to look for**, which would report progress on a run that is plainly looping.

## Known limitations

**An action whose arguments change every step never repeats an identity.** A scan that increments an offset forever and gets an empty page each time is non-productive, and this module will report each step as `stale` and never as `cycle`. Detecting that needs a notion of what the arguments were supposed to accomplish, which this module does not have.

**Novelty is relative to the window.** A value that falls out of the last `window` steps reads as new information when it comes back. Raising `window` costs memory linear in the steps retained.

**The default mask is a list of key names, and lists of names are wrong sometimes.** `updatedAt` is masked because it is usually a clock, and occasionally it is the answer. When a masked field is the thing that carries your progress, name it in `identityKeys`. The `age` field of a shrinking queue is the case to watch for: it is masked by default, it decreases rather than increases, and a decrease is not an advance.

**A wall clock in a result reads as liveness unless you say it is a clock.** A test runner that stamps every result with `timestamp` makes the patch/test oscillation above look like a wait: the identity repeats, the timestamp advances, and each pass is `waiting` instead of `stale`. With the defaults that run is never a `cycle`; it is a `stalled` once `maxWaitRepeats` runs out, at step 43 instead of step 5. Name such fields in `clockKeys` (`--clock-key` on the command line) and they leave identity without entering liveness, so the cycle is reported on the third traversal. This is opt-in because the two cases are the same shape: `sleep` then `check_job` with an advancing `updatedAt` is a healthy period-2 wait, and nothing in the observation says which one you have. `clockKeys` covers keys only; a timestamp inside a string still goes through `maskPatterns` and still counts.

**A poller with no ordered field will be called a cycle.** If your wait tool returns only `{status:'pending'}` plus a fresh id, there is no evidence in the observation that anything is happening. Expose an attempt counter or an elapsed time.

**String observations are only lightly normalized.** The default patterns cover ISO-8601 timestamps and RFC-4122 uuids, both of which are self-identifying. Anything looser (bare hex runs, long base64-ish tokens) would eat cursors and content hashes, so incrementing counters and epoch seconds inside prose still make every line look distinct. Add your own `maskPatterns` for those.

**Verdicts are advisory.** The guard records and classifies; it never halts anything. `isNonProductive` tells you which two verdicts mean the run will not finish on its own.

## Test

```bash
npm install
npm test   # 143 tests: oscillation, pagination, polling, masking, refusals, transcripts, CLI
```

The tests assert the naive detectors fail where this one does not: `naiveEqualsPrevious` never fires on the period-2 trajectory, `naiveActionDedup` fires on the first repeat of a healthy paginator, and `naiveRawPairDedup` never fires on a broken paginator that re-stamps its response.

## License

MIT
