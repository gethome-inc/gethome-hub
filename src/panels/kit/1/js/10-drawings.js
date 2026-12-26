// @ts-check
/// <reference path="./types.d.ts" />
/*
 * Drawings: a value as the thing it is. A dial of ticks, a ring, a tank with
 * water in it, and a home with its power moving through it.
 */

const TAU = Math.PI * 2;
/** The dial's sweep, as the apps' own thermostat has it: 270°, open at the foot. */
const SWEEP = 0.75;
const SWEEP_FROM = 0.375;

/** A point on a circle, `turn` going clockwise from three o'clock. */
const around = (/** @type {number} */ cx, /** @type {number} */ cy, /** @type {number} */ radius, /** @type {number} */ turn) =>
  /** @type {[number, number]} */ ([cx + radius * Math.cos(turn * TAU), cy + radius * Math.sin(turn * TAU)]);

/** The ticks of a dial, drawn once; `lightTicks` lights them up to a share. */
const TICKS = 57;
function drawTicks() {
  return Array.from({ length: TICKS }, (_, index) => {
    const turn = SWEEP_FROM + (index / (TICKS - 1)) * SWEEP;
    const [x1, y1] = around(100, 100, 81, turn), [x2, y2] = around(100, 100, 95, turn);
    return s('line.gh-tick-mark', { x1: x1.toFixed(2), y1: y1.toFixed(2), x2: x2.toFixed(2), y2: y2.toFixed(2), style: { '--i': index } });
  });
}
function lightTicks(/** @type {any[]} */ ticks, /** @type {number | null} */ share) {
  const lit = share === null ? -1 : Math.round(share * (ticks.length - 1));
  ticks.forEach((tick, index) => mark(tick, 'data-lit', share !== null && share > 0 && index <= lit));
}

/**
 * A reading on a dial of ticks, for one that has a scale: air, a level, a load.
 * `signal`, `min`, `max`, `label` (under the number), `goal`, and the ranges
 * that colour it (`good`, `warning`, `critical`).
 */
class GhGauge extends GhElement {
  static reads = ['goal', 'size', 'sub'];
  build() {
    this.ticks = drawTicks();
    this.goal = s('circle.gh-goal-dot', { r: 3, hidden: true });
    this.svg = s('svg.gh-dial-face', { viewBox: '0 0 200 172', 'aria-hidden': 'true' }, this.ticks, this.goal);
    this.num_ = num('l');
    this.name_ = h('span.gh-label.gh-cut');
    this.sub_ = h('span.gh-caption.gh-cut');
    this.append(this.svg, h('div.gh-dial-middle', null, this.num_, this.name_, this.sub_));
    mark(this, 'role', 'meter');
  }
  update() {
    const reading = this.reading();
    const { min, max } = this.bounds(reading);
    const amount = Number(reading.value);
    const known = reading.value !== undefined && reading.value !== '' && Number.isFinite(amount);
    mark(this, 'data-tone', this.toneOf(reading));
    lightTicks(this.ticks, known && max > min ? clamp((amount - min) / (max - min), 0, 1) : null);
    const goal = this.numeric('goal');
    mark(this.goal, 'hidden', goal === undefined);
    if (goal !== undefined && max > min) {
      const [x, y] = around(100, 100, 74, SWEEP_FROM + clamp((goal - min) / (max - min), 0, 1) * SWEEP);
      mark(this.goal, 'cx', x.toFixed(2));
      mark(this.goal, 'cy', y.toFixed(2));
    }
    setNum(this.num_, this.written(reading), reading.value);
    const label = this.labelOf(reading);
    write(this.name_, label);
    write(this.sub_, this.attr('sub') || '');
    mark(this.sub_, 'hidden', !this.attr('sub'));
    mark(this, 'aria-label', label);
    mark(this, 'aria-valuenow', known ? amount : null);
    mark(this, 'aria-valuemin', min);
    mark(this, 'aria-valuemax', max);
  }
}

