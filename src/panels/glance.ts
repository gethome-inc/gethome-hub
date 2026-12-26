import type { PanelKit } from './kit.js';
import { isElement, parseMarkup, textOf, walk, type MarkupElement } from './markup.js';

/**
 * A panel's face on the Home Screen.
 *
 * iOS draws a widget from a few native views, twenty or thirty times a day,
 * with no web view and no script: a page cannot stand there. So the same markup
 * is **compiled** into a small tree of the kit's elements — names, attributes,
 * words — which the app draws with its own views, and in which a switch is a
 * real switch. That is the reason a panel is written in a vocabulary at all
 * rather than in pixels: what draws it can change.
 *
 * Whoever writes a panel may write its faces too, one per size:
 *
 *     <gh-glance size="small"><gh-stat signal="temperature"></gh-stat></gh-glance>
 *
 * and one that wrote none gets them **derived**: the number it leads with, then
 * what else fits. A panel that is all its own drawing has no face, and is not
 * offered one.
 *
 * The tree is data on a wire that only grows. An app draws the elements it
 * knows, leaves out the ones it doesn't, and leaves out a row or a tile that
 * is left with nothing in it.
 */

export const GLANCE_SIZES = ['small', 'medium', 'large'] as const;
export type GlanceSize = (typeof GLANCE_SIZES)[number];

export interface GlanceNode {
  /** The element without its `gh-`: `stat`, `row`, `switch`. */
  el: string;
  /** Its attributes, as they were written. */
  at?: Record<string, string>;
  /** The words written in it. A live value inside them is its own node. */
  text?: string;
  in?: GlanceNode[];
}
export type PanelGlance = Partial<Record<GlanceSize, GlanceNode[]>> & {
  /** The kit its words are from. */
  kit: number;
  /** Whether the hub worked it out, or somebody wrote it. */
  derived?: true;
};

/** How many things each size has room for. More are refused where written, and left out where derived. */
const ROOM: Record<GlanceSize, number> = { small: 4, medium: 8, large: 14 };
/** Attributes that mean something only on a page. */
const PAGE_ONLY = /^(id|class|style|hidden|slot|title|role|tabindex|data-.+|aria-.+|on[a-z]+)$/;

export function compileGlance(markup: string, kit: PanelKit): { glance: PanelGlance | null; problems: string[] } {
  const root = parseMarkup(markup);
  const problems: string[] = [];
  const written = [...walk(root)].filter((element) => element.tag === 'gh-glance');
  if (written.length === 0) return { glance: derive(root, kit), problems };

  const glance: PanelGlance = { kit: kit.version };
  for (const face of written) {
    const size = face.attributes['size'] ?? 'small';
    if (!isSize(size)) {
      problems.push(`A face is ${GLANCE_SIZES.join(', ')}, not "${size}"`);
      continue;
    }
    const nodes = face.children.filter(isElement).flatMap((element) => compile(element, kit, problems));
    const count = weigh(nodes);
    if (count > ROOM[size]) problems.push(`The ${size} face holds about ${String(ROOM[size])} things, and this has ${String(count)}`);
    if (nodes.length) glance[size] = nodes;
  }
  return { glance: GLANCE_SIZES.some((size) => glance[size]) ? glance : null, problems };
}

/** The markup without the faces: what stands on a page. */
export function withoutGlance(markup: string): string {
  return markup.replace(/<gh-glance\b[\s\S]*?<\/gh-glance\s*>\s*/gi, '');
}

function isSize(size: string): size is GlanceSize {
  return (GLANCE_SIZES as readonly string[]).includes(size);
}

function compile(element: MarkupElement, kit: PanelKit, problems: string[]): GlanceNode[] {
  const { tag } = element;
  if (!tag.startsWith('gh-')) {
    // A `<b>` or a `<div>` is only what is inside it here.
    return element.children.filter(isElement).flatMap((child) => compile(child, kit, problems));
  }
  const known = kit.catalog.elements[tag];
  if (!known?.glance) {
    problems.push(known ? `<${tag}> has no face on the Home Screen` : `<${tag}> is no element of the kit`);
    return [];
  }
  const attributes = Object.fromEntries(Object.entries(element.attributes).filter(([name]) => !PAGE_ONLY.test(name)));
  if (tag === 'gh-text') {
    // A sentence keeps its live values in their places among the words.
    const parts = sentence(element, kit, problems);
    return parts.length ? [{ el: 'text', ...(Object.keys(attributes).length ? { at: attributes } : {}), in: parts }] : [];
  }
  const children = element.children.filter(isElement).flatMap((child) => compile(child, kit, problems));
  const text = children.length ? '' : textOf(element);
  return [
    {
      el: tag.slice(3),
      ...(Object.keys(attributes).length ? { at: attributes } : {}),
      ...(text ? { text } : {}),
      ...(children.length ? { in: children } : {}),
    },
  ];
}

function sentence(element: MarkupElement, kit: PanelKit, problems: string[], strong = false): GlanceNode[] {
  return element.children.flatMap((child): GlanceNode[] => {
    if (!isElement(child)) {
      const text = child.text.replace(/\s+/g, ' ');
      return text.trim() ? [{ el: 'words', text, ...(strong ? { at: { strong: '' } } : {}) }] : [];
    }
    if (child.tag === 'gh-v') return compile(child, kit, problems);
    return sentence(child, kit, problems, strong || child.tag === 'b' || child.tag === 'strong');
  });
}

