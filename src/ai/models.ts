/**
 * Every model the hub has ever run, what each is called, what it costs, and
 * which one replaced it — plus the models it offers today.
 *
 * Four things make this load-bearing rather than a hint:
 *
 *  - **Tool availability.** The mapping agent researches devices with hosted
 *    search tools, and those have model floors: Anthropic's
 *    `web_search_20260209` / `web_fetch_20260209` exist only on Opus 4.6+ and
 *    Sonnet 4.6+. Pointing a setting at an older or smaller model does not
 *    degrade the run — the API rejects the request outright. Better to refuse a
 *    model we know cannot work than to arm a backoff gate over a 400.
 *  - **The budget caps are computed here.** Neither API reports what a run cost,
 *    so the hub adds up its own token usage, which means it needs the price of
 *    the model it is running — and the caps themselves stretch for a model
 *    priced above the one they were set against (`budgetScale`).
 *  - **The apps draw the picker from `choices`.** Model ids and their tiers
 *    move; an app that shipped its own list would offer a model this hub
 *    refuses, or miss one it accepts. Same rule as `GET /permissions`: the hub
 *    owns the vocabulary, the apps render it.
 *  - **A retired model is *succeeded*, not forgotten.** A home that chose one
 *    is moved to the model that replaced it — see "Succession" below.
 *
 * **`MODELS` is one row per model, and every row carries three facts: its
 * price, its name and its successor.** Those used to be three different things.
 * The price lived in a broad `PRICING` map, kept broad for two reasons that
 * still hold (a stored setting naming a retired model must not make the
 * settings route start refusing, and `ai_runs` rows recorded months ago still
 * name what they ran on). The *name* lived only in the offered lists, so the
 * moment a model was retired every conversation that had run on it lost its
 * label and an app drew a raw `claude-sonnet-5` over a chat where the one next
 * to it said "Opus 5". That was defended once as "ugly and true", against a
 * second table of names nothing kept honest — and the answer to that objection
 * is not a second table but a column on the first: a label beside a price is
 * kept in step by construction, because there is one row to edit. A new model
 * is one row; retiring one is taking it off an offered list and writing its
 * successor into its row. **Never delete a row**: it is what old records are
 * read against, and what an old setting is succeeded from.
 *
 * **Succession.** A stored choice counts only while the model it names is still
 * *offered*; otherwise the hub runs the first model along its successor chain
 * that is — Opus 5 → Opus 5.5 → Opus 5.6, Sonnet 5 → Sonnet 5.5 → Sonnet 5.6,
 * Fable 5.1 → Fable 5.2,
 * GPT-5.6 Sol → GPT-6 Sol → GPT-6.1 Sol → GPT-6.2 Sol, GPT-6 Astra → GPT-6.2
 * Astra, GPT-5.6 Terra → GPT-6.1 Terra — and only where there is no such
 * model, the vendor's default. Four rules.
 *  - **It is resolved when settings are read, never written back.** Updating a
 *    hub is therefore all it takes to move every home on a retired model, with
 *    no migration and nothing for its owner to do — and it is also the only
 *    version that is safe to roll back. `install.sh` puts the previous build
 *    back when a new one fails its health check, and that build has never heard
 *    of `gpt-6.2-sol`: an agent column rewritten at boot would be an unknown id
 *    there, which falls to "the first vendor with a usable key" and silently
 *    moves a home that had chosen OpenAI onto Anthropic. Left alone, the column
 *    still says what it said and the older build reads it exactly as before.
 *  - **A successor is always the same vendor's.** The vendor was a real choice
 *    somebody made — they pasted that vendor's key — and the retired id was
 *    not; succession changes the model and never whose key pays for it.
 *  - **A row names the model that replaced *it*, not the newest one.** Opus 4.8
 *    points at Opus 5, which points at Opus 5.5 and so on; the walk follows
 *    the chain. So retiring a model is an edit to its own row only, and nothing
 *    already written has to be revisited.
 *  - **A tier keeps its tier.** The model that replaced a Sonnet is the next
 *    Sonnet, and a Terra's the next Terra, because somebody who chose the
 *    quicker, cheaper rung chose the rung. Only while a vendor has nothing on
 *    that rung does its row point at the nearest one — GPT-5.6 Terra went to
 *    GPT-6 Sol while GPT-6 had no Terra — and the row moves back the day the
 *    rung does.
 *
 * Prices are list prices in USD per million tokens, from each vendor's model
 * pages (checked 9 October 2026; GPT-6.2 on 27 November, and Opus 5.6 and
 * Sonnet 5.6 on 21 December). They move rarely, and the caps they feed are
 * a safety rail rather than an invoice — `status.lastRun.costUsd` is an
 * estimate and says so.
 */

import type { AiProvider } from '../core/settings.js';

export interface ModelPricing {
  /** USD per million input tokens. */
  readonly inputPerMTok: number;
  /** USD per million output tokens (thinking included — it is billed as output). */
  readonly outputPerMTok: number;
  /**
   * What a cached read costs, as a fraction of the input rate, where this model
   * is billed differently from the usual tenth. Opus and Sonnet 5.5
   * and 5.6, GPT-6.2 Astra, GPT-6.2 Sol, GPT-6.1 Sol and GPT-6.1 Terra read at a twentieth and
   * Fable 5.1 and 5.2 at a fortieth, and pricing them at a tenth would overstate every long
   * conversation on them.
   */
  readonly cacheReadMultiplier?: number;
  /** The same for a cache write, where it differs from the usual 1.25×. */
  readonly cacheWriteMultiplier?: number;
  /**
   * Dearer rates for a request whose prompt runs past `aboveTokens` — input,
   * cache reads and cache writes all counted, since that is what the vendors
   * count. They apply to the **whole request**, not to the tokens past the
   * line: GPT-6 bills such a request at 2× its input and cache rates and 1.5×
   * its output, and Haiku 5.5 at 5× all of them.
   *
   * That is why `estimateCostUsd` is given one request at a time, never a
   * conversation's running total: ten rounds of a 20K-token prompt are not a
   * 200K-token prompt, and pricing them as one would bill a Haiku conversation
   * at five times what it cost from its fifth round on.
   */
  readonly longPrompt?: {
    readonly aboveTokens: number;
    /** Applied to the input rate, and so to both cache rates with it. */
    readonly inputMultiplier: number;
    readonly outputMultiplier: number;
  };
}

/** GPT-6's long-context rates, which every model in that family shares. */
const GPT_6_LONG_PROMPT = { aboveTokens: 272_000, inputMultiplier: 2, outputMultiplier: 1.5 } as const;

