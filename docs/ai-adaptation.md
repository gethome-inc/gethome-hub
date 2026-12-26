# AI device adaptation

This is **layer 3** of the "nothing is unsupported by default" model
([zigbee.md](zigbee.md) → "The three layers of device support"; design rule #6
in [architecture.md](architecture.md)). Layers 1–2 are static: typed
capabilities, then a generic **custom field** for every leftover parameter (so
nothing is unusable without a key — see [device-schema.md](device-schema.md)).
Layer 3 fills what remains: for the genuine gaps a **mapping agent** — a
tool-use loop on the Anthropic Messages API that can search and read the web —
researches the device and generates a mapping, turning "unsupported device"
into a one-time, self-healing event, and upgrading generic fields to typed
capabilities.

## When it triggers

1. A property has **no representation at all** (`uncovered`) — a shape even a
   generic field can't hold (composites/lists), or a device Z2M barely
   supports — or the static mapping yields **no capabilities**.
2. **At runtime**, a device publishes a payload key that neither the static
   profile nor an existing AI mapping declares — a new, uninterpretable
   parameter. The adapter debounces (~5 s), then **consults** the library
   grounded in the device's recent payloads. Each unknown key is asked about
   at most once per run.
   **Consulting, not regenerating, and that is a money rule.** This forced a
   fresh run once, which meant a model the hub had already recognised was
   recognised again every time one more property turned up — and the
   already-asked set is in memory, so every restart started the sequence over.
   Measured on one plug: four paid runs in an hour, each producing a mapping
   that covered whichever properties were in that run's samples. A model this
   hub knows now costs nothing to meet again; *upgrading* one is
   `POST /devices/:id/remap`, which is the owner pressing a button.
3. The owner explicitly requests `POST /api/v1/devices/:id/remap` — including
   to **upgrade** working generic fields into richer typed capabilities.

Parameters that already became generic custom fields do **not** auto-trigger
the AI: they are controllable as-is, so a device with only fielded leftovers
uses no agent runs.

**Without a configured credential nothing is sent anywhere** — the device
simply appears with whatever mapped statically (typed capabilities + generic
fields), flagged `needsReview: true` only if something is still `uncovered`.

## What can reach the agent, and what cannot

