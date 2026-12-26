# `src/ai/` — the AI subsystem

Loaded when Claude works with files under `src/ai/`. The root `CLAUDE.md`
carries the rules from here that bind code outside this directory; everything
else about the mapper, the agents and the chat runtime is below.
`docs/ai-adaptation.md` and `docs/assistant.md` are canonical for their
domains — update them in the same change.

- **AI mappings are data, not code**: `MappingDescriptor`
  (`src/ai/descriptor.ts`) is zod-validated and interpreted. Never execute
  model output. The mapping is produced by an autonomous agent with
  `submit_mapping` as its only answer channel and backoff on account failures
  (`docs/ai-adaptation.md` is canonical), authenticated with the home's own API
  key.
  **There are two agents and one run.** `src/ai/agent-core.ts` holds everything
  that is not a vendor's API — the guardrails, the `AgentStep` vocabulary, the
  `submit_mapping` schema, `evaluateSubmission`, the `MappingProvider` seam —
  and **imports no SDK**, which is the load-bearing half: a home configured with
  only an OpenAI key must never load the Anthropic SDK to satisfy an import
  chain, so `resolveProvider()` imports whichever half it needs. `agent.ts` is
  the Anthropic loop (Messages API, server-side `web_search`/`web_fetch`);
  `openai-agent.ts` is the same run on the Responses API over plain `fetch` —
  no second SDK for a Pi to download — with hosted search and a `fetch_page`
  the **hub itself** performs, because OpenAI has no hosted equivalent and
  reading the device's own zigbee2mqtt.io page rather than a search snippet is
  the difference between settling a unit and guessing one, on a mapping cached
  against a device model for ever.
  **That is the one place this repository opens a connection to a site that is
  not a provider's API, and an allowlist is the whole of why it is
  acceptable.** `src/ai/page-fetch.ts` reads `zigbee2mqtt.io` and
  `raw.githubusercontent.com` and nothing else: the URL comes from model output
  and the machine dialling is inside somebody's home network with an
  unauthenticated health route of its own, so a general fetch tool here is a
  request-forgery primitive aimed at the LAN dressed up as research. Five
  guards — https only; the host matched exactly or as a subdomain *with the
  dot*, since `endsWith` would accept `evil-zigbee2mqtt.io`; redirects
  followed by hand and re-checked every hop, because `fetch` follows them
  itself and an allowed host answering `302 http://10.0.0.1/` would walk
  straight past the list; the resolved address required to be public, because
  an allowlist on a *name* is only as good as the resolver behind it; and
  bounded bytes with one deadline. `test/ai-page-fetch.test.ts` asserts that a
  refused URL produces **no request at all**, which is what proves the guard
  runs before the fetch rather than after it. `docs/ai-adaptation.md`'s Privacy
  section is canonical and says what the promise narrowed to.
  Three rules for the pair. **The system prompt is built per provider**
  (`mappingSystemPrompt`), because its research paragraph names tools and the
  two loops do not carry the same ones: one shared prompt told an OpenAI run
  to `web_fetch` the device's zigbee2mqtt.io page first, called that page the
  source of truth, and then told it not to spend searches confirming what it
  had already read — three instructions about a tool it has not got, at the
  one point in the run where research is decided. Everything else in it is
  shared, so a rule added for one vendor cannot go missing for the other, and
  `test/ai-boundary.test.ts` asserts the wall for both.
  **Effort is `high` on both and is not exposed**: two
  settings for one decision is one too many. And **the hub owns the model
  list** — the apps render `providers.<name>.models` rather than shipping ids of
  their own, the `GET /permissions` rule applied to a vocabulary that moves.
  **Recognition never offers a tier cheaper than its default.** It was two tiers
  per vendor until the cheaper one was tried: Sonnet 5 kept submitting
  descriptors `submit_mapping` had to bounce, and the run that finished named
  `custom` as an outlet's primary — the one value that renders as no control at
  all, so a paid run produced a dead tile on a working plug. The trade is
  lopsided because a descriptor is cached per device *model* and shapes every
  unit of it the home ever meets until somebody remaps; a few cents on a job
  that runs a handful of times in a hub's life does not buy that risk. That is
  an argument about *cheaper* models, so OpenAI offers GPT-6.3 Astra above
  GPT-6.2 Sol and Anthropic offers Fable 5.2 above Opus 5.6 — and the test pins
  the invariant, not a count. The half that is easy to miss is
  **`effectiveModel`: a stored model counts only while it is still offered**,
  or retiring one leaves the homes that had chosen it as the only homes still
  running it — silently, since nothing on a screen would change. `GET
  /settings/ai` answers what will *run*, never the column; a write naming a
  retired id is still accepted rather than 400-ing an older app, it simply is
  not what runs, and the model table stays broad so a months-old
  `ai_runs.modelId` still prices *and names* correctly.
  **What runs instead is the retired model's successor**, and that is one table
  rather than three (`MODELS` in `models.ts`: a row per model the hub has ever
  run, carrying its price, its name and the model that replaced it — Opus 5 →
  Opus 5.5 → Opus 5.6, Sonnet 5 → Sonnet 5.5 → Sonnet 5.6, GPT-5.6 Sol → GPT-6 Sol → GPT-6.1 Sol →
  GPT-6.2 Sol, GPT-6 Astra → GPT-6.2 Astra → GPT-6.3 Astra,
  GPT-5.6 Terra → GPT-6.1 Terra). Three rules, and **a tier keeps its tier**
  beside them: a Sonnet's successor is the next Sonnet and a Terra's the next
  Terra, pointing at the nearest rung only while the vendor has nothing on its
  own — GPT-5.6 Terra went to GPT-6 Sol while GPT-6 had no Terra, and came back
  to GPT-6.1 Terra the day there was one.
  **Resolved on read, never written back**: that is what makes updating the hub
  the whole migration, and it is the only version that survives `install.sh`'s
  rollback — the previous build has never heard of the successor, and an agent
  column holding an id it does not know falls to "the first vendor with a usable
  key", which would silently move a home that chose OpenAI onto Anthropic.
  **Same vendor, always** — the vendor was a choice somebody made by pasting its
  key. **A row names the model that replaced *it***, and the walk follows the
  chain, so retiring a model edits its own row and nothing older. The one
  rollback cost that remains is accepted: a successor somebody *deliberately
  chose* on the new build is an id the previous one does not know. **Never
  delete a row** — it is what old records are named from and old settings
  succeeded from. `test/ai-model-choice.test.ts` pins the chain's invariants and
  that the stored columns are untouched.
  **`resolveProvider()` has to use it too, and that is the half that was
  missed.** Every surface that *reports* which model answered went through
  `effectiveModel` — the settings route, `ai_runs.modelId`,
  `status.lastRun.model`, the backoff gate's credential id — while the one
  call that picks the model to actually run read the column, so a hub set to
  Sonnet went on running Sonnet with every screen and every recorded row
  saying Opus. It passed unnoticed because `isSupportedModel` is deliberately
  the broad allowlist and let it straight through, and because the
  homes it was wrong for are exactly the ones nobody was looking at.
  `test/ai-model-choice.test.ts` pins it.
  **The spend caps are in the run's own model's dollars.** Every cap here —
  `AGENT_MAX_BUDGET_USD` per recognition run, `ASSISTANT_MAX_BUDGET_USD` and
  `AUTOMATION_MAX_BUDGET_USD` per conversation — was sized against Opus 5's
  $5/$25, and `budgetScale(modelId)` stretches it for a model priced above that
  (Fable 5.2 and GPT-6.3 Astra ×1.6; GPT-6 Astra, no longer offered, ×2). Without it the most thorough model a home
  could pick would be the one stopped part way through the work; a cheaper model keeps
  the same ceiling, never a tighter one. A new cap goes through it too.
  **And what is measured against them is priced a request at a time**: every
  `RunUsage` adds up `estimateCostUsd` per round rather than pricing its token
  totals, because GPT-6 bills a prompt past 272K tokens, and Haiku 5.5 one past
  100K, at dearer rates for that whole request (`ModelPricing.longPrompt`) — and
  a loop re-sends its whole conversation every round, so its totals cross
  either line long before any one prompt does. A new meter keeps that shape.
  **It used to run on the Claude Agent SDK, and moving off it was a memory
  decision like dropping Docker.** That SDK ships a 276 MB native binary — 74%
  of the hub's whole download — and spawned a ~315 MB subprocess per run, of
  which ~224 MB is mapped binary pages. On a Zero 2 W that thrashes against
  the SD card instead of OOM-ing and outlives the 10-minute watchdog, so AI
  adaptation was installed-but-unusable on the smallest supported board. The
  bundle went 117 MB → 29 MB. The cost is that Claude subscription tokens no
  longer authenticate; only API keys do, and `src/ai/models.ts` is an
  allowlist because the `_20260209` research tools need Opus 4.6+/Sonnet 4.6+.
  **The Anthropic turn is streamed, and a mock that is laxer than the SDK is
  how that went unnoticed.** `messages.create` refuses a non-streaming request
  whose `max_tokens` could run past the API's ten-minute ceiling — the line is
  21,333 and `MAX_OUTPUT_TOKENS` is 32,000 — so every run threw before it
  reached the network, and because that refusal carries no HTTP status
  `classifyApiError` read it as a transport failure: a run that could never
  work armed the backoff gate and retried for ever, with the real cause behind
  a retry timer. `messages.stream(…)` + `finalMessage()` returns the same
  `Message`, so the loop is otherwise untouched. It survived 489 green tests
  because `test/ai-agent.test.ts` stubbed `create` with a bare `vi.fn()`, which
  accepts what the real client refuses — a mock more permissive than the thing
  it stands in for tests the mock. It reproduces the guard now. **And there are
  two cache breakpoints**: the explicit one on the system prompt (which covers
  the tools with it — they sort ahead of system in the prefix), plus the
  top-level `cache_control` field for the growing conversation tail, which
  carries the whole of the model's research over up to 40 turns and was being
  re-sent at full price every one of them.

- **The AI cache is a library now, and a rejection is a step.** `ai_mappings`
  has always made the second device of a model free; what was missing was any
  way to see it, carry it to another hub, or fix an entry that was nearly
  right. `src/ai/library.ts` adds five routes, and only `repair` needs a
  credential — listing, downloading, uploading and deleting are local
  operations on stored JSON, and gating them on a key would be the same mistake
  as gating the static mapper on one. Three rules: the download is an
  **envelope**, because a bare descriptor does not say which device it is for,
  and the upload accepts either; a mismatched `exposesHash` is **accepted and
  flagged**, since a mapping from a neighbouring firmware revision is the case
  this exists for; and a refused document is a **422 with the reasons and is
  kept**, because "invalid, try again" is a dead end for somebody who cannot
  read a zod issue path — `repair` hands the draft and the complaints back to
  the agent, bypassing the cache, since a `rejected` row is exactly what it is
  fixing. `exposesHash` lives with the exposes mapper, not with the AI: it is a
  property of the device's published schema, and the adapter records it in
  `DeviceRecognition` without importing the AI stack.
  **Forgetting an entry is not applying one, and using the same call for both
  bought a replacement for the mapping you were deleting.** `applyStoredMapping`
  re-adopts with `consultMapping: true`, which is right after an upload or a
  repair — there is something in the library to consult, the cache hits, no run
  happens. `remove()` called it too, against a hash it had *just deleted*: the
  lookup missed and the mapper started a fresh paid run, awaited, minutes long,
  inside a request Studio abandons after ten seconds — surfacing as "Studio
  couldn't remove that schema. The request timed out." The timeout was the
  smaller half; pressing **Forget** spending money on a new mapping is the
  opposite of what the button says. `forgetStoredMapping` asks for nothing, and
  needs **two** suppressions rather than one, because either alone is a no-op:
  `adoptDevice` deliberately carries a previous mapping over (so a regeneration
  never leaves a device less usable mid-run), and `needsHelp` is true for any
  device with an uncovered property — which is most devices an AI mapping was
  ever made for. The device falls back to its static mapping, which is what the
  three layers are for, and the next *genuine* trigger asks.
