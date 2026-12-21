import type { Logger } from '../../logging.js';
import {
  LIVE_APPEND_CHARS,
  LIVE_APPEND_TOKENS,
  LIVE_AUDIO_EVENTS,
  LIVE_EVENTS,
  LIVE_REPLAY_MS,
} from './live-wire.js';
import { clipToBound } from './token-estimate.js';

/**
 * What a live voice session's frames *mean*, with no connection in it.
 *
 * **This is a separate file for the reason `adapters/matter/settling.ts` is
 * one**: reading these rules through `sideband.ts` means constructing a `ws`
 * connection to `api.openai.com`, so a rule every spoken request in the house
 * goes through would be a rule no test could reach. The socket is the
 * sideband's; the decisions are here, and `test/voice-sideband.test.ts` drives
 * them frame by frame.
 *
 * Four things it owns, and the rule is the API's own — assign one owner per
 * action, because the phone's connection sees every one of these events too:
 *
 * - **Delegations.** Client delegation says "I need help" and nothing else, so
 *   the request is assembled here from what has been transcribed.
 * - **The transcript.** `askAloud` writes the person's row and the answer, so a
 *   spoken exchange leaves exactly what a typed one does.
 * - **What it cost.** `session.usage.updated` and `session.closed` carry the
 *   seconds OpenAI will bill, read here rather than measured by a stopwatch on
 *   a phone that may be force-quit.
 * - **Nothing about audio.** The phone's WebRTC connection carries it; what a
 *   sideband is sent is a reflected copy (`LIVE_AUDIO_EVENTS`), dropped on
 *   sight, and this is explicitly not a place to send any.
 *
 * And one thing the socket hands it, because only the rules can answer it:
 * **what a reattach replays.** Every attach is sent the last few seconds again
 * with their original `event_id`s, so an event already read is dropped rather
 * than read twice — a request spoken twice over, a refusal retried twice.
 */

/** What answering a delegation needs from the hub, narrowed to two calls. */
export interface VoiceDelegationHost {
  askAloud(input: {
    sessionId: string;
    memberId: string;
    question: string;
  }): Promise<string | null>;
  recordVoiceSpend(input: { sessionId: string; seconds: number }): Promise<void>;
}

export interface VoiceDelegationOptions {
  /** The assistant conversation this session writes into. */
  sessionId: string;
  /** Whose conversation it is — the member whose phone is holding the audio. */
  memberId: string;
  host: VoiceDelegationHost;
  log: Logger;
  /** Put one frame on whatever is holding the session. */
  send(frame: Record<string, unknown>): void;
  /** Let the session go — the two things a connection can be asked to do. */
  close(): void;
}

/** How much of a frame is scanned for its `type` before giving up and parsing. */
const TYPE_SCAN_CHARS = 400;

/** How many of our own append ids are kept, for correlating a refusal. */
const APPENDS_REMEMBERED = 32;

/**
 * What one append is aimed at, in estimated tokens: a tenth under the API's
 * cap, because the estimate is ours and the cap is theirs (`token-estimate.ts`).
 */
const APPEND_TOKEN_BUDGET = Math.floor(LIVE_APPEND_TOKENS * 0.9);

/**
 * Below this many estimated tokens a refused append is not sent again shorter.
 *
 * Each retry halves the budget, so this is also what bounds them: 450, 225,
 * 112 and then nothing — three tries after the first, and by the last one the
 * answer is a sentence or two, which is the most a refusal for *length* could
 * still be about.
 */
const APPEND_RETRY_FLOOR_TOKENS = 60;

/**
 * How many events are remembered for telling a replay from news.
 *
 * Every attach replays `LIVE_REPLAY_MS` of events, and three seconds of a
 * conversation is a few dozen transcript fragments in both directions with
 * the rest besides. Ten times that is room for a burst nobody predicted, and
 * still a few kilobytes of strings.
 */
const EVENTS_REMEMBERED = 512;