**The only input is a device.** The hub's broker carries a great deal that is
not one — permit-join requests, Zigbee2MQTT's own log, bridge status, the hub's
own commands — and an app can now watch all of it (`docs/api.md`, "Opt-in
streams"). None of that is ever researched at somebody's expense, and the rule
is enforced rather than merely observed:

- the agent's only caller is device adoption, driven by the retained
  `bridge/devices` registry;
- `notDeviceShaped()` (`src/ai/mapper.ts`) refuses anything without an IEEE
  address and a published schema, refuses the coordinator — which is the radio,
  not a device — and refuses a `bridge/…` name. `test/ai-boundary.test.ts` pins
  it;
- the system prompt says the same thing, so a run that somehow received
  something else refuses instead of inventing a mapping for a model that does
  not exist.

**And there is a switch.** `ai_enabled` is the owner's, deliberately separate
from whether a credential is stored: "stop spending my money on this for now"
and "forget my API key" have very different costs to undo, and deleting the key
used to be the only way to ask for the first. It defaults to on, so a hub
configured before it existed behaves exactly as it did. **It is this
subsystem's switch and nobody else's.** Both agents and the voice checked it for
a while, which meant a home that switched recognition off to save money could no
longer talk to itself under a switch both apps labelled as recognition's; they
do not read it now, and the settings answer repeats it as `mapping.enabled` so
an app can tell this hub from one that still did. It is checked in
`src/ai/lazy.ts` beside `hasKey` — so the module is not even imported — and
again in `resolveProvider()` for a mapper somebody constructed directly. An
explicitly requested run (`POST /devices/:id/remap`, `POST …/repair`) answers
`409 ai_disabled`, which is a different refusal from `409 ai_not_configured`
because an app has to be able to say which of the two a person needs to change.

## The mapping agent

Adaptation runs as a real agent, not a single model call: the hub drives a
tool-use loop, giving the model tools to research the device and iterate until
its mapping passes validation. Everything runs inside the hub process — no
subprocess, no second runtime.

There are two loops, one per provider, and they are the same run: the
guardrails, the step vocabulary, the `submit_mapping` tool and the
validate-and-resubmit rule live in `src/ai/agent-core.ts`, which imports no
SDK. `src/ai/agent.ts` is the Anthropic half, on the [Messages
API](https://platform.claude.com/docs/en/agents-and-tools/tool-use/overview)
(`@anthropic-ai/sdk`); `src/ai/openai-agent.ts` is the OpenAI half, on the
Responses API over plain `fetch`. The description below is the Anthropic one,
which is the default and the better-researched of the two; the differences are
named where they fall.

**What one run looks like** (`src/ai/agent.ts`):

1. The hub builds the whole **research brief** into the task message
   (`src/ai/prompts.ts`):
   - vendor/model/description and the full Z2M exposes tree
   - the device's recent raw payloads (the last 5)
   - what layers 1–2 already produced — capabilities per endpoint, generic
     fields, and the `uncovered`/`unmapped` lists
   - the device's likely **zigbee2mqtt.io page URL**, derived from the model
     string. This is load-bearing rather than a convenience: the server-side
     `web_fetch` tool will only fetch URLs that already appear in the
     conversation, so a page the hub does not name is unreachable however
     well the model guesses it. **The OpenAI loop has no fetch tool** — there
     is no hosted equivalent, and giving the hub one would break the promise in
     [Privacy](#privacy) — so it is told to search for that page instead.
   - **one sentence saying that some absences are deliberate.** The static
     mapper drops a fixed set of telemetry, and those properties are then
     absent from all three lists above — so a model reading the exposes tree
     meets parameters that appear nowhere while `uncovered` says nothing needs
     it. That is the message being untrue, and it is the only part the hub has
     to fix; *what to do about it* is the model's judgement and is deliberately
     not pre-chewed.
     **Two earlier versions of this were worse and are worth not repeating.**
     The first listed the hidden properties per device and told the agent never
     to touch them — which would have refused the one genuinely useful thing a
     run had done for that plug, since the list is applied without knowing the
     device and cannot tell mains voltage on a metered plug from battery
     voltage on a door sensor. The second kept the list and softened it to a
     judgement, which was correct and still more than the hub needs to say.
   - **what an empty answer looks like, when there is nothing to add.** Layers
     1–2 place most devices completely, and an owner pressing *Work it out
     again* on one of those starts a run anyway; the schema needs at least one
     endpoint and `submit_mapping` is the only answer channel, so a model with
     nothing to add had to invent something — and both vendors did, in the two
     ways available: restating fields that already existed, and declaring
     fields for hidden diagnostics plus a property the device has not got.
     With `uncovered` empty the task message now asks for a genuine *upgrade*
     or the hub's own mapping back unchanged, and says that padding it is the
     wrong move.
2. The model researches with the **server-side** `web_search_20260209` and
   `web_fetch_20260209` tools. They execute on Anthropic's infrastructure, so
   the hub itself needs no egress beyond `api.anthropic.com`. The prompt sends
   it to the device's Zigbee2MQTT page first and treats that page as **the
   source of truth when it works**: those pages are generated from the same
   zigbee-herdsman-converters definition that produces the payloads this hub
   receives, so a page that loads, is the right device, and covers the
   properties in question settles them — the agent is told to stop there and
   submit rather than spend searches corroborating it. Searching further is
   for the three ways that page can fail: a 404 (the URL is derived from a
   model string, and the real page may be named differently), the wrong
   device, or a page that says nothing about the property in hand. Then it
   searches the vendor and model, then the property or enum itself, falling
   back to the converters source, the vendor's documentation, and Home
   Assistant / ZHA discussions. Either way it is told to leave a property out
   (or give it a `customField`) rather than invent a unit.
3. The **only client-side tool, and the only way to answer**, is
   `submit_mapping`. Its `input_schema` is generated from the live descriptor
   zod schema, so it cannot drift from what the mapper accepts — and because
   the whitelisted canonical state paths are a zod enum inside that schema,
   the model receives them without a separate reference file. The handler
   re-validates with the schema plus sanity checks and returns any problems
   as a tool error, so the model fixes its descriptor and resubmits within
   the same run. It is deliberately **not** a `strict` tool: strict tool use
   constrains the shape but cannot express the semantic rules (a declared
   capability needs a rule that feeds it, `primary` has to be one of the
   capabilities), so a real error message is worth more than a narrowed
   schema. Prose is not an answer — a run gets two reminders, then ends
   without a mapping.
4. **Guardrails**: at most 40 turns, a per-run cost cap computed from token
   usage (`src/ai/models.ts`), a 10-minute wall-clock watchdog, one run at a
   time hub-wide, and concurrent requests for the same device model share a
   single run.

**The Anthropic turn is streamed, and that is a requirement rather than a
preference.** The SDK refuses a *non-streaming* request whose `max_tokens`
could take the generation past the API's ten-minute ceiling — the line falls at
21,333 output tokens and `MAX_OUTPUT_TOKENS` is 32,000 — so `messages.create`
threw `Streaming is required for operations that may take longer than 10
minutes` before a single request reached the network. Worse than the outright
failure was its shape: the refusal carries no HTTP status, so `classifyApiError`
read it as a transport problem, and a run that could never work armed the
backoff gate and retried for ever with the real cause behind a retry timer —
exactly what `errors.ts` warns about arming a gate over the hub's own bug.
`messages.stream(…)` + `finalMessage()` collects the same `Message`, so nothing
else in the loop changes. `test/ai-agent.test.ts` pins it, and its SDK mock
reproduces the guard: the old mock stubbed `create` with a bare `vi.fn()`, which
is more permissive than the real client, which is why a whole suite passed over
an agent that could not make a request.

**A turn the model's safety classifiers decline is asked again of another
Claude, in the same request** (`fallbacks: "default"`, through
`client.beta.messages`; `src/ai/anthropic-fallback.ts`). Researching a door
lock, an alarm panel or a camera reads like security work often enough that the
`cyber` classifier is a real cost here, and the rescue happens server-side: the
API runs the declined turn on the Claude it recommends for that kind of refusal
and returns that model's answer. What the declined model began before the
hand-over — its thinking, a call it started — is neither run nor sent back,
each attempt is priced at its own model's rates (`usage.iterations`), and the
run's steps say which model answered, since the run log names the model the
home chose. A request the API refuses *because of the field* is sent once more
without it and the field is not sent again by that process, so a retired beta
costs a hub its fallback rather than device recognition. Only a refusal the
whole chain declines ends the run.

**Two cache breakpoints, which is what an agent loop asks for.** The explicit
one sits on the system prompt and covers the tool definitions with it (tools
sort ahead of system in the cached prefix) — the large, byte-identical prefix
every turn of every run shares. The top-level `cache_control` field then places
a second on the last block of `messages`, and that is the half that was missing:
this conversation carries the whole of the model's research and grows for up to
40 turns, so without it every turn re-sent all of it at full input price.

The result is still **data, not code**: whatever the model submits is
re-validated by the mapper and interpreted rule-by-rule exactly like any
other MappingDescriptor. Model output is never executed.

### Why not the Claude Agent SDK

This ran on the Claude Agent SDK until [the move described
below](#the-move-off-the-claude-agent-sdk), and on paper that was the better
fit — it brought its own agent loop, file tools and permission model. What it
also brought was a 276 MB native `claude` executable, which was **74% of
everything a hub downloads** and a ~315 MB subprocess per run. Only ~91 MB of
that is anonymous memory; the other ~224 MB is the binary's own pages mapped
in from disk, which the kernel evicts under pressure and re-reads. On a
Raspberry Pi Zero 2 W that does not end in an OOM kill — it ends in
thrashing, re-reading a 276 MB executable off an SD card inside a cgroup
already at its `MemoryHigh` mark. Measured under a 200 MB cap on an NVMe
machine, a trivial invocation took 1.9× as long with 1.1M reclaim events; at
100 MB it stopped making progress entirely. AI adaptation was therefore
installed-but-unusable on the smallest board the hub supports.

## Bring your own account

A member connects the home's own account in the app
(`PATCH /api/v1/settings/ai`) with an **API key**, and usage is billed per token
to that account. Two providers are accepted and they do different jobs:

| provider | key | what it does |
|---|---|---|
| Anthropic | `sk-ant-api…` from [platform.claude.com](https://platform.claude.com) | recognises unknown Zigbee devices — everything in this document |
| OpenAI | `sk-proj…` from platform.openai.com | draws [device portraits](api.md#device-portraits), and can recognise devices too |

A home may configure either, both, or neither. With both, which one recognises
devices is a stored choice (`mappingProvider`); with one, there is nothing to
choose. `docs/api.md` is canonical for the wire.

**Any member may do this**, not only the owner. `hub.ai` was owner-only until
a real hub showed what "owner" means here — Studio claims a hub as *the Mac*, so
the owner is a laptop in a drawer and every phone joins by invite. Guest is where
the line falls: a key is money, and somebody staying the weekend has no business
spending it.

> **Claude subscription tokens are no longer accepted.** The Agent SDK could
> authenticate with an `sk-ant-oat…` token minted by `claude setup-token`;
> the Messages API cannot, and that is the one thing this move cost. The hub
> refuses such a token at `PUT /settings/ai` with a message naming what to
> paste instead, and a hub that still has one stored reports
> `legacySubscriptionToken: true` and skips runs with an `auth_failed` status
> rather than failing with an unreadable 401.

The wire format — every field optional, absence meaning "leave this alone", so
one route carries two credentials without either disturbing the other:

```
PATCH /api/v1/settings/ai
{ "anthropicApiKey"?: "sk-ant-api…", "openaiApiKey"?: "sk-proj…",
  "anthropicModel"?: "claude-…", "openaiModel"?: "gpt-…",
  "mappingProvider"?: "anthropic" | "openai",
  "clear"?: "anthropic" | "openai", "enabled"?: true }
```

The answer's shape, and why each half is there, is in
[api.md](api.md#the-ai-settings-answer). `PUT /settings/ai` is unchanged for
apps that have not moved, and an `authType` field from an older one is accepted
and ignored rather than rejected, so a Studio build mid-rollout keeps working.

The keys are told apart **by their prefix** rather than trusted to the field
they arrived in: with two secure fields on one screen, pasting into the wrong
one is the ordinary mistake, and "that is an Anthropic key" is a far better
answer than a 401 from the wrong vendor an hour later.

The secret is encrypted with the hub's local AES-256-GCM secret, stored in
the hub's database, never returned by any API, and used only to run the
mapping agent.

**Model.** Default **`claude-opus-5-6`** (Opus 5.6) on Anthropic, with
**`claude-fable-5-2`** (Fable 5.2) offered above it, and **`gpt-6.2-sol`** (GPT-6.2 Sol) on
OpenAI, with **`gpt-6.3-astra`** (GPT-6.3 Astra) offered above Sol — every one pinned as an
explicit id rather than a floating alias, so no vendor can re-point what a home
runs without somebody here deciding to. The choice is an allowlist, not a free
string (`src/ai/models.ts`), because the research tools have model floors —
Anthropic's `_20260209` tools only exist on Opus 4.6+ and Sonnet 4.6+, so
pointing the hub at Haiku 4.5 or a 4.5-era model would not degrade the run, it
would 400 it. The allowlist is every model this hub has ever run: Fable 5.2
and 5.1, Opus 5.6, 5.5, 5, 4.8, 4.7 and 4.6, Sonnet 5.6, 5.5, 5 and 4.6, Haiku 5.5, GPT-6.3 Astra,
GPT-6.2 Astra and Sol, GPT-6.1 Sol and Terra, GPT-6 Astra, Sol and Luna, GPT-5.6 Sol and Terra, and `gpt-5.6` —
the bare OpenAI alias, accepted because a hub that stored it must not be told its setting
is invalid, but never offered as a choice.

**Opus 5.6 and Fable 5.2 need Anthropic's 30-day data retention**, which is the
ordinary arrangement for an API key. A key from an organisation with a
zero-retention agreement is refused both with a 400, so a home on one runs its
agents on Sonnet 5.6, which has no such condition, and its device recognition on
OpenAI.

**The apps do not ship that list.** `GET /settings/ai` carries
`providers.<name>.models` — id, label, one-line note, one `recommended` — and
the apps render it, the same rule `GET /permissions` follows. A model is added
or retired on the hub alone.

**Recognition offers strong models only — never a tier cheaper than its
default.** It was briefly two tiers per vendor, the thorough one and the cheaper
one, until the cheaper one was tried on a real device. Sonnet 5 repeatedly
submitted descriptors the `submit_mapping` handler had to bounce, and the run
that did finish named `custom` as an outlet's primary capability, which is the
one value that renders as no control at all: a paid run whose result was a dead
tile on a working smart plug. A wrong mapping is worse than an expensive one in
a way that is easy to underestimate, because the descriptor is cached per device
*model* — it silently shapes every unit of that device the home ever meets until
somebody notices and remaps. Saving a few cents on a job that runs a handful of
times in a hub's life is the wrong trade for that. That argument is about
*cheaper* models and says nothing against a more thorough one, so Anthropic's
list is Opus 5.6 with Fable 5.2 above it and OpenAI's is GPT-6.2 Sol with GPT-6.3
Astra above it, while Sonnet, Haiku, Terra and Luna — all offered to the agents — are
on neither vendor's recognition list.

**A stored model counts only while it is still offered, and a retired one is
succeeded** (`effectiveModel`). Retiring a model otherwise leaves the homes
that had chosen it as the only homes still running it — exactly the homes the
retirement is for — and silently, since nothing on any screen would have
changed. So every model the hub has known names the model that replaced it
(Opus 5 → Opus 5.5 → Opus 5.6; Sonnet 5 → Sonnet 5.5 → Sonnet 5.6; Fable 5.1 → Fable 5.2; GPT-5.6 Sol
and the alias → GPT-6 Sol → GPT-6.1 Sol → GPT-6.2 Sol; GPT-6 Astra → GPT-6.2 Astra →
GPT-6.3 Astra;
GPT-5.6 Terra → GPT-6.1 Terra), a run is given the first model along that
chain which is still offered, and only where there is none the vendor's default.
It is resolved on every read and **never written back**: updating the hub is all
it takes, with no migration and nothing for its owner to do, and the previous
build — which `install.sh` falls back to when a new one fails its health check —
still reads the column exactly as it was written. `GET /settings/ai` answers the
model that will *run*, never the string in the column. A write naming a retired
model is still accepted rather than 400-ing an app that has not shipped an
update; it simply resolves to its successor. The allowlist stays broader than
`models` for a second reason too: `ai_runs.modelId` rows recorded months ago
still have to price and be named correctly when a run log is read back.

**Effort is `high` on both providers and is not exposed.** Adaptation is
reasoning-heavy and runs a handful of times in a hub's life, so that is the
level worth paying for; the cost lever a person can actually calibrate is the
model. Two settings for one decision would be one too many, and the second is
the one nobody can judge.

**Cost.** A typical adaptation run costs cents, bounded by the per-run cap.
Neither API reports what a run cost, so the hub prices its own token usage
against list prices (input, output, cache reads at 0.1× — 0.05× on Opus and
Sonnet 5.5 and 5.6, GPT-6.3 Astra, GPT-6.2 Astra and Sol and GPT-6.1 Sol and Terra, and 0.025× on Fable 5.1 and 5.2, each of which says so on its
own row — cache writes at 1.25×, web searches at $10/1000) and
`status.lastRun.costUsd` is an **estimate**. **It is priced one request at a
time and then added up**, never from a run's token totals: GPT-6 bills a prompt
past 272K tokens at 2× input and 1.5× output, and Haiku 5.5 one past 100K at 5×
everything, for that whole request — and a run re-sends its whole conversation
every turn, so its totals cross either line long before any one prompt does. An
unknown model falls back to the most expensive known tier, so the cap can only
ever trip early. **The cap is in the run's own model's dollars**: $2 was sized
against Opus 5's $5/$25, and a model priced above that — Fable 5.2 and GPT-6.2
Astra at 1.6 times it, GPT-6 Astra (no longer offered) at twice — gets it stretched by the same factor (`budgetScale`), so
choosing the most thorough model buys a more thorough run rather than one cut
off part way through the work. A cheaper model keeps the same $2 ceiling rather than a
tighter one. OpenAI reports cached input and cache writes *inside* the input
count, so both shares are subtracted out before each is billed at its own rate —
otherwise a cache write would be counted twice.

## When the account fails: taxonomy & backoff

Agent runs can fail for reasons that have nothing to do with the device.
The hub classifies them (`src/ai/errors.ts`) and reacts accordingly.

The **HTTP status is now the primary signal** (`classifyApiError`). Under the
Agent SDK it could not be: failures arrived as subprocess output with the
status code lost somewhere in the middle, so everything was regex-matched
against error text. That fallback still exists for the two cases a status
cannot separate, but it is no longer the main path.

| `status.lastError.kind` | Typical cause | Detected via |
|---|---|---|
| `rate_limited` | API 429 / too many requests | HTTP 429 (+ `retry-after` when present) |
| `usage_limit` | an account usage or spend cap is exhausted | HTTP 429 whose body names a cap, reset time parsed when present. **Explicit rate-limit wording wins**: OpenAI's ordinary 429 says "Rate limit reached for …", and reading that as an exhausted cap would wait for a reset a minute away and tell the owner their month was spent |
| `auth_failed` | invalid/revoked key, or a stored subscription token | HTTP 401/403; also raised before any request when the saved Anthropic credential is a legacy subscription token |
| `billing` | API credit exhausted | HTTP 402, or a 400 whose body is really a credit problem |
| `overloaded` | API 529 / capacity | HTTP 529 or any 5xx |
| `network` | transport failures, unclassified errors | a throw that never reached HTTP |
| `aborted` | the hub's own 10-minute watchdog fired | watchdog |

A **400 is deliberately not in this table**: a malformed request is the hub's
own bug, and arming a backoff gate over it would hide it behind a retry
timer. It surfaces as a failed run instead.

All of the kinds above are **transient**: nothing is cached, the device keeps
its static mapping (and `needsReview` if applicable), and a **backoff gate**
opens — no further runs are attempted until it expires. The gate uses the
provider's reset time when one was communicated (a `retry-after` header
usually carries one), otherwise an escalating ladder
(1 min → 5 min → 30 min → 2 h). Any *completed* run — even one whose
descriptor was rejected — proves the account works and clears the gate.

**The gate names the credential it was armed against**, and retires itself the
moment that credential moves: provider, model, or the key itself. Without
that, the judgement "this account is unavailable" outlived the account — an
owner who met `auth_failed`, went and fixed their key and came back found a hub
that would not run for up to two hours, at the one moment a gate meant to
protect them is only in their way. It also made a failure on one provider
silence the other, which is precisely the switch an app tells somebody to
reach for. Keying it needs no channel from the settings routes to keep in step:
the gate simply asks, when it is about to refuse, whether it is still about
this hub's credential.

**And an explicit run is never gated at all.** Pressing *Work it out again* is
a person saying "try it now", and it is the whole of how somebody recovers:
change the key or the model, come back, press the button. A gate that answered
that with silence would be indistinguishable from a button that does nothing.
The flag travels all the way to the check rather than being settled where the
button is pressed, because runs are serialized hub-wide — one already queued
can arm the gate in between.

The current state is always visible on `GET /api/v1/settings/ai` as
`status.lastError` / `status.lastRun`, so the apps can show "AI paused:
usage limit — resets 23:00" instead of failing silently.

Distinct from all of the above: a run that *completes* but produces an
**invalid descriptor** is cached as `rejected` (no re-ask for that device
model until an explicit remap), and a run where the agent gives up (out of
turns/budget, no submission) is simply logged and retried on the next
natural trigger. Only descriptors are ever cached — never account failures.

**A run is a loop, not a request, and the log is shaped like one.** One
recognition is up to `AGENT_MAX_TURNS` (40) request/response **rounds** against
the provider: the hub sends the conversation, the model answers — often by
running a hosted web search, or by calling `submit_mapping` — the hub appends
the result and sends again. Most runs are a handful of rounds; the forty is a
ceiling so a confused run cannot spend all day. That is why a failed round
followed by a successful one is the ordinary shape of a working run rather than
an oddity, and why anything that records what was said has to record it per
round.

**What a run said can be kept, and it is off unless the owner asks.** The rule
above — a summary, never a transcript — is what every run obeys forever, and it
has one deliberate exception, because a refusal is often about the *request*: a
model that will not take a parameter, a key that names no workspace. Switch
`recordExchanges` on (`PATCH /settings/ai`) and each round is written to
`ai_run_exchanges`, readable at `GET /ai/runs/:id/exchanges`.

Five rules hold it up.

- **Off costs nothing.** The switch is the presence of `AgentRunContext.onExchange`,
  not a flag a handler checks, so a run nobody asked about never walks a
  content block and never builds a string — the `MqttObserver` stance, where
  watching costs nothing when nobody is watching.
- **A round records what it *added*, never the conversation so far.** An agent
  loop resends everything every turn, and the system prompt and the
  `submit_mapping` schema alone are 9.9 KB and 6.7 KB of that — on *every*
  round. Recording each request whole would write them forty times and make the
  last round the size of the run. So the configuration and the system prompt
  are carried once, on round 1, and each later round carries only the messages
  it appended.
- **It is main data, not bodies.** Each side is a list of labelled, excerpted
  parts (`{kind, label, text?, bytes?}`) — a role, a tool call, a search query,
  a stop reason, a refusal — which is both what a person can read and a
  fraction of what the wire carried. `kind` is an open string: each provider
  names the parts of its own protocol and an app that meets a new word renders
  it rather than failing to draw the round. A cut part carries `bytes`, what it
  weighed whole, so an app never asserts a constant from this repository.
- **Nothing carries a credential.** Request *bodies* only, never headers, and
  neither provider puts a key in a body.
- **It can never end a run.** Recognising the device is the job; this is a
  convenience. Building the parts means walking a vendor's content blocks, so
  the distillation, the excerpting and the callback all sit under one `catch`
  inside `record()` — which is why it takes a thunk rather than a value.

Bounded at both ends like the activity log and the reading history: **seven
days** and a row cap, whichever bites first. The age bound is the one that
matters — somebody switches this on because something is wrong *now*, and a
week later the answer is either found or no longer interesting. Rows are
written once, with the run, rather than per round (the `STATE_FLUSH_MS` rule),
and a pruned run takes its rounds with it.

**A failed run is recorded in words somebody can act on** — the *name a
failure, don't just relay it* rule the Zigbee diagnosis holds, applied to the
run log. An SDK error's `message` is the HTTP status with the whole response
body glued to it, so a device row read
`400 {"type":"error","error":{"type":"invalid_request_error","message":"…"}}`:
three quarters punctuation, with the one sentence that says what to do buried
in the middle. `describeRunFailure()` (`src/ai/errors.ts`) digs out the
provider's own sentence, and for the refusals that are really *settings* it
adds the fix and records the kind as `config` — an identity-linked Anthropic
key, one created without a workspace, is refused on every request because such
a key must name the workspace it acts in and the hub sends no such header. The
three rules are the diagnosis module's: most-specific-first, an unrecognised
failure is still reported (with its envelope stripped and nothing guessed
about it), and nothing here throws — it runs inside the catch of a run that has
already failed. `errorKind` is an open string, so an app that meets a new word
falls back to showing the message.

## Privacy

When a mapping is generated, the following leaves the machine:

- the device's *published schema* — its Zigbee2MQTT exposes definition and
  vendor/model/description strings — plus up to the last 5 raw state payloads
  of that device, sent to the configured provider as the agent's task;
- **web searches and page fetches** the model chooses to run, containing the
  device's vendor/model/property names (it is instructed to include nothing
  else), which reach the search backend like any web search.

Searches execute **server-side, on the provider's infrastructure**, and on
Anthropic so do page fetches — so a hub configured for Anthropic needs no
outbound access beyond `api.anthropic.com` (drawing a portrait is
`api.openai.com` too).

**On OpenAI the hub makes one further kind of request, and this is the whole
of it.** OpenAI's hosted tool set has search and no fetch equivalent, which
left that provider reading search snippets at the one point in a run where a
wrong unit gets cached against a device model for ever. So the OpenAI loop
carries a `fetch_page` tool the **hub itself** performs (`src/ai/page-fetch.ts`),
and the promise above narrows accordingly: during a recognition run, on a hub
configured for OpenAI, the hub may also connect to **`zigbee2mqtt.io` and
`raw.githubusercontent.com`, and to nothing else**. Outside a run, or with no
key, or on Anthropic, it opens neither.

Nothing about *what* leaves changed: a URL naming a public device model, no
device data, no home data. What changed is who dials.

**Two hosts rather than a fetch tool, because of where the hub sits.** The URL
comes from model output and the machine performing the request is inside
somebody's home network, with an unauthenticated health route of its own — a
general fetch tool is a request-forgery primitive aimed at the LAN, dressed up
as research. Five guards, each closing a different way past that: https only;
the host matched exactly or as a subdomain *with the dot* (`endsWith` would
accept `evil-zigbee2mqtt.io`); redirects followed by hand and re-checked every
hop, since `fetch` follows them itself and an allowed host answering
`302 http://10.0.0.1/` would walk straight past the list; the resolved address
required to be public, because an allowlist on a *name* is only as good as the
resolver behind it; and bounded bytes with one deadline. `test/ai-page-fetch.test.ts`
pins each of them, asserting that a refused URL produces **no request at all**
rather than a refusal after the fact.

What comes back is untrusted text, and is treated as such: it is model input,
never hub input, and the only thing a run can ultimately produce is a
`MappingDescriptor` that zod validates and the interpreter *interprets* — the
hub never executes model output.

**The system prompt is built per provider so it can say all this.**
`mappingSystemPrompt(provider)` differs in exactly one paragraph, the research
instructions. The bug it was written for is worth keeping: one shared prompt
told an OpenAI run to `web_fetch` the device's page first, called that page the
source of truth, and then told it not to spend searches confirming what it had
already read — three instructions about a tool it did not have, at the exact
point in the run where research is decided. The paragraph still differs now
that both providers fetch, because this tool has a different name and, unlike
Anthropic's, a boundary the model has to be told about or it will try to read a
search result and be refused.

**The Responses API stores no application state for a mapping run.** The loop
sets `store: false`, explicitly requests `reasoning.encrypted_content`, and
echoes those opaque items on the next turn. That keeps reasoning context across
a tool call without creating a retrievable Responses conversation; account data
handling remains subject to the OpenAI API data controls.

**The system prompt is the first `developer` item of `input`, never top-level
`instructions`** — in this loop, in the agents' chat transport and in the
request that names a conversation (`developerMessage`, `src/ai/openai-wire.ts`).
From GPT-6.2 on, the Responses API appends `instructions` *after* `input` and
bills them at the uncached rate on every request, however often they repeat;
this prompt is ten kilobytes resent on every turn of a run of up to forty, so
the field would have made the one part of the request that never changes the
one part never cached. At the head of `input` it is where OpenAI's prompt
caching guide puts reusable instructions, and every earlier model reads it
exactly as it read the field. The same release drops the reasoning carried with
an earlier item when that item is edited, which nothing here does: a run is
only ever appended to.

A mapping run sends no home names, member names, tokens, or any other hub data
— and, since the hub gained a traffic inspector, it is worth saying explicitly
that **none of that traffic is an input either**: see "What can reach the
agent, and what cannot" above. Without a configured credential, or with the
switch off, nothing is sent at all. That is recognition's promise, not the
hub's: the assistant, the automations agent, the voice, portraits and room
pictures send more,
because they have to, and the [privacy policy](https://gethome.me/privacy#ai)
lists what each of them sends.

## What it says about a panel

A run ends with a second, optional judgement: whether the page an app draws by
itself — a switch, sliders, a chart for every reading, a row for every setting —
does this device justice, or whether a [panel](panels.md) made for it would. Where
it would, `submit_mapping` takes a `panel` beside the descriptor: a title, a
sentence for the owner, and a brief for the agent that would make it. It is on the
device as `recognition.panel`, and that is all that happens: nothing is made, or
spent, until somebody asks.

It is kept in a column of its own and never in the descriptor, which is a strict
document an older build has to go on reading after a rollback; and advice that
isn't shaped right is dropped rather than costing the mapping it came with.

## What the agent produces: MappingDescriptor

The agent must submit a **declarative** document through the `submit_mapping`
tool (schema-constrained at the tool boundary, zod-validated again by the
mapper — it is interpreted, never executed):

```json
{
  "version": 1,
  "endpoints": [{
    "endpointId": 1,
    "deviceKind": "light",
    "capabilities": ["onOff", "level"],
    "primary": "onOff",
    "stateRules": [
      { "property": "state", "to": "onOff",
        "transform": {"kind": "enumMap", "map": {"ON": 1, "OFF": 0}} },
      { "property": "dim_level", "to": "level.current",
        "transform": {"kind": "scale", "fromMin": 0, "fromMax": 1000, "toMin": 1, "toMax": 254} }
    ],
    "commandRules": [
      { "intent": "power", "property": "state",
        "transform": {"kind": "boolMap", "whenTrue": "ON", "whenFalse": "OFF"} },
      { "intent": "setLevel", "property": "dim_level",
        "transform": {"kind": "scale", "fromMin": 1, "fromMax": 254, "toMin": 0, "toMax": 1000} }
    ]
  }]
}
```

- **stateRules** run device → canonical: payload property (dotted paths
  supported) → one of the whitelisted canonical state paths, through a
  transform (`identity`, `multiply`, `scale`, `celsiusToCenti`,
  `invertPercentTo100ths`, `boolMap`, `enumMap`). The string-typed
  `event.action`/`event.button`/`event.gesture` paths adapt vendor event
  enums into the event capability; writing any of them auto-stamps
  `event.at`.
- **commandRules** run canonical → device: intent value → payload key
  (+ optional `constPayload`), with `enumMap` reversed automatically.
- **customFields** are the universal fallback: for a parameter that fits no
  typed capability, the agent declares a generic control
  (`{id, label, control: toggle|slider|select|value, settable, …}`) instead of
  forcing a wrong mapping. The `id` is the payload property; the hub reads the
  value straight from it and writes it back through `setCustomField` — no
  stateRules needed. This is what lets the AI make *any* device controllable,
  not only devices that happen to fit the typed schema.
- Multi-endpoint devices declare several endpoints (`state_l1` → endpoint 1,
  `state_l2` → endpoint 2, …).

The descriptor **overlays** the static exposes mapping: the hub keeps running
its built-in rules and applies the descriptor's rules on top (the descriptor
wins on conflicts, endpoint structures are merged, and a typed mapping
supersedes the static generic field for that property). The agent is asked to
map what the static mapper left generic — upgrading fields to typed
capabilities where one fits, and covering anything still `uncovered`.

**The one thing the overlay may not do is take a capability away, and
`primary` is where that bites.** Capabilities merge as a union, so a descriptor
can only ever add to what the static mapper found — but `primary` is a single
field, and it was overwritten with whatever the agent named. `primary` is what
every app draws the device's tile from (a switch, a dimmer, a reading), and
`custom` is layer 2's generic catch-all, which renders as *no control at all*.
So a mapping that named `custom` as its primary turned a working smart plug
into a dead grey tile in the phone app while the hub went on reporting the
device perfectly online and `onOff` sat in `capabilities` untouched — nothing
but that one word had moved. Observed on an Aqara SP-EUC01, and it is exactly
what "everything worked until the AI mapped it" looks like from the sofa.
`mergedEndpoints` therefore takes the agent's `primary` only when it neither
demotes a typed capability to `custom` nor names a capability the merged
endpoint does not have — the second guard is not paranoia either, since a
primary with no state behind it is a tile bound to nothing. The agent is still
free to *promote*: a `custom` primary upgraded to `onOff` is the whole point of
layer 3, and only the demotion is refused.
`test/integration/zigbee-adapter.test.ts` pins it.

Validation is layered: the `submit_mapping` tool schema constrains generation
→ the tool handler zod-parses and sanity-checks (unique endpoints, primary ∈
capabilities, every rule's target path belongs to a declared capability) and
bounces failures back to the agent for an in-session retry → the mapper
re-validates the final submission. A descriptor that still fails is cached as
`rejected` and the device stays in needs-review.

## The library: caching, carrying and repairing

Accepted descriptors are cached in the `ai_mappings` table keyed by a sha256 of
the device's canonical schema (vendor + model + exposes; `exposesHash()` lives
with the exposes mapper, because it is a property of the device's published
schema rather than of AI). Every further device of the same model maps
instantly and for free, across renames and re-pairings.
`POST /devices/:id/remap` invalidates and regenerates — and because it is
explicit, it drops a `rejected` row too, which is what makes "the model was too
weak, try a better one" a thing somebody can actually do. It answers as soon as
the run has started rather than when it ends; `docs/api.md` has the shape.

That cache is now a **library** with five routes over it
(`src/ai/library.ts`, `docs/api.md`). Three things it makes possible that the
cache alone did not:

- **Carrying knowledge between hubs.** A hub that was reinstalled used to ask
  the agent about every device again. Download the entry, upload it to the
  other hub.
- **Bringing your own.** A hand-written descriptor, or one copied from a device
  a firmware revision away, is uploaded the same way. A mismatched
  `exposesHash` is accepted and flagged rather than refused — that case is the
  point.
- **Repairing instead of discarding.** A descriptor the hub refuses is stored
  *with its problems*, and `POST …/repair` hands both to the agent with a
  prompt that says fix what is named and leave the rest alone. "Invalid, try
  again" is a dead end for somebody who cannot read a validation path, and the
  research is already in the file.

`source` (`ai` | `imported`) and `status` (`generated` | `rejected`) are
separate columns on purpose: an imported descriptor can be broken and a
generated one can be perfect, and the offer to repair depends on both.

A cached `rejected` entry is never re-asked automatically — that is what stops
the hub re-running the agent against a model it cannot get right — but `repair`
bypasses the cache by construction, because a rejection is exactly what it is
there to fix.

## The run log

One row per run in `ai_runs`, served by `GET /api/v1/ai/runs` and streamed live
on the `ai` WebSocket channel: what was sent, every `web_search` query, every
`web_fetch` URL, what was submitted and why it was refused, plus cost, turns
and duration.

A row carries `effort` and `via` beside `provider`/`modelId` — what the run
worked at, and how it was asked for. A mapping run is always `high` and always
has a null `via`: nobody typed or said anything, a device arriving on the
network is what starts it. The conversational surfaces are where the pair
earns its keep — see [assistant.md](assistant.md).

It is a **summary, never a transcript.** Model prose is the largest thing a run
produces and the least useful to read later, so it is not stored. Bounded at
both ends — 40 steps per run, 250 runs retained, `detail` truncated at 2 KB —
which keeps it small on a machine whose disk is an SD card.

Before it, the hub recorded exactly two facts under one settings key (the last
run and the last error), so once a second device had been adopted there was no
answer at all to "why does this one need review?" or "what am I being charged
for?". Everything the agent did lived in a log line on a machine nobody is
looking at. The live stream matters for the same reason: adopting an unknown
device takes minutes and used to produce no output until it was over.

## Implementation map

Everything lives in `src/ai/`; the module never imports the API or adapters
(it implements the `ZigbeeAiAssist` interface the Zigbee adapter defines):

| File | Role |
|---|---|
| `descriptor.ts` | The MappingDescriptor DSL: zod schema, sanity checks, and the interpreter (`applyStateRules` / `buildCommandPayload`). Dependency-free; unchanged by the agent — output is data, not code. |
| `agent-core.ts` | Everything about a run that is not one vendor's API: the guardrails (turns, cost cap, watchdog, output ceiling, effort), the `AgentStep` vocabulary, the `submit_mapping` schema and description, `evaluateSubmission`, and the `MappingProvider` seam the mapper (and tests) use. **Imports no SDK** — which is what stops a hub configured with only an OpenAI key loading the Anthropic one to satisfy an import chain. |
| `agent.ts` | The Anthropic loop, on the Messages API: the tool set (`web_search_20260209` + `web_fetch_20260209` + `submit_mapping`), prompt caching, `pause_turn` resumption, failure classification, run stats. Re-exports `agent-core.ts`, so callers did not move. |
| `openai-agent.ts` | The same run on OpenAI's Responses API, over plain `fetch` — no second SDK for a Pi to download. Hosted `web_search` and `submit_mapping`; `store: false` with reasoning items echoed back; the same caps and step vocabulary. |
| `openai-wire.ts` | What every OpenAI request sends the same way: the system prompt as the first `developer` item of `input` (`developerMessage`), never as `instructions`. Imports nothing. |
| `models.ts` | Per provider: the model allowlist (what can drive the hosted research tools), the offered `choices` lists the apps draw, and the list prices (and long-prompt rates) the cost caps and `costUsd` estimate are computed from, one request at a time. Dependency-free, so the API layer can validate a model without pulling in the AI stack. |
| `errors.ts` | The failure taxonomy: `AiUnavailableError` kinds, HTTP-status classification (`classifyApiError`), error-text fallback, reset-time parsing. |
| `prompts.ts` | The system prompt (canonical capabilities/paths/units/transforms + worked examples + research rules) — built **per provider**, because the research paragraph names tools and the two loops do not have the same ones; the per-device task prompt carrying the whole research brief; and the zigbee2mqtt.io page URL. |
| `mapper.ts` | Orchestration: cache lookups, one-run-at-a-time serialization, per-model in-flight dedupe, the credential-keyed backoff gate, validation, storage, and interpretation into an `AppliedAiMapping` for the adapter. |
| `agent-core.ts` | Also the `AgentExchange` vocabulary: the parts, their bounds, and `record()` — the guard that keeps a bookkeeping failure from ending a run. |
| `errors.ts` | Two questions kept apart: is this the *account* failing (`classifyApiError` → a gate and a retry) or the *run* (`describeRunFailure` → a sentence in the log, and the fix where the refusal is really a setting). |

Related pieces elsewhere: credential + status storage in
`src/core/settings.ts` (AES-256-GCM via `src/core/crypto.ts`, one slot per
provider), the `hub.ai` REST endpoints in `src/api/server.ts`, and the trigger
points in
`src/adapters/zigbee/adapter.ts` (adoption, runtime unknown-key watch,
explicit remap).

Tests: `test/ai-agent.test.ts` (failure classification, the model allowlist
and cost estimate, the submit-tool validation loop, the research brief, and
the agent loop itself against a mocked Messages API — tool set, prompt
caching, `pause_turn` resumption, resubmission after validation errors, and
the turn and cost caps), `test/ai-agent-openai.test.ts` (the same loop on the
other provider, over a mocked `fetch`: the request body, the stateless reasoning
replay, the nudge, refusals, and a 429 that must read as a rate limit rather
than an exhausted account cap), `test/ai-descriptor.test.ts` (DSL + mapper behavior
incl. backoff and dedupe, against a temporary SQLite file),
`test/ai-exchanges.test.ts` (what a run said: the bounds, the cut that
reports its size, headers never walked, off costing nothing, and a failed
round read beside the one after it),
`test/ai-retry.test.ts` (trying again after changing something: the gate
retiring on a new key, model or provider, an explicit run ignoring it — even
queued behind a run that arms it — and what a failed run is recorded as), and
`test/integration/zigbee-adapter.test.ts` (runtime adaptation end-to-end over
a real broker, including that an explicit remap answers while the agent is
still working).

## The move off the Claude Agent SDK

The mapping agent originally ran on `@anthropic-ai/claude-agent-sdk` (Claude
Code packaged as a library), which spawned a bundled runtime as a subprocess
per run. It was replaced with a tool-use loop on the Messages API. What that
changed, measured rather than estimated:

| | Agent SDK | Messages API |
|---|---|---|
| Production `node_modules`, unpacked | 534 MB | 238 MB |
| **Bundle a Pi downloads** (`.tar.gz`) | **117 MB** | **29 MB** |
| The AI dependency itself | 290 MB (276 MB of it one native binary) | 11 MB |
| Per-run footprint | a ~315 MB subprocess | HTTP requests from the hub process |
| Runs on a Zero 2 W | no — thrashes, outlives the watchdog | yes |
| Claude subscription tokens | supported | **not supported** |

Three consequences beyond the numbers:

- **AI adaptation works on every board the hub supports.** That was the
  point. The subprocess needed ~91 MB of anonymous memory plus ~224 MB of
  mapped binary on a board with roughly 76 MB of headroom once the OS, the
  hub and Zigbee2MQTT have their share.
- **The `@modelcontextprotocol/sdk → hono` chain left the tree.** CLAUDE.md
  names it as one of the transitive paths this repo has shipped
  vulnerabilities through; removing the Agent SDK removed 1266 lines of
  lockfile and that whole subtree with it.
- **Failure handling got better, not just smaller.** Availability failures
  are classified from HTTP status codes instead of regexes over subprocess
  output, and `retry-after` now feeds the backoff gate directly.

The cost is the subscription-token credential, which the Messages API cannot
authenticate. Hubs that stored one are detected and told what to do rather
than left to fail on the next device announcement.

Two leftovers a hub upgraded from an older build may still have on disk, both
now unused and safe to delete by hand: `<DATA_DIR>/claude-agent/` (the old
runtime's `CLAUDE_CONFIG_DIR`) and `<DATA_DIR>/ai-agent/` (per-run research
workspaces). The hub no longer writes to either — one incidental benefit is
that a mapping run now touches the SD card only to store its result.

## Future work

- Generating Zigbee2MQTT **external converters** for devices Z2M itself
  doesn't support and loading them at runtime
  (`zigbee2mqtt/bridge/request/converter/save`).
- A community mapping exchange so one person's AI mapping helps everyone
  (opt-in).
