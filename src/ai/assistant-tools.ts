import { z } from 'zod';
import type { EndpointState, HubCommand } from '../schema/index.js';
import { commandSchema } from '../schema/wire.js';
import type { AutomationHomeView } from '../automations/targets.js';
import { automationShape } from '../automations/summarize.js';
import { inWords } from '../panels/check.js';
import type { PanelKit } from '../panels/kit.js';
import { CHAT_PLACE, type PanelPut } from '../panels/store.js';
import { kitInBrief } from '../panels/words.js';
import {
  askUserInput,
  runAutomationTool,
  toolStep,
  type AutomationToolDefinition,
  type AutomationToolResult,
} from './automation-tools.js';
import type { KeptPanel } from './chat/panel-draft.js';
import { historyDigest, type HistoryReader } from './history-digest.js';

/**
 * What the assistant can do, which is deliberately a short list.
 *
 * Three of these are the automations agent's own read tools, called through
 * its handler rather than re-implemented: they are pure functions over a home
 * view, and two answers to "what devices are there" is two answers to drift.
 *
 * What is new here is the pair the automations agent must never have — one
 * that *works* the home, and one that hands a job to another agent — plus
 * `ask_user`, which is shared verbatim so a question the assistant asks draws
 * with the same tappable options a rule-writing question does.
 *
 * There is no web search, for the reason the automations agent has none: an
 * assistant for one house has nothing to look up, and leaving it out is a
 * plainer promise than a paragraph asking the model not to search.
 */

export interface DelegateOutcome {
  /** The conversation the other agent is now having. */
  sessionId: string;
  /** What to tell the model, which is not what to tell the person. */
  text: string;
  /** Why it could not be handed over, when it could not. */
  refused?: string;
}

export interface AssistantToolContext {
  home: () => AutomationHomeView;
  timezone: () => string;
  /** Current state, for the one device that turns out to matter. */
  stateOf: (deviceId: string, endpointId: number) => EndpointState | undefined;
  /**
   * Work a device. Resolves when the hub has taken the command, which is not
   * the same as the device having done it — see the `commandFailed` frame.
   */
  control: (deviceId: string, endpointId: number, command: HubCommand) => Promise<void>;
  /** Press a rule somebody could press, or switch a mode the other way. */
  runAutomation: (id: string) => Promise<boolean>;
  /** Hand a whole job to another agent. */
  delegate: (agent: string, brief: string, fresh?: boolean) => Promise<DelegateOutcome>;
  /** The agents that can be handed a job, for the tool's own description. */
  delegates: readonly { key: string; title: string; description: string }[];
  /**
   * Cards in the conversation, for an app that draws them (`CHAT_DRAWS`).
   * Absent everywhere else, and then the tools and the prompt are what they
   * were before there were any.
   */
  cards?: AssistantCards | undefined;
}

export interface AssistantCards {
  kit: PanelKit;
  history: HistoryReader;
  /** Keep a card for this conversation: a new one, or a new version of one it showed. */
  show: (panelId: string | null, card: { title: string; html: string; height?: number | undefined }) => Promise<PanelPut>;
}

export interface AssistantToolResult extends AutomationToolResult {
  /** The card a call showed, or `null` where it was writing one and showed nothing. */
  kept?: KeptPanel | null;
}

/**
 * How many commands one reply may send to any one device.
 *
 * **Per device, never per reply.** It was eight commands per reply, as a guard
 * against a model reading "turn everything off" as the whole house when the
 * kitchen was meant — and it cut short every real request bigger than that:
 * "turn off all the lights" in a flat with fifteen bulbs switched off eight
 * and asked permission for the rest, so a whole-home request could not be made
 * in one message at all. The model reads the whole home and the whole sentence,
 * and it can be asked for everything at once.
 *
 * What one reply should not do is work the same device over and over — that is
 * a loop, not a request, and it is all this bounds: switched on, dimmed, given
 * a colour and corrected once is four, and six leaves room.
 */
export const ASSISTANT_MAX_COMMANDS_PER_DEVICE = 6;

// ── Schemas ──────────────────────────────────────────────────────────────────

const controlDeviceInput = z
  .object({
    deviceId: z.string(),
    /** Which endpoint, for a device that has more than one. Defaults to the
     *  first, which is what a single-gang anything has. */
    endpointId: z.number().int().min(0).optional(),
    command: commandSchema,
  })
  .strict();

const runAutomationInput = z.object({ automationId: z.string() }).strict();

