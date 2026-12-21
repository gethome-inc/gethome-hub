import { afterEach, describe, expect, it } from 'vitest';
import type Anthropic from '@anthropic-ai/sdk';
import {
  FALLBACK_BETA,
  callsIn,
  echoed,
  fallbackFields,
  fellBack,
  forgetRefusedFallbacks,
  handOvers,
  replyCostUsd,
  saidIn,
  withFallbacks,
} from '../src/ai/anthropic-fallback.js';
import { AGENT_MODELS, PROVIDER_MODELS, estimateCostUsd } from '../src/ai/models.js';

/**
 * A request a Claude declines is asked again of another Claude in the same
 * call, and a reply answered that way is read differently in four ways — its
 * history, its words, its calls and its price.
 *
 * The case pinned hardest is the one with no hand-over in it, because that is
 * every reply but a rare one: opting in must not move a byte of an ordinary
 * conversation, nor a cent of what it costs.
 */

type Block = Anthropic.Beta.BetaContentBlock;
const blocks = (...content: unknown[]) => content as Block[];

const handOver = (from: string, to: string) => ({
  type: 'fallback',
  from: { model: from },
  to: { model: to },
  trigger: { type: 'refusal', category: 'cyber' },
});

const usage = (overrides: Record<string, unknown> = {}) =>
  ({
    input_tokens: 1_000,
    output_tokens: 200,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
    iterations: null,
    ...overrides,
  }) as unknown as Anthropic.Beta.BetaUsage;

const iteration = (type: 'message' | 'fallback_message', model: string | null, input: number, output: number) => ({
  type,
  model,
  input_tokens: input,
  output_tokens: output,
  cache_read_input_tokens: 0,
  cache_creation_input_tokens: 0,
  cache_creation: null,
});

describe('who is asked to fall back', () => {
  it('opts every Claude a home can run in, under the default form’s own beta', () => {
    const claudes = [
      ...AGENT_MODELS.anthropic.choices.map((choice) => choice.id),
      ...PROVIDER_MODELS.anthropic.choices.map((choice) => choice.id),
    ].filter((id) => !id.startsWith('claude-haiku-'));
    expect(claudes.length).toBeGreaterThan(0);
    for (const id of claudes) {
      expect(fallbackFields(id)).toEqual({ betas: [FALLBACK_BETA], fallbacks: 'default' });
    }
    // The array form is gated by a different date, and pairing either with the
    // other form is a 400.
    expect(FALLBACK_BETA).toBe('server-side-fallback-2026-07-01');
  });

  it('sends Haiku nothing, since it has no fallback and a list is a 400', () => {
    expect(fallbackFields('claude-haiku-5-5')).toEqual({});
  });
});

describe('a reply nothing fell back on', () => {
  const content = blocks(
    { type: 'thinking', thinking: 'The hall light.', signature: 'sig' },
    { type: 'text', text: 'I’ll switch it off.' },
    { type: 'tool_use', id: 'toolu_1', name: 'control_device', input: {} },
    { type: 'text', text: 'Done.' },
  );

  it('goes back verbatim, reasoning included', () => {
    expect(echoed(content)).toEqual(content);
  });

  it('says what it always said, and runs every call', () => {
    expect(saidIn(content)).toBe('I’ll switch it off.\nDone.');
    expect(callsIn(content).map((call) => call.id)).toEqual(['toolu_1']);
    expect(handOvers(content)).toEqual([]);
  });

  it('costs exactly what it always cost', () => {
    const spent = usage({ cache_read_input_tokens: 4_000, server_tool_use: { web_search_requests: 2 } });
    expect(fellBack(spent)).toBe(false);
    expect(replyCostUsd('claude-opus-5-6', spent)).toBe(
      estimateCostUsd('claude-opus-5-6', {
        input_tokens: 1_000,
        output_tokens: 200,
        cache_read_input_tokens: 4_000,
        cache_creation_input_tokens: 0,
        webSearchRequests: 2,
      }),
    );
    // One ordinary attempt listed is still no hand-over.
    expect(
      replyCostUsd('claude-opus-5-6', usage({ iterations: [iteration('message', 'claude-opus-5-6', 1_000, 200)] })),
    ).toBe(estimateCostUsd('claude-opus-5-6', { input_tokens: 1_000, output_tokens: 200 }));
    expect(replyCostUsd('claude-opus-5-6', undefined)).toBe(0);
  });
});

