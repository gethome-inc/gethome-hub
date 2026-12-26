// @ts-check
/// <reference path="./types.d.ts" />
/*
 * What it did: lines, bars, small lines, strips of a day and a week of hours.
 *
 * Three habits are the apps' own and are kept here. A silence is drawn as a
 * hole, because a line across an afternoon nobody has readings for says the
 * room was steady, which nobody knows. An axis never closes in on noise: a room
 * that sat within two tenths of a degree all evening is drawn as a room that
 * did nothing. And a finger on a chart reads it, in a small tag at the point
 * under the finger.
 */

let ids = 0;

/** A smooth line through points that never overshoots them (monotone cubic). */
function curve(/** @type {Array<[number, number]>} */ points) {
  const count = points.length;
  if (count === 0) return '';
  const at = (/** @type {number} */ index) => /** @type {[number, number]} */ (points[clamp(index, 0, count - 1)]);
  const fix = (/** @type {number} */ value) => value.toFixed(2);
  let path = `M${fix(at(0)[0])},${fix(at(0)[1])}`;
  if (count === 1) return path;
  if (count === 2) return `${path}L${fix(at(1)[0])},${fix(at(1)[1])}`;
  const slope = /** @type {number[]} */ ([]);
  const secant = /** @type {number[]} */ ([]);
  for (let index = 0; index < count - 1; index += 1) {
    const [x0, y0] = at(index), [x1, y1] = at(index + 1);
    secant.push(x1 === x0 ? 0 : (y1 - y0) / (x1 - x0));
  }
  for (let index = 0; index < count; index += 1) {
    const before = secant[index - 1], after = secant[index];
    if (before === undefined) slope.push(after ?? 0);
    else if (after === undefined) slope.push(before);
    else slope.push(before * after <= 0 ? 0 : (3 * (before + after)) / ((2 * after + before) / before + (after + 2 * before) / after));
  }
  for (let index = 0; index < count - 1; index += 1) {
    const [x0, y0] = at(index), [x1, y1] = at(index + 1);
    const third = (x1 - x0) / 3;
    path += `C${fix(x0 + third)},${fix(y0 + third * (slope[index] ?? 0))} ${fix(x1 - third)},${fix(y1 - third * (slope[index + 1] ?? 0))} ${fix(x1)},${fix(y1)}`;
  }
  return path;
}

/** The runs of a series that nobody was silent between, reaching both edges where that is honest. */
function runsOf(/** @type {Series} */ series) {
  const points = series.points.slice();
  const first = points[0];
  // Left is an approach: the reading before the window is real, so the line
  // comes in along the segment that crosses the edge.
  if (series.before && first && first.t - series.before.t <= series.gap && first.t > series.start) {
    const part = (series.start - series.before.t) / (first.t - series.before.t);
    const v = series.before.v + (first.v - series.before.v) * part;
    points.unshift({ t: series.start, v, low: v, high: v });
  }
  // Right is a hold: it has stayed where it was since the device last spoke,
  // for as long as it is usually quiet.
  const last = points[points.length - 1];
  if (last && series.end - last.t <= series.gap && series.end > last.t) points.push({ ...last, t: series.end, low: last.v, high: last.v });
  // And the first of a window that opened between two readings held from its edge.
  const opening = points[0];
  if (opening && opening.t > series.start && opening.t - series.start <= series.gap) points.unshift({ ...opening, t: series.start, low: opening.v, high: opening.v });
  const runs = /** @type {Point[][]} */ ([]);
  for (const point of points) {
    const run = runs[runs.length - 1];
    const previous = run && run[run.length - 1];
    if (run && previous && point.t - previous.t <= series.gap) run.push(point);
    else runs.push([point]);
  }
  return runs;
}

/**
 * A stretch in no more than `most` bars, each the mean of what fell in it: a
 * bar narrower than the gap beside it is a comb, not a chart.
 */