const delegateInput = z
  .object({
    agent: z.string().min(1).max(60),
    /**
     * The whole task, in one self-contained message.
     *
     * **This is the interface between the two agents**, and it is prose rather
     * than a structure on purpose: the other agent is a conversation, and what
     * it needs is what a person would have typed into it. It is also the only
     * thing that crosses, which is what keeps this agent's context free of the
     * other one's tool calls.
     */
    brief: z.string().min(1).max(1_500),
    /**
     * This job has nothing to do with the last one handed to that agent.
     *
     * **Absent means carry on**, which is the safer default of the two: an
     * agent given a follow-up in a conversation it has never seen has no idea
     * what "it" refers to, where an agent carrying a little history it does
     * not need is merely carrying it. Optional, so the ordinary case costs the
     * model nothing to get right.
     */
    fresh: z.boolean().optional(),
  })
  .strict();

// `html` last: the arguments are watched as they are written, in this order.
const showPanelInput = z
  .object({
    panelId: z.string().max(40).optional().describe('A card you have shown already, to change it or put it right. Leave it out for a new one'),
    title: z.string().min(1).max(60).describe('Two or three words over the card, in their language'),
    height: z.number().int().min(60).max(1200).optional().describe('A guess at how tall it is. It takes the height it needs'),
    html: z.string().min(1).max(60_000).describe('The card’s markup'),
  })
  .strict();
const readHistoryInput = z.object({ deviceId: z.string(), signal: z.string().max(40), hours: z.number().min(1).max(168) }).strict();

function json(schema: z.ZodType): Record<string, unknown> {
  const generated = z.toJSONSchema(schema, { target: 'draft-7' }) as Record<string, unknown>;
  delete generated.$schema;
  return generated;
}

// ── The tools ────────────────────────────────────────────────────────────────

/** The step each tool shows, in the words a person reads. */
const ASSISTANT_TOOL_STEPS: Readonly<Record<string, { summary: string; kind: string }>> = {
  control_device: { summary: 'Working a device', kind: 'writing' },
  run_automation: { summary: 'Running one of your scenes', kind: 'writing' },
  list_automations: { summary: 'Looking at what your home does by itself', kind: 'reading' },
  delegate: { summary: 'Handing this to another agent', kind: 'writing' },
  show_panel: { summary: 'Drew a card', kind: 'writing' },
  read_history: { summary: 'Read a device’s history', kind: 'reading' },
};

export function assistantToolStep(name: string): { summary: string; kind: string } {
  return ASSISTANT_TOOL_STEPS[name] ?? toolStep(name);
}

export function assistantTools(
  delegates: readonly { key: string; title: string; description: string }[],
  /** The kit its cards are made of, where the app draws them. */
  kit?: PanelKit | undefined,
): (AutomationToolDefinition & { streams?: boolean })[] {
  return [
    ...(kit === undefined ? [] : cardTools(kit)),
    {
      name: 'list_devices',
      description:
        'Every device in the home, optionally narrowed to a room or to devices with a given ' +
        'capability. The first message already carries this list; call it again to filter, or ' +
        'after something has changed.',
      schema: () =>
        json(z.object({ roomId: z.string().optional(), capability: z.string().optional() }).strict()),
    },
    {
      name: 'get_device',
      description:
        'One device in full: its endpoints, what each can do, what it is reporting right now, ' +
        'and any settings it exposes. Use it before working a device whose exact endpoint or ' +
        'current value matters.',
      schema: () => json(z.object({ deviceId: z.string() }).strict()),
    },
    {
      name: 'list_rooms_zones',
      description: 'The rooms and zones of this home, with their ids.',
      schema: () => ({ type: 'object', additionalProperties: false, properties: {} }),
    },
    {
      name: 'list_automations',
      description:
        'What this home does by itself: every rule, whether it is switched on, and which ones ' +
        'are pressable (a button or a mode) as against watching for something.',
      schema: () => ({ type: 'object', additionalProperties: false, properties: {} }),
    },
    {
      name: 'get_automation',
      description: 'The full document of one rule this home has.',
      schema: () => json(z.object({ automationId: z.string() }).strict()),
    },
    {
      name: 'control_device',
      description:
        'Work one device — switch it, dim it, set a colour, move a blind, lock a lock. This ' +
        'really does it; there is no preview and nothing to confirm afterwards. Send one call ' +
        'per device — for several devices, all of them in the same response — and check the ' +
        'device has the capability first if you are not sure. Units ' +
        'are exact: levels are 1–254 and never percentages, temperatures are hundredths of a ' +
        'degree, a covering percent is hundredths of a percent with 0 fully open.',
      schema: () => json(controlDeviceInput),
    },
    {
      name: 'run_automation',
      description:
        'Press a rule the person could press — a button, or a mode switched the other way. ' +
        'Only for rules `list_automations` gives a shape of `button` or `toggle`; a `watching` ' +
        'rule has nothing to press and is left alone.',
      schema: () => json(runAutomationInput),
    },
    {
      name: 'ask_user',
      description:
        'Ask the person one question and wait for their answer. Offer two to four concrete ' +
        'options whenever you can — they will tap one. Use this when two readings of what they ' +
        'asked would lead to different actions, not for details you can decide well yourself.',
      schema: () => json(askUserInput),
    },
    {
      name: 'delegate',
      description:
        'Hand a whole job to the agent that does it, and carry on. You do not wait for it and ' +
        'you never see its working — the person watches it happen and answers it directly. ' +
        'Write `brief` as one self-contained message in their own language, carrying everything ' +
        'that agent needs and nothing about this conversation. If you have handed that agent ' +
        'something in this conversation already, calling it again continues that same ' +
        'conversation, so it still has what it learned — write the brief as the next thing to ' +
        'say to it, not as a job description starting from nothing. Set `fresh: true` only when ' +
        'the new job has nothing to do with the last one. Agents:\n' +
        delegates.map((entry) => `- ${entry.key}: ${entry.description}`).join('\n'),
      schema: () => json(delegateInput),
    },
  ];
}

