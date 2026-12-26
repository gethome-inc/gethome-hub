// @ts-check
/// <reference path="./types.d.ts" />
/*
 * Making things: elements, drawings, words and numbers.
 */

/**
 * @param {string} tag `div.gh-label.gh-cut` makes a div with both classes
 * @param {Record<string, any> | null} [attributes] `on…` takes a listener
 * @param {...any} children
 * @returns {any}
 */
function h(tag, attributes, ...children) {
  const [name, ...classes] = tag.split('.');
  return fill(document.createElement(name || 'div'), classes, attributes, children);
}

/** The same for a drawing. @returns {any} */
function s(/** @type {string} */ tag, /** @type {Record<string, any> | null} */ attributes, /** @type {any[]} */ ...children) {
  const [name, ...classes] = tag.split('.');
  return fill(document.createElementNS('http://www.w3.org/2000/svg', name || 'g'), classes, attributes, children);
}

function fill(/** @type {any} */ node, /** @type {string[]} */ classes, /** @type {any} */ attributes, /** @type {any[]} */ children) {
  if (classes.length) node.setAttribute('class', classes.join(' '));
  for (const [key, value] of Object.entries(attributes || {})) {
    if (value === undefined || value === null || value === false) continue;
    if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2), value);
    else if (key === 'style' && typeof value === 'object') for (const [name, part] of Object.entries(value)) node.style.setProperty(name, String(part));
    else node.setAttribute(key, value === true ? '' : String(value));
  }
  node.append(...children.flat().filter((child) => child !== null && child !== undefined && child !== false));
  return node;
}

/** Icons whose lines close, so they can be drawn as shapes. The rest stay lines wherever they stand. */
const SOLID = new Set('zap droplet flame moon star heart lightbulb cloud play pause square shield bell sun sun-medium leaf navigation egg circle'.split(' '));

/** One of the kit's icons, drawn at the size of the words beside it. */
function icon(/** @type {string | null | undefined} */ name, /** @type {number} */ size = 18, /** @type {boolean} */ solid = false) {
  const node = s('svg.gh-icon', { viewBox: '0 0 24 24', 'aria-hidden': 'true', 'data-solid': solid && SOLID.has(name || ''), style: { 'font-size': `${size}px` } });
  node.innerHTML = (name && /** @type {any} */ (ICONS)[name]) || ICONS['circle-dot'];
  return node;
}

/** A mark in a bubble, redrawn only when it is another mark. */
function setBubble(/** @type {any} */ bubble, /** @type {string | null} */ name, /** @type {number} */ size = 18) {
  mark(bubble, 'hidden', !name);
  if (bubble.dataset.icon === (name || '')) return;
  bubble.dataset.icon = name || '';
  bubble.replaceChildren(...(name ? [icon(name, size, true)] : []));
}

/** Writes text only where it changed: every state report comes through here. */
function write(/** @type {any} */ node, /** @type {string} */ text) {
  if (node && node.textContent !== text) node.textContent = text;
}

/** Sets an attribute only where it changed; null takes it off. */
function mark(/** @type {any} */ node, /** @type {string} */ name, /** @type {any} */ value) {
  if (value === null || value === undefined || value === false) {
    if (node.hasAttribute(name)) node.removeAttribute(name);
  } else if (node.getAttribute(name) !== String(value === true ? '' : value)) {
    node.setAttribute(name, value === true ? '' : String(value));
  }
}

const formats = /** @type {Map<string, Intl.NumberFormat>} */ (new Map());
function number(/** @type {number} */ value, /** @type {number} */ digits, /** @type {boolean} */ fixed = false) {
  const key = `${digits} ${fixed}`;
  let format = formats.get(key);
  if (!format) {
    format = new Intl.NumberFormat(locale, { maximumFractionDigits: digits, minimumFractionDigits: fixed ? digits : 0 });
    formats.set(key, format);
  }
  return format.format(value).replace('-', '−');
}

/**
 * @typedef {object} Written
 * @property {string} text
 * @property {string} unit
 * @property {'degree' | 'percent' | undefined} tight
 * @property {boolean} known
 */