/**
 * How long a delegation may go unanswered before the hub says so out loud.
 *
 * **This is a timeout fix wearing the clothes of a nicety.** The phone closes
 * a line after a minute with nothing said and nothing playing
 * (`VoiceConversation`'s idle clock), and the assistant is allowed a two-minute
 * round — so a slow answer arrived at a session that had already hung up, and
 * the person heard the voice say "one moment" and then nothing, ever. Making
 * the phone more patient is the wrong side to fix it on: that clock exists for
 * a page left on a kitchen counter, where being generous is a meter running in
 * an empty room. This side is the one that *knows* a round is running.
 *
 * So the hub says so, on the same delegation, as
 * `session.commentary.append` — the API's own "information the model should
 * speak aloud" — and the model speaking resets the phone's clock through the
 * transcript deltas it already watches. Twenty seconds is comfortably inside
 * the minute and nowhere near a normal round, which finishes in two or three;
 * it repeats, because two minutes is four of these and a round that long is
 * pathological rather than impossible.
 *
 * **It is a signal rather than a guarantee.** The model decides when to speak,
 * and commentary is content it may paraphrase or fold into what it is already
 * saying. What it cannot do is leave the hub silent for a minute, which is the
 * failure this replaces.
 */
const PATIENCE_MS = 20_000;

/**
 * How much of what was said is carried into one request.
 *
 * A delegation is about what the person has been saying, and "the last thing"
 * is usually a sentence but is sometimes two — a clarifying question answered
 * with three words needs the question in front of it. This is the bound on
 * that, in characters, oldest dropped first.
 */
const CONTEXT_CHARS = 1_200;

/**
 * How long a pause has to be before two things said are two things said.
 *
 * The deltas carry no punctuation between utterances, so "Hi", a pause, and
 * then "turn the kitchen light off" concatenated into one line reading
 * `Hi turn the kitchen light off` — which is what the agent was asked and what
 * the transcript row then showed, with the greeting stuck on the front of the
 * request as if it were part of it. The session's own clock already says
 * otherwise, so a real pause is written down as a line break: the agent reads
 * two sentences, and the row an app draws has them on two lines.
 *
 * The phone's `VoiceConversation.captionGap` is the same number doing the same
 * job on the live caption, so the two agree about where one thing said ends.
 */
const UTTERANCE_GAP_MS = 2_000;

/**
 * One thing the person said, with where it sits on the session's own clock.
 *
 * **A list rather than a string, because the voice answers some of these
 * itself.** `heard` used to be one buffer cleared only when a delegation took
 * it, so an utterance the model answered out loud — a greeting, "what can you
 * do", anything the policy says not to delegate — stayed in the buffer and was
 * handed over on the front of the *next* request. Observed: "what else can you
 * do", answered aloud, arriving at the agent glued to "tell me what's on then"
 * as one two-line question, with the answer the voice had already given
 * nowhere on the page. Keeping them apart is what lets `spent` retire one
 * without touching its neighbours.
 */
interface Utterance {
  text: string;
  /** Where it began and where it has been transcribed to, when the API said. */
  start: number | undefined;
  end: number | undefined;
  /** The voice answered this one by itself — see `retire`. */
  answered: boolean;
}

export class VoiceDelegation {
  /** What the person has said since the last delegation was handed over. */
  private heard: Utterance[] = [];
  /** Where the assistant's own most recent speech began on the session clock. */
  private saidFrom: number | undefined;
  /** Delegations already taken, so a duplicate delivery runs one job. */
  private readonly claimed = new Set<string>();
  /**
   * The session's own timeline, which is the only thing that can tell the tail
   * of a request from a new one — see the `heard` case and `answer`. The
   * newest fragment's start and the furthest end seen; `askedUntil` is where
   * the last delegation was handed over.
   */
  private latestStart: number | undefined;
  private latestEnd: number | undefined;
  private askedUntil: number | undefined;
  private seconds: number | undefined;
  private spent = false;
  /** Events already read, so a reattach's replay is not read twice. */
  private readonly seen = new Set<string>();
  /** Numbers our own appends, so two in one millisecond are still two ids. */
  private sequence = 0;
  /**
   * The line came back from a drop the replay could not cover, so what is
   * being said now may have begun in the hole — see `reattached`.
   */
  private unsure = false;

  constructor(private readonly options: VoiceDelegationOptions) {}

  // ── Reading ────────────────────────────────────────────────────────────────