/** One entry in the picker an app draws. The hub owns the wording. */
export interface ModelChoice {
  readonly id: string;
  /** What a person sees — "Opus 5.6", not `claude-opus-5-6`. */
  readonly label: string;
  /**
   * One line under it, phrased as a definition rather than a promise — and
   * written to be read **beside the other vendor's models**, because the apps
   * draw one list across both vendors: "the most capable" alone would say the
   * same thing about two models in one menu.
   */
  readonly note: string;
  /** Exactly one choice per provider carries this. */
  readonly recommended?: boolean;
  /**
   * The model reads a photo sent with a chat message.
   *
   * **Additive, and a fact about the model rather than a promise about the
   * route**: an app asks it before offering to attach a picture to a chat on
   * this model, rather than shipping its own list of which models can see. True
   * for every model offered to the agents today; a later one that cannot will
   * simply not carry it, and an app treats absent as "no".
   */
  readonly images?: boolean;
}

/** Everything the hub knows about one model, offered or not. */
interface KnownModel {
  readonly label: string;
  readonly price: ModelPricing;
  /**
   * What a stored choice of this model runs on once it is no longer offered —
   * the same vendor's, always. Absent on a model that is still current.
   */
  readonly successor?: string;
  /** It reads images. Written on the row, beside the price, because it is the
   *  same kind of fact — what the vendor's model is, not what a surface offers. */
  readonly images?: boolean;
  /**
   * Where it stands in its vendor's line-up (`AgentTier`). Written on the row
   * for the reason `images` is, and required of every model an agent is
   * offered (`test/ai-model-choice.test.ts`), because it is what a failed
   * round is offered on the other vendor (`agentCounterpart`).
   */
  readonly tier?: AgentTier;
}

/**
 * The level a model stands at in its vendor's line-up, dearest first: the most
 * capable, the everyday one each vendor recommends, the quicker one at about
 * half that price, and the quickest and cheapest. One vocabulary for every
 * vendor, so a model on one vendor's list can be read across to the other's.
 *
 * **A tier is the vendor's rung, not a price band**: Opus 5.6 and GPT-6.2 Sol
 * are both `main` though Opus costs twice as much, because each is the model
 * its vendor recommends for this kind of work. The price is the tie-break
 * within a tier, never the other way round.
 */
export const AGENT_TIERS = ['top', 'main', 'quick', 'lite'] as const;
export type AgentTier = (typeof AGENT_TIERS)[number];

/**
 * Every model the hub has ever run or accepted, per vendor.
 *
 * Device adaptation is a reasoning-heavy job that runs a handful of times in a
 * hub's life, and a conversation is many small rounds — so what is *offered*
 * is decided below, per surface, while this table only has to know the model.
 */
