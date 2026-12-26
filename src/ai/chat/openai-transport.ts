import type { Logger } from '../../logging.js';
import { AiUnavailableError, classifyAgentFailure, classifyApiError, errorCodeIn } from '../errors.js';
import { MAX_OUTPUT_TOKENS } from '../agent-core.js';
import { estimateCostUsd } from '../models.js';
import { developerMessage } from '../openai-wire.js';
import {
  haltedBy,
  refusalSentence,
  tokensIn,
  type ChatRound,
  type ChatToolCall,
  type ChatToolResult,
  type ChatTransport,
  type ChatTransportOptions,
  type ChatWriting,
} from './agent-loop.js';
import type { ChatImage } from './chat-runtime.js';

/**
 * A conversation on OpenAI's Responses API.
 *
 * **Plain `fetch` and no SDK**, for the reason `openai-agent.ts` gives about
 * the mapper: the hub ships `dist/` plus its production `node_modules` to a
 * Raspberry Pi, everything this needs is one POST and a stream of events back,
 * and every vulnerable package this repository has shipped arrived
 * transitively. One vendor SDK is a cost already paid; a second is a second
 * dependency subtree on a board with 415 MB of RAM.
 *
 * **Streamed, where the mapper's own OpenAI loop is not**, and that is the one
 * real difference between the two. A mapping run is a job nobody watches, so it
 * can afford to await a whole response; a chat is somebody sitting in front of
 * a page, and the four socket phases exist precisely so they are not looking at
 * three animated dots. `response.output_text.delta` is the reply and
 * `response.reasoning_summary_text.delta` is the thinking — the latter only
 * arrives because the request asks for `summary: 'auto'`, which is this
 * vendor's spelling of the `display: 'summarized'` lesson: the default streams
 * nothing and reads as a silent minute.
 *
 * **Stateless.** `store: false`, so OpenAI keeps no copy of the conversation;
 * reasoning items then come back carrying `encrypted_content` and are echoed
 * verbatim on the next round, which is what keeps the model's own chain of
 * thought across a tool call without anything being retained server-side.
 */

const RESPONSES_URL = 'https://api.openai.com/v1/responses';

interface ResponsesUsage {
  input_tokens?: number;
  output_tokens?: number;
  input_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number };
}

/**
 * Items are echoed back verbatim, so this understands as little of them as it
 * can: enough to spot a tool call, prose and a refusal, and nothing more. An
 * item type this build has never heard of travels through untouched rather than
 * being dropped, which is what stops a new kind of reasoning block breaking the
 * conversation.
 */
interface ResponseItem {
  type: string;
  call_id?: string;
  name?: string;
  arguments?: string;
  content?: Array<{ type: string; refusal?: string; text?: string }>;
  [key: string]: unknown;
}

interface ResponseBody {
  status?: string;
  error?: { code?: string; message?: string };
  incomplete_details?: { reason?: string };
  output?: ResponseItem[];
  usage?: ResponsesUsage;
}

/**
 * Running total across every round of one conversation, priced round by round
 * because a prompt past 272K tokens is billed at dearer rates for the whole of
 * that one request (`ModelPricing.longPrompt`).
 */
class RunUsage {
  private spent = 0;

  constructor(private readonly model: string) {}

  add(usage: ResponsesUsage | undefined): void {
    if (!usage) return;
    // OpenAI reports cached input and cache writes inside the input count, so
    // each share is subtracted before it is billed at its own rate. Otherwise a
    // prompt cache write would be charged once as normal input and again at its
    // documented 1.25x cache-write rate.
    const cached = usage.input_tokens_details?.cached_tokens ?? 0;
    const cacheWrite = usage.input_tokens_details?.cache_write_tokens ?? 0;
    this.spent += estimateCostUsd(this.model, {
      input_tokens: Math.max((usage.input_tokens ?? 0) - cached - cacheWrite, 0),
      output_tokens: usage.output_tokens ?? 0,
      cache_read_input_tokens: cached,
      cache_creation_input_tokens: cacheWrite,
    });
  }

