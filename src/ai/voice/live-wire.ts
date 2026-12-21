/**
 * The GPT-Live wire, and **the only place in this repository that names one of
 * its fields**.
 *
 * That is a deliberate containment rather than tidiness. The API is weeks old,
 * its shape is the one thing on this surface nobody can check by running the
 * suite, and it has already been got wrong twice here — so every constant and
 * every key lives in this file, the app's own `LiveWire.swift` is its mirror,
 * and a field that turns out different is one edit in one place rather than a
 * hunt through an audio pipeline.
 *
 * **GPT-Live is not the Realtime API with a different model id.** The first
 * phone to dial got `Model "gpt-live-1" is not supported in realtime mode`, and
 * the mistake was reading that as a wrong model. It is not: `gpt-live-1` is
 * right, and so is the $0.05 a minute below. The *mode* was wrong — this is a
 * different endpoint family, and four things about it change the design rather
 * than a field name:
 *
 * - **A session is created over HTTP**, here, with the project key. The client
 *   is handed an answer to its own connection offer and never a credential.
 * - **Tools are gone; delegation replaces them.** The model makes no structured
 *   function calls. `session.delegation.created` carries an id, a target and a
 *   timing offset — *no request text, no tool name, no parsed arguments* — and
 *   the client answers with `session.commentary.append`,
 *   `session.thinking.append` or `session.instructions.append`, each carrying
 *   that `delegation_id`.
 * - **There is no manual turn control and no turn-completed event.** Audio
 *   streams continuously, the model decides when to speak, and nothing marks
 *   the end of a spoken reply — transcript rows are assembled from fragments
 *   by the client, on a gap it chooses.
 * - **Transcription is native**, so there is no transcription model to name.
 *
 * **And the transport is WebRTC, which is the API's own answer rather than a
 * preference.** Live has two: a primary WebSocket at
 * `wss://api.openai.com/v1/live/sessions`, authenticated with the **project
 * API key** and documented "for server-side audio integrations", and WebRTC,
 * documented for "browser and mobile applications". There is no ephemeral
 * client secret anywhere in the family — the thing Realtime had, and the thing
 * the first version of this file was built on. So a phone cannot hold a Live
 * WebSocket without holding the home's key, which is the one rule this whole
 * surface exists to keep. WebRTC is what makes the split possible at all: the
 * hub does the offer/answer exchange with the key, and the phone ends up
 * holding an audio connection it was never given a credential for.
 *
 * It is also the better transport by some distance, which is a bonus rather
 * than the argument. A WebSocket carries 24 kHz PCM16 as base64 over TCP —
 * about 64 kB a second, with head-of-line blocking, retransmission instead of
 * concealment, and no congestion control; WebRTC carries Opus over SRTP at a
 * twentieth of that, with a jitter buffer, packet-loss concealment and
 * congestion control, on a path built for conversation.
 */

/**
 * The live voice model.
 *
 * `gpt-live-1.1` since December 2026: OpenAI retires `gpt-live-1` on
 * 1 June 2027, and 1.1 is the same endpoint, the same session and the same
 * $0.05 a minute, with better transcription and a steadier voice across
 * languages. A hub on an older build keeps asking for `gpt-live-1` until it
 * updates, and its voice stops on that date; no app build names the model, so
 * nothing on a phone has to change.
 */
export const LIVE_MODEL = 'gpt-live-1.1';

/**
 * Where a live session is created — one route for both transports.
 *
 * For WebRTC this is a `POST` carrying the session **and the client's own SDP
 * offer**, answered with an SDP answer and the session's id. Authenticated
 * with the home's key, here, which is the whole point.
 */
export const LIVE_SESSIONS_URL = 'https://api.openai.com/v1/live/sessions';

/**
 * Where the hub attaches its own connection to a running session.
 *
 * A **sideband**: a second socket onto the *same* session, authenticated with
 * the home's key, carrying every event the phone's data channel carries and
 * accepting every command. It is what lets the delegation loop live here
 * rather than on the phone — see `sideband.ts`. The session must already be
 * running: an attached socket never sends `session.start`.
 */
export function liveSidebandUrl(liveSessionId: string): string {
  return `wss://api.openai.com/v1/live/sessions/${encodeURIComponent(liveSessionId)}/attach`;
}

/** The events the hub acts on, off its sideband. */
export const LIVE_EVENTS = {
  /** A fragment of what the person is saying. **Not a turn** — there is no
   *  event that is, so a request is assembled from these. */
  heard: 'session.input_transcript.delta',
  /** A fragment of what the assistant is saying. */
  said: 'session.output_transcript.delta',
  /** The model wants help, and has said nothing about what with. */
  delegated: 'session.delegation.created',
  /** Cumulative seconds on the line. A snapshot, not an increment. */
  usage: 'session.usage.updated',
  /** Finalised, with the last word on usage and a reason. */
  closed: 'session.closed',
  error: 'error',
} as const;