- **Trying again is the whole recovery path, and three things used to break
  it.** Recognition fails for reasons a person can fix — a key that is wrong, a
  key that names no workspace, a model too weak to submit a valid descriptor —
  and every one of those fixes ends the same way: come back and press *Work it
  out again*. **First, `POST /devices/:id/remap` answers as soon as the run is
  under way**, never when it ends. It used to await the whole run, against a
  ten-minute watchdog and a Studio client whose HTTP timeout is ten seconds, so
  the button reported a failure on every retry that actually did any work and
  appeared to succeed only on runs that failed instantly. `ZigbeeAdapter.remap`
  is fire-and-forget now, the shape `scheduleParameterRemap` beside it always
  had; `false` still means the radio has no published schema for that device
  *now*, which is the only answer available without waiting. **Second, the
  backoff gate names the credential it was armed against** and retires itself
  when the provider, the model or the key moves — otherwise the judgement "this
  account is unavailable" outlived the account, and a hub-wide gate armed by one
  provider silenced the other, which is exactly the switch an app tells somebody
  to reach for. Keying it on `provider:model:sha256(secret)` means no channel
  from the settings routes to keep in step. **Third, an explicit run ignores the
  gate entirely**, the stance `MappingLibrary.repair` already took by building
  its own mapper — and the flag travels to the check rather than being settled
  where the button is pressed, because runs are serialized hub-wide and a run
  already queued can arm the gate in between. `test/ai-retry.test.ts` pins all
  of it.
  **And a failed run is recorded in words, not in a response body.** This is
  `diagnosis.ts`'s rule one module over: an SDK error's `message` is the status
  with the whole JSON body glued to it, so a device row in Studio read
  `400 {"type":"error","error":{…}}` with the one useful sentence in the middle
  of it. (From SDK 1.17 the message is the sentence with the request id, path
  and type in brackets instead, and no JSON to dig into — which is why
  `readableFailure` reads the error's own `apiMessage` first, and why
  `test/ai-retry.test.ts` builds the SDK's real `APIError` rather than a string
  copied from one version.) `describeRunFailure` digs that sentence out and, for a refusal that is
  really a *setting*, adds the fix and records `config` — today the one entry is
  an identity-linked Anthropic key, which must name a workspace on every request
  and which the hub deliberately does not choose for anybody. Same three rules
  as the Zigbee diagnosis: most-specific-first, an unrecognised failure is still
  reported with nothing guessed about it, and nothing throws — it runs inside
  the catch of a run that has already failed.
- **What a run *said* can be kept, and the switch is the whole reason that is
  affordable.** `ai_runs` is a summary by design — model prose on an SD card is
  the write amplification the rest of the store is arranged to avoid — and
  `ai_run_exchanges` is the one deliberate exception, because a refusal is
  often about the *request*: a model that will not take a parameter, a key that
  names no workspace, and the run log's one sentence cannot answer "what did we
  actually send?". **A run is a loop, not a request** — up to `AGENT_MAX_TURNS`
  (40) rounds against the provider — so a failed round followed by a successful
  one is the ordinary shape of a working run, and anything recording what was
  said has to record it per round, with the provider and the model on each
  (a run can be retried against the other vendor entirely). Six rules.
  **Off costs nothing**: the switch *is* the presence of
  `AgentRunContext.onExchange`, not a flag a handler reads, so a run nobody
  asked about never walks a content block — the `MqttObserver` stance.
  **A round records what it added, never the conversation so far**: an agent
  loop resends everything every turn, and the system prompt and the
  `submit_mapping` schema alone are 9.9 KB and 6.7 KB *per round*, so recording
  each request whole would write them forty times and make the last round the
  size of the run; the configuration and the system prompt are carried once, on
  round 1. **It is main data, not bodies** — labelled, excerpted parts
  (`{kind, label, text?, bytes?}`), with `kind` an open string like
  `commandFailed.kind`, and a cut part carrying what it weighed whole so no app
  asserts a constant from here. **Nothing carries a credential**: request
  bodies only, never headers. **It can never end a run** — recognising the
  device is the job and this is a convenience, so the distillation, the
  excerpting and the callback all sit under one `catch` inside `record()`,
  which is why it takes a thunk rather than a value. And **two bounds**, seven
  days and a row cap, written once with the run rather than per round
  (`STATE_FLUSH_MS` again), with a pruned run taking its rounds with it.
  `docs/ai-adaptation.md` is canonical.
- **A device is routable before the agent is asked, a new parameter is not a
  reason to pay again, and the overlay may not take a capability away.** Five
  faults met on one Aqara plug, and they read as one symptom — a plug that had
  worked until the AI mapped it, then sat dead while its model was recognised
  over and over. **First, `adoptDevice` put the device into `byIeee`/`byFriendlyName`
  *after* awaiting the mapper.** Those two maps are how `handleMessage` finds a
  device, so for the tens of seconds a run takes every state report and every
  `<name>/availability` message was looked up, missed and dropped — and on the
  first adoption after a restart there is no earlier entry at all, which is
  exactly when Z2M republishes its retained availability. The hub threw away
  the one message saying the device was back and kept the `offline` it had read
  out of SQLite. Registering first costs nothing and is what makes a run
  invisible to the rest of the adapter; the previous mapping is carried over
  too, so a regeneration never leaves a device less usable than it was.
  **Second, the runtime unknown-key remap forced a regeneration**, which drops
  the stored mapping and pays for a fresh run — so a model already recognised
  was recognised again every time one more property appeared, and `aiAskedKeys`
  is in-memory, so every restart began the sequence again. Four paid runs on
  one plug in an hour, each mapping covering whichever properties were in that
  run's samples. It consults the library now: a model this hub knows costs
  nothing to meet again, and *upgrading* one is what the owner's "Work it out
  again" is for — the only thing that should spend money unasked.
  **Third, `version` was `z.literal(1)` rather than defaulted**, so a run would
  submit a good descriptor, be told `version: Invalid input: expected 1`, and
  resubmit — five, six, seven paid rounds of one run, on every run. It is a
  constant; the parse fills it in.
  **Fourth, `mergedEndpoints` let the descriptor overwrite `primary`**, and
  that is the one that actually looked like a broken device. Capabilities merge
  as a union, so the overlay can only add — but `primary` is a single field,
  it is what every app draws the tile from, and `custom` is layer 2's generic
  catch-all, which renders as *no control at all*. A mapping that named
  `custom` as its primary therefore turned a working switch into a dead grey
  tile while the hub reported the device perfectly online and `onOff` sat in
  `capabilities` untouched: nothing but that one word had moved, which is why
  every reachability theory came back clean. The agent's `primary` is taken
  only when it neither demotes a typed capability to `custom` nor names a
  capability the merged endpoint does not have — a primary with no state behind
  it is a tile bound to nothing. Promotion is untouched, because a `custom`
  primary upgraded to `onOff` is the whole point of layer 3; it is only the
  demotion that is refused. The general rule is worth more than the case:
  **an AI overlay may add to what the static mapper found and may never
  subtract from it**, so anything new that merges a descriptor into a static
  mapping has to say what happens to the fields that cannot be unioned.
  **And the merge that combines the two *reports* was breaking that rule too,
  one recursion short.** `handleMessage` runs the static rules and the
  overlay's rules over the same payload and merges the patches, and the
  adapter had a private one-level-deep merge for it — right for every shape in
  `EndpointState` except the one that is two levels deep, `custom.values`. So
  the moment an overlay declared a generic field of its own, its `values`
  object replaced the static mapper's wholesale: the inventory went on
  advertising every static field and not one of them received another value.
  Seen on an Aqara plug whose six settings went blank behind an uploaded
  schema naming three fields, which reads as controls the plug had stopped
  answering. `schema/state.ts` already had the recursive version, with a
  comment naming `custom.values` as the case to get right — which is exactly
  why there should only ever have been one of them, and there is now:
  `mergeStatePatch`, beside `mergeState`.
  **The whole of this bullet is about a device layers 1–2 place completely,
  and the prompt had no way to say so.** `uncovered` is empty for that plug,
  so the agent has genuinely nothing to do — but `submit_mapping` is the only
  answer channel and the schema needs an endpoint, so a model with nothing to
  add invents something. Both vendors did, in the two ways available:
  restating the generic fields that already existed (a harmless no-op), and
  declaring fields for properties `IGNORED_PROPERTIES` hides plus one the
  device does not publish at all. Two additions to `prompts.ts` close it, and both are
  about the message being **true** rather than about steering the model. One
  sentence says that a property appearing in none of the three lists is
  telemetry the static mapper hides on purpose — without that, `uncovered: []`
  reads as "nothing here needs looking at" while the exposes tree plainly
  carries properties nothing has placed. And when `uncovered` is empty **and
  layers 1–2 placed something**, it asks for a genuine *upgrade* or for the
  hub's own mapping back unchanged. That second condition is load-bearing and was missed
  once: a device whose exposes are all on the hidden list places into
  *nothing* — one endpoint, no capabilities — with `uncovered` still empty
  because nothing was left over to be uncovered, which is the case with the
  **most** work in it and the one `needsHelp`'s `staticallyEmpty` arm exists
  for.
  **What that sentence must not become is a list**, and it took two goes to
  land. The first version named the hidden properties per device and said
  never to re-declare them — which would have refused the one genuinely useful
  thing either run did for that plug, since the list is applied without
  knowing the device and cannot tell mains voltage on a metered plug from
  battery voltage on a door sensor. The second kept the list and softened it
  to a judgement, which was right and still more than the hub has any business
  saying: the fact only the hub holds is that the absence is deliberate, and
  the decision belongs to the layer that can see the device. Neither addition
  is a filter in code —
  dropping a field for an unpublished property would break
  `detectUnknownParameters`, which exists precisely because devices publish
  keys their exposes tree never declared.
  **Fifth, the radio's word on a device can arrive before the device has a
  name** — found in the same hub's log, and the one that fails in the opposite
  direction. The broker replays every retained message the instant the adapter
  subscribes, so `bridge/devices` — the only thing that *names* a device — and
  the `<name>/availability` readings about those devices land in one burst, in
  whatever order the broker picks. `bridge/devices` is dispatched as
  `void syncDevices(...)` and `syncDevices` awaits `adoptDevice` per device, so
  only the **first** device is registered synchronously: every device behind it
  is still nameless when its own retained availability is handled, the
  `byFriendlyName` lookup misses, and Zigbee2MQTT's own account of what it can
  reach is dropped on the floor — on every start, for every device but one.
  What was left was `bridge/state`, which says only "the radio is up" and marks
  *everything* online, so a device that was genuinely away came back reading
  healthy and stayed that way; for a device that is simply gone there is no
  later change to publish, because the retained message was the whole
  statement. An unrecognised name is parked in `pendingAvailability` and
  replayed the moment `adoptDevice` registers it, bounded (one entry per name,
  oldest evicted past the cap) since it is fed by whatever sits on the broker's
  tree rather than by anything the hub knows. Note the direction before
  reaching for this to explain a device stuck offline: it made devices falsely
  **online**, never falsely offline.

