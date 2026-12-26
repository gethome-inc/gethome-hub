// @ts-check
/// <reference path="./types.d.ts" />
/*
 * Saying what is so: numbers, words, rows and levels.
 */

/** "Up 0.6° in an hour" — the hour's own words for a range. */
const SPOKEN = /** @type {Record<string, string>} */ ({ '1h': 'in an hour', '3h': 'in 3 hours', '6h': 'in 6 hours', '12h': 'in 12 hours', '24h': 'since yesterday', '3d': 'in 3 days', '7d': 'in a week' });

/**
 * The top of a panel: what it is and how it is going, and across from them the
 * one number it is about. `icon`, `label` (a word for how it is going),
 * `heading`, `signal` or `value`, and `note` for a few words under the number.
 */
class GhHead extends GhElement {
  static reads = ['heading', 'note'];
  build() {
    this.bubble = h('span.gh-bubble');
    this.name_ = h('span.gh-label.gh-cut');
    this.status = h('div.gh-head-status', null, this.bubble, this.name_);
    this.heading_ = h('div.gh-heading.gh-cut');
    this.num_ = num('m');
    this.note_ = h('span.gh-note.gh-cut');
    this.value_ = h('div.gh-head-value', null, this.num_, this.note_);
    this.prepend(h('div.gh-head-names', null, this.status, this.heading_), this.value_);
  }
  update() {
    const reading = this.reading();
    mark(this, 'data-tone', this.toneOf(reading));
    setBubble(this.bubble, this.attr('icon') === 'none' ? null : this.attr('icon') || null);
    const label = this.attr('label') ?? '', heading = this.attr('heading') ?? '', note = this.attr('note') ?? '';
    write(this.name_, label);
    mark(this.status, 'hidden', !label && !this.attr('icon'));
    write(this.heading_, heading);
    mark(this.heading_, 'hidden', !heading);
    const has = this.attr('signal') !== null || this.attr('value') !== null || this.given !== undefined;
    mark(this.value_, 'hidden', !has && !note);
    mark(this.num_, 'hidden', !has);
    if (has) setNum(this.num_, this.written(reading), reading.value);
    write(this.note_, note);
    mark(this.note_, 'hidden', !note);
  }
}

/**
 * One reading at the size it matters, and under it what it is.
 * `signal` or `value`, `label`, `size` (s m l xl), `icon` for a mark over it,
 * `note` for a few words beside it, `sub` or `trend="1h"` for a line under.
 */
class GhStat extends GhElement {
  static reads = ['size', 'note', 'sub', 'trend'];
  build() {
    this.bubble = h('span.gh-bubble', { hidden: true });
    this.num_ = num('l');
    this.note_ = h('span.gh-note.gh-cut', { hidden: true });
    this.name_ = h('span.gh-label.gh-cut');
    this.sub_ = h('div.gh-stat-sub', { hidden: true });
    this.prepend(this.bubble, h('div.gh-stat-line', null, this.num_, this.note_, ...this.querySelectorAll('gh-chip')), this.name_, this.sub_);
  }
  update() {
    const reading = this.reading();
    setBubble(this.bubble, this.hasAttribute('icon') ? this.attr('icon') || (reading.signal && reading.signal.icon) : null);
    mark(this, 'data-tone', this.toneOf(reading));
    write(this.name_, this.labelOf(reading));
    mark(this.name_, 'hidden', !this.labelOf(reading));
    const note = this.attr('note') || '';
    write(this.note_, note);
    mark(this.note_, 'hidden', !note);
    mark(this.num_, 'data-size', this.attr('size') || (this.closest('gh-tile') ? 'm' : 'l'));
    setNum(this.num_, this.written(reading), reading.value);
    const sub = this.attr('sub');
    if (sub !== null) this.say(sub, null);
    else if (this.attr('trend')) this.trend(reading);
    else this.say('', null);
  }
  /** What the line under it says, and the arrow before it. */
  say(/** @type {string} */ text, /** @type {string | null} */ arrow) {
    mark(this.sub_, 'hidden', !text);
    if (this.said === `${arrow} ${text}`) return;
    this.said = `${arrow} ${text}`;
    this.sub_.replaceChildren(...(arrow ? [icon(arrow, 13)] : []), h('span.gh-cut', null, text));
  }
  /** What the reading did over a stretch, in a few words — read again each time the value moves. */
  async trend(/** @type {Reading} */ reading) {
    const range = this.attr('trend') || '1h';
    const name = this.attr('signal') || '';
    const series = await historyOf(name, range, this.at);
    const first = series && (series.before || series.points[0]);
    const signal = reading.signal;
    if (!first || !signal || typeof reading.value !== 'number') return this.say(' ', null);
    const change = reading.value - first.v;
    // A tenth of the axis a still room is drawn on is stillness, not news.
    if (Math.abs(change) < (signal.span || 1) / 10) return this.say(`Steady ${SPOKEN[range] || ''}`.trim(), 'arrow-right');
    const by = inWords(signal, Math.abs(change), { unit: this.attr('unit'), digits: this.numeric('digits') ?? null });
    this.say(`${change > 0 ? 'Up' : 'Down'} ${by} ${SPOKEN[range] || ''}`.trim(), change > 0 ? 'trending-up' : 'trending-down');
  }
}

