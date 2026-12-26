// @ts-check
/// <reference path="./types.d.ts" />
/*
 * How a number changes: each digit that is different rolls to the new one, up
 * when the value went up and down when it went down, and the ones that stayed
 * stand still. It says that something changed and which way before anybody has
 * read either number. Under Reduce Motion it is simply the new number.
 */

const EASE = 'cubic-bezier(0.22, 1, 0.36, 1)';

/**
 * @param {any} node a `.gh-roll`
 * @param {string} text
 * @param {number} direction above nought when the value rose
 */
function roll(node, text, direction = 1) {
  const before = node.dataset.text || '';
  if (before === text && node.childNodes.length) return;
  node.dataset.text = text;
  node.setAttribute('aria-label', text);
  const settled = before !== '' && !isStill() && !document.hidden && node.isConnected && before !== '—' && text !== '—';
  const cells = [...text];
  const old = [...before];
  // Lined up from the right, so tens stay under tens when a number grows.
  const shift = cells.length - old.length;
  const spans = cells.map((character, index) => {
    const was = old[index - shift];
    const span = document.createElement('span');
    span.setAttribute('aria-hidden', 'true');
    const now = document.createElement('i');
    now.textContent = character;
    span.append(now);
    if (settled && was !== character && /\d/.test(character) && now.animate) {
      const away = direction >= 0 ? 1 : -1;
      const timing = { duration: 420, easing: EASE, delay: Math.min(index, 5) * 24, fill: /** @type {const} */ ('backwards') };
      now.animate([{ transform: `translateY(${away * 0.7}em)`, opacity: 0 }, { transform: 'none', opacity: 1 }], timing);
      if (was && /\d/.test(was)) {
        const gone = document.createElement('i');
        gone.dataset.old = '';
        gone.textContent = was;
        span.append(gone);
        gone.animate([{ transform: 'none', opacity: 1 }, { transform: `translateY(${away * -0.7}em)`, opacity: 0 }], { ...timing, fill: 'both' })
          .finished.then(() => gone.remove(), () => gone.remove());
      }
    }
    return span;
  });
  node.replaceChildren(...spans);
}

/** A block arriving: a little low, resolving into place. */
function arrive(/** @type {any} */ node, /** @type {number} */ delay = 0) {
  if (isStill() || document.hidden || !node.animate) return;
  node.animate([{ transform: 'translateY(6px)', opacity: 0 }, { transform: 'none', opacity: 1 }], { duration: 420, easing: EASE, delay, fill: 'backwards' });
}

/** A press the app would not take: a small shake, once. */
function refuse(/** @type {any} */ node) {
  haptic('warning');
  if (isStill() || !node.animate) return;
  node.animate([0, -4, 4, -3, 2, 0].map((x) => ({ transform: `translateX(${x}px)` })), { duration: 320, easing: 'ease-out' });
}