  /**
   * A round the person stopped part-way, which this API reports no usage for
   * at all: the usage block arrives with `response.completed` and nowhere
   * else. So all of it is estimated — the prompt by `promptTokens`, as a cache
   * read where an earlier round had already sent it, and the reply by what
   * streamed.
   */
  addHalted(estimate: { fresh: number; cached: number; output: number }): void {
    this.spent += estimateCostUsd(this.model, {
      input_tokens: estimate.fresh,
      output_tokens: estimate.output,
      cache_read_input_tokens: estimate.cached,
    });
  }

  costUsd(): number {
    return this.spent;
  }
}

/**
 * What one photo is billed as, in tokens, for a request that was never
 * counted: about what a picture of the size this hub accepts comes to. The
 * base64 itself is no measure at all — a megabyte of it is two hundred
 * thousand characters standing for under a thousand tokens.
 */
const PHOTO_TOKENS = 800;

/**
 * Roughly how many tokens some part of a request was, for a round stopped
 * before the API said: `tokensIn` of its text, and `PHOTO_TOKENS` a photo.
 */
function promptTokens(value: unknown): number {
  let characters = 0;
  let photos = 0;
  const walk = (node: unknown, key: string | undefined): void => {
    if (typeof node === 'string') {
      if (key === 'image_url' && node.startsWith('data:')) photos += 1;
      else characters += node.length;
    } else if (Array.isArray(node)) {
      for (const item of node) walk(item, undefined);
    } else if (typeof node === 'object' && node !== null) {
      for (const [name, item] of Object.entries(node)) walk(item, name);
    }
  };
  walk(value, undefined);
  return tokensIn(characters) + photos * PHOTO_TOKENS;
}

/** One photo as this vendor takes it: a data URL inside an input part. */
function imagePart(image: ChatImage): { type: 'input_image'; image_url: string } {
  return { type: 'input_image', image_url: `data:${image.mediaType};base64,${image.data}` };
}

