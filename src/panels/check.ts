import { Script } from 'node:vm';
import type { PanelKit } from './kit.js';
import { isElement, parseMarkup, textOf, walk, type MarkupElement } from './markup.js';

/**
 * Reads a panel before anybody sees it, and says what is wrong with it in words
 * whoever wrote it can act on.
 *
 * Most panels are written by an agent, and an agent that is told *line 4:
 * `gh-guage` is no element of the kit; did you mean `gh-gauge`?* fixes it in
 * its next breath, where one that is told nothing leaves a hole in somebody's
 * page. So everything here is found by reading: which words the kit has, what
 * this device really reports, what a panel cannot reach. **Nothing is run** —
 * a script is only parsed, to say that it does not parse.
 *
 * An `error` is something that will not work. A `warning` is something that
 * works and will not look right, and is never a reason to refuse a panel: a
 * person's own HTML is theirs.
 */

export interface PanelProblem {
  level: 'error' | 'warning';
  /** `index.html:12`, or a file's name. */
  where: string;
  message: string;
}

/** What one device can say and do, in the kit's words. */
export interface DeviceSignals {
  name: string;
  /** Each signal it has, and whether a control may set it. */
  signals: ReadonlyMap<string, { settable: boolean }>;
}

/** The home a panel is being read against. Anything left out is not checked. */
export interface PanelContext {
  /** The panel's own device; null for one made for the home. */
  own?: DeviceSignals | null;
  /** The devices a panel for the home may name, by id. */
  devices?: ReadonlyMap<string, DeviceSignals>;
  /** The home's scenes, by name. */
  scenes?: readonly string[];
}

export interface PanelReading {
  problems: PanelProblem[];
  /** The devices it names, as a panel for the home has to declare them. */
  devices: string[];
  /** The scenes it can press, by the name it uses. */
  scenes: string[];
}

/** Attributes every element of a page may carry, whatever it is. */
const ANYWHERE = /^(id|class|style|slot|title|hidden|role|lang|dir|tabindex|data-.+|aria-.+|on[a-z]+)$/;
const TONES = 'ink accent good warning critical quiet warm sun sky fresh violet indigo clay slate'.split(' ');
const RANGES = '1h 3h 6h 12h 24h 3d 7d'.split(' ');
const CONTROLS = new Set(['gh-switch', 'gh-slider', 'gh-dial', 'gh-stepper', 'gh-choice', 'gh-colors']);
const WORDED: Record<string, readonly string[]> = {
  tone: TONES,
  range: RANGES,
  trend: RANGES,
  kind: ['area', 'line', 'band', 'bars'],
  state: ['done', 'now', 'next'],
  ground: ['ink', 'violet', 'warm', 'sky', 'fresh'],
  of: ['min', 'max', 'mean', 'min-time', 'max-time'],
};

