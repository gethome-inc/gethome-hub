import { eq } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { settings } from '../db/schema.js';
import { decryptSecret, encryptSecret, type EncryptedValue } from './crypto.js';
// A real edge into the AI module, and deliberately the only one: `models.ts`
// imports `AiProvider` back with `import type`, which is erased, so there is
// no runtime cycle. It is worth it to make `getAiSettings` answer with the
// model that will *run* rather than the column — the mapper's one expensive
// bug was exactly that gap between the two.
import {
  AGENT_EFFORT,
  effectiveAgentModel,
  knownEffort,
  type ChatEffort,
  type UsableProviders,
} from '../ai/models.js';

/**
 * The providers the hub can hold a credential for.
 *
 * Two, and they do different jobs: Anthropic recognises unknown Zigbee devices
 * (`src/ai/`), OpenAI draws device portraits (`src/portraits/`) and can also
 * recognise devices. A home may configure either, both, or neither — which is
 * why every provider-shaped answer below is per provider rather than one
 * `hasKey` boolean with a `provider` beside it.
 */
export type AiProvider = 'anthropic' | 'openai';

export const AI_PROVIDERS = ['anthropic', 'openai'] as const satisfies readonly AiProvider[];

/**
 * Legacy value of the removed `ai_auth_type` setting. Hubs configured before
 * the mapping agent moved to the Messages API may still hold a Claude
 * subscription token, which that API cannot authenticate with — it is read
 * only so the hub can say so instead of failing with a bare 401.
 */
const LEGACY_OAUTH_AUTH_TYPE = 'oauth_token';

/** Where each provider's credential and model live in the settings table. */
const SLOTS: Record<AiProvider, { key: string; model: string }> = {
  // Unchanged on purpose. `install.sh` rolls back to the previous release when
  // a build fails its health check, and that build reads exactly these two.
  anthropic: { key: 'ai_key_encrypted', model: 'ai_model' },
  openai: { key: 'ai_openai_key_encrypted', model: 'ai_openai_model' },
};

export interface AiProviderSettings {
  /** Whether a key is configured — the secret itself is never exposed. */
  hasKey: boolean;
  /** The model this provider runs the mapping agent on; null means the default. */
  model: string | null;
}

/**
 * Which model one agent runs on.
 *
 * One shape for both, and a column each — the assistant and the automations
 * agent are offered the same list (`AGENT_MODELS`) and choose independently,
 * because "answer questions about the house" and "write the rules it runs by
 * itself" are different jobs somebody may want to spend differently on.
 */
export interface AiAgentSettings {
  /**
   * The model the agent runs on, as it will actually run — never the stored
   * column. Null is not a state here: `effectiveAgentModel` has already
   * turned an absent or retired choice into the default.
   *
   * Empty only when neither provider can authenticate, which the caller has
   * already refused on (`hasKey`); `provider` is null in exactly that case.
   */
  model: string;
  /**
   * Whose key answers, derived from the model rather than stored beside it.
   *
   * Ids do not collide across vendors, so one column says both things and the
   * two can never disagree — `agentProviderOf`'s whole argument. Null means no
   * provider this hub holds a usable key for, which is the `ai_not_configured`
   * case and not a setting anybody chose.
   */
  provider: AiProvider | null;
  /**
   * Whether the vendor is a decision somebody can make: both vendors are ones
   * an agent can authenticate as right now.
   *
   * **Narrower than `mappingChoosable`, on purpose.** That one counts stored
   * keys, and a stored Claude *subscription token* is a key — the mapper's
   * picker has always been offered over one — but it is not a credential any
   * conversation can use, so an agent's vendor picker counted on it offered a
   * switch whose only outcome was `automation_needs_anthropic`. Same inputs as
   * the resolution itself (`UsableProviders`), so the picker and what runs can
   * never disagree about which vendors are real.
   */
  choosable: boolean;
  /**
   * How hard this agent works on a typed round nobody chose an effort for —
   * the home's own word, or `AGENT_EFFORT` where it has none.
   *
   * **A default, not a ceiling.** A message may still name its own effort for
   * its round, and a spoken round still answers at `low`: the voice is a
   * person standing in a room, whatever the home said about typing. What this
   * replaces is the constant every typed round ran at, so a home that never
   * sets it runs exactly as it always did.
   */
  effort: ChatEffort;
}

