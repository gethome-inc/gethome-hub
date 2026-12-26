// @ts-check
/// <reference path="./types.d.ts" />
/*
 * The home's devices, each drawn as what it is doing.
 *
 * A tile's drawing is the state itself: a lamp's rays are as long as it is
 * bright and the colour it shines in, a blind hangs as far down its window as
 * the real one, a fan turns as fast as it was set, a room's temperature is its
 * last day. So a row of them is read at a glance, before any of the words.
 */

const KIND_ICONS = /** @type {Record<string, string>} */ ({
  light: 'lightbulb', camera: 'camera', sensor: 'activity', climate: 'thermometer', lock: 'lock', outlet: 'plug', airPurifier: 'wind', shade: 'blinds',
  speaker: 'speaker', wallSwitch: 'power', fan: 'fan', vacuum: 'bot', appliance: 'washing-machine', energy: 'zap', tv: 'tv', remote: 'radio',
});

/**
 * @typedef {object} Drawing
 * @property {any} node
 * @property {(now: { on: boolean, state: any, reading: (name: string) => any }) => void} update
 */

const canvas = (/** @type {any[]} */ ...children) => s('svg.gh-drawing', { viewBox: '0 0 48 48', 'aria-hidden': 'true' }, ...children);

/** @type {Record<string, () => Drawing>} */
const DRAWINGS = {
  /** A lamp: the core is the light it makes, the rays how much of it. */
  light() {
    const rays = Array.from({ length: 12 }, (_, index) => {
      const [x1, y1] = around(24, 24, 13.5, index / 12), [x2, y2] = around(24, 24, 21.5, index / 12);
      return s('line.gh-ray', { x1: x1.toFixed(2), y1: y1.toFixed(2), x2: x2.toFixed(2), y2: y2.toFixed(2), pathLength: 1 });
    });
    const node = canvas(s('circle.gh-core', { cx: 24, cy: 24, r: 8.5 }), rays);
    return {
      node,
      update({ on, state, reading }) {
        const level = on ? clamp((reading('level') ?? 100) / 100, 0.08, 1) : 0;
        node.style.setProperty('--light', lightOf(state));
        node.style.setProperty('--level', level.toFixed(2));
        mark(node, 'data-on', on);
      },
    };
  },
  /** A window, and as much of a blind in front of it. */
  shade() {
    const key = `gh${(ids += 1)}`;
    const slats = Array.from({ length: 8 }, (_, index) => s('rect.gh-slat', { x: 6, y: 5 + index * 4.8, width: 36, height: 3.9, rx: 1.2 }));
    const blind = s('g.gh-blind', null, slats, s('rect.gh-slat-bar', { x: 6, y: 5 + 8 * 4.8 - 0.6, width: 36, height: 2.6, rx: 1.3 }));
    const node = canvas(
      s('defs', null, s('clipPath', { id: key }, s('rect', { x: 5, y: 4, width: 38, height: 40, rx: 8 })), s('linearGradient', { id: `${key}s`, x1: 0, x2: 0, y1: 0, y2: 1 }, s('stop', { offset: 0, 'stop-color': '#8ec5ff' }), s('stop', { offset: 1, 'stop-color': '#e4f1ff' }))),
      s('g', { 'clip-path': `url(#${key})` }, s('rect', { x: 5, y: 4, width: 38, height: 40, fill: `url(#${key}s)` }), blind));
    return {
      node,
      update({ reading }) {
        const open = clamp((reading('position') ?? 0) / 100, 0, 1);
        blind.style.transform = `translateY(${(-open * 41).toFixed(1)}px)`;
      },
    };
  },
  fan: () => turning(),
  airPurifier: () => turning(),
  /** A small dial: how far up its range it is asked to be. */
  climate() {
    const ticks = Array.from({ length: 25 }, (_, index) => {
      const turn = SWEEP_FROM + (index / 24) * SWEEP;
      const [x1, y1] = around(24, 26, 15, turn), [x2, y2] = around(24, 26, 21, turn);
      return s('line.gh-tick-mark', { x1: x1.toFixed(2), y1: y1.toFixed(2), x2: x2.toFixed(2), y2: y2.toFixed(2), style: { '--i': index } });
    });
    const middle = s('circle.gh-core', { cx: 24, cy: 26, r: 5 });
    const node = canvas(ticks, middle);
    return {
      node,
      update({ state, reading }) {
        const target = reading('target');
        const mode = reading('climate');
        const range = SIGNALS.target.range ? SIGNALS.target.range(state || {}) : {};
        const low = Math.max(range.min ?? 7, 10), high = Math.min(range.max ?? 30, 30);
        const working = mode !== 0 && target !== undefined;
        lightTicks(ticks, working ? clamp((target - low) / (high - low), 0.05, 1) : null);
        mark(node, 'data-on', working);
        mark(node, 'data-tone', mode === 3 ? 'sky' : 'warm');
      },
    };
  },
  /** A lock whose shackle is where the real one is. */
  lock() {
    const node = canvas(s('path.gh-shackle', { d: 'M16 24V16.5a8 8 0 0 1 16 0V24' }), s('rect.gh-lock-body', { x: 10, y: 22, width: 28, height: 21, rx: 7 }), s('circle.gh-keyhole', { cx: 24, cy: 32.5, r: 2.6 }));
    return {
      node,
      update({ reading }) {
        const locked = reading('locked');
        mark(node, 'data-open', locked === false);
        mark(node, 'data-tone', locked === false ? 'warning' : 'good');
      },
    };
  },
  /** A door, seen a little from above, as far open as it is. */
  door() {
    const node = canvas(s('path.gh-frame', { d: 'M10 44V8a4 4 0 0 1 4-4h20a4 4 0 0 1 4 4v36' }), s('path.gh-leaf', { d: 'M13 44V9a2 2 0 0 1 2-2h18a2 2 0 0 1 2 2v35z' }), s('circle.gh-handle', { cx: 30, cy: 26, r: 1.8 }), s('path.gh-frame', { d: 'M5 44h38' }));
    return {
      node,
      update({ reading }) {
        const open = reading('open') === true;
        mark(node, 'data-open', open);
        mark(node, 'data-tone', open ? 'warning' : 'slate');
      },
    };
  },
  outlet: () => current(),
  energy: () => current(),
  appliance: () => current(),
  speaker: () => playing(),
  tv: () => playing(),
  /** A robot, going round while it works. */
  vacuum() {
    const node = canvas(s('circle.gh-body', { cx: 24, cy: 24, r: 18 }), s('g.gh-turning', null, s('path.gh-brush', { d: 'M24 6a18 18 0 0 1 15.6 9' }), s('circle.gh-core', { cx: 24, cy: 14, r: 3.4 })));
    return { node, update: ({ on }) => mark(node, 'data-on', on) };
  },
};

