import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import { WebSocketServer, type WebSocket as ServerSocket } from 'ws';
import type { Logger } from '../src/logging.js';
import {
  LIVE_APPEND_CHARS,
  LIVE_APPEND_TOKENS,
  LIVE_REPLAY_MS,
  liveSidebandUrl,
} from '../src/ai/voice/live-wire.js';
import { VoiceDelegation, frameType, type VoiceDelegationHost } from '../src/ai/voice/delegation.js';
import { VoiceSideband } from '../src/ai/voice/sideband.js';
import { estimateTokens } from '../src/ai/voice/token-estimate.js';

/**
 * The hub's half of a spoken request, driven frame by frame.
 *
 * **This is the suite the phone could never have had.** All of this logic used
 * to live in `VoiceConversation.swift`, in a repository with no test target, on
 * a surface whose only other verification is a green `xcodebuild` — so the one
 * rule that decides whether the house answers out loud was checked by talking
 * to it. `VoiceDelegation` is the same rules with no socket in front of them
 * (`sideband.ts` owns that), which is what makes them reachable from here.
 *
 * The rule worth the whole file is the **supersede** one: transcription lags
 * the delegation, so the closing fragments of a request land *after* the model
 * has asked for help, and a version of this that counted fragments demoted
 * nearly every answer in the house from *spoken* to merely *known* — using the
 * very sentence that asked for it. That failure is silent, it is total, and it
 * looks exactly like a model that has decided not to talk.
 */

const log = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
} as unknown as Logger;

interface Harness {
  read(frame: Record<string, unknown>): void;
  raw(frame: string): void;
  settle(): Promise<void>;
  reattached(gapMs: number): void;
  sent: Record<string, unknown>[];
  closes: number;
  asked: { sessionId: string; memberId: string; question: string }[];
  spend: { sessionId: string; seconds: number }[];
}

/** One conversation, with the two host calls recorded and the wire in an array. */
function harness(
  answers: (question: string) => Promise<string | null> = async () => 'It is off now.',
): Harness {
  const sent: Record<string, unknown>[] = [];
  const asked: Harness['asked'] = [];
  const spend: Harness['spend'] = [];
  let closes = 0;

  const delegation = new VoiceDelegation({
    sessionId: 'chat-1',
    memberId: 'member-1',
    log,
    host: {
      askAloud: async (input) => {
        asked.push(input);
        return answers(input.question);
      },
      recordVoiceSpend: async (input) => {
        spend.push(input);
      },
    },
    send: (frame) => {
      sent.push(frame);
    },
    close: () => {
      closes += 1;
    },
  });

  return {
    read: (frame) => delegation.read(JSON.stringify(frame)),
    raw: (frame) => delegation.read(frame),
    settle: () => delegation.settle(),
    reattached: (gapMs) => delegation.reattached(gapMs),
    sent,
    asked,
    spend,
    get closes() {
      return closes;
    },
  };
}

/** What the person said, as the API sends it: fragments on a session clock. */
function heard(delta: string, start: number, end: number): Record<string, unknown> {
  return { type: 'session.input_transcript.delta', delta, start_ms: start, end_ms: end };
}

/** What the voice said, on the same clock. */
function said(delta: string, start: number, end: number): Record<string, unknown> {
  return { type: 'session.output_transcript.delta', delta, start_ms: start, end_ms: end };
}

function delegated(id: string, offset?: number): Record<string, unknown> {
  return {
    type: 'session.delegation.created',
    ...(offset !== undefined ? { offset_ms: offset } : {}),
    delegation: { id, type: 'client', target: 'client' },
  };
}

describe('the sideband drops audio before it parses anything', () => {
  it('recognises an audio frame from its prefix', () => {
    const audio = `{"type":"session.output_audio.delta","delta":"${'A'.repeat(6_000)}"}`;
    expect(frameType(audio)).toBe('session.output_audio.delta');
    expect(frameType('{"type":"session.input_transcript.delta","delta":"turn the"}')).toBe(
      'session.input_transcript.delta',
    );
  });

  it('reports an unscannable frame as unknown rather than guessing', () => {
    // JSON does not promise field order. A frame whose `type` sits past the
    // prefix must fall through to the real parse, not be mistaken for audio.
    const awkward = `{"delta":"${'A'.repeat(600)}","type":"session.output_audio.delta"}`;
    expect(frameType(awkward)).toBeUndefined();
  });

  it('acts on neither shape of audio frame, nor on rubbish', () => {
    const h = harness();
    h.raw(`{"type":"session.input_audio.append","audio":"${'A'.repeat(9_000)}"}`);
    h.raw(`{"audio":"${'A'.repeat(600)}","type":"session.output_audio.delta"}`);
    h.raw('not json at all');
    h.raw('{"no":"type"}');
    h.read({ type: 'session.commentary.appended', client_event_id: 'commentary_1_2' });

    // Nothing was said, so a delegation now has nothing to hand over — which is
    // the assertion that none of the above was read as speech.
    h.read(delegated('item_1', 500));
    expect(h.asked).toEqual([]);
    expect(h.sent).toEqual([]);
  });
});

