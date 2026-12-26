import type { KitElement, PanelKit } from './kit.js';

/**
 * The kit in words, for a model that writes panels.
 *
 * **Generated from the catalogue, never written twice.** The catalogue is what
 * the checker reads and what the suites hold the kit's code to, so a prompt
 * made from it cannot offer an element that is gone or leave out one that has
 * arrived. Two lengths: the whole vocabulary for the agent whose job it is, and
 * a short one for an agent that now and then shows a card in a chat.
 */

function line(name: string, element: KitElement, long: boolean): string {
  const attributes = Object.entries(element.attributes);
  const where = element.inside === undefined ? '' : ` Inside <${element.inside.join('> or <')}>.`;
  if (!long) return `<${name}> ${element.about}.${where}${attributes.length > 0 ? ` [${attributes.map(([key]) => key).join(' ')}]` : ''}`;
  return [`<${name}> ${element.about}.${where}`, ...attributes.map(([key, about]) => `  ${key}: ${about}`)].join('\n');
}

/** Everything there is: what the panels agent is told, once, behind the prompt cache. */
export function kitAsPrompt(kit: PanelKit): string {
  const { elements, common, signals, tokens } = kit.catalog;
  const groups = [...new Set(Object.values(elements).map((element) => element.group))];
  return [
    'EVERY ELEMENT WITH A SIGNAL ALSO TAKES',
    ...Object.entries(common).map(([name, about]) => `${name}: ${about}`),
    '',
    ...groups.flatMap((group) => [
      group.toUpperCase(),
      ...Object.entries(elements)
        .filter(([, element]) => element.group === group)
        .map(([name, element]) => line(name, element, true)),
      '',
    ]),
    'SIGNALS (what a device has of these is what `look_at_device` says it has)',
    ...Object.entries(signals).map(
      ([name, signal]) => `${name}: ${signal.about}${signal.sets ? ' · can be set' : ''}${signal.history ? ' · recorded' : ''}`,
    ),
    '',
    'TOKENS, for a style of your own',
    ...Object.entries(tokens).map(([group, names]) => `${group}: ${names.join(' ')}`),
    '',
    `ICONS: ${kit.icons.join(' ')}`,
  ].join('\n');
}

/** What a card in a chat is usually made of. */
const IN_BRIEF = [
  'gh-row', 'gh-stat', 'gh-head', 'gh-text', 'gh-list', 'gh-item', 'gh-meter', 'gh-rank', 'gh-bar', 'gh-steps', 'gh-step',
  'gh-chart', 'gh-strip', 'gh-heat', 'gh-gauge', 'gh-ring', 'gh-flow', 'gh-node',
  'gh-device', 'gh-tile', 'gh-switch', 'gh-slider', 'gh-button', 'gh-action',
];

/** Enough to write a small card with: names, what each is for, and what it takes. The checker puts the rest right. */
export function kitInBrief(kit: PanelKit): string {
  const { elements, signals } = kit.catalog;
  return [
    ...IN_BRIEF.filter((name) => name in elements).map((name) => line(name, elements[name]!, false)),
    'Anything with a signal also takes: device label icon unit digits words min max tone (ink accent good warning critical quiet warm sun sky fresh violet) and ranges that colour it, good="..900" warning="900..1400" critical="1400.."',
    'A chart or a strip takes range: 1h 3h 6h 12h 24h 3d 7d. size is s, m or l; a gh-stat also xl.',
    `Signals: ${Object.keys(signals).join(' ')}`,
  ].join('\n');
}

/** The templates by name, for a tool that hands one over. */
export function templatesAsPrompt(kit: PanelKit): string {
  return kit.templates.map((template) => `${template.id}: ${template.for}`).join('\n');
}