function gathered(/** @type {any} */ shape, /** @type {number} */ most) {
  const span = shape.end - shape.start;
  if (shape.points.length <= most || span <= 0) return shape.points;
  const steps = [600_000, 900_000, 1_200_000, 1_800_000, 2_700_000, HOUR, 2 * HOUR, 3 * HOUR, 6 * HOUR, 12 * HOUR];
  const pace = steps.find((step) => span / step <= most) || 24 * HOUR;
  const held = /** @type {Map<number, any[]>} */ (new Map());
  for (const point of shape.points) {
    const at = Math.floor(point.t / pace) * pace;
    held.set(at, [...(held.get(at) || []), point]);
  }
  return [...held].map(([t, points]) => {
    const v = points.reduce((sum, point) => sum + point.v, 0) / points.length;
    return { t: clamp(t + pace / 2, shape.start, shape.end), v, low: Math.min(...points.map((point) => point.low)), high: Math.max(...points.map((point) => point.high)), text: '' };
  });
}

/** Where the hours or the days fall on an axis, no closer than `room` apart. */
function timeTicks(/** @type {number} */ start, /** @type {number} */ end, /** @type {number} */ width, /** @type {number} */ room) {
  const span = end - start;
  const daily = span > 30 * HOUR;
  const steps = daily ? [24, 48, 72] : [1, 2, 3, 6, 12];
  const step = steps.find((hours) => (width * hours * HOUR) / span >= room) || steps[steps.length - 1] || 6;
  const ticks = /** @type {Array<{ t: number, text: string }>} */ ([]);
  const cursor = new Date(start);
  cursor.setMinutes(0, 0, 0);
  if (daily) cursor.setHours(0);
  else cursor.setHours(Math.ceil(cursor.getHours() / step) * step);
  for (let guard = 0; guard < 60 && cursor.getTime() <= end; guard += 1) {
    const t = cursor.getTime();
    if (t >= start) ticks.push({ t, text: daily ? weekday.format(t).toUpperCase() : clock.format(t).replace(/:00(?=\s|$)/, span <= 7 * HOUR ? ':00' : '') });
    cursor.setHours(cursor.getHours() + step);
  }
  return ticks;
}

/**
 * A chart of a signal, or of numbers a script hands it.
 *
 * `signal`, `range` (1h 3h 6h 12h 24h 3d 7d), `ranges="6h,24h,7d"` for a choice,
 * `kind` (area, line, band, bars), `size` (s m l), `goal`, `zone="18..24"`,
 * `highlight` (now, max, min, or a name) for the one bar in colour, and `mark`
 * (the same words) to leave the cursor standing on a point. A script sets
 * `chart.data = [{ x: 'Mon', y: 3.1 }]` — or `{ t: <when>, y }` — and the same
 * can stand in the markup as `data='[…]'`.
 */
