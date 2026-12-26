import type { Logger } from '../logging.js';
import { AiUnavailableError, classifyApiError, errorCodeIn } from './errors.js';
import {
  AGENT_MAX_BUDGET_USD,
  AGENT_MAX_TURNS,
  AGENT_TIMEOUT_MS,
  EFFORT,
  MAX_NUDGES,
  MAX_OUTPUT_TOKENS,
  NUDGE_TEXT,
  SUBMIT_MAPPING_DESCRIPTION,
  agentStep,
  evaluateSubmission,
  submitMappingSchema,
  type AgentAuth,
  type AgentRunContext,
  type AgentRunStats,
  type MappingProvider,
  type SubmitCapture,
  describeThrown,
  exchangePart,
  record,
  type ExchangePart,
} from './agent-core.js';
import { budgetScale, defaultModelFor, estimateCostUsd, isSupportedModel, supportedModelIds } from './models.js';
import { FETCHABLE_HOSTS, fetchDocumentationPage } from './page-fetch.js';
import { developerMessage } from './openai-wire.js';

/**
 * The mapping agent on OpenAI's Responses API — the same run as `agent.ts`,
 * against the other vendor.
 *
 * **Why plain `fetch` and no SDK.** The hub ships `dist/` plus its production
 * `node_modules` to a Raspberry Pi, and everything this loop needs is one JSON
 * POST with an array of items coming back. The Anthropic SDK earns its keep by
 * typing forty turns of content blocks; a second SDK for a second provider
 * would be a second dependency subtree on a board with 415 MB of RAM, and
 * every vulnerable package this repo has ever shipped arrived transitively.
 *
 * **Hosted search, and a fetch the hub performs itself.** Anthropic's
 * `web_fetch` runs server-side and will only fetch URLs already in the
 * conversation, which is what lets `prompts.ts` name the device's likely
 * zigbee2mqtt.io page and have the model read it directly. OpenAI's hosted
 * tool set has no equivalent, and reading that page rather than search
 * snippets is the difference between settling a unit and guessing one — on a
 * mapping cached against a device model for ever. So this provider gets
 * `fetch_page`, which the hub executes against a **two-host allowlist**
 * (`page-fetch.ts`), and `docs/ai-adaptation.md`'s Privacy section narrows
 * from "the hub opens no third-party connection" to "…except, during a run on
 * this provider, zigbee2mqtt.io and raw.githubusercontent.com". The allowlist
 * is the whole of why that is acceptable: the URL comes from model output and
 * the hub sits inside somebody's home network.
 *
 * **Stateless.** `store: false`, so OpenAI keeps no copy of the conversation;
 * reasoning items then come back carrying `encrypted_content` and are echoed
 * verbatim on the next turn, which is what keeps the model's own chain of
 * thought across a tool call without anything being retained server-side.
 */

const RESPONSES_URL = 'https://api.openai.com/v1/responses';

/**
 * OpenAI's web search has no per-run use limit of its own, so what bounds the
 * research here is the turn cap and the cost cap — the same two that bound
 * everything else about a run.
 */
interface ResponsesUsage {
  input_tokens?: number;
  output_tokens?: number;
  input_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number };
}

/**
 * Items are echoed back verbatim, so the loop deliberately understands as
 * little of them as it can: enough to spot a tool call, a refusal and a search,
 * and nothing more. An item type this build has never heard of travels through
 * untouched rather than being dropped, which is what stops a new kind of
 * reasoning block breaking the conversation.
 */
interface ResponseItem {
  type: string;
  call_id?: string;
  name?: string;
  arguments?: string;
  action?: { type?: string; query?: string; queries?: unknown[] };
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
 * Running total across every turn of one run, priced turn by turn because a
 * prompt past 272K tokens is billed at dearer rates for the whole of that one
 * request (`ModelPricing.longPrompt`).
 */
class RunUsage {
  private spent = 0;

  constructor(private readonly model: string) {}