const MODELS: Readonly<Record<AiProvider, Readonly<Record<string, KnownModel>>>> = {
  anthropic: {
    // $8/$40, with a cached read at a fortieth ($0.20) and a write at the usual
    // 1.25× (list prices, checked 11 November 2026). It refuses a forced
    // `tool_choice` — which no loop here sends — and, like Opus 5.6,
    // `temperature` and a prefilled reply, and it binds each thinking block to
    // everything ahead of it, so a conversation may only ever be appended to,
    // which every loop here already does. Fable 5.1 checked that binding only
    // on accounts opened from 31 August 2026; this one checks it on **every**
    // key, so an edit to an earlier turn is a 400 on old accounts too, and the
    // append-only rule is no longer one only some homes depend on. Of the
    // models here only Opus 5.6 also reads its thinking blocks — Fable 5.1 and the
    // refusal fallback's Opus 5 and Opus 4.8 included — so a round another
    // Claude finishes runs without them: the API drops them unbilled, and
    // nothing here strips them. It can also decline with
    // `stop_reason: 'refusal'`, which both loops already report.
    // Anthropic keeps its requests for 30 days with no zero-retention option,
    // which are the ordinary terms for an API key. Mythos 5.2, the same model
    // for verified organisations only, is never offered: a home's key would be
    // refused.
    'claude-fable-5-2': {
      label: 'Fable 5.2',
      price: { inputPerMTok: 8, outputPerMTok: 40, cacheReadMultiplier: 0.025 },
      images: true,
      tier: 'top',
    },
    // Still served, and replaced in the picker the way Opus 5 was: Fable 5.2
    // is cheaper ($8/$40 against $10/$50) and stronger, so nothing a home
    // chose is lost by moving. Its row keeps its own price, which is what the
    // rows recorded on it were estimated at.
    'claude-fable-5-1': {
      label: 'Fable 5.1',
      price: { inputPerMTok: 10, outputPerMTok: 50, cacheReadMultiplier: 0.025 },
      successor: 'claude-fable-5-2',
    },
    // Opus 5.5's price exactly, cached reads included: $4/$20, a read at a
    // twentieth ($0.20) and a write at the usual 1.25× (list prices, checked
    // 21 December 2026). It takes the same requests, and four things about it
    // reach this hub. The history check Fable 5.2 runs on every key it runs on
    // every key too, so the append-only rule now holds for every home on the
    // default. No Claude released before it reads its thinking blocks, so a
    // round the refusal fallback finishes runs without them, as Fable 5.2's
    // does. With `display: 'summarized'` a reasoning summary arrives whole
    // once its thinking block ends, behind empty deltas that only hold the
    // connection open (`chat/anthropic-transport.ts` drops them). And it calls
    // a hosted tool and one of ours in the same turn more often, which leaves
    // the hosted tool's result to open the *next* reply
    // (`anthropic-fallback.ts`'s `echoed`).
    // **Anthropic keeps its requests for 30 days**, as it does Fable 5.2's:
    // the ordinary terms for an API key, but one from an organisation with a
    // zero-retention agreement is refused with a 400. Sonnet 5.6 has no such
    // condition.
    'claude-opus-5-6': {
      label: 'Opus 5.6',
      price: { inputPerMTok: 4, outputPerMTok: 20, cacheReadMultiplier: 0.05 },
      images: true,
      tier: 'main',
    },
    // Still served, and replaced in the picker by Opus 5.6, which is the same
    // price and stronger, so nothing a home chose is lost by moving.
    'claude-opus-5-5': {
      label: 'Opus 5.5',
      // A twentieth of the input rate for a cached read, where every model
      // before it billed a tenth.
      price: { inputPerMTok: 4, outputPerMTok: 20, cacheReadMultiplier: 0.05 },
      images: true,
      successor: 'claude-opus-5-6',
    },
    'claude-opus-5': {
      label: 'Opus 5',
      price: { inputPerMTok: 5, outputPerMTok: 25 },
      successor: 'claude-opus-5-5',
    },
    'claude-opus-4-8': {
      label: 'Opus 4.8',
      price: { inputPerMTok: 5, outputPerMTok: 25 },
      successor: 'claude-opus-5',
    },
    'claude-opus-4-7': {
      label: 'Opus 4.7',
      price: { inputPerMTok: 5, outputPerMTok: 25 },
      successor: 'claude-opus-4-8',
    },
    'claude-opus-4-6': {
      label: 'Opus 4.6',
      price: { inputPerMTok: 5, outputPerMTok: 25 },
      successor: 'claude-opus-4-7',
    },
    // Sonnet 5.5's price exactly, cached reads included (list prices, checked
    // 21 December 2026), and everything Opus 5.6's row says about its requests
    // but the retention. Its effort defaults to `medium` where Sonnet 5.5's was
    // `high`; every request here names its own.
    'claude-sonnet-5-6': {
      label: 'Sonnet 5.6',
      price: { inputPerMTok: 2, outputPerMTok: 10, cacheReadMultiplier: 0.05 },
      images: true,
      tier: 'quick',
    },
    // Sonnet 5's price, with Opus 5.5's twentieth for a cached read: $0.10,
    // where Sonnet 5 reads at the usual tenth ($0.20). Still served, and
    // replaced in the picker by Sonnet 5.6 at the same price.
    'claude-sonnet-5-5': {
      label: 'Sonnet 5.5',
      price: { inputPerMTok: 2, outputPerMTok: 10, cacheReadMultiplier: 0.05 },
      images: true,
      successor: 'claude-sonnet-5-6',
    },
    'claude-sonnet-5': {
      label: 'Sonnet 5',
      price: { inputPerMTok: 2, outputPerMTok: 10 },
      successor: 'claude-sonnet-5-5',
    },
    'claude-sonnet-4-6': {
      label: 'Sonnet 4.6',
      price: { inputPerMTok: 3, outputPerMTok: 15 },
      successor: 'claude-sonnet-5',
    },
    // The one Claude priced by prompt length: $0.10/$0.50 up to 100K tokens of
    // prompt, and five times that — cache rates included — past it. Offered to
    // the agents only, and safe to give their tools: it takes adaptive thinking
    // with `display: 'summarized'` and every effort they send.
    'claude-haiku-5-5': {
      label: 'Haiku 5.5',
      price: {
        inputPerMTok: 0.1,
        outputPerMTok: 0.5,
        longPrompt: { aboveTokens: 100_000, inputMultiplier: 5, outputMultiplier: 5 },
      },
      images: true,
      tier: 'lite',
    },
  },
  openai: {
    // GPT-6.2 Astra's price exactly, as OpenAI announced it: $8/$40, a cached
    // read at a twentieth ($0.40, and $0.80 past 272K), a write at the usual
    // 1.25×, and GPT-6's long-prompt line at 272K (checked 14 December 2026).
    // Released on 11 December 2026, with no Sol, Terra or Luna beside it, so it
    // replaces GPT-6.2 Astra on the top rung alone. OpenAI's migration from GPT-6.2 Astra is the
    // model id and nothing else for a request like these: the Responses API
    // with hosted web search, function tools and images, `store: false` with
    // encrypted reasoning, and `reasoning.effort` low, medium and high. What it
    // drops is Pro mode (`reasoning.mode: 'pro'`) and the Ultrafast service
    // tier, and nothing here sends either. What it adds is opt-in and not used:
    // audio and video input, and persistent reasoning, which needs a `clock`
    // tool and `reasoning.experimental.persistent` and lets one turn run for a
    // day — the opposite of a loop with a watchdog. GPT-6.2's wire changes hold
    // on it too (see GPT-6.2 Astra's row below), which is why the system prompt
    // goes in `input` rather than `instructions`.
    'gpt-6.3-astra': {
      label: 'GPT-6.3 Astra',
      price: { inputPerMTok: 8, outputPerMTok: 40, cacheReadMultiplier: 0.05, longPrompt: GPT_6_LONG_PROMPT },
      images: true,
      tier: 'top',
    },
    // $8/$40 — a fifth below GPT-6 Astra's $10/$50 — with a cached read at a
    // twentieth ($0.40) and a write at the usual 1.25× (list prices, checked
    // 27 November 2026), and GPT-6's long-prompt rates past 272K. Released on
    // 17 November 2026 with GPT-6.2 Sol. It takes what GPT-6 Astra took: the
    // Responses API with hosted web search, function tools and images, and
    // `reasoning.effort` low, medium and high — it refuses only `none`, which
    // nothing here sends. **Two things changed on the wire with GPT-6.2, and
    // both are about what a request repeats.** Top-level `instructions` now
    // go *after* `input` and are billed uncached on every request, so every
    // OpenAI loop here sends its system prompt as the first `developer` item
    // of `input` instead (`developerMessage` in `openai-wire.ts`). And an
    // edit to an earlier item drops the reasoning carried with it, which no
    // loop here makes: every conversation is only ever appended to.
    // Still served, and replaced in the picker by GPT-6.3 Astra, which is the
    // same price and stronger, so nothing a home chose is lost by moving.
    'gpt-6.2-astra': {
      label: 'GPT-6.2 Astra',
      price: { inputPerMTok: 8, outputPerMTok: 40, cacheReadMultiplier: 0.05, longPrompt: GPT_6_LONG_PROMPT },
      images: true,
      successor: 'gpt-6.3-astra',
    },
    // GPT-6.1 Sol's price and its twentieth for a cached read ($0.10), and the
    // same requests as GPT-6.2 Astra beside it. OpenAI's Sol tier from 17
    // November 2026, and stronger than GPT-6.1 Sol for the same money. GPT-6.3
    // brought no Sol, so it is still the rung below GPT-6.3 Astra.
    'gpt-6.2-sol': {
      label: 'GPT-6.2 Sol',
      price: { inputPerMTok: 2, outputPerMTok: 10, cacheReadMultiplier: 0.05, longPrompt: GPT_6_LONG_PROMPT },
      images: true,
      tier: 'main',
    },
    // Still served, and replaced the way GPT-6 Sol was: GPT-6.2 Astra is
    // cheaper and stronger, so nothing a home chose is lost by moving.
    'gpt-6-astra': {
      label: 'GPT-6 Astra',
      price: { inputPerMTok: 10, outputPerMTok: 50, longPrompt: GPT_6_LONG_PROMPT },
      images: true,
      successor: 'gpt-6.2-astra',
    },
    // GPT-6 Sol's price, with a cached read at a twentieth ($0.10) where GPT-6
    // Sol reads at the usual tenth. Still served, and replaced in the picker
    // by GPT-6.2 Sol, which is the same price and stronger.
    'gpt-6.1-sol': {
      label: 'GPT-6.1 Sol',
      price: { inputPerMTok: 2, outputPerMTok: 10, cacheReadMultiplier: 0.05, longPrompt: GPT_6_LONG_PROMPT },
      images: true,
      successor: 'gpt-6.2-sol',
    },
    // Half GPT-6.1 Sol's price, with the same twentieth for a cached read
    // ($0.05), and OpenAI's quicker tier — about three times Sol's speed, by
    // OpenAI's own figures. GPT-6.2 brought no Terra, so it is still the rung
    // below GPT-6.2 Sol, at half its price. It takes what Sol takes: the Responses API with
    // function tools, images, and `reasoning.effort` low, medium and high (it
    // accepts `none` as well, which nothing here sends). Offered to the agents
    // only, as Sonnet 5.6 is: recognition never offers a tier cheaper than its
    // default.
    'gpt-6.1-terra': {
      label: 'GPT-6.1 Terra',
      price: { inputPerMTok: 1, outputPerMTok: 5, cacheReadMultiplier: 0.05, longPrompt: GPT_6_LONG_PROMPT },
      images: true,
      tier: 'quick',
    },
    // Still served, and replaced in the picker the way Opus 5 was: GPT-6.1 Sol
    // is the same price and stronger, so nothing a home chose is lost by moving.
    'gpt-6-sol': {
      label: 'GPT-6 Sol',
      price: { inputPerMTok: 2, outputPerMTok: 10, longPrompt: GPT_6_LONG_PROMPT },
      successor: 'gpt-6.1-sol',
    },
    'gpt-6-luna': {
      label: 'GPT-6 Luna',
      price: { inputPerMTok: 0.1, outputPerMTok: 0.5, longPrompt: GPT_6_LONG_PROMPT },
      images: true,
      tier: 'lite',
    },
    // GPT-5.6 was Sol, Terra and Luna; GPT-6 was Astra, Sol and Luna, with no
    // Terra, and GPT-6 Sol was both cheaper than 5.6 Terra ($2/$12) and
    // stronger than 5.6 Sol — so both of the tiers this hub offered moved to
    // it. Sol's $4/$20 was a promotional rate (standard $5/$30); it is kept as
    // the price the rows recorded on it were estimated at.
    'gpt-5.6-sol': {
      label: 'GPT-5.6 Sol',
      price: { inputPerMTok: 4, outputPerMTok: 20 },
      successor: 'gpt-6-sol',
    },
    // The bare alias routed to Sol. Never offered — an alias is OpenAI's to
    // re-point, which would move what a home runs with nothing here changed —
    // but a hub that stored it must not be told its setting is invalid.
    'gpt-5.6': {
      label: 'GPT-5.6',
      price: { inputPerMTok: 4, outputPerMTok: 20 },
      successor: 'gpt-6-sol',
    },
    // Back on its own tier now that the tier is back: GPT-6.1 Terra is the
    // Terra after it, the way Sonnet 4.6 walks to Sonnet 5.6 and never to Opus.
    // It went to GPT-6 Sol while GPT-6 had no Terra. Recognition offers no
    // Terra, so a recognition setting naming it walks off the end of the chain
    // and runs that list's default, GPT-6.2 Sol — where it already ran.
    'gpt-5.6-terra': {
      label: 'GPT-5.6 Terra',
      price: { inputPerMTok: 2, outputPerMTok: 12 },
      successor: 'gpt-6.1-terra',
    },
  },
};