class GhChart extends GhElement {
  static reads = ['range', 'ranges', 'kind', 'size', 'goal', 'zone', 'highlight', 'mark', 'data', 'note'];
  constructor() {
    super();
    /** @type {any[] | null} */
    this.rows = null;
    /** @type {Series | null} */
    this.series = null;
    this.key = `gh${(ids += 1)}`;
  }
  /** @param {any[] | null} rows */
  set data(rows) {
    this.rows = Array.isArray(rows) ? rows : null;
    this.traced = false;
    if (this.built) this.update();
  }
  get data() {
    return this.rows;
  }
  build() {
    this.num_ = num('m');
    this.name_ = h('span.gh-label.gh-cut');
    this.pick = h('div.gh-ranges', { role: 'group', hidden: true });
    this.words_ = h('div.gh-chart-words', null, this.num_, this.name_);
    this.head = h('div.gh-chart-head', null, this.words_, this.pick);
    this.plot = h('div.gh-plot');
    this.svg = s('svg', { 'aria-hidden': 'true' });
    this.tip = h('div.gh-tip', { hidden: true }, h('b'), h('span'), h('i'));
    this.empty = h('div.gh-plot-empty.gh-caption', { hidden: true });
    this.plot.append(this.svg, this.tip, this.empty);
    this.prepend(this.head, this.plot);
    this.scrub();
    this.watching = new ResizeObserver(() => {
      const width = this.plot.clientWidth;
      if (Math.abs(width - (this.width || 0)) > 0.5) this.draw();
    });
    this.watching.observe(this.plot);
  }
  disconnectedCallback() {
    super.disconnectedCallback();
    if (this.watching) this.watching.disconnect();
  }
  connectedCallback() {
    super.connectedCallback();
    if (this.watching) this.watching.observe(this.plot);
  }
  update() {
    const reading = this.reading();
    mark(this, 'data-tone', this.toneOf(reading));
    mark(this.plot, 'data-size', this.attr('size') || 'm');
    this.ranges();
    const inline = this.attr('data');
    if (inline !== null && inline !== this.inline) {
      this.inline = inline;
      try {
        const rows = JSON.parse(inline);
        this.rows = Array.isArray(rows) ? rows : null;
        this.traced = false;
      } catch (error) {
        report(error);
      }
    }
    const silent = this.attr('label') === '';
    mark(this.words_, 'hidden', silent);
    mark(this.head, 'hidden', silent && this.pick.hidden);
    if (!silent) this.say(reading);
    if (this.attr('signal') && !this.rows) this.load();
    else this.draw();
  }
  /**
   * The number over the plot: the signal as it is now; for numbers of the
   * panel's own, the bar in colour, or the last. A finger reads the plot in the
   * plot, and leaves this one alone.
   */
  say(/** @type {Reading | any} */ reading) {
    const label = this.labelOf(reading), note = this.attr('note');
    const shape = reading.value === undefined && this.rows ? /** @type {any} */ (this.shape()) : null;
    const chosen = shape ? this.chosen(shape, this.attr('highlight')) : null;
    const point = shape ? shape.points[chosen ?? shape.points.length - 1] : null;
    const value = point ? point.v : reading.value;
    setNum(this.num_, this.written({ ...reading, value }), value);
    write(this.name_, [label, note].filter(Boolean).join(' · '));
  }
  ranges() {
    const offered = (this.attr('ranges') || '').split(',').map((part) => part.trim()).filter((part) => part in RANGES);
    this.range = this.range && offered.includes(this.range) ? this.range : this.attr('range') || offered[0] || '24h';
    if (this.offered !== offered.join()) {
      this.offered = offered.join();
      this.pick.replaceChildren(...offered.map((range) => {
        const button = h('button', { type: 'button', 'data-range': range }, range);
        pressable(button, () => {
          if (this.range === range) return;
          haptic('select');
          this.range = range;
          this.traced = false;
          this.update();
        });
        return button;
      }));
      mark(this.pick, 'hidden', offered.length < 2);
    }
    for (const button of this.pick.children) mark(button, 'aria-pressed', button.getAttribute('data-range') === this.range ? 'true' : 'false');
  }
  async load() {
    const range = this.range || '24h';
    const name = this.attr('signal') || '';
    const wanted = `${name} ${range}`;
    this.wanted = wanted;
    const series = await historyOf(name, range, this.at);
    if (this.wanted !== wanted) return;
    this.series = series;
    this.asked = true;
    this.draw();
  }

  /** The numbers to draw, whichever way they came. */
  shape() {
    const signal = this.reading().signal;
    if (this.rows) {
      const timed = this.rows.length > 0 && this.rows.every((row) => finite(Number(row.t)) !== undefined && row.t !== undefined);
      const points = this.rows.map((row, index) => {
        const v = Number(row.y);
        return { t: timed ? Number(row.t) : index, v, low: finite(row.low) ?? v, high: finite(row.high) ?? v, text: row.x !== undefined ? String(row.x) : '', tone: row.tone };
      }).filter((point) => Number.isFinite(point.v));
      if (!points.length) return null;
      const steps = points.slice(1).map((point, index) => point.t - /** @type {any} */ (points[index]).t);
      const start = /** @type {any} */ (points[0]).t, end = /** @type {any} */ (points[points.length - 1]).t;
      return { timed, points, start, end, gap: timed ? Math.max(...steps, 1) * 1.5 : Infinity, before: null, span: this.numeric('span') || 0 };
    }
    if (!this.series || !this.series.points.length) return null;
    return { timed: true, ...this.series, span: (signal && signal.span) || 0 };
  }

