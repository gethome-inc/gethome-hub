import { describe, expect, it } from 'vitest';
import { clipToBound, estimateTokens } from '../src/ai/voice/token-estimate.js';

/**
 * The estimate an append and a session's history are held to.
 *
 * Nothing here can count the live model's tokens, so what these pin is the
 * *shape* of the estimate rather than its accuracy: dense scripts cost more
 * than sparse ones, a cut never lands inside a character, and a cut text is
 * inside both of its bounds — never one past either.
 */

describe('the estimate', () => {
  it('prices a script by how densely it tokenizes, pessimistically', () => {
    const english = 'The kitchen light is off now.';
    const russian = 'Свет на кухне выключен.';
    const chinese = '厨房的灯已经关了。';

    // Each at least as dear as the rule of thumb for its script.
    expect(estimateTokens(english)).toBeGreaterThanOrEqual(Math.ceil(english.length / 4));
    expect(estimateTokens(russian)).toBeGreaterThanOrEqual(Math.ceil(russian.length / 2.5));
    expect(estimateTokens(chinese)).toBeGreaterThanOrEqual(chinese.length);
    // And an emoji as itself, not as two halves of a surrogate pair.
    expect(estimateTokens('💡')).toBe(3);
  });
});

describe('a cut', () => {
  it('leaves a text that fits exactly as it was', () => {
    const text = 'The kitchen light is off.';
    expect(clipToBound(text, { chars: 900, tokens: 450 })).toBe(text);
  });

  it('ends on the last whole sentence that fits, with nothing added', () => {
    const text = `The kitchen light is off. ${'The hall light is still on. '.repeat(40)}`;
    const cut = clipToBound(text, { chars: 200, tokens: 450 });
    expect(cut.length).toBeLessThanOrEqual(200);
    expect(cut.endsWith('.')).toBe(true);
    expect(cut).not.toContain('…');
  });

  it('does not take a decimal point for the end of a sentence', () => {
    const text = `It is 21.5 degrees in the kitchen and ${'rising slowly '.repeat(10)}`;
    const cut = clipToBound(text, { chars: 40, tokens: 450 });
    expect(cut.endsWith('21.')).toBe(false);
    expect(cut.endsWith('…')).toBe(true);
    expect(cut.length).toBeLessThanOrEqual(40);
  });

  it('ends a CJK sentence at its own full stop, which has no space after it', () => {
    const text = '厨房的灯已经关了。'.repeat(100);
    const cut = clipToBound(text, { chars: 900, tokens: 100 });
    expect(cut.endsWith('。')).toBe(true);
    expect(estimateTokens(cut)).toBeLessThanOrEqual(100);
  });

  it('is inside both bounds, the ellipsis included', () => {
    for (const text of ['x'.repeat(2_000), '灯'.repeat(2_000), 'word '.repeat(400), '💡'.repeat(400)]) {
      const cut = clipToBound(text, { chars: 900, tokens: 450 });
      expect(cut.length).toBeLessThanOrEqual(900);
      expect(estimateTokens(cut)).toBeLessThanOrEqual(450);
      expect(cut.length).toBeGreaterThan(0);
    }
  });

  it('never splits a surrogate pair', () => {
    const cut = clipToBound('💡'.repeat(400), { chars: 900, tokens: 100 });
    // A lone surrogate is what a cut in the middle of an emoji leaves.
    // In a `u` regex a whole pair is one code point, so this matches only a
    // surrogate left on its own.
    expect(/[\uD800-\uDFFF]/u.test(cut)).toBe(false);
    expect(cut.endsWith('…')).toBe(true);
  });
});