/**
 * A model on offer, named by the table rather than by the call site, so a label
 * lives in exactly one place. Throws at module load for an id the table has
 * never heard of, which is a typo no test could otherwise miss for long.
 */
function offer(provider: AiProvider, id: string, note: string, recommended = false): ModelChoice {
  const known = knownModel(provider, id);
  if (known === undefined) throw new Error(`models: ${provider} offers ${id}, which MODELS does not know`);
  return {
    id,
    label: known.label,
    note,
    ...(recommended ? { recommended: true } : {}),
    ...(known.images === true ? { images: true } : {}),
  };
}

function knownModel(provider: AiProvider, id: string): KnownModel | undefined {
  return Object.hasOwn(MODELS[provider], id) ? MODELS[provider][id] : undefined;
}

/**
 * What recognises a device, per vendor.
 *
 * **Strong models only — the list never offers a tier cheaper than its
 * default.** It was one model per provider, because the cheaper tier had been
 * tried: Sonnet 5 repeatedly submitted descriptors the tool handler had to
 * bounce, and the run that did finish named `custom` as an outlet's primary
 * capability, which is the one value that renders as no control at all — so the
 * home paid for a run whose result was a dead tile. A wrong mapping is worse
 * than an expensive one in a way that is easy to underestimate: the descriptor
 * is cached per device *model*, so it silently shapes every unit of that device
 * this home ever meets, until somebody notices and explicitly remaps. That
 * argument is about *cheaper* models, and it is the invariant the tests keep;
 * a *more* thorough one costs more on a job that runs a handful of times in a
 * hub's life, which is a choice a home can make. So each vendor offers two —
 * Opus 5.6 by default with Fable 5.2 above it, GPT-6.2 Sol by default with
 * Astra above it — and Sonnet, Haiku and Luna are on neither list.
 *
 * Each named by an **explicit** id, never an alias: an alias is the vendor's to
 * re-point tomorrow, which would silently move which model a home runs, what a
 * run costs and what `ai_runs.modelId` recorded.
 */
export const PROVIDER_MODELS: Readonly<
  Record<AiProvider, { readonly default: string; readonly choices: readonly ModelChoice[] }>
> = {
  anthropic: {
    default: 'claude-opus-5-6',
    choices: [
      offer('anthropic', 'claude-fable-5-2', 'Anthropic’s most thorough, at twice Opus’s price.'),
      offer('anthropic', 'claude-opus-5-6', 'Thorough, at half Fable’s price.', true),
    ],
  },
  openai: {
    default: 'gpt-6.2-sol',
    choices: [
      offer('openai', 'gpt-6.3-astra', 'OpenAI’s most thorough, at four times Sol’s price.'),
      offer('openai', 'gpt-6.2-sol', 'Thorough, at a quarter of Astra’s price.', true),
    ],
  },
};