/**
 * The two audio events, dropped before they are parsed.
 *
 * **A sideband is sent them, and this guard is what makes attaching
 * affordable on a Pi.** The server-side controls guide says it in as many
 * words: a sideband "receives copies of input and output audio, including
 * audio in the replay window", as base64 PCM16 at 24 kHz whatever the primary
 * transport — so a WebRTC session's media stays on its track *and* is
 * reflected here as JSON, about a megabit a second across both directions.
 * (The reference marks the two events "WebSocket only" because that is the
 * only *primary* transport that carries them, which is what this comment once
 * misread as "never on a sideband".)
 *
 * Every reattach replays the last `LIVE_REPLAY_MS` of them too, which is the
 * one burst on this surface worth a bounded prefix scan rather than a parse.
 * Neither carries an `event_id`, so dropping them first also keeps them out of
 * `VoiceDelegation`'s replay bookkeeping.
 */
export const LIVE_AUDIO_EVENTS: ReadonlySet<string> = new Set([
  'session.input_audio.append',
  'session.output_audio.delta',
]);

/**
 * Audio, and **WebRTC negotiates it rather than being told.**
 *
 * `session.audio.format` is a WebSocket field and WebRTC *rejects* it, so the
 * config below deliberately carries none. This number is still the contract
 * with the app: it is the rate the session runs at, and the app's audio graph
 * is pointed at it. A mismatch is not an error anywhere — it is a conversation
 * that sounds like a chipmunk.
 */
export const LIVE_AUDIO_RATE = 24_000;

/**
 * What a minute on the line costs, and **it is the voice layer alone**.
 *
 * $0.05 a minute, billed per second. Whatever model does the thinking behind it
 * is billed on top and is already recorded by `ChatRuntime.bank` as an ordinary
 * `assist` row — so a home that asks what it spent gets two numbers for one
 * conversation, which is the honest answer rather than an accident.
 *
 * **Active time includes silence.** The meter runs while the person speaks,
 * while the assistant speaks, while neither does, and while the backend is
 * working — which is the whole reason the app closes an idle session rather
 * than leaving one open behind a page somebody walked away from.
 */
export const LIVE_USD_PER_MINUTE = 0.05;

/** The voice it speaks in. One, chosen here, because it is the home's. */
export const LIVE_VOICE = 'marin';

/**
 * How much prior conversation a session opens on.
 *
 * The API's own caps are 128 messages and 8,192 combined tokens, and this is
 * well inside the first — **deliberately, because the live model's context
 * window is small** and the prompting guide says so in as many words. What this
 * is for is the last exchange or two: somebody typed a question, then pressed
 * the microphone to carry it on out loud. A transcript a fortnight deep seeded
 * into a voice session is money spent on context nobody is about to refer to.
 *
 * **A count alone does not keep the second cap, which is the bug this pair
 * replaced.** The other cap is on *tokens*, and a transcript row holds up to
 * 4,000 characters — so a dozen long answers cleared twelve messages easily and
 * sailed past 8,192 tokens, and the session creation is then refused outright.
 * That failure is the worst shape one can take here: it is not a bad answer, it
 * is `502 voice_unavailable` **every time** on that conversation, because the
 * history that caused it is the same history on the next try.
 */
export const LIVE_HISTORY_MESSAGES = 12;

/**
 * How much of one prior message is carried, and how much of all of them.
 *
 * `LIVE_APPEND_CHARS`'s reasoning applied to the other cap, and for the same
 * reason it had to be: four characters to the token is English, Cyrillic runs
 * closer to two, so a budget set in characters has to clear the cap in the
 * worse script or it falls on exactly the homes least likely to be testing it.
 * Six thousand characters is about three thousand tokens of Cyrillic and half
 * that of English — comfortably inside 8,192 either way, with room for the
 * API's own per-message overhead.
 *
 * Two bounds rather than one, because they answer different failures: the
 * per-message clip stops a single long answer eating the whole budget and
 * leaving the actual question out of it, and the total is what the API is
 * counting. Oldest is dropped first, which is the same rule
 * `VoiceDelegation`'s `CONTEXT_CHARS` follows — the newest exchange is the one
 * somebody is about to refer to.
 *
 * Characters rather than tokens because nothing here counts tokens, and the
 * conservative direction is the one where a session opens knowing slightly
 * less.
 */
export const LIVE_HISTORY_CHARS = 6_000;

/** @see LIVE_HISTORY_CHARS */
export const LIVE_HISTORY_MESSAGE_CHARS = 1_200;