/** The agents that keep a model and an effort of their own. */
export type AiAgent = 'assistant' | 'automations' | 'panels';

/** Where each agent's effort is stored. Absent means `AGENT_EFFORT`. */
const EFFORT_KEYS: Record<AiAgent, string> = {
  assistant: 'ai_assistant_effort',
  automations: 'ai_automations_effort',
  panels: 'ai_panels_effort',
};

export interface AiSettings {
  /**
   * Which provider would recognise a device right now, or null when neither
   * has a key. Kept as a flat field because it is the shape the API has always
   * answered with.
   */
  provider: AiProvider | null;
  /** The Anthropic model, flat, for the same reason. */
  model: string | null;
  /**
   * Whether the mapping agent has *any* usable credential. `lazy.ts` and the
   * API's `ai_not_configured` check read this, and both mean "can the agent
   * run at all" rather than "is Anthropic configured".
   */
  hasKey: boolean;
  /**
   * The owner's switch, deliberately separate from whether a key is stored.
   *
   * Turning AI adaptation off used to mean deleting the credential, which is
   * not the same request: "stop spending my money on this for now" and "forget
   * my API key" have different costs to undo. Absent means on, so a hub
   * configured before this existed keeps behaving exactly as it did.
   *
   * **It is device recognition's switch and nothing else's** — the automatic
   * mapper, `remap` and `repair`. The assistant, the automations agent and the
   * voice do not read it: they did for a while, which meant a home that turned
   * recognition off to save money found it could no longer talk to itself,
   * under a switch both apps had always labelled as recognition's. Portraits
   * are asked for by hand, one press at a time, and were never gated on it.
   * The settings answer repeats it as `mapping.enabled`, whose presence is how
   * an app tells this hub from one that still paused the agents with it.
   */
  enabled: boolean;
  /**
   * Whether each request/response round is kept, and **off unless somebody
   * asked**.
   *
   * The run log is a summary by design, because model prose on an SD card is
   * the write amplification the rest of this store avoids. This is the switch
   * that suspends that rule while something is being worked out — a refusal
   * that is really about the request, a model that answers differently than
   * expected — and it is a *setting* rather than a build flag because the
   * person who needs it is looking at a hub they cannot rebuild. Absent means
   * off, so nothing starts recording on an upgrade.
   */
  recordExchanges: boolean;
  /**
   * The stored Anthropic secret is a Claude subscription token from before the
   * move to the Messages API and can no longer be used. The owner has to save
   * an API key; until they do, mapping runs are skipped and
   * `status.lastError` says why.
   */
  legacySubscriptionToken: boolean;
  anthropic: AiProviderSettings;
  openai: AiProviderSettings;
  /** What the assistant runs on. Its own choice, not the mapper's. */
  assistant: AiAgentSettings;
  /** What writes the home's rules. Its own choice, not the assistant's. */
  automations: AiAgentSettings;
  /** What makes the home's panels. */
  panels: AiAgentSettings;
  /**
   * True when both keys are stored, so which provider recognises devices is a
   * choice somebody has to make rather than one the hub can derive. An app
   * shows the picker on this and never on a key count of its own.
   */
  mappingChoosable: boolean;
}

/** Observable AI health, safe to return over the API (never contains secrets). */
export interface AiStatus {
  lastError?: {
    kind: string;
    message: string;
    at: string;
    resetAt?: string;
  };
  lastRun?: {
    at: string;
    ok: boolean;
    costUsd?: number;
    model?: string;
  };
}

/**
 * Key-value settings with encrypted secrets. An AI secret (an API key) is
 * stored AES-256-GCM-encrypted with the hub secret and only ever decrypted
 * in-process to run the mapping agent or draw a portrait.
 */