/**
 * What an **agent** may run on, which is a different question from the
 * mapper's and gets a different answer.
 *
 * None of the mapper's argument holds for a chat. A conversation is many small
 * rounds, it is read the moment it is written, and a reply somebody does not
 * like is answered with another message — so what a model costs per round is a
 * real trade a home can make, and both halves of it are visible. So the cheaper
 * tiers are offered here: Sonnet 5.6 at half Opus 5.6's price and Haiku 5.5 at
 * a fortieth of it, GPT-6.1 Terra at half Sol's and GPT-6 Luna at a twentieth
 * of it — four rungs a vendor, the same ladder on both (`AgentTier`, which
 * `agentCounterpart` reads across) — with the dearest of each vendor's above
 * the default, Fable 5.2 and GPT-6.3 Astra, as recognition offers them.
 *
 * **One table for both agents, and two stored columns.** It was
 * `ASSISTANT_MODELS`, and the automations agent read `ai_model` — the
 * *mapper's* column — which meant the two questions "which model recognises a
 * device" and "which model writes a rule" shared an answer. The ids are the
 * same for both agents because the argument for offering them is the same
 * argument, and the notes are written about the *model* rather than about
 * either job — where they differ per agent, the honest place for that is the
 * app's own copy, not a second table here waiting to drift.
 */
export const AGENT_MODELS: Readonly<
  Record<AiProvider, { readonly default: string; readonly choices: readonly ModelChoice[] }>
> = {
  anthropic: {
    default: 'claude-opus-5-6',
    choices: [
      offer('anthropic', 'claude-fable-5-2', 'Anthropic’s most capable, at twice Opus’s price.'),
      offer('anthropic', 'claude-opus-5-6', 'Best when it has to work things out, at half Fable’s price.', true),
      offer('anthropic', 'claude-sonnet-5-6', 'Quicker, and half the price of Opus 5.6.'),
      offer('anthropic', 'claude-haiku-5-5', 'The quickest and cheapest Claude. Fine for simple requests.'),
    ],
  },
  openai: {
    default: 'gpt-6.2-sol',
    choices: [
      offer('openai', 'gpt-6.3-astra', 'OpenAI’s most capable, at four times Sol’s price.'),
      offer('openai', 'gpt-6.2-sol', 'Nearly as capable as Astra, at a quarter of the price.', true),
      offer('openai', 'gpt-6.1-terra', 'Quicker, and half the price of Sol.'),
      offer('openai', 'gpt-6-luna', 'The quickest and cheapest. Fine for simple requests.'),
    ],
  },
};

/**
 * The model on `to`'s agent list that stands where `model` stands in its own
 * vendor's: the same tier, and among several there the nearest in price.
 *
 * It is what a failed round is offered on the other vendor (`chat/failure.ts`):
 * a chat somebody put on GPT-6.1 Terra is answered again by Sonnet 5.6, never
 * by Opus 5.6 a tier above it at four times Terra's price, and a question sent
 * to Fable 5.2 is not answered again by the other vendor's everyday model.
 *
 * **Written so that a new model needs nothing here.** The tier is on the
 * model's own row in `MODELS`, so adding Opus 6 is its row and its line in
 * `AGENT_MODELS`, as it always was, and retiring Opus 5.6 is its `successor`
 * — a model no longer offered is read as the one that replaced it, which keeps
 * its tier. Two models offered on one tier while a vendor moves between them
 * are both candidates, and the nearer in price is chosen; a tier one vendor has
 * and the other does not is answered from the nearest tier the other has. The
 * vendor's default is the answer only for a model that cannot be placed at all
 * — an id this build never knew — which is what was offered before tiers.
 */
export function agentCounterpart(model: string, to: AiProvider): string {
  const from = knownProviderOf(model);
  const offered = from === null ? null : onOffer(from, model, AGENT_MODELS[from].choices);
  const tier = offered === null ? undefined : agentTier(offered);
  if (offered === null || tier === undefined) return AGENT_MODELS[to].default;
  const candidates = AGENT_MODELS[to].choices.map((choice) => ({
    id: choice.id,
    tier: agentTier(choice.id),
    rate: blendedRate(choice.id),
    recommended: choice.recommended === true,
  }));
  return closestOnLadder({ tier, rate: blendedRate(offered) }, candidates) ?? AGENT_MODELS[to].default;
}

/** The tier a model's row places it on, or nothing for a model with none. */
export function agentTier(model: string): AgentTier | undefined {
  const provider = knownProviderOf(model);
  return provider === null ? undefined : knownModel(provider, model)?.tier;
}

/** One model on the other vendor's list, as `closestOnLadder` weighs it. */
export interface LadderCandidate {
  readonly id: string;
  /** Absent for a model nobody has placed — it is never chosen. */
  readonly tier: AgentTier | undefined;
  /** What it costs, as one number (`blendedRate`); only ratios are compared. */
  readonly rate: number;
  readonly recommended: boolean;
}

/**
 * The candidate nearest to a model at `tier` costing `rate`: the nearest tier
 * first, then the nearest price (as a ratio, either way), then the one its
 * vendor recommends, then the order its list gives.
 *
 * Exported apart from `agentCounterpart` so the suites can hand it the
 * line-ups that do not exist yet — two models on one tier, a tier one vendor
 * lacks — which the real table cannot be made to hold.
 */
export function closestOnLadder(
  failed: { readonly tier: AgentTier; readonly rate: number },
  candidates: readonly LadderCandidate[],
): string | undefined {
  const at = AGENT_TIERS.indexOf(failed.tier);
  let best: { id: string; key: readonly number[] } | undefined;
  for (const [order, candidate] of candidates.entries()) {
    if (candidate.tier === undefined) continue;
    const key = [
      Math.abs(AGENT_TIERS.indexOf(candidate.tier) - at),
      Math.abs(Math.log(candidate.rate / failed.rate)),
      candidate.recommended ? 0 : 1,
      order,
    ];
    if (best === undefined || before(key, best.key)) best = { id: candidate.id, key };
  }
  return best?.id;
}

/** Whether one sort key comes before another, field by field. */
function before(a: readonly number[], b: readonly number[]): boolean {
  for (const [index, value] of a.entries()) {
    const other = b[index]!;
    // A rounding hair is not a difference in price.
    if (Math.abs(value - other) > 1e-9) return value < other;
  }
  return false;
}

/**
 * A model's price as one number, for comparing two models with: a million
 * tokens in and a million out at list rates. Input and output move together
 * across both vendors' line-ups, so one sum orders them as either rate would.
 */
function blendedRate(model: string): number {
  const price = priceOf(model);
  return price.inputPerMTok + price.outputPerMTok;
}