describe('a spoken request', () => {
  it('is assembled from its fragments and answered out loud', async () => {
    const h = harness();
    h.read(heard('turn the ', 1_000, 1_400));
    h.read(heard('kitchen light off', 1_400, 2_000));
    h.read(delegated('item_1', 2_050));
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));

    expect(h.asked).toEqual([
      { sessionId: 'chat-1', memberId: 'member-1', question: 'turn the kitchen light off' },
    ]);
    expect(h.sent[0]).toMatchObject({
      type: 'session.commentary.append',
      delegation_id: 'item_1',
      content: 'It is off now.',
    });
  });

  it('keeps two things said as two lines rather than one run-on sentence', async () => {
    // The deltas carry no punctuation between utterances, so a greeting, a
    // pause and then a request concatenated into `Hi turn the kitchen light
    // off` — asked of the agent that way and shown that way in the row an app
    // draws. The session's own clock already says they were two.
    const h = harness();
    h.read(heard('Hi', 1_000, 1_300));
    h.read(heard('turn the kitchen light off', 5_000, 6_000));
    h.read(delegated('item_1', 6_050));
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));

    expect(h.asked[0]?.question).toBe('Hi\nturn the kitchen light off');
  });

  it('keeps one sentence’s own fragments on one line', async () => {
    // The other half, and the one that would regress silently: a pause inside
    // a sentence is not a new thing said, so nothing is inserted between the
    // fragments of it.
    const h = harness();
    h.read(heard('turn the ', 1_000, 1_400));
    h.read(heard('kitchen light off', 1_600, 2_000));
    h.read(delegated('item_1', 2_050));
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));

    expect(h.asked[0]?.question).toBe('turn the kitchen light off');
  });

  it('is spoken even though the tail of it was transcribed after the ask', async () => {
    // **The regression this file exists for.** The model asks for help the
    // moment it has understood, so " off" lands after the notice. It must
    // neither demote this answer nor turn up on the front of the next request.
    const h = harness();
    h.read(heard('turn the kitchen light', 1_000, 1_800));
    h.read(delegated('item_1', 1_900));
    h.read(heard(' off', 1_800, 2_100));
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));
    expect(h.sent[0]).toMatchObject({ type: 'session.commentary.append' });

    h.read(heard('and the lamp', 4_000, 4_600));
    h.read(delegated('item_2', 4_700));
    await vi.waitFor(() => expect(h.asked).toHaveLength(2));
    expect(h.asked[1]?.question).toBe('and the lamp');
  });

  it('is handed over as knowledge once the person has moved on', async () => {
    // Held open, so something new can be said while the hub is still thinking.
    let release: ((answer: string) => void) | undefined;
    const h = harness(() => new Promise<string>((resolve) => (release = resolve)));

    h.read(heard('is the heater on', 1_000, 1_800));
    h.read(delegated('item_1', 1_900));
    await vi.waitFor(() => expect(h.asked).toHaveLength(1));

    // Speech that *began* after the ask is a new thing said, not the tail of
    // the old one.
    h.read(heard('actually never mind', 3_000, 3_600));
    release?.('The heater is off.');

    await vi.waitFor(() => expect(h.sent).toHaveLength(1));
    expect(h.sent[0]).toMatchObject({
      type: 'session.thinking.append',
      delegation_id: 'item_1',
      // Nothing is thrown away: by now the hub has already done the thing.
      content: 'The heater is off.',
    });
  });

  it('is spoken when the session sends no timeline at all', async () => {
    const h = harness();
    h.read({ type: 'session.input_transcript.delta', delta: 'lights out' });
    h.read({ type: 'session.delegation.created', delegation: { id: 'item_1' } });
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));
    expect(h.sent[0]).toMatchObject({ type: 'session.commentary.append' });
  });

  it('runs one job for a delegation delivered twice', async () => {
    const h = harness();
    h.read(heard('lights out', 1_000, 1_500));
    h.read(delegated('item_1', 1_600));
    h.read(delegated('item_1', 1_600));
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));
    expect(h.asked).toHaveLength(1);
  });

  it('hands nothing over for a delegation with nothing said behind it', async () => {
    const h = harness();
    h.read(delegated('item_1', 400));
    await Promise.resolve();
    expect(h.asked).toEqual([]);
    expect(h.sent).toEqual([]);
  });

  it('ignores a delegation aimed at something other than this client', async () => {
    const h = harness();
    h.read(heard('lights out', 1_000, 1_500));
    h.read({
      type: 'session.delegation.created',
      delegation: { id: 'item_1', target: 'responses' },
    });
    await Promise.resolve();
    expect(h.asked).toEqual([]);
  });

  it('says so briefly when the home could not work it out', async () => {
    for (const answer of [null, '   ']) {
      const h = harness(async () => answer);
      h.read(heard('what is the airing cupboard doing', 1_000, 2_000));
      h.read(delegated('item_1', 2_100));
      await vi.waitFor(() => expect(h.sent).toHaveLength(1));
      expect(h.sent[0]).toMatchObject({ type: 'session.thinking.append' });
      expect(String(h.sent[0]?.['content'])).toContain('could not be worked out');
    }
  });

  it('clips an answer to what one append may carry', async () => {
    const h = harness(async () => 'x'.repeat(LIVE_APPEND_CHARS * 2));
    h.read(heard('tell me everything', 1_000, 2_000));
    h.read(delegated('item_1', 2_100));
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));
    expect(String(h.sent[0]?.['content'])).toHaveLength(LIVE_APPEND_CHARS);
  });

  /**
   * **The character bound was set from Cyrillic, and Chinese is denser.** A
   * home speaking Chinese, Japanese, Korean or Thai reached the 500-token cap
   * at about half of `LIVE_APPEND_CHARS`, the append was refused, and the
   * person heard nothing — so an answer is held to an estimate in tokens as
   * well, and cut at the last sentence that fits.
   */
  it('holds a dense script inside the token cap, at a sentence', async () => {
    const h = harness(async () => '客厅的灯已经关了，卧室的灯还开着。'.repeat(80));
    h.read(heard('家里的灯怎么样', 1_000, 2_000));
    h.read(delegated('item_1', 2_100));
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));
    const content = String(h.sent[0]?.['content']);
    expect(estimateTokens(content)).toBeLessThan(LIVE_APPEND_TOKENS);
    expect(content.length).toBeLessThan(LIVE_APPEND_CHARS);
    expect(content.endsWith('。')).toBe(true);
  });

  it('carries on when the home throws', async () => {
    const h = harness(async () => {
      throw new Error('the assistant is not configured');
    });
    h.read(heard('lights out', 1_000, 1_500));
    h.read(delegated('item_1', 1_600));
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));
    expect(h.sent[0]).toMatchObject({ type: 'session.thinking.append' });
  });
});

