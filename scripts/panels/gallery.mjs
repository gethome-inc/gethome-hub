#!/usr/bin/env node
/*
 * The kit's gallery: every template, alive, in one HTML file.
 *
 *   node scripts/panels/gallery.mjs [out.html] [--fonts <folder>]
 *
 * Each panel stands in a frame of its own with the stand-in home behind it
 * (`mock-home.js`), so a switch switches and a slider slides. The page changes
 * the theme and the width they are drawn at, and plays one being made. It is
 * for looking at the kit while working on it; nothing here goes to a hub.
 *
 * `--fonts` takes a folder with `Satoshi-{Regular,Medium,Bold}.woff2`, the face
 * the apps draw panels in. It is not in this repository; without it the panels
 * are drawn in the system's.
 */
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const kit = path.join(here, '../../src/panels/kit/1');
const parts = (folder, end) =>
  readdirSync(path.join(kit, folder)).filter((name) => name.endsWith(end) && !name.endsWith('.d.ts')).sort()
    .map((name) => readFileSync(path.join(kit, folder, name), 'utf8')).join('\n');

const args = process.argv.slice(2);
const fontsAt = args.indexOf('--fonts');
const fontsFolder = fontsAt >= 0 ? args.splice(fontsAt, 2)[1] : null;
const out = args[0] || 'panels-gallery.html';

const fonts = fontsFolder
  ? [['Regular', 400], ['Medium', 500], ['Bold', 700]].map(([name, weight]) =>
      `@font-face{font-family:"Satoshi";font-weight:${weight};src:url(data:font/woff2;base64,${readFileSync(path.join(fontsFolder, `Satoshi-${name}.woff2`)).toString('base64')}) format("woff2")}`).join('\n')
  : '';
const index = JSON.parse(readFileSync(path.join(kit, 'templates/index.json'), 'utf8'));
const DEVICES = {
  climate: 'air', air: 'air', night: 'air', heating: 'heat', lamp: 'lamp', blind: 'blind', power: 'washer', washer: 'washer', purifier: 'purifier', garden: 'tank',
  car: 'car', vacuum: 'vacuum', printer: 'printer', feeder: 'feeder', agent: 'agent', busy: 'washer',
};
const panels = index.map((entry) => ({
  id: entry.id, title: entry.title, about: entry.for, device: DEVICES[entry.id] || null,
  html: readFileSync(path.join(kit, 'templates', `${entry.id}.html`), 'utf8'),
}));
const shared = {
  css: `${fonts}\n${parts('css', '.css')}`,
  mock: readFileSync(path.join(here, 'mock-home.js'), 'utf8'),
  js: `(() => {\n'use strict';\n${parts('js', '.js')}\n})();`,
};
/** Text that is safe inside a script element. */
const json = (value) => JSON.stringify(value).replace(/</g, '\\u003c').replace(/\u2028|\u2029/g, '');