export function createOpenAiTransport(options: ChatTransportOptions): ChatTransport {
  const { secret, modelId, systemPrompt, tools, label, timeoutMs, effort, log } = options;

  const definitions = tools.map((tool) => ({
    type: 'function' as const,
    name: tool.name,
    description: tool.description,
    parameters: tool.schema(),
    // The agents' schemas carry numeric and string constraints strict mode
    // rejects, and a call the model got slightly wrong is a `tool_result` it
    // can read rather than a refused request — which is the recovery path every
    // one of these tools already has.
    strict: false,
  }));
  const watched = new Set(tools.filter((tool) => tool.streams === true).map((tool) => tool.name));
  const usage = new RunUsage(modelId);
  /** The conversation, in the vendor's own shape. */
  const input: unknown[] = [];
  /**
   * How much of `input` a finished request has already carried — the prefix
   * the API caches, and so what a stopped round is priced as a cache read.
   * Zero until one has finished, when nothing about this conversation is
   * cached yet, the instructions and the tools included.
   */
  let cachedThrough = 0;

  return {
    provider: 'openai',
    modelId,

    pushUser(text, images) {
      // The string form when there is nothing but words, so a conversation
      // that never sends a photo sends exactly the bytes it always did.
      if (images === undefined || images.length === 0) {
        input.push({ role: 'user', content: text });
        return;
      }
      input.push({
        role: 'user',
        content: [
          // No empty text part for a message that is only a photo.
          ...(text.trim().length > 0 ? [{ type: 'input_text', text }] : []),
          ...images.map(imagePart),
        ],
      });
    },

    pushToolResults(results: ChatToolResult[], images) {
      for (const result of results) {
        input.push({
          type: 'function_call_output',
          call_id: result.id,
          // There is no `is_error` here, so the sentence has to carry it. Every
          // one of these is already written as a sentence the model reads, so
          // marking a failure in words costs nothing and loses nothing.
          output: result.isError ? `That failed. ${result.text}` : result.text,
        });
      }
      // A function's output is text only on this API, so the photos an answer
      // came with follow the outputs as a user item of their own — the very
      // next thing in the conversation, which is where the answer was.
      if (images !== undefined && images.length > 0) {
        input.push({ role: 'user', content: images.map(imagePart) });
      }
    },

    settleDangling(exceptCallId) {
      // A flat item array rather than Anthropic's last-message content, so the
      // question is asked of the whole conversation: which calls have no output
      // after them. That is the same rule and a simpler read of it.
      const answered = new Set(
        input
          .filter(
            (item): item is { type: string; call_id?: string } =>
              typeof item === 'object' && item !== null && 'type' in item,
          )
          .filter((item) => item.type === 'function_call_output')
          .map((item) => item.call_id)
          .filter((id): id is string => typeof id === 'string'),
      );
      const open = input
        .filter(
          (item): item is { type: string; call_id?: string } =>
            typeof item === 'object' && item !== null && 'type' in item,
        )
        .filter((item) => item.type === 'function_call')
        .map((item) => item.call_id)
        .filter((id): id is string => typeof id === 'string')
        // The question the person is being asked is outstanding on purpose.
        .filter((id) => id !== exceptCallId && !answered.has(id));
      if (open.length === 0) return;

      log.warn({ count: open.length }, `${label}: closing tool calls a failed round left open`);
      for (const id of open) {
        input.push({
          type: 'function_call_output',
          call_id: id,
          output: 'That step did not finish. Try it again if you still need it.',
        });
      }
    },

    async round(context, signal): Promise<ChatRound> {
      let body: ResponseBody;
      /** How much of the conversation this request carries. */
      const sent = input.length;
      /** What reached the page, for the answer a stop leaves behind. */
      let streamed = '';
      /** How much reasoning was shown, for what a stopped round is priced at. */
      let thought = 0;
      try {
        body = await streamResponse({
          secret,
          modelId,
          systemPrompt,
          input,
          tools: definitions,
          // The round's own effort where it asked for one — a spoken turn
          // does — and the conversation's otherwise.
          effort: context?.effort ?? effort,
          signal,
          label,
          log,
          // Kept as well as passed on, whoever is listening: the words are
          // what a stop leaves behind as the answer.
          onDelta: (delta) => {
            streamed += delta;
            context?.onDelta?.(delta);
          },
          onThinking: (delta) => {
            thought += delta.length;
            context?.onThinking?.(delta);
          },
          watched,
          onWriting: context?.onWriting,
        });
      } catch (error) {
        if (haltedBy(signal)) {
          const frame = promptTokens([systemPrompt, definitions]);
          const earlier = promptTokens(input.slice(0, cachedThrough));
          const added = promptTokens(input.slice(cachedThrough, sent));
          usage.addHalted({
            fresh: added + (cachedThrough === 0 ? frame : 0),
            cached: earlier + (cachedThrough === 0 ? 0 : frame),
            output: tokensIn(streamed.length + thought),
          });
          const said = streamed.trim();
          // Only the words, as an assistant message of their own: the round's
          // reasoning and any call it had begun never arrived as items, and an
          // item cut off part-way is not something to echo back.
          if (said.length > 0) input.push({ role: 'assistant', content: said });
          return { said, calls: [], stop: 'halted' };
        }
        if (signal.aborted) {
          throw new AiUnavailableError(
            'aborted',
            `${label} stopped answering after ${timeoutMs / 1000}s`,
          );
        }
        throw error;
      }

      usage.add(body.usage);
      cachedThrough = sent;
      const output = body.output ?? [];

      const refusal = refusalIn(output);
      const said = output
        .filter((item) => item.type === 'message')
        .flatMap((item) => item.content ?? [])
        .filter((part) => part.type === 'output_text')
        .map((part) => part.text)
        .filter((text): text is string => typeof text === 'string')
        .join('\n')
        .trim();

      /**
       * **A reply cut off by the output ceiling is an answer, and only its
       * words go onto the history** — `anthropic-transport.ts`'s rule, for its
       * reason: a function call in it may have been cut off half way through
       * its arguments, which can still parse as a smaller valid object — a
       * command to a device with half its argument missing — so no call from a
       * cut-off reply is ever run, and none goes onto the history to be
       * answered. Its reasoning stays off it too, since a reasoning item
       * without the item it led to is refused on the next request.
       * `streamResponse` has already said that the model ran out of room. A
       * refusal is still a refusal, cut off or not.
       */
      if (refusal === null && body.incomplete_details?.reason === 'max_output_tokens') {
        if (said.length > 0) input.push({ role: 'assistant', content: said });
        return { said, calls: [], stop: 'end' };
      }

      // Verbatim, reasoning items included: without them the model loses its
      // own chain of thought across the tool call it just made.
      input.push(...output);

      const calls: ChatToolCall[] = output
        .filter((item) => item.type === 'function_call')
        .map((item) => ({
          id: item.call_id ?? '',
          name: item.name ?? '',
          input: parseArguments(item.arguments),
        }))
        .filter((call) => call.id.length > 0 && call.name.length > 0);

      // See the same note in `anthropic-transport.ts`: prose from a round that
      // then calls a tool is not the answer, and only the transport has `said`
      // and `calls` in hand at once.
      if (said.length > 0 && calls.length > 0) context?.onSaid?.(said);

      if (refusal !== null) {
        // OpenAI reports no category, so this always takes the generic
        // sentence — which is the honest outcome rather than a gap, and is
        // exactly why `refusalSentence` treats an absent category as valid.
        return { said, calls, stop: 'refusal', refusal: refusal || refusalSentence(null) };
      }
      return { said, calls, stop: calls.length > 0 ? 'tools' : 'end' };
    },

    costUsd() {
      return usage.costUsd();
    },
  };
}

