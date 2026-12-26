// @ts-check
/// <reference path="./types.d.ts" />
/*
 * Working things: switches, sliders, dials, choices, moods and buttons.
 *
 * A control shows what the device says, never what was just pressed — except
 * for the moment between the two, which is the kit's to bridge: a value
 * somebody chose stays where they put it until the device answers, and goes
 * back by itself if it never does. Nothing is sent while a finger is moving;
 * the value goes when it lifts, once.
 */

/** How long a chosen value stands while the device makes up its mind. */
const PATIENCE = 4000;

class GhControl extends GhElement {
  constructor() {
    super();
    /** @type {{ value: any, until: number } | null} */
    this.wish = null;
    /** @type {any} What a finger is holding right now. */
    this.held = undefined;
  }
  /** What to draw: the finger's, then the one just chosen, then the device's. */
  shown(/** @type {Reading | any} */ reading) {
    if (this.held !== undefined) return this.held;
    if (this.wish) {
      const { value, until } = this.wish;
      const near = typeof value === 'number' ? Math.abs(Number(reading.value) - value) <= this.bounds(reading).step : reading.value === value;
      if (near || Date.now() > until) this.wish = null;
      else return value;
    }
    return reading.value;
  }
  /** Asks for a value, and holds it until the device answers. */
  async choose(/** @type {any} */ value) {
    const proceed = this.dispatchEvent(new CustomEvent('gh-change', { detail: value, bubbles: true, cancelable: true }));
    const name = this.attr('signal');
    if (!name) {
      if (proceed) this.value = value;
      return;
    }
    if (!proceed) return this.update();
    this.wish = { value, until: Date.now() + PATIENCE };
    this.update();
    setTimeout(() => this.isConnected && this.update(), PATIENCE + 50);
    if (!(await setSignal(name, value, this.at))) {
      this.wish = null;
      this.update();
      refuse(this);
    }
  }
}

/** A switch on a row of its own: `signal="on"`, `label`, `detail`, `icon`. */
class GhSwitch extends GhItem {
  static reads = ['detail'];
  build() {
    this.setAttribute('switch', '');
    super.build();
  }
  iconOf() {
    return null;
  }
  knobOf() {
    return this.attr('icon');
  }
}

/** What a lamp's white looks like, warm to cool: the light itself, as strong as a drawing needs it. */
const WHITES = /** @type {Array<[number, number, number, number]>} */ ([[2000, 255, 132, 28], [2700, 255, 166, 61], [3500, 255, 196, 106], [4500, 255, 224, 160], [5200, 214, 228, 255], [6500, 156, 192, 255]]);
function whiteOf(/** @type {number} */ kelvin) {
  const at = clamp(kelvin, 2000, 6500);
  const next = Math.max(WHITES.findIndex((stop) => stop[0] >= at), 1);
  const low = /** @type {any} */ (WHITES[next - 1]), high = /** @type {any} */ (WHITES[next]);
  const part = (at - low[0]) / (high[0] - low[0]);
  return `#${[1, 2, 3].map((channel) => Math.round(low[channel] + (high[channel] - low[channel]) * part).toString(16).padStart(2, '0')).join('')}`;
}
/** The colour a lamp is shining in: its own, or its white, or a lamp's ordinary warm. */
function lightOf(/** @type {any} */ state) {
  const color = state && SIGNALS.color.read(state);
  if (color) return color;
  const warmth = state && SIGNALS.warmth.read(state);
  return whiteOf(warmth || 2700);
}

/** A ruler is as many marks as can be counted by eye. */
const RULE = 25;

/**
 * A track that fills, ruled like a dial laid flat. `signal="level"`, `label`,
 * `icon`. A lamp's is drawn in the light the lamp is making, and `warmth` as
 * the light it would make. Drag anywhere on it, or tap where it should be: the
 * marks rise under the finger.
 */