writeFileSync(out, `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>gethome panels</title>
<style>
${fonts}
:root { color-scheme: light; --page: #f5f5f5; --ink: #101015; --soft: rgba(12, 14, 24, .56); --card: #fff; --line: rgba(12, 14, 24, .09); --cast: 0 1px 2px rgba(20,20,30,.03), 0 14px 34px -14px rgba(20,20,30,.1); }
:root[data-look="dark"] { color-scheme: dark; --page: #000; --ink: #f4f4f6; --soft: rgba(255,255,255,.58); --card: #18181a; --line: rgba(255,255,255,.1); --cast: 0 0 0 1px rgba(255,255,255,.08); }
* { box-sizing: border-box; }
body { margin: 0; background: var(--page); color: var(--ink); font: 400 15px/1.45 "Satoshi", -apple-system, system-ui, sans-serif; -webkit-font-smoothing: antialiased; transition: background .3s; }
header { position: sticky; top: 0; z-index: 2; display: flex; flex-wrap: wrap; align-items: center; gap: 10px 22px; padding: 16px 28px; background: color-mix(in srgb, var(--page) 86%, transparent); -webkit-backdrop-filter: blur(16px); backdrop-filter: blur(16px); }
h1 { margin: 0; font-size: 19px; letter-spacing: -.015em; }
header p { flex: 1 1 260px; margin: 0; color: var(--soft); }
.pick { display: flex; padding: 3px; border-radius: 13px; background: var(--card); box-shadow: 0 0 0 1px var(--line); }
.pick button { height: 32px; padding: 0 13px; border: 0; border-radius: 10px; background: none; color: var(--soft); font: 500 14px "Satoshi", system-ui, sans-serif; cursor: pointer; }
.pick button[aria-pressed="true"] { background: var(--ink); color: var(--page); }
main { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(var(--wide, 362px), 100%), 1fr)); gap: 34px 24px; align-items: start; max-width: 1640px; margin: 0 auto; padding: 14px 28px 80px; }
figure { margin: 0 auto; width: 100%; max-width: var(--wide, 362px); }
figcaption { display: flex; align-items: baseline; gap: 9px; margin: 0 6px 10px; font-size: 14px; }
figcaption b { font-weight: 700; }
figcaption span { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--soft); font-size: 13px; }
figcaption button { border: 0; padding: 0; background: none; color: var(--soft); font: 500 13px "Satoshi", system-ui, sans-serif; cursor: pointer; }
figcaption button:hover { color: var(--ink); }
.card { overflow: hidden; border-radius: 34px; background: var(--card); box-shadow: var(--cast); }
iframe { display: block; width: 100%; height: 240px; border: 0; transition: height .35s cubic-bezier(.22, 1, .36, 1); color-scheme: inherit; }
</style>
</head>
<body>
<header>
  <h1>Panels</h1>
  <p>Every template of kit ${index.length ? '1' : ''}, alive on a home that isn’t there. Press things.</p>
  <div class="pick" id="look"><button data-value="light" aria-pressed="true">Light</button><button data-value="dark">Dark</button></div>
  <div class="pick" id="wide"><button data-value="176px">Half</button><button data-value="362px" aria-pressed="true">Phone</button><button data-value="700px">Wide</button></div>
</header>
<main id="grid"></main>
<script>
const shared = ${json(shared)};
const panels = ${json(panels)};
const root = document.documentElement, grid = document.getElementById('grid');
const page = (panel, stage) => {
  const own = /<gh-panel[\\s>]/.test(panel.html);
  return '<!doctype html><html data-theme="' + root.dataset.look + '"><head><meta charset="utf-8"><style>' + shared.css + '\\n:root{--gh-pad:20px;--gh-card-radius:34px}</style><script>window.mockHome=' + JSON.stringify({ id: panel.id, device: panel.device, stage, place: 'preview' }) + '<\\/script><script>' + shared.mock + '<\\/script><script>' + shared.js + '<\\/script></head><body>' + (own ? panel.html : '<gh-panel>' + panel.html + '</gh-panel>') + '</body></html>';
};
const frames = new Map();
const wait = (ms) => new Promise((done) => setTimeout(done, ms));
async function make(panel) {
  const frame = frames.get(panel.id);
  const empty = { ...panel, html: '' };
  frame.srcdoc = page(empty, 'making');
  await new Promise((done) => frame.addEventListener('load', done, { once: true }));
  await wait(1100);
  // As it would come from an agent: a few words at a time.
  for (let at = 0; at < panel.html.length; at += 46) {
    frame.contentWindow.pushDraft({ html: panel.html.slice(0, at + 46), done: false });
    await wait(95);
  }
  frame.contentWindow.pushDraft({ html: panel.html, done: true });
  await wait(1000);
  frame.srcdoc = page(panel, 'reveal');
}
root.dataset.look = matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
for (const panel of panels) {
  const figure = document.createElement('figure');
  const caption = document.createElement('figcaption'), name = document.createElement('b'), about = document.createElement('span'), again = document.createElement('button');
  name.textContent = panel.title;
  about.textContent = panel.about;
  again.textContent = 'Make it';
  again.onclick = () => make(panel);
  caption.append(name, about, again);
  const card = document.createElement('div');
  card.className = 'card';
  const frame = document.createElement('iframe');
  frame.title = panel.title;
  card.append(frame);
  figure.append(caption, card);
  grid.append(figure);
  frames.set(panel.id, frame);
}
const draw = () => { for (const panel of panels) frames.get(panel.id).srcdoc = page(panel); };
addEventListener('message', (event) => {
  const frame = event.data && frames.get(event.data.panel);
  if (frame && event.source === frame.contentWindow) frame.style.height = event.data.height + 'px';
});
const choose = (id, act) => {
  const box = document.getElementById(id);
  box.addEventListener('click', (event) => {
    const value = event.target.dataset && event.target.dataset.value;
    if (!value) return;
    for (const button of box.children) button.setAttribute('aria-pressed', String(button === event.target));
    act(value);
  });
};
choose('look', (value) => { root.dataset.look = value; draw(); });
choose('wide', (value) => { root.style.setProperty('--wide', value); });
for (const button of document.getElementById('look').children) button.setAttribute('aria-pressed', String(button.dataset.value === root.dataset.look));
draw();
</script>
</body>
</html>
`);
console.log(`${panels.length} panels in ${out}`);
