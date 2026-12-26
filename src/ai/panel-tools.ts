import { z } from 'zod';
import type { EndpointState } from '../schema/index.js';
import type { AutomationHomeView } from '../automations/targets.js';
import type { PanelProblem } from '../panels/check.js';
import { inWords, readPanel, type PanelContext } from '../panels/check.js';
import type { PanelKit } from '../panels/kit.js';
import type { SignalNote } from '../panels/signals.js';
import { HOME_PLACE, type PanelAuthor, type PanelPut, type PanelService, type PanelSummary } from '../panels/store.js';
import { templatesAsPrompt } from '../panels/words.js';
import { askUserInput, runAutomationTool, type AutomationToolDefinition, type AutomationToolResult } from './automation-tools.js';
import type { KeptPanel } from './chat/panel-draft.js';
import { historyDigest, type HistoryReader } from './history-digest.js';

/**
 * What the panels agent can do: look at the home, read what is there, write a
 * panel and change it.
 *
 * **Everything it writes is a draft** (`panels/store.ts`), which is why it may
 * write without asking: nothing on anybody's page moves until the person says
 * so, with the button on its card or in words (`publish_panel`). And every
 * write is answered by the checker, which is the nearest thing to a pair of
 * eyes a hub with no screen can give it.
 */

export interface PanelToolContext {
  home: () => AutomationHomeView;
  timezone: () => string;
  stateOf: (deviceId: string, endpointId: number) => EndpointState | undefined;
  kit: PanelKit;
  panels: PanelService;
  /** What a device has to show and to set, or null where there is no such device. */
  signals: (deviceId: string) => SignalNote[] | null;
  /** What a panel in a place is read against. */
  reads: (place: string) => PanelContext;
  history: HistoryReader;
  author: PanelAuthor;
  /** Put a draft on the page, or go back to a version — and say so in the home's history. */
  publish: (place: string, panelId: string, version: number | undefined) => Promise<PanelSummary | null>;
}

export interface PanelToolResult extends AutomationToolResult {
  /** The panel a call kept, or `null` where it was writing one and kept nothing. */
  kept?: KeptPanel | null;
}

/** Panels one reply may make or change. A page of cards is a misread, not an answer. */
export const PANEL_MAX_PER_TURN = 4;

const place = z.string().min(1).max(64).describe('The id of the device whose page it stands on, or `home` for the home’s own page');
const note = z.string().max(160).describe('What this version is or changed, in a few words, in their language. Shown in the list of versions');
const height = z.number().int().min(60).max(1200).optional().describe('A guess at how tall it is, for the moment before it is drawn. It takes the height it needs');

const lookInput = z.object({ deviceId: z.string() }).strict();
const historyInput = z.object({ deviceId: z.string(), signal: z.string().max(40), hours: z.number().min(1).max(168) }).strict();
const readInput = z.object({ place, panelId: z.string().max(40), version: z.number().int().min(1).optional() }).strict();
const templateInput = z.object({ id: z.string().max(40) }).strict();
// `html` last, and the few words that say what it is before it: the arguments
// are watched as they are written, in this order.
const writeInput = z
  .object({
    place,
    panelId: z.string().max(40).optional().describe('The panel to write again. Leave it out for a new one'),
    title: z.string().min(1).max(60).describe('Its name over the card: two or three words, in their language'),
    note,
    height,
    html: z.string().min(1).max(200_000).describe('The panel’s markup, without <html> or <head>'),
  })
  .strict();
const editInput = z
  .object({
    place,
    panelId: z.string().max(40),
    title: z.string().min(1).max(60).optional(),
    note,
    height,
    edits: z
      .array(
        z
          .object({
            find: z.string().min(1).describe('Text that stands in the panel exactly once'),
            replace: z.string().describe('What stands there instead'),
          })
          .strict(),
      )
      .min(1)
      .max(20),
  })
  .strict();
const publishInput = z.object({ place, panelId: z.string().max(40), version: z.number().int().min(1).optional() }).strict();

function json(schema: z.ZodType): Record<string, unknown> {
  const generated = z.toJSONSchema(schema, { target: 'draft-7' }) as Record<string, unknown>;
  delete generated.$schema;
  return generated;
}

export type PanelToolDefinition = AutomationToolDefinition & { streams?: boolean };