  read(raw: string): void {
    // The cheap half: the type is read off a bounded prefix, so an audio frame
    // is dropped without being parsed. A WebRTC session sends none — see
    // `LIVE_AUDIO_EVENTS` — but the transcript deltas below arrive several
    // times a second and the scan is what keeps that off a 1 GHz core.
    if (LIVE_AUDIO_EVENTS.has(frameType(raw) ?? '')) return;

    let frame: Record<string, unknown>;
    try {
      frame = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return;
    }
    const type = frame['type'];
    if (typeof type !== 'string' || LIVE_AUDIO_EVENTS.has(type)) return;
    if (this.replayed(frame, type)) return;

    switch (type) {
      case LIVE_EVENTS.heard: {
        const delta = frame['delta'];
        if (typeof delta !== 'string') return;
        const start = finite(frame['start_ms']);
        const end = finite(frame['end_ms']);
        // Where the last thing said stopped, read before this fragment moves
        // it — the gap between the two is what separates two utterances.
        const previousEnd = this.latestEnd;
        if (start !== undefined) this.latestStart = Math.max(this.latestStart ?? start, start);
        if (end !== undefined) this.latestEnd = Math.max(this.latestEnd ?? end, end);
        // **Transcription lags the delegation, and that is the whole of this
        // rule.** The model asks for help as soon as it has understood, so the
        // closing fragments of "turn the kitchen light off" land *after* the
        // notice — which is why a fragment that began before the last
        // hand-over is dropped rather than appended. Keeping it would put
        // "off" on the front of the next request, and counting it as speech
        // would make an answer look superseded by the very sentence that asked
        // for it. Anything that began *after* the ask is genuinely new.
        if (start !== undefined && this.askedUntil !== undefined && start < this.askedUntil) {
          return;
        }
        this.hear(delta, start, end, previousEnd);
        return;
      }
      case LIVE_EVENTS.said: {
        // **The voice answering by itself is what retires an utterance**, and
        // reading it is the whole of why this case exists. See `retire`.
        const start = finite(frame['start_ms']);
        this.saidFrom = start ?? this.latestEnd ?? this.saidFrom;
        this.retire();
        return;
      }
      case LIVE_EVENTS.delegated: {
        const delegation = frame['delegation'] as Record<string, unknown> | undefined;
        const id = delegation?.['id'];
        const target = delegation?.['target'];
        if (typeof id !== 'string') return;
        if (target !== undefined && target !== 'client') return;
        // The notice's own place on the session timeline, read off either shape
        // it arrives in — this API has already moved one field from the frame
        // into its object and back.
        const offset = finite(frame['offset_ms']) ?? finite(delegation?.['offset_ms']);
        void this.answer(id, offset);
        return;
      }
      case LIVE_EVENTS.usage: {
        this.readSeconds(frame);
        return;
      }
      case LIVE_EVENTS.closed: {
        this.readSeconds(frame);
        this.options.close();
        return;
      }
      case LIVE_EVENTS.error: {
        const error = frame['error'] as Record<string, unknown> | undefined;
        // **A refused append is silence in a room, so it is named as one — and
        // then, where a shorter one could pass, sent again.**
        // `error.client_event_id` is the API's own correlation back to the
        // command that failed, and the command that matters here is the one
        // carrying an answer: an append over the 500-token cap is refused and
        // the person hears nothing. The clip is an estimate of somebody else's
        // tokenizer, so being refused is possible however careful it is, and
        // the answer has already been worked out — see `shorter`.
        const cause = error?.['client_event_id'];
        const refused = typeof cause === 'string' ? this.appended.get(cause) : undefined;
        if (refused !== undefined && typeof cause === 'string') this.appended.delete(cause);
        const again = refused !== undefined && this.shorter(refused, error);
        this.options.log.warn(
          {
            detail: error?.['message'],
            code: error?.['code'],
            param: error?.['param'],
            ...(refused !== undefined ? { cause } : {}),
          },
          again
            ? 'voice: the session refused an answer, so it is being sent again shorter'
            : refused !== undefined
              ? 'voice: the session refused an answer, so nothing was said'
              : 'voice: the session reported an error',
        );
        return;
      }
      default:
        // Everything else, the acknowledgements included. A stream that grows
        // an event must not break a conversation.
        return;
    }
  }