/**
 * One streamed round, reassembled into the response body the caller reads.
 *
 * The deltas are the live experience and `response.completed` is the record:
 * both are needed, which is why this streams *and* returns a whole body. A
 * stream that ends on `response.failed` is not a normal answer to continue
 * from, so it throws rather than being read as prose — and so is an
 * `response.incomplete` for any reason **but** the output ceiling, which is
 * read as an answer that was cut short. See the case below for why that one is
 * not a failure.
 */
async function streamResponse(request: {
  secret: string;
  modelId: string;
  systemPrompt: string;
  input: unknown[];
  tools: unknown[];
  effort: string;
  signal: AbortSignal;
  /** Named in the one line a cut-short reply writes, so it reads about this
   *  agent rather than about "the transport". */
  label: string;
  log: Logger;
  onDelta: ((delta: string) => void) | undefined;
  onThinking: ((delta: string) => void) | undefined;
  /** The tools whose arguments somebody watches being written, and who watches. */
  watched: ReadonlySet<string>;
  onWriting: ((call: ChatWriting) => void) | undefined;
}): Promise<ResponseBody> {
  let response: Response;
  try {
    response = await fetch(RESPONSES_URL, {
      method: 'POST',
      headers: { authorization: `Bearer ${request.secret}`, 'content-type': 'application/json' },
      signal: request.signal,
      body: JSON.stringify({
        model: request.modelId,
        // The system prompt as the first `developer` item rather than as
        // top-level `instructions`: from GPT-6.2 on, `instructions` go after
        // `input` and are billed uncached on every round, so a prompt the
        // conversation never changes would be paid for in full each time. As
        // the first item it heads the prefix the API caches, on every model.
        input: [developerMessage(request.systemPrompt), ...request.input],
        tools: request.tools,
        stream: true,
        // Required for a stateless multi-turn reasoning run: without this the
        // API may omit the opaque reasoning content that must be replayed with
        // the next round.
        include: ['reasoning.encrypted_content'],
        // `summary: 'auto'` is what makes the thinking stream at all — this
        // vendor's spelling of `display: 'summarized'`, and the same reason:
        // the silence it fills is the longest part of every round.
        reasoning: { effort: request.effort, summary: 'auto' },
        max_output_tokens: MAX_OUTPUT_TOKENS,
        store: false,
      }),
    });
  } catch (error) {
    throw new AiUnavailableError(
      'network',
      `could not reach OpenAI: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  if (!response.ok) {
    const text = await response.text();
    const message = messageIn(text) ?? `OpenAI answered ${response.status}.`;
    // The classifier branches on HTTP status rather than on any vendor's error
    // vocabulary, which is exactly why it is structural.
    throw (
      classifyApiError({ status: response.status, headers: response.headers, message, code: errorCodeIn(text) }) ??
      new Error(message)
    );
  }
  if (!response.body) throw new Error('OpenAI answered with no body to stream');

  let completed: ResponseBody | null = null;
  let failure: string | null = null;
  /** The vendor's own code for `failure`, where it sent one (`insufficient_quota`). */
  let failureCode: string | undefined;
  /**
   * Which part of the reasoning summary the deltas are in.
   *
   * **A summary arrives as parts, and the deltas do not say where one ends.**
   * Each part opens on a heading of its own — `**Checking the lights**` — so
   * two parts joined as they arrive ran the second heading straight onto the
   * last sentence of the first ("…in the living room.**Checking the lights**"),
   * and no amount of care downstream can tell where the join was. A blank line
   * between parts is what the vendor's own rendering puts there, and it is what
   * lets an app start each heading on a line of its own.
   */
  let summaryPart: string | undefined;
  /** Calls to watched tools as they are written, by the item they are. */
  const writing = new Map<string, ChatWriting>();

  for await (const event of serverSentEvents(response.body)) {
    switch (event.type) {
      case 'response.output_text.delta': {
        const delta = event.data['delta'];
        if (typeof delta === 'string') request.onDelta?.(delta);
        break;
      }
      case 'response.reasoning_summary_text.delta': {
        const delta = event.data['delta'];
        if (typeof delta !== 'string') break;
        const part = `${String(event.data['item_id'])}#${String(event.data['summary_index'])}`;
        if (summaryPart !== undefined && part !== summaryPart) request.onThinking?.('\n\n');
        summaryPart = part;
        request.onThinking?.(delta);
        break;
      }
      case 'response.output_item.added': {
        const item = event.data['item'] as (ResponseItem & { id?: string }) | undefined;
        if (item?.type === 'function_call' && request.watched.has(item.name ?? '')) {
          writing.set(String(item.id), { callId: String(item.call_id), tool: String(item.name), input: '' });
        }
        break;
      }
      case 'response.function_call_arguments.delta': {
        const call = writing.get(String(event.data['item_id']));
        const delta = event.data['delta'];
        if (call === undefined || typeof delta !== 'string') break;
        call.input += delta;
        request.onWriting?.({ ...call });
        break;
      }
      case 'response.completed': {
        const body = event.data['response'];
        if (typeof body === 'object' && body !== null) completed = body as ResponseBody;
        break;
      }
      case 'response.incomplete': {
        const body = event.data['response'] as ResponseBody | undefined;
        const reason = body?.incomplete_details?.reason;
        /**
         * **Running out of room is an answer, not a failure**, and the other
         * vendor has always said so: Anthropic's `max_tokens` stop reason
         * falls through `stopOf` to `end`, so a long reply arrives truncated
         * and the person reads what there was. Throwing here made the same
         * conversation behave differently on one provider — and worse than
         * merely differently, since the deltas have *already* been streamed to
         * the page: the answer was on screen and then replaced by an error
         * about it.
         *
         * So a response cut short by the output ceiling is read exactly as a
         * completed one — the body carries the output and the usage either way
         * — and every other incomplete reason (a content filter, say) is still
         * a failure, because there the output is not an answer at all.
         */
        if (reason === 'max_output_tokens' && body !== undefined) {
          request.log.warn(`${request.label}: the model ran out of room, so its reply is cut short`);
          completed = body;
          break;
        }
        failure = body?.error?.message ?? reason ?? 'incomplete';
        failureCode = body?.error?.code;
        break;
      }
      case 'response.failed': {
        const body = event.data['response'] as ResponseBody | undefined;
        failure = body?.error?.message ?? body?.incomplete_details?.reason ?? 'failed';
        failureCode = body?.error?.code;
        break;
      }
      case 'error': {
        const message = event.data['message'];
        const code = event.data['code'];
        failure = typeof message === 'string' ? message : 'the stream reported an error';
        failureCode = typeof code === 'string' ? code : undefined;
        break;
      }
      default:
        break;
    }
  }

  /**
   * **A failure inside the stream is classified like one before it.** The
   * request answered 200, so the status that `classifyApiError` reads is gone,
   * and an account out of credit arrived here as a plain error — which a
   * failure note can only relay: "GPT-6.1 Terra couldn’t answer: OpenAI
   * response You have no credits remaining. Add credits to continue using the
   * API at https://platform.openai.com/settings/…", where the same refusal
   * before the stream reads "this home’s OpenAI account is out of credit." The
   * vendor's code rides along to the classifier (`insufficient_quota` says it
   * plainly) and stays out of the message.
   */
  if (failure !== null) {
    const said = failureCode !== undefined ? `${failureCode}: ${failure}` : failure;
    throw classifyAgentFailure(said) ?? new Error(`OpenAI response ${failure}`);
  }
  if (completed === null) throw new Error('OpenAI stream ended without completing the response');
  return completed;
}