/** What an app that draws panels gives the assistant beside its other tools. */
function cardTools(kit: PanelKit): (AutomationToolDefinition & { streams?: boolean })[] {
  return [
    {
      name: 'show_panel',
      description:
        'Show a small live card in this conversation: a chart, a few readings side by side, a device to work from here. It reads the ' +
        'home by itself and keeps itself current. `html` is markup made of these elements, and nothing else is needed — no page, no ' +
        'styles, no colours:\n' +
        kitInBrief(kit) +
        '\nEvery element with a signal names its device: device="<id>". Units are the ones people use: level and position in per cent, ' +
        'temperatures in degrees, warmth in kelvin. For example:\n' +
        '<gh-chart device="ID" signal="temperature" range="12h" label="Bedroom"></gh-chart>\n' +
        '<gh-row><gh-stat device="ID" signal="temperature" trend="1h"></gh-stat><gh-stat device="ID" signal="humidity"></gh-stat></gh-row>',
      schema: () => json(showPanelInput),
      streams: true,
    },
    {
      name: 'read_history',
      description:
        'What a reading did over the last hours, up to a week, as a couple of dozen figures. This is how you know what happened ' +
        'before now — how warm the night was, when the machine ran — and what a chart you show will say. Signals the hub records: ' +
        Object.entries(kit.signals)
          .filter(([, signal]) => signal.history !== undefined)
          .map(([name]) => name)
          .join(', ') +
        '.',
      schema: () => json(readHistoryInput),
    },
  ];
}

// ── Running them ─────────────────────────────────────────────────────────────

/**
 * Whether a device runs on a battery — the one kind a command can wait on,
 * queued by the protocol until the device next wakes. Asked of what the device
 * declares or reports on any endpoint, never guessed from its kind: a battery
 * capability, or a battery reading.
 */
function runsOnBattery(
  device: AutomationHomeView['devices'][number],
  stateOf: AssistantToolContext['stateOf'],
): boolean {
  return device.endpoints.some(
    (endpoint) =>
      endpoint.capabilities.includes('battery') ||
      stateOf(device.id, endpoint.endpointId)?.battery !== undefined,
  );
}

/**
 * Answer a tool call.
 *
 * Never throws, for the reason `runAutomationTool` never does: a tool that
 * failed is a `tool_result` the model can read and work around, and an
 * exception here would end a conversation somebody is sitting in front of.
 * `ask_user` and `delegate` are not handled — the loop intercepts them, and
 * reaching here with one means the loop has a hole.
 */