class GhSlider extends GhControl {
  static reads = ['step'];
  build() {
    this.glyph = h('span.gh-control-icon', { hidden: true });
    this.name_ = h('span.gh-label.gh-cut');
    this.num_ = num('s');
    this.head = h('div.gh-control-head', null, h('span.gh-control-name', null, this.glyph, this.name_), this.num_);
    this.fill_ = h('b');
    this.rule = Array.from({ length: RULE }, () => h('u'));
    this.knob = h('i');
    this.track = h('div.gh-slider-track', { role: 'slider', tabindex: 0 }, this.fill_, h('span.gh-rule', null, this.rule), this.knob);
    this.append(this.head, this.track);
    this.listen();
  }
  update() {
    const reading = this.reading();
    const range = this.bounds(reading);
    const value = this.shown(reading);
    const amount = Number(value);
    const known = value !== undefined && value !== '' && Number.isFinite(amount);
    const share = known && range.max > range.min ? clamp((amount - range.min) / (range.max - range.min), 0, 1) : 0;
    const name = this.attr('signal');
    const lamp = !this.attr('tone') && (name === 'warmth' || (name === 'level' && reading.state && (reading.state.colorTemperature || reading.state.colorHS || (reading.device && reading.device.endpoints[0] && reading.device.endpoints[0].deviceKind === 'light'))));
    mark(this, 'data-tone', this.toneOf({ ...reading, value }, 'accent'));
    mark(this.track, 'data-kind', name === 'warmth' ? 'warmth' : lamp ? 'light' : null);
    if (lamp) this.style.setProperty('--light', name === 'warmth' ? whiteOf(amount || 2700) : lightOf(reading.state));
    mark(this, 'data-held', this.held !== undefined);
    mark(this, 'data-off', reading.state && reading.state.onOff === false && name === 'level');
    this.style.setProperty('--share', String(share));
    this.rise(share);
    write(this.name_, this.labelOf(reading));
    mark(this.head, 'hidden', this.attr('label') === '');
    const said = this.written({ ...reading, value });
    setNum(this.num_, said, value);
    const wanted = this.hasAttribute('icon') ? this.attr('icon') || null : null;
    if (wanted !== this.drawn) {
      this.drawn = wanted;
      this.glyph.replaceChildren(...(wanted ? [icon(wanted, 17)] : []));
      mark(this.glyph, 'hidden', !wanted);
    }
    mark(this.track, 'aria-label', this.labelOf(reading));
    mark(this.track, 'aria-valuenow', known ? amount : null);
    mark(this.track, 'aria-valuemin', range.min);
    mark(this.track, 'aria-valuemax', range.max);
    mark(this.track, 'aria-valuetext', `${said.text} ${said.unit}`.trim());
  }
  /** Which marks are covered, and how tall each stands: under a finger they rise toward it. */
  rise(/** @type {number} */ share) {
    const at = share * (RULE - 1);
    this.rule.forEach((/** @type {any} */ notch, /** @type {number} */ index) => {
      mark(notch, 'data-lit', index < at - 0.4);
      const near = this.held === undefined ? 0 : Math.exp(-((index - at) ** 2) / 9);
      notch.style.transform = near > 0.02 ? `scaleY(${(1 + near * 1.1).toFixed(3)})` : '';
    });
  }
  /** The value under a point of the track, on its nearest step. */
  under(/** @type {PointerEvent} */ event) {
    const box = this.track.getBoundingClientRect();
    const { min, max, step } = this.bounds(this.reading());
    // The ends are a thumb's half-width in, so both can be reached.
    const share = clamp((event.clientX - box.left - 12) / Math.max(box.width - 24, 1), 0, 1);
    return onStep(min + share * (max - min), min, max, step);
  }
  listen() {
    let from = /** @type {number | null} */ (null);
    let notch = -1;
    const track = this.track;
    track.addEventListener('pointerdown', (/** @type {PointerEvent} */ event) => {
      from = event.clientX;
      this.held = undefined;
      try {
        track.setPointerCapture(event.pointerId);
      } catch {
        // A finger that has already lifted.
      }
    });
    track.addEventListener('pointermove', (/** @type {PointerEvent} */ event) => {
      if (from === null || (this.held === undefined && Math.abs(event.clientX - from) < 4)) return;
      const next = this.under(event);
      if (next === this.held) return;
      // A tick is felt at every mark of the ruler, as it is on a wheel.
      const { min, max } = this.bounds(this.reading());
      const now = Math.round(((next - min) / Math.max(max - min, 1e-9)) * (RULE - 1));
      if (now !== notch) haptic('select');
      notch = now;
      this.held = next;
      this.update();
    });
    track.addEventListener('pointerup', (/** @type {PointerEvent} */ event) => {
      if (from === null) return;
      from = null;
      const next = this.held === undefined ? this.under(event) : this.held;
      this.held = undefined;
      haptic('tap');
      this.choose(next);
    });
    track.addEventListener('pointercancel', () => {
      from = null;
      this.held = undefined;
      this.update();
    });
    track.addEventListener('keydown', (/** @type {KeyboardEvent} */ event) => {
      const way = keyWay(event);
      if (way) this.nudge(way);
    });
  }
  nudge(/** @type {number} */ steps) {
    const reading = this.reading();
    const { min, max, step } = this.bounds(reading);
    const now = Number(this.shown(reading));
    const next = onStep((Number.isFinite(now) ? now : min) + steps * step, min, max, step);
    if (next === now) return haptic('warning');
    haptic('select');
    this.choose(next);
  }
}