  draw() {
    const width = this.plot.clientWidth, height = this.plot.clientHeight;
    this.width = width;
    if (!width || !height) return;
    const shape = /** @type {any} */ (this.shape());
    const waiting = this.attr('signal') && !this.rows && !this.asked;
    mark(this.empty, 'hidden', Boolean(shape));
    write(this.empty, waiting ? '' : can.history || this.rows ? 'Nothing recorded yet' : 'No history here');
    this.svg.replaceChildren();
    this.map = null;
    if (!shape) return mark(this.tip, 'hidden', true);
    mark(this.svg, 'width', width);
    mark(this.svg, 'height', height);

    const signal = this.reading().signal;
    const kind = this.attr('kind') || (this.rows && !shape.timed ? 'bars' : this.attr('signal') === 'power' ? 'bars' : 'area');
    const bars = kind === 'bars';
    if (shape.timed) {
      shape.points = gathered(shape, Math.max(Math.floor(width / (bars ? 9 : 7)), 12));
      // Gathered further apart than a silence is long, they are still one run.
      shape.gap = Math.max(shape.gap, this.pace(shape) * 1.6);
    }
    const goal = this.numeric('goal');
    const small = this.plot.dataset.size === 's';
    const foot = 30, top = small ? 8 : 16;
    const floor = height - foot;

    let low = Math.min(...shape.points.map((/** @type {any} */ point) => (kind === 'band' ? point.low : bars ? Math.min(point.v, 0) : point.v)));
    let high = Math.max(...shape.points.map((/** @type {any} */ point) => (kind === 'band' ? point.high : point.v)));
    if (shape.before && !bars) {
      low = Math.min(low, shape.before.v);
      high = Math.max(high, shape.before.v);
    }
    if (goal !== undefined) {
      low = Math.min(low, goal);
      high = Math.max(high, goal);
    }
    low = this.numeric('min') ?? low;
    high = this.numeric('max') ?? high;
    if (bars) low = Math.min(low, 0);
    const tight = shape.span - (high - low);
    if (tight > 0 && !bars) {
      low -= tight / 2;
      high += tight / 2;
    }
    if (high === low) high = low + 1;
    // Points of room under the line, and enough for the words of its lowest.
    const under = bars ? 0 : small ? 8 : 22;
    const y = (/** @type {number} */ value) => floor - under - ((value - low) / (high - low)) * (floor - under - top);
    const ground = bars ? y(0) : floor;

    const slots = shape.timed ? 0 : shape.points.length;
    const step = slots ? width / slots : bars ? width / Math.max(shape.points.length, 1) : 0;
    // Timed bars stand wholly inside the plot, half a bar in from its edges.
    const inset = bars && !slots ? Math.min(step / 2, 6) : 0;
    const x = slots ? (/** @type {number} */ t) => (t + 0.5) * step : (/** @type {number} */ t) => inset + ((t - shape.start) / Math.max(shape.end - shape.start, 1)) * (width - 2 * inset);

    const layers = [];
    const zone = (this.attr('zone') || '').split('..');
    if (zone.length === 2) {
      const upper = zone[1] === '' ? 0 : y(Number(zone[1])), lower = zone[0] === '' ? floor : y(Number(zone[0]));
      layers.push(s('rect.gh-zone', { x: 0, width, y: clamp(upper, 0, floor), height: Math.max(clamp(lower, 0, floor) - clamp(upper, 0, floor), 0), rx: 6 }));
    }

    const lit = this.chosen(shape, this.attr('highlight'));
    const standing = this.chosen(shape, this.attr('mark'));
    // Under the plot: the hours, the days, or what each bar is called, each at
    // a small tick of its own.
    const labels = shape.timed ? timeTicks(shape.start, shape.end, width, 56).map((tick) => ({ x: x(tick.t), text: tick.text, lit: false }))
      : shape.points.map((/** @type {any} */ point, /** @type {number} */ index) => ({ x: x(point.t), text: point.text, lit: index === (standing ?? lit), index }))
        .filter((/** @type {any} */ label) => label.text && label.index % Math.ceil(28 / step) === 0);
    layers.push(s('line.gh-floor', { x1: 0, x2: width, y1: ground, y2: ground }));
    for (const label of labels) {
      const edge = label.x < 12 ? 'start' : label.x > width - 12 ? 'end' : 'middle';
      if (!bars) layers.push(s('line.gh-notch', { x1: clamp(label.x, 1, width - 1), x2: clamp(label.x, 1, width - 1), y1: floor + 7, y2: floor + 11 }));
      layers.push(s('text.gh-tick', { x: clamp(label.x, 0, width), y: height - 3, 'text-anchor': edge, 'data-lit': label.lit }, label.text));
    }

    if (bars) {
      const gap = step > 30 ? step * 0.32 : step > 16 ? 5 : step > 8 ? 3 : step > 5 ? 2 : 1;
      const thick = shape.timed ? Math.max((width / Math.max((shape.end - shape.start) / this.pace(shape), 1)) - gap, 1.5) : Math.max(step - gap, 2);
      const round = Math.min(thick / 2, 7);
      shape.points.forEach((/** @type {any} */ point, /** @type {number} */ index) => {
        const from = y(Math.max(point.v, 0)), to = y(Math.min(point.v, 0));
        layers.push(s('rect.gh-column', {
          x: x(point.t) - thick / 2, width: thick, y: Math.min(from, floor - 3), height: Math.max(to - from, 3), rx: round,
          'data-index': index, 'data-tone': point.tone, 'data-muted': (lit !== null && lit !== index) || point.v === 0,
          style: { '--i': index / Math.max(shape.points.length, 1) },
        }));
      });
    } else {
      const runs = runsOf(shape);
      if (slots > 1) {
        // Named points stand in the middle of their names; the line itself runs
        // on to both edges, leaning the way it was going.
        const run = /** @type {any[]} */ (runs[0]), [first, second] = run, [before, last] = run.slice(-2);
        run.unshift({ ...first, t: -0.5, v: clamp(first.v - (second.v - first.v) * 0.25, low, high) });
        run.push({ ...last, t: slots - 0.5, v: clamp(last.v + (last.v - before.v) * 0.25, low, high) });
      }
      const gradient = `${this.key}g`;
      layers.push(s('defs', null, s('linearGradient', { id: gradient, x1: 0, x2: 0, y1: 0, y2: 1 },
        s('stop', { offset: 0, 'stop-color': 'var(--tone)', 'stop-opacity': 0.2 }), s('stop', { offset: 1, 'stop-color': 'var(--tone)', 'stop-opacity': 0 }))));
      for (const run of runs) {
        const line = curve(run.map((point) => [x(point.t), y(point.v)]));
        const left = x(/** @type {Point} */ (run[0]).t), right = x(/** @type {Point} */ (run[run.length - 1]).t);
        if (kind === 'band' && run.length > 1) {
          const upper = curve(run.map((point) => [x(point.t), y(point.high)]));
          const lower = curve(run.slice().reverse().map((point) => [x(point.t), y(point.low)])).replace(/^M/, 'L');
          layers.push(s('path.gh-band', { d: `${upper}${lower}Z` }));
        } else if (kind === 'area' && run.length > 1) {
          layers.push(s('path.gh-area', { d: `${line}L${right.toFixed(2)},${floor}L${left.toFixed(2)},${floor}Z`, fill: `url(#${gradient})` }));
        }
        layers.push(run.length > 1 ? s('path.gh-line', { d: line, pathLength: 1 }) : s('circle.gh-dot', { cx: left, cy: y(/** @type {Point} */ (run[0]).v), r: 3 }));
      }
      // Where it has got to: the one point of the line that is still true.
      const last = /** @type {any} */ (runs[runs.length - 1]).slice(-1)[0];
      if (shape.timed && signal && standing === null) layers.push(s('circle.gh-end', { cx: x(last.t), cy: y(last.v), r: 4.5 }));
    }
    if (goal !== undefined) layers.push(s('line.gh-goal', { x1: 0, x2: width, y1: y(goal), y2: y(goal) }));

    if (!bars && !small && signal && standing === null) {
      // The most and the least of the stretch, where they fall.
      const peak = shape.points.reduce((/** @type {any} */ best, /** @type {any} */ next) => (next.v > best.v ? next : best));
      const dip = shape.points.reduce((/** @type {any} */ best, /** @type {any} */ next) => (next.v < best.v ? next : best));
      if (peak.v - dip.v > (shape.span || 0) / 10) {
        for (const [point, above] of [[peak, true], [dip, false]]) {
          const at = x(point.t), edge = at < 22 ? 'start' : at > width - 26 ? 'end' : 'middle';
          layers.push(s('text.gh-extreme', { x: clamp(at, 0, width), y: above ? Math.max(y(point.v) - 8, 10) : Math.min(y(point.v) + 16, floor - 4), 'text-anchor': edge },
            inWords(signal, point.v, { unit: this.attr('unit'), digits: this.numeric('digits') ?? null })));
        }
      }
    }

    this.cursor = s('g.gh-cursor', { hidden: true }, s('line', { y1: 2, y2: ground }), s('circle', { r: 5.5 }));
    layers.push(this.cursor);
    this.svg.append(...layers);
    this.map = { shape, x, y, bars, floor, width, lit, standing };
    if (standing !== null) this.point(standing);
    else if (this.finger === undefined) mark(this.tip, 'hidden', true);
    mark(this.svg, 'data-fresh', !this.traced && !isStill());
    this.traced = true;
  }
  /** How far apart a timed series' points usually are. */
  pace(/** @type {any} */ shape) {
    const steps = shape.points.slice(1).map((/** @type {any} */ point, /** @type {number} */ index) => point.t - shape.points[index].t).sort((/** @type {number} */ a, /** @type {number} */ b) => a - b);
    return steps[Math.floor(steps.length / 4)] || shape.end - shape.start || 1;
  }
  /** The point somebody meant by `now`, `max`, `min` or a bar's own name; null where they named none. */
  chosen(/** @type {any} */ shape, /** @type {string | null} */ wanted) {
    if (!wanted) return null;
    const count = shape.points.length;
    if (wanted === 'now' || wanted === 'last') return count - 1;
    if (wanted === 'max' || wanted === 'min') {
      return shape.points.reduce((/** @type {number} */ at, /** @type {any} */ next, /** @type {number} */ index) =>
        (wanted === 'min' ? next.v < shape.points[at].v : next.v > shape.points[at].v) ? index : at, 0);
    }
    const named = shape.points.findIndex((/** @type {any} */ point) => point.text && point.text.toLowerCase() === wanted.toLowerCase());
    return named >= 0 ? named : /^\d+$/.test(wanted) ? clamp(Number(wanted), 0, count - 1) : null;
  }