/**
 * Where the home's timezone is stored, and why it is a setting rather than a
 * fact read from the machine.
 *
 * A schedule says "at ten in the evening" and means the evening of the house
 * the hub is standing in. `Intl` gives the operating system's answer, which is
 * right for a Pi somebody set up at home and wrong for one imaged on a laptop
 * in another country or left on UTC by a headless install — and the person who
 * notices is the one whose heating came on at three in the morning. So the
 * system's answer **seeds** it and the database owns it afterwards, which is
 * the same split `HUB_NAME` has with the home's name.
 */
const TIMEZONE_KEY = 'home_timezone';

function systemTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

export class SettingsService {
  /**
   * Held in memory, for the reason `HomeService` holds the home's name: the
   * automation engine asks for this on every scheduler tick and inside every
   * time condition, and neither may become a database read.
   */
  private cachedTimezone = systemTimezone();

  constructor(
    private readonly db: Db,
    private readonly aesKey: string,
  ) {}

  /** Read the stored timezone into memory. Called once, at boot. */
  async loadTimezone(): Promise<void> {
    const stored = await this.get<string>(TIMEZONE_KEY);
    if (typeof stored === 'string' && stored.length > 0) this.cachedTimezone = stored;
  }

  /** The home's timezone, synchronously. */
  get timezone(): string {
    return this.cachedTimezone;
  }

  /**
   * Set it, refusing one `Intl` cannot use.
   *
   * An unusable zone would take every schedule in the home down with it, on
   * every tick, silently — so it is checked here, once, where somebody is
   * still holding the request that can be told no.
   */
  async setTimezone(timezone: string): Promise<boolean> {
    try {
      new Intl.DateTimeFormat('en-GB', { timeZone: timezone }).format(0);
    } catch {
      return false;
    }
    await this.set(TIMEZONE_KEY, timezone);
    this.cachedTimezone = timezone;
    return true;
  }

  async get<T>(key: string): Promise<T | null> {
    const row = await this.db.query.settings.findFirst({ where: eq(settings.key, key) });
    return row ? (row.value as T) : null;
  }

  async set(key: string, value: unknown): Promise<void> {
    await this.db
      .insert(settings)
      .values({ key, value })
      .onConflictDoUpdate({ target: settings.key, set: { value } });
  }

  /**
   * Remove a key, which is how a setting goes back to its default — never by
   * writing `null` into a `NOT NULL` json column.
   */
  async unset(key: string): Promise<void> {
    await this.db.delete(settings).where(eq(settings.key, key));
  }

  async getAiSettings(): Promise<AiSettings> {
    const authType = await this.get<string>('ai_auth_type');
    const enabled = await this.get<boolean>('ai_enabled');
    const anthropic = await this.providerSettings('anthropic');
    const openai = await this.providerSettings('openai');
    const chosen = await this.get<AiProvider>('ai_mapping_provider');
    const usable = agentUsability(anthropic, openai, authType);
    return {
      provider: this.resolveMappingProvider(chosen, anthropic, openai),
      model: anthropic.model,
      hasKey: anthropic.hasKey || openai.hasKey,
      enabled: enabled !== false,
      recordExchanges: (await this.get<boolean>('ai_record_exchanges')) === true,
      legacySubscriptionToken: anthropic.hasKey && authType === LEGACY_OAUTH_AUTH_TYPE,
      anthropic,
      openai,
      mappingChoosable: anthropic.hasKey && openai.hasKey,
      assistant: agentSettings(
        await this.get<string>('ai_assistant_model'),
        usable,
        await this.agentEffort('assistant'),
      ),
      automations: agentSettings(
        await this.get<string>('ai_automations_model'),
        usable,
        await this.agentEffort('automations'),
      ),
      panels: agentSettings(
        await this.get<string>('ai_panels_model'),
        usable,
        await this.agentEffort('panels'),
      ),
    };
  }

  /**
   * How hard one agent works on a typed round nobody chose an effort for.
   *
   * One read, for the runtime, which asks at the start of every turn rather
   * than once per conversation: the home's word is a setting that moves while
   * a conversation is open, and a turn is the unit an effort belongs to.
   */
  async agentEffort(agent: AiAgent): Promise<ChatEffort> {
    return knownEffort(await this.get<string>(EFFORT_KEYS[agent])) ?? AGENT_EFFORT;
  }

