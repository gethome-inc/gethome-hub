import { readFileSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { inWords, readPanel, type DeviceSignals, type PanelContext } from '../src/panels/check.js';
import { compileGlance, withoutGlance } from '../src/panels/glance.js';
import { PanelKit, isWholePage, withoutComments, wrapPanel } from '../src/panels/kit.js';
import { closeEmptyElements, isElement, parseMarkup, textOf, walk } from '../src/panels/markup.js';
import { describeSignals, deviceSignals, type SignalSource } from '../src/panels/signals.js';

/**
 * The panel kit held together: what its catalogue tells an agent, what its code
 * reads, what the checker accepts and what the templates show are four copies
 * of one vocabulary, and nothing else in the hub would say a word if one of
 * them moved.
 */

const kit = new PanelKit();
const folder = path.resolve(import.meta.dirname, '../src/panels/kit/1');

/** The kit as a browser runs it, against as little of a browser as it asks for before it draws. */
function runKit(host?: object) {
  const defined = new Map<string, { observedAttributes?: string[] }>();
  class HTMLElement {}
  const window: Record<string, unknown> = {
    addEventListener() {},
    matchMedia: () => ({ matches: false }),
    ...(host ? { gethome: host } : {}),
  };
  const context = vm.createContext({
    window,
    HTMLElement,
    document: { readyState: 'complete', hidden: true, addEventListener() {}, createElement: () => ({}) },
    navigator: { language: 'en' },
    customElements: {
      get: (name: string) => defined.get(name),
      define: (name: string, element: { observedAttributes?: string[] }) => defined.set(name, element),
    },
    Intl, queueMicrotask, setTimeout, setInterval: () => 0, console,
  });
  vm.runInContext(kit.file('kit.js')!.data.toString('utf8'), context);
  return { defined, gh: window['gh'] as Record<string, (...args: unknown[]) => unknown> & { version: number } };
}

/** The stand-in home the gallery uses, as devices in the hub's own wire shape. */
function mockHome(): Array<SignalSource & { id: string }> {
  const window: { mock?: { devices: Array<SignalSource & { id: string }> } } = {};
  vm.runInNewContext(readFileSync(path.resolve(import.meta.dirname, '../scripts/panels/mock-home.js'), 'utf8'), {
    window, location: { search: '' }, URLSearchParams, setTimeout,
  });
  return window.mock!.devices;
}

describe('the panel kit', () => {
  const { defined, gh } = runKit();

  it('serves one script that parses, with its licences and without its comments', () => {
    const script = kit.file('kit.js')!.data.toString('utf8');
    expect(() => new vm.Script(script)).not.toThrow();
    expect(script).toContain('Icons from Lucide');
    expect(script).not.toContain('Asks for a value, and holds it until the device answers');
    expect(gh.version).toBe(kit.version);
  });

  it('takes a comment off a line of its own, and never code that shares one', () => {
    expect(withoutComments('/** gone */\nconst a = 1; // stays\n  // gone\n/*! kept */\nconst f = (x) =>\n  /** @type {any} */ (x);\n/**\n * gone\n */\nf(a);\n')).toBe(
      'const a = 1; // stays\n/*! kept */\nconst f = (x) =>\n/** @type {any} */ (x);\nf(a);\n',
    );
  });

  it('describes every element it defines, and defines every one it describes', () => {
    // A `gh-step`, a `gh-mood` and a `gh-glance` are only read by what they
    // stand in, or by the hub.
    const inert = ['gh-step', 'gh-mood', 'gh-glance'];
    expect([...defined.keys(), ...inert].sort()).toEqual(Object.keys(kit.catalog.elements).sort());
  });

  it('describes every attribute an element reads', () => {
    const common = Object.keys(kit.catalog.common);
    for (const [name, element] of defined) {
      const known = [...Object.keys(kit.catalog.elements[name]!.attributes), ...common];
      for (const attribute of element.observedAttributes ?? []) expect(known, `${name} reads ${attribute}`).toContain(attribute);
    }
  });

  it('describes no attribute that nothing reads', () => {
    const source = ['js', 'css'].map((kind) => kit.file(`kit.${kind}`)!.data.toString('utf8')).join('\n');
    for (const [name, element] of Object.entries(kit.catalog.elements)) {
      const observed = defined.get(name)?.observedAttributes ?? [];
      for (const attribute of Object.keys(element.attributes)) {
        const read = observed.includes(attribute) || source.includes(`'${attribute}'`) || new RegExp(`\\[${attribute}[\\]=]`).test(source) || name === 'gh-glance';
        expect(read, `${name} is said to have ${attribute}`).toBe(true);
      }
    }
  });

  it('says of each signal what its code does', () => {
    const { 'custom.<id>': _own, ...described } = kit.catalog.signals;
    expect(Object.keys(described).sort()).toEqual(Object.keys(kit.signals).sort());
    for (const [name, signal] of Object.entries(kit.signals)) {
      expect(Boolean(described[name]!.sets), `${name} can be set`).toBe(Boolean(signal.command));
      expect(Boolean(described[name]!.history), `${name} is recorded`).toBe('history' in signal);
    }
  });

  it('names every token of its theme, in both appearances', () => {
    const theme = readFileSync(path.join(folder, 'css/01-theme.css'), 'utf8');
    const light = theme.slice(theme.indexOf(':root {'), theme.indexOf('@media'));
    const declared = [...light.matchAll(/^\s*(--gh-[\w-]+):/gm)].map((match) => match[1]!);
    const listed = Object.values(kit.catalog.tokens).flat();
    // The two a card gives a panel are the app's to say.
    expect([...declared, '--gh-pad', '--gh-card-radius'].sort()).toEqual([...listed].sort());
    const dark = theme.slice(theme.indexOf('@media'), theme.indexOf(':root[data-theme="dark"]'));
    const forced = theme.slice(theme.indexOf(':root[data-theme="dark"]'), theme.indexOf(':root[data-theme="light"] {'));
    const names = (css: string) => [...css.matchAll(/(--gh-[\w-]+):\s*([^;]+);/g)].map((match) => `${match[1]} ${match[2]}`);
    // Written twice, because a media query and an attribute cannot share a rule.
    expect(names(dark)).toEqual(names(forced));
    for (const token of [...kit.catalog.tokens['ink']!, ...kit.catalog.tokens['grounds']!, ...kit.catalog.tokens['states']!, ...kit.catalog.tokens['hues']!]) {
      if (token === '--gh-on-accent') continue; // White on either.
      expect(names(dark).some((entry) => entry.startsWith(`${token} `)), `${token} has a dark value`).toBe(true);
    }
  });

  it('asks nothing of a web view that macOS 14’s does not have', () => {
    const css = kit.file('kit.css')!.data.toString('utf8');
    const script = kit.file('kit.js')!.data.toString('utf8');
    for (const late of [/@starting-style/, /light-dark\(/, /\blinear\(/, /anchor-name/, /interpolate-size/, /view-transition/, /animation-timeline/, /@scope\b/, /text-box-trim/, /field-sizing/]) {
      expect(css).not.toMatch(late);
    }
    for (const late of [/startViewTransition/, /\bPromise\.withResolvers/, /\.toSorted\(.*\bIterator\b/, /\bnew Set\([^)]*\)\.union/]) expect(script).not.toMatch(late);
  });

  it('gives a script the signals in the units its elements show', async () => {
    const sent: unknown[] = [];
    const device = { name: 'Lamp', online: true, endpoints: [{ endpointId: 1, deviceKind: 'light', capabilities: ['level'], online: true, state: { onOff: true, level: { current: 128, min: 1, max: 254 }, covering: { currentPositionLiftPercent100ths: 3500 } } }] };
    const { gh: script } = runKit({ device, onState: (listener: (device: object) => void) => listener(device), send: async (...args: unknown[]) => { sent.push(args); } });
    expect(script['signal']!('level')).toMatchObject({ value: 50, text: '50%', settable: true, min: 1, max: 100 });
    expect(script['signal']!('position')).toMatchObject({ value: 65 });
    expect(script['signal']!('temperature')).toMatchObject({ value: undefined, text: '—' });
    expect(script['format']!('power', 1240)).toBe('1.24 kW');
    expect(script['format']!('power', 4.2)).toBe('4.2 W');
    expect(await script['set']!('level', 100)).toBe(true);
    // And back into the hub's: a panel never meets the wire.
    expect(sent).toEqual([[1, { type: 'setLevel', level: 254 }]]);
    expect(await script['set']!('temperature', 20)).toBe(false);
  });

  it('shows templates that are themselves faultless', () => {
    const home = new Map(mockHome().map((device) => [device.id, deviceSignals(kit, device)]));
    const scenes = ['Good night', 'Movie', 'Away'];
    /** The device each is for, in the stand-in home. */
    const own: Record<string, string> = {
      climate: 'air', air: 'air', night: 'air', heating: 'heat', lamp: 'lamp', blind: 'blind', power: 'washer', washer: 'washer', purifier: 'purifier',
      garden: 'tank', car: 'car', vacuum: 'vacuum', printer: 'printer', feeder: 'feeder', agent: 'agent', busy: 'washer',
    };
    expect(kit.templates.length).toBeGreaterThanOrEqual(20);
    for (const template of kit.templates) {
      const context: PanelContext = template.scope === 'device' ? { own: home.get(own[template.id]!)!, scenes } : { own: null, devices: home, scenes };
      if (template.scope === 'device') expect(context.own, template.id).toBeTruthy();
      expect(readPanel([{ path: 'index.html', text: template.markup }], kit, context).problems, template.id).toEqual([]);
      expect(compileGlance(template.markup, kit).problems, template.id).toEqual([]);
      for (const signal of template.signals) expect(signal.startsWith('custom.') || signal in kit.catalog.signals, `${template.id}: ${signal}`).toBe(true);
    }
  });

  it('has a guide that only uses what there is', () => {
    const examples = [...kit.guide.matchAll(/```html\n([\s\S]*?)```/g)].map((match) => match[1]!);
    expect(examples.length).toBeGreaterThan(0);
    for (const example of examples) expect(readPanel([{ path: 'guide', text: example }], kit).problems).toEqual([]);
    for (const [, tag] of kit.guide.matchAll(/`<?(gh-[a-z]+)/g)) expect(Object.keys(kit.catalog.elements)).toContain(tag);
  });
});

describe('reading a panel’s markup', () => {
  it('knows where everything stands', () => {
    const root = parseMarkup('<!-- a <b> -->\n<gh-row>\n  <gh-stat signal="power" label=\'Now &amp; then\' hidden></gh-stat>\n  <br><b>Hello</b> there\n</gh-row>\n<script>if (a < b) { "<gh-stat>" }</script>');
    const [row, script] = root.children.filter(isElement);
    expect(row).toMatchObject({ tag: 'gh-row', line: 2 });
    expect([...walk(root)].map((element) => `${element.tag}:${String(element.line)}`)).toEqual(['gh-row:2', 'gh-stat:3', 'br:4', 'b:4', 'script:6']);
    expect([...walk(root)][1]!.attributes).toEqual({ signal: 'power', label: 'Now & then', hidden: '' });
    expect(textOf(row!)).toBe('Hello there');
    // A script is text, whatever is written in it.
    expect(script!.raw).toContain('"<gh-stat>"');
  });

  it('reads what is not finished, and what is not markup, without falling over', () => {
    for (const odd of ['', '<', '<gh-stat signal="pow', 'a < b > c', '<gh-row><gh-stat></gh-row></gh-stat>', '</p></p>', '<script>', '<a b=c d>&bogus; &#x41;</a>']) {
      expect(() => parseMarkup(odd)).not.toThrow();
    }
    expect(textOf(parseMarkup('<a>&bogus; &#x41;&#66;</a>'))).toBe('&bogus; AB');
  });

  it('writes out an element closed with a slash, and only where it is markup', () => {
    expect(closeEmptyElements('<gh-stat signal="a"/><gh-stat signal="b" />')).toBe('<gh-stat signal="a"></gh-stat><gh-stat signal="b"></gh-stat>');
    expect(closeEmptyElements('<br/><script>const s = "<gh-stat/>";</script><!-- <gh-stat/> -->')).toBe('<br/><script>const s = "<gh-stat/>";</script><!-- <gh-stat/> -->');
    expect(closeEmptyElements('<gh-chart data=\'[{"x":"a/b","y":1}]\'/>')).toBe('<gh-chart data=\'[{"x":"a/b","y":1}]\'></gh-chart>');
  });

  it('tells a page from what goes in one', () => {
    for (const whole of ['<!doctype html><p>', '  <!-- by hand -->\n<html>', '<HEAD>', '<body class="x">']) expect(isWholePage(whole), whole).toBe(true);
    for (const part of ['<gh-stat></gh-stat>', '<style>body {}</style><gh-row></gh-row>', 'html', '<gh-panel ground="ink">']) expect(isWholePage(part), part).toBe(false);
    expect(wrapPanel('<gh-panel ground="ink"></gh-panel>', 'x', 1).match(/<gh-panel/g)).toHaveLength(1);
  });
});

describe('checking a panel', () => {
  const air: DeviceSignals = { name: 'Bedroom air', signals: new Map([['temperature', { settable: false }], ['co2', { settable: false }], ['custom.fan', { settable: true }]]) };
  const read = (markup: string, context: PanelContext = { own: air, scenes: ['Good night'] }) =>
    readPanel([{ path: 'index.html', text: markup }], kit, context).problems.map((problem) => `${problem.level} ${problem.where} ${problem.message}`);

  it('says nothing of a panel that is right', () => {
    expect(read('<gh-stat signal="temperature" trend="1h" id="t" style="flex:2" data-x="1"></gh-stat><gh-switch signal="custom.fan"></gh-switch><gh-button scene="good night">Night</gh-button>')).toEqual([]);
  });

  it('names the line, the fault and the nearest thing that is right', () => {
    expect(read('\n<gh-guage signal="co2"></gh-guage>')).toEqual(['error index.html:2 <gh-guage> is no element of the kit. Did you mean `gh-gauge`?']);
    expect(read('<gh-stat signal="temprature"></gh-stat>')).toEqual(['error index.html:1 There is no signal called "temprature". Did you mean `temperature`?']);
    expect(read('<gh-stat signal="co2" sise="l"></gh-stat>')).toEqual(['warning index.html:1 <gh-stat> has no `sise`. Did you mean `size`?']);
    expect(read('<gh-stat signal="co2" icon="dropplet"></gh-stat>')[0]).toContain('Did you mean `droplet`');
    expect(read('<gh-chart signal="co2" range="2h"></gh-chart>')[0]).toContain('range="2h" is not one of 1h, 3h, 6h');
  });

  it('knows what this device has, and what of it can be set', () => {
    expect(read('<gh-stat signal="humidity"></gh-stat>')).toEqual(['error index.html:1 Bedroom air has no `humidity`. It has `temperature`, `co2`, `custom.fan`']);
    expect(read('<gh-slider signal="co2"></gh-slider>')).toEqual(['error index.html:1 `co2` can be read on Bedroom air and not set']);
    expect(read('<gh-button set="custom.fan:true,co2:4">Go</gh-button>')).toEqual(['error index.html:1 `co2` can be read on Bedroom air and not set']);
    expect(read('<gh-button set="custom.fan">Go</gh-button>')[0]).toContain('wants a value for each');
    // One panel, one device: another is for a panel of the home's.
    expect(read('<gh-stat device="x" signal="co2"></gh-stat>')[0]).toContain('speaks of that device alone');
  });

  it('holds a panel for the home to naming whose reading it is', () => {
    const home = { own: null, devices: new Map([['id-1', air]]), scenes: [] };
    expect(read('<gh-stat signal="co2"></gh-stat>', home)[0]).toContain('names the device');
    expect(read('<gh-tile device="id-1"><gh-stat signal="co2"></gh-stat></gh-tile>', home)).toEqual([]);
    expect(read('<gh-stat device="id-2" signal="co2"></gh-stat>', home)[0]).toContain('No device in the home has the id "id-2"');
    expect(read('<gh-button scene="Movie">Movie</gh-button>', home)[0]).toContain('no scenes at all');
  });

  it('says what a panel cannot reach before somebody finds out', () => {
    const script = (code: string) => read(`<script>\n${code}\n</script>`);
    for (const code of ['fetch("/x")', 'new WebSocket(a)', 'localStorage.x = 1', 'alert("hi")', 'window.open("x")', 'navigator.geolocation.x']) {
      expect(script(code)[0], code).toMatch(/^error index\.html:2 /);
    }
    // Names that only look like them.
    expect(script('prefetch(1); this.confirm(); const myalert = 1;')).toEqual([]);
    expect(script('gh.watch("level", () => {})')[0]).toContain('Bedroom air has no `level`');
    expect(read('<img src="https://example.com/x.png"><iframe></iframe>')).toHaveLength(2);
  });

  it('parses a script and never runs it', () => {
    const before = Object.keys(globalThis);
    expect(read('<script>globalThis.ran = true; process.exit(1);</script>')).toEqual([]);
    expect(Object.keys(globalThis)).toEqual(before);
    expect(read('<p></p>\n<script>\nlet a = ;\n</script>')[0]).toMatch(/^error index\.html:3 The script doesn’t parse/);
  });

  it('warns of what works and will not look right', () => {
    expect(read('<style>.a { width: 400px; height: 100vh; position: fixed; color: var(--gh-inc) }</style>')).toEqual([
      expect.stringContaining('no screen to measure against'),
      expect.stringContaining('stands still'),
      expect.stringContaining('400px is wider'),
      expect.stringContaining('no token called --gh-inc'),
    ]);
    // A page of somebody's own that uses none of the kit is theirs.
    expect(read('<!doctype html><html><body><h1>Mine</h1></body></html>')).toEqual([]);
  });

  it('says a panel in a line, for wherever it cannot be drawn', () => {
    expect(inWords('<gh-head heading="Rinsing" label="Washer" value="38" unit="min"></gh-head><gh-text>Ready <b>soon</b>.</gh-text><style>x</style>')).toBe('Rinsing Washer 38 min. Ready soon');
  });
});

describe('what a device has to show', () => {
  const lamp: SignalSource = {
    name: 'Lamp',
    endpoints: [
      { endpointId: 1, capabilities: ['onOff', 'level'], state: { onOff: true, level: { current: 128, min: 1, max: 254 } } },
      { endpointId: 2, capabilities: ['onOff', 'temperature', 'custom'], state: { onOff: false, custom: { fields: [{ id: 'effect', label: 'Effect', control: 'choice', settable: true, options: [{ value: 0, label: 'None' }, { value: 1, label: 'Candle' }] }], values: { effect: 1 } } } },
    ],
  };

  it('is what it said and what it can do, in the units a panel shows', () => {
    const notes = Object.fromEntries(describeSignals(kit, lamp).map((note) => [note.name, note]));
    expect(notes['on']).toMatchObject({ value: true, settable: true, endpoint: 1 });
    expect(notes['level']).toMatchObject({ value: 50, settable: true });
    // It has a thermometer, and has not said a temperature yet.
    expect(notes['temperature']).toEqual({ name: 'temperature', label: 'Temperature', settable: false, endpoint: 2 });
    expect(notes['custom.effect']).toMatchObject({ label: 'Effect', words: '0:None,1:Candle', value: 1, settable: true });
    expect(deviceSignals(kit, lamp).signals.get('level')).toEqual({ settable: true });
  });

  it('reads a device that reports nonsense as one that has said nothing', () => {
    const odd: SignalSource = { name: 'Odd', endpoints: [{ endpointId: 1, capabilities: ['level'], state: { level: null, sensors: 'x', thermostat: 4 } as object }] };
    expect(describeSignals(kit, odd)).toEqual([expect.objectContaining({ name: 'level' })]);
  });
});

describe('a panel’s face on the Home Screen', () => {
  it('is what somebody wrote for each size, as a small tree', () => {
    const { glance, problems } = compileGlance(
      `<gh-stat signal="co2"></gh-stat>
      <gh-glance size="small"><gh-gauge signal="co2" min="400" max="2000" class="x"></gh-gauge></gh-glance>
      <gh-glance size="medium"><gh-row><gh-stat signal="co2"></gh-stat><gh-text>It is <b>stuffy</b> at <gh-v signal="co2"></gh-v>.</gh-text></gh-row></gh-glance>`,
      kit,
    );
    expect(problems).toEqual([]);
    expect(glance).toEqual({
      kit: 1,
      small: [{ el: 'gauge', at: { signal: 'co2', min: '400', max: '2000' } }],
      medium: [{ el: 'row', in: [{ el: 'stat', at: { signal: 'co2' } }, { el: 'text', in: [{ el: 'words', text: 'It is ' }, { el: 'words', text: 'stuffy', at: { strong: '' } }, { el: 'words', text: ' at ' }, { el: 'v', at: { signal: 'co2' } }, { el: 'words', text: '.' }] }] }],
    });
  });

  it('says what a face cannot hold', () => {
    const many = '<gh-stat signal="co2"></gh-stat>'.repeat(6);
    const { problems } = compileGlance(`<gh-glance size="small">${many}<gh-heat signal="co2"></gh-heat></gh-glance><gh-glance size="huge"></gh-glance>`, kit);
    expect(problems).toEqual(['<gh-heat> has no face on the Home Screen', 'The small face holds about 4 things, and this has 6', 'A face is small, medium, large, not "huge"']);
  });

  it('is worked out where nobody wrote one, from the number the panel leads with', () => {
    const { glance } = compileGlance('<gh-dial signal="target" label="Heating"></gh-dial><gh-item signal="humidity" label="Humidity"></gh-item><gh-switch signal="on" label="Heat"></gh-switch>', kit);
    expect(glance).toMatchObject({
      derived: true,
      // A dial is turned on the page. Here it is the number it is set to.
      small: [{ el: 'stat', at: { signal: 'target', label: 'Heating' } }, { el: 'item', at: { signal: 'humidity' } }],
      large: [{ el: 'stat' }, { el: 'item' }, { el: 'switch', at: { signal: 'on' } }],
    });
    expect(compileGlance('<div id="mine"></div><script>draw()</script>', kit).glance).toBeNull();
  });

  it('never stands in the page', () => {
    expect(withoutGlance('<gh-stat></gh-stat>\n<gh-glance size="small"><gh-stat></gh-stat></gh-glance>\n<gh-text></gh-text>')).toBe('<gh-stat></gh-stat>\n<gh-text></gh-text>');
  });
});