  /** Stands the cursor on a point and says it there. */
  point(/** @type {number} */ index) {
    const map = this.map;
    const point = map && map.shape.points[index];
    if (!point) return;
    const value = point.v;
    const at = map.x(point.t), high = map.y(value);
    const [line, dot] = this.cursor.children;
    mark(this.cursor, 'hidden', map.bars);
    for (const name of ['x1', 'x2']) line.setAttribute(name, at.toFixed(1));
    dot.setAttribute('cx', at.toFixed(1));
    dot.setAttribute('cy', high.toFixed(1));
    if (map.bars) for (const column of this.svg.querySelectorAll('.gh-column')) mark(column, 'data-muted', Number(column.getAttribute('data-index')) !== index);
    const said = this.written({ ...this.reading(), value });
    const [number_, unit, when] = this.tip.children;
    write(number_, `${said.text}${said.tight ? said.unit : ''}`);
    write(unit, said.tight ? '' : said.unit);
    write(when, map.shape.timed ? moment(point.t, map.shape.end - map.shape.start) : '');
    mark(this.tip, 'hidden', false);
    // Beside the line where there is room for it, and over a bar.
    const wide = this.tip.offsetWidth, tall = this.tip.offsetHeight;
    const left = map.bars ? clamp(at - wide / 2, 0, map.width - wide) : at + 10 + wide > map.width ? at - 10 - wide : at + 10;
    const top = map.bars ? Math.max(high - tall - 8, -tall / 2) : clamp(high - tall - 4, 0, map.floor - tall);
    this.tip.style.transform = `translate(${left.toFixed(1)}px, ${top.toFixed(1)}px)`;
  }

