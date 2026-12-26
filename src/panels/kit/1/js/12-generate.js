// @ts-check
/// <reference path="./types.d.ts" />
/*
 * A panel being made.
 *
 * While an agent writes one, its card is a field of dots, breathing. As the
 * markup arrives the dots leave the field and gather into what it says — a
 * number, a row, a dial, drawn in points where each will stand — because it is
 * the real markup, laid out as it will be, and not a picture of a wait. Then a
 * line of light goes down the card and what it has passed is the panel.
 *
 * An edit starts from the panel there is: it comes apart into its own points,
 * and those move to where the next version wants them.
 *
 * The app says which it is (`gethome.stage`): `making` while an agent works, and
 * `reveal` on the page that is the finished panel. Under Reduce Motion the
 * points stand still and the panel fades in.
 */

/** Between two dots of the field, and between two along a shape. */
const FIELD = 14, ALONG = 6.5;
/** No more than this many, however much a panel holds: past it they are not seen, only paid for. */
const MOST = 1700;

/** @typedef {{ x: number, y: number, size: number }} Spot */

/** Where a box, a word or a drawing would be in points. */
function spotsOf(/** @type {Element} */ root, /** @type {DOMRect} */ origin) {
  const spots = /** @type {Spot[]} */ ([]);
  const put = (/** @type {number} */ x, /** @type {number} */ y, /** @type {number} */ size = 1.15) => {
    if (spots.length < MOST) spots.push({ x, y, size });
  };
  const outline = (/** @type {DOMRect} */ box, /** @type {number} */ radius) => {
    const x = box.left - origin.left, y = box.top - origin.top, w = box.width, high = box.height;
    const r = Math.min(radius, w / 2, high / 2);
    const straight = [w - 2 * r, high - 2 * r, w - 2 * r, high - 2 * r], corner = (Math.PI * r) / 2;
    const all = straight.reduce((sum, side) => sum + side, 0) + 4 * corner;
    const count = Math.max(Math.round(all / ALONG), 8);
    for (let index = 0; index < count; index += 1) {
      let along = (index / count) * all;
      for (let side = 0; side < 4; side += 1) {
        const line = /** @type {number} */ (straight[side]);
        const turn = (side - 1) * (Math.PI / 2);
        if (along <= line) {
          if (side === 0) put(x + r + along, y);
          else if (side === 1) put(x + w, y + r + along);
          else if (side === 2) put(x + w - r - along, y + high);
          else put(x, y + high - r - along);
          break;
        }
        along -= line;
        if (along <= corner) {
          const angle = turn + along / Math.max(r, 0.001);
          const cx = side === 0 || side === 1 ? x + w - r : x + r, cy = side === 0 || side === 3 ? y + r : y + high - r;
          const middle = side === 3 ? { cx: x + r, cy: y + r } : side === 2 ? { cx: x + r, cy: y + high - r } : { cx, cy: side === 0 ? y + r : y + high - r };
          put(middle.cx + r * Math.cos(angle), middle.cy + r * Math.sin(angle));
          break;
        }
        along -= corner;
      }
    }
  };
  const row = (/** @type {DOMRect} */ box, /** @type {number} */ rows, /** @type {number} */ gap, /** @type {number} */ size) => {
    const x = box.left - origin.left, y = box.top - origin.top + box.height / 2;
    const count = Math.max(Math.floor(box.width / gap), 1);
    for (let line = 0; line < rows; line += 1) {
      for (let index = 0; index <= count; index += 1) put(x + index * gap, y + (line - (rows - 1) / 2) * gap, size);
    }
  };
  const visit = (/** @type {Element} */ node) => {
    if (spots.length >= MOST || node instanceof HTMLScriptElement || node instanceof HTMLStyleElement) return;
    const box = node.getBoundingClientRect();
    if (box.width < 2 || box.height < 2) return;
    const is = (/** @type {string} */ selector) => node.matches(selector);
    if (is('.gh-dial-face')) {
      const middle = { x: box.left - origin.left + box.width / 2, y: box.top - origin.top + box.width / 2 }, radius = box.width * 0.44;
      for (let index = 0; index <= 45; index += 1) {
        const [x, y] = around(middle.x, middle.y, radius, SWEEP_FROM + (index / 45) * SWEEP);
        put(x, y, 1.4);
      }
      return;
    }
    if (is('.gh-plot, gh-spark')) {
      const count = Math.floor(box.width / ALONG), high = box.height * 0.26;
      for (let index = 0; index <= count; index += 1) {
        const part = index / Math.max(count, 1);
        put(box.left - origin.left + part * box.width, box.top - origin.top + box.height * 0.45 - high * Math.sin(part * 7.2 + 0.6) * (0.5 + part * 0.5), 1.3);
        if (index % 2 === 0 && !is('gh-spark')) put(box.left - origin.left + part * box.width, box.bottom - origin.top - 20, 0.8);
      }
      return;
    }
    if (is('.gh-num, .gh-flow-value')) return row(box, box.height > 30 ? 3 : box.height > 22 ? 2 : 1, box.height > 30 ? 8 : 6.5, box.height > 30 ? 1.7 : 1.4);
    if (is('.gh-icon')) return outline(new DOMRect(box.left + 1, box.top + 1, box.width - 2, box.height - 2), box.width / 2);
    if (is('svg, canvas, img, video')) return outline(box, 12);
    const style = getComputedStyle(node);
    if (style.visibility === 'hidden') return;
    const painted = !/^rgba\(\d+, \d+, \d+, 0\)$|^transparent$/.test(style.backgroundColor) || style.backgroundImage !== 'none';
    if (painted) outline(box, parseFloat(style.borderTopLeftRadius) || 0);
    if (is('.gh-meter-track, .gh-bar-track, .gh-steps-bar, .gh-toggle, .gh-strip-track, .gh-slider-track, .gh-swatch, .gh-heat-grid')) {
      if (is('.gh-meter-track, .gh-steps-bar, .gh-heat-grid')) row(box, is('.gh-heat-grid') ? 5 : 1, 9, 1.4);
      return;
    }
    const said = [...node.childNodes].some((child) => child.nodeType === 3 && (child.textContent || '').trim());
    if (said) {
      const range = document.createRange();
      range.selectNodeContents(node);
      const lines = /** @type {Map<number, DOMRect>} */ (new Map());
      for (const part of range.getClientRects()) {
        const key = Math.round(part.top / 6);
        const line = lines.get(key);
        const left = line ? Math.min(line.left, part.left) : part.left, right = line ? Math.max(line.right, part.right) : part.right;
        lines.set(key, new DOMRect(left, part.top, right - left, part.height));
      }
      for (const line of lines.values()) row(line, 1, 5.5, 1.05);
      return;
    }
    for (const child of node.children) visit(child);
  };
  for (const child of root.children) visit(child);
  return spots;
}

