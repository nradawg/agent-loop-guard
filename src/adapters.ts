/**
 * Turn the transcripts people already have into the steps the guard takes.
 *
 * Nobody logs `{ tool, args, observation }`. What sits in a trace store or an
 * eval fixture is a message array in the provider's own shape, where the call
 * and its result live in different messages and are joined by an id:
 *
 *   Anthropic Messages    tool_use block  ->  tool_result block (tool_use_id)
 *   OpenAI Chat           tool_calls[]    ->  role:'tool' message (tool_call_id)
 *   OpenAI Responses      function_call   ->  function_call_output (call_id)
 *   Vercel AI SDK         tool-call part  ->  tool-result part (toolCallId)
 *
 * Two things here are easy to get wrong by hand, and both silently blind the
 * guard rather than breaking it.
 *
 *   A TOOL RESULT IS USUALLY A JSON STRING. Masking works on keys, so
 *   '{"status":"pending","elapsedMs":2000}' passed through as a string has no
 *   keys to mask: every poll looks distinct and a dead job is never reported.
 *   Results and arguments that parse to an object or array are parsed.
 *
 *   A STEP IS ORDERED BY ITS RESULT, NOT ITS CALL. With parallel tool calls
 *   the assistant emits three calls and the results come back in whatever
 *   order they finish. The pair is complete when the observation exists, so
 *   that is where the step goes in the sequence.
 *
 * A call that never got a result is dropped: it is still in flight, and an
 * action with no observation is evidence of nothing. A result whose call is
 * not in the transcript is refused by default, because guessing its tool name
 * would merge unrelated steps into one identity.
 */

import { LoopGuardError, type Step } from './types.js';

export interface TranscriptOptions {
  /**
   * What to do with a tool result whose call is not in the transcript, which
   * is what a log truncated at the front looks like. `'throw'` (default)
   * refuses; `'skip'` drops the result and carries on.
   */
  readonly orphans?: 'throw' | 'skip';
}

type Dict = Record<string, unknown>;

interface PendingCall {
  readonly tool: string;
  readonly args: unknown;
}

/**
 * Pairs tool calls with their results across a message array in the Anthropic
 * Messages, OpenAI Chat Completions, OpenAI Responses or Vercel AI SDK shape.
 * Shapes may be mixed; anything that is not a tool call or result is ignored.
 */
export function stepsFromMessages(messages: readonly unknown[], options: TranscriptOptions = {}): Step[] {
  if (!Array.isArray(messages)) {
    throw new LoopGuardError(
      'INVALID_TRANSCRIPT',
      `stepsFromMessages() takes the array of messages (or Responses API items) from a run, but received ${kindOf(messages)}. If the array is wrapped in an object, as in { messages: [...] }, use stepsFromTranscript().`,
    );
  }
  const skipOrphans = options.orphans === 'skip';
  const pending = new Map<string, PendingCall>();
  const steps: Step[] = [];

  const call = (id: unknown, tool: unknown, args: unknown, where: string): void => {
    if (typeof id !== 'string' || typeof tool !== 'string' || tool.length === 0) {
      throw new LoopGuardError(
        'INVALID_TRANSCRIPT',
        `The tool call at ${where} needs a string id and a non-empty tool name, but has id ${kindOf(id)} and name ${kindOf(tool)}. The id is the only thing that joins a call to its result, and the name is part of the step's identity.`,
      );
    }
    pending.set(id, { tool, args });
  };

  const result = (id: unknown, observation: unknown, where: string): void => {
    const made = typeof id === 'string' ? pending.get(id) : undefined;
    if (made === undefined) {
      if (skipOrphans) return;
      throw new LoopGuardError(
        'INVALID_TRANSCRIPT',
        `The tool result at ${where} answers call ${typeof id === 'string' ? `"${id}"` : kindOf(id)}, and no earlier message in the transcript makes that call (or it was already answered). Without the call there is no tool name or arguments to attach the observation to. If the transcript was truncated at the front, pass { orphans: 'skip' } to drop such results.`,
      );
    }
    pending.delete(id as string);
    steps.push({ tool: made.tool, args: made.args, observation });
  };

  messages.forEach((message, index) => {
    if (!isDict(message)) return;
    const where = `messages[${index}]`;

    // OpenAI Responses API: calls and outputs are top-level items.
    if (message.type === 'function_call') {
      call(message.call_id, message.name, structured(message.arguments), where);
      return;
    }
    if (message.type === 'function_call_output') {
      result(message.call_id, structured(flatten(message.output)), where);
      return;
    }

    // OpenAI Chat Completions.
    if (Array.isArray(message.tool_calls)) {
      message.tool_calls.forEach((made: unknown, at: number) => {
        if (!isDict(made)) return;
        const fn = isDict(made.function) ? made.function : {};
        call(made.id, fn.name, structured(fn.arguments), `${where}.tool_calls[${at}]`);
      });
    }
    if (message.role === 'tool' && 'tool_call_id' in message) {
      result(message.tool_call_id, structured(flatten(message.content)), where);
      return;
    }

    // Anthropic content blocks and Vercel AI SDK message parts.
    if (!Array.isArray(message.content)) return;
    message.content.forEach((block: unknown, at: number) => {
      if (!isDict(block)) return;
      const here = `${where}.content[${at}]`;
      switch (block.type) {
        case 'tool_use':
          call(block.id, block.name, block.input, here);
          break;
        case 'tool_result': {
          const observation = structured(flatten(block.content));
          result(block.tool_use_id, block.is_error === true ? { error: observation } : observation, here);
          break;
        }
        case 'tool-call':
          call(block.toolCallId, block.toolName, 'input' in block ? block.input : block.args, here);
          break;
        case 'tool-result':
          result(block.toolCallId, vercelOutput(block), here);
          break;
        default:
          break;
      }
    });
  });

  return steps;
}