/** A refusal of one of our appends, as the API correlates it back. */
function refusal(of: Record<string, unknown> | undefined, eventId: string, param?: string) {
  return {
    type: 'error',
    event_id: eventId,
    error: {
      type: 'invalid_request_error',
      code: 'invalid_value',
      message: 'content is too long',
      ...(param !== undefined ? { param } : {}),
      client_event_id: of?.['event_id'],
    },
  };
}

describe('a refused answer', () => {
  /**
   * **The clip is an estimate of somebody else's tokenizer**, so a refusal
   * for length is possible however careful it is — and the answer has already
   * been worked out, the lamp already switched. Hearing a shorter version of
   * it is worth far more than a log line saying nothing was said.
   */
  it('is sent again shorter, on the same delegation, until there is nothing shorter worth saying', async () => {
    const h = harness(async () => 'Свет на кухне выключен, а в коридоре ещё горит. '.repeat(60));
    h.read(heard('что со светом', 1_000, 2_000));
    h.read(delegated('item_1', 2_100));
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));

    h.read(refusal(h.sent[0], 'evt_1', 'content'));
    expect(h.sent).toHaveLength(2);
    h.read(refusal(h.sent[1], 'evt_2'));
    expect(h.sent).toHaveLength(3);
    h.read(refusal(h.sent[2], 'evt_3', 'content'));
    // 450, 225, 112 — and half of that is below the floor.
    expect(h.sent).toHaveLength(3);

    const lengths = h.sent.map((frame) => String(frame['content']).length);
    expect(lengths[1]).toBeLessThan(lengths[0] ?? 0);
    expect(lengths[2]).toBeLessThan(lengths[1] ?? 0);
    for (const frame of h.sent) {
      expect(frame).toMatchObject({ type: 'session.commentary.append', delegation_id: 'item_1' });
    }
    // Three appends, three ids: a refusal is matched to exactly one of them.
    expect(new Set(h.sent.map((frame) => frame['event_id'])).size).toBe(3);
  });

  it('is let go when the refusal names something a shorter answer cannot fix', async () => {
    const h = harness(async () => 'Свет на кухне выключен. '.repeat(60));
    h.read(heard('что со светом', 1_000, 2_000));
    h.read(delegated('item_1', 2_100));
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));
    h.read(refusal(h.sent[0], 'evt_1', 'delegation_id'));
    expect(h.sent).toHaveLength(1);
  });

  it('is not sent again when it is already as short as it gets', async () => {
    const h = harness();
    h.read(heard('turn the kitchen light off', 1_000, 2_000));
    h.read(delegated('item_1', 2_100));
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));
    h.read(refusal(h.sent[0], 'evt_1'));
    expect(h.sent).toHaveLength(1);
  });

  it('is tried again once, however often the refusal is delivered', async () => {
    const h = harness(async () => 'Свет на кухне выключен. '.repeat(60));
    h.read(heard('что со светом', 1_000, 2_000));
    h.read(delegated('item_1', 2_100));
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));
    const first = refusal(h.sent[0], 'evt_1');
    h.read(first);
    // The same event replayed by a reattach, and the same refusal under a
    // different id: the append it is about has been dealt with either way.
    h.read(first);
    h.read(refusal(h.sent[0], 'evt_1b'));
    expect(h.sent).toHaveLength(2);
  });
});

