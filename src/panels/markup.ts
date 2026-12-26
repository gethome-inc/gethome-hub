/**
 * A panel's markup, read the way a browser would read it — near enough to
 * check, and to compile a Home Screen face from.
 *
 * Not a general HTML parser and not trying to be: a panel's page is parsed by
 * the web view that draws it. What the hub needs is the elements, their
 * attributes and where each stands, so that a word nobody knows can be said
 * with its line while the agent that wrote it is still there to fix it. So this
 * reads tags, attributes and text, steps over comments, leaves `<script>` and
 * `<style>` as the text they are, and never fails: whatever it cannot read is
 * text.
 */

export interface MarkupElement {
  tag: string;
  attributes: Record<string, string>;
  children: MarkupNode[];
  /** Where it opens, counted from 1. */
  line: number;
  /** The raw text of a `<script>` or a `<style>`. */
  raw?: string;
  parent?: MarkupElement;
}
export interface MarkupText {
  text: string;
  line: number;
}
export type MarkupNode = MarkupElement | MarkupText;

export const isElement = (node: MarkupNode): node is MarkupElement => 'tag' in node;

const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr']);
const RAW = new Set(['script', 'style', 'textarea', 'title']);

const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
/** The few entities somebody writes by hand; any other stays as it was written. */
export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]+);/gi, (whole, name: string) => {
    if (name.startsWith('#')) {
      const code = name[1]?.toLowerCase() === 'x' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
      return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : whole;
    }
    return NAMED[name.toLowerCase()] ?? whole;
  });
}

const TAG = /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)((?:"[^"]*"|'[^']*'|[^"'>])*)>/y;
const ATTRIBUTE = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>=`]+)))?/g;

export function parseMarkup(source: string): MarkupElement {
  const root: MarkupElement = { tag: '#root', attributes: {}, children: [], line: 1 };
  const open: MarkupElement[] = [root];
  const breaks: number[] = [];
  for (let at = source.indexOf('\n'); at >= 0; at = source.indexOf('\n', at + 1)) breaks.push(at);
  const lineOf = (offset: number): number => {
    let low = 0;
    let high = breaks.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if ((breaks[middle] ?? 0) < offset) low = middle + 1;
      else high = middle;
    }
    return low + 1;
  };
  const top = (): MarkupElement => open[open.length - 1] ?? root;
  const text = (from: number, to: number): void => {
    const said = source.slice(from, to);
    if (said.trim()) top().children.push({ text: decodeEntities(said), line: lineOf(from + said.search(/\S/)) });
  };

  let at = 0;
  while (at < source.length) {
    const next = source.indexOf('<', at);
    if (next < 0) {
      text(at, source.length);
      break;
    }
    if (next > at) text(at, next);
    if (source.startsWith('<!--', next)) {
      const end = source.indexOf('-->', next + 4);
      at = end < 0 ? source.length : end + 3;
      continue;
    }
    if (source.startsWith('<!', next) || source.startsWith('<?', next)) {
      const end = source.indexOf('>', next);
      at = end < 0 ? source.length : end + 1;
      continue;
    }
    TAG.lastIndex = next;
    const match = TAG.exec(source);
    if (!match) {
      // A lone `<`, or a tag cut off half-way: text, as a browser takes it.
      text(next, next + 1);
      at = next + 1;
      continue;
    }
    at = next + match[0].length;
    const tag = (match[2] ?? '').toLowerCase();
    if (match[1]) {
      const from = open.findLastIndex((element) => element.tag === tag);
      if (from > 0) open.length = from;
      continue;
    }
    const inside = match[3] ?? '';
    const element: MarkupElement = { tag, attributes: {}, children: [], line: lineOf(next), parent: top() };
    for (const [, name, double, single, bare] of inside.matchAll(ATTRIBUTE)) {
      const key = (name ?? '').toLowerCase();
      if (key && !(key in element.attributes)) element.attributes[key] = decodeEntities(double ?? single ?? bare ?? '');
    }
    top().children.push(element);
    if (RAW.has(tag)) {
      const close = new RegExp(`</${tag}\\s*>`, 'i');
      const rest = source.slice(at);
      const end = close.exec(rest);
      element.raw = end ? rest.slice(0, end.index) : rest;
      at += end ? end.index + end[0].length : rest.length;
    } else if (!VOID.has(tag) && !(/\/\s*$/.test(inside) && tag.startsWith('gh-'))) {
      open.push(element);
    }
  }
  return root;
}

/** Every element under one, in the order they are written. */
export function* walk(root: MarkupElement): Generator<MarkupElement> {
  for (const child of root.children) {
    if (!isElement(child)) continue;
    yield child;
    yield* walk(child);
  }
}

/** The words directly inside an element and under it, on one line. */
export function textOf(element: MarkupElement): string {
  return element.children
    .map((child) => (isElement(child) ? (child.raw === undefined ? textOf(child) : '') : child.text))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * `<gh-stat … />` written out as `<gh-stat …></gh-stat>`.
 *
 * To a browser a slash at the end of an element it doesn't know means nothing,
 * so the next element would become that one's child and the panel would draw as
 * a single number with everything else inside it. Half of everybody who writes
 * markup writes it that way, so it is taken to mean what it says.
 */
export function closeEmptyElements(source: string): string {
  // Never inside a script or a comment, where the same characters are a string.
  return source.replace(
    /(<!--[\s\S]*?-->|<script[\s\S]*?<\/script\s*>|<style[\s\S]*?<\/style\s*>)|<(gh-[a-z]+)((?:"[^"]*"|'[^']*'|[^"'>])*?)\s*\/>/gi,
    (whole, kept: string | undefined, tag: string, inside: string) => (kept ? whole : `<${tag}${inside}></${tag}>`),
  );
}
