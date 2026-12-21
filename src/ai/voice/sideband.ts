import WebSocket from 'ws';
import type { Logger } from '../../logging.js';
import { liveSidebandUrl, SIDEBAND_MAX_SECONDS } from './live-wire.js';
import { VoiceDelegation, type VoiceDelegationHost } from './delegation.js';

/**
 * The hub's own connection to a live voice session, beside the phone's.
 *
 * **This is where the delegation loop belongs, and it took three goes to see
 * it.** GPT-Live's client delegation says "I need help" and nothing else, so
 * somebody has to assemble the request from the transcript and answer it. That
 * was the phone, which meant every spoken request went OpenAI → phone → hub →
 * phone → OpenAI: two LAN legs added to the one thing on this surface that is
 * measured in how quickly a lamp goes off. A **sideband** attaches a second
 * connection to the *same* session from here, so the request never leaves the
 * machine that can answer it.
 *
 * **This file is only the socket.** What the frames mean — the delegations, the
 * transcript, the usage, and the audio that is dropped before it is parsed —
 * is `VoiceDelegation` in `delegation.ts`, for the reason `settling.ts` is its
 * own file next door to `@matter/main`: reading those rules through this one
 * means dialling `api.openai.com`, so they would be rules no test could reach.
 * Here: attach, hand every frame over, put a frame on the wire when asked,
 * **attach again when the line drops**, and make sure what the line cost is
 * written down once the session is really over.
 *
 * **A drop is not the end of the conversation, and treating it as one was a
 * silent failure.** The phone's audio is on its own WebRTC connection, so when
 * this socket goes — a blip on the home's uplink, a load balancer recycling a
 * connection — the person goes on talking and the voice goes on answering.
 * What stops is the house: the model asks for help, the notice reaches nobody,
 * and "one moment" is followed by nothing, every time, until the page is
 * closed. So an unexpected close attaches again, on a short backoff
 * (`REATTACH_DELAYS_MS`), and the API is built for it: each attach replays the
 * last three seconds, which brings back a delegation the drop swallowed, and
 * `VoiceDelegation` drops what it has already read. Frames the hub wants to
 * send while the line is down wait for it (`OUTBOX_MAX`), so an answer that
 * lands mid-drop is still said. Three things end it for good: `close()` (the
 * session said `session.closed`, the conversation moved on, the ceiling), a
 * refusal that will not change (`permanentRefusal` — the session is gone, the
 * key is no good), and running out of attempts. Only then is the line settled.
 *
 * **And nothing here parses a frame on its way through.** A sideband is sent a
 * reflected copy of the audio in both directions — a megabit a second of
 * base64 PCM16, replayed on every attach as well (`LIVE_AUDIO_EVENTS`) — and
 * the prefix scan in `VoiceDelegation.read` is what drops it unparsed.
 */

export type { VoiceDelegationHost as VoiceSidebandHost } from './delegation.js';

export interface VoiceSidebandOptions {
  /** OpenAI's own id for the live session, from the creation response. */
  liveSessionId: string;
  /** The assistant conversation this session writes into. */
  sessionId: string;
  /** Whose conversation it is — the member whose phone is holding the audio. */
  memberId: string;
  /** The home's OpenAI key. Used to attach and never returned. */
  secret: string;
  host: VoiceDelegationHost;
  log: Logger;
  /**
   * Where to attach. The running session's own address unless a suite points
   * it at a server of its own — the only way a reattach can be tested without
   * dialling `api.openai.com`.
   */
  url?: string | undefined;
  /** How long before each attempt to attach again; its length is how many. */
  reattachDelaysMs?: readonly number[] | undefined;
}

/** The ceiling, in the units a timer takes. `live-wire.ts` owns the number,
 *  because what is billed is clamped to the same one. */
const SIDEBAND_MAX_MS = SIDEBAND_MAX_SECONDS * 1000;

/**
 * How long to wait before each attempt to attach again.
 *
 * **The first is almost at once, because the replay window is three seconds**
 * (`LIVE_REPLAY_MS`): a drop healed inside it loses nothing at all, and one
 * healed after it may have lost a request. Then it backs off, as the API asks
 * of an attach that answers `503`, to about twenty seconds in all — inside the
 * minute the phone waits in silence before it hangs up, which is the longest
 * anybody is still standing there.
 */