  add(usage: ResponsesUsage | undefined, searches: number): void {
    if (!usage) {
      this.spent += estimateCostUsd(this.model, { webSearchRequests: searches });
      return;
    }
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
      webSearchRequests: searches,
    });
  }

  costUsd(): number {
    return this.spent;
  }
}

export function createOpenAiMappingAgent(
  auth: AgentAuth,
  model: string | null,
  log: Logger,
): MappingProvider {
  const modelId = model ?? defaultModelFor('openai');

  return {
    async generate(systemPrompt, userPrompt, run) {
      if (!isSupportedModel(modelId, 'openai')) {
        // Defensive: the settings route refuses these, so reaching here means
        // a hand-edited database. Not an availability failure — no backoff.
        throw new Error(
          `model "${modelId}" cannot run the mapping agent (supported: ${supportedModelIds('openai').join(', ')})`,
        );
      }

      const controller = new AbortController();
      const watchdog = setTimeout(() => controller.abort(), AGENT_TIMEOUT_MS);
      watchdog.unref();

      const capture: SubmitCapture = { submitted: null };
      const usage = new RunUsage(modelId);
      // The cap in this run's own dollars — see `budgetScale`.
      const budgetUsd = AGENT_MAX_BUDGET_USD * budgetScale(modelId);
      const startedAt = Date.now();
      const input: unknown[] = [{ role: 'user', content: userPrompt }];
      // See `AgentExchange`: a turn records what it added, never the whole
      // conversation again.
      let recordedUpTo = 0;

      let turns = 0;
      let nudges = 0;
      let accepted = false;
      let ranOutOf: 'turns' | 'budget' | null = null;

      try {
        for (turns = 1; turns <= AGENT_MAX_TURNS; turns++) {
          if (usage.costUsd() >= budgetUsd) {
            ranOutOf = 'budget';
            break;
          }

          // Built before the request and only when somebody is recording;
          // `recordedUpTo` advances here rather than after the call, so a
          // round that throws still leaves the next one recording a delta.
          // Sliced, never walked: turning these into parts is work, and it
          // belongs inside `record`'s guard.
          const added = run?.onExchange ? input.slice(recordedUpTo) : [];
          const firstRound = turns === 1;
          recordedUpTo = input.length;
          const body = await askOpenAi(auth.secret, modelId, systemPrompt, input, controller.signal, {
            run,
            seq: turns,
            modelId,
            sent: () => sentParts(firstRound, modelId, systemPrompt, added),
          });
          if (body.status === 'incomplete' && body.incomplete_details?.reason === 'max_output_tokens') {
            throw new Error(`mapping agent turn hit max_output_tokens (${MAX_OUTPUT_TOKENS}) before answering`);
          }
          // A synchronous Responses request is final only when it completed.
          // Treating a failed, cancelled, or otherwise incomplete response as
          // prose would send pointless nudges (and spend two more turns).
          if (body.status !== 'completed') throw responseNotCompleted(body);

          const output = body.output ?? [];
          usage.add(body.usage, output.filter((item) => item.type === 'web_search_call').length);
          reportResearch(output, run);
          // Verbatim, reasoning items included: without them the model loses its
          // own chain of thought across the tool call it just made.
          input.push(...output);

          const refusal = refusalIn(output);
          if (refusal) throw new Error(`mapping agent run was refused by the model: ${refusal}`);

          const calls = output.filter((item) => item.type === 'function_call');
          if (calls.length === 0) {
            // Answered in prose. Worth one or two reminders — the run has
            // already paid for the research — but not the whole turn budget.
            if (nudges >= MAX_NUDGES) break;
            nudges += 1;
            run?.onStep?.(agentStep('note', 'Answered in prose — asked again for a mapping.'));
            input.push({ role: 'user', content: NUDGE_TEXT });
            continue;
          }

          for (const call of calls) {
            if (call.name === 'fetch_page') {
              const asked = parseArguments(call.arguments) as { url?: unknown };
              const target = typeof asked.url === 'string' ? asked.url : '';
              const page = await fetchDocumentationPage(target, { signal: controller.signal });
              run?.onStep?.(
                agentStep(
                  'fetch',
                  page.ok ? `Read ${page.url ?? target}` : `Could not read ${target || '(no url)'}`,
                  page.ok ? undefined : page.text,
                ),
              );
              input.push({
                type: 'function_call_output',
                call_id: call.call_id,
                output: page.truncated ? `${page.text}\n\n[cut here — the page continues]` : page.text,
              });
              continue;
            }
            if (call.name !== 'submit_mapping') {
              input.push({
                type: 'function_call_output',
                call_id: call.call_id,
                output: `Unknown tool "${call.name ?? '(unnamed)'}".`,
              });
              continue;
            }
            const outcome = evaluateSubmission(parseArguments(call.arguments), capture);
            log.debug({ accepted: outcome.accepted }, 'mapping agent submitted a descriptor');
            run?.onStep?.(
              agentStep(
                'submit',
                outcome.accepted ? 'Submitted a mapping — accepted.' : 'Submitted a mapping — rejected.',
                outcome.accepted ? undefined : outcome.text,
              ),
            );
            input.push({ type: 'function_call_output', call_id: call.call_id, output: outcome.text });
            if (outcome.accepted) accepted = true;
          }

          if (accepted) break;
        }
        if (!accepted && ranOutOf === null && turns > AGENT_MAX_TURNS) ranOutOf = 'turns';
      } finally {
        clearTimeout(watchdog);
      }

      const stats: AgentRunStats = {
        costUsd: usage.costUsd(),
        numTurns: Math.min(turns, AGENT_MAX_TURNS),
        durationMs: Date.now() - startedAt,
      };
      run?.onStats?.(stats);
      log.info(
        { costUsd: Number(stats.costUsd.toFixed(4)), numTurns: stats.numTurns, accepted },
        'Mapping agent run finished (OpenAI)',
      );

      // Whatever was submitted last is the run's answer: a valid descriptor is
      // used, an invalid one flows through the mapper's validation and is
      // cached as `rejected` — the same contract the Anthropic loop has.
      if (capture.panel !== undefined) run?.onPanelAdvice?.(capture.panel);
      if (capture.submitted !== null) return capture.submitted;

      if (ranOutOf === 'budget') {
        throw new Error(
          `mapping agent hit its $${budgetUsd} cost cap after ${stats.numTurns} turn(s) without submitting`,
        );
      }
      if (ranOutOf === 'turns') {
        throw new Error(`mapping agent used all ${AGENT_MAX_TURNS} turns without submitting`);
      }
      throw new Error('mapping agent finished without calling submit_mapping');
    },
  };
}