  /**
   * Set one agent's word, or put it back on the default with `null` — by
   * removing the row, never by writing `null` into a `NOT NULL` json column.
   */
  async setAgentEffort(agent: AiAgent, effort: ChatEffort | null): Promise<void> {
    if (effort === null) await this.unset(EFFORT_KEYS[agent]);
    else await this.set(EFFORT_KEYS[agent], effort);
  }

  /**
   * Which providers a conversation could authenticate as, right now.
   *
   * The same answer `getAiSettings` resolves both agents' models against, for
   * the one caller that has a model in hand rather than a column to resolve: a
   * chat that names its own model (`requestedAgentModel`). Read through the one
   * rule below rather than restated, because "is a subscription token a key"
   * answered two ways is exactly how a picker offers a model the loop then
   * refuses.
   */
  async agentProviders(): Promise<UsableProviders> {
    const authType = await this.get<string>('ai_auth_type');
    return agentUsability(
      await this.providerSettings('anthropic'),
      await this.providerSettings('openai'),
      authType,
    );
  }

  private async providerSettings(provider: AiProvider): Promise<AiProviderSettings> {
    const slot = SLOTS[provider];
    const encrypted = await this.get<EncryptedValue>(slot.key);
    return { hasKey: encrypted !== null, model: await this.get<string>(slot.model) };
  }

  /**
   * Which provider recognises devices.
   *
   * A stored choice only counts while the provider it names still has a key —
   * otherwise clearing one credential would leave the hub pointed at a
   * provider it cannot authenticate, with nothing on screen saying so. With
   * one key there is no choice to make; with none there is no provider.
   */
  private resolveMappingProvider(
    chosen: AiProvider | null,
    anthropic: AiProviderSettings,
    openai: AiProviderSettings,
  ): AiProvider | null {
    if (chosen === 'openai' && openai.hasKey) return 'openai';
    if (chosen === 'anthropic' && anthropic.hasKey) return 'anthropic';
    if (anthropic.hasKey) return 'anthropic';
    if (openai.hasKey) return 'openai';
    return null;
  }

  async setAiEnabled(enabled: boolean): Promise<void> {
    await this.set('ai_enabled', enabled);
  }

  /** Start or stop keeping what each round of a run sent and received. */
  async setAiRecordExchanges(record: boolean): Promise<void> {
    await this.set('ai_record_exchanges', record);
  }

  /** Change which model runs the agent, leaving the credential alone. */
  async setAiModel(model: string | null, provider: AiProvider = 'anthropic'): Promise<void> {
    // A JS null would become SQL NULL against a NOT NULL json column; absence
    // of the row already means "use the default model".
    if (model === null) await this.unset(SLOTS[provider].model);
    else await this.set(SLOTS[provider].model, model);
  }

  /**
   * Which model the assistant answers on.
   *
   * Its own key rather than a second use of `ai_model`, which is the mapper's
   * and answers a different question — a descriptor is cached against a device
   * model for ever, a conversation is many small rounds — and one column would
   * make changing either change both.
   */
  async setAssistantModel(model: string | null): Promise<void> {
    if (model === null) await this.unset('ai_assistant_model');
    else await this.set('ai_assistant_model', model);
  }

  /**
   * Which model writes the home's rules.
   *
   * **Its own key, and it did not have one.** This agent read `ai_model` — the
   * *mapper's* column — so "which model recognises a device" and "which model
   * writes a rule" shared an answer. It never showed, because the mapper
   * offered one model and Sonnet was not on its list, so `effectiveModel` handed
   * back Opus whatever was stored; the coupling was one added choice away from
   * being a bug somebody had to find. Absent means the default, as everywhere
   * else here.
   */
  async setAutomationsModel(model: string | null): Promise<void> {
    if (model === null) await this.unset('ai_automations_model');
    else await this.set('ai_automations_model', model);
  }