  /** A finger reads the chart. A drag down the page still scrolls it. */
  scrub() {
    const read = (/** @type {PointerEvent} */ event) => {
      const map = this.map;
      if (!map) return;
      const across = event.clientX - this.plot.getBoundingClientRect().left;
      let best = 0;
      map.shape.points.forEach((/** @type {any} */ point, /** @type {number} */ index) => {
        if (Math.abs(map.x(point.t) - across) < Math.abs(map.x(map.shape.points[best].t) - across)) best = index;
      });
      if (best === this.finger) return;
      this.finger = best;
      haptic('select');
      this.point(best);
    };
    const leave = () => {
      if (this.finger === undefined) return;
      this.finger = undefined;
      const map = this.map;
      if (!map) return;
      if (map.standing !== null) return this.point(map.standing);
      mark(this.cursor, 'hidden', true);
      mark(this.tip, 'hidden', true);
      for (const column of this.svg.querySelectorAll('.gh-column')) mark(column, 'data-muted', map.lit !== null && Number(column.getAttribute('data-index')) !== map.lit);
    };
    this.plot.addEventListener('pointerdown', read);
    this.plot.addEventListener('pointermove', (/** @type {PointerEvent} */ event) => {
      if (event.pointerType === 'mouse' || event.pressure > 0 || this.finger !== undefined) read(event);
    });
    for (const name of ['pointerup', 'pointerleave', 'pointercancel']) this.plot.addEventListener(name, leave);
  }
}