describe('a reattach', () => {
  /**
   * **Every attach replays the last three seconds**, with their original
   * `event_id`s. That is what makes a reattach worth doing — a delegation the
   * drop swallowed comes back — and it is what would put the person's last
   * few words in front of what they say next a second time if nothing told a
   * replay from news.
   */
  it('reads nothing twice that the replay sends again', async () => {
    const h = harness();
    const e = (id: string, frame: Record<string, unknown>) => ({ ...frame, event_id: id });

    h.read(e('evt_1', heard('turn the kitchen light off', 1_000, 2_000)));
    h.read(e('evt_2', delegated('item_1', 2_100)));
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));
    h.read(e('evt_3', heard('and the hall ', 3_000, 3_400)));

    // The line drops here, and the reattach replays the last few seconds.
    h.read(e('evt_2', delegated('item_1', 2_100)));
    h.read(e('evt_3', heard('and the hall ', 3_000, 3_400)));

    h.read(e('evt_4', heard('one too', 3_400, 3_800)));
    h.read(e('evt_5', delegated('item_2', 3_900)));
    await vi.waitFor(() => expect(h.asked).toHaveLength(2));
    expect(h.asked.map((ask) => ask.question)).toEqual([
      'turn the kitchen light off',
      'and the hall one too',
    ]);
    await vi.waitFor(() => expect(h.sent).toHaveLength(2));
    // One answer per delegation: the replayed `item_1` was not answered again.
    expect(h.sent.map((frame) => frame['delegation_id'])).toEqual(['item_1', 'item_2']);
  });

  it('tells a fragment with no id from its replay by its place on the clock', async () => {
    const h = harness();
    h.read(heard('and the hall ', 3_000, 3_400));
    h.read(heard('and the hall ', 3_000, 3_400));
    h.read(heard('one too', 3_400, 3_800));
    h.read(delegated('item_1', 3_900));
    await vi.waitFor(() => expect(h.asked).toHaveLength(1));
    expect(h.asked[0]?.question).toBe('and the hall one too');
  });

  it('says nothing after a drop the replay covers, and carries on as before', async () => {
    const h = harness();
    h.read(heard('turn the kitchen light off', 1_000, 2_000));
    h.reattached(LIVE_REPLAY_MS - 500);
    expect(h.sent).toEqual([]);
    // Nothing can have been missed, so what was heard before is still the request.
    h.read(delegated('item_1', 2_100));
    await vi.waitFor(() => expect(h.asked).toHaveLength(1));
    expect(h.asked[0]?.question).toBe('turn the kitchen light off');
  });

  /**
   * **What was heard before a longer drop is not a request any more.** The
   * person may have taken it back in the hole: "turn the heater on", then —
   * unheard — "actually, leave it off", then a delegation the replay brings
   * back. Answering that from the half of the conversation the hub kept would
   * switch the heater on. It is asked again instead.
   */
  it('does not carry out what was heard before a longer drop', async () => {
    const h = harness();
    h.read(heard('turn the heater on', 1_000, 2_000));
    h.reattached(LIVE_REPLAY_MS + 5_000);
    h.read(delegated('item_1', 9_000));
    await vi.waitFor(() => expect(h.sent).toHaveLength(2));
    expect(h.asked).toEqual([]);
    expect(h.sent[1]).toMatchObject({ type: 'session.thinking.append', delegation_id: 'item_1' });
    expect(String(h.sent[1]?.['content'])).toContain('say the whole request again');

    // Said again, it is carried out — and only what was said again.
    h.read(heard('leave the heater off', 12_000, 13_000));
    h.read(delegated('item_2', 13_100));
    await vi.waitFor(() => expect(h.asked).toHaveLength(1));
    expect(h.asked[0]?.question).toBe('leave the heater off');
  });

  /** The replay brings back the tail of a request that began in the hole. */
  it('does not carry out the tail of a request that began while the line was down', async () => {
    const h = harness();
    h.reattached(LIVE_REPLAY_MS + 5_000);
    h.read(heard('the heater on', 8_000, 8_500));
    h.read(delegated('item_1', 8_600));
    await vi.waitFor(() => expect(h.sent).toHaveLength(2));
    expect(h.asked).toEqual([]);
  });

  /**
   * A pause seen on both sides says where a whole request begins, so a request
   * spoken after one is carried out without anybody being asked to repeat it.
   */
  it('carries out a request that began after a pause the hub saw both sides of', async () => {
    const h = harness();
    h.reattached(LIVE_REPLAY_MS + 5_000);
    h.read(heard('so anyway', 8_000, 8_300));
    h.read(heard('turn the hall light on', 11_000, 12_000));
    h.read(delegated('item_1', 12_100));
    await vi.waitFor(() => expect(h.asked).toHaveLength(1));
    expect(h.asked[0]?.question).toBe('turn the hall light on');
  });

  /**
   * A longer drop may have swallowed a request for good: the model asked for
   * help, the notice went nowhere, and nothing will ever answer it. Only the
   * model knows whether it is still waiting, so it is told — quietly, on no
   * delegation — and asks the person to say it again if so.
   */
  it('tells the voice, quietly, that a request may have been lost after a longer one', () => {
    const h = harness();
    h.reattached(LIVE_REPLAY_MS + 2_000);
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]).toMatchObject({ type: 'session.thinking.append', delegation_id: null });
    expect(String(h.sent[0]?.['content'])).toContain('may not have');
  });
});