/**
 * A live value inside a sentence: "It is <gh-v signal="temperature"></gh-v> in
 * here". `of="max" range="24h"` says the most, the least or the mean of a
 * stretch, and `of="max-time"` when the most was.
 */
class GhV extends GhElement {
  static reads = ['of', 'range'];
  update() {
    const reading = this.reading();
    const of = this.attr('of');
    if (!of) {
      const said = this.written(reading);
      write(this, said.unit ? `${said.text}${said.tight ? '' : ' '}${said.unit}` : said.text);
      return;
    }
    if (!this.textContent) write(this, '—');
    historyOf(this.attr('signal') || '', this.attr('range') || '24h', this.at).then((series) => {
      if (!series || !series.points.length) return write(this, '—');
      const [what, time] = of.split('-');
      const point = series.points.reduce((best, next) =>
        what === 'min' ? (next.low < best.low ? next : best) : next.high > best.high ? next : best);
      if (time === 'time') return write(this, moment(point.t, series.end - series.start));
      const amount = what === 'min' ? point.low : what === 'max' ? point.high : series.points.reduce((sum, next) => sum + next.v, 0) / series.points.length;
      write(this, inWords(reading.signal, amount, { unit: this.attr('unit'), digits: this.numeric('digits') ?? null }));
    });
  }
}

/** A sentence that says what the numbers mean. `size` s m l, `tone`. */
class GhText extends HTMLElement {}

/**
 * How things are, in a word or two: `<gh-chip tone="good" dot>Charging</gh-chip>`,
 * or a signal's own word. `dot` puts a mark before it, and `live` lets it breathe.
 */
class GhChip extends GhElement {
  static reads = ['dot', 'live', 'bare'];
  build() {
    this.own = this.textContent.trim();
    this.text = h('span.gh-cut');
    this.replaceChildren(this.text);
  }
  update() {
    const reading = this.reading();
    const wanted = this.attr('icon');
    if (wanted !== this.drawn) {
      this.drawn = wanted;
      if (this.icon_) this.icon_.remove();
      this.icon_ = wanted ? icon(wanted, 14) : null;
      if (this.icon_) this.prepend(this.icon_);
    }
    const said = this.attr('signal') || this.given !== undefined || this.attr('value') !== null ? this.written(reading) : null;
    write(this.text, said ? (said.unit ? `${said.text}${said.tight ? '' : ' '}${said.unit}` : said.text) : this.attr('label') || this.own);
    let tone = this.toneOf(reading, 'quiet');
    if (!this.attr('tone') && tone === 'quiet' && typeof reading.value === 'boolean' && reading.value) tone = 'accent';
    mark(this, 'data-tone', tone);
  }
}

/** Rows with a hairline between them. */
class GhList extends HTMLElement {}

/**
 * One row: `icon`, `label`, `detail`, and at its end a `signal`'s value, a
 * `switch` for one that can be switched, or whatever is written inside it.
 */
