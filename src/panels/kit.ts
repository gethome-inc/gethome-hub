import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The panel kit: the elements, the tokens and the templates a panel is made of
 * (`docs/panels.md`).
 *
 * **It is served by the hub, not shipped in the apps.** A panel says
 * `<gh-stat signal="temperature">`, and what that looks like is this folder's
 * business — so a component that gets better gets better in every panel, on
 * every phone in the house, with the hub's next update and no App Review in
 * between. An app maps `/_kit/<version>/…` inside a panel onto
 * `GET /panels/kit/<version>/…` and keeps what it was given by its digest.
 *
 * **A version is a contract and never changes its meaning.** Within one, an
 * element may gain an attribute and look better; it never loses one. What would
 * break a panel already written is the next version, in a folder beside this
 * one, and every panel remembers which it was written for (`panel_versions.kit`)
 * — which is also how an old one is found and offered to be made again.
 *
 * There is no build step: the parts under `js/` are plain scripts, joined in
 * the order of their names inside one function, and `css/` the same. They are
 * served without their comments, which are most of them.
 */

export const KIT_VERSION = 1;

export interface KitElement {
  group: string;
  about: string;
  attributes: Record<string, string>;
  /** Elements it only means something inside of. */
  inside?: string[];
  /** Reads only its own attributes, and none of the common ones. */
  own?: boolean;
  /** Has a face on the Home Screen (`glance.ts`). */
  glance?: boolean;
}
export interface KitSignal {
  about: string;
  /** The hub keeps a week of it. */
  history?: boolean;
  /** A control can set it. */
  sets?: boolean;
}
export interface KitCatalog {
  version: number;
  common: Record<string, string>;
  elements: Record<string, KitElement>;
  signals: Record<string, KitSignal>;
  tokens: Record<string, string[]>;
}
export interface KitTemplate {
  id: string;
  title: string;
  /** What it is for, in a line. */
  for: string;
  scope: 'device' | 'home';
  signals: string[];
  markup: string;
}
/** A signal as an element reads it — the kit's own `js/02-signals.js`. */
export interface KitSignalReader {
  type: 'number' | 'boolean' | 'word' | 'color';
  label: string;
  read(state: unknown): unknown;
  command?: (value: unknown, state: unknown) => object | null;
  /** The series the hub records it as, and how many of its units one of ours is. */
  history?: string;
  scale?: number;
}
export interface KitFile {
  data: Buffer;
  type: string;
  sha256: string;
}

const HERE = path.dirname(fileURLToPath(import.meta.url));

export class PanelKit {
  readonly catalog: KitCatalog;
  readonly icons: readonly string[];
  readonly templates: readonly KitTemplate[];
  /** How a panel is designed, for whoever writes one. */
  readonly guide: string;
  /**
   * What a device says, read here exactly as an element reads it there: the
   * same file, evaluated once, so the hub's idea of what a device has and the
   * page's can never part. It is the kit's own code off the hub's own disk —
   * nothing a panel or a model wrote ever comes through here.
   */
  readonly signals: Readonly<Record<string, KitSignalReader>>;
  /** Over everything an app is served, so it can tell at a glance that nothing moved. */
  readonly sha256: string;
  private readonly files: Map<string, KitFile>;