const REATTACH_DELAYS_MS: readonly number[] = [250, 500, 1_000, 2_000, 4_000, 4_000, 4_000, 4_000];

/**
 * How long a connection has to have stayed up to count as a success.
 *
 * Resetting the count on `open` alone would loop for ever against a session
 * that accepts an attach and drops it at once; a connection that held for
 * this long is one the next drop is a new problem for.
 */
const STEADY_MS = 10_000;

/**
 * How many frames wait for the line while it is down. An answer and the
 * "still working" notes around it is a handful; anything past this is a drop
 * long enough that the oldest of them is no longer worth saying.
 */
const OUTBOX_MAX = 16;

export class VoiceSideband {
  private socket: WebSocket | undefined;
  private ceiling: NodeJS.Timeout | undefined;
  private retry: NodeJS.Timeout | undefined;
  /** `close()` has run: nothing reattaches, sends or settles again. */
  private ended = false;
  /** Attempts since the line last held (`STEADY_MS`). */
  private failures = 0;
  /** When the line went, while it is down. */
  private droppedAt: number | undefined;
  private outbox: Record<string, unknown>[] = [];
  private readonly delegation: VoiceDelegation;

  constructor(private readonly options: VoiceSidebandOptions) {
    this.delegation = new VoiceDelegation({
      sessionId: options.sessionId,
      memberId: options.memberId,
      host: options.host,
      log: options.log,
      send: (frame) => this.put(frame),
      close: () => this.close(),
    });
  }

  /**
   * Attach to the running session.
   *
   * Nothing is sent to configure it: the session was created over HTTP with
   * the whole configuration, and the API is explicit that an attached socket
   * must not send `session.start` again.
   */
  attach(): void {
    if (this.socket || this.ended) return;
    this.connect();

    this.ceiling = setTimeout(() => {
      this.options.log.warn('voice: a sideband outlived its ceiling');
      this.close();
    }, SIDEBAND_MAX_MS);
    this.ceiling.unref?.();
  }

  /**
   * Let the session go, **for good**: nothing reattaches after this, and the
   * line is settled — with the last usage seen, which is the API's own advice
   * for a connection that ends before `session.closed`.
   */
  close(): void {
    this.ended = true;
    if (this.ceiling) clearTimeout(this.ceiling);
    this.ceiling = undefined;
    if (this.retry) clearTimeout(this.retry);
    this.retry = undefined;
    this.outbox = [];
    const socket = this.socket;
    this.socket = undefined;
    socket?.close();
    void this.delegation.settle();
  }

  /**
   * One connection onto the session. Every handler asks whether its socket is
   * still *the* socket, so a connection being replaced can never speak for the
   * one replacing it.
   */
  private connect(): void {
    const socket = new WebSocket(this.options.url ?? liveSidebandUrl(this.options.liveSessionId), {
      headers: { authorization: `Bearer ${this.options.secret}` },
    });
    this.socket = socket;
    let openedAt: number | undefined;
    let refusedWith: number | undefined;

    socket.on('open', () => {
      if (socket !== this.socket) return;
      openedAt = Date.now();
      const droppedAt = this.droppedAt;
      this.droppedAt = undefined;
      // What waited for the line first, then — after a long drop — the note
      // that a request may have been lost: an answer that did arrive is then
      // already in the session when the model reads it.
      this.flush();
      if (droppedAt !== undefined) {
        const gapMs = openedAt - droppedAt;
        this.options.log.info({ gapMs }, 'voice: the sideband is attached again');
        this.delegation.reattached(gapMs);
      }
    });
    socket.on('message', (data: WebSocket.RawData) => {
      if (socket !== this.socket) return;
      this.delegation.read(typeof data === 'string' ? data : data.toString('utf8'));
    });
    socket.on('error', (error: Error) => {
      if (socket !== this.socket || this.ended) return;
      refusedWith = refusalStatus(error) ?? refusedWith;
      this.options.log.warn({ error }, 'voice: the sideband failed');
    });
    socket.on('close', (code: number) => {
      if (socket !== this.socket) return;
      this.socket = undefined;
      if (this.ended) return;
      if (openedAt !== undefined && Date.now() - openedAt >= STEADY_MS) this.failures = 0;
      this.dropped(code, refusedWith);
    });
  }