/** Which way a key moves a value, or nought. */
function keyWay(/** @type {KeyboardEvent} */ event) {
  const way = { ArrowUp: 1, ArrowRight: 1, ArrowDown: -1, ArrowLeft: -1, PageUp: 10, PageDown: -10 }[event.key] || 0;
  if (way) event.preventDefault();
  return way;
}

/** The nearest step to a value, inside its ends, without a tail of decimals. */
function onStep(/** @type {number} */ value, /** @type {number} */ min, /** @type {number} */ max, /** @type {number} */ step) {
  const stepped = min + Math.round((value - min) / step) * step;
  return Number(clamp(stepped, min, max).toFixed(Math.max(decimalsOf(step), decimalsOf(min))));
}

/**
 * A setpoint to turn: drag round the ticks or press − and +. `signal="target"`,
 * `label` between the two buttons ("Heating"), and `now="temperature"` for
 * where it actually is.
 */
class GhDial extends GhControl {
  static reads = ['now', 'step'];
  build() {
    this.ticks = drawTicks();
    this.hand = s('line.gh-dial-hand', {});
    this.here = s('circle.gh-now-dot', { r: 2.6, hidden: true });
    this.svg = s('svg.gh-dial-face', { viewBox: '0 0 200 172' }, this.ticks, this.here, this.hand);
    this.num_ = num('l');
    this.name_ = h('span.gh-label.gh-cut');
    this.now_ = h('span.gh-caption.gh-cut');
    const less = h('button.gh-round', { type: 'button', 'aria-label': 'Less' }, icon('minus', 18));
    const more = h('button.gh-round', { type: 'button', 'aria-label': 'More' }, icon('plus', 18));
    pressable(less, () => this.nudge(-1));
    pressable(more, () => this.nudge(1));
    this.append(this.svg, h('div.gh-dial-middle', null, this.num_, this.now_), h('div.gh-dial-foot', null, less, this.name_, more));
    for (const [name, value] of Object.entries({ role: 'slider', tabindex: 0 })) mark(this.svg, name, value);
    this.listen();
  }
  update() {
    const reading = this.reading();
    const { min, max } = this.bounds(reading);
    const value = this.shown(reading);
    const amount = Number(value);
    const known = value !== undefined && value !== '' && Number.isFinite(amount);
    const share = known && max > min ? clamp((amount - min) / (max - min), 0, 1) : null;
    const cooling = reading.state && reading.state.thermostat && reading.state.thermostat.systemMode === 3;
    mark(this, 'data-tone', this.toneOf({ ...reading, value }, cooling ? 'sky' : undefined));
    lightTicks(this.ticks, share);
    mark(this.hand, 'hidden', share === null);
    if (share !== null) {
      const turn = SWEEP_FROM + share * SWEEP;
      const [x1, y1] = around(100, 100, 77, turn), [x2, y2] = around(100, 100, 98, turn);
      for (const [name, at] of Object.entries({ x1, y1, x2, y2 })) this.hand.setAttribute(name, at.toFixed(2));
    }
    setNum(this.num_, this.written({ ...reading, value }), value);
    const label = this.labelOf(reading);
    const now = this.attr('now');
    const actual = now ? readSignal(now, this.at) : null;
    const there = actual ? Number(actual.value) : NaN;
    const known_ = Boolean(actual && actual.value !== undefined);
    write(this.now_, actual && known_ ? `Now ${inWords(actual.signal, actual.value)}` : '');
    write(this.name_, label);
    mark(this.now_, 'hidden', !known_);
    mark(this.here, 'hidden', !Number.isFinite(there) || max <= min);
    if (Number.isFinite(there) && max > min) {
      const [x, y] = around(100, 100, 102, SWEEP_FROM + clamp((there - min) / (max - min), 0, 1) * SWEEP);
      this.here.setAttribute('cx', x.toFixed(2));
      this.here.setAttribute('cy', y.toFixed(2));
    }
    mark(this.svg, 'aria-label', label);
    mark(this.svg, 'aria-valuenow', known ? amount : null);
    mark(this.svg, 'aria-valuemin', min);
    mark(this.svg, 'aria-valuemax', max);
  }
  /** The value a point of the ring stands for; the gap at the foot goes to the nearer end. */
  under(/** @type {PointerEvent} */ event) {
    const box = this.svg.getBoundingClientRect();
    const scale = box.width / 200;
    const x = (event.clientX - box.left) / scale - 100, y = (event.clientY - box.top) / scale - 100;
    if (Math.hypot(x, y) < 44) return null;
    let along = Math.atan2(y, x) / TAU - SWEEP_FROM;
    along -= Math.floor(along);
    if (along > SWEEP) along = along - SWEEP < (1 - SWEEP) / 2 ? SWEEP : 0;
    const { min, max, step } = this.bounds(this.reading());
    return onStep(min + (along / SWEEP) * (max - min), min, max, step);
  }
  listen() {
    let turning = false;
    const face = this.svg;
    face.addEventListener('pointerdown', (/** @type {PointerEvent} */ event) => {
      const next = this.under(event);
      if (next === null) return;
      turning = true;
      try {
        face.setPointerCapture(event.pointerId);
      } catch {
        // A finger that has already lifted.
      }
      this.held = next;
      haptic('select');
      this.update();
    });
    face.addEventListener('pointermove', (/** @type {PointerEvent} */ event) => {
      if (!turning) return;
      const next = this.under(event);
      const { min, max } = this.bounds(this.reading());
      // Across the gap would be from one end to the other: it stays at its end.
      if (next === null || next === this.held || Math.abs(next - this.held) > (max - min) * 0.5) return;
      haptic('select');
      this.held = next;
      this.update();
    });
    const settle = (/** @type {boolean} */ keep) => {
      if (!turning) return;
      turning = false;
      const next = this.held;
      this.held = undefined;
      if (keep) this.choose(next);
      else this.update();
    };
    face.addEventListener('pointerup', () => settle(true));
    face.addEventListener('pointercancel', () => settle(false));
    face.addEventListener('keydown', (/** @type {KeyboardEvent} */ event) => {
      const way = keyWay(event);
      if (way) this.nudge(way);
    });
  }
  nudge(/** @type {number} */ steps) {
    GhSlider.prototype.nudge.call(/** @type {any} */ (this), steps);
  }
}