  /** Which model makes the home's panels. Its own key, as each agent's is. */
  async setPanelsModel(model: string | null): Promise<void> {
    if (model === null) await this.unset('ai_panels_model');
    else await this.set('ai_panels_model', model);
  }

  /** Which provider recognises devices when both keys are configured. */
  async setMappingProvider(provider: AiProvider): Promise<void> {
    await this.set('ai_mapping_provider', provider);
  }

  /**
   * Store one provider's key, leaving the other provider — and the model, and
   * the owner's switch — exactly as they were.
   */
  async setAiKey(provider: AiProvider, apiKey: string): Promise<void> {
    if (provider === 'anthropic') {
      // Kept for the rolled-back build, which reads this row to decide whether
      // it has a provider at all. An OpenAI-only hub leaves it absent, so that
      // build correctly runs no agent rather than trying the wrong key.
      await this.set('ai_provider', 'anthropic' satisfies AiProvider);
      // Saving a key clears the legacy marker: whatever is stored now is an
      // API key, so the hub must stop reporting the subscription problem.
      await this.unset('ai_auth_type');
    }
    await this.set(SLOTS[provider].key, encryptSecret(apiKey, this.aesKey));
    // A fresh credential wipes stale health state.
    await this.unset('ai_status');
  }

  async setAiSettings(input: { model: string | null; apiKey: string }): Promise<void> {
    await this.setAiModel(input.model, 'anthropic');
    await this.setAiKey('anthropic', input.apiKey);
  }

  /** Forget one provider's credential and model; the other one is untouched. */
  async clearAiProvider(provider: AiProvider): Promise<void> {
    if (provider === 'anthropic') {
      await this.unset('ai_provider');
      await this.unset('ai_auth_type');
    }
    await this.unset(SLOTS[provider].key);
    await this.unset(SLOTS[provider].model);
    await this.unset('ai_status');
  }

  async clearAiSettings(): Promise<void> {
    await this.clearAiProvider('anthropic');
    await this.clearAiProvider('openai');
    await this.unset('ai_mapping_provider');
    // Back to the default. Leaving a stale `false` behind would mean a hub
    // whose owner cleared the credential and saved a new one got no AI
    // adaptation and no indication why.
    await this.unset('ai_enabled');
  }

  /** Decrypt one provider's key — in-process use only. */
  async aiKey(provider: AiProvider = 'anthropic'): Promise<string | null> {
    const encrypted = await this.get<EncryptedValue>(SLOTS[provider].key);
    if (!encrypted) return null;
    return decryptSecret(encrypted, this.aesKey);
  }

  async getAiStatus(): Promise<AiStatus> {
    return (await this.get<AiStatus>('ai_status')) ?? {};
  }

  /** Replaces the stored status — pass the complete object you want visible. */
  async setAiStatus(status: AiStatus): Promise<void> {
    await this.set('ai_status', status);
  }
}

/**
 * Which providers an *agent* could authenticate as.
 *
 * A stored Anthropic subscription token is a key the hub holds and cannot
 * use — the chat loops authenticate with an API key — so it is not
 * usability, and treating it as such would point every conversation at a
 * vendor that answers 401 while a working OpenAI key sat beside it.
 */
function agentUsability(
  anthropic: AiProviderSettings,
  openai: AiProviderSettings,
  authType: string | null,
): UsableProviders {
  return {
    anthropic: anthropic.hasKey && authType !== LEGACY_OAUTH_AUTH_TYPE,
    openai: openai.hasKey,
  };
}

/**
 * One stored column, as the pair of facts every caller needs.
 *
 * Written once and used for both agents: the assistant and the automations
 * agent ask the identical question of two different columns, and two copies of
 * the "what is null" reasoning is exactly where the two would drift.
 */
function agentSettings(stored: string | null, usable: UsableProviders, effort: ChatEffort): AiAgentSettings {
  const resolved = effectiveAgentModel(stored, usable);
  const choosable = usable.anthropic && usable.openai;
  return resolved === null
    ? { model: '', provider: null, choosable, effort }
    : { model: resolved.modelId, provider: resolved.provider, choosable, effort };
}