export function panelTools(kit: PanelKit): PanelToolDefinition[] {
  return [
    {
      name: 'list_devices',
      description: 'Every device in the home, optionally narrowed to a room or a capability. The first message already names them.',
      schema: () => json(z.object({ roomId: z.string().optional(), capability: z.string().optional() }).strict()),
    },
    {
      name: 'look_at_device',
      description:
        'One device as a panel sees it: every signal it has, what each reads now, which can be set and which are recorded, and the ' +
        'panels it has already. Look before you write for a device the first message did not describe in full.',
      schema: () => json(lookInput),
    },
    {
      name: 'read_history',
      description:
        'What a recorded signal did over the last hours, as a couple of dozen figures. Only when you need to know the numbers — to ' +
        'choose a range or a threshold that means something here. A chart reads its own.',
      schema: () => json(historyInput),
    },
    {
      name: 'read_panel',
      description: 'A panel as it was written, with its versions and anything in it that no longer works. Read it before you change it.',
      schema: () => json(readInput),
    },
    {
      name: 'read_template',
      description: `A finished panel to learn from. They are examples, not a menu: take the idea and write for this device.\n${templatesAsPrompt(kit)}`,
      schema: () => json(templateInput),
    },
    {
      name: 'write_panel',
      description:
        'Make a panel, or write one again from the start. It is kept as a draft and drawn on their screen as you write it, reading ' +
        'the real device. What is wrong with it comes back with its line; put that right with `edit_panel`.',
      schema: () => json(writeInput),
      streams: true,
    },
    {
      name: 'edit_panel',
      description:
        'Change part of a panel by replacing text in it. Each `find` has to stand in it exactly once, so take enough of the line. ' +
        'Cheaper and safer than writing it again; for a different design, write it again.',
      schema: () => json(editInput),
    },
    {
      name: 'publish_panel',
      description:
        'Put a draft on the page, for everybody in the home — or, with `version`, go back to one of its earlier versions. Only when ' +
        'they have asked for exactly that: there is a button for it under the draft.',
      schema: () => json(publishInput),
    },
    {
      name: 'ask_user',
      description:
        'Ask the person one question and wait for their answer. Offer two to four concrete options, which they will tap. Only where ' +
        'two readings of what they want would make two different panels; decide the rest yourself.',
      schema: () => json(askUserInput),
    },
  ];
}

const STEPS: Readonly<Record<string, { summary: string; kind: string }>> = {
  list_devices: { summary: 'Looked at your devices', kind: 'reading' },
  look_at_device: { summary: 'Looked at the device', kind: 'reading' },
  read_history: { summary: 'Read its history', kind: 'reading' },
  read_panel: { summary: 'Read the panel', kind: 'reading' },
  read_template: { summary: 'Looked at an example', kind: 'reading' },
  write_panel: { summary: 'Drew the panel', kind: 'writing' },
  edit_panel: { summary: 'Changed the panel', kind: 'writing' },
  publish_panel: { summary: 'Put it on the page', kind: 'writing' },
  ask_user: { summary: 'Asking you something', kind: 'asking' },
};

export function panelToolStep(name: string): { summary: string; kind: string } {
  return STEPS[name] ?? { summary: 'Working', kind: 'thinking' };
}

// ── What it is told ──────────────────────────────────────────────────────────

/** A device's signals, a line each: name, what it is, what it says now, what can be done with it. */
export function signalLines(kit: PanelKit, notes: readonly SignalNote[]): string {
  return notes
    .map((note) => {
      const known = kit.catalog.signals[note.name];
      const facts = [
        note.value === undefined ? 'nothing said yet' : `now ${JSON.stringify(note.value)}`,
        ...(note.unit ? [note.unit] : known ? [known.about] : []),
        ...(note.words ? [`words ${note.words}`] : []),
        ...(note.min !== undefined || note.max !== undefined ? [`${String(note.min ?? '')}–${String(note.max ?? '')}`] : []),
        ...(note.settable ? ['can be set'] : []),
        ...(known?.history ? ['recorded'] : []),
        ...(note.endpoint !== undefined ? [`endpoint ${String(note.endpoint)}`] : []),
      ];
      return `${note.name} (${note.label}): ${facts.join(', ')}`;
    })
    .join('\n');
}