/** A value to step through: `label`, − and +. For a few steps, where a slider would be too much. */
class GhStepper extends GhControl {
  static reads = ['step', 'detail'];
  build() {
    this.name_ = h('span.gh-item-name.gh-cut');
    this.detail_ = h('span.gh-item-detail.gh-cut');
    this.num_ = num('s');
    const less = h('button.gh-round', { type: 'button', 'aria-label': 'Less' }, icon('minus', 17));
    const more = h('button.gh-round', { type: 'button', 'aria-label': 'More' }, icon('plus', 17));
    pressable(less, () => this.nudge(-1));
    pressable(more, () => this.nudge(1));
    this.append(h('span.gh-item-words', null, this.name_, this.detail_), h('span.gh-stepper', null, less, this.num_, more));
  }
  update() {
    const reading = this.reading();
    const value = this.shown(reading);
    write(this.name_, this.labelOf(reading));
    write(this.detail_, this.attr('detail') || '');
    mark(this.detail_, 'hidden', !this.attr('detail'));
    setNum(this.num_, this.written({ ...reading, value }), value);
  }
  nudge(/** @type {number} */ steps) {
    GhSlider.prototype.nudge.call(/** @type {any} */ (this), steps);
  }
}

/**
 * One of a few: `signal="climate" options="4:Heat,3:Cool,0:Off"`. Without
 * `options` it offers the words the signal has.
 */