class GhItem extends GhElement {
  static reads = ['detail', 'switch'];
  build() {
    this.inside = [...this.childNodes].filter((node) => node.nodeType === 1 || (node.textContent || '').trim());
    this.bubble = h('span.gh-bubble');
    this.name_ = h('span.gh-item-name.gh-cut');
    this.detail_ = h('span.gh-item-detail.gh-cut');
    this.end = h('span.gh-item-end');
    this.replaceChildren(this.bubble, h('span.gh-item-words', null, this.name_, this.detail_), this.end);
    if (this.inside.length) this.end.append(...this.inside);
    else if (this.hasAttribute('switch')) {
      this.toggle = toggle(() => this.flip());
      this.end.append(this.toggle);
      // The whole row works it, as a row in Settings does.
      this.addEventListener('click', (event) => {
        if (!this.toggle.contains(/** @type {Node} */ (event.target))) this.flip();
      });
    } else {
      this.num_ = num('s');
      this.end.append(this.num_);
    }
  }
  update() {
    const reading = this.reading();
    setBubble(this.bubble, this.iconOf(reading));
    const on = this.toggle && reading.value === true;
    mark(this, 'data-tone', this.toggle ? (on ? this.attr('tone') || 'accent' : 'quiet') : this.toneOf(reading, 'quiet'));
    write(this.name_, this.labelOf(reading));
    const detail = this.attr('detail');
    write(this.detail_, detail === null && this.toggle ? this.written(reading).text : detail || '');
    mark(this.detail_, 'hidden', !this.detail_.textContent);
    if (this.toggle) setToggle(this.toggle, reading, this.labelOf(reading), this.knobOf());
    else if (this.num_) {
      mark(this.num_, 'hidden', reading.value === undefined && !this.attr('signal'));
      setNum(this.num_, this.written(reading), reading.value);
    }
  }
  /** The mark in the knob: a switch's own (`gh-switch`), never a row's. */
  knobOf() {
    return /** @type {string | null} */ (null);
  }
  async flip() {
    const reading = this.reading();
    const next = reading.value !== true;
    haptic('tap');
    if (this.dispatchEvent(new CustomEvent('gh-change', { detail: next, bubbles: true, cancelable: true })) && this.attr('signal')) {
      if (!(await setSignal(this.attr('signal') || '', next, this.at))) refuse(this.toggle);
    } else if (!this.attr('signal')) this.value = next;
  }
}

/** The knob and its track, drawn alone so a row and a switch share one. */
function toggle(/** @type {() => void} */ flip) {
  const node = h('button.gh-toggle', { type: 'button', role: 'switch' }, h('span.gh-knob'));
  node.addEventListener('click', flip);
  return node;
}
function setToggle(/** @type {any} */ node, /** @type {Reading | any} */ reading, /** @type {string} */ label, /** @type {string | null} */ knob = null) {
  mark(node, 'aria-checked', reading.value === true ? 'true' : 'false');
  mark(node, 'aria-label', label);
  mark(node, 'data-marked', Boolean(knob));
  if (node.dataset.icon === (knob || '')) return;
  node.dataset.icon = knob || '';
  node.firstChild.replaceChildren(...(knob ? [icon(knob, 17)] : []));
}

/**
 * How full something is. Segments by default — a battery, a filter, a tank — or
 * one `smooth` bar. `reserve="10"` darkens the part kept back; `ends="0,100"`
 * writes under the two ends.
 */