  /**
   * The cumulative seconds off a usage-carrying frame.
   *
   * **A snapshot, never an increment** — the API sends the total so far, which
   * is why this assigns rather than adds, and why a frame that carries no
   * number leaves the last one we saw standing.
   */
  private readSeconds(frame: Record<string, unknown>): void {
    const usage = frame['usage'] as Record<string, unknown> | undefined;
    const seconds = usage?.['seconds'];
    if (typeof seconds === 'number' && Number.isFinite(seconds)) this.seconds = seconds;
  }

  // ── Answering ──────────────────────────────────────────────────────────────

  /**
   * Hand a delegation to the assistant, and say the answer out loud.
   *
   * **`commentary` when it still matters and `thinking` when it does not.** The
   * API's guidance is not to announce an outdated result, and the case it is
   * written for is a lookup for Thursday landing after somebody said Friday. A
   * home is a little different: by the time the answer is here the thing has
   * *already been done*, so throwing it away would leave somebody not knowing.
   * A superseded answer is handed over as something the model should know
   * rather than something it should say — the rule kept, the fact not lost.
   */
  /**
   * What goes between the last thing said and this fragment.
   *
   * Nothing, normally — the deltas of one sentence already carry their own
   * spacing. A line break where the clock says there was a real pause, so a
   * request assembled from two utterances reads as two. Silent when either end
   * of the gap is unknown, which is the honest answer: a build of this API
   * that stops sending a timeline gets the behaviour it had before.
   */
  private separator(start: number | undefined, previousEnd: number | undefined): boolean {
    if (this.heard.length === 0) return true;
    if (start === undefined || previousEnd === undefined) return false;
    return start - previousEnd >= UTTERANCE_GAP_MS;
  }

  /** One fragment onto the thing being said, or a new thing said. */
  private hear(
    delta: string,
    start: number | undefined,
    end: number | undefined,
    previousEnd: number | undefined,
  ): void {
    const opens = this.separator(start, previousEnd);
    const newest = this.heard[this.heard.length - 1];
    if (opens || newest === undefined) {
      if (this.unsure && newest !== undefined) {
        // A pause seen on both sides of it, both after the line came back:
        // what came before it may have begun in the hole, and what follows
        // it did not. The first is let go and the request is whole again.
        this.heard = [];
        this.unsure = false;
      }
      this.heard.push({ text: delta, start, end, answered: false });
      // **Opening a new one is what retires the last**, and it has to be here
      // as well as on the voice's own speech: at the moment the voice answers,
      // the sentence it is answering is still the newest — which `retire`
      // never touches, since "one moment" is assistant speech landing after
      // the very request about to be delegated. It stops being the newest
      // exactly here.
      this.retire();
    } else {
      newest.text += delta;
      if (end !== undefined) newest.end = Math.max(newest.end ?? end, end);
    }
    this.bound();
  }

  /**
   * Mark what the voice has just answered by itself.
   *
   * **The newest thing said is never retired**, and that one line is what
   * makes this safe. The policy asks the model to say what it is doing
   * *before* it goes and does it, so "one moment" is assistant speech landing
   * a beat after the very request that is about to be delegated — retiring on
   * that would hand the agent an empty question. Anything older is a
   * different matter: the person moved on, and the only thing that can have
   * answered it in between is the voice, since a delegated round clears the
   * whole list when it is taken.
   *
   * It is a mark rather than a deletion because a retired utterance is still
   * *context* right up until the next one opens — and because `answer` is the
   * one place allowed to decide what a request is made of.
   */
  private retire(): void {
    const saidFrom = this.saidFrom;
    for (let index = 0; index < this.heard.length - 1; index += 1) {
      const utterance = this.heard[index];
      if (utterance === undefined || utterance.answered) continue;
      // With no timeline at all — a build of this API that stops sending one —
      // nothing is retired. The old behaviour, which is the conservative
      // direction: a request with too much context beats one with too little.
      if (saidFrom === undefined || utterance.end === undefined) continue;
      if (saidFrom >= utterance.end) utterance.answered = true;
    }
  }

  /** What one request is made of, newest kept, oldest dropped first. */
  private question(): string {
    // The newest is always in it — see `retire`. Everything before it is in
    // only if the voice did not already answer it.
    const kept = this.heard.filter(
      (utterance, index) => index === this.heard.length - 1 || !utterance.answered,
    );
    return kept
      .map((utterance) => utterance.text)
      .join('\n')
      .slice(-CONTEXT_CHARS)
      .trim();
  }