/**
 * What names a conversation, per vendor: the cheapest model each offers.
 *
 * **Not a setting, and not the conversation's own model.** A name is a few
 * words worked out once per conversation, beside its first round
 * (`chat/chat-title.ts`), and every model on either list writes "Porch light at
 * sunset" equally well — so what is chosen is the one that costs least and
 * answers fastest, at the lowest effort either vendor takes. A home that runs
 * its chats on Fable 5.2 pays Haiku's price for the name, about four
 * thousandths of a cent. The vendor is still the conversation's, first: the
 * person's words go where they were already going, and only a failure there
 * takes them to the other vendor — on a key this home holds for exactly that.
 *
 * Named from the table rather than written out, so an id `MODELS` has never
 * heard of fails at module load, and `test/chat-title.test.ts` pins the
 * invariant that matters: nothing either agent is offered is cheaper.
 */
export const TITLE_MODELS: Readonly<Record<AiProvider, string>> = {
  anthropic: known('anthropic', 'claude-haiku-5-5'),
  openai: known('openai', 'gpt-6-luna'),
};

/**
 * What reads where a room picture's devices stand, per vendor: the middle rung
 * of each (`room-pictures/locate.ts`) — OpenAI's asked first, since OpenAI drew
 * the picture, and Anthropic's only when that fails
 * (`room-pictures/store.ts`'s `homeLocator`).
 *
 * **Never recognition's model.** It read on whatever recognition ran on, which
 * made a home that chose Fable 5.2 or GPT-6.3 Astra for its mappings pay their
 * price for a few points on a picture — and that list is strong-only for a
 * reason that is not this job's: a mapping is cached against a device model
 * for good, while a point in the wrong place is one drag from right and is
 * never read over once a person has placed it. A reading is one picture and
 * one short answer. **And it is part of the wait**: a drawing goes back to the
 * app only once its devices are read (`room-pictures/store.ts`), so a quicker
 * model shows the room sooner.
 *
 * **Not the cheapest rung.** A device the picture does not show is put where it
 * would plausibly be, which takes reading the room, and the saving over this
 * rung is about a cent a reading.
 *
 * Named from the table rather than written out, as `TITLE_MODELS` is, and
 * `test/room-pictures.test.ts` pins what matters: each is still offered, takes
 * a picture, and costs less than anything recognition offers.
 */
export const LOCATOR_MODELS: Readonly<Record<AiProvider, string>> = {
  anthropic: known('anthropic', 'claude-sonnet-5-6'),
  openai: known('openai', 'gpt-6.1-terra'),
};

function known(provider: AiProvider, id: string): string {
  if (knownModel(provider, id) === undefined) throw new Error(`models: ${provider} has no ${id}`);
  return id;
}

/**
 * The first model along `stored`'s succession chain that `choices` offers, or
 * `null` when the chain runs out first — an id this vendor never had, or one
 * whose successors are all off this list (Sonnet 4.6 → Sonnet 5 → Sonnet 5.5 →
 * Sonnet 5.6, which only the agents offer).
 *
 * Bounded, so a row edited into a cycle ends the walk rather than the process.
 */
function onOffer(
  provider: AiProvider,
  stored: string | null | undefined,
  choices: readonly ModelChoice[],
): string | null {
  let id = typeof stored === 'string' ? stored : undefined;
  for (let hop = 0; id !== undefined && hop <= MAX_SUCCESSION_HOPS; hop += 1) {
    const current = id;
    if (choices.some((choice) => choice.id === current)) return current;
    id = knownModel(provider, current)?.successor;
  }
  return null;
}

const MAX_SUCCESSION_HOPS = 8;

/**
 * The model an agent runs for `modelId`, and whose it is: the id itself while
 * it is offered, and the first along its succession chain that is once it has
 * been retired.
 *
 * `null` for an id no build ever ran, or one whose chain ends off the list.
 */
export function offeredAgentModel(
  modelId: string | null | undefined,
): { provider: AiProvider; modelId: string } | null {
  const provider = knownProviderOf(modelId);
  if (provider === null) return null;
  const offered = onOffer(provider, modelId, AGENT_MODELS[provider].choices);
  return offered === null ? null : { provider, modelId: offered };
}

/**
 * Which provider a model id belongs to, among the ones an agent is offered —
 * a retired id counting as the model that replaced it.
 *
 * **The provider follows the model, and there is no second stored column.**
 * Ids do not collide across vendors (`claude-…` against `gpt-…`) — `priceOf`
 * below has relied on that since the mapper had two providers — so a caller
 * holding a model never has to be told which vendor it came from, and an app's
 * vendor picker is a control that writes that vendor's model id rather than a
 * second setting that can disagree with the first.
 *
 * `null` for an id no agent can run, which is a real answer: a hand-edited
 * column, or a typo.
 */
export function agentProviderOf(modelId: string | null | undefined): AiProvider | null {
  return offeredAgentModel(modelId)?.provider ?? null;
}

/** Which providers an agent could actually authenticate as, right now. */
export interface UsableProviders {
  anthropic: boolean;
  openai: boolean;
}

/**
 * Which model an agent will actually run on, and on whose key.
 *
 * `effectiveModel`'s rule with a second half, and it exists separately for the
 * same reason the list does.
 *
 * **The vendor is the stored model's, while its key is usable.** A retired id
 * keeps its vendor through `MODELS` — the vendor was a real choice somebody
 * made and the retired id was not — and the model it runs is the first along
 * its succession chain that is still offered, or that vendor's default.
 *
 * **The key is the half without which the setting is a trap.** A home that has
 * only ever had an OpenAI key still has `claude-opus-5-6` stored — it is the
 * default, and nobody chose it — so resolving on the offered list alone would
 * point every conversation at a vendor the hub cannot authenticate to, and
 * answer `ai_not_configured` on a home that is configured. So a stored choice
 * counts while its vendor is *usable*, and otherwise the hub falls back to the
 * vendor that is, at that vendor's own default.
 *
 * **And the loop has to read this, not the column.** That is the one bug the
 * mapper paid a release for: every surface that *reported* a model went
 * through `effectiveModel` while the call that picked one to run read the
 * stored value, so a hub ran a model every screen said it was not running.
 * `test/ai-model-choice.test.ts` pins both halves, for both agents.
 *
 * Answers `null` when neither provider can authenticate — the caller refuses
 * with `ai_not_configured`, which is the only honest thing left to say.
 */