/** One request/response round. Separated so the loop above reads as a loop. */
async function askOpenAi(
  apiKey: string,
  modelId: string,
  systemPrompt: string,
  input: unknown[],
  signal: AbortSignal,
  /** Where this round is written down, when anybody asked for it. */
  recording: {
    run: AgentRunContext | undefined;
    seq: number;
    modelId: string;
    /** Deferred, so the walk happens inside `record`'s guard. */
    sent: () => ExchangePart[];
  },
): Promise<ResponseBody> {
  const roundStartedAt = Date.now();
  const write = (
    received: () => ExchangePart[],
    ok: boolean,
    status?: number,
    body?: ResponseBody,
  ) =>
    record(recording.run, () => ({
      seq: recording.seq,
      startedAt: roundStartedAt,
      provider: 'openai',
      modelId: recording.modelId,
      ok,
      sent: recording.sent(),
      received: received(),
      ...(status !== undefined ? { status } : {}),
      ...(body?.usage?.input_tokens !== undefined ? { inputTokens: body.usage.input_tokens } : {}),
      ...(body?.usage?.output_tokens !== undefined ? { outputTokens: body.usage.output_tokens } : {}),
    }));
  let response: Response;
  try {
    response = await fetch(RESPONSES_URL, {
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      signal,
      body: JSON.stringify({
        model: modelId,
        // First in `input`, never as `instructions`, which GPT-6.2 sends after
        // the conversation and bills uncached every turn (`developerMessage`).
        input: [developerMessage(systemPrompt), ...input],
        // Required for a stateless multi-turn reasoning run: without this the
        // API may omit the opaque reasoning content that must be replayed with
        // the next turn.
        include: ['reasoning.encrypted_content'],
        tools: [
          { type: 'web_search' },
          {
            // The hub's own fetch, and the *only* thing in this repository
            // that opens a connection to a site that is not the provider's
            // API. It exists because OpenAI has no hosted fetch to match
            // Anthropic's, which left this provider reading search snippets
            // at the one point in a run where a wrong unit gets cached
            // against a device model for ever. `page-fetch.ts` carries the
            // guards, the allowlist and what the promise in
            // `docs/ai-adaptation.md` now says.
            type: 'function',
            name: 'fetch_page',
            description:
              'Read a device documentation page as text. Restricted to ' +
              `${FETCHABLE_HOSTS.join(' and ')} — the hub fetches these itself, so nothing else is reachable. ` +
              'Use it on the zigbee2mqtt.io page your task message names, and on the ' +
              'zigbee-herdsman-converters source when a page leaves a unit or an enum unsettled. Everything ' +
              'else is web_search.',
            parameters: {
              type: 'object',
              properties: {
                url: { type: 'string', description: 'The https URL to read.' },
              },
              required: ['url'],
              additionalProperties: false,
            },
            strict: false,
          },
          {
            type: 'function',
            name: 'submit_mapping',
            description: SUBMIT_MAPPING_DESCRIPTION,
            parameters: submitMappingSchema(),
            // See `submitMappingSchema` — the descriptor's semantic rules are
            // what the resubmit loop is for, and strict mode rejects the
            // numeric and string constraints this schema uses.
            strict: false,
          },
        ],
        reasoning: { effort: EFFORT },
        max_output_tokens: MAX_OUTPUT_TOKENS,
        // Do not create retrievable Responses application state. The encrypted
        // reasoning needed for a stateless continuation is requested above and
        // replayed by the loop.
        store: false,
      }),
    });
  } catch (error) {
    write(() => describeThrown(error), false);
    if (signal.aborted) {
      throw new AiUnavailableError('aborted', `mapping agent timed out after ${AGENT_TIMEOUT_MS / 1000}s`);
    }
    throw new AiUnavailableError(
      'network',
      `could not reach OpenAI: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const text = await response.text();
  if (!response.ok) {
    // The body verbatim, because a refusal is exactly the thing somebody
    // turned recording on to read.
    write(() => [exchangePart('error', `Refused with ${response.status}`, text)], false, response.status);
    const message = messageIn(text) ?? `OpenAI answered ${response.status}.`;
    // The classifier branches on HTTP status rather than on any vendor's error
    // vocabulary, which is exactly why it is structural.
    throw classifyApiError({ status: response.status, headers: response.headers, message, code: errorCodeIn(text) }) ??
      new Error(message);
  }
  try {
    const body = JSON.parse(text) as ResponseBody;
    write(() => receivedParts(body), true, response.status, body);
    return body;
  } catch {
    write(() => [exchangePart('error', 'Not JSON', text)], false, response.status);
    throw new Error('OpenAI answered with something that was not JSON');
  }
}

/**
 * The main data in what this turn added to the request — the Responses
 * equivalent of the Anthropic loop's `sentParts`, and the same rule: what is
 * *new*, plus the configuration once, plus tool names rather than the
 * 6.7 KB `submit_mapping` schema. Only ever called inside `record`'s guard.
 */
function sentParts(
  firstRound: boolean,
  modelId: string,
  systemPrompt: string,
  added: unknown[],
): ExchangePart[] {
  const parts: ExchangePart[] = [];
  if (firstRound) {
    parts.push(
      exchangePart(
        'config',
        `${modelId} · effort ${EFFORT} · max_output_tokens ${MAX_OUTPUT_TOKENS}`,
        'tools: web_search, fetch_page, submit_mapping',
      ),
      exchangePart('system', 'Instructions', systemPrompt),
    );
  }
  for (const item of added) {
    const entry = item as { type?: unknown; role?: unknown; content?: unknown; output?: unknown };
    if (entry.type === 'function_call_output') {
      parts.push(exchangePart('tool_result', 'Tool result', entry.output));
    } else if (typeof entry.role === 'string') {
      parts.push(exchangePart('message', entry.role, entry.content));
    } else if (entry.type === 'reasoning') {
      // Replayed verbatim because a stateless continuation needs it, and it is
      // the model's own from the previous round — already in that round's
      // `received`. Named, not repeated.
      parts.push(exchangePart('reasoning', 'Reasoning replayed'));
    } else if (typeof entry.type === 'string') {
      parts.push(exchangePart(entry.type, entry.type));
    }
  }
  return parts;
}

/** The main data in a Responses reply: why it stopped, then one part per item. */
function receivedParts(body: ResponseBody): ExchangePart[] {
  const parts: ExchangePart[] = [
    exchangePart(
      'outcome',
      `Stopped: ${body.status ?? 'unknown'}${
        body.incomplete_details?.reason ? ` (${body.incomplete_details.reason})` : ''
      }`,
    ),
  ];
  for (const item of body.output ?? []) {
    switch (item.type) {
      case 'message':
        parts.push(
          exchangePart(
            'text',
            'Answered in prose',
            (item.content ?? [])
              .map((block) => block.text ?? block.refusal)
              .filter((text): text is string => typeof text === 'string')
              .join('\n') || undefined,
          ),
        );
        break;
      case 'function_call':
        parts.push(exchangePart('tool_use', `Called ${item.name ?? '(unnamed)'}`, item.arguments));
        break;
      case 'web_search_call': {
        const queries = Array.isArray(item.action?.queries)
          ? item.action.queries.filter((query): query is string => typeof query === 'string')
          : [];
        parts.push(
          exchangePart('research', 'Searched the web', queries.join(' · ') || item.action?.query),
        );
        break;
      }
      case 'reasoning':
        // The content is opaque and encrypted — its size is the only fact
        // about it, and even that is not worth a row.
        parts.push(exchangePart('reasoning', 'Reasoned'));
        break;
      default:
        parts.push(exchangePart(String(item.type), String(item.type)));
    }
  }
  return parts;
}

/**
 * Report the run's hosted research as steps.
 *
 * Search runs on OpenAI's infrastructure, so the only trace of it is a
 * `web_search_call` item in the reply. Reading the query out of it is what lets
 * the apps say *what was looked up* about a device rather than only that
 * "something was".
 */
function reportResearch(output: ResponseItem[], run: AgentRunContext | undefined): void {
  if (!run?.onStep) return;
  for (const item of output) {
    if (item.type !== 'web_search_call') continue;
    // Responses returns `action.queries` for searches. Keep `query` as a
    // fallback for historical responses so an upgrade does not erase a useful
    // activity detail from a run in flight.
    const queries = Array.isArray(item.action?.queries)
      ? item.action.queries.filter((query): query is string => typeof query === 'string')
      : [];
    const query = queries.join(' · ') || item.action?.query;
    run.onStep(
      typeof query === 'string'
        ? agentStep('search', 'Searched the web.', query)
        : agentStep('search', 'Searched the web.'),
    );
  }
}

/** A non-completed response is not a normal assistant answer to continue from. */
function responseNotCompleted(body: ResponseBody): Error {
  const detail = body.error?.message ?? body.incomplete_details?.reason;
  const status = body.status ?? 'without a final status';
  return new Error(`OpenAI response ${status}${detail ? `: ${detail}` : ''}`);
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
 * a submission the validator refuses and the model is asked to fix, which is
 * the same path a structurally wrong descriptor takes.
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