class GhMeter extends GhElement {
  static reads = ['segments', 'smooth', 'reserve', 'ends', 'note'];
  build() {
    this.name_ = h('span.gh-label.gh-cut');
    this.num_ = num('s');
    this.head = h('div.gh-control-head', null, this.name_, this.num_);
    this.track = h('div.gh-meter-track', { role: 'meter' });
    this.foot = h('div.gh-meter-foot.gh-caption');
    this.append(this.head, this.track, this.foot);
  }
  update() {
    const reading = this.reading();
    const { min, max } = this.bounds(reading);
    const amount = Number(reading.value);
    const known = reading.value !== undefined && reading.value !== '' && Number.isFinite(amount);
    const share = known && max > min ? clamp((amount - min) / (max - min), 0, 1) : 0;
    mark(this, 'data-tone', this.toneOf(reading, 'accent'));
    const label = this.labelOf(reading);
    write(this.name_, label);
    setNum(this.num_, this.written(reading), reading.value);
    mark(this.head, 'hidden', this.attr('label') === '');
    mark(this.track, 'aria-label', label);
    mark(this.track, 'aria-valuenow', known ? amount : null);
    mark(this.track, 'aria-valuemin', min);
    mark(this.track, 'aria-valuemax', max);
    const smooth = this.hasAttribute('smooth');
    const count = smooth ? 1 : clamp(this.numeric('segments') || 24, 3, 48);
    if (this.track.childElementCount !== count) {
      this.track.replaceChildren(...Array.from({ length: count }, () => h('i', null, h('b'))));
      mark(this.track, 'data-smooth', smooth);
    }
    const reserve = this.numeric('reserve');
    [...this.track.children].forEach((/** @type {any} */ cell, index) => {
      cell.firstChild.style.setProperty(smooth ? 'width' : 'height', `${clamp(share * count - index, 0, 1) * 100}%`);
      cell.firstChild.style.setProperty('transition-delay', smooth ? '0ms' : `${index * 12}ms`);
      cell.classList.toggle('is-reserve', reserve !== undefined && !smooth && (index + 0.5) / count < (reserve - min) / (max - min));
    });
    const ends = (this.attr('ends') || '').split(',');
    const note = this.attr('note');
    const foot = note !== null ? [note] : ends.length > 1 ? ends : [];
    if (this.footed !== foot.join('|')) {
      this.footed = foot.join('|');
      this.foot.replaceChildren(...foot.map((text) => h('span', null, text)));
    }
    mark(this.foot, 'hidden', !foot.length);
  }
}

/**
 * What took the most: rows of bars against the largest, `share` for the per cent
 * of the whole. `<gh-rank share><gh-bar label="Heat pump" value="41.6"></gh-bar>…`
 */
class GhRank extends GhElement {
  static reads = ['share'];
  update() {
    const bars = /** @type {GhBar[]} */ ([...this.querySelectorAll('gh-bar')]);
    const amounts = bars.map((bar) => Math.max(0, Number(bar.reading().value) || 0));
    const most = Math.max(...amounts, 0), all = amounts.reduce((sum, next) => sum + next, 0);
    bars.forEach((bar, index) => bar.draw(most ? (amounts[index] || 0) / most : 0, this.hasAttribute('share') && all ? (amounts[index] || 0) / all : null, this.attr('unit')));
  }
}
class GhBar extends GhElement {
  build() {
    this.name_ = h('span.gh-bar-name.gh-cut');
    this.fill_ = h('b');
    this.value_ = h('span.gh-bar-value');
    this.share_ = h('span.gh-bar-share.gh-caption');
    this.replaceChildren(this.name_, h('span.gh-bar-track', null, this.fill_), this.value_, this.share_);
  }
  update() {
    const rank = /** @type {any} */ (this.closest('gh-rank'));
    if (rank && rank.built) rank.update();
  }
  draw(/** @type {number} */ part, /** @type {number | null} */ share, /** @type {string | null} */ unit) {
    if (!this.built) return;
    const reading = this.reading();
    mark(this, 'data-tone', this.toneOf(reading, 'accent'));
    write(this.name_, this.labelOf(reading));
    this.fill_.style.width = `${Math.max(part * 100, reading.value ? 2 : 0)}%`;
    write(this.value_, inWords(reading.signal, reading.value, { unit: this.attr('unit') ?? unit, digits: this.numeric('digits') ?? null }));
    write(this.share_, share === null ? '' : `${Math.round(share * 100)}%`);
    mark(this.share_, 'hidden', share === null);
  }
}

/**
 * How far along something is: `<gh-steps signal="custom.stage"
 * stages="fill:Filling,wash:Washing,done:Done">`, or `<gh-step state="done"
 * label="…" detail="…" time="07:30">`s written out. `across` lays them on one
 * line as a bar of stages, and `part="custom.progress"` fills the one it is in.
 */