class GhChoice extends GhControl {
  static reads = ['options'];
  build() {
    this.name_ = h('span.gh-label.gh-cut');
    this.row = h('div.gh-choices', { role: 'radiogroup' });
    this.append(this.name_, this.row);
  }
  update() {
    const reading = this.reading();
    const value = String(this.shown(reading) ?? '');
    const text = this.attr('options');
    const words = text ? wordsFrom(text) : reading.signal && reading.signal.words;
    const keys = text ? text.split(',').map((part) => (part.split(':')[0] || '').trim()) : Object.keys(words || {});
    const label = this.attr('label');
    write(this.name_, label || '');
    mark(this.name_, 'hidden', !label);
    mark(this.row, 'aria-label', label || this.labelOf(reading));
    const drawn = keys.map((key) => `${key}:${words && words[key]}`).join();
    if (drawn !== this.drawn) {
      this.drawn = drawn;
      const short = keys.length <= 4 && keys.every((key) => String((words && words[key]) || key).length <= 9);
      mark(this.row, 'data-even', short);
      this.row.replaceChildren(...keys.map((key) => {
        const button = h('button.gh-pill', { type: 'button', role: 'radio', 'data-key': key }, (words && words[key]) || key);
        pressable(button, () => {
          if (button.getAttribute('aria-checked') === 'true') return;
          haptic('select');
          const now = this.reading().signal;
          this.choose(now && now.type === 'word' && key.trim() !== '' && Number.isFinite(Number(key)) ? Number(key) : key === 'true' ? true : key === 'false' ? false : key);
        });
        return button;
      }));
    }
    for (const button of this.row.children) mark(button, 'aria-checked', button.getAttribute('data-key') === value ? 'true' : 'false');
  }
}

/** `on:true,level:40,warmth:2700` as what to ask for, power last: a look is chosen before the lamp comes on. */
function wishes(/** @type {string | null} */ text) {
  return Object.entries(wordsFrom(text) || {})
    .map(([name, value]) => /** @type {[string, any]} */ ([name, value === 'true' ? true : value === 'false' ? false : value === 'toggle' ? 'toggle' : value.trim() !== '' && Number.isFinite(Number(value)) ? Number(value) : value]))
    .sort((a, b) => Number(a[0] === 'on') - Number(b[0] === 'on'));
}
/** Whether a device is already as a set of wishes would have it. */
function isGranted(/** @type {Array<[string, any]>} */ wanted, /** @type {any} */ at) {
  return wanted.length > 0 && wanted.every(([name, value]) => {
    const reading = readSignal(name, at);
    if (value === 'toggle') return reading.value === true;
    if (typeof value !== 'number') return reading.value === value;
    const signal = reading.signal || {};
    const span = (Number(/** @type {any} */ (signal).max) || 100) - (Number(/** @type {any} */ (signal).min) || 0);
    return Math.abs(Number(reading.value) - value) <= Math.max(span * 0.03, /** @type {any} */ (signal).step || 1);
  });
}
async function grant(/** @type {Array<[string, any]>} */ wanted, /** @type {any} */ at) {
  let taken = wanted.length > 0;
  for (const [name, value] of wanted) taken = (await setSignal(name, value === 'toggle' ? readSignal(name, at).value !== true : value, at)) && taken;
  return taken;
}