/** What has arrived of a panel's markup, made whole enough to lay out. */
function wholeSoFar(/** @type {string} */ markup, /** @type {boolean} */ done) {
  let text = markup;
  if (!done) text = text.slice(0, text.lastIndexOf('>') + 1);
  // `<gh-stat … />` is how half the world writes an element with nothing in it.
  text = text.replace(/<(gh-[a-z]+)((?:"[^"]*"|'[^']*'|[^"'>])*?)\s*\/>/g, '<$1$2></$1>');
  // A script never runs in a draft, and half a stylesheet would lay it out wrong.
  text = text.replace(/<script[\s\S]*?(<\/script>|$)/gi, '');
  const open = text.lastIndexOf('<style');
  if (open > text.lastIndexOf('</style>')) text = text.slice(0, open);
  const page = document.createElement('template');
  page.innerHTML = text;
  const body = page.content.querySelector('gh-panel') || page.content;
  for (const node of page.content.querySelectorAll('meta, link, title, base')) node.remove();
  return [...body.childNodes].filter((node) => node.nodeType === 1 || (node.textContent || '').trim());
}

class Making {
  constructor(/** @type {any} */ panel) {
    this.panel = panel;
    this.canvas = h('canvas.gh-making', { 'aria-hidden': 'true' });
    this.pen = this.canvas.getContext('2d');
    this.line = h('div.gh-making-line');
    /** @type {Array<{ x: number, y: number, fx: number, fy: number, tx: number, ty: number, from: number, wait: number, size: number, gone: boolean }>} */
    this.points = [];
    this.sources = /** @type {string[]} */ ([]);
    this.stage = 'field';
    this.at = 0;
    this.scan = -1;
    document.body.append(this.canvas, this.line);
    this.tick = this.tick.bind(this);
    this.watching = new ResizeObserver(() => this.fit());
    this.watching.observe(document.documentElement);
    this.colors();
  }
  colors() {
    const style = getComputedStyle(document.documentElement);
    this.ink = style.getPropertyValue('--gh-text').trim() || '#000';
    this.light = style.getPropertyValue('--gh-accent').trim() || '#3a65c2';
  }
  fit() {
    const scale = Math.min(window.devicePixelRatio || 1, 3);
    const width = document.documentElement.clientWidth, height = Math.max(this.panel.getBoundingClientRect().height, 1);
    if (width === this.width && height === this.height) return;
    this.width = width;
    this.height = height;
    this.canvas.width = Math.round(width * scale);
    this.canvas.height = Math.round(height * scale);
    this.canvas.style.height = `${height}px`;
    this.pen.setTransform(scale, 0, 0, scale, 0, 0);
    if (isStill()) this.paint(performance.now());
  }

  /** An agent has started. A panel that is there already comes apart; an empty card is a field. */
  start() {
    mark(this.panel, 'data-making', true);
    this.fit();
    this.began = performance.now();
    if (this.panel.childElementCount) {
      this.gather(true);
      this.sources = [];
    }
    this.run();
  }

  /** More of the markup. What has not changed stays where it is. */
  draft(/** @type {string} */ markup, /** @type {boolean} */ done = false) {
    const nodes = wholeSoFar(markup, done);
    const sources = nodes.map((node) => /** @type {any} */ (node).outerHTML || node.textContent || '');
    if (!this.drafted) {
      this.drafted = true;
      this.panel.replaceChildren();
    }
    let changed = false;
    nodes.forEach((node, index) => {
      if (this.sources[index] === sources[index]) return;
      changed = true;
      const old = this.panel.childNodes[index];
      if (old) old.replaceWith(node);
      else this.panel.append(node);
    });
    while (this.panel.childNodes.length > nodes.length) {
      changed = true;
      this.panel.lastChild.remove();
    }
    this.sources = sources;
    // Two turns on: an element builds itself as it connects, and draws from
    // what it knows of the home a microtask after.
    if (changed) setTimeout(() => this.gather(false), 30);
  }

  /** Sends the points to where the panel's parts are now. */
  gather(/** @type {boolean} */ atOnce) {
    this.fit();
    const origin = this.panel.getBoundingClientRect();
    const spots = spotsOf(this.panel, origin);
    const now = performance.now();
    const field = this.field();
    const top = { x: (this.width || 0) / 2, y: 0 };
    spots.forEach((spot, index) => {
      let point = this.points[index];
      if (!point) {
        // From the nearest dot of the field: it leaves where it stood.
        const x = Math.round(spot.x / FIELD) * FIELD + field.left, y = Math.round(spot.y / FIELD) * FIELD + field.top;
        point = { x: atOnce ? spot.x : x, y: atOnce ? spot.y : y, fx: 0, fy: 0, tx: 0, ty: 0, from: 0, wait: 0, size: spot.size, gone: false };
        this.points[index] = point;
      } else if (Math.abs(point.tx - spot.x) < 0.5 && Math.abs(point.ty - spot.y) < 0.5) return;
      point.fx = point.x;
      point.fy = point.y;
      point.tx = spot.x;
      point.ty = spot.y;
      point.size = spot.size;
      point.gone = false;
      point.from = atOnce || isStill() ? -1e6 : now;
      point.wait = Math.min(Math.hypot(spot.x - top.x, spot.y - top.y) * 0.9, 420);
    });
    this.points.length = Math.min(this.points.length, spots.length);
    this.stage = spots.length ? 'shape' : 'field';
    if (isStill()) this.paint(now);
  }
  field() {
    return { left: ((this.width || 0) % FIELD) / 2, top: 6 };
  }

  run() {
    if (isStill()) return this.paint(performance.now());
    if (!this.running) this.running = requestAnimationFrame(this.tick);
  }
  tick(/** @type {number} */ now) {
    this.running = 0;
    if (this.over) return;
    this.paint(now);
    this.running = requestAnimationFrame(this.tick);
  }
  paint(/** @type {number} */ now) {
    const pen = this.pen, width = this.width || 0, height = this.height || 0;
    pen.clearRect(0, 0, width, height);
    const buckets = /** @type {Map<string, Array<[number, number, number]>>} */ (new Map());
    const dot = (/** @type {string} */ color, /** @type {number} */ alpha, /** @type {number} */ x, /** @type {number} */ y, /** @type {number} */ size) => {
      const step = Math.round(alpha * 14) / 14;
      if (step <= 0) return;
      const key = `${color} ${step}`;
      const bucket = buckets.get(key);
      if (bucket) bucket.push([x, y, size]);
      else buckets.set(key, [[x, y, size]]);
    };
    const still = isStill();
    const { left, top } = this.field();
    const quiet = this.stage === 'shape' ? 0.1 : 0.2;
    const age = still ? 1 : Math.min((now - (this.began || now)) / 600, 1);
    if (this.scan < 0) {
      for (let y = top; y < height; y += FIELD) {
        for (let x = left; x < width; x += FIELD) {
          // Two slow waves crossing, so it is never the same twice and never a pulse.
          const wave = still ? 0.5 : 0.5 + 0.28 * Math.sin((x + y * 0.7) / 74 - now / 620) + 0.22 * Math.sin((x * 0.6 - y) / 96 + now / 940);
          dot('ink', quiet * age * (0.35 + 1.15 * wave), x, y, 0.85 + wave * 0.5);
        }
      }
    }
    for (const point of this.points) {
      const part = clamp((now - point.from - point.wait) / 720, 0, 1);
      const eased = 1 - (1 - part) ** 4;
      point.x = point.fx + (point.tx - point.fx) * eased;
      point.y = point.fy + (point.ty - point.fy) * eased;
      const moving = part > 0 && part < 1 ? Math.sin(part * Math.PI) : 0;
      if (this.scan >= 0) {
        // Behind the line it is the panel's turn.
        const behind = this.scan - point.y;
        if (behind > 26) continue;
        const near = clamp(1 - Math.abs(behind) / 26, 0, 1);
        dot(near > 0.35 ? 'light' : 'ink', behind > 0 ? near * 0.8 : 0.4 + near * 0.5, point.x, point.y - Math.max(behind, 0) * 0.18, point.size * (1 + near * 0.7));
        continue;
      }
      if (part <= 0 && point.from > 0) continue;
      dot(moving > 0.25 ? 'light' : 'ink', 0.4 + moving * 0.5, point.x, point.y, point.size * (1 + moving * 0.5));
    }
    for (const [key, spots] of buckets) {
      const [color, alpha] = key.split(' ');
      pen.globalAlpha = Number(alpha);
      pen.fillStyle = color === 'light' ? this.light : this.ink;
      pen.beginPath();
      for (const [x, y, size] of spots) {
        pen.moveTo(x + size, y);
        pen.arc(x, y, size, 0, TAU);
      }
      pen.fill();
    }
    pen.globalAlpha = 1;
  }

  /** The finished panel, coming out from behind a line of light. */
  async reveal() {
    const panel = this.panel;
    mark(panel, 'data-making', true);
    this.gather(true);
    this.run();
    // The charts are asking the hub what happened; a panel that grew while the
    // line was going down it would be two panels.
    let high = -1;
    for (let wait = 0; wait < 8 && high !== panel.offsetHeight; wait += 1) {
      high = panel.offsetHeight;
      await new Promise((done) => setTimeout(done, 60));
    }
    this.gather(true);
    const finish = () => {
      this.over = true;
      if (this.running) cancelAnimationFrame(this.running);
      this.watching.disconnect();
      mark(panel, 'data-making', null);
      panel.style.clipPath = '';
      this.canvas.remove();
      this.line.remove();
    };
    if (isStill() || document.hidden || !panel.animate) {
      finish();
      if (panel.animate && !document.hidden) panel.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 200, easing: 'ease-out' });
      return;
    }
    const height = this.height || 1;
    const length = clamp(620 + height * 1.5, 700, 1500);
    this.stage = 'shape';
    mark(panel, 'data-making', 'reveal');
    await new Promise((done) => {
      const began = performance.now();
      const step = (/** @type {number} */ now) => {
        const part = clamp((now - began) / length, 0, 1);
        const eased = part < 0.5 ? 2 * part * part : 1 - (2 - 2 * part) ** 2 / 2;
        this.scan = eased * (height + 30) - 4;
        panel.style.clipPath = `inset(-40px -40px ${Math.max(height - this.scan, -40)}px -40px)`;
        this.line.style.transform = `translateY(${this.scan}px)`;
        this.line.style.opacity = String(Math.min(part * 8, (1 - part) * 6, 1));
        if (part < 1) requestAnimationFrame(step);
        else done(null);
      };
      requestAnimationFrame(step);
      // A page put behind another gets no frames, and must still end whole.
      setTimeout(done, length + 600);
    });
    finish();
    haptic('success');
  }
}

/** @type {Making | null} */
let making = null;
/** Does for a panel what the app says is happening to it (`gethome.stage`). */
function stageOf(/** @type {any} */ panel) {
  const stage = host && host.stage;
  if (making || (stage !== 'making' && stage !== 'reveal')) return;
  making = new Making(panel);
  if (stage === 'reveal') making.reveal();
  else {
    making.start();
    if (host && typeof host.onDraft === 'function') host.onDraft((draft) => making && making.draft(String(draft.html || ''), Boolean(draft.done)));
  }
}