/** Everything there is to know about one device before writing for it. */
export function describeDevice(context: Pick<PanelToolContext, 'home' | 'kit' | 'panels' | 'signals'>, deviceId: string): string | null {
  const home = context.home();
  const device = home.devices.find((entry) => entry.id === deviceId);
  const notes = context.signals(deviceId);
  if (!device || notes === null) return null;
  const room = home.rooms.find((entry) => entry.id === device.roomId)?.name;
  const kinds = [...new Set(device.endpoints.map((endpoint) => endpoint.deviceKind))].join(', ');
  return [
    `${device.name} (id ${device.id}) — ${kinds}${room ? `, in ${room}` : ''}, ${device.online ? 'online' : 'offline'}`,
    'Signals:',
    notes.length > 0 ? signalLines(context.kit, notes) : '(none a panel can read)',
    describePanels(context.panels, deviceId),
  ].join('\n');
}

export function describePanels(panels: PanelService, where: string): string {
  const all = panels.list(where);
  if (all.length === 0) return 'Panels here: none yet';
  return `Panels here:\n${all
    .map((panel) => `- "${panel.title}" (id ${panel.id}, version ${String(panel.version)}${panel.draft === undefined ? '' : `, with a draft: version ${String(panel.draft)}`}${panel.kit === undefined ? ', not made with the kit' : ''})`)
    .join('\n')}`;
}

function problemLines(problems: readonly PanelProblem[]): string {
  if (problems.length === 0) return 'Nothing is wrong with it.';
  return `Put this right:\n${problems.map((problem) => `- ${problem.level} ${problem.where}: ${problem.message}`).join('\n')}`;
}

// ── Running them ─────────────────────────────────────────────────────────────

/** Whether a call writes a panel, and so owes the page watching it an answer. */
export function writesPanel(name: string): boolean {
  return name === 'write_panel' || name === 'edit_panel';
}

/**
 * Answer a tool call. Never throws, for the reason `runAutomationTool` never
 * does: a tool that failed is something the model reads and works around, with
 * somebody sitting in front of it.
 */