/** A line small enough to stand in a row: the last day of a signal, no words. */
class GhSpark extends GhElement {
  static reads = ['range', 'data'];
  build() {
    this.svg = s('svg', { viewBox: '0 0 100 30', preserveAspectRatio: 'none', 'aria-hidden': 'true' });
    this.dot = h('i');
    this.replaceChildren(this.svg, this.dot);
  }
  /** @param {any} rows */
  set data(rows) {
    this.rows = rows;
    if (this.built) this.update();
  }
  async update() {
    const reading = this.reading();
    mark(this, 'data-tone', this.toneOf(reading));
    let series = null;
    const given = this.rows || (this.attr('data') ? this.attr('data')?.split(',').map(Number) : null);
    if (given) {
      const points = given.map((/** @type {any} */ v, /** @type {number} */ t) => ({ t, v: Number(v), low: Number(v), high: Number(v) }));
      series = { start: 0, end: points.length - 1, gap: Infinity, points, before: null };
    } else series = await historyOf(this.attr('signal') || '', this.attr('range') || '24h', this.at);
    mark(this, 'data-empty', !series || !series.points.length);
    if (!series || !series.points.length) return;
    const values = series.points.map((/** @type {any} */ point) => point.v);
    let low = Math.min(...values), high = Math.max(...values);
    const tight = ((reading.signal && reading.signal.span) || 0) - (high - low);
    if (tight > 0) {
      low -= tight / 2;
      high += tight / 2;
    }
    if (high === low) high = low + 1;
    const x = (/** @type {number} */ t) => ((t - series.start) / Math.max(series.end - series.start, 1)) * 100;
    const y = (/** @type {number} */ v) => 27 - ((v - low) / (high - low)) * 24;
    const runs = runsOf(series);
    this.svg.replaceChildren(...runs.map((run) => s('path.gh-line', { d: curve(run.map((point) => [x(point.t), y(point.v)])) })));
    const last = /** @type {any} */ (runs[runs.length - 1]).slice(-1)[0];
    this.dot.style.cssText = `left:${x(last.t)}%;top:${(y(last.v) / 30) * 100}%`;
  }
}

/**
 * When, across a day: `signal="power" above="5"` marks every stretch the washer
 * ran, and a script can hand over its own — `strip.spans = [[from, to], …]`.
 */