/** How much is on a face: every element that draws something, whatever it stands in. */
function weigh(nodes: readonly GlanceNode[]): number {
  return nodes.reduce((sum, node) => sum + (['row', 'stack', 'grid', 'tile', 'list', 'moods', 'rank', 'steps', 'text'].includes(node.el) && node.in ? Math.max(node.el === 'text' ? 1 : weigh(node.in), 1) : 1), 0);
}

// ── Working one out ─────────────────────────────────────────────────────────

const LEADS = new Set(['gh-head', 'gh-stat', 'gh-gauge', 'gh-ring', 'gh-dial', 'gh-tank', 'gh-device']);
const LINES = new Set(['gh-item', 'gh-switch', 'gh-stat', 'gh-meter', 'gh-ring', 'gh-gauge', 'gh-dial', 'gh-tank', 'gh-device']);
/** What a page draws and a face only says: a dial is turned there, a tank fills there. */
const SAID: Record<string, string> = { 'gh-dial': 'Target', 'gh-tank': '' };

/**
 * The faces of a panel nobody wrote any for: its first reading alone on the
 * small one; with its chart or its next few beside it on the medium; and all of
 * those on the large. An element that only a script fills in says nothing here
 * and is passed over.
 */
function derive(root: MarkupElement, kit: PanelKit): PanelGlance | null {
  const all = [...walk(root)].filter((element) => !insideOf(element, 'gh-glance'));
  const says = (element: MarkupElement): boolean =>
    element.attributes['signal'] !== undefined || element.attributes['value'] !== undefined || element.tag === 'gh-device';
  // A number leads where there is one; a thing that is only switched is its switch.
  const lead = all.find((element) => LEADS.has(element.tag) && says(element)) ?? all.find((element) => element.tag === 'gh-switch' && says(element));
  if (!lead) return null;

  const plain = (element: MarkupElement, size?: string): GlanceNode[] => {
    const said = SAID[element.tag];
    if (said !== undefined) {
      const { signal, value, label, unit, tone, good, warning, critical, device, endpoint } = element.attributes;
      return [{ el: 'stat', at: clean({ signal, value, label: label ?? (said || undefined), unit, tone, good, warning, critical, device, endpoint, size }) }];
    }
    const [node] = compile({ ...element, children: element.children.filter((child) => !isElement(child) || child.tag === 'gh-chip') }, kit, []);
    if (!node) return [];
    // A dash is where a script writes, and there is none here to write it.
    const at = Object.fromEntries(Object.entries(node.at ?? {}).filter(([, value]) => value !== '—'));
    return [{ ...node, at: size && node.el === 'stat' ? { ...at, size } : at }];
  };
  const first = plain(lead, 'l');
  const moods = all.find((element) => element.tag === 'gh-moods');
  const looks = moods ? compile(moods, kit, []) : [];
  const others = all.filter((element) => element !== lead && LINES.has(element.tag) && says(element)).slice(0, 5);
  const chart = all.find((element) => element.tag === 'gh-chart' && says(element));
  const line = chart ? compile({ ...chart, attributes: { ...without(chart.attributes, ['ranges', 'size']), label: '' } }, kit, []) : [];
  const rows = others.map((element) => row(element, plain));

  const small: GlanceNode[] = [...first, ...(chart ? line.map((node) => ({ ...node, el: 'spark' })) : rows.slice(0, 1).flat())];
  const medium: GlanceNode[] = looks.length
    ? [...first, ...looks]
    : [{ el: 'row', in: [{ el: 'stack', in: [...first, ...(chart ? rows.slice(0, 1).flat() : [])] }, { el: 'stack', in: chart ? line : rows.slice(0, 3).flat() }].filter((side) => side.in.length > 0) }];
  const large: GlanceNode[] = [...first, ...line, ...rows.slice(0, chart || looks.length ? 3 : 5).flat(), ...looks];
  return { kit: kit.version, derived: true, small, medium, large };
}

/** A reading as one line of a face. */
function row(element: MarkupElement, plain: (element: MarkupElement, size?: string) => GlanceNode[]): GlanceNode[] {
  if (['gh-item', 'gh-switch', 'gh-meter'].includes(element.tag)) return plain(element);
  const { signal, value, label, unit, words, tone, good, warning, critical, device, endpoint } = element.attributes;
  return [{ el: 'item', at: clean({ signal, value, label, unit, words, tone, good, warning, critical, device, endpoint }) }];
}

function clean(attributes: Record<string, string | undefined>): Record<string, string> {
  return Object.fromEntries(Object.entries(attributes).filter((entry): entry is [string, string] => entry[1] !== undefined));
}
function without(attributes: Record<string, string>, names: readonly string[]): Record<string, string> {
  return Object.fromEntries(Object.entries(attributes).filter(([name]) => !names.includes(name)));
}
function insideOf(element: MarkupElement, tag: string): boolean {
  for (let outer = element.parent; outer; outer = outer.parent) if (outer.tag === tag) return true;
  return false;
}