export async function runPanelTool(name: string, rawInput: unknown, context: PanelToolContext): Promise<PanelToolResult> {
  try {
    switch (name) {
      case 'list_devices':
        return runAutomationTool(name, rawInput, { home: context.home, timezone: context.timezone, stateOf: context.stateOf });

      case 'look_at_device': {
        const { deviceId } = lookInput.parse(rawInput);
        const text = describeDevice(context, deviceId);
        if (text === null) return { text: `No device with id ${deviceId} in this home.`, isError: true };
        return { detail: deviceName(context, deviceId) ?? '', text };
      }

      case 'read_history': {
        const input = historyInput.parse(rawInput);
        const device = deviceName(context, input.deviceId);
        if (device === null) return { text: `No device with id ${input.deviceId} in this home.`, isError: true };
        return {
          detail: `${device}: ${input.signal}, ${String(input.hours)} h`,
          ...(await historyDigest({ history: context.history, kit: context.kit, timezone: context.timezone(), ...input })),
        };
      }

      case 'read_panel': {
        const input = readInput.parse(rawInput);
        const detail = context.panels.detail(input.place, input.panelId);
        const source = await context.panels.source(input.place, input.panelId, input.version);
        if (detail === null || source === null) return { text: 'There is no such panel there.', isError: true };
        const shown = detail.versions.find((version) => version.version === source.version);
        const reading = readPanel([{ path: 'index.html', text: source.markup }], context.kit, context.reads(input.place));
        return {
          detail: source.title,
          text: [
            `"${source.title}", version ${String(source.version)} (${shown?.state ?? 'kept'}), ${String(detail.panel.height)} points tall, ${source.kit === null ? 'written without the kit' : `for kit ${String(source.kit)}`}`,
            `Versions: ${detail.versions.map((version) => `${String(version.version)} ${version.state}${version.note ? ` “${version.note}”` : ''}`).join(' · ')}`,
            problemLines(reading.problems),
            '',
            source.markup,
          ].join('\n'),
        };
      }

      case 'read_template': {
        const { id } = templateInput.parse(rawInput);
        const template = context.kit.template(id);
        if (template === null) return { text: `There is no template called ${id}.`, isError: true };
        return { detail: template.title, text: template.markup };
      }

      case 'write_panel': {
        const input = writeInput.parse(rawInput);
        const missing = whereIs(context, input.place);
        if (missing !== null) return { text: missing, isError: true, kept: null };
        const existing = input.panelId === undefined ? null : context.panels.detail(input.place, input.panelId);
        if (input.panelId !== undefined && existing === null) {
          return { text: `There is no panel "${input.panelId}" there. Leave panelId out to make a new one.`, isError: true, kept: null };
        }
        const put = await keep(context, input.place, input.panelId ?? null, {
          title: input.title,
          html: input.html,
          note: input.note,
          height: input.height ?? existing?.panel.height,
        });
        return kept(put, input.place, input.html, context, input.note);
      }

      case 'edit_panel': {
        const input = editInput.parse(rawInput);
        const source = await context.panels.source(input.place, input.panelId);
        const detail = context.panels.detail(input.place, input.panelId);
        if (source === null || detail === null) return { text: 'There is no such panel there.', isError: true, kept: null };
        let html = source.markup;
        const wrong: string[] = [];
        for (const [index, edit] of input.edits.entries()) {
          const count = html.split(edit.find).length - 1;
          if (count !== 1) wrong.push(`edit ${String(index + 1)}: that text stands there ${count === 0 ? 'nowhere' : `${String(count)} times`}`);
          else html = html.replace(edit.find, () => edit.replace);
        }
        // All of them or none: half an edit is a panel nobody designed.
        if (wrong.length > 0) return { text: `Nothing was changed. ${wrong.join('; ')}.`, isError: true, kept: null };
        const put = await keep(context, input.place, input.panelId, {
          title: input.title ?? source.title,
          html,
          note: input.note,
          height: input.height ?? detail.panel.height,
        });
        return kept(put, input.place, html, context, input.note);
      }

      case 'publish_panel': {
        const input = publishInput.parse(rawInput);
        const panel = await context.publish(input.place, input.panelId, input.version);
        if (panel === null) return { text: 'There is no such panel there.', isError: true };
        return {
          detail: panel.title,
          text: `"${panel.title}" is on the page now, as version ${String(panel.version)}. Everybody in the home sees it.`,
        };
      }

      default:
        return { text: `There is no tool called ${name}.`, isError: true };
    }
  } catch (error) {
    const kept = writesPanel(name) ? { kept: null } : {};
    if (error instanceof z.ZodError) {
      return {
        text: `That call was not shaped right: ${error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`).join('; ')}`,
        isError: true,
        ...kept,
      };
    }
    return { text: `That did not work: ${(error as Error).message}`, isError: true, ...kept };
  }
}

function deviceName(context: Pick<PanelToolContext, 'home'>, deviceId: string): string | null {
  return context.home().devices.find((device) => device.id === deviceId)?.name ?? null;
}

/** Why a panel cannot stand in a place, or null where it can. */
function whereIs(context: PanelToolContext, where: string): string | null {
  if (where === HOME_PLACE || deviceName(context, where) !== null) return null;
  return `There is no device with id ${where}. \`place\` is a device's id, or \`home\`.`;
}

/** Keep a draft — with whatever else the panel is made of, which the model neither saw nor wrote. */
async function keep(
  context: PanelToolContext,
  where: string,
  panelId: string | null,
  page: { title: string; html: string; note: string; height: number | undefined },
): Promise<PanelPut> {
  const others = panelId === null ? [] : await context.panels.otherFiles(where, panelId);
  return context.panels.put(
    where,
    panelId,
    {
      kind: 'web',
      title: page.title,
      note: page.note,
      draft: true,
      ...(page.height !== undefined ? { height: page.height } : {}),
      files: [{ path: 'index.html', dataBase64: Buffer.from(page.html, 'utf8').toString('base64') }, ...others],
    },
    context.author,
  );
}

function kept(put: PanelPut, where: string, html: string, context: PanelToolContext, note: string): PanelToolResult {
  const errors = put.problems.filter((problem) => problem.level === 'error').length;
  const name = where === HOME_PLACE ? null : deviceName(context, where);
  return {
    detail: note,
    text: [
      put.changed
        ? `Kept as a draft: version ${String(put.version)} of "${put.panel.title}" (place ${where}, panelId ${put.panel.id}). They can see it.`
        : `That is what it already was: version ${String(put.version)} (panelId ${put.panel.id}).`,
      problemLines(put.problems),
    ].join('\n'),
    kept: {
      place: where,
      panelId: put.panel.id,
      version: put.version,
      title: put.panel.title,
      height: put.panel.height,
      problems: errors,
      words: inWords(html, 280),
      ...(name !== null ? { deviceName: name } : {}),
      ...(put.panel.uses !== undefined ? { uses: put.panel.uses } : {}),
      note,
    },
  };
}