describe('what the voice answered by itself', () => {
  it('is not carried onto the front of the next request', async () => {
    // **The bug this is here for, caught on a recording of a real
    // conversation.** The policy tells the voice to answer some things itself
    // — a greeting, "what else can you do" — and `heard` was one buffer
    // cleared only by a delegation, so the answered sentence was still in it
    // when the *next* one was handed over. The agent was asked both at once,
    // the row an app draws carried both on two lines, and the answer the voice
    // had already given was nowhere: the phone drops a caption the moment a
    // row lands that covers it.
    const h = harness();
    h.read(heard('what else can you do', 1_000, 2_000));
    h.read(said('I can switch things on and off.', 2_500, 4_000));
    h.read(heard('tell me what is on then', 6_000, 7_000));
    h.read(delegated('item_1', 7_100));
    await vi.waitFor(() => expect(h.asked).toHaveLength(1));

    expect(h.asked[0]?.question).toBe('tell me what is on then');
  });

  it('keeps the newest thing said, whatever the voice says over it', async () => {
    // The other side of the same rule, and the one that would break every
    // spoken command in the house. The policy asks the voice to say what it is
    // doing *before* it goes and does it, so "one moment" is assistant speech
    // landing after the very sentence that is about to be delegated. Retiring
    // on that would hand the agent an empty question.
    const h = harness();
    h.read(heard('turn the kitchen light off', 1_000, 2_000));
    h.read(said('One moment.', 2_100, 2_600));
    h.read(delegated('item_1', 2_700));
    await vi.waitFor(() => expect(h.asked).toHaveLength(1));

    expect(h.asked[0]?.question).toBe('turn the kitchen light off');
  });

  it('keeps an earlier sentence the voice never answered', async () => {
    // Retiring is about what the voice *answered*, not about age: two things
    // said with nothing in between are one request, which is the line break
    // rule above.
    const h = harness();
    h.read(heard('I said', 1_000, 1_500));
    h.read(heard('turn the light on', 5_000, 6_000));
    h.read(delegated('item_1', 6_100));
    await vi.waitFor(() => expect(h.asked).toHaveLength(1));

    expect(h.asked[0]?.question).toBe('I said\nturn the light on');
  });

  it('retires every answered sentence, not just the last one', async () => {
    const h = harness();
    h.read(heard('hello', 1_000, 1_400));
    h.read(said('Hello.', 1_600, 2_000));
    h.read(heard('what can you do', 4_000, 5_000));
    h.read(said('Quite a lot.', 5_200, 6_000));
    h.read(heard('switch the lamp on', 8_000, 9_000));
    h.read(delegated('item_1', 9_100));
    await vi.waitFor(() => expect(h.asked).toHaveLength(1));

    expect(h.asked[0]?.question).toBe('switch the lamp on');
  });

  it('retires nothing when the session sends no timeline', async () => {
    // The conservative direction, and the rule `separator` already follows: a
    // request with too much context beats one with too little.
    const h = harness();
    h.read({ type: 'session.input_transcript.delta', delta: 'hello ' });
    h.read({ type: 'session.output_transcript.delta', delta: 'Hello.' });
    h.read({ type: 'session.input_transcript.delta', delta: 'lights on' });
    h.read(delegated('item_1'));
    await vi.waitFor(() => expect(h.asked).toHaveLength(1));

    expect(h.asked[0]?.question).toBe('hello lights on');
  });
});

