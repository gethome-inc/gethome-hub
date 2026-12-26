import type { AiProvider } from '../core/settings.js';
import type { Logger } from '../logging.js';
import type { AgentAuth } from './agent-core.js';
import { askUserInput, type AskUser } from './automation-tools.js';
import { NOT_ASKED, QuestionGate, ROUND_STEP, TurnAbort, notDone, type ChatToolResult } from './chat/agent-loop.js';
import { AGENT_EFFORT, type AgentConversation, type ChatTurnContext, type Halted } from './chat/chat-runtime.js';
import { createChatTransport } from './chat/transport.js';
import { budgetScale, isSupportedModel, supportedModelIds } from './models.js';
import { PANEL_MAX_PER_TURN, panelToolStep, panelTools, runPanelTool, writesPanel, type PanelToolContext } from './panel-tools.js';

/**
 * The panels agent's loop.
 *
 * The assistant's shape rather than the automations agent's: writing a panel
 * does not end the turn. The write is answered by the checker, the model puts
 * right what it found, and the turn ends when it has something to say — so the
 * cards are written down by the runtime from what was kept (`onPanel`), however
 * the turn ends: with a question, out of rounds, stopped, or with the vendor
 * gone. A draft the person watched being drawn is never one the transcript has
 * not heard of.
 *
 * **The limits are this agent's own, and wider than the others'.** Drawing a
 * thing nobody has drawn is a few thousand words of markup, then a round or two
 * of putting it right: the automations agent's three minutes and the
 * assistant's ten rounds both stop a good panel half made. Eight minutes is a
 * bound on something stuck, not a wait anybody has — the panel is on the screen
 * from its first lines.
 */

/** Provider rounds one message may cost: look, write, and put right, several times over. */
export const PANEL_MAX_TURNS = 16;
/** What one conversation may spend, in Opus 5's dollars (`budgetScale`). A panel is a few cents; a long evening of changes is a dollar. */
export const PANEL_MAX_BUDGET_USD = 2;
/** One turn's wall clock. */
export const PANEL_TIMEOUT_MS = 8 * 60_000;

/** The runtime's own three arms and nothing more: what was made is reported as it is kept. */
export type PanelTurn =
  | { kind: 'question'; question: AskUser }
  | { kind: 'said'; text: string; halted?: Halted }
  | { kind: 'stopped'; reason: string; refused?: true };

export interface PanelAgentOptions {
  auth: AgentAuth;
  provider: AiProvider;
  modelId: string;
  systemPrompt: string;
  /** The first user message: this home, and what they are looking at. */
  taskPrompt: string;
  tools: PanelToolContext;
  log: Logger;
}