/**
 * Accepts whatever a trace file is likely to hold: an array of steps already
 * in this library's shape, a message array in any shape `stepsFromMessages`
 * reads, or either of those under a `steps`, `messages`, `input` or `output`
 * key.
 */
export function stepsFromTranscript(input: unknown, options: TranscriptOptions = {}): Step[] {
  if (Array.isArray(input)) {
    const alreadySteps = input.length > 0 && input.every((entry) => isDict(entry) && typeof entry.tool === 'string');
    return alreadySteps ? (input as Step[]) : stepsFromMessages(input, options);
  }
  if (isDict(input)) {
    for (const key of ['steps', 'messages', 'input', 'output']) {
      if (Array.isArray(input[key])) return stepsFromTranscript(input[key], options);
    }
  }
  throw new LoopGuardError(
    'INVALID_TRANSCRIPT',
    `A transcript must be an array of steps, an array of messages, or an object holding one of those under "steps", "messages", "input" or "output", but received ${kindOf(input)}.`,
  );
}

/** A result made only of text parts is that text; anything else is kept whole. */
function flatten(content: unknown): unknown {
  if (content === undefined) return null;
  if (!Array.isArray(content) || content.length === 0) return content;
  const texts: string[] = [];
  for (const part of content) {
    if (!isDict(part) || typeof part.text !== 'string') return content;
    if (part.type !== 'text' && part.type !== 'input_text' && part.type !== 'output_text') return content;
    texts.push(part.text);
  }
  return texts.join('\n');
}

/**
 * A string that is a JSON object or array becomes that value, so its keys can
 * be masked. A string that is a JSON scalar stays a string: "42" and 42 mean
 * the same thing to a reader and there is nothing inside either to mask.
 */
function structured(value: unknown): unknown {
  if (value === undefined) return null;
  if (typeof value !== 'string') return value;
  const text = value.trim();
  const first = text[0];
  if (first !== '{' && first !== '[') return value;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return value;
  }
}

function vercelOutput(part: Dict): unknown {
  const output = 'output' in part ? part.output : part.result;
  if (isDict(output) && typeof output.type === 'string' && 'value' in output) {
    const value = structured(output.value);
    return output.type.startsWith('error') ? { error: value } : value;
  }
  const observation = structured(output);
  return part.isError === true ? { error: observation } : observation;
}

function isDict(value: unknown): value is Dict {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function kindOf(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'an array';
  if (typeof value === 'string') return `the string ${JSON.stringify(value.length > 40 ? `${value.slice(0, 40)}...` : value)}`;
  return typeof value === 'object' ? 'an object' : `${typeof value} ${String(value)}`;
}