- **The automation agent is authoring, never runtime, and it lives on the
  hub.** `src/ai/automation-*.ts` writes rules in conversation;
  `src/automations/` runs them, with no key, no network and no idea the agent
  exists. So removing the key stops rules being *written* and touches
  nothing already running — "stop spending my money on this for now" must not
  put the lights out on a schedule. `docs/automations.md` is canonical.
  On the hub for the same reason the mapper is (the Agent SDK's 276 MB binary
  and per-run subprocess), and **not in the cloud** for a reason of its own:
  this agent's tools *are* the home, the home is on a local network, and a
  provider's container cannot reach it — every tool call would need a tunnel
  that does not exist.
  **A conversation suspends, which is what makes it different from a mapping
  run.** That run is one call that either submits a descriptor or does not;
  this one hands control back on `ask_user` **and** on a prose ending, both of
  which outlive the request. So the provider owns the message history (it is
  the vendor's own shape) and the conversation is an object with a lifetime.
  Answering closes the tool call `ask_user` opened — a plain user message after
  a pending call is a conversation the API refuses — which is why `answer()`
  sits beside `send()` and why a *typed* reply is routed to `answer` anyway.
  **Two stores, and the split is what makes keeping a chat affordable.** The
  message history is in memory, tens of kilobytes a round, and dies with the
  process; the transcript an app draws is on disk, a few hundred bytes a
  message.
  **The memory is rebuilt from the record, and it has to be, because the two
  lifetimes are two hours and a fortnight.** A restart or the idle sweep used
  to cost the *continuation* — `410 conversation_ended`, the chat readable and
  nothing more — which sounded like an edge and was the ordinary case: for
  thirteen of every fourteen days everything in the conversations list answered
  410, both apps drew a closed composer over it, and "ask it to try again" was
  not a thing anybody could do about a conversation that had worked perfectly.
  `revive()` builds a fresh provider conversation under the same session id and
  primes it with a recap of the stored rows. Three rules. The recap reaches the
  **model and never the transcript** — it is a read-back of rows that are
  already there, and writing it down would put the chat inside itself as a
  message — so it rides on `ChatSession.priming`, consumed by the first
  exchange. It is worded as *history rather than memory*, because a model told
  it remembers a decision it is only reading will defend it. And **ownership is
  read back out of the rows** (`automation_chat_messages.member_id`): a live
  session carries its member and `reply` compares against it, while a revived
  one is built from the caller's own id, so without that any member could
  reopen anybody's conversation by its id. The only `410` left is a session
  with no rows at all — one that never existed, or whose fortnight is up. **`ask_user` carries two to four options** because somebody who does
  not write software taps one and will not compose an answer, and that is the
  single thing that makes this usable by the people it is for.
  **Prose *is* an answer, and saying otherwise cost a rule.** The prompt read
  "a run that ends without submitting has produced nothing" and
  `submit_automation`'s description said the same, so asked "how does this
  work?" the model reasoned — visibly, in the trail — that "the framework seems
  to require submitting something to produce output" and resubmitted the rule
  unchanged: it rewrote what the home was running to answer a question about it,
  and handed back a card with nothing said. Both now say the true thing —
  submitting is the only way to *deliver a rule*, prose reaches the person
  exactly as written, and a rule is never resubmitted unchanged.
  **A step says what it did, not only what it was**: `AutomationToolResult`
  carries an optional `detail` beside the `text` the model reads (the device
  looked at, how many matched, the sentence a draft would carry, the first
  reason it would be refused), and it rides the same `step` frame `ask_user`'s
  question does — `dry_run`'s is the most useful line in the trail, the rule read
  out while the agent is still deciding rather than only on the card afterwards.
  **One conversation, any number of rules — and one reply can carry more than
  one card.** Two faults, and they read as one: the loop kept a single
  `handedBack`, so a second `submit_automation` in one response overwrote the
  first (both told "Accepted", one ever saved); and the save was positional —
  first submission creates, every one after it *replaces* — which was right
  about a model fixing the rule it had just written and silently wrong about
  "and also switch everything off at midnight", which overwrote what had been
  written a minute earlier. So a turn hands back a **list**, and each
  submission says which rule it is: `replaces` is an id or `null`, **required
  and nullable** rather than optional, because an omitted id is exactly the
  ambiguity that caused the bug and only the model can resolve it. The ids
  reach it on `ChatSession.priming` — the `revive()` channel, model-only,
  never a transcript row — since a rule written a minute ago has an id the
  model has never seen; a revived conversation's recap carries a preview row's
  id for the same reason. One row per rule (so an app draws a card each, with
  `edited` per rule), and the prompt asks for **one line for the lot** rather
  than a paragraph per card. Bounded at four rules a reply
  (`AUTOMATION_MAX_RULES_PER_TURN`, counting any held for their line, below —
  a reply is one page of cards however many responses wrote it): two is the
  case this exists for, and past four it is a model that has misread the room
  writing a page of rules into somebody's home — the accepted ones are saved
  and the rest refused inside the turn, to be offered once the person has
  replied.
  **A submission writes the model's line and then the card, and asking for
  that line one round too late is why it was blank.** The card carries
  `describeAutomation`'s sentence — the *rule*, the same words for everybody —
  while the line above it answers what was actually asked: what changed, in
  their language. On an edit the card alone never says whether it was done.
  The instruction to write it sat in `submit_automation`'s own result ("tell
  them what it will do, briefly, and stop"), which the model can never act on,
  since accepting a submission *ends the turn* and that result is read only on
  the next one — where it is stale advice about last time's rule; and the
  prompt paragraph above it read "prose is not an answer", true about
  delivering a rule and read as "do not write any". The prompt asks for it in
  the **same message as the call** now. Neither the hub nor an app writes that
  line: a canned "All done" is words in the model's mouth. **And when the model
  forgets anyway the loop sends the submission back for it — once**: an accepted
  rule with no prose is held rather than returned, the results go back, and one
  more round runs purely for the sentence (its own step, since the person is
  watching it). Exactly one, because the rule is already saved and a third round
  spent on a sentence the model will not write is worse than handing the card
  over without one.
  **And every way out of that round hands the rule over, which only two of them
  did.** The results had already said "Accepted", so the model's history says
  the rule exists — and the cost limit and a refusal returned `stopped`, running
  out of rounds fell through to it, a question was returned in its place, a
  second submission was returned on its own and a throw took the turn with it,
  each leaving a conversation that contradicts itself over a card nobody saw.
  Every exit in `pump` asks `handOver` first. A second submission is merged in
  order (`withHeld`, which `halted` goes through too, so a stop after one keeps
  both) and counts against the bound; a question there is refused inside the
  turn, like one beside a submission. **Only the cost limit is still said**, as a
  note under the cards (`stopped` on the `submitted` arm) and never as the line
  above them, which is the model's: it is about every message after this one,
  which meets the same check. A refusal with a rule held is not `refused`: its
  sentence, the other model its note offers and the message `rebase` lets go
  are all for a declined request, and only the line was declined — while "used
  all its steps without finishing" is not true of an agent that finished; a
  throw is logged, and if it is about the conversation the next message says so.
  **The prompt says what the prose is written *into*.** A model writes Markdown,
  and both halves of that were missing: the apps drew it as characters and the
  prompt never described the surface, so an answer listing four rules arrived
  with `**a bolded heading:**` over a column of literal hyphens. The app renders
  it now (`AgentProse`), and the prompt names the column — three inches wide,
  short paragraphs, a list where something is genuinely listed, bold for a name
  worth picking out — with headings, tables, nested lists and code fences called
  out as not what it is for. Either half alone is worth little: rendering
  Markdown nobody was told to keep simple gives a typeset document in a chat
  bubble, and asking for restraint without rendering still shows the asterisks.
  **Seven tools and no web.** An agent writing a rule for a house has nothing
  to look up, and leaving search out is a plainer promise than a paragraph
  telling it not to search — the one AI surface here that reaches the
  provider's API and nothing else. `submit_automation` is the only answer
  channel and a refusal is a `tool_result` rather than the end of the
  conversation, so the model fixes its document and resubmits without the
  person seeing it got it wrong; `dry_run` is the agent checking its own work
  against the same rules, and it hands back the sentence the apps will show.
  **A generated schema nested under a property takes its `definitions` to the
  tool's root** (`submitSchema()`): a `$ref` is a pointer from the root of the
  schema it sits in, and nested under `properties.document` every one of the
  rule schema's dangled — invisible on Anthropic, where the model reads the
  schema as text, and an invalid schema to hand a vendor that resolves them.
  A suite walks every tool's schema for a reference that lands on nothing.
  The prompt is built from `catalogAsPrompt()`, names the refusals rather than
  begging for care (the guards are enforced, and a prompt implying otherwise
  reads as the only thing between somebody and a burnt-out relay), and says
  plainly that **there are no notifications** — a model that does not know
  that invents a notify action and spends a round finding out while somebody
  watches. `ai_runs` rows with `kind: 'automate'`, because what a home spent on
  AI is one question and two tables would make it two screens.
  **What a conversation cost is answerable, and three rules make it so.**
  `ai_runs.session_id` is the link: `automation_id` is null for a chat that
  submitted nothing and a revived one writes a row per incarnation, so nothing
  else could total them. **Each row is a delta, never a running total** — one
  is written at the end of **every turn**, so a chat writes several and summing
  totals would report far more than it cost; `record` was once-only for a
  while, which simply dropped everything after the first rule.
  **A turn is what spends, so a turn is what is written down** (`ChatRuntime.
  bank`), and that was learned the expensive way. The row used to wait for a
  *delivery* — a rule submitted, a job handed over — and otherwise for the idle
  sweep two hours later; the assistant delivers nothing at all, it answers a
  question or switches a lamp on, so the whole price of a conversation sat in
  memory and a hub restart took it with it. Every price in both apps
  disappeared at once after an update, which is how it was found. The sweep is
  only reached from `start` besides, so a home that stops beginning
  conversations never records the ones it had. The row is **awaited before the
  `turn` frame** so an app that re-reads the moment it is told to finds the
  round it just watched, and swallowed if it fails, because bookkeeping must
  not be what ends a turn. `RETAIN_RUNS` moved 60 → 250 with it: sixty was
  chosen when a run was a *job*, and per turn it had become about ten
  conversations against a fortnight of transcript they are meant to price.
  **A live conversation's unwritten remainder is still added** where
  `GET /automations/chats` answers, because the round *now running* has spent
  money no row has yet. And **the model is read back, never re-derived**:
  `effectiveModel` answers "what will *run*" and is meant to move with the
  offered list, which is precisely wrong for a record of a run that already
  happened — so `provider`/`modelId` are the columns verbatim and only the
  label goes through `modelLabel`, which falls back to the raw id once a model
  is retired. Absent rather than zero when the ledger no longer has it: 250
  runs against a fortnight of transcript means a readable chat can outlive its
  own spend row, and `$0.00` is a claim where nothing is the truth.
  **The agent picks its own provider, and it is deliberately not the
  mapper's.** `ai.provider` answers "which model reads a device's exposes
  tree" — a real choice, because both halves of *that* are written. Only one
  half of this one is, so reading the same field turned an unrelated preference
  into a refusal: a home with both keys that recognised devices with OpenAI
  could not write a rule at all, with a perfectly good Anthropic key sitting
  beside it. It reads its own model (`ai.automations`) and the vendor follows
  the model id, key-aware, so it runs on whichever vendor the home has a usable
  key for — and a legacy subscription token is not one, since the loops
  authenticate with an API key.
  **Every way this can be refused is an `AutomationNotConfiguredError` with a
  code *and* a sentence**, and that is the whole of a real bug: the OpenAI case
  threw an `AiUnavailableError` past the route's refusal handler, Fastify
  answered `{"statusCode":500,…}`, and the app drew "The hub answered 500."
  over a hub that was working perfectly and had just said what was wrong.
  Three codes, because they lead to three different screens — no key, AI
  switched off, a key of the wrong kind — with `detail` riding along so an app
  that has never met a code a later build adds still shows something true.
  **A spinner is not an answer to "what is happening", so the socket carries
  four phases.** `step` is one line per thing the agent did, `thinking` is its
  own summarized reasoning as it arrives, `delta` is the reply, `turn` says the
  transcript is ready. Steps used to be reported only once something had
  *happened* — and the first thing that happens in a round is none of it, so the
  longest wait in every round was three animated dots. A step now goes up
  **before** the request — `ROUND_STEP`, "Thinking", the same on every round of
  both agents (it was "Reading your home" and then "Working it out", which
  opened every answer the assistant gave on a claim to have read the house,
  whatever it had been asked), except the automations agent's write-up round,
  which "Writing it up for you" has already announced — and the reasoning is
  streamed, which only works
  because the loop asks for `display: 'summarized'` (this model's default
  streams thinking blocks empty). On Opus 5.6 and Sonnet 5.6 a summary arrives
  whole when its block ends, behind empty deltas about once a second, which the
  transport drops rather than send every open page a frame with nothing in it.
  `kind` is what an app draws a mark from and is
  about the *shape of the act* rather than the tool — three tools all mean
  "reading your home" — so a new tool needs no app release; it is an open
  string, the `commandFailed.kind` rule.
  **And the working outlives the wait**: the round's steps are written into the
  **first row that round records** (`data.steps`, the frame's own three fields
  so the live trail and the stored one cannot drift), whichever kind of row it
  is — prose, a question, a card, or the note saying the model could not be
  reached, which is the ending with the most to explain. They were a stream and
  nothing else, gone the moment the turn landed, which is right about a dozen
  open rows above every answer and wrong about the *fact* that there were a
  dozen: a rule arrives out of a handful of tool calls and the page whose job
  is explaining a house to somebody who does not write software was left with
  the conclusion alone. Five bounds hold it to the size of a transcript row —
  the round's first row rather than each of them, the buffer cleared when a
  round **begins** so a throw cannot hand its working to the next answer, the
  person's own row never taking them, and **the last twelve** steps with text
  and detail **cut rather than dropped** (twelve covers every round this agent
  runs; the *last* twelve is the direction an app's live trail drops from, so
  what was watched is a suffix of what is read back). The sentences live in
  `automation-tools.ts` beside the tools: `Looked up list_rooms_zones.` is a
  function signature read out loud, on the one screen whose whole job is telling
  somebody who does not write software what their house is doing.
  **The same row carries two clocks**: `tookMs`, the whole round, and
  `workedMs`, the round up to the first word of the reply that ended it
  (`ChatSession.repliedAt`) — the wait before there was anything to read, where
  `tookMs` also counts the answer arriving. Every step and every `said` sets
  `repliedAt` back, since words a round goes back to work after were narration;
  a hand-over does not, being reported after the words it is about. The first
  `delta` frame is stamped with the same clock reading **and carries the number
  itself** (`AutomationChatEvent.workedMs`), since the round's first frame goes
  out after its clock starts — seconds after, on a first message on a small
  board — and a client timing the wait between frames counted short of the row.
  **And two things a round produced were streamed and then dropped, so the trail
  somebody read back was a thinner thing than the one they watched.** The model's
  **reasoning** arrives between one step and the next, which makes it the working
  of the step already on screen; it is hung on that step's `detail` when the next
  step lands, when prose is said, or when the reply starts — the last because a
  round can end without another step. Only into an empty slot: a tool's own
  `detail` is the better sentence wherever there is one. (From Opus 5.5 and Sonnet
  5.5 on, the notes a model writes between tool calls arrive as *progress-update*
  `thinking` blocks rather than `text`, so they reach the trail this way — as
  reasoning on the step's `detail` — and not as a `said` step;
  `display: 'summarized'` is what returns their text at all, and `'updates'`
  would drop the reasoning to get them back. `docs/automations.md` has it.) And
  **prose from a round that then calls a tool is not the answer** — a model
  narrates ("I'll set that up for you.") and then calls something, and only the
  *last* round's text becomes a row — so it is kept as a step of its own,
  `kind: 'said'`, reported from `streamTurn` where both agents share it. That
  kind is the one the socket **never sends**: the words already reached the app
  as deltas, and a frame would draw the same sentence twice. Both are why
  `clip()` exists: `slice` was fine while these fields held the hub's own fixed
  sentences and cuts model-written prose mid-word, so it cuts at a word, appends
  an ellipsis, and counts the ellipsis against the bound.
  **Nothing is ever sent with a `tool_use` left unanswered, and the repair
  belongs before the next *user* turn.** Every call in an assistant turn needs
  a result in the very next message, and a conversation that breaks that rule
  is refused outright and for ever — `messages.N: tool_use ids were found
  without tool_result blocks`. The assistant turn is pushed the moment it
  arrives, so any exit between that push and the results leaves a dangling
  call: a `refusal`, a `pause_turn` carrying calls (now answered rather than
  skipped past), and above all *anything that throws* — `evaluateSubmission`
  reads the home outside `runAutomationTool`'s own catch, and `exchange`
  swallows the throw, writes a note and leaves the conversation open, so the
  damage is invisible until the next message is refused along with every one
  after it. `settleDanglingCalls()` closes them with `is_error` results, and it
  sits in `send()` before the user turn is pushed rather than beside the
  request, which is where it was first put and where it can never fire: mid-loop
  the last message is always the results of the round before.
  **`ask_user` hands back mid-response, and every *other* call in that response
  still has to be closed.** The API's rule is per response — each `tool_use` in
  an assistant turn needs a `tool_result` in the very next message — and handing
  the question back used to abandon the rest (calls before it collected and
  dropped, calls after it never run), so the next request carried a
  half-answered turn and the conversation was refused outright with `400
  tool_use ids were found without tool_result blocks`, reaching the chat as a
  wall of JSON where the answer belonged. They are stashed and sent with the
  answer; a second question in one response is refused inside the turn rather
  than left open, since only one call id can be closed by an answer.
  **A transcript nothing can find again is a transcript thrown away**, which is
  what `GET /automations/chats` exists for: the fourteen-day record was
  unreachable the moment a page closed, because the only way back was a session
  id nobody writes down. Its `title` is the name the hub gave the conversation
  from what the *person* said first, and that first message until the name
  lands (never the agent's opening line, which is about the home, not about
  the ask — see the last bullet here) and `live` says
  whether it can be *continued* as against merely read — two different states,
  and an app has to offer the right one rather than find out on the next
  message.
  **A message is acknowledged, never awaited.** `POST /automations/chat` and
  `…/messages` answer the moment the hub takes the message — the person's own
  row and nothing else — because a turn is a provider loop with a three-minute
  watchdog and the iOS client gives a hub ten seconds. This is the
  `POST /devices/:id/remap` lesson, and this route shipped with the very bug
  that one was written to avoid: a conversation working perfectly reported
  "the request timed out" every time, while the reply it went on to produce
  arrived on a socket nobody was waiting on. Turns are **chained per
  conversation** (two exchanges against one provider history would interleave
  the messages array, and chaining is also what makes `awaitingAnswer()` get
  asked when a turn *begins* rather than when it was queued), and **every turn
  emits a `turn` frame, the failed ones included** — that frame is what says
  the transcript is ready to re-read and what takes an app's "thinking"
  indicator down, so the provider-failure path returning without one left a
  failed round spinning for ever over a note nothing had gone back for.
  **The test seam (`createConversation`) therefore sits *after* every
  configuration check.** It stands in for the network, not for the rules: above
  them it was a bypass, letting the suite reach a conversation the real hub
  would have refused — the "a mock laxer than the thing it stands in for tests
  the mock" trap, and exactly why the refusal shipped untested.
- **There are three conversational agents now, and one runtime under them.**
  `docs/assistant.md` is canonical. The assistant (`src/ai/assistant-*.ts`) is
  the one behind the app's assistant button: it answers about the home and the
  app, works devices, presses scenes — and **hands automation work to the
  automations agent** rather than learning the DSL.
  **`ChatRuntime` (`src/ai/chat/chat-runtime.ts`) is everything that is not
  about which agent is talking**, extracted from `AutomationChat` rather than
  copied out of it: sessions with a lifetime, the memory rebuilt from the
  transcript, the four socket phases, the step capture, the spend deltas, the
  retention, the list. A subclass supplies which model and prompt open a
  conversation and what to write down for the arms only it has; the three arms
  *every* agent has are the runtime's, so a new agent cannot get them subtly
  different. Each agent keeps its own `pump`, because what *ends* a turn
  genuinely differs.
  **`chat/agent-loop.ts` is the same argument for what is neither the vendor's
  nor the agent's, and it imports no SDK** — `agent-core.ts`'s rule, one
  subsystem over, and it was missing here for as long as both agents typed
  their pumps against `Anthropic.*`: "the assistant runs on Claude" was a fact
  about the **module graph** rather than about any setting, and a home with only
  an OpenAI key was refused outright. It holds `ChatRound`
  (`{said, calls, stop, refusal?}`), `ChatToolCall`/`ChatToolResult`, and
  `QuestionGate` — the rule that no request may carry a tool call with no result
  after it. **`ChatStop` is four words for what two vendors spell differently**:
  Anthropic's `end_turn`/`tool_use`/`refusal`/`pause_turn` and OpenAI's `status`
  plus a refusal block inside the output collapse to the same four questions,
  and a pump that branched on the raw value would be a pump per vendor.
  **`ChatTransport` is where each vendor's shape lives, and it owns the message
  history** — Anthropic wants content blocks with thinking replayed verbatim,
  OpenAI an item array with encrypted reasoning echoed back, and a neutral
  history converted at the boundary would be a third representation to keep
  correct. `chat/anthropic-transport.ts` keeps the two cache breakpoints,
  `display: 'summarized'` and the streamed `messages.stream` — and **nothing of
  a refusal on the history**, the vendor's rule, since before a word it is an
  empty assistant turn the API refuses anywhere but last (every later message
  in that conversation answered a 400) and part way through it can be a
  thinking block with no signature; and of a reply cut off at `max_tokens` or
  by the context window, **only the words, and none of its calls run**, since
  a call cut off half way through its input can still parse
  (`test/chat-anthropic-stops.test.ts`). **The OpenAI transport keeps the same
  rule for `max_output_tokens`**, which it missed for a release: a response cut
  off there is read as finished, so every `function_call` in it ran — one whose
  arguments stopped after the required fields parses — and was echoed onto the
  history. Its words alone go back now, no call and no reasoning item, since a
  reasoning item left without the item it led to is refused as surely as an
  unanswered call (`test/ai-openai-chat.test.ts`).
  **Every Claude request opts into server-side fallback** (`fallbacks:
  "default"`, beta `server-side-fallback-2026-07-01`) — the transport, the
  recognition agent and the room-picture locator alike, all through
  `anthropic-fallback.ts`, which is therefore the one place a reply another
  Claude finished is read: `echoed` (what the declined model began before the
  last `fallback` block — thinking, a client call, a server call without its
  result or made from inside one that has none, a text block with nothing in
  it — never goes back, while a search goes back with the code execution that
  ran it, since every server call is answered by `tool_use_id`, and so does a
  result whose call is in an earlier reply — a hosted tool called beside one of
  ours answers at the start of the next one), `saidIn`
  (words join with nothing across a hand-over, since the next model continues
  the sentence), `callsIn` (only the answering model's calls run),
  `replyCostUsd` (each attempt at its own model's rates off
  `usage.iterations`, while the top-level `usage` covers only the answering
  one) and `withFallbacks` (**a request refused because of the field is sent
  again without it, and once that one is answered the process stops sending
  it and logs so, once** — the beta has been renamed twice, and a hub nobody
  updates must lose its fallback rather than its assistant. The match is
  narrow because the switch is process-wide: the beta's header or the plural
  `fallbacks` parameter, never a `fallback` *block* one conversation's history
  carries, which is that conversation's problem and its note's to answer).
  Haiku has no fallback and is sent nothing. A round
  answered that way says so (`ChatTurnContext.onHandOver` → a `handover` step,
  once per turn per pair), because the header names the model somebody chose.
  **Per-message effort (`mid-conversation-output-config-2026-07-01`) is
  deliberately not used yet** — three beta names already, raising effort
  through it is the less reliable direction (a spoken `low` back to a typed
  `medium`), and its meeting with the fallback, whose targets do not take it,
  is undocumented; a top-level change of effort costs one cache rewrite, which
  `docs/assistant.md` weighs;
  `chat/openai-transport.ts` is the Responses API over plain `fetch` — **no
  second SDK for a Pi to download**, the same decision `openai-agent.ts` made —
  with `summary: 'auto'` as that vendor's spelling of the summarized-thinking
  lesson, `store: false`, and an SSE parser that **buffers across chunks**,
  since a frame split mid-delta is the ordinary case rather than the edge.
  **Every OpenAI request sends its system prompt as the first `developer` item
  of `input`, never as top-level `instructions`** (`developerMessage`,
  `openai-wire.ts` — this transport, `openai-agent.ts` and the name a
  conversation gets). From GPT-6.2 on the API appends `instructions` *after*
  `input` and bills them uncached on every request, so the one part of a
  conversation that never changes would be the one part never cached; at the
  head of `input` it is the start of the cached prefix on every model. The
  same release drops the reasoning carried with an earlier item that is
  edited — which no loop here does: a conversation is only ever appended to.
  `chat/transport.ts` picks one behind a **dynamic import**, so a home with one
  key never loads the other vendor's client. `test/ai-openai-chat.test.ts`
  stubs `fetch` with a real SSE body rather than a parsed object, for the reason
  `test/ai-agent.test.ts` learned: a mock laxer than the thing it stands in for
  tests the mock.
  **One transcript store**, told apart by a nullable `surface` column on
  `automation_chat_messages` (null = `automation`, which every row written
  before it is). Two tables would be a second retention sweep, a second recap
  and a second step capture — and the second copy is where the bug lives. The
  rollback cost is named rather than discovered: an older build ignores the
  column and would list assistant chats among the automations ones, which is a
  confusing row on a build that has already failed its health check.
  **The handoff is the design, and it is three rules.** The *brief* is the whole
  interface — a self-contained task in the person's language, and the only
  thing that crosses — so the assistant never receives the other agent's tool
  calls, reasoning or transcript, which is what keeps its context the size of a
  conversation however many agents there come to be. And it is
  **acknowledged, never awaited**: `delegate` returns in milliseconds with the
  other agent's session id, the `POST /devices/:id/remap` lesson this
  repository has now paid for twice. What the app draws is a `handoff` row
  carrying that session id and nothing copied from it — the live trail, the
  questions and the rules are read from the sub-agent's own conversation, over
  the frames an app already draws. Its `status` moves as that agent's turns
  land, written by reading its transcript rather than by a second round with
  the model: the assistant is never re-entered for a job it has handed on —
  and said as **`amend` on the assistant's own session**, because the card is
  on that transcript and nothing here is a round ending. Both halves were
  wrong and each alone broke it: under the *delegated* session's id an app
  re-read the chat where nothing had changed and the card sat on "working"
  until the page was closed and reopened, and as `turn` it would have taken a
  live round's trail down with it whenever the other agent happened to move.
  **And a follow-up goes back to the conversation that did the work.** Every
  handover used to open a fresh one, so "now make it 11:30 instead" reached an
  agent that had never heard of the rule it had written five seconds earlier
  and paid to read the home again to find out what "it" was. `delegate` reads
  the last `handoff` row in *this* conversation for that agent and continues
  that session (`DelegateAgent.resume`, falling back to a fresh one for a
  session that can no longer be carried on). Continuing is the **default**,
  because the two failures are not the same size — no idea what is being
  talked about, against a little history nobody needed — and `fresh: true` is
  how the model says a job genuinely starts over. Read off the rows rather than
  remembered in a map, the `standingOf` rule; a second handover writes a second
  card and the **newest** one is the live one.
  **The registry is a table because of the third agent, not the second**
  (`src/ai/agents/registry.ts`): `delegate`'s description is *generated* from
  it, so adding an agent is one entry rather than a new tool, a new prompt
  paragraph and a release of both apps. `permission` is checked when the tool
  runs, so a member whose role cannot hand a job over gets a sentence the model
  reads out rather than a capability silently absent.
  **The agents' model list is its own** (`AGENT_MODELS` — Fable 5.2, Opus 5.6,
  Sonnet 5.6 and Haiku 5.5 on Anthropic, GPT-6.3 Astra, GPT-6.2 Sol, GPT-6.1
  Terra and GPT-6 Luna on OpenAI: the same four rungs on both), and the
  mapper's list stays strong-only: a descriptor is
  cached against a device model and shapes every unit of it for ever, while a
  chat is many small rounds answered with another message when the reply is
  poor. **Reading where a room picture's devices stand is on neither list**
  (`LOCATOR_MODELS`, `room-pictures/store.ts`'s `homeLocator`): each vendor's
  middle rung on the home's key, GPT-6.1 Terra first — OpenAI drew the picture,
  so its key has just answered — and Sonnet 5.6 only when that reading fails,
  whatever recognition runs on, since a misplaced point is one drag from right
  and is never read over once a person has placed it, and the drawing is
  answered only once its devices are read.
  **The provider follows the model id and there is no second column**
  (`agentProviderOf`): ids do not collide across
  vendors — `priceOf` has relied on that since the mapper had two — so one
  setting says both things and they cannot disagree, and an app's picker writes
  a model id whatever vendor it is on. **And resolution is key-aware**, which is
  the half a list-only version gets wrong: a home that has only ever had an
  OpenAI key still has `claude-opus-5-6` stored, because it is the default and
  nobody chose it, so resolving on the offered list alone points every
  conversation at a vendor the hub cannot authenticate to and answers
  `ai_not_configured` on a home that is configured. A stored choice counts while
  its vendor is *usable*; otherwise the hub falls back to the vendor that is. A
  **retired** id keeps its vendor off `MODELS` rather than `AGENT_MODELS` — the
  list answers `null` for one, which is the point of it — and runs its
  successor there, since the vendor was a real choice somebody made and the
  retired id was not. **An agent's `choosable` is its own, too**: both vendors
  usable, from the same `UsableProviders` the resolution reads — narrower than
  `mappingChoosable`, which counts a stored Claude subscription token that no
  conversation can run on.
  **One list, a column each**: the assistant and the automations agent
  are offered the same lists and choose independently
  (`ai_assistant_model`, `ai_automations_model`), because answering questions
  about the house and writing the rules it runs by itself are different jobs a
  home may want to spend differently on. The automations agent had no column of
  its own and read `ai_model` — the *mapper's* — which never showed, since that
  list offered one model and Sonnet was not on it, and was one added choice away
  from letting "which model recognises a device" decide "which model writes a
  rule". `effectiveAgentModel` is what **runs** as well as what is reported,
  which is the gap that cost the mapper a release. **And `modelLabel` reads the
  model's own row**, per provider, which is the same shape of gap from the other
  end: it names a model that has already run, and searching the offered lists
  meant a chat on a model offered to one surface only — and, the day it was
  retired, on *any* model — reported a raw id where the chat beside it had a
  name. Effort is `medium` here against the mapper's `high`; the mapper's is
  exposed to nobody, while each agent keeps a word of its own on the home's AI
  settings and a chat message may ask for its own round's (see *A spoken round
  thinks less* below).
  **What the provider line resolves is what runs**, and `openConversation` asks
  the vendor exactly once. The automations agent kept a second
  `provider !== 'anthropic'` refusal for a week after both loops existed — the
  assistant's twin of it had gone, and a test pinned this one as correct — so an
  OpenAI home could talk to the assistant and not write a rule, while the
  assistant offered to hand it the job. `automation_needs_anthropic` now means
  only a subscription token with nothing usable beside it, on both agents.
  **And the same assistant can be talked to.** `src/ai/voice/` opens a GPT-Live
  session for the phone: the hub takes the phone's **WebRTC offer**, attaches
  the whole session — model, voice, instructions, history, delegation mode —
  posts both with the home's key and hands back the SDP answer. The phone holds
  the audio, because a hop through a Pi is latency nobody would tolerate, and
  it is handed **no credential at all**. `docs/assistant.md` is canonical.
  Nine rules. **WebRTC is the API's answer, not a preference**: Live's
  WebSocket authenticates with the *project key* and is documented for
  server-side audio, and there is no ephemeral client secret anywhere in the
  family — so a phone holding a Live socket would be a phone holding the home's
  key, which is the one rule this surface exists to keep. It is also Opus over
  SRTP against base64 PCM16 over TCP, which is a twentieth of the bytes with a
  jitter buffer and loss concealment. `audio.format` is not sent: WebRTC refuses
  it and negotiates its own. **`delegation.type: 'client'` is the architecture in one field**: the
  voice asks *this hub* for help rather than a model OpenAI hosts, so the home
  keeps its own agent, its own tools, its own transcript and whichever provider
  it picked — `responses` would have taken all four away the moment somebody
  started talking. **There is no tool catalog and no fast path**, and that is
  this API rather than a choice: client delegation makes no structured tool
  calls at all (`session.delegation.created` carries an id, no request text and
  no arguments), so the `ask_home` tool, the generated catalog and the
  `POST /assistant/voice/tool` route are gone. It is not slow for the reason it
  looks — the assistant's `control_device` is an in-process registry call, so a
  lamp is one LAN round trip and one model round, and the voice says "one
  moment" and keeps listening while it happens. **The delegation loop lives
  here, on a sideband** — a second connection onto the same session
  (`wss://…/v1/live/sessions/{id}/attach`, the home's key again) — because
  somebody has to assemble the request from the transcript, and doing that on
  the phone added two LAN legs to the one thing measured in how fast a lamp
  goes off. The API's rule is one owner per action, since both connections see
  everything: the sideband owns delegations, the transcript and the usage; the
  phone owns the audio and sends `session.close`. **`sideband.ts` is the socket
  and `delegation.ts` is what the frames mean**, split for the reason
  `adapters/matter/settling.ts` is its own file: reading those rules through
  the socket means dialling `api.openai.com`, so a rule every spoken request in
  the house goes through would be a rule no test could reach —
  `test/voice-sideband.test.ts` drives it frame by frame instead. `askAloud` is the whole
  handler and is ten lines where the phone's was sixty, because the wait is the
  conversation's own `inFlight` rather than a socket, a subscription and a
  resumed continuation — and it runs the *ordinary* path, so a spoken exchange
  leaves the same two rows a typed one does. That also fixed a real duplicate:
  the phone wrote the person's sentence itself **and** sent it as a message. The
  one cost is that a sideband is sent copies of both directions of audio with no
  way to decline, so `frameType` reads the type off a bounded prefix and drops
  audio before parsing. **A drop is not the end of the session**: the phone's
  audio is on its own connection, so a sideband that went quiet left the voice
  saying "one moment" to nobody. An unexpected close reattaches on a short
  backoff, each attach replays the last three seconds (`LIVE_REPLAY_MS`) so a
  swallowed delegation comes back, `VoiceDelegation.replayed` reads each event
  once (by `event_id`, else by a fragment's place on the clock), frames wait in
  an outbox while the line is down, and the line is settled only once it ends
  for good — `close()`, a 4xx attach, or the tries running out, with a
  connection counting as a success only after it has held. **And an append is
  bounded in estimated tokens as well as characters** (`token-estimate.ts`):
  the 500-token cap was met at half of `LIVE_APPEND_CHARS` in Chinese, Japanese,
  Korean or Thai, so an answer is cut at a sentence inside both, and a refusal
  that happens anyway is sent again at half the budget rather than lost.
  `docs/assistant.md` has both. **And a superseded answer is told apart on the
  session's own clock, never by counting fragments** — the rule that says
  whether the assistant's answer is *spoken* (`commentary`) or merely *known*
  (`thinking`). The model asks for help the moment it has understood, so the
  closing fragments of "turn the kitchen light off" are transcribed *after* the
  notice: a fragment counter demoted almost every answer in the house using the
  very sentence that asked for it, which is a voice assistant that silently
  stops answering out loud. A delta's `start_ms` against the delegation's own
  offset is what tells the tail of a request from a new one — before it, the
  fragment is already represented in what was sent and is dropped; after it,
  the person really has moved on. With no timeline at all the answer is
  **spoken**: a slightly late sentence about something the hub has already done
  costs far less than never hearing that it happened. **The same clock
  separates two things said from one**: the deltas carry no punctuation between
  utterances, so "Hi", a pause and then a request concatenated into one line —
  asked of the agent that way and shown that way in the row an app draws — and
  a gap of `UTTERANCE_GAP_MS` is written down as a line break instead, silent
  when either end of it is unknown. **And what the voice answered by itself is
  left out of the next request**: `heard` is a list of utterances rather than
  one buffer, `session.output_transcript.delta` retires one the voice has
  answered, and the **newest is never retired** — "one moment" is assistant
  speech landing after the very request about to be delegated, so retiring on
  it would hand the agent an empty question. Without that, an utterance the
  policy told the voice to answer itself arrived glued to the front of the next
  one, the agent answered the pair, and the phone dropped the caption of the
  answer already given because a row had landed covering it. **And what comes back is said as it was
  written**: the prompt asks the voice to relay the answer rather than retell
  it, because the page and the room are one conversation and a re-wording
  leaves somebody reading one sentence while hearing another. **The prompt is split the way
  the migration guide says**: style and *when to ask* to the voice, business
  rules and the shape of the home to the backend — which is the assistant,
  whose prompt already carries them. It is written to the prompting guide's own
  structure, labels included (`Backchannel policy`, `Interruption policy`, and a
  `Delegation policy` split into *Backend tools* / *Delegate when* / *Do not
  delegate when*), plus the two "optional" controls a **room** makes mandatory:
  keep listening through a pause, and don't treat a television as a request.
  What is left beside the policy is the home's **names** — rooms, devices, and
  the scenes somebody could ask for, bounded by `NAME_LIMIT` because the live
  model's context window is small — no ids, endpoints or capabilities. The
  scenes are there for the devices' own reason: the voice cannot run one, but
  "put Movie night on" has to be heard as a *name* and said back the way the
  home spells it. Only pressable, enabled rules, since nobody asks a `watching`
  rule for anything out loud. **And the policy has to say the names are for
  hearing rather than for answering**, because the model is looking at the list
  and not at the heading over it: asked what scenes the home had, the voice read
  that list back — the one that deliberately leaves out the `watching` rules and
  the switched-off ones — and said that was all there was, on a home with three.
  Every heading is hedged (`SOME ROOMS, BY NAME`), "a still-current result"
  names the backend as where it came from, and one sentence says plainly that
  what the home *has* is the backend's answer every time, even when a name is
  right there. `test/voice-prompts.test.ts` pins the labels and
  the bound, because the way it regresses is somebody flattening the policy into
  prose or copying the assistant's prompt back in.
  **The answer is written for the ear at the other end.** The voice prompt used
  to ask GPT-Live to relay the assistant's answer word for word — a rule the
  API will not keep (`commentary` is documented as content the model is trained
  to paraphrase) defending text that should never have been handed over in that
  shape (the assistant writes for a three-inch phone column, bullets and bold
  included). So `askAloud` puts one line on `ChatSession.priming` and the
  assistant's system prompt carries a *SOMETIMES YOU ARE BEING SPOKEN TO*
  section it switches on: no formatting, numbers as a person says them, one or
  two sentences, a transcript read as speech, nothing announced as done that
  was not done. **The rules live in the system prompt and only the marker is
  per turn**, because that prompt is byte-identical for the life of a build and
  sits behind a cache breakpoint. Priming rather than the message itself for
  the reason `rememberSaved` uses it: it reaches the model and is never written
  down, and the row this turn writes is what the person actually said.
  **A spoken turn carries what everything is doing right now**, which the
  cached first message cannot: it is written once, so a snapshot there would be
  answered from confidently an hour later, and `get_device` is the right answer
  for a chat. Out loud it is a whole model round — "is the kitchen light on"
  was one round to call the tool and a second to say the answer, doubling the
  term that dominates a spoken exchange on most of what anybody asks a house.
  `spokenStateDigest` builds one at the moment of the turn onto `priming`:
  bounded to what somebody asks out loud, skipping an endpoint with nothing to
  report, **keyed by id** (the first message is the index), in `get_device`'s
  own raw units, with a battery only under 20%. Spoken turns only — a typed
  answer is read when it lands, and the agent trail makes that wait legible.
  **And it has to say that it replaces the tool call.** `get_device`'s own
  description and the system prompt's *Look before you act* both send the model
  there for a current value, and both are right for a typed turn — so the
  digest says the reading is current, that a device missing from it reports
  nothing, that a plain reading is answered from it, and **names** what still
  needs the tool (a colour, a thermostat's limits, a fan percentage, a battery
  that is not low, settings, learned buttons). "Anything else" was the first
  wording and it is an invitation: two nudges towards a tool and one weak hint
  away means the tool gets called and the round is spent anyway.
  **And a round that outlives the phone's patience says so.** The app hangs up
  after a minute of silence and the assistant gets two, so a slow answer landed
  on a dead line. Every `PATIENCE_MS` an unanswered delegation gets a
  `commentary.append` on its own id; the model speaking resets the phone's
  clock. It says only that it is taking a while — the hub knows a round is
  running and nothing more, and naming a tool call it cannot see would be an
  invention.
  **And a question is an answer.** `askAloud` took `agent` and `note` rows
  only, which drops the third arm — `ask_user`, which is exactly where this
  agent's prompt sends it when a request is ambiguous about *what to do*, and
  the commonest thing to be ambiguous about out loud. The scan fell off the
  end, `null` reached the sideband as "that could not be worked out", and a
  refusal was spoken over a good question with two tappable options. Question
  rows are spoken now with their **options folded into the sentence**, because
  the model writes the choices into `options` and leaves the question bare. **It is the same transcript, both ways** —
  `askAloud` writes rows under the caller's own member id so the page fills
  in while somebody talks and `revive()` can continue it by typing, and
  `liveHistory` seeds the last few exchanges into `session.input` so pressing
  the microphone on a page you have been typing on carries one conversation on
  — **bounded in characters as well as messages** (`LIVE_HISTORY_CHARS`),
  because that list is capped at 8,192 tokens as well as at 128 messages and a
  transcript row holds 4,000 characters, so a count alone had a long
  conversation refused on every attempt rather than answered with less history.
  **And writing into somebody else's conversation is refused**
  (`maySpeakInto`): `askAloud`'s third arm is `open()`, which is for the id
  `beginVoice` minted and refuses nothing, so another member's session id
  reached it and the round wrote into their transcript — `revive()`'s ownership
  rule held one arm further along, with `409 not_your_conversation` on the
  route so it is a sentence rather than a voice that answers nothing.
  `beginVoice()` is still a few lines (no provider conversation here to hold)
  and marks `spokenSessions`, which is the only thing left that knows a command
  was *spoken* now that every one arrives as an ordinary assistant turn — read
  at the moment of the command, since one conversation can be typed in the
  morning and talked to in the evening. **The mark goes on after the sideband is
  attached**, because attaching replaces the one this conversation was holding
  and a replaced sideband settles, which is what clears the mark: set first, it
  was cleared by the line it belonged to, and a session nothing attached to
  stayed marked for the life of the process.
  **A spoken round thinks less, and that is per *turn* rather than per
  conversation.** `ChatEffort` is `low`/`medium`/`high` and nothing else,
  because the value goes straight onto two vendors' wires
  (`output_config.effort`, `reasoning.effort`) and a word only one of them
  takes is a 400 in somebody's kitchen rather than a checker error — widening
  it means checking both, or giving the transport that cannot a mapping.
  `ChatTurnContext.effort` is what a round runs at, and three things decide
  it, the first that speaks winning.
  `AssistantChat.spokenOrigin` (`low`, `voice`) is the first. The same question
  genuinely costs differently out loud: a typed answer is read when it lands,
  so a few seconds more deliberation is free, while a spoken one is somebody
  standing in a room after the voice has said "one moment" — and the work is
  usually smaller than it looks, since "switch the kitchen light off" is one
  tool call against a catalog the agent can already see. It has to be the
  **turn's** because a transport is built once and holds the history, while one
  conversation is typed in the morning and talked to in the evening —
  `spokenSessions`' own reasoning.
  **The second is the person, per message, from the hub's three words.** What
  a chat's picker sends is `effort` on the one message (`ChatTurnRequest`),
  which `say` turns into that turn's `TurnOrigin`, so it lasts exactly one
  round and is written into `ai_runs.effort` like any other. **The third is the
  home's own word for that agent** (`ai_assistant_effort`,
  `ai_automations_effort`; `SettingsService.agentEffort`, `PATCH /settings/ai`'s
  `assistantEffort`/`automationsEffort`), for every typed round that named
  none. This rule used to end "exposed to nobody: two knobs for one decision is
  one too many", and for as long as no round could choose, that was right —
  the model was the one lever. Once people choose effort in a chat, the rounds
  nobody chose for need an answer somebody can read and change: a job the
  assistant hands to the automations agent has nobody in that conversation to
  pick, and an app older than the picker sends nothing. So each agent keeps its
  word **beside its model**, the shape the model already has — a home default,
  a chat's own choice over it. Five rules hold it. **The vocabulary is
  `CHAT_EFFORTS`, the hub's** (in `models.ts`, the one AI module the settings
  service may import), `satisfies`-pinned to `ChatEffort`, validated by the
  routes and advertised on `GET /hub`'s `chat` block and on each agent's block
  of `GET /settings/ai` — an app draws words for the hub's list and never ships
  its own, so widening it is still the two-vendor check above and nothing else.
  **The home's word is validated on the way in and re-read on the way out**
  (`knownEffort`), unlike a model id: an effort goes onto the wire as written,
  so a word a rolled-back build cannot send falls back to `AGENT_EFFORT` rather
  than reaching a vendor. **It is read when each turn begins** (`homeEffort` in
  `runExchange`), never when the conversation opens, so a change on the AI page
  reaches the next round of a conversation already open, and the round is
  always *sent* an effort rather than left to the transport's own, so what
  `ai_runs` records is what was asked for. **A spoken turn's `low` still
  wins**: `askAloud` passes its own origin and `say` reads a request's effort
  only when no origin was given, because the voice is answering somebody
  standing in a room whatever the home or the chat's picker last said. **And a
  home that never chose runs exactly as before**: the default is
  `AGENT_EFFORT`, and an older app that sends no effort gets the home's word —
  which, until somebody sets one, is the `medium` it always got.
  **And `AutomationTurnContext` declares `effort`** (and `images`) beside
  `ChatTurnContext` — the runtime passes one object to both agents, so leaving
  a field off one type worked at runtime and hid from the contract that this
  agent's rounds can be asked to think harder: the `onSaid` lesson.
  **A conversation's model is the conversation's, and a different one is a
  different conversation.** `model` on a message (validated at the route
  against `requestedAgentModel`, `409 model_unavailable` before anything is
  written) moves this conversation and nobody else's; the home's columns are
  untouched. `requestedAgentModel` is deliberately narrower than
  `effectiveAgentModel`: a stored column nobody chose must
  never become a refusal, but a pick somebody made a moment ago must never be
  quietly answered by a different vendor, so an id it cannot run is `null` and
  the subclass falls back to the home's setting only for a *revived*
  conversation. **A retired pick is succeeded, not refused** (`offeredAgentModel`):
  same vendor, same tier, and said rather than hidden, since the route writes the
  model that will run onto the person's row. Refused, updating a hub moved a chat
  on the cheaper tier onto the home's default at twice the price. Four rules. **A switch happens when the turn begins**, inside
  the per-session chain (`exchange` → `switchModel`), never when the message is
  taken — a switch queued behind a running round must not pull the
  conversation out from under it. **It is `revive()` on purpose**: a fresh
  provider conversation on the new model, primed with `recapOf` the rows it
  has been through (the message itself is the turn about to run), because a
  vendor's history — signed thinking, encrypted reasoning — is not something
  another model will take. Those rows are `settledRows`, **not "everything
  before the message"**: a message sent while a round runs is written at once,
  so its row lands *ahead* of that round's answer, and one queued behind it is
  written already too — cutting at the message loses an answer somebody has
  read, and taking everything recaps a waiting message the model is then sent
  again. **And it is all of what the old conversation remembered**
  (`primingFor`, `ChatSession.recallFrom`): a live history held every row, so
  `RECAP_MAX_ROWS` is a revival's bound and not a switch's — capping a switch
  at forty cut the original request out of a chat that had never stopped —
  while a *revived* conversation's memory is the tail its own recap was, so a
  switch after a revival keeps to that rather than growing back. **It is
  opened on `openedTopic`, never `topic`**: the automations agent fills
  `topic` with the first rule a conversation *writes*, for the ledger, and
  opening on that framed a chat that had written two rules as an edit of the
  first, told to submit with `replaces` set to it. **Spend is banked before the swap and the cursor reset after**
  (`settleSpend`, `replaceConversation`): `record` writes the delta between
  `costUsd()` and `recordedUsd`, so swapping without banking loses what the
  old conversation ran up since its last row, and not resetting under-records
  the new one until it passes the old total — and a swapped-in conversation
  that is closed before it runs writes no `$0` row (`unrun`). **And a revived
  conversation reopens on the newest user row's `data.model`** (`modelFromRows`)
  while it is offered and usable, else the home's setting — a message naming
  no model leaves a conversation on what it runs, live or revived, so a restart
  cannot quietly move somebody's chat back to the default. A pending recap is
  replaced rather than stacked (`primingFor` drops one that was never sent), and
  what is not a recap — `rememberSaved`'s ids, a spoken turn's marker — stays.
  **A photo is sent for one round and kept nowhere a model can reach, and the
  session is rebased to let it go.** The one copy the hub may hold is its
  sender's choice — `keepPhotos` on the message and their own switch on — and
  that is a file in `src/photos/` (`say` → `ChatRuntime.keepPhotos`, one photo
  decoded at a time, the row carrying `kept: {id}` and never bytes), which no
  round, recap, retry or handoff ever reads. `ChatTurnContext.images` → the agent's `send`/`answer` →
  `ChatTransport.pushUser(text, images)` / `pushToolResults(results, images)`;
  the vendor shape lives in the transport (image blocks ahead of the words on
  Anthropic and after the `tool_result`s an answer closes; `input_image` data
  URLs on OpenAI, as a `user` item after `function_call_output`s, which are text
  only). Five rules. **No photo, no array**: a text-only message is pushed as
  the plain string it always was, so every conversation that never sends one
  keeps a byte-identical, still-warm cached prefix. **No empty text block** —
  Anthropic refuses one — so a photo on its own is just the image, and a
  wordless *answer* to a question says so in its tool result
  (`QuestionGate.answer`), since a result has to say something. **The row
  records what a photo was, never its bytes** (`userRowData`: `type`,
  `mediaType`, `ref`, `width`, `height`, `bytes` from `base64Bytes`), and only
  the keys the request named, so an older app's message is stored exactly as
  it was. **A photo with no words stores a caption as `text`** (`Photo`,
  `2 photos` — `photoCaption`) and `data.wordless: true`: `message` was never
  empty before photos, an older app draws a person's row from `text` alone, and
  an empty one read as a blank bubble with an answer about nothing under it.
  The model is sent the words the person sent, and every reader of a row's
  words — the recap, `liveHistory`, the list's title — asks `isWordless`
  rather than taking the caption for something said. Nothing in this
  subsystem writes a request body anywhere else —
  `ai_runs` holds no text and chats record no `ai_run_exchanges`, and a suite
  searches all three tables for the base64. **The provider history is the one
  place a photo outlives its round, and it cannot be edited**: Fable 5.2,
  Opus 5.6 and Sonnet 5.6 bind each thinking block to everything ahead of it and
  check it on every key, so cutting an image block out of the middle is a conversation the API refuses. So once a round that
  carried a photo ends — success or failure, in the chain, before the next
  queued turn — `rebase` banks the spend, opens a fresh conversation on the
  same model and primes it with the record of every settled row. **Whether or
  not the session is still in the map**: `close` (a `DELETE`, an eviction)
  lets the turns queued on a conversation finish, and standing down for a
  closed one sent the photo again with each of them — the map is never written
  there, so a closed session is not brought back. A reopen that fails drops
  the session from memory and marks it **`dropped`**, so a turn already queued
  on it is answered with a note instead of running on the history still
  holding the photo (and the key it was opened with, which may be the one just
  removed); the next *new* message revives it.
  **What is held is bounded across the hub, not only per message**
  (`ChatPhotoBudget`, one for both surfaces): a message is acknowledged at once
  and its photos wait with its turn, so the per-message bounds alone let
  messages queued behind a round — or sent into eight conversations — hold as
  many megabytes as anybody sent, on a board sized for one. The budget is one
  message at the ceiling in base64 characters, taken in `start`/`reply` before
  an eviction, a conversation or a row, and released in `exchange`'s `finally`
  — after the rebase, and on the paths that never run (a model gone unusable, a
  dropped session). Past it is `409 photos_busy`, the `portrait_busy` rule in
  bytes; words are never refused for it.
  Left in place, every photo would sit in RAM for the session's two hours on a
  board with thirty megabytes to spare and be re-sent and paid for on every
  later round. **The recap says a photo was there** ("They said: … (with 2
  photos, no longer available)", "They sent 1 photo (no longer available).")
  — and so does `liveHistory` for the voice — because "what about the colour?"
  reaching a model with no idea there was a picture is a confident wrong
  answer. A photo never crosses a handoff: the brief is text.
  **A declined message is rebased away the same way**, and kept in the
  transcript (`rebase(…, declined)`): left in the vendor's history it rides
  along with every later request — the next message joins it as one user
  turn — so the classifier that declined it declines what follows. **Every
  record a conversation is rebuilt from leaves it out**, not only the first
  (`declinedRows`, read by `recapOf`): a switch of model, a photo let go and a
  revival all recap the transcript again, and a recap that put the message
  back would put the refusal back with it. A line stands where it was ("They
  sent a message here that was declined…"), and goes once the message is
  answered again (`retried` on its note). `declinedPriming` adds what that
  round had already done, and only when it had done something. One rebase
  covers a declined turn that also carried a photo. Vendor-agnostic: it is the
  runtime's, off the pump's `stopped` arm with `refused: true`.
  **A failed round's note says which model failed and why, and offers the
  other vendor's** (`chat/failure.ts`: `failure` — provider, model, an open
  `kind`, `transient` where asking the same model again may work — and
  `switchTo`, the other vendor's model **on the failed one's tier** where this
  home holds its key (`agentCounterpart` in `models.ts`: Terra is answered by
  Sonnet, never by Opus at four times its price). The tier is a field on the
  model's own `MODELS` row, so a new model needs only its row and its offer;
  two on one tier go to the nearer price, a tier the other vendor lacks to the
  nearest one, and the suite refuses an agent model with no tier or an offer
  more than three times dearer or cheaper than the model that failed; the
  sentence is written for somebody whose account ran out of credit, never the
  provider's status and JSON). A refusal is one of these and a cost cap or the
  round limit is not. **`retry()` answers a failed message again**
  (`POST …/chat/:id/retry`, `chat.retry` on `GET /hub`) with no second row.
  **The message is the one the note names** (`failure.messageId`, from
  `ChatSession.answering`), never merely the newest before it: a message sent
  while a round runs lands *ahead* of that round's note, so "the newest" was
  the one still queued, answered twice while the failed one never was. Only
  from the newest row, and not when a message of the person's lies between the
  one named and its note — the conversation has moved on (`retryTarget`; a
  note older than the field is read the old way only where one message
  trails). Only once at a time (`retrying`, claimed in the same tick as the
  check and held until the turn has written its answer). **Asked again when
  its turn comes** (`stillAskable`): a turn queued ahead may have answered in
  between, and then the retry is let go without a word — and so it is when
  the transcript cannot be read at that moment, since the recheck runs before
  the turn's own `try` and a rejected `inFlight` takes the hub down; a mark
  that cannot be written (`retried`) costs the mark, never the answer. On a conversation
  reopened even on the same model (`switchModel(…, retry)`), primed without
  the note and told what the failed round had already done (`retryPriming`):
  **only the steps marked `done`**, a change that took — never one a model
  tried and the home refused, nor a rule accepted and never saved, since
  telling a model those stay done is telling it something exists that does
  not. **`data.retried` is written only once the conversation is open**: a
  model that cannot be started writes its own `unavailable` note naming the
  same message instead, and a revival — `modelFromRows` reads `retried` — must
  never come back on a model nothing answered on. Photos are the app's to send
  again; one whose photos do not come back is sent with a line saying they are
  gone (`retryText`).
  **A round can be stopped part-way, and a stop keeps what it had**
  (`POST …/chat/:id/stop`, `chat.stop` on `GET /hub`; `docs/assistant.md` has
  it whole). Five rules. **The signal is per turn** — `TurnAbort` in
  `chat/agent-loop.ts`, the watchdog and the person's `ChatTurnContext.signal`
  behind one signal whose *reason* tells them apart (`StopRequested`,
  `haltedBy`). It replaced one controller for the conversation's life, which
  was a bug of its own: a controller aborts once, so the first turn to outlive
  the watchdog left every later round refused the instant it was sent, until
  the idle sweep. A test holds a conversation past a timeout and answers it
  again, against a fetch stub that refuses an aborted signal the way a real one
  does — the laxer stub passed the old bug. **A stop is a round, never a
  throw** (`ChatStop` `halted`): what had streamed is the answer, and only its
  *words* go onto the history — a thinking block without its signature or a
  tool call without its whole input is a conversation the API refuses for
  good. **It lands only where the history is whole**: mid-reply, before each
  tool call (the rest answered *Not done*, a pending question retracted), or
  between rounds. **The turn ends as whatever it had got to, with `halted` on
  it**, so the runtime records it exactly as it would have — prose, the
  handoff cards, a rule the model was told is saved — and then writes the
  `data.stopped` note and one line of priming. **And it is paid for**: Anthropic's
  prompt is exact from the `message_start` snapshot the SDK keeps through the
  abort; OpenAI's is estimated, a photo as `PHOTO_TOKENS` rather than its
  base64; the reply is `tokensIn` of what streamed. **A stop after a
  hand-over is two attempts** (`addHalted`, told by a `fallback` block in the
  snapshot): the snapshot's prompt is the declined attempt's and bills at the
  model asked for, not the one the SDK relabels it with, and the model that
  took over read the prompt again — counted as the same prompt, uncached,
  since a cache is per model — and wrote what streamed. Only the running round
  stops (`ChatSession.halt`, set when the turn begins and cleared when it ends),
  and never a job already handed to another agent.
  **And a turn writes down what it ran at and how it was asked** — `ai_runs`
  gained `effort` and `via` beside `provider`/`modelId`, filled from
  `ChatSession.origin`, which `runExchange` resolves at the moment a round
  begins. That is the same question those two columns already answer, and it
  had one honest answer per row and nowhere to put it: two conversations on
  one model, one spoken and one typed, were the same row twice at different
  prices, and the first thing anybody asks about a bad answer is what was
  behind it. **Two narrow columns rather than a `meta` blob**, because both
  are closed vocabularies a screen groups and sums by, and a JSON bag is
  neither queryable nor reviewable — `ai_run_exchanges` is where *content*
  goes, and its rule that nothing carries a credential is what keeps these two
  cheap to add beside it. **Read back, never re-derived**, the rule `modelId`
  already follows: a log is about what ran, and every setting behind it moves.
  **Null is a real answer** and both are nullable for the same reason: a row
  written before this has neither, a portrait has no effort, a device
  recognition nobody asked for has no `via`, and the `voice` meter below is a
  line rather than a generation — it carries `via: 'voice'` and no effort,
  since GPT-Live has no such setting and a number invented here would be the
  one field in this log that was never true of anything.
  **Two meters**: an `ai_runs` row of `kind: 'voice'` at $0.05 a minute beside
  the `assist` rows the delegated turns write, because GPT-Live bills for time
  on the line — silence included — and the model behind it bills for tokens.
  The seconds are the **session's own** (`session.usage.updated`, with
  `session.closed` for the last word), read on the sideband and recorded once
  however the line ended, rather than the phone's stopwatch they used to be: a
  phone can be force-quit and a stopwatch counts the dial and the teardown too.
  Clamped to `SIDEBAND_MAX_SECONDS`, since nothing can have cost more than the
  socket reading it stayed attached for.
  **A session that never said still settles, at zero.** Usage arrives about
  once a minute, so the sessions carrying no number are exactly the short ones
  — and settling clears the `spokenSessions` mark as well as writing the row,
  so hanging both on there being a number left the mark on precisely those and
  logged a later typed follow-up as speech. No seconds, no row: `$0.00` about a
  line that plainly ran is a claim where nothing is the truth. And
  **`live-wire.ts` is the only file that names one of that API's fields**, with
  `LiveWire.swift` its mirror: it is the one thing here nobody can check by
  running the suite, and it has been got wrong twice — a wrong *mode* read as a
  wrong model id, then a WebSocket kept with a client secret assumed to exist
  for it. Both times the containment is what made the fix a constant and a
  route rather than a hunt through an audio pipeline.
  **`control_device` is the one tool that writes to the home**, through the
  registry's ordinary path and into the activity log **named for the person who
  asked** — the feed is read a week later and "the assistant" is nobody anyone
  can go and ask. **Bounded per device, never per reply**
  (`ASSISTANT_MAX_COMMANDS_PER_DEVICE`): it was eight commands a reply, which
  cut every whole-home request short — fifteen bulbs, eight switched off and
  permission asked for the rest — so a sentence somebody can say in one breath
  could not be carried out in one reply. One device worked over and over is a
  loop, and that is all the bound stops. **And one response carries every
  device a request covers**: a message has `ASSISTANT_MAX_TURNS` (10) rounds,
  so a model pacing itself a device a round would run out of them at about
  nine devices — the prompt and the tool's description both ask for all of
  them in the same response, and a suite drives twenty through one round.
  **And its result names the battery wait only for a device that has one**
  (`runsOnBattery`: a declared `battery` capability or a battery reading). It
  rode on every command's result, and the model passed it on about whatever it
  had just switched — "a mains outlet, not a battery device" after a plug came
  on — while the system prompt already says what a sleeping device means.
- **A conversation names itself beside its first round, and the name is a
  frame of its own.** `chat/chat-title.ts` asks the cheapest model of the
  conversation's own vendor (`TITLE_MODELS`: Haiku 5.5, GPT-6 Luna) at `low`
  for two to six words in the person's language, and only on a failure the
  other vendor's; `ChatRuntime.nameIfUntitled` asks the moment the person's row
  is written, **off the turn chain and never awaited**, so a name can never hold
  an answer up. `docs/assistant.md` (*A conversation's name*) is canonical. Four
  rules that bite. **Never a new chat phase**: every shipped iOS build reads a
  phase it has never met as `turn` and ends the round on screen, so the name
  goes out as `{type: 'chatTitle', chatTitle: …}`, which every client drops
  when it does not know it — and anything else new for the chat stream takes
  the same road, as `chatRound` did: a round as far as it has got
  (`ChatRuntime.roundsSoFar`), sent to a socket the moment it subscribes and
  ahead of every frame still to come, because a `delta` is only the next few
  words and a phone that came back mid-reply otherwise drew a hole. What it is
  built from is kept beside the steps as the round goes (`ChatSession.live`);
  a new callback that changes what a page shows has to keep its half there
  too, or the snapshot and the frames disagree. **Stored on the person's row** (`data.chatTitle`) and announced
  only once written, so `list()` repeats what the socket said and a revival
  reads it back rather than asking twice. **`NONE` is an answer, not a
  failure**: the next message is asked about (up to `TITLE_MAX_MESSAGES`) and
  the other vendor is not asked to overrule it — and a message that arrived
  while that attempt was out is the next one, held in `nameAgain` and offered
  as the attempt comes back rather than dropped by the one-at-a-time guard,
  since the attempt read the rows before it was written. And **the cost is the
  conversation's** — `sideUsd`, banked by `record` with the next row, so the
  ledger's 250 rows are not spent on fractions of a cent; both cursors move
  before `record` awaits anything, or a name landing as a conversation closes
  is counted twice. A runtime whose conversations are stand-ins names nothing
  unless a suite hands it `askTitle` (`standsIn`): left to the default, every
  suite that opens a conversation would reach a vendor through the name.
- **The panels agent is the third on the shared runtime, and what it makes is the
  runtime's to write down** (`panel-chat.ts`, `panel-agent.ts`, `panel-tools.ts`,
  `panel-prompts.ts`; `docs/panels.md` is canonical). Seven rules. **Everything it
  writes is a draft**, which is why it may write without asking, and only
  `publish_panel`, on somebody's word, puts one on a page — through
  `panels/activity.ts`, the sentences the routes use. **A write is a call like any
  other**: the checker's answer is its result, the turn goes on, and it ends when
  the model has something to say. So **a card is no arm of the turn**: a loop
  reports what it kept (`ChatTurnContext.onPanel`) and `recordPanels` writes a
  `panel` row for each, newest version once, *before* whatever ended the round —
  words, a question, a stop, a vendor gone. An arm of its own would have lost the
  card in every ending but one, which is how the automations agent's held rules
  were once lost. **It is watched being written**: a tool that says `streams` has
  its arguments reported as they arrive (`onWriting`), and `chat/panel-draft.ts`
  turns that into `panelDraft` frames — the whole markup each time, throttled by
  its length, to the member whose conversation it is. On Anthropic that takes
  `eager_input_streaming`, or an argument arrives in one piece at the end.
  **Nothing of it reaches an app that did not ask** (`CHAT_DRAWS`): `draws` on a
  message is what gives the assistant its card tools and this agent as somebody
  to hand work to; the test holds the prompt without it to the one there was.
  **The kit in a prompt is generated from the catalogue** (`panels/words.ts`), in
  full for this agent and in brief for the assistant — never write an element's
  name into a prompt by hand. And **the row says a version, not a state**: whether
  a draft has been taken up since is the panel's own to answer.
- **Who answers a conversation is asked in one place** (`ChatRuntime.whoAnswers`):
  the agent's own setting or the conversation's own choice, the vendor off the
  model, the key, and the two refusals. It was written out twice and one of the
  copies kept a refusal the other had lost for a week.