/**
 * Server-sent events, as the Responses stream sends them.
 *
 * Deliberately small: the `event:` line names the type and the `data:` line is
 * one JSON object, so nothing here needs to understand multi-line data or
 * retry hints. A frame whose data will not parse is skipped rather than
 * thrown — the completion event is what the caller needs, and one malformed
 * delta must not lose the answer behind it.
 */
async function* serverSentEvents(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<{ type: string; data: Record<string, unknown> }> {
  const decoder = new TextDecoder();
  let buffer = '';

  for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) {
    buffer += decoder.decode(chunk, { stream: true });
    let split = buffer.indexOf('\n\n');
    while (split !== -1) {
      const frame = buffer.slice(0, split);
      buffer = buffer.slice(split + 2);
      const parsed = parseFrame(frame);
      if (parsed) yield parsed;
      split = buffer.indexOf('\n\n');
    }
  }
  const last = parseFrame(buffer);
  if (last) yield last;
}

function parseFrame(frame: string): { type: string; data: Record<string, unknown> } | null {
  let type = '';
  const data: string[] = [];
  for (const line of frame.split('\n')) {
    if (line.startsWith('event:')) type = line.slice(6).trim();
    else if (line.startsWith('data:')) data.push(line.slice(5).trim());
  }
  if (type.length === 0 || data.length === 0) return null;
  try {
    const parsed: unknown = JSON.parse(data.join('\n'));
    if (typeof parsed !== 'object' || parsed === null) return null;
    return { type, data: parsed as Record<string, unknown> };
  } catch {
    return null;
  }
}

function refusalIn(output: ResponseItem[]): string | null {
  for (const item of output) {
    for (const part of item.content ?? []) {
      if (part.type === 'refusal' && typeof part.refusal === 'string') return part.refusal;
    }
  }
  return null;
}

/**
 * Tool arguments arrive as a JSON *string*. Unparseable is not a crash — it is
 * a call each agent's own schema refuses and the model is asked to fix, which
 * is the same path a structurally wrong input takes.
 */
function parseArguments(raw: string | undefined): unknown {
  if (typeof raw !== 'string') return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/** OpenAI's own sentence, which is always better than one written here. */
function messageIn(body: string): string | null {
  try {
    const parsed = JSON.parse(body) as { error?: { message?: unknown } };
    const message = parsed.error?.message;
    return typeof message === 'string' && message.length > 0 ? message.slice(0, 400) : null;
  } catch {
    return null;
  }
}