  constructor(
    readonly version: number = KIT_VERSION,
    folder: string = path.join(HERE, 'kit', String(version)),
  ) {
    const read = (name: string): string => readFileSync(path.join(folder, name), 'utf8');
    const parts = (kind: 'js' | 'css'): string =>
      readdirSync(path.join(folder, kind))
        .filter((name) => name.endsWith(`.${kind}`))
        .sort()
        .map((name) => read(`${kind}/${name}`))
        .join('\n');
    const script = parts('js');

    this.catalog = JSON.parse(read('catalog.json')) as KitCatalog;
    this.icons = [...(/const ICONS = \{([\s\S]*?)\n\};/.exec(script)?.[1] ?? '').matchAll(/^\s*"([a-z0-9-]+)":/gm)].map((match) => match[1] ?? '');
    this.templates = (JSON.parse(read('templates/index.json')) as Array<Omit<KitTemplate, 'markup'>>).map((entry) => ({
      ...entry,
      markup: read(`templates/${entry.id}.html`),
    }));
    this.guide = read('guide.md');
    this.signals = (new Function(`${read('js/02-signals.js')}\nreturn SIGNALS;`) as () => Record<string, KitSignalReader>)();

    const file = (text: string, type: string): KitFile => {
      const data = Buffer.from(text, 'utf8');
      return { data, type, sha256: createHash('sha256').update(data).digest('hex') };
    };
    this.files = new Map([
      ['kit.js', file(`(() => {\n'use strict';\n${withoutComments(script)}\n})();\n`, 'text/javascript; charset=utf-8')],
      ['kit.css', file(withoutComments(parts('css')), 'text/css; charset=utf-8')],
      ['stage.html', file(read('stage.html'), 'text/html; charset=utf-8')],
      ['catalog.json', file(JSON.stringify({ ...this.catalog, icons: this.icons }), 'application/json; charset=utf-8')],
    ]);
    const digest = createHash('sha256');
    for (const [name, { sha256 }] of [...this.files].sort(([a], [b]) => (a < b ? -1 : 1))) digest.update(`${name}\0${sha256}\n`);
    this.sha256 = digest.digest('hex');
  }

  file(name: string): KitFile | null {
    return this.files.get(name) ?? null;
  }

  template(id: string): KitTemplate | null {
    return this.templates.find((entry) => entry.id === id) ?? null;
  }
}

/** What each kit's files are, for a panel written for any that is still here. */
export class PanelKits {
  private readonly byVersion = new Map<number, PanelKit>();
  readonly current: PanelKit;

  constructor(current: PanelKit = new PanelKit()) {
    this.current = current;
    this.byVersion.set(current.version, current);
  }

  get(version: number): PanelKit | null {
    return this.byVersion.get(version) ?? null;
  }

  /** What `GET /hub` says of it. */
  describe(): { version: number; sha256: string } {
    return { version: this.current.version, sha256: this.current.sha256 };
  }
}

/** Whether a panel's page is a whole document, or only what goes in one. */
export function isWholePage(markup: string): boolean {
  return /^\s*(<!--[\s\S]*?-->\s*)*<(!doctype|html|head|body)\b/i.test(markup);
}

/**
 * The page round a panel that is only markup: the app's own colours and faces,
 * then the kit, then the panel. The script is an ordinary blocking one in the
 * head, so the elements exist before the first of them is read and a panel's
 * own script can use `gh` straight away.
 */
export function wrapPanel(markup: string, title: string, kit: number): string {
  const whole = /<gh-panel[\s>]/i.test(markup);
  const safe = title.replace(/[&<>"]/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[character] ?? '');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>${safe}</title>
<link rel="stylesheet" href="/_app/theme.css">
<link rel="stylesheet" href="/_kit/${String(kit)}/kit.css">
<script src="/_kit/${String(kit)}/kit.js"></script>
</head>
<body>
${whole ? markup : `<gh-panel>\n${markup}\n</gh-panel>`}
</body>
</html>
`;
}

/**
 * The kit's source with its comments left at home: lines that are nothing but
 * one, and blocks that begin a line — but for the ones that are a licence
 * (`/*!`), which travel with what they are about. Whole lines only, so nothing
 * inside a string is ever touched.
 */
export function withoutComments(source: string): string {
  return source
    .replace(/^[ \t]*\/\*(?!!)(?:(?!\*\/)[\s\S])*\*\/[ \t]*\n/gm, '')
    .replace(/^[ \t]*\/\/.*\n/gm, '')
    .replace(/^[ \t]+/gm, '')
    .replace(/\n{2,}/g, '\n');
}