/** How much of the whole, round: a charge, a cycle, a goal. `signal`, `min`, `max`, `label`, `size` (s m l). */
class GhRing extends GhElement {
  static reads = ['size', 'sub'];
  build() {
    this.fill_ = s('circle.gh-ring-fill', { cx: 50, cy: 50, r: 44, pathLength: 100 });
    this.svg = s('svg', { viewBox: '0 0 100 100', 'aria-hidden': 'true' }, s('circle.gh-ring-track', { cx: 50, cy: 50, r: 44 }), this.fill_);
    this.num_ = num('m');
    this.name_ = h('span.gh-caption.gh-cut');
    this.append(this.svg, h('div.gh-ring-middle', null, this.num_, this.name_));
    mark(this, 'role', 'meter');
  }
  update() {
    const reading = this.reading();
    const { min, max } = this.bounds(reading);
    const amount = Number(reading.value);
    const known = reading.value !== undefined && reading.value !== '' && Number.isFinite(amount);
    const share = known && max > min ? clamp((amount - min) / (max - min), 0, 1) : 0;
    mark(this, 'data-tone', this.toneOf(reading));
    this.fill_.style.strokeDasharray = `${share * 100} 100`;
    mark(this.fill_, 'data-none', share === 0);
    mark(this.num_, 'data-size', this.attr('size') === 's' ? 's' : this.attr('size') === 'l' ? 'l' : 'm');
    setNum(this.num_, this.written(reading), reading.value);
    const label = this.attr('label') ?? '';
    write(this.name_, label);
    mark(this.name_, 'hidden', !label);
    mark(this, 'aria-label', label || (reading.signal && reading.signal.label));
    mark(this, 'aria-valuenow', known ? amount : null);
  }
}

/**
 * Something with a level: water, salt, feed, oil. `signal`, `min`, `max`,
 * `label`, `sub`, and `critical="..15"` for when it wants filling.
 */
class GhTank extends GhElement {
  static reads = ['sub'];
  build() {
    this.key = `gh${(ids += 1)}`;
    const wave = 'M0 4C10 0 20 0 30 4S50 8 60 4 80 0 90 4 110 8 120 4 140 0 150 4 170 8 180 4V130H0Z';
    this.water = s('g.gh-water', null, s('path.gh-wave-back', { d: wave }), s('path.gh-wave', { d: wave }));
    this.svg = s('svg.gh-vessel', { viewBox: '0 0 84 112', 'aria-hidden': 'true' },
      s('defs', null, s('clipPath', { id: this.key }, s('rect', { x: 0, y: 0, width: 84, height: 112, rx: 22 }))),
      s('g', { 'clip-path': `url(#${this.key})` }, s('rect.gh-vessel-back', { width: 84, height: 112 }), this.water,
        [0.25, 0.5, 0.75].map((part) => s('line.gh-vessel-mark', { x1: 72, x2: 84, y1: 112 * part, y2: 112 * part }))));
    this.num_ = num('l');
    this.name_ = h('span.gh-label.gh-cut');
    this.sub_ = h('span.gh-stat-sub');
    this.words_ = h('div.gh-tank-words', null, this.name_, this.num_, this.sub_);
    this.append(this.svg, this.words_);
    mark(this, 'role', 'meter');
  }
  update() {
    const reading = this.reading();
    const { min, max } = this.bounds(reading);
    const amount = Number(reading.value);
    const known = reading.value !== undefined && reading.value !== '' && Number.isFinite(amount);
    const share = known && max > min ? clamp((amount - min) / (max - min), 0, 1) : 0;
    mark(this, 'data-tone', this.toneOf(reading, this.attr('signal') && this.attr('signal')?.startsWith('custom.') ? 'sky' : undefined));
    // The surface stays inside the glass at both ends, so full looks full and
    // the last of it can still be seen.
    this.water.style.transform = `translateY(${known ? 104 - share * 100 : 120}px)`;
    write(this.name_, this.labelOf(reading));
    setNum(this.num_, this.written(reading), reading.value);
    write(this.sub_, this.attr('sub') || '');
    mark(this.sub_, 'hidden', !this.attr('sub'));
    mark(this, 'aria-label', this.labelOf(reading));
    mark(this, 'aria-valuenow', known ? amount : null);
  }
}

/** One end of a flow — see `gh-flow`. */
class GhNode extends GhElement {
  update() {
    const flow = /** @type {any} */ (this.closest('gh-flow'));
    if (flow && flow.built) flow.update();
  }
}

/**
 * Power, water or heat moving through a home. The `gh-node` marked `home`
 * stands in the middle and up to five others round it; each one's value is what
 * it gives the home, and one below nought takes from it, which is the way the
 * dots along its line run. The numbers are written without their sign, because
 * the dots say it better. `label` and `unit` stand over the drawing, once.
 */