/** Blades, as fast as they were set. */
function turning() {
  const blade = 'M24 21.5C20 17 19 9.5 24 6.5c5.5 1.6 5.6 9 2.6 13.6z';
  const wheel = s('g.gh-turning', null, [0, 120, 240].map((angle) => s('path.gh-blade', { d: blade, transform: `rotate(${angle} 24 24)` })));
  const node = canvas(s('circle.gh-body', { cx: 24, cy: 24, r: 20.5 }), wheel, s('circle.gh-core', { cx: 24, cy: 24, r: 3.6 }));
  return {
    node,
    update(/** @type {any} */ { on, reading }) {
      const speed = clamp(reading('fan') ?? 40, 5, 100);
      node.style.setProperty('--turn', `${(5.4 - speed * 0.045).toFixed(2)}s`);
      mark(node, 'data-on', on);
    },
  };
}
/** What a plug is giving: a ring that runs while there is current in it. */
function current() {
  const node = canvas(s('circle.gh-body', { cx: 24, cy: 24, r: 19.5 }), s('circle.gh-running', { cx: 24, cy: 24, r: 19.5, pathLength: 100 }), s('path.gh-bolt', { d: 'M25.6 13.5 16.8 25a1 1 0 0 0 .8 1.6h5.2l-1 8.2 9-11.6a1 1 0 0 0-.8-1.6h-5.3z' }));
  return {
    node,
    update(/** @type {any} */ { on, reading }) {
      const watts = reading('power');
      const running = on && (watts === undefined || watts > 1);
      node.style.setProperty('--turn', `${clamp(5 - Math.log10(Math.max(watts || 60, 1)) * 1.1, 1.1, 5).toFixed(2)}s`);
      mark(node, 'data-on', on);
      mark(node, 'data-running', running);
    },
  };
}
/** Bars that move while something is playing. */
function playing() {
  const node = canvas([0, 1, 2, 3, 4].map((index) => s('rect.gh-bar-of-sound', { x: 6 + index * 7.6, y: 10, width: 4.6, height: 28, rx: 2.3, style: { '--i': index } })));
  return { node, update: (/** @type {any} */ { on, reading }) => mark(node, 'data-on', reading('playing') ?? on) };
}