  /**
   * Keep what is remembered inside `CONTEXT_CHARS`, oldest dropped first.
   *
   * The bound used to be a `slice` on one string, which cut mid-word and could
   * leave an utterance headless. Whole utterances go instead, which is the
   * same rule said properly: the newest exchange is the one somebody is about
   * to refer to.
   */
  private bound(): void {
    let total = this.heard.reduce((sum, utterance) => sum + utterance.text.length, 0);
    while (total > CONTEXT_CHARS && this.heard.length > 1) {
      const dropped = this.heard.shift();
      total -= dropped?.text.length ?? 0;
    }
  }

  private async answer(delegationId: string, offset?: number): Promise<void> {
    if (this.claimed.has(delegationId)) return;
    this.claimed.add(delegationId);

    if (this.unsure) {
      // **Possibly half a request, so not carried out.** The person may have
      // begun it while the line was down — the replay brings back only its
      // last three seconds — and "the heater on" is the tail of "don't turn
      // the heater on" as easily as of "turn the heater on". Asking again
      // costs a sentence; a request carried out on half of itself is the
      // house doing something nobody asked for.
      this.unsure = false;
      this.heard = [];
      this.askedUntil = offset ?? this.latestEnd ?? this.latestStart;
      this.options.log.info('voice: a request may have begun while the line was down, so it was asked again');
      this.send('thinking', delegationId, SAY_IT_AGAIN);
      return;
    }

    const question = this.question();
    if (question === '') {
      // Nothing has been transcribed yet, so there is nothing this could be
      // about. The model carries on talking; a real request arrives with its
      // own delegation.
      this.options.log.debug('voice: a delegation arrived with nothing to hand over');
      return;
    }
    // Taken, so a second delegation about the same sentence does not run the
    // same job twice — and so the next request is assembled from what is said
    // next rather than from everything since the session opened.
    this.heard = [];
    // Where on the session's clock this was asked: the notice's own offset
    // when it carries one, and otherwise the furthest point anybody had been
    // transcribed to.
    this.askedUntil = offset ?? this.latestEnd ?? this.latestStart;
    const askedUntil = this.askedUntil;

    // See `PATIENCE_MS`: a round that outlives the phone's idle clock has to
    // say so, or the answer lands on a line that has already gone.
    const patience = setInterval(() => {
      this.send('commentary', delegationId, AWAY_TOO_LONG);
    }, PATIENCE_MS);
    patience.unref?.();

    let answer: string | null = null;
    try {
      answer = await this.options.host.askAloud({
        sessionId: this.options.sessionId,
        memberId: this.options.memberId,
        question,
      });
    } catch (error) {
      this.options.log.warn({ error }, 'voice: could not ask the home');
    } finally {
      clearInterval(patience);
    }

    if (answer === null || answer.trim() === '') {
      this.send('thinking', delegationId, 'That could not be worked out. Say so briefly.');
      return;
    }
    // **Superseded means the person started saying something new**, not that
    // more of the old sentence arrived. With no timeline at all — a build of
    // this API that stops sending one — it is spoken: the cost of a slightly
    // late sentence about something the hub has already done is far below the
    // cost of never hearing that it happened.
    const superseded =
      askedUntil !== undefined && this.latestStart !== undefined && this.latestStart > askedUntil;
    this.send(superseded ? 'thinking' : 'commentary', delegationId, answer);
  }

  /**
   * Put one append on the wire, held inside what one append may carry.
   *
   * **Two bounds, and the token one is the reason there are two.** Characters
   * were set from Cyrillic, and a Chinese, Japanese, Korean or Thai answer
   * reached the 500-token cap at about half of them — refused, and silent.
   * `clipToBound` holds it to `LIVE_APPEND_CHARS` *and* to a token budget
   * estimated from the worst side, and cuts at a sentence where one fits.
   *
   * What is remembered is the whole answer and the budget it was cut to, so a
   * refusal can cut the *answer* again rather than a clip of a clip.
   */
  private send(
    kind: 'commentary' | 'thinking',
    delegationId: string | null,
    content: string,
    budget: number = APPEND_TOKEN_BUDGET,
  ): void {
    this.sequence += 1;
    const eventId = `${kind}_${this.sequence}_${Date.now()}`;
    this.remember(eventId, { kind, delegationId, content, budget });
    this.options.send({
      type: `session.${kind}.append`,
      event_id: eventId,
      delegation_id: delegationId,
      content: clipToBound(content, { chars: LIVE_APPEND_CHARS, tokens: budget }),
    });
  }

