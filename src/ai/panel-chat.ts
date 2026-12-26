import { and, asc, eq } from 'drizzle-orm';
import type { AutomationEngine } from '../automations/engine.js';
import type { ActivityService } from '../core/activity.js';
import type { AiRunKind } from '../core/ai-runs.js';
import type { AiProvider } from '../core/settings.js';
import { automationChatMessages } from '../db/schema.js';
import { panelActivity } from '../panels/activity.js';
import { homeContext, sceneNames, type HomeSource } from '../panels/home.js';
import { describeSignals } from '../panels/signals.js';
import { HOME_PLACE, type PanelService } from '../panels/store.js';
import {
  ChatRuntime,
  type AgentConversation,
  type AgentSurface,
  type ChatMessageWire,
  type ChatReply,
  type ChatRuntimeOptions,
  type ChatTurnRequest,
} from './chat/chat-runtime.js';
import type { HistoryReader } from './history-digest.js';
import type { PanelTurn } from './panel-agent.js';
import type { PanelToolContext } from './panel-tools.js';

/**
 * The conversation in which a panel gets made (`docs/panels.md`).
 *
 * Everything about having a conversation is `ChatRuntime`'s, the cards for what
 * was made included. What is here is this agent's own: what it was opened
 * about, what its tools can reach, and what the home's history says when it
 * puts something on a page.
 *
 * **It is opened about a place, and sometimes about a panel there** — the
 * device whose page somebody pressed *Make a panel* on, or the panel whose menu
 * they pressed *Change* in — which is the `topic`: `<place>` or
 * `<place>/<panelId>`.
 */
export interface PanelChatOptions extends ChatRuntimeOptions {
  panels: PanelService;
  registry: HomeSource;
  engine: AutomationEngine;
  history: HistoryReader;
  activity: ActivityService;
  /** Overridden in tests, so the suite never reaches a provider. */
  createConversation?: (input: {
    provider: AiProvider;
    modelId: string;
    secret: string;
    systemPrompt: string;
    taskPrompt: string;
    tools: PanelToolContext;
  }) => AgentConversation<PanelTurn>;
}

export class PanelChat extends ChatRuntime<PanelTurn> {
  protected readonly surface: AgentSurface = 'panels';
  protected readonly eventName = 'panelChat' as const;
  protected readonly runKind: AiRunKind = 'panel';
  protected readonly runAdapter = 'panels';

  constructor(private readonly options: PanelChatOptions) {
    super(options);
  }

  protected override standsIn(): boolean {
    return this.options.createConversation !== undefined;
  }

  /** Start one, about a place and perhaps a panel there. */
  override async start(input: {
    memberId: string;
    message: string;
    place?: string | undefined;
    panelId?: string | undefined;
    turn?: ChatTurnRequest | undefined;
  }): Promise<ChatReply> {
    const topic = input.place === undefined ? undefined : input.panelId === undefined ? input.place : `${input.place}/${input.panelId}`;
    return super.start({
      memberId: input.memberId,
      message: input.message,
      ...(topic !== undefined ? { topic } : {}),
      ...(input.turn !== undefined ? { turn: input.turn } : {}),
    });
  }

  /** The assistant conversation that handed this one over, when one did — see `AutomationChat.handedFrom`. */
  async handedFrom(sessionId: string): Promise<string | undefined> {
    return (await this.handedOver()).get(sessionId);
  }

  protected override async handedOver(): Promise<Map<string, string>> {
    const rows = await this.options.db
      .select({ sessionId: automationChatMessages.sessionId, data: automationChatMessages.data })
      .from(automationChatMessages)
      .where(and(eq(automationChatMessages.role, 'handoff'), eq(automationChatMessages.surface, 'assistant')))
      .orderBy(asc(automationChatMessages.at));
    const parents = new Map<string, string>();
    for (const row of rows) {
      const child = (row.data as { sessionId?: unknown } | null)?.sessionId;
      if (typeof child === 'string') parents.set(child, row.sessionId);
    }
    return parents;
  }

  /** What a revived conversation was about: the panel it last made, which is the one it goes on changing. */
  protected override topicFromRows(rows: ChatMessageWire[]): string | undefined {
    const data = rows.findLast((row) => row.role === 'panel')?.data as { place?: string; panelId?: string } | undefined;
    return data?.place === undefined || data.panelId === undefined ? undefined : `${data.place}/${data.panelId}`;
  }

  /** This agent has no arm of its own: what it made is written down as it is kept. */
  protected async recordAgentTurn(): Promise<ChatMessageWire[]> {
    return [];
  }

  protected async openConversation(input: {
    memberId: string;
    topic: string | undefined;
    sessionId: string;
    model?: string | undefined;
  }): Promise<AgentConversation<PanelTurn>> {
    const { provider, modelId, secret } = await this.whoAnswers(input.model);
    const tools = await this.toolContext(input.memberId, modelId);
    const [{ panelSystemPrompt, panelTaskPrompt }, { describeDevice, describePanels }] = await Promise.all([
      import('./panel-prompts.js'),
      import('./panel-tools.js'),
    ]);
    const [place, panelId] = input.topic?.split('/') ?? [];
    const systemPrompt = panelSystemPrompt(tools.kit);
    const taskPrompt = panelTaskPrompt({
      home: tools.home(),
      timezone: tools.timezone(),
      scenes: sceneNames(this.options.engine),
      homePanels: describePanels(tools.panels, HOME_PLACE),
      about: place === undefined ? null : { place, device: place === HOME_PLACE ? null : describeDevice(tools, place), panel: panelId ?? null },
    });
    // The test seam, after every configuration check: it stands in for the
    // network, never for the rules.
    if (this.options.createConversation) {
      return this.options.createConversation({ provider, modelId, secret, systemPrompt, taskPrompt, tools });
    }
    const { createPanelConversation } = await import('./panel-agent.js');
    return createPanelConversation({ auth: { secret }, provider, modelId, systemPrompt, taskPrompt, tools, log: this.options.log });
  }

  private async toolContext(memberId: string, modelId: string): Promise<PanelToolContext> {
    const { panels, registry, engine, settings, history, activity } = this.options;
    const kit = panels.kits.current;
    const name = (await this.memberName(memberId)) ?? null;
    const reads = homeContext(kit, registry, engine);
    const author = { id: memberId, name, madeBy: 'chat', model: modelId };
    return {
      home: () => engine.homeView(),
      timezone: () => settings.timezone,
      stateOf: (deviceId, endpointId) => engine.stateFor(deviceId, endpointId),
      kit,
      panels,
      signals: (deviceId) => {
        const device = registry.listDevices().find((entry) => entry.id === deviceId);
        return device ? describeSignals(kit, device) : null;
      },
      reads,
      history,
      author,
      publish: async (place, panelId, version) => {
        const panel = version === undefined ? await panels.publish(place, panelId) : await panels.restore(place, panelId, version, author);
        if (panel) {
          const device = registry.listDevices().find((entry) => entry.id === place);
          await activity.record(
            panelActivity({
              did: version === undefined ? 'shown' : 'restored',
              who: { name: name ?? 'Somebody', memberId },
              device: device ? { id: device.id, name: device.name } : null,
              panelId,
              title: panel.title,
              version: panel.version,
              ...(version !== undefined ? { from: version } : {}),
            }),
          );
        }
        return panel;
      },
    };
  }
}