export async function createPanelConversation(options: PanelAgentOptions): Promise<AgentConversation<PanelTurn>> {
  const { auth, provider, modelId, systemPrompt, taskPrompt, tools, log } = options;
  if (!isSupportedModel(modelId, provider)) {
    throw new Error(`model "${modelId}" cannot run the panels agent (supported: ${supportedModelIds(provider).join(', ')})`);
  }
  const transport = await createChatTransport(provider, {
    secret: auth.secret,
    modelId,
    systemPrompt,
    tools: panelTools(tools.kit),
    label: 'the panels agent',
    timeoutMs: PANEL_TIMEOUT_MS,
    effort: AGENT_EFFORT,
    log,
  });
  const gate = new QuestionGate(transport);
  const budgetUsd = PANEL_MAX_BUDGET_USD * budgetScale(modelId);
  let opened = false;

  async function pump(context: ChatTurnContext | undefined): Promise<PanelTurn> {
    const abort = new TurnAbort(context?.signal, PANEL_TIMEOUT_MS);
    /** The panels this turn has kept a version of. */
    const made = new Set<string>();
    const halted = (text: string): PanelTurn => ({ kind: 'said', text, halted: { acted: made.size > 0 } });
    try {
      for (let turn = 1; turn <= PANEL_MAX_TURNS; turn += 1) {
        if (abort.halted) return halted('');
        context?.onStep?.(ROUND_STEP, 'thinking');
        if (transport.costUsd() >= budgetUsd) {
          return { kind: 'stopped', reason: 'This conversation has reached its cost limit. Start a new one to carry on.' };
        }

        const round = await transport.round(context, abort.signal);
        if (round.stop === 'halted') return halted(round.said);
        if (round.stop === 'refusal') {
          return { kind: 'stopped', reason: round.refusal ?? 'The model declined to answer that.', refused: true };
        }
        const { said, calls } = round;
        if (calls.length === 0 && round.stop === 'pause') continue;
        if (calls.length === 0) return { kind: 'said', text: said || 'Ready when you are.' };

        const results: ChatToolResult[] = [];
        let question: AskUser | null = null;
        for (const call of calls) {
          if (abort.halted) {
            results.push(notDone(call.id));
            continue;
          }
          if (call.name === 'ask_user') {
            const parsed = askUserInput.safeParse(call.input);
            if (!parsed.success || gate.isOpen) {
              results.push({
                id: call.id,
                text: parsed.success
                  ? 'Only one question can be outstanding at a time. Ask this one after the first is answered.'
                  : `That question could not be asked: ${parsed.error.issues.map((issue) => issue.message).join('; ')}`,
                isError: true,
              });
              continue;
            }
            gate.open(call.id);
            context?.onStep?.(panelToolStep('ask_user').summary, 'asking', parsed.data.question);
            question = parsed.data;
            continue;
          }

          const result =
            writesPanel(call.name) && made.size >= PANEL_MAX_PER_TURN && !alreadyMade(made, call.input)
              ? {
                  text: `That is more than ${String(PANEL_MAX_PER_TURN)} panels in one reply. Tell them about the ones you have made, and offer the rest.`,
                  isError: true,
                  kept: null,
                }
              : await runPanelTool(call.name, call.input, tools);
          const step = panelToolStep(call.name);
          const did = !result.isError && (writesPanel(call.name) || call.name === 'publish_panel');
          context?.onStep?.(step.summary, step.kind, result.isError ? undefined : result.detail, did);
          if (result.kept !== undefined) context?.onPanel?.(call.id, result.kept);
          if (result.kept) made.add(`${result.kept.place}/${result.kept.panelId}`);
          results.push({ id: call.id, text: result.text, ...(result.isError ? { isError: true } : {}) });
        }

        if (abort.halted) {
          gate.retract(results, NOT_ASKED);
          transport.pushToolResults(results);
          return halted('');
        }
        if (question !== null) {
          // The other results go back with the answer: one message, every call
          // in the response accounted for (`QuestionGate`).
          gate.stash(results);
          return { kind: 'question', question };
        }
        transport.pushToolResults(results);
      }
      return {
        kind: 'stopped',
        reason: `The agent used all ${String(PANEL_MAX_TURNS)} steps${made.size > 0 ? '. What it drew is above' : ' without finishing'}. Say what to do next, in smaller pieces.`,
      };
    } finally {
      abort.dispose();
    }
  }

  const conversation: AgentConversation<PanelTurn> = {
    provider,
    modelId,
    effort: AGENT_EFFORT,
    async send(text, context) {
      if (gate.isOpen) return conversation.answer(text, context);
      gate.settleDangling();
      transport.pushUser(opened ? text : `${taskPrompt}\n\n${text}`.trim(), context?.images);
      opened = true;
      log.debug({ model: modelId, provider }, 'panels agent: user message');
      return pump(context);
    },
    async answer(text, context) {
      if (!gate.isOpen) return conversation.send(text, context);
      gate.answer(text, context?.images);
      return pump(context);
    },
    awaitingAnswer: () => gate.isOpen,
    costUsd: () => transport.costUsd(),
  };
  return conversation;
}

/** Whether a call writes a panel this turn has already kept, which is not another. */
function alreadyMade(made: ReadonlySet<string>, input: unknown): boolean {
  const { place, panelId } = (input ?? {}) as { place?: unknown; panelId?: unknown };
  return typeof place === 'string' && typeof panelId === 'string' && made.has(`${place}/${panelId}`);
}