  /**
   * Send a refused append again at half the budget, if that could change
   * anything. Whether it was sent.
   *
   * **Only where a shorter one is the fix.** An error that names a field other
   * than `content` — an unknown `delegation_id`, a session that is closing —
   * is refused just the same however short the answer, so it is let go. One
   * that names none, or names `content`, is the case worth another go: the API
   * does not promise how a refusal for length is spelt, and a bounded number of
   * shorter tries costs far less than a person hearing nothing.
   *
   * Halving is what bounds it (`APPEND_RETRY_FLOOR_TOKENS`), and an answer
   * already short enough to come out the same is not sent again at all.
   */
  private shorter(refused: SentAppend, error: Record<string, unknown> | undefined): boolean {
    const param = error?.['param'];
    if (typeof param === 'string' && !/(^|\.)content$/u.test(param)) return false;
    const budget = Math.floor(refused.budget / 2);
    if (budget < APPEND_RETRY_FLOOR_TOKENS) return false;
    const before = clipToBound(refused.content, { chars: LIVE_APPEND_CHARS, tokens: refused.budget });
    const after = clipToBound(refused.content, { chars: LIVE_APPEND_CHARS, tokens: budget });
    if (after.length === 0 || after.length >= before.length) return false;
    this.send(refused.kind, refused.delegationId, refused.content, budget);
    return true;
  }

  /**
   * The appends this session has sent, so a refusal can be named as one — and
   * sent again shorter, which is why the whole answer is kept with its id.
   *
   * Bounded, because it exists only to read an `error` arriving moments later
   * and a session is minutes long — the oldest entry is one nothing could
   * still be failing about.
   */
  private readonly appended = new Map<string, SentAppend>();

  private remember(eventId: string, append: SentAppend): void {
    this.appended.set(eventId, append);
    if (this.appended.size > APPENDS_REMEMBERED) {
      const oldest = this.appended.keys().next().value;
      if (oldest !== undefined) this.appended.delete(oldest);
    }
  }

  // ── Reattaching ────────────────────────────────────────────────────────────

  /**
   * The sideband is attached again after a drop of `gapMs`.
   *
   * **A drop inside the replay window lost nothing**: the attach replays the
   * last `LIVE_REPLAY_MS`, a delegation the drop swallowed arrives again and
   * is answered, and `replayed` keeps the rest from being read twice. A longer
   * one may have swallowed a request for good — the model asked for help, the
   * notice went to a socket that was not there, and nothing will ever answer
   * it — so the session is told, quietly, as `thinking` on no delegation: the
   * model is the only one who knows whether it is still waiting on anything,
   * and "has had no answer" is what keeps it from saying so about a request
   * the hub *did* answer.
   */
  reattached(gapMs: number): void {
    if (gapMs <= LIVE_REPLAY_MS) return;
    // **And what was heard before the drop is no longer a request.** The
    // person may have taken it back, changed it or finished it in the hole,
    // and a delegation the replay brings back would otherwise be answered
    // from the half of the conversation the hub happened to keep. So it goes,
    // and the next delegation is asked again rather than carried out — unless
    // a pause the hub saw both sides of says where a whole request began
    // (`hear`).
    this.heard = [];
    this.unsure = true;
    this.send('thinking', null, LINK_WAS_DOWN);
  }