/**
 * A value as a person reads it, its unit apart so it can be drawn small. A
 * plug past a kilowatt is said in kilowatts, and a number nobody has said yet
 * is a dash — never a nought, which would be a claim.
 * @param {Signal | null} signal
 * @param {any} value
 * @param {{ unit?: string | null, digits?: number | null, words?: Record<string, string> | null }} [as]
 * @returns {Written}
 */
function written(signal, value, as = {}) {
  const words = as.words || (signal && signal.words) || null;
  if (value === undefined || value === null || value === '') return { text: '—', unit: '', tight: undefined, known: false };
  if (words && String(value) in words) return { text: words[String(value)] || '', unit: '', tight: undefined, known: true };
  if (typeof value === 'boolean') return { text: value ? 'On' : 'Off', unit: '', tight: undefined, known: true };
  if (typeof value === 'string' && !(value.trim() !== '' && Number.isFinite(Number(value)))) {
    return { text: value, unit: as.unit || '', tight: undefined, known: true };
  }
  let amount = Number(value);
  let unit = as.unit ?? (signal && signal.unit) ?? '';
  let digits = as.digits ?? (signal && signal.digits);
  if (signal && signal.unit === 'W' && unit === 'kW') {
    // Asked for in kilowatts, whatever the size: numbers side by side compare.
    amount /= 1000;
    digits = as.digits ?? 2;
  } else if (unit === 'W' && Math.abs(amount) >= 1000) {
    amount /= 1000;
    unit = 'kW';
    digits = as.digits ?? 2;
  } else if (unit === 'W' && Math.abs(amount) < 10 && amount !== 0) {
    digits = as.digits ?? 1;
  }
  // Somebody who wrote `value="0.84"` meant both of its decimals.
  if (digits === undefined || digits === null) digits = typeof value === 'string' ? decimalsOf(value.trim()) : Number.isInteger(amount) ? 0 : 1;
  const tight = unit === '°' ? 'degree' : unit === '%' ? 'percent' : undefined;
  return { text: number(amount, digits, digits > 0 && Math.abs(amount) < 1e6), unit, tight, known: true };
}

/** The same on one line: "21.4°", "1.24 kW". */
function inWords(/** @type {Signal | null} */ signal, /** @type {any} */ value, /** @type {any} */ as) {
  const said = written(signal, value, as);
  if (BEFORE.has(said.unit)) return `${said.unit}${said.text}`;
  return said.unit ? `${said.text}${said.tight ? '' : ' '}${said.unit}` : said.text;
}

const clock = new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit' });
const weekday = new Intl.DateTimeFormat(locale, { weekday: 'short' });
/** A moment as short as the stretch it belongs to allows: a time, or a day and a time. */
function moment(/** @type {number} */ at, /** @type {number} */ span = 0) {
  return span > 25 * HOUR ? `${weekday.format(at)} ${clock.format(at)}` : clock.format(at);
}

/** "3 min ago", "2 h", for how long something has been so. */
function ago(/** @type {number} */ milliseconds) {
  const minutes = Math.round(milliseconds / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours} h` : `${Math.round(hours / 24)} days`;
}

/** `0:Closed,1:Open` as a table of words. */
function wordsFrom(/** @type {string | null} */ text) {
  if (!text) return null;
  return Object.fromEntries(text.split(',').map((part) => {
    const colon = part.indexOf(':');
    return colon < 0 ? [part.trim(), part.trim()] : [part.slice(0, colon).trim(), part.slice(colon + 1).trim()];
  }));
}

/** Whether a value falls in `800..1400`, `..18` or `28..`. */
function within(/** @type {any} */ value, /** @type {string | null} */ range) {
  if (!range || value === undefined || value === null || value === '') return false;
  return range.split(',').some((part) => {
    const [low, high] = part.includes('..') ? part.split('..') : [part, part];
    if (!part.includes('..')) return String(value) === part.trim();
    const amount = Number(value);
    return Number.isFinite(amount) && (low === '' || amount >= Number(low)) && (high === '' || amount < Number(high));
  });
}