describe('what the line cost', () => {
  it('is the newest snapshot, not a running total', async () => {
    const h = harness();
    h.read({ type: 'session.usage.updated', usage: { seconds: 12 } });
    h.read({ type: 'session.usage.updated', usage: { seconds: 31 } });
    // A frame carrying no number leaves the last one we saw standing.
    h.read({ type: 'session.usage.updated', usage: {} });
    await h.settle();
    expect(h.spend).toEqual([{ sessionId: 'chat-1', seconds: 31 }]);
  });

  it('is recorded once, however many times the line ends', async () => {
    const h = harness();
    h.read({ type: 'session.usage.updated', usage: { seconds: 8 } });
    h.read({ type: 'session.closed', reason: 'close_requested', usage: { seconds: 9 } });
    // The frame asks the socket to go, which is what closes it here.
    expect(h.closes).toBe(1);
    await h.settle();
    await h.settle();
    expect(h.spend).toEqual([{ sessionId: 'chat-1', seconds: 9 }]);
  });

  /**
   * **A session that never said what it cost still has to be settled**, which
   * is the half this used to assert the absence of.
   *
   * `session.usage.updated` arrives about once a minute, so the sessions that
   * carry no number are precisely the short ones — a phone force-quit forty
   * seconds in, a train tunnel. The host hangs two things off this call: what
   * the line cost, and whether the conversation is still being *spoken* to. Not
   * calling it left the second one marked, so a follow-up typed into the same
   * conversation hours later was logged as speech. Zero is the honest figure,
   * and `AssistantChat.recordVoiceSpend` writes no `ai_runs` row for it —
   * `$0.00` against a line that plainly ran is a claim where nothing is true.
   */
  it('is settled at zero for a session that never said, so the mark still clears', async () => {
    const h = harness();
    h.read({ type: 'session.closed', reason: 'connection_lost' });
    await h.settle();
    expect(h.spend).toEqual([{ sessionId: 'chat-1', seconds: 0 }]);

    // Still once, however many times the line ends.
    await h.settle();
    expect(h.spend).toHaveLength(1);
  });
});