  /**
   * Whether this frame has been read already, remembering it if not.
   *
   * Every attach replays the last few seconds **with their original
   * `event_id`s**, and the API's advice is to deduplicate by it, "especially
   * after reconnecting". Without it a reattach would append the person's last
   * few words to what they are saying a second time, and retry a refusal
   * twice. A transcript fragment with no id falls back to its place on the
   * session clock, which no two different fragments share; anything else with
   * no id is read as it comes — a delegation is guarded by `claimed`, and a
   * usage snapshot read twice is the same snapshot.
   */
  private replayed(frame: Record<string, unknown>, type: string): boolean {
    const key = replayKey(frame, type);
    if (key === undefined) return false;
    if (this.seen.has(key)) return true;
    this.seen.add(key);
    if (this.seen.size > EVENTS_REMEMBERED) {
      const oldest = this.seen.values().next().value;
      if (oldest !== undefined) this.seen.delete(oldest);
    }
    return false;
  }

  /**
   * Say the line has closed, **once**, and what it cost if the session said.
   *
   * A session that closes twice — the event, then the socket — must not be
   * billed twice, and one that ends without ever saying what it cost records
   * nothing rather than guessing.
   *
   * **But it is still told, which is the half that was missing.**
   * `session.usage.updated` arrives about once a minute, so a session that ran
   * for forty seconds and then dropped — a phone force-quit, a train tunnel —
   * never carried a number at all, and the early return meant the host was
   * never told the line had gone either. What the host hangs off that is
   * whether the conversation is still being *spoken* to, so the mark stayed
   * and a follow-up typed into it hours later was logged as speech. Zero is
   * the honest number for a line nobody could measure, and the host writes no
   * row for it.
   */
  async settle(): Promise<void> {
    if (this.spent) return;
    this.spent = true;
    try {
      await this.options.host.recordVoiceSpend({
        sessionId: this.options.sessionId,
        seconds: this.seconds ?? 0,
      });
    } catch (error) {
      this.options.log.warn({ error }, 'voice: could not record what a session cost');
    }
  }
}

/**
 * What the voice is given to say while the house is still being asked.
 *
 * Deliberately **not** a claim about what is happening — the hub knows a round
 * is running and nothing more, and "checking the kitchen light" would be a
 * sentence invented here about a tool call nobody here can see. The one true
 * thing is that it is taking a while, so that is what is said.
 */
const AWAY_TOO_LONG = 'This is taking longer than usual. Still working on it — say so briefly.';

/**
 * What the voice is told after a drop long enough to have lost a request.
 *
 * Quiet context rather than something to say: only the model knows whether it
 * is still waiting on anything, and a session that was not will carry on as
 * if nothing happened — which, for it, is true.
 */
const LINK_WAS_DOWN =
  'The connection between this conversation and the home dropped for a few seconds and is back. ' +
  'A request made in that time may not have reached the home. If the person asked for something ' +
  'and has had no answer, tell them briefly it may not have gone through and ask them to say it again.';

/**
 * What a delegation that may have begun while the line was down is answered
 * with, in place of carrying it out.
 */
const SAY_IT_AGAIN =
  'Part of what the person said did not reach the home while the connection was down, so nothing was done. ' +
  'Ask them, briefly, to say the whole request again.';

/** One append as it was asked for, before it was cut to fit. */
interface SentAppend {
  kind: 'commentary' | 'thinking';
  delegationId: string | null;
  content: string;
  /** The estimated-token budget it was cut to. */
  budget: number;
}

/** What tells this frame from a replay of it — see `VoiceDelegation.replayed`. */
function replayKey(frame: Record<string, unknown>, type: string): string | undefined {
  const id = frame['event_id'];
  if (typeof id === 'string' && id.length > 0) return `id:${id}`;
  if (type !== LIVE_EVENTS.heard && type !== LIVE_EVENTS.said) return undefined;
  const start = finite(frame['start_ms']);
  const end = finite(frame['end_ms']);
  const delta = frame['delta'];
  if (start === undefined || end === undefined || typeof delta !== 'string') return undefined;
  return `${type}@${start}-${end}:${delta}`;
}

/** A number the frame actually carried, or nothing. */
function finite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/**
 * The frame's `type`, off a bounded prefix.
 *
 * **The point is deciding what to ignore without parsing it.** JSON does not
 * promise field order, so a frame whose `type` is not in the prefix falls
 * through to `undefined` and the caller parses properly; every frame this API
 * actually sends puts `type` first.
 */
export function frameType(raw: string): string | undefined {
  const match = /"type"\s*:\s*"([^"]+)"/.exec(raw.slice(0, TYPE_SCAN_CHARS));
  return match?.[1];
}