/**
 * One of the home's devices: a drawing of how it is, that in words, and its
 * name. A press switches it where it can be switched, and opens it where not.
 */
class GhDevice extends GhElement {
  build() {
    this.face = h('span.gh-device-face');
    this.name_ = h('span.gh-item-name');
    this.state_ = h('span.gh-device-state.gh-cut');
    this.button = h('button.gh-device', { type: 'button' }, this.face, h('span.gh-item-words', null, this.state_, this.name_));
    this.replaceChildren(this.button);
    pressable(this.button, async () => {
      const reading = this.reading('on');
      if (reading.value === undefined) {
        if (can.open && host && reading.device && reading.device.id) host.open({ device: reading.device.id });
        return;
      }
      haptic('tap');
      this.wish = { value: reading.value !== true, until: Date.now() + PATIENCE };
      this.update();
      if (!(await setSignal('on', reading.value !== true, this.at))) {
        this.wish = null;
        refuse(this.button);
      }
      setTimeout(() => this.isConnected && this.update(), PATIENCE + 50);
    });
  }
  update() {
    const device = deviceFor(this.at.device);
    const power = this.reading('on');
    if (this.wish && (power.value === this.wish.value || Date.now() > this.wish.until)) this.wish = null;
    const on = this.wish ? this.wish.value : power.value === true;
    const endpoint = device && device.endpoints[0];
    const state = (endpoint && endpoint.state) || {};
    const read = (/** @type {string} */ name) => readSignal(name, this.at).value;
    this.draw(device, endpoint, read);
    if (this.drawing) this.drawing.update({ on, state, reading: read });
    write(this.name_, this.attr('label') || (device ? device.name : '—'));
    write(this.state_, this.saying(device, on, power));
    const lamp = endpoint && endpoint.deviceKind === 'light';
    if (lamp) this.style.setProperty('--light', lightOf(state));
    mark(this, 'data-lamp', lamp);
    mark(this.button, 'aria-pressed', power.value === undefined ? null : on ? 'true' : 'false');
    mark(this.button, 'data-offline', Boolean(device) && device?.online === false);
  }
  /** Which drawing: its own kind's, a door's for what opens, its last day for what only measures. */
  draw(/** @type {any} */ device, /** @type {any} */ endpoint, /** @type {(name: string) => any} */ read) {
    const kind = (endpoint && endpoint.deviceKind) || '';
    const own = this.attr('icon');
    const measured = kind === 'sensor' ? ['temperature', 'co2', 'humidity', 'pm25', 'light', 'power'].find((name) => read(name) !== undefined) : undefined;
    const wanted = own ? `icon ${own}` : read('open') !== undefined ? 'door' : measured && can.history ? `day ${measured}` : DRAWINGS[kind] ? kind : `icon ${KIND_ICONS[kind] || 'circle-dot'}`;
    if (wanted === this.drawn) return;
    this.drawn = wanted;
    this.drawing = null;
    const [what, name] = wanted.split(' ');
    if (what === 'icon') this.face.replaceChildren(h('span.gh-bubble', null, icon(name, 19, true)));
    else if (what === 'day') this.face.replaceChildren(h('gh-spark', { signal: name || '', range: '24h' }));
    else {
      this.drawing = /** @type {any} */ (DRAWINGS[what || ''])();
      this.face.replaceChildren(this.drawing.node);
    }
  }
  /** The value somebody set, while it is on; else the state; else what it measures. */
  saying(/** @type {PanelDevice | null} */ device, /** @type {boolean} */ on, /** @type {Reading} */ power) {
    if (!device) return '';
    if (device.online === false) return 'Offline';
    const chosen = this.attr('signal');
    const say = (/** @type {string} */ name) => {
      const reading = readSignal(name, this.at);
      return reading.value === undefined ? null : inWords(reading.signal, reading.value);
    };
    if (chosen) return say(chosen) || '—';
    if (power.value !== undefined) return on ? say('level') || 'On' : 'Off';
    for (const name of ['position', 'locked', 'target', 'temperature', 'open', 'motion', 'air', 'co2', 'humidity', 'power', 'battery']) {
      const said = say(name);
      if (said) return name === 'position' ? (said === '0%' ? 'Closed' : said === '100%' ? 'Open' : `${said} open`) : said;
    }
    return '—';
  }
}