/**
 * Looks to choose between: `<gh-moods><gh-mood label="Focus" icon="sun"
 * set="on:true,level:100,warmth:4500"></gh-mood>…</gh-moods>`. One that sets a
 * lamp wears the light it makes — its colour, and as bright as it will be. The
 * one the device is in is the one with a ring.
 */
class GhMoods extends GhElement {
  build() {
    this.moods = /** @type {any[]} */ ([...this.querySelectorAll('gh-mood')]).map((mood) => ({ node: mood, wanted: wishes(mood.getAttribute('set')) }));
    this.buttons = this.moods.map((mood) => {
      const wished = Object.fromEntries(mood.wanted);
      const light = wished.color ? String(wished.color) : wished.warmth || wished.level !== undefined ? whiteOf(Number(wished.warmth) || 2700) : null;
      const level = clamp(Number(wished.level ?? 70), 0, 100) / 100;
      const glyph = icon(mood.node.getAttribute('icon') || 'sparkles', 18, true);
      const face = light ? h('span.gh-orb', { 'data-dim': level < 0.34, style: { '--light': light, '--level': level.toFixed(2) } }, glyph) : h('span.gh-bubble', null, glyph);
      const button = h('button.gh-mood', { type: 'button' }, face, h('span.gh-cut', null, mood.node.getAttribute('label') || mood.node.textContent.trim()));
      if (mood.node.hasAttribute('tone')) button.setAttribute('tone', mood.node.getAttribute('tone'));
      pressable(button, async () => {
        haptic('tap');
        this.chosen = { mood, until: Date.now() + PATIENCE };
        this.update();
        const scene = sceneFor(mood.node.getAttribute('scene'));
        const taken = scene ? await runScene(scene) : await grant(mood.wanted, { device: mood.node.getAttribute('device') || this.at.device, endpoint: mood.node.getAttribute('endpoint') || this.at.endpoint });
        if (!taken) {
          this.chosen = null;
          refuse(button);
        }
        setTimeout(() => this.isConnected && this.update(), PATIENCE + 50);
      });
      return button;
    });
    this.style.setProperty('--count', String(clamp(this.buttons.length, 1, 4)));
    this.replaceChildren(...this.buttons);
  }
  update() {
    const waiting = this.chosen && Date.now() < this.chosen.until ? this.chosen.mood : null;
    let lit = false;
    this.moods.forEach((mood, index) => {
      const at = { device: mood.node.getAttribute('device') || this.at.device, endpoint: mood.node.getAttribute('endpoint') || this.at.endpoint };
      const on = waiting ? waiting === mood : !lit && isGranted(mood.wanted, at);
      lit = lit || on;
      mark(this.buttons[index], 'aria-pressed', on ? 'true' : 'false');
    });
  }
}

/** Colours to give a lamp: `<gh-colors colors="#ff8a5c,#ffd08a,#8ab4ff">`. */
class GhColors extends GhControl {
  static reads = ['colors'];
  build() {
    if (!this.hasAttribute('signal')) this.setAttribute('signal', 'color');
    this.name_ = h('span.gh-label.gh-cut');
    this.row = h('div.gh-swatches', { role: 'radiogroup' });
    this.append(this.name_, this.row);
  }
  update() {
    const label = this.attr('label');
    write(this.name_, label || '');
    mark(this.name_, 'hidden', !label);
    const colors = (this.attr('colors') || '#ff7a5c,#ffb45c,#ffe08a,#7fe0a8,#7cc4ff,#8a93ff,#e58cff').split(',').map((color) => color.trim());
    if (colors.join() !== this.drawn) {
      this.drawn = colors.join();
      this.row.replaceChildren(...colors.map((color) => {
        const button = h('button.gh-swatch', { type: 'button', role: 'radio', 'aria-label': color, 'data-key': color, style: { '--swatch': color } });
        pressable(button, () => {
          haptic('select');
          this.choose(color);
        });
        return button;
      }));
    }
    const value = this.shown(this.reading());
    const now = value ? hexToHue(String(value)) : null;
    let best = null, nearest = 14;
    for (const button of this.row.children) {
      const own = hexToHue(button.getAttribute('data-key') || '');
      const apart = now && own ? Math.min(Math.abs(now.hue - own.hue), 254 - Math.abs(now.hue - own.hue)) + Math.abs(now.saturation - own.saturation) / 6 : Infinity;
      if (apart < nearest) {
        nearest = apart;
        best = button;
      }
    }
    for (const button of this.row.children) mark(button, 'aria-checked', button === best ? 'true' : 'false');
  }
}