export function effectiveAgentModel(
  stored: string | null | undefined,
  usable: UsableProviders,
): { provider: AiProvider; modelId: string } | null {
  const vendor = knownProviderOf(stored);
  if (vendor !== null && usable[vendor]) {
    return {
      provider: vendor,
      modelId: onOffer(vendor, stored, AGENT_MODELS[vendor].choices) ?? AGENT_MODELS[vendor].default,
    };
  }
  for (const provider of ['anthropic', 'openai'] as const) {
    if (usable[provider]) {
      return { provider, modelId: AGENT_MODELS[provider].default };
    }
  }
  return null;
}

/**
 * The model one chat asked for by name, when it can run on it right now —
 * otherwise `null`.
 *
 * **Narrower than `effectiveAgentModel`, on purpose.** That one answers "what
 * will this home's setting run on", and its answer to an id it cannot use is a
 * fallback, because a stored column nobody chose must never become a refusal.
 * A chat's own pick is a different thing: somebody chose it a moment ago from
 * the list this hub offered, so quietly running something else would be the
 * picker lying about what answered. So an id no agent can run, or one whose
 * vendor has no usable key, is `null` here — the route says so
 * (`409 model_unavailable`), and a revived conversation falls back to the
 * home's setting rather than to a vendor guessed by the resolver.
 *
 * **A retired pick is succeeded, as a home's setting is.** It used to be
 * `null` too, so updating a hub moved a chat somebody had put on Sonnet 5.5
 * onto the home's own model — Opus, at twice the price, or the other vendor's
 * — and refused the next message from an app still holding the older list. The
 * successor is the same vendor's and the same tier's, and it is not a silent
 * swap: the route writes the model that will run onto the person's row, and
 * the conversation's header names it.
 */
export function requestedAgentModel(
  modelId: string | null | undefined,
  usable: UsableProviders,
): { provider: AiProvider; modelId: string } | null {
  const offered = offeredAgentModel(modelId);
  return offered !== null && usable[offered.provider] ? offered : null;
}

/**
 * How hard the model works on one round.
 *
 * **It belongs to the turn, not to the conversation.** A transport is built
 * once and holds the message history, so an effort chosen there is chosen for
 * the life of the chat — and the same conversation is typed in the morning and
 * talked to in the evening (`spokenSessions`' own reasoning). A spoken round is
 * answered out loud while somebody stands there waiting, and a typed one is
 * read when it lands.
 *
 * **Three words, because it is one value sent to two vendors.** It goes
 * straight onto the wire — Anthropic's `output_config.effort` and OpenAI's
 * `reasoning.effort` — and the vocabularies are only the same where they
 * overlap, so a wider type here is a value one transport would send and the
 * other would be refused for, discovered as a 400 in somebody's kitchen rather
 * than by the checker. It carried `xhigh` and `max` for a while with nothing
 * setting them, which is the same trap one step from firing. Widening one is
 * deliberate work: check both vendors take the word, or give the transport
 * that cannot a mapping of its own.
 *
 * **And the words are the hub's.** A typed message may ask for its own round's
 * effort, and the home keeps one of its own for each agent — both from
 * `CHAT_EFFORTS`, as the routes validate it and `GET /hub` and
 * `GET /settings/ai` advertise it — so an app draws a picker for whatever this
 * hub says and never ships a vocabulary of its own.
 *
 * It lives here rather than beside the chat runtime that spends it because the
 * settings service stores the home's word, and this is the one module it may
 * import from the AI side.
 */
export type ChatEffort = 'low' | 'medium' | 'high';

/**
 * The hub's whole effort vocabulary, in the order an app draws it.
 *
 * Exactly `ChatEffort`, and the `satisfies` is what keeps it so: this is the
 * list a request is validated against and the list the hub advertises, so a
 * word added to one and not the other would be a picker offering something the
 * route refuses.
 */
export const CHAT_EFFORTS = ['low', 'medium', 'high'] as const satisfies readonly ChatEffort[];

/**
 * What a conversation works at when nothing chose otherwise — the default of
 * the home's own word for each agent, and so what every typed round ran at
 * before the home had one.
 *
 * `medium` against the mapper's `high`: a descriptor is cached against a
 * device model for ever, while a chat is many small rounds read the moment
 * they arrive. Named once here because the agents, the settings and the run
 * log all state it — several places for one number is the drift this avoids.
 */
export const AGENT_EFFORT: ChatEffort = 'medium';

/**
 * A stored word this build can send, or null.
 *
 * **Read, never trusted.** The column is written by the route, which validates
 * against `CHAT_EFFORTS` — but a newer build may have widened the list and
 * then been rolled back, and a word this build would put on the wire for a
 * vendor to refuse is worse than the default it falls back to.
 */
export function knownEffort(value: unknown): ChatEffort | null {
  return typeof value === 'string' && (CHAT_EFFORTS as readonly string[]).includes(value)
    ? (value as ChatEffort)
    : null;
}

/** Which provider has ever billed for this id, offered or retired. */
function knownProviderOf(modelId: string | null | undefined): AiProvider | null {
  if (typeof modelId !== 'string') return null;
  for (const provider of Object.keys(MODELS) as AiProvider[]) {
    if (Object.hasOwn(MODELS[provider], modelId)) return provider;
  }
  return null;
}

/** The Anthropic default, kept flat because the agent has always read it so. */
export const DEFAULT_MODEL = PROVIDER_MODELS.anthropic.default;

export function defaultModelFor(provider: AiProvider): string {
  return PROVIDER_MODELS[provider].default;
}

/**
 * The model a recognition run will actually use.
 *
 * A stored setting counts only while the model it names is still *offered*;
 * otherwise the run is given the first model along its succession chain that
 * is, and where there is none — a model this vendor's recognition list has
 * never offered anything after, like Sonnet — the vendor's default. Retiring a
 * model otherwise leaves the homes that had chosen it as the only homes still
 * running it — precisely the homes the retirement is for. Silently, too:
 * nothing on any screen would have changed.
 *
 * `GET /settings/ai` reports *this*, never the stored string, so an app never
 * draws a model the hub will not run.
 */
export function effectiveModel(provider: AiProvider, stored: string | null | undefined): string {
  return onOffer(provider, stored, PROVIDER_MODELS[provider].choices) ?? PROVIDER_MODELS[provider].default;
}

/**
 * The ids a recognition run may be set to, for the sentence a refused write
 * answers with. The offered list rather than every id `isSupportedModel`
 * accepts: a write naming a retired model is taken and succeeded, so listing
 * it as something recognition "runs on" would be false.
 */
export function offeredModelIds(provider: AiProvider): string[] {
  return PROVIDER_MODELS[provider].choices.map((choice) => choice.id);
}

