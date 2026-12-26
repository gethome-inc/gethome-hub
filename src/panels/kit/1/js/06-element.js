// @ts-check
/// <reference path="./types.d.ts" />
/*
 * What every element of the kit is.
 *
 * An element builds itself once, and after that only `update()` runs — on every
 * state the device sends and every attribute that changes — writing what is
 * different and leaving the rest alone, so a finger on a slider is never
 * interrupted by a reading arriving.
 *
 * Elements draw into themselves rather than into a shadow root: a panel's own
 * CSS can then restyle any part of one with a plain selector, which is what
 * "use the library as far as it goes and write the rest yourself" needs.
 */

/** Called once the page has been read, which is when an element's children are all there. */
function whenRead(/** @type {() => void} */ work) {
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', work, { once: true });
  else work();
}

class GhElement extends HTMLElement {
  /** The attributes this element reads besides the ones every element does. */
  static reads = /** @type {string[]} */ ([]);

  static get observedAttributes() {
    return ['signal', 'value', 'label', 'icon', 'unit', 'digits', 'words', 'tone', 'device', 'endpoint', 'min', 'max', 'good', 'warning', 'critical', ...this.reads];
  }

  constructor() {
    super();
    this.built = false;
    /** @type {any} A value a panel's own script handed over: `element.value = 12`. */
    this.given = undefined;
  }

  connectedCallback() {
    listeners.add(this);
    whenRead(() => {
      if (!this.isConnected) return;
      if (!this.built) {
        // Marked only once it is whole: an element that puts an attribute on
        // itself while it builds is not one to draw yet.
        this.build();
        this.built = true;
      }
      this.update();
    });
  }

  disconnectedCallback() {
    listeners.delete(this);
  }

  attributeChangedCallback() {
    if (this.built) this.update();
  }

  build() {}
  update() {}

  /** @param {any} next */
  set value(next) {
    this.given = next;
    if (this.built) this.update();
  }
  get value() {
    return this.reading().value;
  }

  attr(/** @type {string} */ name) {
    return this.getAttribute(name);
  }
  numeric(/** @type {string} */ name) {
    const text = this.getAttribute(name);
    if (text === null || text.trim() === '') return undefined;
    const amount = Number(text);
    return Number.isFinite(amount) ? amount : undefined;
  }

  /** The device and endpoint this speaks of: its own word, or that of what it stands in. */
  get at() {
    const device = this.closest('[device]');
    const endpoint = this.closest('[endpoint]');
    return { device: device ? device.getAttribute('device') : null, endpoint: endpoint ? endpoint.getAttribute('endpoint') : null };
  }

  /** What the element shows: a value it was handed, or its signal's. */
  reading(/** @type {string | null} */ name = this.attr('signal')) {
    const reading = name ? readSignal(name, this.at) : { signal: null, value: undefined, state: null, device: deviceFor(this.at.device), endpoint: 1, online: true };
    if (this.given !== undefined) return { ...reading, value: this.given };
    const fixed = this.attr('value');
    return !name && fixed !== null ? { ...reading, value: fixed === 'true' ? true : fixed === 'false' ? false : fixed } : reading;
  }

  written(/** @type {Reading | any} */ reading) {
    return written(reading.signal, reading.value, { unit: this.attr('unit'), digits: this.numeric('digits') ?? null, words: wordsFrom(this.attr('words')) });
  }

  /** The least and the most it goes to: its own word, the device's, the signal's. */
  bounds(/** @type {Reading | any} */ reading) {
    const signal = reading.signal || {};
    const own = signal.range ? signal.range(reading.state || {}) : {};
    return {
      min: this.numeric('min') ?? own.min ?? signal.min ?? 0,
      max: this.numeric('max') ?? own.max ?? signal.max ?? 100,
      step: this.numeric('step') ?? own.step ?? signal.step ?? 1,
    };
  }

  /**
   * How a value is doing, from the ranges the panel gave: `warning="800..1400"
   * critical="1400.."`. With none, the tone it asked for, then the hue of what
   * it measures.
   * @param {Reading | any} reading
   * @param {string} [otherwise]
   */
  toneOf(reading, otherwise) {
    for (const tone of ['critical', 'warning', 'good']) if (within(reading.value, this.attr(tone))) return tone;
    return this.attr('tone') || otherwise || (reading.signal && reading.signal.tone) || 'accent';
  }

  labelOf(/** @type {Reading | any} */ reading) {
    const label = this.attr('label');
    return label !== null ? label : reading.signal ? reading.signal.label : '';
  }

  iconOf(/** @type {Reading | any} */ reading) {
    const name = this.attr('icon');
    if (name === 'none') return null;
    return name || (reading.signal && this.attr('signal') ? reading.signal.icon : null);
  }
}

/** Registers one, unless the panel's own script got there first. */
function define(/** @type {string} */ name, /** @type {any} */ element) {
  if (!customElements.get(name)) customElements.define(name, element);
}

/**
 * Something to press. The feedback is under the finger at once and the act runs
 * when it lifts, as everything in the apps does; a keyboard presses it too.
 * @param {any} node
 * @param {(event: Event) => void} act
 */
function pressable(node, act) {
  node.classList.add('gh-press');
  if (node.tagName !== 'BUTTON') {
    mark(node, 'role', node.getAttribute('role') || 'button');
    mark(node, 'tabindex', '0');
    node.addEventListener('keydown', (/** @type {KeyboardEvent} */ event) => {
      if (event.target === node && (event.key === 'Enter' || event.key === ' ')) {
        event.preventDefault();
        act(event);
      }
    });
  }
  const down = () => node.classList.add('is-down');
  const up = () => node.classList.remove('is-down');
  node.addEventListener('pointerdown', down);
  for (const name of ['pointerup', 'pointerleave', 'pointercancel']) node.addEventListener(name, up);
  node.addEventListener('click', act);
}

/** Units written before their number: "$12", never "12 $". */
const BEFORE = new Set(['$', '£', '¥', '~$', '~£', '~€']);

/** A number and its unit, kept in step: `num(...)` makes one, `setNum` writes it. */
function num(/** @type {string} */ size) {
  const node = h('span.gh-num', { 'data-size': size }, h('span.gh-roll'), h('span.gh-unit', { hidden: true }));
  return node;
}

/**
 * @param {any} node
 * @param {Written} said
 * @param {any} value the bare value, so a digit knows which way to roll
 */
function setNum(node, said, value) {
  const [digits, unit] = node.children;
  const before = Number(node.dataset.value);
  const amount = Number(value);
  roll(digits, said.text, Number.isFinite(before) && amount < before ? -1 : 1);
  if (Number.isFinite(amount)) node.dataset.value = String(amount);
  mark(node, 'data-known', said.known);
  digits.classList.toggle('gh-unknown', !said.known);
  write(unit, said.unit);
  mark(unit, 'hidden', !said.unit);
  mark(unit, 'data-tight', said.tight || null);
  mark(unit, 'data-before', BEFORE.has(said.unit));
}