export async function runAssistantTool(
  name: string,
  rawInput: unknown,
  context: AssistantToolContext,
  budget: { perDevice: Map<string, number> },
): Promise<AssistantToolResult> {
  try {
    switch (name) {
      case 'list_devices':
      case 'get_device':
      case 'list_rooms_zones':
      case 'get_automation':
        // The automations agent's own handlers, called rather than copied.
        return runAutomationTool(name, rawInput, {
          home: context.home,
          timezone: context.timezone,
          stateOf: context.stateOf,
        });

      case 'list_automations': {
        const rules = context.home().automations;
        return {
          detail: `${rules.length} ${rules.length === 1 ? 'rule' : 'rules'}`,
          text: JSON.stringify(
            rules.map((rule) => ({
              id: rule.id,
              name: rule.name,
              enabled: rule.enabled,
              // The hub's own word for what kind of thing it is — `button`,
              // `toggle` or `watching` — which is the same one the apps draw
              // the difference from, rather than a second vocabulary here.
              shape: automationShape(rule.document),
            })),
          ),
        };
      }

      case 'control_device': {
        const parsed = controlDeviceInput.safeParse(rawInput);
        if (!parsed.success) {
          return {
            isError: true,
            text: `That command could not be sent: ${parsed.error.issues
              .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
              .join('; ')}`,
          };
        }
        const device = context.home().devices.find((entry) => entry.id === parsed.data.deviceId);
        if (!device) {
          return { isError: true, text: 'There is no device with that id in this home.' };
        }
        const sent = budget.perDevice.get(device.id) ?? 0;
        if (sent >= ASSISTANT_MAX_COMMANDS_PER_DEVICE) {
          return {
            isError: true,
            text:
              `${device.name} has already been sent ${sent} commands in this reply. The ones sent ` +
              'have gone; tell them what you did, and ask before doing more to it.',
          };
        }
        const endpointId = parsed.data.endpointId ?? device.endpoints[0]?.endpointId ?? 1;
        try {
          await context.control(device.id, endpointId, parsed.data.command as HubCommand);
        } catch (error) {
          return { isError: true, text: `The hub refused that: ${(error as Error).message}` };
        }
        budget.perDevice.set(device.id, sent + 1);
        return {
          detail: `${device.name}: ${parsed.data.command.type}`,
          // **The wait is said only of a device that has one.** On every
          // command it was passed on about whatever had just switched — "a
          // mains outlet, not a battery device" after a plug came on — and the
          // system prompt already says what a sleeping device means.
          text: runsOnBattery(device, context.stateOf)
            ? 'Sent. It runs on a battery, so it may not act on this until it next wakes.'
            : 'Sent.',
        };
      }

      case 'run_automation': {
        const parsed = runAutomationInput.safeParse(rawInput);
        if (!parsed.success) {
          return { isError: true, text: 'That needs the id of a rule in this home.' };
        }
        const rule = context
          .home()
          .automations.find((entry) => entry.id === parsed.data.automationId);
        if (!rule) return { isError: true, text: 'There is no rule with that id in this home.' };
        const ran = await context.runAutomation(rule.id);
        if (!ran) {
          return {
            isError: true,
            text: 'That rule is not one that can be pressed, or is switched off.',
          };
        }
        return { detail: rule.name, text: `Ran "${rule.name}".` };
      }

      case 'show_panel': {
        if (context.cards === undefined) break;
        const parsed = showPanelInput.safeParse(rawInput);
        if (!parsed.success) {
          return {
            isError: true,
            text: `That card was not shaped right: ${parsed.error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`).join('; ')}`,
            kept: null,
          };
        }
        const { panelId, ...card } = parsed.data;
        const put = await context.cards.show(panelId ?? null, card);
        const errors = put.problems.filter((problem) => problem.level === 'error');
        return {
          detail: put.panel.title,
          text:
            errors.length === 0
              ? `They can see it (panelId ${put.panel.id}). Now say the answer in words.`
              : `They can see it (panelId ${put.panel.id}), and part of it will not work. Show it again with that panelId, put right:\n` +
                errors.map((problem) => `- ${problem.where}: ${problem.message}`).join('\n'),
          kept: {
            place: CHAT_PLACE,
            panelId: put.panel.id,
            version: put.version,
            title: put.panel.title,
            height: put.panel.height,
            problems: errors.length,
            words: inWords(card.html, 280),
            ...(put.panel.uses !== undefined ? { uses: put.panel.uses } : {}),
          },
        };
      }

      case 'read_history': {
        if (context.cards === undefined) break;
        const input = readHistoryInput.parse(rawInput);
        const device = context.home().devices.find((entry) => entry.id === input.deviceId);
        if (!device) return { isError: true, text: 'There is no device with that id in this home.' };
        return {
          detail: `${device.name}: ${input.signal}, ${String(input.hours)} h`,
          ...(await historyDigest({
            history: context.cards.history,
            kit: context.cards.kit,
            timezone: context.timezone(),
            ...input,
          })),
        };
      }
    }
    return { isError: true, text: `There is no tool called ${name}.` };
  } catch (error) {
    return {
      isError: true,
      text: `That step failed: ${(error as Error).message}`,
      ...(name === 'show_panel' ? { kept: null } : {}),
    };
  }
}

export { delegateInput };