async function runScene(/** @type {PanelScene} */ scene) {
  if (!host || !can.scenes) return false;
  try {
    await host.run(scene.id);
    return true;
  } catch {
    return false;
  }
}

/**
 * One thing to do. `set="on:true"` asks a device, `scene="Good night"` presses
 * one of the home's, and with neither it says `gh-press` and a script takes it
 * from there. `quiet` is the lesser of two; `hold` wants a finger kept on it,
 * for what should never happen by accident.
 */
class GhButton extends GhElement {
  static reads = ['quiet', 'hold', 'set', 'scene', 'command', 'busy', 'disabled', 'size'];
  build() {
    this.own = this.textContent.trim();
    this.glyph = h('span.gh-button-icon');
    this.text = h('span.gh-cut');
    this.sweep = h('i.gh-button-sweep');
    this.button = h('button.gh-button', { type: 'button' }, this.sweep, this.glyph, this.text);
    this.replaceChildren(this.button);
    if (this.hasAttribute('hold')) this.holding();
    else pressable(this.button, () => this.go());
  }
  update() {
    const reading = this.reading();
    const label = this.attr('label') || this.own || (reading.signal ? reading.signal.label : '');
    write(this.text, label);
    mark(this.text, 'hidden', !label);
    if (!label) mark(this.button, 'aria-label', this.attr('icon'));
    mark(this, 'data-tone', this.attr('tone') || 'ink');
    mark(this.button, 'disabled', this.hasAttribute('disabled'));
    const doing = this.hasAttribute('busy') ? 'busy' : this.stage || null;
    mark(this.button, 'data-stage', doing);
    const wanted = doing === 'done' ? 'check' : doing === 'busy' ? 'busy' : this.attr('icon');
    if (wanted !== this.drawn) {
      this.drawn = wanted;
      this.glyph.replaceChildren(...(wanted === 'busy' ? [h('span.gh-spin')] : wanted ? [icon(wanted, 18, true)] : []));
      mark(this.glyph, 'hidden', !wanted);
    }
    const wishing = wishes(this.attr('set'));
    mark(this.button, 'aria-pressed', wishing.length && this.hasAttribute('quiet') ? (isGranted(wishing, this.at) ? 'true' : 'false') : null);
  }
  async go() {
    if (this.stage || this.hasAttribute('busy')) return;
    haptic('tap');
    if (!this.dispatchEvent(new CustomEvent('gh-press', { bubbles: true, cancelable: true }))) return;
    const wanted = wishes(this.attr('set'));
    const scene = this.attr('scene');
    const command = this.attr('command');
    if (!wanted.length && !scene && !command) return;
    this.stage = 'busy';
    // Only a wait somebody would notice is drawn as one.
    const slow = setTimeout(() => this.update(), 180);
    let taken = false;
    if (scene) {
      const found = sceneFor(scene);
      taken = found ? await runScene(found) : false;
    } else if (command) {
      try {
        const reading = this.reading();
        taken = await sendCommand(JSON.parse(command), { device: reading.device, endpoint: reading.endpoint });
      } catch (error) {
        report(error);
      }
    } else taken = await grant(wanted, this.at);
    clearTimeout(slow);
    this.stage = taken && !this.hasAttribute('quiet') ? 'done' : null;
    this.update();
    if (!taken) return refuse(this.button);
    if (this.stage) {
      haptic('success');
      setTimeout(() => {
        this.stage = null;
        this.update();
      }, 1100);
    }
  }
  holding() {
    const button = this.button;
    let timer = 0;
    const start = () => {
      if (this.stage) return;
      button.classList.add('is-holding');
      timer = window.setTimeout(() => {
        timer = 0;
        button.classList.remove('is-holding');
        this.go();
      }, 850);
    };
    const stop = () => {
      if (timer) clearTimeout(timer);
      timer = 0;
      button.classList.remove('is-holding');
    };
    button.addEventListener('pointerdown', start);
    for (const name of ['pointerup', 'pointerleave', 'pointercancel']) button.addEventListener(name, stop);
    button.addEventListener('keydown', (/** @type {KeyboardEvent} */ event) => {
      if (event.key === 'Enter' && !event.repeat) start();
    });
    button.addEventListener('keyup', stop);
    mark(button, 'title', 'Hold');
  }
}

