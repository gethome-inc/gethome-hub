// @ts-check
/// <reference path="./types.d.ts" />
/*
 * The app underneath.
 *
 * A panel runs in an app's own sheet of glass and `window.gethome` is all of
 * the app it can see (`docs/panels.md`, *The bridge*). The first apps to draw
 * panels gave it two things — the device, and a way to ask for a command — and
 * later ones add more, so everything past those two is asked for here, once,
 * and the rest of the kit reads `can`. An element that needs something this app
 * has not got says so quietly in its own place; it never throws.
 *
 * With no app at all (a file opened in a browser) the kit still draws, with
 * nothing to read.
 */

/** @type {GethomeBridge | null} */
const host = /** @type {any} */ (window).gethome || null;

const can = {
  send: Boolean(host && typeof host.send === 'function'),
  history: Boolean(host && typeof host.history === 'function'),
  haptic: Boolean(host && typeof host.haptic === 'function'),
  layout: Boolean(host && typeof host.layout === 'function'),
  fault: Boolean(host && typeof host.fault === 'function'),
  scenes: Boolean(host && typeof host.run === 'function'),
  memory: Boolean(host && typeof host.save === 'function'),
  open: Boolean(host && typeof host.open === 'function'),
  ask: Boolean(host && typeof host.ask === 'function'),
};

/** The words and numbers of the person holding the phone. */
const locale = (host && host.locale) || navigator.language || 'en';

const stillness = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
/** Whether the person asked for less motion. Read each time: it can change. */
const isStill = () => Boolean(stillness && stillness.matches);

/**
 * A tap under the finger: `tap` for a press, `select` for a choice or a step of
 * a dial, `success` and `warning` for how something ended.
 * @param {'tap' | 'select' | 'success' | 'warning'} kind
 */
function haptic(kind) {
  if (!host || !can.haptic) return;
  try {
    host.haptic(kind);
  } catch {
    // A phone without a motor, or an app that has never heard of this one.
  }
}