describe('a reply another Claude finished', () => {
  /** A decline part way through: what the first model had begun, the
   *  hand-over, and the answering model's own blocks. */
  const content = blocks(
    { type: 'thinking', thinking: 'Weighing the lock.', signature: 'sig-a' },
    { type: 'redacted_thinking', data: 'opaque' },
    { type: 'server_tool_use', id: 'srv_paired', name: 'web_search', input: { query: 'lock pairing' } },
    { type: 'web_search_tool_result', tool_use_id: 'srv_paired', content: [] },
    { type: 'server_tool_use', id: 'srv_alone', name: 'web_fetch', input: { url: 'https://example.com' } },
    { type: 'text', text: 'The front door lock is' },
    { type: 'tool_use', id: 'toolu_declined', name: 'control_device', input: { deviceId: 'door' } },
    { type: 'something_new', detail: 'a block this build has never met' },
    handOver('claude-opus-5-6', 'claude-opus-4-8'),
    { type: 'thinking', thinking: 'Carrying on.', signature: 'sig-b' },
    { type: 'text', text: ' locked, so nothing needs doing.' },
    { type: 'tool_use', id: 'toolu_answering', name: 'get_device', input: { deviceId: 'door' } },
  );

  it('goes back without what the declined model had begun, and with the rest as it came', () => {
    expect(echoed(content)).toEqual([
      // A search that has its result stays; one left without its result goes.
      content[2],
      content[3],
      // Words stay, and the hand-over stays where it was.
      content[5],
      content[8],
      // Everything after the boundary is the answering model's own.
      content[9],
      content[10],
      content[11],
    ]);
  });

  it('continues the declined model’s sentence rather than starting a new line', () => {
    expect(saidIn(content)).toBe('The front door lock is locked, so nothing needs doing.');
  });

  it('runs only the answering model’s calls', () => {
    expect(callsIn(content).map((call) => call.id)).toEqual(['toolu_answering']);
  });

  it('names who handed over to whom, in the hub’s own words for them', () => {
    expect(handOvers(content)).toEqual([{ from: 'Opus 5.6', to: 'Opus 4.8' }]);
  });

  it('sends back the code execution a search ran in, and nothing a call left unfinished', () => {
    const content = blocks(
      { type: 'text', text: '  ' },
      { type: 'server_tool_use', id: 'srv_code', name: 'code_execution', input: { code: 'search()' } },
      {
        type: 'server_tool_use',
        id: 'srv_search',
        name: 'web_search',
        input: { query: 'lock' },
        caller: { type: 'code_execution_20260120', tool_id: 'srv_code' },
      },
      { type: 'web_search_tool_result', tool_use_id: 'srv_search', content: [] },
      { type: 'code_execution_tool_result', tool_use_id: 'srv_code', content: { type: 'code_execution_result' } },
      { type: 'server_tool_use', id: 'srv_open', name: 'code_execution', input: { code: 'more()' } },
      {
        type: 'server_tool_use',
        id: 'srv_orphan',
        name: 'web_search',
        input: { query: 'alarm' },
        caller: { type: 'code_execution_20260120', tool_id: 'srv_open' },
      },
      { type: 'web_search_tool_result', tool_use_id: 'srv_orphan', content: [] },
      { type: 'text', text: 'Checking' },
      handOver('claude-opus-5-6', 'claude-opus-4-8'),
      { type: 'text', text: ' it is locked.' },
    );
    expect(echoed(content)).toEqual([
      // A code execution and the search it ran, each with its result.
      content[1],
      content[2],
      content[3],
      content[4],
      // Words, but never an empty block, which the API refuses.
      content[8],
      content[9],
      content[10],
    ]);
  });

  /**
   * A model that calls a hosted tool beside one of ours is stopped for ours
   * first, so the hosted tool's result opens the reply after. Its call is
   * already on the history, and dropping the result here would leave that call
   * unanswered in every request the conversation makes from then on.
   */
  it('keeps the answer to a server call the reply before it made', () => {
    const content = blocks(
      { type: 'web_search_tool_result', tool_use_id: 'srv_earlier', content: [] },
      {
        type: 'server_tool_use',
        id: 'srv_nested',
        name: 'web_search',
        input: { query: 'lock' },
        caller: { type: 'code_execution_20260120', tool_id: 'srv_earlier_code' },
      },
      { type: 'web_search_tool_result', tool_use_id: 'srv_nested', content: [] },
      { type: 'code_execution_tool_result', tool_use_id: 'srv_earlier_code', content: { type: 'code_execution_result' } },
      { type: 'thinking', thinking: 'Weighing the lock.', signature: 'sig-a' },
      { type: 'server_tool_use', id: 'srv_alone', name: 'web_search', input: { query: 'alarm' } },
      handOver('claude-opus-5-6', 'claude-opus-4-8'),
      { type: 'text', text: 'It is locked.' },
    );
    expect(echoed(content)).toEqual([content[0], content[1], content[2], content[3], content[6], content[7]]);
  });

  it('keeps an earlier hand-over in place and cuts at the last one', () => {
    const twice = blocks(
      { type: 'text', text: 'One' },
      handOver('claude-fable-5-1', 'claude-opus-5'),
      { type: 'thinking', thinking: 'Opus 5 began.', signature: 'sig' },
      { type: 'text', text: ', two' },
      handOver('claude-opus-5', 'claude-opus-4-8'),
      { type: 'text', text: ', three.' },
    );
    expect(echoed(twice)).toEqual([twice[0], twice[1], twice[3], twice[4], twice[5]]);
    expect(saidIn(twice)).toBe('One, two, three.');
    expect(handOvers(twice)).toEqual([
      { from: 'Fable 5.1', to: 'Opus 5' },
      { from: 'Opus 5', to: 'Opus 4.8' },
    ]);
  });

  it('is priced per attempt, each at its own model’s rates', () => {
    const spent = usage({
      input_tokens: 1_100,
      output_tokens: 300,
      server_tool_use: { web_search_requests: 1 },
      iterations: [
        iteration('message', 'claude-opus-5-6', 1_000, 40),
        iteration('fallback_message', 'claude-opus-4-8', 1_100, 300),
      ],
    });
    expect(fellBack(spent)).toBe(true);
    expect(replyCostUsd('claude-opus-5-6', spent)).toBeCloseTo(
      estimateCostUsd('claude-opus-5-6', { input_tokens: 1_000, output_tokens: 40 }) +
        estimateCostUsd('claude-opus-4-8', { input_tokens: 1_100, output_tokens: 300 }) +
        estimateCostUsd('claude-opus-5-6', { webSearchRequests: 1 }),
      12,
    );
  });

  it('prices an attempt that does not say which model ran it as the one asked for', () => {
    const spent = usage({
      iterations: [
        iteration('message', null, 1_000, 40),
        iteration('fallback_message', 'claude-opus-4-8', 1_100, 300),
      ],
    });
    expect(replyCostUsd('claude-fable-5-1', spent)).toBeCloseTo(
      estimateCostUsd('claude-fable-5-1', { input_tokens: 1_000, output_tokens: 40 }) +
        estimateCostUsd('claude-opus-4-8', { input_tokens: 1_100, output_tokens: 300 }),
      12,
    );
  });
});