class GhStrip extends GhElement {
  static reads = ['above', 'below', 'range', 'note'];
  /** @param {any} spans */
  set spans(spans) {
    this.own = spans;
    if (this.built) this.update();
  }
  build() {
    this.name_ = h('span.gh-label.gh-cut');
    this.sum = h('span.gh-caption');
    this.head = h('div.gh-control-head', null, this.name_, this.sum);
    this.track = h('div.gh-strip-track');
    this.foot = h('div.gh-strip-foot.gh-caption');
    this.append(this.head, this.track, this.foot);
  }
  async update() {
    const reading = this.reading();
    mark(this, 'data-tone', this.toneOf(reading, 'accent'));
    write(this.name_, this.labelOf(reading));
    mark(this.head, 'hidden', this.attr('label') === '');
    const range = this.attr('range') || '24h';
    const end = Date.now(), start = end - (RANGES[range] || 24 * HOUR);
    let spans = /** @type {Array<[number, number]>} */ (this.own || []);
    if (!this.own && this.attr('signal')) {
      const series = await historyOf(this.attr('signal') || '', range, this.at);
      const above = this.numeric('above'), below = this.numeric('below');
      spans = [];
      const points = series ? series.points : [];
      const pace = points.length > 1 ? Math.min(...points.slice(1).map((point, index) => point.t - /** @type {Point} */ (points[index]).t)) : 300_000;
      for (const point of points) {
        if (!((above !== undefined && point.high > above) || (below !== undefined && point.low < below))) continue;
        const last = spans[spans.length - 1];
        if (last && point.t - last[1] <= pace * 1.5) last[1] = point.t + pace;
        else spans.push([point.t, point.t + pace]);
      }
    }
    const width = end - start;
    this.track.replaceChildren(...spans.filter((span) => span[1] > start && span[0] < end).map(([from, to]) => {
      const left = clamp((from - start) / width, 0, 1), right = clamp((to - start) / width, 0, 1);
      return h('i', { style: { left: `${left * 100}%`, width: `${Math.max((right - left) * 100, 0.8)}%` } });
    }));
    const total = spans.reduce((sum, [from, to]) => sum + Math.max(Math.min(to, end) - Math.max(from, start), 0), 0);
    write(this.sum, this.attr('note') ?? (total ? ago(total) : ''));
    const ticks = timeTicks(start, end, this.track.clientWidth || 300, 56);
    this.foot.replaceChildren(...ticks.map((tick) => h('span', { style: { left: `${((tick.t - start) / width) * 100}%` } }, tick.text)));
  }
}

/** A week of hours, darker where there was more: when a home is busy, warm or loud. */
class GhHeat extends GhElement {
  static reads = ['note'];
  build() {
    this.name_ = h('span.gh-label.gh-cut');
    this.note_ = h('span.gh-caption');
    this.head = h('div.gh-control-head', null, this.name_, this.note_);
    this.grid = h('div.gh-heat-grid');
    this.append(this.head, this.grid);
  }
  async update() {
    const reading = this.reading();
    mark(this, 'data-tone', this.toneOf(reading));
    write(this.name_, this.labelOf(reading));
    write(this.note_, this.attr('note') || '');
    mark(this.head, 'hidden', this.attr('label') === '');
    const series = await historyOf(this.attr('signal') || '', '7d', this.at);
    const cells = /** @type {Map<string, number[]>} */ (new Map());
    const days = /** @type {number[]} */ ([]);
    const day = new Date();
    day.setHours(0, 0, 0, 0);
    for (let back = 6; back >= 0; back -= 1) {
      const date = new Date(day);
      date.setDate(day.getDate() - back);
      days.push(date.getTime());
    }
    for (const point of series ? series.points : []) {
      const when = new Date(point.t);
      const hour = when.getHours();
      when.setHours(0, 0, 0, 0);
      const key = `${when.getTime()} ${hour}`;
      cells.set(key, [...(cells.get(key) || []), point.v]);
    }
    const means = new Map([...cells].map(([key, values]) => [key, values.reduce((sum, next) => sum + next, 0) / values.length]));
    const all = [...means.values()];
    const low = Math.min(...all), high = Math.max(...all);
    this.grid.replaceChildren(...days.flatMap((start) => [
      h('span.gh-caption', null, weekday.format(start)),
      ...Array.from({ length: 24 }, (_, hour) => {
        const value = means.get(`${start} ${hour}`);
        return h('i', value === undefined ? { 'data-none': '' } : { style: { '--v': high > low ? 0.1 + 0.9 * ((value - low) / (high - low)) : 0.4 } });
      }),
    ]), h('span'), ...[0, 6, 12, 18].map((hour) => h('span.gh-caption.gh-heat-hour', null, String(hour).padStart(2, '0'))));
  }
}