/**
 * A way on: a whole row to press, with a mark at its start and a chevron at its
 * end. `ask="…"` puts a question to the home's assistant in the person's name,
 * `open` goes to a device's page, `scene` and `set` do what a button's do.
 */
class GhAction extends GhElement {
  static reads = ['ask', 'open', 'scene', 'set', 'detail'];
  build() {
    this.own = this.textContent.trim();
    this.bubble = h('span.gh-action-mark');
    this.name_ = h('span.gh-item-name.gh-cut');
    this.detail_ = h('span.gh-item-detail.gh-cut');
    this.button = h('button.gh-action', { type: 'button' }, this.bubble, h('span.gh-item-words', null, this.name_, this.detail_), icon('chevron-right', 20));
    this.replaceChildren(this.button);
    pressable(this.button, async () => {
      haptic('tap');
      if (!this.dispatchEvent(new CustomEvent('gh-press', { bubbles: true, cancelable: true }))) return;
      const ask = this.attr('ask'), open = this.attr('open'), scene = sceneFor(this.attr('scene'));
      const wanted = wishes(this.attr('set'));
      if (ask !== null) {
        if (host && can.ask) host.ask(ask || this.attr('label') || this.own);
        else refuse(this.button);
      } else if (open !== null) {
        const device = deviceFor(open || null);
        if (host && can.open && device && device.id) host.open({ device: device.id });
        else refuse(this.button);
      } else if (scene || wanted.length) {
        if (!(scene ? await runScene(scene) : await grant(wanted, this.at))) refuse(this.button);
      }
    });
  }
  update() {
    // An app that cannot ask offers no way to: a row that only shakes is worse than none.
    mark(this, 'hidden', (this.attr('ask') !== null && !can.ask) || (this.attr('open') !== null && !can.open));
    mark(this, 'data-tone', this.attr('tone') || (this.attr('ask') !== null ? 'violet' : 'ink'));
    const wanted = this.attr('icon') || (this.attr('ask') !== null ? 'sparkles' : null);
    if (wanted !== this.drawn) {
      this.drawn = wanted;
      this.bubble.replaceChildren(...(wanted ? [icon(wanted, 19)] : []));
      mark(this.bubble, 'hidden', !wanted);
    }
    write(this.name_, this.attr('label') || this.own);
    write(this.detail_, this.attr('detail') || '');
    mark(this.detail_, 'hidden', !this.attr('detail'));
  }
}

/** A tile that is pressed: `set`, `scene` or `gh-press`, as a button has. */
class GhTile extends GhElement {
  static reads = ['set', 'scene', 'press'];
  build() {
    if (!this.hasAttribute('set') && !this.hasAttribute('scene') && !this.hasAttribute('press')) return;
    pressable(this, async () => {
      haptic('tap');
      if (!this.dispatchEvent(new CustomEvent('gh-press', { bubbles: true, cancelable: true }))) return;
      const scene = sceneFor(this.attr('scene'));
      const wanted = wishes(this.attr('set'));
      if (!scene && !wanted.length) return;
      if (!(scene ? await runScene(scene) : await grant(wanted, this.at))) refuse(this);
    });
  }
  update() {
    const wanted = wishes(this.attr('set'));
    const scene = sceneFor(this.attr('scene'));
    mark(this, 'aria-pressed', wanted.length ? (isGranted(wanted, this.at) ? 'true' : 'false') : scene && scene.shape === 'toggle' ? (scene.active ? 'true' : 'false') : null);
  }
}