/**
 * The same two bounds in *estimated* tokens (`token-estimate.ts`), and both
 * pairs have to hold.
 *
 * Characters alone were set from Cyrillic, and Cyrillic is not the worst
 * script a home can speak: Chinese, Japanese, Korean and Thai run at about a
 * token a character or more, so six thousand of them is past 8,192 tokens
 * before any per-message overhead — and the refusal is `502
 * voice_unavailable` on every attempt for that conversation, since the
 * history that caused it is the same history next time. In Latin and Cyrillic
 * text these never bind before the character bounds do, so nothing changes
 * for a home that was already working.
 */
export const LIVE_HISTORY_TOKENS = 6_000;

/** @see LIVE_HISTORY_TOKENS */
export const LIVE_HISTORY_MESSAGE_TOKENS = 1_200;

/**
 * How long one piece of context handed to a running session may be.
 *
 * The three append events take at most **500 tokens** of plain string, and an
 * append over that is refused — which on this surface is not an error anybody
 * sees, it is a person standing in a room hearing nothing back. So the bound is
 * set from the *worst* side rather than the average one.
 *
 * It was 1,800, from four characters to the token, which is English. Cyrillic
 * runs closer to two, so a Russian home's answer hit the cap at about half the
 * length an English one did and the refusal fell on exactly the homes least
 * likely to be testing this. Nine hundred is inside 500 tokens in either
 * script, and it is still around fifteen seconds of speech — far more than a
 * spoken answer should be, now that the backend is told it is being spoken to
 * (`assistantSystemPrompt`'s *SOMETIMES YOU ARE BEING SPOKEN TO*).
 *
 * **Characters alone were not enough, and that was the bug.** Nine hundred
 * was set from Cyrillic, which is not the worst script a home can speak:
 * Chinese, Japanese, Korean and Thai run at about a token a character or more,
 * so nine hundred of them is nearly twice the cap, and an emoji is two or
 * three tokens on its own. So an append is held to this *and* to
 * `LIVE_APPEND_TOKENS` as `token-estimate.ts` counts them — in Latin and
 * Cyrillic text this bound is the one that binds, exactly as before — and a
 * refusal that happens anyway is sent again shorter (`VoiceDelegation`),
 * because an estimate is an estimate and the cost of being wrong is silence.
 */
export const LIVE_APPEND_CHARS = 900;

/**
 * The API's own cap on one `session.*.append`, in tokens.
 *
 * Nothing here can count the live model's tokens, so this is the number an
 * estimate is measured against rather than one anything is measured *in*;
 * `VoiceDelegation` aims a tenth below it to leave the estimate room.
 */
export const LIVE_APPEND_TOKENS = 500;

/**
 * How much a sideband is sent again each time it attaches, in milliseconds.
 *
 * "Each time you attach, the sideband first replays events from the preceding
 * 3 seconds, then continues with new events", with their original `event_id`
 * — which is what makes reattaching after a drop worth doing (a delegation the
 * drop swallowed arrives again) and what makes reading those events twice the
 * thing to guard against (`VoiceDelegation`'s replay bookkeeping). A gap
 * longer than this is one whose events are gone for good.
 */
export const LIVE_REPLAY_MS = 3_000;

/**
 * How long one attached sideband may live, in seconds.
 *
 * A bound rather than a policy: the session itself expires, the phone closes
 * it, or the connection drops — all three end it sooner. What the ceiling
 * stops is a socket held for ever against a session nobody told us about, on a
 * board that measures its memory in hundreds of megabytes.
 *
 * It lives here rather than in `sideband.ts` because `AssistantChat` clamps
 * what it writes into the ledger to the same figure: the sideband is what
 * reads the usage, so nothing can be billed for longer than it stayed
 * attached, and two numbers for that would eventually disagree.
 */
export const SIDEBAND_MAX_SECONDS = 60 * 60;

/** A message a session opens knowing about. */
export interface LiveHistoryMessage {
  type: 'message';
  role: 'developer' | 'user' | 'assistant';
  content: [{ type: 'input_text' | 'output_text'; text: string }];
}

/**
 * The session the phone is about to hold, built entirely by the hub.
 *
 * `delegation: { type: 'client' }` is the whole architecture in one field: the
 * voice asks *this hub* for help rather than a model OpenAI hosts, so the home
 * keeps its own agent, its own tools, its own transcript and whichever provider
 * it picked. The alternative — `responses` — hands task reasoning to a hosted
 * OpenAI model, which would quietly make the home's model choice not apply the
 * moment somebody started talking.
 *
 * No `audio.format`: WebRTC negotiates its own and refuses the field.
 */
export interface LiveSessionConfig {
  model: string;
  instructions: string;
  input: LiveHistoryMessage[];
  audio: { output: { voice: string } };
  delegation: { type: 'client' };
}

/** What the hub posts: the session, and the phone's own connection offer. */
export interface LiveWebRtcRequest {
  session: LiveSessionConfig;
  transport: { type: 'webrtc'; sdp: string };
}