describe('a round that takes too long', () => {
  /**
   * **The phone hangs up before the hub gives up, so the hub has to speak.**
   *
   * `VoiceConversation`'s idle clock closes a line after a minute with nothing
   * said and nothing playing, and the assistant is allowed a two-minute round —
   * so a slow answer used to arrive at a session that had already gone, and the
   * person heard "one moment" and then nothing, ever. Making the phone more
   * patient is the wrong side: that clock is there for a page left on a kitchen
   * counter. This side knows a round is running.
   */
  it('says so on the same delegation, and stops the moment the answer lands', async () => {
    vi.useFakeTimers();
    try {
      let release: (answer: string) => void = () => undefined;
      const h = harness(() => new Promise<string>((resolve) => (release = resolve)));
      h.read({ type: 'session.input_transcript.delta', delta: 'why is the hall light on' });
      h.read({ type: 'session.delegation.created', delegation: { id: 'item_1', target: 'client' } });
      await vi.advanceTimersByTimeAsync(0);
      expect(h.sent).toEqual([]);

      await vi.advanceTimersByTimeAsync(20_000);
      expect(h.sent).toHaveLength(1);
      expect(h.sent[0]).toMatchObject({
        type: 'session.commentary.append',
        delegation_id: 'item_1',
      });

      // It repeats, because two minutes of assistant is four of these.
      await vi.advanceTimersByTimeAsync(20_000);
      expect(h.sent).toHaveLength(2);

      release('The hall light is on because of the evening rule.');
      await vi.advanceTimersByTimeAsync(0);
      expect(h.sent).toHaveLength(3);
      expect(h.sent[2]).toMatchObject({ content: 'The hall light is on because of the evening rule.' });

      // And nothing more, however long nobody says anything else.
      await vi.advanceTimersByTimeAsync(120_000);
      expect(h.sent).toHaveLength(3);
    } finally {
      vi.useRealTimers();
    }
  });

  /** An ordinary round never sees it. */
  it('is silent for a round that answers at once', async () => {
    vi.useFakeTimers();
    try {
      const h = harness();
      h.read({ type: 'session.input_transcript.delta', delta: 'turn the kitchen light off' });
      h.read({ type: 'session.delegation.created', delegation: { id: 'item_1', target: 'client' } });
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(h.sent).toHaveLength(1);
      expect(h.sent[0]).toMatchObject({ content: 'It is off now.' });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('attaching', () => {
  it('is the running session, with the id escaped', () => {
    expect(liveSidebandUrl('sess_123')).toBe(
      'wss://api.openai.com/v1/live/sessions/sess_123/attach',
    );
    expect(liveSidebandUrl('a/b')).toContain('a%2Fb');
  });
});

/** A stand-in for the live API's attach endpoint, on this machine. */
async function attachEndpoint(refuse: (attempt: number) => boolean = () => false) {
  const sockets: ServerSocket[] = [];
  const frames: { connection: number; frame: Record<string, unknown> }[] = [];
  let attempts = 0;
  const server = new WebSocketServer({
    host: '127.0.0.1',
    port: 0,
    verifyClient: (_info, done) => {
      attempts += 1;
      if (refuse(attempts)) done(false, 404);
      else done(true);
    },
  });
  await once(server, 'listening');
  server.on('connection', (socket) => {
    const connection = sockets.length;
    sockets.push(socket);
    socket.on('message', (data) => {
      frames.push({ connection, frame: JSON.parse(String(data)) as Record<string, unknown> });
    });
  });
  const { port } = server.address() as AddressInfo;
  return {
    url: `ws://127.0.0.1:${port}/v1/live/sessions/live_1/attach`,
    server,
    sockets,
    get attempts() {
      return attempts;
    },
    on: (connection: number) => frames.filter((entry) => entry.connection === connection).map((entry) => entry.frame),
    close: async () => {
      for (const socket of server.clients) socket.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** One sideband against that endpoint, with what it told the host and the log. */
function line(url: string, askAloud: VoiceDelegationHost['askAloud'], delays: readonly number[] = [10, 10, 10]) {
  const spend: { sessionId: string; seconds: number }[] = [];
  const warnings: string[] = [];
  const sideband = new VoiceSideband({
    liveSessionId: 'live_1',
    sessionId: 'chat-1',
    memberId: 'member-1',
    secret: 'sk-test',
    url,
    reattachDelaysMs: delays,
    host: {
      askAloud,
      recordVoiceSpend: async (input) => {
        spend.push(input);
      },
    },
    log: {
      ...log,
      warn: (first: unknown, second?: unknown) => {
        warnings.push(typeof first === 'string' ? first : String(second));
      },
    } as unknown as Logger,
  });
  return { sideband, spend, warnings };
}

/** Long enough for a loopback socket to have done anything it was going to. */
const settleFor = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('the sideband itself', () => {
  /**
   * **The bug this is here for: a drop was the end of the house answering.**
   * The phone's audio is on its own connection, so the person went on talking
   * and the voice went on saying "one moment" — to a hub that had settled the
   * line and gone. Driven against a real socket on this machine, because a
   * reattach is the one rule here a frame-by-frame harness cannot reach.
   */
  it('attaches again after a drop, and the house still answers', async () => {
    const endpoint = await attachEndpoint();
    const { sideband, spend } = line(endpoint.url, async () => 'It is off now.');
    try {
      sideband.attach();
      await vi.waitFor(() => expect(endpoint.sockets).toHaveLength(1));
      endpoint.sockets[0]?.terminate();
      await vi.waitFor(() => expect(endpoint.sockets).toHaveLength(2));
      // A drop is not the end of the session, so nothing was settled.
      expect(spend).toEqual([]);

      endpoint.sockets[1]?.send(JSON.stringify(heard('turn the kitchen light off', 1_000, 2_000)));
      endpoint.sockets[1]?.send(JSON.stringify(delegated('item_1', 2_100)));
      await vi.waitFor(() => expect(endpoint.on(1)).toHaveLength(1));
      // The answer, and nothing else: a drop the replay covers needs no note.
      expect(endpoint.on(1)[0]).toMatchObject({
        type: 'session.commentary.append',
        delegation_id: 'item_1',
        content: 'It is off now.',
      });
    } finally {
      sideband.close();
      await endpoint.close();
    }
    expect(spend).toEqual([{ sessionId: 'chat-1', seconds: 0 }]);
  });

  it('says an answer that landed while the line was down, once it is back', async () => {
    const endpoint = await attachEndpoint();
    let release: (answer: string) => void = () => undefined;
    const { sideband, warnings } = line(
      endpoint.url,
      () => new Promise<string>((resolve) => (release = resolve)),
      [200],
    );
    try {
      sideband.attach();
      await vi.waitFor(() => expect(endpoint.sockets).toHaveLength(1));
      endpoint.sockets[0]?.send(JSON.stringify(heard('turn the kitchen light off', 1_000, 2_000)));
      endpoint.sockets[0]?.send(JSON.stringify(delegated('item_1', 2_100)));
      await settleFor(50);

      endpoint.sockets[0]?.terminate();
      await vi.waitFor(() =>
        expect(warnings).toContain('voice: the sideband dropped, so it is attaching again'),
      );
      release('It is off now.');

      await vi.waitFor(() => expect(endpoint.on(1)).toHaveLength(1));
      expect(endpoint.on(1)[0]).toMatchObject({ delegation_id: 'item_1', content: 'It is off now.' });
      expect(endpoint.on(0)).toEqual([]);
    } finally {
      sideband.close();
      await endpoint.close();
    }
  });

  it('lets a session go that refuses it, and settles it once', async () => {
    const endpoint = await attachEndpoint((attempt) => attempt > 1);
    const { sideband, spend, warnings } = line(endpoint.url, async () => 'It is off now.');
    try {
      sideband.attach();
      await vi.waitFor(() => expect(endpoint.sockets).toHaveLength(1));
      endpoint.sockets[0]?.terminate();
      await vi.waitFor(() => expect(spend).toHaveLength(1));
      await settleFor(100);
      // One refusal is the answer: a session that has ended does not come back.
      expect(endpoint.attempts).toBe(2);
      expect(warnings).toContain(
        'voice: the session refused the sideband, so the house can no longer answer it',
      );
    } finally {
      sideband.close();
      await endpoint.close();
    }
    expect(spend).toHaveLength(1);
  });

  it('gives up after its attempts, and a connection that drops at once is one of them', async () => {
    const endpoint = await attachEndpoint();
    endpoint.server.on('connection', (socket) => socket.terminate());
    const { sideband, spend } = line(endpoint.url, async () => 'It is off now.', [5, 5, 5]);
    try {
      sideband.attach();
      await vi.waitFor(() => expect(spend).toHaveLength(1));
      await settleFor(100);
      // The first attach and three more — never a loop against a session that
      // accepts an attach and drops it straight away.
      expect(endpoint.attempts).toBe(4);
    } finally {
      sideband.close();
      await endpoint.close();
    }
  });

  it('does not attach again once the session has said it is closed', async () => {
    const endpoint = await attachEndpoint();
    const { sideband, spend } = line(endpoint.url, async () => 'It is off now.');
    try {
      sideband.attach();
      await vi.waitFor(() => expect(endpoint.sockets).toHaveLength(1));
      endpoint.sockets[0]?.send(
        JSON.stringify({ type: 'session.closed', reason: 'close_requested', usage: { seconds: 42 } }),
      );
      await vi.waitFor(() => expect(spend).toEqual([{ sessionId: 'chat-1', seconds: 42 }]));
      await settleFor(100);
      expect(endpoint.attempts).toBe(1);
    } finally {
      sideband.close();
      await endpoint.close();
    }
  });
});