/**
 * What to *call* a model that has already run.
 *
 * **Read back, never re-derived.** `effectiveModel` above answers "what will
 * run", which is a question about the offered list and moves when that list
 * moves. This answers "what did run", which is a fact and must not: a
 * conversation from last month names the model it was actually billed for,
 * even after that model has been retired and succeeded.
 *
 * So the label is the model's own row in `MODELS` — which every model this hub
 * has ever run keeps for exactly this — and a raw id only for one this build
 * has never heard of. It is asked **per provider**, because the label says who
 * ran what rather than merely whether the hub has ever heard of the id.
 *
 * It is the hub's job rather than an app's for the reason the model *list* is:
 * the apps render what the hub tells them instead of shipping names of their
 * own.
 *
 * `provider` is a plain `string` rather than `AiProvider` on purpose: this is
 * fed by a recorded column, and a provider a later build retires is exactly
 * the case the lookup below has to survive.
 */
export function modelLabel(provider: string, model: string): string {
  const known = provider === 'anthropic' || provider === 'openai' ? knownModel(provider, model) : undefined;
  return known?.label ?? model;
}

/** Server-side web search, billed per request rather than per token. */
export const WEB_SEARCH_USD_PER_REQUEST = 10 / 1000;

/**
 * Cache reads bill at ~0.1x the input rate on both providers, and cache writes
 * at ~1.25x. The hub caches its (large, static) system prompt, so counting
 * reads at the full input rate would overstate a run's cost several times over.
 * A model billed differently says so on its own row (`ModelPricing`).
 */
const CACHE_READ_MULTIPLIER = 0.1;
const CACHE_WRITE_MULTIPLIER = 1.25;

/**
 * Whether the hub will take this id at all — every model it has ever known,
 * offered or retired. A stored setting must never start 400-ing because a
 * build retired what it names; succession decides what actually runs.
 */
export function isSupportedModel(model: string, provider: AiProvider = 'anthropic'): boolean {
  return Object.hasOwn(MODELS[provider], model);
}

export function supportedModelIds(provider: AiProvider = 'anthropic'): string[] {
  return Object.keys(MODELS[provider]);
}

/** Token counts as the two APIs report them, all fields optional. */
export interface TokenUsage {
  input_tokens?: number | null;
  output_tokens?: number | null;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
  webSearchRequests?: number;
}

/**
 * Estimate what **one request** cost. A run or a conversation adds these up
 * request by request (`ModelPricing.longPrompt` is why it cannot add up tokens
 * instead). Used for the budget caps and for `status.lastRun.costUsd`; an
 * unknown model falls back to the most expensive known rates so a cap can only
 * ever trip early.
 */
export function estimateCostUsd(model: string, usage: TokenUsage): number {
  const price = priceOf(model);
  const input = usage.input_tokens ?? 0;
  const output = usage.output_tokens ?? 0;
  const cacheRead = usage.cache_read_input_tokens ?? 0;
  const cacheWrite = usage.cache_creation_input_tokens ?? 0;
  const searches = usage.webSearchRequests ?? 0;
  const readMultiplier = price.cacheReadMultiplier ?? CACHE_READ_MULTIPLIER;
  const writeMultiplier = price.cacheWriteMultiplier ?? CACHE_WRITE_MULTIPLIER;
  const tier = price.longPrompt;
  const long = tier !== undefined && input + cacheRead + cacheWrite > tier.aboveTokens;
  const inputRate = long ? price.inputPerMTok * tier.inputMultiplier : price.inputPerMTok;
  const outputRate = long ? price.outputPerMTok * tier.outputMultiplier : price.outputPerMTok;
  return (
    (input * inputRate +
      cacheRead * inputRate * readMultiplier +
      cacheWrite * inputRate * writeMultiplier +
      output * outputRate) /
      1_000_000 +
    searches * WEB_SEARCH_USD_PER_REQUEST
  );
}

/**
 * How far a spend cap stretches for the model a run is on.
 *
 * **The caps bound work, and they were set in dollars against one price.**
 * Every cap here — a recognition run's, an assistant conversation's, an
 * automations conversation's — was sized against Opus 5 at $5/$25, as "a run
 * that has spent this much has gone wrong". A model priced above that buys less
 * work for the same money, so on Fable 5.2 or GPT-6.3 Astra (both $8/$40) a
 * fixed cap would stop a perfectly healthy run at five eighths of the work it
 * allows everywhere else, and a paid run would end unfinished —
 * somebody would have chosen the most thorough model and got the least done.
 * So the cap scales with the price, by whichever of the two rates is further
 * above the reference, and never below 1: a cheaper model
 * gets the same dollar ceiling rather than a tighter one, because a cap is a
 * safety rail on spend and not a quota to be used up.
 */
export function budgetScale(model: string): number {
  const price = priceOf(model);
  return Math.max(
    1,
    price.inputPerMTok / CAPS_PRICED_AT.inputPerMTok,
    price.outputPerMTok / CAPS_PRICED_AT.outputPerMTok,
  );
}

/** Opus 5's list price — what every dollar cap in `src/ai/` was sized against. */
const CAPS_PRICED_AT: ModelPricing = { inputPerMTok: 5, outputPerMTok: 25 };

/**
 * Model ids do not collide across providers (`claude-…` against `gpt-…`), so a
 * caller that has a model in hand never has to say which provider it came from.
 */
function priceOf(model: string): ModelPricing {
  for (const provider of Object.keys(MODELS) as AiProvider[]) {
    const known = knownModel(provider, model);
    if (known) return known.price;
  }
  return mostExpensive();
}

/**
 * The dearest of every rate the table holds, each taken on its own. Not the
 * dearest *row*: Fable 5.1 and GPT-6 Astra tie on $10/$50 and differ fourfold
 * on a cached read, so which one the fallback landed on would have been
 * decided by the order the table happens to be written in.
 */
function mostExpensive(): ModelPricing {
  const prices = Object.values(MODELS)
    .flatMap((provider) => Object.values(provider))
    .map((known) => known.price);
  return {
    inputPerMTok: Math.max(...prices.map((price) => price.inputPerMTok)),
    outputPerMTok: Math.max(...prices.map((price) => price.outputPerMTok)),
    cacheReadMultiplier: Math.max(...prices.map((price) => price.cacheReadMultiplier ?? CACHE_READ_MULTIPLIER)),
    cacheWriteMultiplier: Math.max(...prices.map((price) => price.cacheWriteMultiplier ?? CACHE_WRITE_MULTIPLIER)),
  };
}