  /** The line went without `close()`: attach again, or let it go for good. */
  private dropped(code: number, refusedWith: number | undefined): void {
    const delays = this.options.reattachDelaysMs ?? REATTACH_DELAYS_MS;
    const permanent = refusedWith !== undefined && permanentRefusal(refusedWith);
    if (permanent || this.failures >= delays.length) {
      this.options.log.warn(
        { code, status: refusedWith, attempts: this.failures },
        permanent
          ? 'voice: the session refused the sideband, so the house can no longer answer it'
          : 'voice: the sideband could not be attached again, so the house can no longer answer it',
      );
      this.close();
      return;
    }
    this.droppedAt ??= Date.now();
    const delayMs = delays[this.failures] ?? 0;
    this.failures += 1;
    this.options.log.warn(
      { code, status: refusedWith, attempt: this.failures, delayMs },
      'voice: the sideband dropped, so it is attaching again',
    );
    this.retry = setTimeout(() => {
      this.retry = undefined;
      if (!this.ended) this.connect();
    }, delayMs);
    this.retry.unref?.();
  }

  /**
   * A frame on the wire, or waiting for it while the line is down.
   *
   * **Waiting is what makes a drop survivable rather than merely survived**: an
   * answer the house worked out while the socket was gone is the very thing
   * the person is standing there for, and dropping it on the floor would make
   * the reattach a formality.
   */
  private put(frame: Record<string, unknown>): void {
    if (this.ended) return;
    if (this.socket?.readyState === WebSocket.OPEN) {
      this.socket.send(JSON.stringify(frame));
      return;
    }
    this.outbox.push(frame);
    if (this.outbox.length > OUTBOX_MAX) this.outbox.shift();
  }

  private flush(): void {
    const waiting = this.outbox;
    this.outbox = [];
    for (const frame of waiting) this.put(frame);
  }
}

/**
 * The HTTP status an attach was refused with, off `ws`'s own error — the one
 * place the library says it, short of taking over the handshake.
 */
function refusalStatus(error: Error): number | undefined {
  const match = /Unexpected server response: (\d{3})/u.exec(error.message);
  return match?.[1] !== undefined ? Number(match[1]) : undefined;
}

/**
 * Whether a refused attach would be refused again however long we waited.
 *
 * A 4xx is about the request — the session has ended, the key no longer works
 * — except a timeout and a rate limit, which are about the moment. A 5xx, and
 * anything with no status at all (a reset, a DNS failure, a socket that simply
 * went), is worth another try.
 */
function permanentRefusal(status: number): boolean {
  return status >= 400 && status < 500 && status !== 408 && status !== 429;
}

/**
 * The sidebands this process is holding, one per live voice session.
 *
 * **A module-level registry rather than a service threaded through `ApiDeps`**,
 * and that is a deliberate trade. One hub is one home and one process, so
 * there is exactly one of these however it is passed; and every field added to
 * `ApiDeps` is a field two `buildServer` call sites in `test/` have to learn
 * about — which has already cost this repository a CI failure that read as
 * `list.map is not a function` a hundred lines from its cause. What is stored
 * is a socket per *open conversation*, closed when the session ends and
 * replaced when one is reopened, so it cannot grow.
 */
const attached = new Map<string, VoiceSideband>();

/** Attach one, replacing any this conversation was already holding. */
export function attachSideband(options: VoiceSidebandOptions): void {
  attached.get(options.sessionId)?.close();
  const sideband = new VoiceSideband(options);
  attached.set(options.sessionId, sideband);
  sideband.attach();
}

/** Let one go — the hub shutting down, or a conversation being closed. */
export function detachSideband(sessionId: string): void {
  attached.get(sessionId)?.close();
  attached.delete(sessionId);
}

/** Let all of them go. For shutdown, and for a suite that opened one. */
export function detachAllSidebands(): void {
  for (const sideband of attached.values()) sideband.close();
  attached.clear();
}