/** What a panel's script could reach on a web page and cannot reach here. */
const OUT_OF_REACH: Array<[RegExp, string]> = [
  [/\bfetch\s*\(/, 'fetch() reaches nothing: a panel has no network. Read the device with gh.watch and gh.history'],
  [/\bXMLHttpRequest\b/, 'XMLHttpRequest reaches nothing: a panel has no network'],
  [/\bnew\s+(WebSocket|EventSource)\b/, 'A panel has no network; its device’s news arrives through gh.watch'],
  [/\bimport\s*\(|\bimport\s+[^;]*\bfrom\s*['"]https?:/, 'Nothing can be imported from outside the panel'],
  [/\b(localStorage|sessionStorage|indexedDB)\b/, 'Browser storage is empty every time a panel opens. gh.save({ … }) keeps a few kilobytes for the whole home, and gh.data reads them'],
  [/\bdocument\.cookie\b/, 'A panel has no cookies'],
  [/(^|[^.\w])(alert|confirm|prompt)\s*\(/, 'alert, confirm and prompt do nothing in a panel. Say it on the card'],
  [/\bwindow\.open\s*\(/, 'A panel opens no pages. gh-action goes to a device or to the assistant'],
  [/\bnavigator\.(geolocation|mediaDevices)\b/, 'A panel has no location, camera or microphone'],
];

export function readPanel(
  files: ReadonlyArray<{ path: string; text: string }>,
  kit: PanelKit,
  context: PanelContext = {},
): PanelReading {
  const problems: PanelProblem[] = [];
  const devices = new Set<string>();
  const scenes = new Set<string>();
  const say = (level: PanelProblem['level'], where: string, message: string): void => {
    if (problems.length < 40) problems.push({ level, where, message });
  };

  for (const file of files) {
    if (/\.html?$/i.test(file.path)) {
      const root = parseMarkup(file.text);
      for (const element of walk(root)) readElement(element, file.path);
    } else if (/\.m?js$/i.test(file.path)) {
      readScript(file.text, file.path, 0, file.path.endsWith('.mjs'));
    } else if (/\.css$/i.test(file.path)) {
      readStyle(file.text, file.path, 0);
    }
  }
  return { problems, devices: [...devices], scenes: [...scenes] };

  function readElement(element: MarkupElement, path: string): void {
    const where = `${path}:${String(element.line)}`;
    const { tag, attributes } = element;
    if (element.raw !== undefined) {
      if (tag === 'script' && !attributes['src']) readScript(element.raw, path, element.line - 1, attributes['type'] === 'module');
      if (tag === 'style') readStyle(element.raw, path, element.line - 1);
    }
    for (const name of ['src', 'href']) {
      const address = attributes[name];
      if (address && /^(https?:)?\/\//i.test(address)) say('error', where, `${address} is outside the panel, which reaches nothing outside itself`);
    }
    if (tag === 'iframe' || tag === 'object' || tag === 'embed') say('error', where, `<${tag}> is taken out of every panel`);
    if (!tag.startsWith('gh-')) return;

    const known = kit.catalog.elements[tag];
    if (!known) {
      say('error', where, `<${tag}> is no element of the kit${near(tag, Object.keys(kit.catalog.elements))}`);
      return;
    }
    if (known.inside && !known.inside.some((outer) => within(element, outer))) {
      say('error', where, `<${tag}> only means something inside <${known.inside.join('> or <')}>`);
    }
    const allowed = known.own ? Object.keys(known.attributes) : [...Object.keys(known.attributes), ...Object.keys(kit.catalog.common)];
    for (const [name, value] of Object.entries(attributes)) {
      if (ANYWHERE.test(name) && !allowed.includes(name)) continue;
      if (!allowed.includes(name)) {
        say('warning', where, `<${tag}> has no \`${name}\`${near(name, allowed)}`);
        continue;
      }
      readAttribute(element, name, value, where);
    }
  }

  function readAttribute(element: MarkupElement, name: string, value: string, where: string): void {
    const { tag } = element;
    const words = WORDED[name];
    if (words && value && !words.includes(value)) {
      say('error', where, `${name}="${value}" is not one of ${words.join(', ')}${near(value, words)}`);
    }
    if (name === 'ranges') {
      const odd = value.split(',').map((part) => part.trim()).find((part) => part && !RANGES.includes(part));
      if (odd) say('error', where, `"${odd}" is not a range; they are ${RANGES.join(', ')}`);
    }
    if ((name === 'icon' || (tag === 'gh-icon' && name === 'name')) && value && value !== 'none' && !kit.icons.includes(value)) {
      say('error', where, `There is no icon called "${value}"${near(value, kit.icons, 3)}`);
    }
    if (name === 'device') {
      if (context.own) say('error', where, 'A panel on a device’s page speaks of that device alone; leave `device` out, or make a panel for the home');
      else if (context.devices && !context.devices.has(value)) say('error', where, `No device in the home has the id "${value}"`);
      else devices.add(value);
    }
    if (name === 'signal' || name === 'now' || name === 'part') readSignal(element, value, where, name === 'signal' && CONTROLS.has(tag));
    if (name === 'set') {
      for (const pair of value.split(',')) {
        const [signal = '', wanted] = pair.split(':').map((part) => part.trim());
        if (!signal) continue;
        if (wanted === undefined || wanted === '') say('error', where, `set="${value}" wants a value for each: \`on:true,level:40\``);
        else readSignal(element, signal, where, true);
      }
    }
    if (name === 'scene' && value) {
      scenes.add(value);
      if (context.scenes && !context.scenes.some((scene) => scene.toLowerCase() === value.toLowerCase())) {
        say('error', where, `The home has no scene called "${value}"${context.scenes.length ? `; it has ${list(context.scenes)}` : ' and no scenes at all'}`);
      }
    }
    if (name === 'data' && tag === 'gh-chart') {
      try {
        const rows: unknown = JSON.parse(value);
        if (!Array.isArray(rows) || rows.some((row) => typeof row !== 'object' || row === null || !('y' in row))) throw new Error('shape');
      } catch {
        say('error', where, '`data` is a JSON list of `{ "x": "Mon", "y": 3.1 }` or `{ "t": <milliseconds>, "y": 3.1 }`');
      }
    }
    if (name === 'command') {
      try {
        JSON.parse(value);
      } catch {
        say('error', where, '`command` is a command as JSON: `{ "type": "setLevel", "level": 120 }`');
      }
    }
    if ((name === 'good' || name === 'warning' || name === 'critical') && value && !/^[^,]+(,[^,]+)*$/.test(value)) {
      say('error', where, `${name}="${value}" is a range such as \`800..1400\`, \`..18\` or \`28..\``);
    }
    if (tag === 'gh-button' && name === 'label' && value.length > 24) say('warning', where, 'A button is a verb and at most two or three words');
  }

  function readSignal(element: MarkupElement, name: string, where: string, set: boolean): void {
    if (!name) return;
    const custom = name.startsWith('custom.');
    if (!custom && !(name in kit.catalog.signals)) {
      say('error', where, `There is no signal called "${name}"${near(name, Object.keys(kit.catalog.signals))}`);
      return;
    }
    const holder = closest(element, 'device');
    const device = holder ? context.devices?.get(holder) : context.own;
    if (device) {
      const has = device.signals.get(name);
      if (!has) {
        say('error', where, `${device.name} has no \`${name}\`. It has ${list([...device.signals.keys()])}`);
        return;
      }
      if (set && !has.settable) say('error', where, `\`${name}\` can be read on ${device.name} and not set`);
    } else if (set && !custom && !kit.catalog.signals[name]?.sets) {
      say('error', where, `\`${name}\` is a reading; no control sets it`);
    } else if (context.own === null && !holder && context.devices) {
      say('error', where, `Whose \`${name}\`? A panel for the home names the device: device="<id>"`);
    }
  }

  function readScript(source: string, path: string, above: number, isModule: boolean): void {
    lines(source, (text, line) => {
      for (const [pattern, message] of OUT_OF_REACH) if (pattern.test(text)) say('error', `${path}:${String(above + line)}`, message);
      const chosen = /gh\.(?:signal|watch|set|history)\(\s*['"]([\w.]+)['"]/.exec(text)?.[1];
      const elsewhere = /device\s*:/.test(text);
      if (chosen && !elsewhere) {
        const own = context.own;
        if (!chosen.startsWith('custom.') && !(chosen in kit.catalog.signals)) {
          say('error', `${path}:${String(above + line)}`, `There is no signal called "${chosen}"${near(chosen, Object.keys(kit.catalog.signals))}`);
        } else if (own && !own.signals.has(chosen)) {
          say('error', `${path}:${String(above + line)}`, `${own.name} has no \`${chosen}\`. It has ${list([...own.signals.keys()])}`);
        }
      }
      for (const [, id] of text.matchAll(/device\s*:\s*['"]([0-9a-f-]{36})['"]/g)) {
        if (id && context.devices && !context.devices.has(id)) say('error', `${path}:${String(above + line)}`, `No device in the home has the id "${id}"`);
        else if (id) devices.add(id);
      }
    });
    // Parsed and never run: `Script` compiles, and nothing here calls it. A
    // module's `import` and `export` are not a script's, so those are left to
    // the web view.
    if (isModule) return;
    try {
      new Script(source, { filename: path });
    } catch (error) {
      const line = Number(/:(\d+)\n/.exec(error instanceof Error ? (error.stack ?? '') : '')?.[1] ?? 1);
      say('error', `${path}:${String(above + line)}`, `The script doesn’t parse: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  function readStyle(source: string, path: string, above: number): void {
    let literals = 0;
    lines(source, (text, line) => {
      const where = `${path}:${String(above + line)}`;
      if (/@import|url\(\s*['"]?(https?:)?\/\//i.test(text)) say('error', where, 'A stylesheet loads nothing from outside the panel');
      if (/\b\d+vh\b/.test(text)) say('warning', where, 'There is no screen to measure against: a panel is as tall as what is in it');
      if (/position\s*:\s*fixed/.test(text)) say('warning', where, '`position: fixed` stands still while the page the card is in scrolls');
      const wide = /(?:^|[\s;{])(?:min-)?width\s*:\s*(\d+)px/.exec(text)?.[1];
      if (wide && Number(wide) > 280) say('warning', where, `${wide}px is wider than half a phone, and nearly all of a whole one. Say it in per cent`);
      for (const token of text.matchAll(/var\(\s*(--gh-[\w-]+)/g)) {
        const name = token[1] ?? '';
        const all = Object.values(kit.catalog.tokens).flat();
        if (!all.includes(name)) say('warning', where, `There is no token called ${name}${near(name, all)}`);
      }
      literals += (text.replace(/var\([^)]*\)/g, '').match(/#[0-9a-f]{3,8}\b|\brgba?\(|\bhsla?\(/gi) ?? []).length;
    });
    if (literals > 12) {
      say('warning', path, `${String(literals)} colours of its own. A picture of something may need them; anything else is better as a token (var(--gh-text), var(--gh-tile), var(--gh-warm)), which follows the app and the dark`);
    }
  }
}

/** Whether a panel is written with the kit at all. */
export function usesKit(markup: string): boolean {
  return /<gh-[a-z]/i.test(markup);
}

/** A line of what a panel shows, for wherever it cannot be drawn: a transcript, a notification, an old app. */
export function inWords(markup: string, limit = 200): string {
  const root = parseMarkup(markup);
  const said: string[] = [];
  for (const element of walk(root)) {
    if (!element.tag.startsWith('gh-') || element.raw !== undefined) continue;
    const { heading, label, value, unit, detail } = element.attributes;
    const words = [heading, label, value ? `${value}${unit ? ` ${unit}` : ''}` : undefined, detail].filter((word) => word && word !== '—').join(' ');
    const own = element.children.some((child) => !isElement(child)) ? textOf(element) : '';
    const text = [words, own].filter(Boolean).join(' ').replace(/[\s.]+$/, '').trim();
    if (text && !said.some((earlier) => earlier.includes(text))) said.push(text);
  }
  const line = said.join('. ');
  return line.length > limit ? `${line.slice(0, limit - 1).trimEnd()}…` : line;
}

function lines(source: string, read: (text: string, line: number) => void): void {
  source.split('\n').forEach((text, index) => {
    read(text, index + 1);
  });
}
function within(element: MarkupElement, tag: string): boolean {
  for (let outer = element.parent; outer; outer = outer.parent) if (outer.tag === tag) return true;
  return false;
}
function closest(element: MarkupElement, attribute: string): string | null {
  for (let at: MarkupElement | undefined = element; at; at = at.parent) {
    const value = at.attributes[attribute];
    if (value) return value;
  }
  return null;
}
function list(names: readonly string[]): string {
  const shown = names.slice(0, 14).map((name) => `\`${name}\``);
  return `${shown.join(', ')}${names.length > shown.length ? ` and ${String(names.length - shown.length)} more` : ''}`;
}

/** ` — did you mean …?`, or nothing where nothing is near. */
function near(word: string, among: readonly string[], most = 1): string {
  const close = among
    .map((name) => ({ name, apart: name.includes(word) || word.includes(name) ? 1 : distance(word, name) }))
    .filter(({ apart }) => apart <= Math.max(2, Math.floor(word.length / 3)))
    .sort((a, b) => a.apart - b.apart || a.name.length - b.name.length)
    .slice(0, most)
    .map(({ name }) => `\`${name}\``);
  return close.length ? `. Did you mean ${close.join(' or ')}?` : '';
}
function distance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    const next = [i];
    for (let j = 1; j <= b.length; j += 1) {
      next.push(Math.min((next[j - 1] ?? 0) + 1, (row[j] ?? 0) + 1, (row[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1)));
    }
    row = next;
  }
  return row[b.length] ?? 0;
}