class GhSteps extends GhElement {
  static reads = ['stages', 'across', 'part'];
  build() {
    this.own = /** @type {any[]} */ ([...this.querySelectorAll('gh-step')]).map((step) => ({
      label: step.getAttribute('label') || step.textContent.trim(), detail: step.getAttribute('detail') || '', time: step.getAttribute('time') || '', state: step.getAttribute('state') || 'next',
    }));
    this.replaceChildren();
  }
  update() {
    let steps = this.own;
    const stages = wordsFrom(this.attr('stages'));
    if (stages) {
      const value = String(this.reading().value ?? '');
      const keys = (this.attr('stages') || '').split(',').map((part) => (part.split(':')[0] || '').trim());
      const now = keys.indexOf(value);
      steps = keys.map((key, index) => ({
        label: stages[key] || key, detail: '', time: '',
        state: now < 0 ? 'next' : index < now || (index === now && now === keys.length - 1) ? 'done' : index === now ? 'now' : 'next',
      }));
    }
    mark(this, 'data-tone', this.attr('tone') || 'accent');
    const drawn = JSON.stringify(steps) + this.hasAttribute('across') + this.attr('label');
    if (drawn !== this.drawn) {
      this.drawn = drawn;
      this.replaceChildren(...(this.hasAttribute('across') ? this.bar(steps) : steps.map((step) => this.row(step))).filter(Boolean));
    }
    // How far into the stage it is: the part said for it, or for the whole.
    const part = this.attr('part') ? Number(this.reading(this.attr('part')).value) / 100 : NaN;
    this.querySelectorAll('.gh-steps-bar > i').forEach((/** @type {any} */ cell, /** @type {number} */ index) => {
      const state = steps[index] && steps[index].state;
      const own = state === 'done' ? 1 : state === 'now' ? (Number.isFinite(part) ? clamp(part * steps.length - index, 0.06, 1) : 0.12) : 0;
      cell.style.setProperty('--done', String(own));
    });
  }
  bar(/** @type {any[]} */ steps) {
    const now = steps.find((step) => step.state === 'now') || [...steps].reverse().find((step) => step.state === 'done');
    return [
      h('div.gh-steps-bar', null, steps.map((step) => h('i', { 'data-state': step.state }, h('b')))),
      // `label=""` where the panel's head already says which.
      this.attr('label') === '' ? null : h('div.gh-control-head', null, h('span.gh-item-name.gh-cut', null, now ? now.label : '—'),
        h('span.gh-caption', null, `${Math.max(steps.indexOf(/** @type {any} */ (now)) + 1, 0)} of ${steps.length}`)),
    ];
  }
  row(/** @type {any} */ step) {
    return h('div.gh-step', { 'data-state': step.state, 'data-timed': Boolean(step.time) },
      h('span.gh-step-mark', null, step.state === 'done' ? icon('check', 12) : null),
      h('span.gh-item-words', null,
        step.time ? h('span.gh-step-time', null, step.time) : null,
        h(step.time ? 'span.gh-item-detail.gh-cut' : 'span.gh-item-name.gh-cut', null, step.label),
        step.detail ? h('span.gh-item-detail.gh-cut', null, step.detail) : null));
  }
}

/**
 * The device's own portrait — the picture the home drew of it — where it has
 * one. `size` s m l. The app serves it; a device without one, or an app that
 * serves none, leaves no hole behind.
 */
class GhPortrait extends GhElement {
  static reads = ['size'];
  update() {
    const device = deviceFor(this.at.device);
    const source = `/_app/portrait${device && device.id ? `?device=${encodeURIComponent(device.id)}` : ''}`;
    if (source === this.source) return;
    this.source = source;
    const image = h('img', { alt: '', src: source, draggable: 'false' });
    image.addEventListener('error', () => mark(this, 'hidden', true));
    image.addEventListener('load', () => mark(this, 'hidden', null));
    this.replaceChildren(image);
  }
}