/**
 * The beta has been renamed twice, and a hub is a board somebody updates when
 * they think to. A request the API refuses *because of the field* is sent
 * again without it, and the field is not sent again — so a retired beta costs
 * a home its fallback and never its assistant. Any other refusal reaches the
 * caller exactly as it came.
 */
describe('a hub that outlives the beta', () => {
  afterEach(() => forgetRefusedFallbacks());

  const refused = (message: string) =>
    Object.assign(new Error(`400 {"type":"error","error":{"type":"invalid_request_error","message":"${message}"}}`), {
      status: 400,
    });

  it('sends the request again without the field, and stops sending it', async () => {
    const sent: object[] = [];
    const answer = await withFallbacks('claude-opus-5-6', async (fields) => {
      sent.push(fields);
      if ('fallbacks' in fields) {
        throw refused('Unexpected value(s) `server-side-fallback-2026-07-01` for the `anthropic-beta` header.');
      }
      return 'answered';
    });
    expect(answer).toBe('answered');
    expect(sent).toEqual([{ betas: [FALLBACK_BETA], fallbacks: 'default' }, {}]);

    // The next request goes without it from the start.
    expect(fallbackFields('claude-opus-5-6')).toEqual({});
    const next: object[] = [];
    await withFallbacks('claude-opus-5-6', async (fields) => {
      next.push(fields);
      return 'answered';
    });
    expect(next).toEqual([{}]);
  });

  it('reads a parameter the API no longer takes the same way', async () => {
    let calls = 0;
    await withFallbacks('claude-sonnet-5-6', async (fields) => {
      calls += 1;
      if ('fallbacks' in fields) throw refused('fallbacks: Extra inputs are not permitted');
      return 'answered';
    });
    expect(calls).toBe(2);
  });

  it('switches nothing off for a refusal about a fallback block a conversation carries', async () => {
    // Singular, under `messages`: one conversation's problem, which its note
    // answers by opening it fresh — never a reason to stop asking for every
    // request the hub makes.
    const block = refused('messages.3.content.1: unexpected `fallback` block for this request');
    let calls = 0;
    await expect(
      withFallbacks('claude-opus-5-6', async () => {
        calls += 1;
        throw block;
      }),
    ).rejects.toBe(block);
    expect(calls).toBe(1);
    expect(fallbackFields('claude-opus-5-6')).toEqual({ betas: [FALLBACK_BETA], fallbacks: 'default' });
  });

  it('switches it off only once the request without it was answered, and says so once', async () => {
    const warned: unknown[] = [];
    const log = { warn: (...args: unknown[]) => warned.push(args) };
    const retired = refused('Unexpected value(s) `server-side-fallback-2026-07-01` for the `anthropic-beta` header.');
    // The resend fails too: what it failed with reaches the caller, and the
    // fallback stays on, since the field was not what was wrong.
    const other = Object.assign(new Error('529 overloaded'), { status: 529 });
    await expect(
      withFallbacks(
        'claude-opus-5-6',
        async (fields) => {
          if ('fallbacks' in fields) throw retired;
          throw other;
        },
        log,
      ),
    ).rejects.toBe(other);
    expect(fallbackFields('claude-opus-5-6')).toEqual({ betas: [FALLBACK_BETA], fallbacks: 'default' });
    expect(warned).toHaveLength(0);

    // Answered without it: off, and the log hears it — once.
    for (let index = 0; index < 2; index += 1) {
      await withFallbacks(
        'claude-opus-5-6',
        async (fields) => {
          if ('fallbacks' in fields) throw retired;
          return 'answered';
        },
        log,
      );
    }
    expect(fallbackFields('claude-opus-5-6')).toEqual({});
    expect(warned).toHaveLength(1);
  });

  it('leaves every other refusal alone', async () => {
    const other = refused('messages: roles must alternate');
    let calls = 0;
    await expect(
      withFallbacks('claude-opus-5-6', async () => {
        calls += 1;
        throw other;
      }),
    ).rejects.toBe(other);
    expect(calls).toBe(1);
    // A busy API is not a refused field either.
    const busy = Object.assign(new Error('529 overloaded fallback'), { status: 529 });
    await expect(withFallbacks('claude-opus-5-6', async () => Promise.reject(busy))).rejects.toBe(busy);
    expect(fallbackFields('claude-opus-5-6')).toEqual({ betas: [FALLBACK_BETA], fallbacks: 'default' });
  });
});
