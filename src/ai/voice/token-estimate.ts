/**
 * How many tokens a piece of text will cost the live model, **estimated from
 * the side where being wrong is a shorter sentence rather than silence**.
 *
 * Nothing on the hub can run the live model's tokenizer, and the caps it
 * enforces are in tokens: 500 on one `session.*.append`, 8,192 across the
 * history a session opens on. A refusal of either is the worst failure this
 * surface has — a person standing in a room hearing nothing, or a microphone
 * that answers `502` every time — so the estimate is deliberately pessimistic,
 * and priced per code point by how far it sits from ASCII:
 *
 * - **ASCII**, 0.3: English prose is about four characters to the token, and
 *   0.3 leaves room for the digits and punctuation a home's answers are full
 *   of ("21.5°, 45%").
 * - **Two-byte scripts**, 0.5: Cyrillic, Greek, Hebrew, Arabic, accented Latin.
 *   Two characters to the token is the reasoning `LIVE_APPEND_CHARS` was
 *   already set from, so a Russian answer is clipped where it always was.
 * - **The rest of the BMP**, 1.5: Chinese, Japanese, Korean, Thai, the Indic
 *   scripts. About a token a character in the common ones and more in the
 *   rarer, which is the case the old character bound missed by nearly double.
 * - **Outside it**, 3: emoji and the like, which tokenize as their bytes.
 *
 * The one true ceiling is the UTF-8 length — a token is at least a byte — and
 * it is not used because it would hold a Chinese answer to a third of what it
 * can safely carry. What covers the gap between an estimate and the truth is
 * the margin a caller leaves under the cap and, for an append, sending it
 * again shorter when it is refused anyway.
 */

/** What one code point is assumed to cost. */
export function codePointTokens(codePoint: number): number {
  if (codePoint < 0x80) return 0.3;
  if (codePoint < 0x800) return 0.5;
  if (codePoint < 0x1_0000) return 1.5;
  return 3;
}

/** The whole text's estimated cost, rounded up. */
export function estimateTokens(text: string): number {
  let total = 0;
  // `for…of` walks code points, so a surrogate pair is priced once, as itself.
  for (const char of text) total += codePointTokens(char.codePointAt(0) ?? 0);
  return Math.ceil(total);
}

/** How much one piece of text may be, in both of the units that can refuse it. */
export interface TextBound {
  /** UTF-16 code units, which is what `String.length` counts. */
  chars: number;
  /** Tokens as `estimateTokens` counts them. */
  tokens: number;
}

/** What the ellipsis a cut is marked with costs, in both units. */
const ELLIPSIS = '…';
const ELLIPSIS_TOKENS = codePointTokens(ELLIPSIS.codePointAt(0) ?? 0);

/** Where a sentence can end without a space after it — the CJK full stops. */
const CLOSED_TERMINATORS = new Set(['。', '！', '？', '｡']);
/** Where a sentence ends when a space or the end of the text follows. */
const OPEN_TERMINATORS = new Set(['.', '!', '?', '…', '\n']);

/**
 * The text held inside a bound, cut where a listener would cut it.
 *
 * **A sentence end first, then a word, then anywhere — and never inside a
 * character.** The model is going to say this out loud, so the last whole
 * sentence that fits is the best thing to hand it: it needs no mark, because
 * nothing in it was cut. Failing one in the back half of what fits, it is cut
 * at a word with an ellipsis, so the model can tell the thought went on; and
 * a run with no space at all (Chinese with no full stop, or one enormous
 * token) is cut at the last code point that fits, which is as good as
 * anywhere. `slice` was the old answer, and it could split a surrogate pair —
 * an emoji cut in half is a lone surrogate the far end is entitled to refuse.
 *
 * The ellipsis counts against both bounds, so a text cut to a bound is inside
 * it, never one past it.
 */
export function clipToBound(text: string, bound: TextBound): string {
  if (text.length <= bound.chars && estimateTokens(text) <= bound.tokens) return text;

  const chars = bound.chars - ELLIPSIS.length;
  const tokens = bound.tokens - ELLIPSIS_TOKENS;
  let end = 0;
  let spent = 0;
  for (const char of text) {
    const cost = codePointTokens(char.codePointAt(0) ?? 0);
    if (end + char.length > chars || spent + cost > tokens) break;
    end += char.length;
    spent += cost;
  }
  if (end <= 0) return '';

  const head = text.slice(0, end);
  const half = end / 2;

  const sentence = lastSentenceEnd(text, end);
  if (sentence !== undefined && sentence >= half) return head.slice(0, sentence).trimEnd();

  const space = head.search(/\s\S*$/u);
  const cut = space >= half ? head.slice(0, space) : head;
  return `${cut.trimEnd()}${ELLIPSIS}`;
}

/**
 * Where the last whole sentence inside `text.slice(0, end)` stops, as an index
 * just past its terminator — or nothing, if none does.
 *
 * A Latin full stop counts only with a space or the end of the text after it,
 * so "21.5" is not a sentence; the CJK ones count on their own, because those
 * scripts put no space after them.
 */
function lastSentenceEnd(text: string, end: number): number | undefined {
  for (let index = end - 1; index >= 0; index -= 1) {
    const char = text[index];
    if (char === undefined) continue;
    if (CLOSED_TERMINATORS.has(char)) return index + 1;
    if (OPEN_TERMINATORS.has(char)) {
      const next = text[index + 1];
      if (next === undefined || /\s/u.test(next)) return index + 1;
    }
  }
  return undefined;
}
