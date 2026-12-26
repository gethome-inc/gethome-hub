import type { PanelDraftEvent } from '../../core/bus.js';
import type { PanelUses } from '../../panels/store.js';
import type { ChatWriting } from './agent-loop.js';

/**
 * A panel while the model is still writing it.
 *
 * **What makes a panel is the slowest part of the round that makes it**: tens
 * of seconds of markup, in one argument of one tool call, during which nothing
 * else in the round says a word. The vendors stream that argument as it is
 * written — as pieces of JSON text — so the app can watch the panel take shape
 * instead of a spinner (the kit's `Making`, `js/12-generate.js`).
 *
 * **The whole text so far, every time, and seldom.** A frame that carried only
 * the new piece would leave a hole in the markup of a phone that missed one,
 * and markup with a hole in it is another panel; the whole of it mends itself
 * at the next frame. It is a few hundred characters for a panel made of the
 * kit, and the longest one is sent the least often (`dueAfter`).
 */

/** The string a JSON object holds under `key`, as far as the text has got. */
export function partialString(json: string, key: string): { value: string; whole: boolean } | undefined {
  let at = 0;
  const space = (): void => {
    while (at < json.length && ' \n\r\t,'.includes(json[at]!)) at += 1;
  };
  /** The string that opens at `at`, decoded; `whole` once its closing quote is there. */
  const string = (): { value: string; whole: boolean } => {
    let value = '';
    at += 1;
    while (at < json.length) {
      const char = json[at]!;
      if (char === '"') {
        at += 1;
        return { value, whole: true };
      }
      if (char !== '\\') {
        value += char;
        at += 1;
        continue;
      }
      const escaped = json[at + 1];
      // An escape cut off in the middle is the next piece's to finish.
      if (escaped === undefined) return { value, whole: false };
      if (escaped === 'u') {
        const code = json.slice(at + 2, at + 6);
        if (code.length < 4) return { value, whole: false };
        value += String.fromCharCode(Number.parseInt(code, 16));
        at += 6;
        continue;
      }
      value += { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' }[escaped] ?? escaped;
      at += 2;
    }
    return { value, whole: false };
  };

  space();
  if (json[at] !== '{') return undefined;
  at += 1;
  for (;;) {
    space();
    if (json[at] !== '"') return undefined;
    const name = string();
    if (!name.whole) return undefined;
    space();
    if (json[at] !== ':') return undefined;
    at += 1;
    space();
    if (json[at] === '"') {
      const found = string();
      // Half of a pair of surrogates is not a character yet.
      const value = found.whole ? found.value : found.value.replace(/[\uD800-\uDBFF]$/, '');
      if (name.value === key) return { value, whole: found.whole };
      if (!found.whole) return undefined;
      continue;
    }
    // Any other value is walked over: its strings, and its depth.
    let depth = 0;
    while (at < json.length) {
      const char = json[at]!;
      if (char === '"') {
        if (!string().whole) return undefined;
        continue;
      }
      if (char === '{' || char === '[') depth += 1;
      if (char === '}' || char === ']') {
        if (depth === 0) return undefined;
        depth -= 1;
      }
      if (char === ',' && depth === 0) break;
      at += 1;
    }
    if (at >= json.length) return undefined;
  }
}

/** How long to leave between two frames of markup this long: about 40 KB a second, and never under 150 ms. */
export function dueAfter(length: number): number {
  return Math.max(150, Math.round(length / 40));
}

type Draft = Omit<PanelDraftEvent, 'surface' | 'sessionId' | 'memberId' | 'at'>;

/** A panel as the hub kept it: what a page needs to load it and draw its card. */
export interface KeptPanel {
  place: string;
  panelId: string;
  version: number;
  title: string;
  height: number;
  /** How many things in it will not work as written. */
  problems: number;
  /** What it reads and works, for one that is not a device's own: what an app hands its page. */
  uses?: PanelUses;
  /** What it says, in words: the row's own text, for whatever cannot draw one. */
  words: string;
  /** The device it is for, by name; absent for the home's own, and in a chat. */
  deviceName?: string;
  /** What this version changed. */
  note?: string;
}

/** One round's drafts: what a call has written so far, let through no faster than a page can use it. */
export class PanelDrafts {
  private readonly sent = new Map<string, { at: number; html: string }>();
  /** The newest frame, for a socket that joins the round part-way. */
  latest: Draft | undefined;

  constructor(
    private readonly emit: (draft: Draft) => void,
    private readonly now: () => number = Date.now,
  ) {}

  /** More of a call's arguments. Says nothing until there is markup to draw. */
  wrote(call: ChatWriting): void {
    const before = this.sent.get(call.callId);
    if (before !== undefined && this.now() - before.at < dueAfter(call.input.length)) return;
    const html = partialString(call.input, 'html');
    if (html === undefined || html.value.trim().length === 0 || html.value === before?.html) return;
    this.sent.set(call.callId, { at: this.now(), html: html.value });
    const field = (key: string): string | undefined => {
      const found = partialString(call.input, key);
      return found?.whole === true && found.value.length > 0 ? found.value : undefined;
    };
    const place = field('place');
    const panelId = field('panelId');
    const title = field('title');
    this.say({
      callId: call.callId,
      html: html.value,
      ...(place !== undefined ? { place } : {}),
      ...(panelId !== undefined ? { panelId } : {}),
      ...(title !== undefined ? { title } : {}),
    });
  }

  /** The call is over: what it kept, or that it kept nothing. */
  finished(callId: string, kept: KeptPanel | null): void {
    if (kept === null) return this.say({ callId, dropped: true });
    const { place, panelId, version, title, height, problems, uses } = kept;
    this.say({ callId, place, panelId, version, title, height, problems, ...(uses !== undefined ? { uses } : {}) });
  }

  private say(draft: Draft): void {
    this.latest = draft;
    this.emit(draft);
  }
}