class GhFlow extends GhElement {
  build() {
    this.nodes = /** @type {GhNode[]} */ ([...this.querySelectorAll('gh-node')]);
    this.name_ = h('span.gh-label.gh-cut');
    this.unit_ = h('span.gh-label');
    this.head = h('div.gh-control-head', null, this.name_, this.unit_);
    this.svg = s('svg', { 'aria-hidden': 'true' });
    this.stage = h('div.gh-flow-stage', null, this.svg);
    this.append(this.head, this.stage);
    this.parts = new Map(this.nodes.map((node) => {
      const box = h('span.gh-flow-box');
      const name = h('span.gh-flow-name.gh-cut'), value = h('span.gh-flow-value');
      const place = h('div.gh-flow-node', { 'data-home': node.hasAttribute('home') }, box, h('span.gh-flow-words', null, name, value));
      this.stage.append(place);
      return [node, { box, name, value, place, drawn: '', lines: [] }];
    }));
    this.watching = new ResizeObserver(() => this.lay());
    this.watching.observe(this.stage);
  }
  disconnectedCallback() {
    super.disconnectedCallback();
    if (this.watching) this.watching.disconnect();
  }
  connectedCallback() {
    super.connectedCallback();
    if (this.watching) this.watching.observe(this.stage);
  }
  /** Where each one stands: above the home, at its sides, then under it. */
  lay() {
    const width = this.stage.clientWidth;
    if (!width || width === this.width) return;
    this.width = width;
    const rows = width < 250;
    mark(this, 'data-rows', rows);
    const others = this.nodes.filter((node) => !node.hasAttribute('home'));
    const under = others.length > 3;
    const height = under ? 284 : 186;
    this.stage.style.height = rows ? '' : `${height}px`;
    mark(this.svg, 'width', width);
    mark(this.svg, 'height', height);
    const middle = { x: width / 2, y: 126 };
    const spots = [{ x: width / 2, y: 27 }, { x: 36, y: 126 }, { x: width - 36, y: 126 }, { x: width * 0.27, y: 224 }, { x: width * 0.73, y: 224 }];
    this.svg.replaceChildren();
    others.forEach((node, index) => {
      const part = /** @type {any} */ (this.parts.get(node));
      const spot = spots[index] || spots[0];
      if (!spot) return;
      part.place.style.cssText = `left:${spot.x}px;top:${spot.y}px`;
      mark(part.place, 'data-side', index === 0 ? 'top' : null);
      // From under one box to under the other, so a dot comes out of one and
      // goes into the next.
      const path = index === 0 ? `M${spot.x},${spot.y + 20}V${middle.y - 20}`
        : index < 3 ? `M${spot.x + (index === 1 ? 20 : -20)},${spot.y}H${middle.x + (index === 1 ? -20 : 20)}`
        : `M${spot.x},${spot.y - 27}C${spot.x},${middle.y + 34} ${middle.x + (index === 3 ? -56 : 56)},${middle.y + 12} ${middle.x + (index === 3 ? -27 : 27)},${middle.y + 12}`;
      part.lines = [s('path.gh-flow-line', { d: path }), s('path.gh-flow-dots.is-ring', { d: path }), s('path.gh-flow-dots', { d: path })];
      this.svg.append(...part.lines);
    });
    const home = this.nodes.find((node) => node.hasAttribute('home'));
    const part = /** @type {any} */ (home && this.parts.get(home));
    if (part) part.place.style.cssText = `left:${middle.x}px;top:${middle.y}px`;
    this.update();
  }
  update() {
    const unit = this.attr('unit');
    const label = this.attr('label') || '';
    write(this.name_, label);
    write(this.unit_, unit || '');
    mark(this.head, 'hidden', !label && !unit);
    const others = this.nodes.filter((node) => !node.hasAttribute('home'));
    const amounts = others.map((node) => Number(node.reading().value) || 0);
    const most = Math.max(...amounts.map(Math.abs), 0.001);
    for (const node of this.nodes) {
      const part = /** @type {any} */ (this.parts.get(node));
      const reading = node.reading();
      const wanted = node.attr('icon') || (node.hasAttribute('home') ? 'house' : 'zap');
      if (part.drawn !== wanted) {
        part.drawn = wanted;
        part.box.replaceChildren(icon(wanted, 21));
      }
      const said = written(reading.signal, typeof reading.value === 'string' ? reading.value.replace(/^-/, '') : typeof reading.value === 'number' ? Math.abs(reading.value) : reading.value,
        { unit: node.attr('unit') ?? unit, digits: node.numeric('digits') ?? this.numeric('digits') ?? null });
      write(part.name, node.labelOf(reading));
      // The unit is written once, over the drawing, where there is one.
      write(part.value, unit || !said.unit ? said.text : `${said.text}${said.tight ? '' : ' '}${said.unit}`);
      mark(part.place, 'data-tone', node.attr('tone') || 'accent');
      const amount = Number(reading.value) || 0;
      const still = Math.abs(amount) < (node.numeric('least') ?? most * 0.01);
      for (const line of part.lines) {
        mark(line, 'data-tone', node.attr('tone') || 'accent');
        mark(line, 'data-still', still);
        mark(line, 'data-back', amount < 0);
        line.style.setProperty('--pace', `${(3.6 - 2.1 * (Math.abs(amount) / most)).toFixed(2)}s`);
      }
    }
  }
}
