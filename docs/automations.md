# Automations

Canonical for `src/automations/`. Read this before touching the DSL, the
engine or the guards. `docs/api.md` is canonical for the routes and the socket
frames.

An automation is a rule the home runs by itself. **A scene is an automation
with a manual trigger** — there is no second system for scenes and there
should not be one, because "press this and the house does that" is this object
with one trigger kind.

A conversation here can also be **started by another agent**: the assistant
hands automation work over rather than learning the DSL, and what arrives is an
ordinary conversation whose first message is the brief it wrote — nothing about
this agent changes for it. See [`docs/assistant.md`](assistant.md) for the
handoff contract, and for why the assistant never sees this conversation's
rounds.

---

## The two halves, and why they are separate

| | Runtime | Authoring |
|---|---|---|
| Runs | always, for years, offline | minutes in a hub's life |
| Needs a key | **no** | yes |
| Needs the network | **no** | yes |
| Deterministic | required | not required |

The consequence is a rule, not a nicety: **a deleted API key stops automations
being *written* and does not touch the ones that exist.** "Stop spending my
money on this for now" must not put the lights out on a schedule. (`ai_enabled`
is device recognition's switch and stops neither — the writing agent does not
read it.)

---

## The document is data

`AutomationDocument` (`src/automations/schema.ts`) is zod-validated and
**interpreted, never executed** — the `MappingDescriptor` rule, held up here by
five things rather than one:

- **The process holds the house.** The service account can read
  `<data>/hub-secret.json` (the key every AI credential is encrypted with), the
  token hashes in SQLite and `<data>/update/`, where a write starts a root
  unit. A rule written by a model — or by a guest who lives here — must never
  reach any of that, and `vm` is not a security boundary.
- **There is no compiler on a Pi.** The bundle is `dist/` plus production
  `node_modules`.
- **A rule has to be shown to a person**, in their language, on a phone.
- **A rule has to be checked before it runs** — does that device exist, does it
  have that capability, will this fire two hundred times a day, does it form a
  cycle with another rule.
- **A rule outlives the build that wrote it.** `install.sh` rolls back on a
  failed health check, so a document saved by a newer hub meets an older one.
  `version` is defaulted rather than required for that reason, and a document
  this build cannot parse is **kept, reported and not run** rather than
  crashing or silently skipping a step.

```
AutomationDocument {
  version, name, description?
  mode: single | restart | queued
  triggers[]        // OR
  conditions[]?     // AND
  actions[]         // in order
  offActions[]?     // present ⇒ this is a toggle; needs a manual trigger
  guards?           // author limits, only ever stricter than the engine's
}
```

### Targets are selectors

```
target = { deviceIds[], endpointId? } | { select: { capability?, kind?, roomId?, zoneId? }, endpointId? }
```

A selector says *what* rather than *which*, and it earns its place three times
over: "turn off all the lights" is the commonest automation there is; a lamp
paired next month joins "Night" with nobody editing anything; and a template
authored months before it meets a home cannot name a device. Capped at 64
devices — the per-device guards are what actually protect the hardware.

`endpointId` is optional and absent is the useful default: the engine picks the
endpoint carrying the capability the command needs, so a two-gang switch does
the obvious thing without the author knowing it has two endpoints.

**Reachability is deliberately not a filter.** A command to a sleeping battery
device is queued by the protocol and lands when it wakes, so dropping
unreachable devices would silently un-target half a home of sensors and make a
rule's meaning depend on when it happened to run.

### `deviceState` is edge-triggered

The test runs on every report and **fires only on the crossing**.
Level-triggering would be a quiet disaster: a battery at 12% reports hourly and
would announce itself hourly for a month; a plug drawing 3 W would say the
washing machine finished every few seconds, for ever.

The **first** evaluation of a (rule, trigger, device) adopts the answer and
fires nothing — the `REACHABILITY_QUIET_MS` judgement, applied to rules: a
rule fires on a transition it *watched*, and a hub that has just come back has
watched none.

That means triggers must be **primed against the home as it is**, which
`rebuildWatchers` does on every load. The engine only sees a device when it
*changes*, so without priming a trigger would treat the first change it ever
observed as its first sight and swallow it: a motion rule installed at noon
would ignore the first person to walk past, on every boot and every reload.

### `for` and `hysteresis`, and why one is mandatory

On a path marked `continuous` in `READABLE_PATHS` — power, temperature,
humidity, light level, air quality, pressure, flow, particulates, CO₂ — a bare
threshold is **refused** by `sanity.ts`. This is `STATE_FLUSH_MS` pointed at a
relay instead of an SD card.

- `for` is "and it stayed there": suppresses a spike.
- `hysteresis` is a band the value must come back through before the trigger
  re-arms: suppresses a reading sitting *on* the threshold and dithering
  across it. An edge alone does nothing about that, because every wobble is a
  real edge.

Actuator positions (`level.current`, covering, fan) are deliberately **not**
continuous: they move when somebody moves them, so a threshold on one is a
statement about an action.

### Actions reuse `HubCommand`

`commandSchema` unchanged — no second vocabulary of verbs. IR *library
management* (learn, save, rename, delete) is refused; `irSend` is what a rule
wants. A `wait` is capped at fifteen minutes because **it does not survive a
restart**; anything longer is a `schedule` trigger, which does, because it is
derived from the clock rather than from a suspended run.

---

## Two lists come back from a check

`sanityCheckAutomation` returns `{ problems, warnings }`, and the split is
load-bearing.

**A problem is a refusal.** The rule would not work, points at nothing, or
would hurt something.

**A warning is saved and reported.** The clearest case is a cycle: A turns the
light on, B watches the light and turns the heater off, and B's change reaches
A. Sometimes that is a bug and sometimes it is a thermostat, and this module
cannot tell which — so it says so, the agent gets the sentence back, and the
person sees it in the preview before enabling anything. Refusing would forbid a
legitimate shape; silence would ship the commonest way home automation goes
wrong.

---

## The guards

`src/automations/guards.ts`. Five layers, cheapest first, and **every one of
them applies to automation-driven commands only** — a person tapping a card
quickly is a person, software tapping quickly is a bug, and that distinction is
why the limits can be this tight.

| | What | Why |
|---|---|---|
| 1 | **Idempotence** — a command that would leave the device where it is never leaves the hub | One comparison against a cache the hub already keeps; absorbs most flapping and is why the rest rarely say no |
| 2 | **2 s minimum per endpoint** | A relay rated for 100 000 operations switched once a second is dead in a day and a half |
| 3 | **~60/hour, ~600/day per device** | For a rule switching something legitimately different each time, which slips past idempotence |
| 4 | **Causation and a depth cap (3)** | Our own commands are remembered for five seconds, so a report that follows one is known to be our doing and carries a depth |
| 5 | **A circuit breaker** — 20 runs in 10 minutes switches the rule off | The backstop that works when attribution fails; the only layer that changes stored state, and it writes `disabled_reason` and one activity row |

**Attribution is recorded before the write, not after.** Zigbee2MQTT publishes
optimistically, so a mains device can report its new state before `execute`
resolves; with the record afterwards, `causeOf` answered "nobody" for precisely
the reports our own commands caused, every link of a loop restarted at depth 0,
and no chain could ever be cut. It also means a command the radio refuses still
spends its slot, which is right: the device was asked.

Three commands are **never** idempotent and must not be treated as such:
`toggle` is defined by what it does, `stopCovering` is an interrupt, and
`irSend` is a transmission with no state behind it. A value the device has
never reported always sends: silence is not evidence.

---

## The clock

- The scheduler ticks every 20 s (`unref`ed), so a minute cannot be stepped
  over.
- **Nothing is made up.** The tick fires for the minute it is *in*. A heater
  told to come on at seven does not come on at nine because the power was out.
- **Everything is held while the clock is implausible** (before 2025). A
  Raspberry Pi has no RTC: it boots into a fictional time that NTP corrects
  seconds later, and a scheduler running in that window would fire every rule
  whose time happened to match. Nothing is lost by waiting — the right minute
  comes round.
- An `interval` **arms** on the first tick rather than firing: a restart is not
  an interval elapsing.
- The home's timezone is a setting seeded from the system's and owned by the
  database afterwards — the `HUB_NAME` split. An unusable zone is refused at
  the route rather than taking every schedule down on every tick.

### What a restart costs a rule, and why the hub's own updates ask first

A restart — an update, a radio switched, the power — costs a rule exactly
what is in memory at that moment, and nothing that is written down:

- **A run mid-way** loses the rest of itself, most often a `wait`, which is why a
  `wait` is capped at fifteen minutes.
- **A `for` still waiting out its time** is lost too. After the restart the
  trigger adopts the reading as it finds it and says nothing — that is what keeps
  a reboot from firing every rule in the house — so "the hall has been empty for
  twenty minutes", ten minutes in, never fires, and the light it was going to
  switch off stays on until somebody walks past again.
- **An `interval`** arms again from the moment the hub is back, so its next beat
  comes one whole period after the restart rather than on its old rhythm.
- **A `schedule`** whose minute passed while the hub was down does not fire late.

So a hub that [updates itself](api.md#automatic-updates) asks the engine before
it goes. It waits while any run is mid-way or any `for` is waiting out its time
(`rule_running`), and while an enabled `schedule` falls in the next twenty
minutes (`rule_due`) — worked out minute by minute with the helpers the tick
itself uses, so "will this fire" cannot disagree with "did this fire", across
midnight and a list of days alike. The two hours it updates in are also chosen
away from the hours scheduled rules fire in, and it starts looking only once the
rules have loaded, since before then the engine answers that nothing is
scheduled and nothing is running.

An `interval` is deliberately not asked about: one that runs every ten minutes
would hold the hub off for ever, and a restart only moves its rhythm. Nor does a
rule the clock started count as somebody being about — it counts towards which
hours are busy, while a rule a *device* set off, which sent a command, keeps the
hub waiting for half an hour like a person would.

---

## What is written down

| | Bound | Why that bound |
|---|---|---|
| `automations` | none | A home has a dozen and a person made every one on purpose |
| `automation_versions` | 10 per rule | A bound on *bulk*, the `device_portraits` shape — an edit is deliberate and a document is two kilobytes |
| `automation_runs` | 20 per rule, 14 days | Per rule rather than globally, the `history.ts` prune argument: a global cap lets one chatty rule evict every trace of a quiet one, and "why did this fire" has to be answerable for the rule somebody is asking about |

**Only a manual run reaches the activity log.** That is the log's own rule —
what was *asked*, never what was reported — and a motion rule's forty daily
firings would drown a feed bounded at 5 000 rows. The one exception is the
circuit breaker switching a rule off, because that is a discrete transition
somebody has to be able to find a week later when they notice the hall light
has stopped working and nothing on any screen says why.

That row is **the presser's**: the engine is handed who pressed it rather than
only their name, so `memberId` is theirs and a press made through an API key
carries the key the way every other row a key causes does. It is written when
the run ends, which can be fifteen minutes later behind a `wait`, so a presser
removed from the home in the meantime is a row the foreign key refuses — it is
written again without the id, and the sentence still says who it was.
[The API reference](api.md#the-activity-log) has the fields.

A trace records the commands a guard **refused** as well as the ones it sent:
"nothing happened" and "the hub declined to switch that relay for the fortieth
time this hour" look identical from outside.

### Where a rule came from

`src/automations/origin.ts`. A shared home asks two things about a rule that
switches the hall light on at three in the morning — *who put that there*, and,
for one nobody remembers adding, *did a person write it or did something*. The
activity log answers for thirty days and the version notes for ten edits; a
rule lives for years. So every rule on the wire carries `origin`, built from
two facts stored on its row and kept apart because they age differently:

- **who** is `automations.created_by`, which every rule has always had. It is
  a live reference — it follows a member's rename and is `ON DELETE SET NULL`
  — and nothing keeps a copy of a name to outlive its person;
- **how** is `automations.origin`, written by `AutomationStore.create` and by
  nothing else: `{kind}` — `chat`, `template` or `document` — with the
  template's key, and the API key's id and name when a key sent it. It is a
  fact about one moment, so an edit, a rename and a revert all leave it alone.

**The hub records what it can see.** It knows the route and the credential. It
does not know which app held a member's own sign-in, and `document` does not
pretend to: it is "a finished rule was sent", whoever sent it. A key rides
beside `kind` rather than being one, because `POST /automations/templates/:key`
takes a key too.

**`sentence` is the contract** — `Added by Anna in a chat` — and the fields
beside it are the activity log's own (`memberName`, `via: "api"`, `apiKeyId`,
`apiKeyName`, `template`), so there is one vocabulary for "who did this". `kind`
is open on the wire and in the store alike: a build that meets a word a newer
one wrote, after a rollback, carries it through and says who.

**It says the same thing as the first version's note, and both are kept.** The
note reads beside the notes of the edits that followed and is evicted with the
eleventh; the origin is on the rule. Migration `0022` reads `chat` and
`template` back out of the notes that had not been evicted yet. A rule whose
first note is the plain `created` is left unknown on purpose — that note was
written for a member's sign-in and for an API key alike.
[The API reference](api.md#where-a-rule-came-from) has the fields.

### A trace is written in the home's words

Both apps print a run's `cause` and each step's `summary` exactly as they
arrive, so those two strings are made to be read (`narrate.ts`): "Motion in the
Living Room", "19:30", "Pressed by George"; "Motion LED turned on", "Bedroom
blind closed to 40%", "Hall lamp didn’t answer — it was offline". Three rules.
**The home's names, never the schema's** — a device is what the home calls it
and a room's reading is the room's ("Temperature in the Bedroom went above
25 °C"), because nobody in the house has ever said a capability path. **The
exact terms are kept beside the sentence** — `causeDetail` on the run, `detail`
on a step — since they are what somebody debugging a rule is looking for.
**Past tense**: the storyboard's "goes above" is a rule waiting, a trace's "went
above" is the moment it stopped. A `cause` is read under the rule's own name and
does not repeat it; the one manual-run row in the activity log is read without
it, and keeps its whole sentence ("Anna pressed Leaving").

**And a step says only what is known.** `registry.execute` resolves when a
radio has *taken* a write — for Zigbee, when the broker has — which is not the
device having done it. So a command to a device that was offline at that moment
reads "Hall lamp was offline when this was sent" and counts as a problem (it is
still sent: the resolver deliberately does not filter on reachability). And
when a `commandFailed` arrives for a device within a minute of a rule's command
to it (`LATE_FAILURE_MS`), the engine puts the run right: the step that said
"turned on" is **replaced where it stands** with "didn’t answer" — in memory
while the run is still going, in its stored row afterwards — and the rule's
status counts the run as one with a problem, once. Replaced rather than
followed, because "turned on" then "didn’t answer" is a trace contradicting
itself over a line that was never true. The failure carries a device and
nothing else, so it is matched by device and time; a command somebody sent the
same device by hand inside that minute would be read as the rule's, and either
way the device is not answering, which is what the rule's page has to say.

**Which steps were a problem is said on the step.** `kind: "refused"` is what
the idempotence guard writes for "was already on" as well as what a lamp that
did not answer gets, inside a run whose outcome is `ran` either way — and every
shipped build draws a step by its `kind`, so neither word can be given a new
meaning. `problem: true` on a step is the additive answer: it marks exactly the
steps the rule's status counts (a device that did not answer or was offline, a
relay the hub protected, a chain cut, the breaker), and the `automationRun`
frame, which has no steps, carries their count as `problems`. One definition in
three places — the step, the frame, `status.today.problems` — and
`test/automations-engine.test.ts` holds them together.

A reading that is a *state* rather than an amount — an alarm, a lock, air
quality — is a number on the wire and is tested with a threshold, so the cause
is made from what the device read when the rule fired, not from the threshold:
"Smoke in the Hall", "Front door was unlocked". A numbered mode is said only to
have changed.

A firing declined before it began used to leave a trace with no steps and so
nothing to say why. It now carries one line — "A condition didn’t hold, so
nothing ran."

### Whether a rule is working

`automation_runs` cannot say how a rule's day has gone: twenty traces is a
minute of a rule that fires every few seconds. So the engine keeps a small
status per rule (`status.ts`) — the last run and how it ended, today's runs,
problems and skips in the home's own day, the last problem and the last skip as
sentences, when a button was pressed, since when a mode has been on — and works
out when a rule on a clock fires next. It rides on every rule the API sends;
[the API reference](api.md#whether-a-rule-is-working) has the fields.

| | Bound | Why |
|---|---|---|
| `automation_status` | one row per rule | written about once a minute and when the hub stops, **never per firing** — `STATE_FLUSH_MS`'s rule, for a motion rule that fires all day |
| `automationStatus` frames | one per rule per ten seconds | the first at once, then one catch-up — a status is glanced at, a trace is watched |

A run, a skip and a problem are kept apart because they answer three questions:
a skip is a rule declining before it acts, which for "only at night" is most
firings and is the rule working; a problem is a run in which something asked
for did not happen. The idempotence guard declining a command — the lamp was
already on — is neither.

---

## The catalog is generated

`automationCatalog()` builds the reference from the live zod schema
(`z.toJSONSchema`) plus one sentence per node kind. One source feeds three
consumers — the agent (as a tool result), the apps (as a "what can this do"
screen) and this document. A hand-written catalog drifts from what the
validator accepts, and it drifts **silently**: the `GET /permissions` rule
applied to a vocabulary that will keep growing.

**Units are the part that has to be right.** Level is 1–254, temperatures are
centi-degrees, a covering's 0 is *open*. A model that writes 22 for 22 °C
produces a rule wrong by two orders of magnitude that looks perfectly
reasonable, which is why every path and command in the catalog carries its unit
in words.

---

## Templates

Written with **selectors, never ids**, so one authored months ago installs into
a home whose devices nobody has seen and keeps meaning what it said as that
home changes.

`build()` returns an **array**, because "light on movement" is genuinely two
rules — one for arriving, one for leaving — and an action list runs top to
bottom with no branch in it. Inventing an if/else in the DSL for a case two
documents express perfectly would be the wrong trade.

Two things are deliberately absent. **Nothing unlocks on the way out of a
mode**: a rule that opens a house because somebody tapped a card is not a
convenience, and an action list cannot ask "are you sure". And there is **no
water-leak template**, because there is no leak capability — one that quietly
matches nothing is worse than none.

---

## Two words that must not be confused

| | Means | Permission |
|---|---|---|
| `enabled` | the rule exists and is listening | `automation.manage` |
| `active` | a manual toggle is switched on right now — "Security is on" | **the floor** |

Pressing "I'm leaving" switches lights, and working the home is what being a
member means — the same argument that killed `device.control`. A role that may
work every light individually but not the button that works them together
would be a rule nobody asked for. Writing what that button *does* is the
permission.

New rules are created **switched off**, whatever the caller asks for. The
moment between "here is what I wrote for you" and "your house is now doing it"
is the only one in which somebody can still look.

---

## What a rule is called, and how it is drawn

`name` and `icon` move through `PATCH /automations/:id` beside `document` and
`enabled`, and they are a different act from an edit: what the house *does* is
unchanged. They are separable from the document for the reason `summary`
exists at all — the apps hold the sentence rather than the structure, so
asking a phone to send a whole rule back to fix a typo would mean every app
carrying a second copy of the DSL.

Three rules.

**A rename writes the document too.** `name` is a column *and*
`document.name`, and `AutomationStore.update` sets the column from the
document — so a rename that touched only the column would be silently undone
by the next edit made in conversation, and the agent, which reads the
document, would go on calling the rule by a name nobody in the home uses any
more. `setLook` writes both.

**It spends no version.** A version records what the rule used to *say* and
ten are kept per rule to walk back out of a bad afternoon; spending one on a
rename would evict an edit that actually changed what the house does.

**A rename is logged and a restyle is not** — the rooms rule
(`PATCH /rooms/:id`). The activity log is read a week later, and "somebody
changed that rule's icon" is not what anybody is looking for in it, while
"who renamed this" is exactly the sort of thing a shared home asks.

`icon` is an **opaque app token**, null by default, meaning "the app decides":
the apps derive a mark from the rule's name and shape, so a rule nobody has
styled stores nothing and looks as it always did. The vocabulary is
deliberately not validated here — an allowlist would need a hub upgrade for
every mark an app adds, and an unknown token costs only a fallback to the
derived glyph.

---

## A rule as a storyboard

`src/automations/outline.ts`. Every rule on the wire carries `outline` beside
`summary`: the same document, interpreted once more, as **four lists of steps
ready to draw**.

```jsonc
{
  "when":   [ { "glyph": "motion", "title": "Motion detected",
                "subject": "any of the motion sensors in Hall",
                "detail": "held for 30 seconds" } ],
  "onlyIf": [ { "glyph": "clock", "title": "Between 22:00 and 06:00",
                "detail": "overnight" } ],
  "then":   [ { "glyph": "powerOn", "title": "Switch on",
                "subject": "all the lights in Hall" },
              { "glyph": "wait", "title": "Wait 3 minutes", "tone": "quiet" },
              { "glyph": "powerOff", "title": "Switch off",
                "subject": "all the lights in Hall" } ],
  "otherwise": null
}
```

**Why the hub draws it.** Neither app decodes the document, deliberately: the
DSL will keep growing, and a second copy of it in Swift would go stale there
without anybody noticing — which is the whole reason `summary` exists. But a
sentence was then the *only* thing an app could show, and the sentence for the
rule above is a paragraph to parse on the one screen whose job is telling
somebody who does not write software what their house is about to start doing
by itself. So the hub — which already interprets the document in order to
**run** it — interprets it once more to **draw** it, and hands over something
with no schema in it.

**It is the `message`/`data` split one step further.** `summary` is still the
contract: always there, always true, and what an app falls back to when there is
no outline — which is what a hub older than this sends, and is what makes the
picture safe to add.

Five rules.

**Every field but `title` is optional, and `glyph` is opaque.** The tokens
(`motion`, `powerOn`, `wait`, `group`…) are the room-icon vocabulary applied to
a step: the hub stores and sends a word, and the mapping from a word to a mark
belongs to whichever app is drawing. So a step kind a later build adds arrives
at an older app as an unrecognised mark over a line that is still true, rather
than as something that fails to decode. Adding a token needs no app release.

**Three fields, because a step is three thoughts.** `title` is the act ("Switch
on", "Motion detected", "At 22:00"), `subject` is what it acts on ("all the
lights in Kitchen"), `detail` is the qualifier ("held for 30 seconds", "to
40%"). Splitting them is what lets an app draw a step as a tile rather than as a
line of prose, and the split is the hub's to make because only the hub knows
which half is which.

**Two tenses.** A trigger is the moment of *crossing* — the whole of what
edge-triggering means — so it reads "Temperature goes above 25 °C". A condition
is asked while the rule is already running: "Temperature is above 25 °C". One
table for both said a rule waits for its condition to move, which is exactly
what a condition does not do. The quantifier follows the same rule: a
`deviceState` trigger fires the moment **any** matched device crosses, so its
subject says so, while a condition's says what its `match` asked for.

**`tone: "quiet"` is a step that is not an act on the home** — a wait, a line
written in the history. An app draws those back rather than tinted, so the steps
that actually happen are the ones carrying colour; the iOS app draws a wait as
the *gap* between two steps rather than as a third step beside them.

**Nesting is `children` with a `join`.** `all`/`any`/`not` become a step whose
title is the group and whose children are the conditions inside it, up to the
schema's four levels. An app indents rather than recursing.

**It is derived on every read and stored nowhere**, beside `summary` and
`roomId`, for the same reason all three are: a storyboard names devices and
rooms, and both move under it.

**And it is deliberately read-only.** Nothing in it addresses a node in the
document, because this release draws a rule and changes it in conversation. A
builder would be this same list with its steps addressable — which is the
argument for getting the picture right first, not for shipping half an editor
with it.

---

## Where a rule happens

`src/automations/scope.ts`. Every rule on the wire carries `roomId` — **the one
room every device it touches sits in**, or `null`. Most rules in a home are
about one room (the hall light and the hall motion sensor, the bedroom blinds on
a schedule), and knowing which lets an app put a rule on that room's page rather
than only in one long list.

**It is derived on every read and stored nowhere**, and that is the whole design
rather than an optimisation. A rule's room is a function of the document *and of
the home as it is right now*: a selector picks up a lamp paired next month, a
device moved from the Kitchen to the Hall changes which room a rule belongs to
with the rule untouched, and a room can be deleted out from under a document
that names it. A column would be a second copy of all that going stale in the
dark — `describeAutomation` takes the same stance beside it, and it is cheap for
the same reason: a home is tens of devices, not thousands.

The consequence a client has to know: **`roomId` can change without an
`automation` frame**, because nothing about the automation changed. An app
re-reads the list when the structure it is derived from moves — a room or zone
written, a device added, removed or moved — not only when a rule does.

Four things decide the answer.

**A selector naming a room declares one**, whether or not anything is in it yet.
"Every light in the Kitchen" is the Kitchen's rule on the day it is written, and
resolving devices alone would have left it belonging nowhere until somebody
bought a lamp. Everything such a target resolves to is in that room by
construction, so naming it is also the whole of that target's answer.

**What a rule watches counts, not only what it does.** The walk covers triggers,
conditions — nested ones included, since `all`/`any`/`not` hold more of them —
actions, and a toggle's off-actions. A rule that watches the Kitchen and
switches something in the Hall is not the Kitchen's, and a walk that looked only
at the actions would have said it was. A command resolves with the capability
the engine will need, exactly as `sanity.ts` resolves it, so the devices counted
are the devices a run would actually reach.

**Touching a device nobody has placed disqualifies the rule.** A device in the
"not in a room" bucket is somewhere — nobody has said where — so a rule reaching
into it is not confined to a room, and becomes confined the moment that device
is placed. That is the same live derivation as everything else here, pointed at
the case that looks like an edge and is really just an unfinished home.

**A `runAutomation` action is not followed.** The rule it names is its own rule
with its own room and its own page; chasing it would need cycle protection for
an answer that belongs to somebody else.

`null` is therefore the ordinary answer for a rule about the whole house, and it
says one thing: *this rule is not one room's*.

---

### The devices a rule uses

The same walk as a list (`automationDevices`): every rule on the wire carries
`devices: {reads, controls}` — the ids it watches (triggers and conditions) and
the ids it sends commands to (actions and a mode's off-branch), resolved against
the home as it is right now. It is what lets a device's page name the rules that
use it without an app decoding a document, and it moves the way `roomId` does:
with the home, not only with the rule.

## Writing one in conversation

`src/ai/automation-*.ts`. The agent is **authoring only**: the runtime above
does not know it exists, runs without a key, and keeps running when the key is
taken away. Removing the key stops rules being written and touches nothing that
is already running; `ai_enabled`, which is device recognition's switch, stops
neither.

On the hub, as a plain API loop on whichever vendor answers — Anthropic's
Messages API or OpenAI's Responses API, behind one `ChatTransport`
(`chat/transport.ts`), so the loop never branches on which. Not the Claude
Agent SDK, for the
reason `agent.ts` is not — a 276 MB binary and a ~315 MB subprocess per run is
unusable on the smallest board this hub supports — and **not a cloud agent**,
for a reason of its own: this agent's tools are the home, the home is on a
local network, and a provider's container cannot reach it. Every tool call
would have to be relayed back through a tunnel that does not exist.

### Seven tools, and no web

`list_devices`, `get_device`, `list_rooms_zones`, `get_automation`, `dry_run`,
`ask_user`, `submit_automation`. There is no search and no fetch: an agent
writing a rule for somebody's house has nothing to look up, and leaving the
tools out is a plainer promise than any prompt about not using them. This is
the one AI surface in the hub that talks to the provider's API and to nothing
else at all.

**`ask_user` is what makes this usable by somebody who does not write
software.** It carries two to four options, because a person taps one and will
not compose an answer to "what should the hysteresis be?". Answering closes the
tool call it opened — a plain user message after a pending call is a
conversation the API refuses — which is why `answer()` exists beside `send()`,
and why a *typed* reply to a question is routed to `answer` anyway.

**`dry_run` is the agent checking its own work.** It runs the same checks
`submit_automation` runs and hands back the sentence the apps will show, which
is the best available test of whether a rule says what somebody meant.

**`submit_automation` is the only way to *deliver a rule*, and deliberately not
the only way to answer.** A refusal is a `tool_result` rather than the end of
the conversation: the model fixes the document and resubmits without the person
ever seeing that it got it wrong once. Deliberately not a `strict` tool, the
`submit_mapping` reasoning — strict mode guarantees the shape and cannot express
"the target must have that capability".

**Its schema's `definitions` sit at the tool's root, because that is where a
`$ref` looks.** A condition nests conditions, so the generated document schema
names the recursive one once under `definitions` and points at it with
`#/definitions/__schema0` — a pointer from the root of whatever schema it is in.
Nested under `properties.document`, as the tool nests it, every one of those
pointers dangled; the Anthropic loop never noticed, since the model reads the
schema as text, and a schema whose references resolve to nothing is still an
invalid one to hand a vendor that resolves them. `submitSchema()` hoists the
table, and `test/automation-agent.test.ts` walks every tool's schema for a
reference that lands on nothing. Any tool that nests a generated schema has to
do the same.

The distinction cost a real conversation. Asked "how does this work?" about a
rule, the model reasoned — in words the person could read on their own screen —
that *"the framework seems to require submitting something to produce output"*,
and resubmitted the rule unchanged. That was the prompt's own sentence ("a run
that ends without submitting has produced nothing") and the tool's own
description read the same way, so the model was right about what it had been
told. It rewrote what the home was running in order to answer a question about
it, and handed back a card with nothing said above it. Both now say the true
thing: prose reaches the person exactly as it is written, a question is answered
by writing back and by nothing else, and a rule is never resubmitted unchanged.

**And the prompt says what the prose is being written *into*.** A model writes
Markdown, and until both halves of this were fixed the apps drew it as
characters — an answer listing four rules arrived with `**Directly by device
name:**` over a column of literal hyphens, on the one screen whose whole
job is explaining a house to somebody who does not write software. The app now
renders it (`AgentProse` in the iOS repo: paragraphs, `- ` lists and `**bold**`
laid out rather than shown), and the prompt describes the column — three inches
wide, short paragraphs, a list where something is genuinely being listed, bold
for a name worth picking out of a sentence. Headings, tables, nested lists,
numbered outlines and code fences are named as not being what it is for, because
a bolded line ending in a colon is a heading pretending not to be one and four
of them turn an answer into a document nobody asked for. Neither half is worth
much alone: rendering Markdown nobody was told to keep simple gives a
well-typeset document in a chat bubble, and asking for restraint without
rendering it still shows the asterisks.

**A step says what it did, not only what it was.** `AutomationToolResult` carries
an optional `detail` beside the `text` the model reads — the device that was
looked at, how many matched, the sentence a draft would carry, the first reason
one would be refused — and it rides the same `step` frame `ask_user`'s question
does. The `text` is JSON for a model; this is one line for a person, drawn
clamped under the step's own sentence and opened on a tap. `dry_run`'s is the
most useful line the trail carries: the rule read out while the agent is still
deciding, rather than only on the card afterwards.

**Where a wider world would attach, when there is one.** The obvious next thing
somebody wants is a rule that reaches beyond the house — a web API, an MCP
server, a service that knows something the hub does not. That lands in exactly
two places and nowhere else: a row in `automation-tools.ts` for what the
*agent* may look up while it writes, and a new action kind in `schema.ts` for
what a *rule* may do when it runs. Both halves are needed and they are separate
decisions: an agent that can read a forecast while deciding what to write is a
research tool, and a rule that calls out on every firing is a network request
from inside somebody's home on a schedule — with the request-forgery problem
`page-fetch.ts` already had to solve for the mapper, and the same answer waiting
(an allowlist, checked per redirect hop, against a resolved public address).

Nothing here is shaped to prevent it: the tool table is a list, the action union
is a union, and the catalog that feeds the prompt, the apps and these docs is
generated from the schema — so a new action kind is described everywhere the
moment it parses. What is *not* wanted is the shortcut: a general "call this
URL" action would be that forgery primitive with none of the guards, and it is
the one thing this design deliberately does not have.

### A conversation suspends, twice over

Unlike a mapping run, which is one call that either produces a descriptor or
does not, this loop hands control back on `ask_user` **and** on a prose ending,
and both suspensions outlive the request that started them. So a conversation
is an object with a lifetime, and the provider — not the caller — owns the
message history, because that history is the vendor's own shape.

### Two stores

- **In memory**: the provider's message history. Tens of kilobytes a round,
  needed only to continue, dies with the process.
- **On disk**: the transcript an app draws. A few hundred bytes a message,
  kept 14 days.

### The rows an app draws

A transcript row is `{id, at, role, text, data?}` and `role` is an **open**
vocabulary — the `activity.message` rule again, so a word a client has never met
falls through to prose rather than being dropped. `text` is always the sentence;
`data` is what lets an app draw more than one.

| `role` | `text` | `data` |
|---|---|---|
| `user` | what was typed — or, for a photo sent with no words, the hub's caption (`Photo`, `2 photos`), so an app that predates photos draws something true | only when the message asked for something besides its words: `{model?, effort?, attachments?: [{type: "image", mediaType, ref?, width?, height?, bytes}], wordless?}`, the keys the request named — never a photo's bytes. `wordless: true` says `text` is the caption |
| `agent` | what the model said | — |
| `question` | the question | `{options: [{id, label, hint?}], allowFreeText}` |
| `preview` | the rule's **summary**, from `describeAutomation` | `{automationId, name, shape, enabled, edited}` |
| `note` | something the hub is saying on its own behalf — a provider that failed, a rule that could not be saved, a round somebody stopped, a limit the conversation reached | `{stopped: true}` on the note a stopped round ends on (see *Stopping a round* below); otherwise nothing |

Whatever its role — never the person's own — **the first row a round writes**
also carries `data.steps` and `data.tookMs` (see *What a person sees while it works*
below): they follow the row's position in the round, not its kind.

**One conversation, any number of rules — and one reply can carry more than one
card.** Two things had to change for that. The loop kept a *single*
`handedBack`, so a second `submit_automation` in one response overwrote the
first: both were told "Accepted" and only one was ever saved. And the save was
positional — the first submission created a rule, the session remembered it,
and every submission after that *replaced* it — which was right about a model
fixing the rule it had just written and silently wrong about the case people
actually ask for, where "and also switch everything off at midnight" overwrote
what had been written a minute earlier.

So a turn hands back a **list** of rules, and each submission says which rule
it is: `replaces` is the id of the rule being changed, or `null` for a new one.
Required and nullable rather than optional, because an omitted id is exactly
the ambiguity that caused the bug, and the model is the only thing that can
resolve it. Three consequences.

**The ids reach the model on `ChatSession.priming`** — the channel `revive()`
already uses for context that belongs to the conversation rather than to the
transcript. A rule the model wrote a minute ago has an id it has never seen
(the ids in the first user message are from before this chat wrote anything),
so every save primes the next turn with "the rule X is saved with id …", and a
revived conversation's recap carries a preview row's id for the same reason.
Neither is ever written down as a message.

**One row per rule**, in submission order, so an app draws a card per rule with
its own switch and has nothing to unpack — and `edited` is per rule, since one
reply can change one rule and add another.

**And the sentence covers the lot**: the prompt asks for one line above the
cards rather than a paragraph per card.

The number of rules one reply may deliver is bounded
(`AUTOMATION_MAX_RULES_PER_TURN`, four, counting any held back for the line
above them — see below). Two is the case this exists for and
four is a large ask answered in one go; past that it is a model that has
misread the room, and the cost lands in somebody's home as a page of rules
nobody asked for. The ones already accepted are saved and shown, and the rest
are refused *inside* the turn with a sentence telling it to offer them once the
person has replied — the `submit_mapping` stance, where a refusal is a
`tool_result` rather than the end of a conversation.

**A submission writes two rows: the model's line, then the card.** They say
different things and the card cannot do both jobs — it carries
`describeAutomation`'s sentence, which is the *rule*, worded the same for
everybody and mechanical by design, while the line above it is the answer to
what was actually **asked**: what changed, in the person's own language, with a
caveat if there is one. On an edit ("make it 10 lux and put the name in
English") the card alone never says whether that was done.

The line is the model's own prose from the submitting response, and it was
empty for a while for two reasons that compounded. The instruction to write it
lived in `submit_automation`'s own *result* — "tell them what it will do,
briefly, and stop" — which the model can never act on, because accepting a
submission ends the turn and that result is only read on the next one, where it
is stale advice about a rule from last time. And the paragraph above it in the
system prompt read "prose is not an answer", which is true about *delivering a
rule* and reads as "do not bother writing any". So the prompt now asks for the
line **in the same message as the call**, and says what it is for — not the
rule again, which is the card. It is never written by the hub or the apps: a
canned "All done" is words in the model's mouth, and the same reason both chats
give an empty page a stage rather than a fake greeting.

**And when the model forgets anyway, the loop sends the submission back for
it — once.** A prompt is a request, not a guarantee, and the failure it does not
cover is the worst answer this agent gives: a card with nothing above it, on the
one screen whose job is telling somebody what their house is about to start
doing, with the turn already over so there is no later round to say it in. The
rule is saved by then, so nothing is undone; what is missing is only the
sentence, and the one thing that can supply it is the model. So an accepted
submission with no prose is *held* rather than returned, the tool results (which
already say "Accepted") go back, and the loop runs one more round purely for the
line — reported as its own step, because it is a round the person is watching.
**Exactly one**: a model that answers with more tool calls hands the card over
with whatever it did say, since spending a third round on a sentence it will not
write is worse than handing over without one.

**And however that round ends, the rule is handed over.** Its results have
already told the model "Accepted", so a turn that ended without it left a
conversation whose own history said a rule existed that had never been saved —
and somebody who never saw its card. The line and more tool calls were the only
endings that delivered it; every other way out of the round now does too:

- **the cost limit**, checked before that round as before every other, so
  nothing is spent past it. The card arrives without a line and the limit is a
  `note` under it ("Start a new one to carry on"), because every later message
  in the conversation meets the same check;
- **a refusal**, with whatever the round kept — on Claude nothing, since a
  declined reply is discarded whole — and not as a refusal: its sentence, the
  other model its note offers and the message let go from the model's memory
  are all for a request that was declined, and here only the line about it was;
- **running out of rounds**: a rule accepted on the last round goes over at
  once, since there is no round left to ask in, and nothing says the agent ran
  out of steps without finishing, which it did not;
- **another submission**, with words or without: both rules, in the order they
  came, as one reply — and the held ones count against the four a reply may
  carry;
- **a question**, refused inside the turn as a question beside a submission
  always was, with the rule going over with what was said;
- **a failure talking to the model**: the rule goes over without its line.

A person's stop keeps the same promise: a rule accepted before the stop goes
after one held for its line, never in place of it.

Two fields on `preview` are there because leaving them out was wrong in a way
only a real app finds. **`name`**, because `text` is the summary rather than a
title, and a client without it would have to look the id up in a list it may not
have refetched yet — drawing an untitled card for the second that takes.
**`enabled` read back from the store rather than assumed `false`**: a rule
written from scratch really is switched off, but an *edit* lands on one somebody
already chose to have running, and the hardcoded value said "saved, switched
off" about a rule that was at that moment switched on.

A restart therefore costs the *continuation* and not the record — and the
continuation is rebuilt from the record, because the two lifetimes are two
hours and a fortnight. Sessions expire after two hours idle (at most eight held
at once), while the transcript keeps for fourteen days, so "the hub has
forgotten how to go on" was the ordinary state of everything in the
conversations list rather than an edge: both apps drew a closed composer over
conversations that had worked perfectly, and nobody could ask one to try again.

`revive()` builds a fresh provider conversation under the **same session id**
and primes it with a recap of the stored rows, so the person sees one
continuous chat and only the model's memory was rebuilt. Three rules. The recap
reaches the **model and never the transcript** — it is a read-back of rows that
are already there, and writing it down would put the conversation inside itself
as a message — so it rides on `ChatSession.priming` and is consumed by the
first exchange. It is worded as **history rather than memory**, because a model
told it remembers a decision it is only reading will defend that decision. And
**ownership is read back out of the rows** (`automation_chat_messages.member_id`):
a live session carries its member and `reply` compares against it, while a
revived one is built from the caller's own id — without that check any member
could reopen anybody else's conversation by its id and carry it on.

What is genuinely lost is the model's reasoning and any tool call that was
outstanding: a question it had asked is answered as ordinary prose, which is
what somebody typing into a reopened chat means anyway. `410
conversation_ended` survives for the one case that is really gone — a session
with no rows at all, never having existed or past the fortnight.

**And `GET /automations/chats` is what makes that split worth anything.** A
transcript kept for a fortnight that nothing can find again is a transcript
thrown away: closing the page lost the conversation as surely as never having
stored it, because the only way back was a session id nobody writes down. The
list carries a title — the name the hub gives a conversation from what the
*person* said first, and that first message itself until the name lands
([`assistant.md`](assistant.md#a-conversations-name)) — and `live` beside it:
readable and continuable are two different states, and an app has to say which
one it is offering rather than discovering it on the next message.

**One question is outstanding at a time, and every other call in its response
is still closed.** `ask_user` hands control back mid-response, and the API's
rule is per *response*: every `tool_use` in an assistant turn needs a
`tool_result` in the very next message. Handing back used to abandon the rest —
the calls before the question were collected and dropped, the ones after it
never ran — so the next request carried a half-answered turn and the whole
conversation was refused with `400 tool_use ids were found without tool_result
blocks`, which reached the chat as a wall of JSON where the answer belonged. The
others are run and stashed, `answer()` sends them with the answer, and a second
question in one response is refused inside the turn rather than left open.

### What it costs, and where that is written

`ai_runs` rows with `kind: 'automate'`, `automation_id` filled when the
conversation produced a rule and `exposes_hash` empty. One list, because "what
did this home spend on AI" is one question and two tables would make it two
screens. `session_id` is what makes the *conversation's* own spend answerable:
`automation_id` is null for a chat that submitted nothing, and a revived one
writes a row per incarnation, so nothing else could total them.

**A row carries the delta, never the running total.** One is written when a rule
is submitted — a conversation that has done its job should not wait on an
abandoned tab — and another when the session closes or the idle sweep takes it,
so a chat that wrote two rules writes several. Each records what has been spent
*since the last one*, or summing them would report a two-rule conversation as
having cost half as much again as it did. That is the whole of a bug this had:
`record` was once-only, so everything after the first submitted rule was simply
dropped.

**`GET /automations/chats` and the transcript route both answer with `spend`**
— `{usd, provider, modelId, model}` — and three rules hold it up.

*It is absent rather than zero when the hub cannot say.* The ledger keeps the
last 250 runs of every kind while a transcript lives a fortnight, so a home
that has recognised a few devices since can open a perfectly readable
conversation whose spend row has been pruned. `$0.00` about a chat that plainly
cost something is a claim; nothing at all is the truth — the rule
`GET /system/update`'s `available` already follows.

*A conversation still running has spent money the ledger has not heard about,*
and that is exactly the one on screen. The figure adds whatever the live
session has run up since its last row, read off the conversation itself —
without it a paid chat draws as free while somebody watches it work, then jumps
to its real number minutes after they have stopped looking. A live session also
names its **own** model rather than the last recorded one, which is the more
current answer to the same question and covers a revival running on a provider
the earlier rows never saw.

*And the model is read back, never re-derived.* `effectiveModel` answers "what
will run" and deliberately moves with the offered list — a retired model is
succeeded by the one that replaced it; this answers "what did run", which is a
fact about a run that already happened and must not move at all. So `provider`
and `modelId` are the columns verbatim, and only `model` — the label an app
draws — is looked up, from the model's **own** row in `MODELS` (`src/ai/models.ts`),
which every model the hub has ever run keeps: a chat that ran on Opus 5 still
says "Opus 5" after Opus 5.6 replaces it, never the successor's name. That used
to fall back to the raw id once a model was retired, on the argument that the
alternative was a second table of names nothing kept honest; the answer to that
is a column on the one table that already had a row per model, beside its price,
so the two are kept in step by construction. Only an id this build has never
heard of is drawn raw. It is the hub's answer rather than an app's for the
reason the model *picker* is, and the table stays broad for the same reason, so
a months-old row still prices and names correctly.

Guardrails: 12 provider rounds per user message, **$1 per conversation** (on
the conversation rather than the turn — twenty rounds of clarification are
twenty requests, and a ceiling that resets every message is not one), and a
three-minute watchdog per turn rather than the mapper's ten, because somebody
is sitting in front of this.

### The prompt

Built from `catalogAsPrompt()`, so what the agent is told a rule can contain
is generated from the same schema that validates one. It names the refusals
rather than steering around them — the engine's guards hold whatever a document
says, so a prompt that begged the model to be careful would be duplicating an
enforced rule and reading as the only thing between somebody and a burnt-out
relay. And it is honest about what the hub cannot do: **there are no
notifications**, and a model that does not know that invents a notify action
and spends a round finding out while somebody watches.

The system prompt is byte-identical for the life of a build and sits behind a
cache breakpoint; the home inventory goes in the first user message, behind the
conversation's own.

### A message is acknowledged, never awaited

`POST /automations/chat` and `…/messages` answer the moment the hub takes the
message: `{sessionId, messages}` where `messages` is the person's own row and
nothing else. **This is the `POST /devices/:id/remap` lesson, and this route
shipped with the very bug that one was written to avoid** — a turn is a loop
against a provider with a three-minute watchdog, the request was held open for
all of it, and the iOS client gives a hub ten seconds. A conversation that was
working perfectly reported "the request timed out" every time, while the reply
it went on to produce arrived on a socket nobody was waiting on any more.

Three consequences worth keeping.

**The user's row is written synchronously**, so an app draws what was typed the
instant it is acknowledged rather than a beat later.

**Turns are chained per conversation.** A second message while one is running is
an ordinary thing for somebody to do, and two exchanges against one provider
history at once would interleave the messages array into nonsense. Chaining also
means `awaitingAnswer()` is asked when a turn *begins* rather than when it was
queued, by which time a question may have opened or closed.

**Every turn emits a `turn` frame, the failed ones included.** That frame is
what tells an app the stored transcript is ready to re-read *and* what takes its
"thinking" indicator down — the provider-failure path returned without one, so a
round that failed left three animated dots running for ever over a note
explaining the failure that nothing had gone back for.

### Stopping a round

`POST /automations/chat/:id/stop` stops the round a conversation is running,
part-way — acknowledged at once like every other chat route, `{stopped}`, with
the round winding down on the socket (`docs/api.md` has the wire, and
`docs/assistant.md` the mechanism both agents share). What matters for this
agent is the rules. **A rule the model was told is saved is saved**: the
submission's result already said "Accepted", and a history that says so about a
rule that does not exist is a conversation that lies to itself from then on —
so a stop that lands after a submission, including during the extra round that
asks the model for its sentence, still hands the rule back, and the runtime
saves it and writes its card. Submissions after the stop in the same response
are answered *Not done* rather than evaluated. Then a note with
`data.stopped: true` — `Stopped. What was already done stays done.` when a rule
was saved, `Stopped.` otherwise — and the words that reached the page before the
stop are the line above the card, or the answer where there is no card. When the
assistant handed this conversation over, stopping the *assistant* does not stop
it: this is where its own stop is.

### What a person sees while it works

A round is tens of seconds of the model reading the home and deciding before a
word of the reply exists, so the socket carries **four phases**, not one:

| phase | what it is |
|---|---|
| `step` | one line per thing the agent *did*, with a `kind` beside it |
| `thinking` | the model's own summarized reasoning, as it arrives |
| `delta` | the reply itself, as it is produced |
| `turn` | the exchange is over; the stored transcript is what to draw |

**A spinner is not an answer to "what is happening".** Steps used to be reported
only once something had *happened*, and the first thing that happens in a round
is none of it — no tool called, no word written — so the whole of the longest
wait was three animated dots. Two things fill it now: a step goes up **before**
the request — "Thinking", `kind: 'thinking'`, on every round of both agents
(`ROUND_STEP`) — and the reasoning is streamed as it arrives, which is what then
hangs under that step as its `detail`. That second one exists only because the
loop asks for `display: 'summarized'`; with this model's default the thinking
blocks stream empty and there is nothing to show.

**The word is the one that is true whatever was asked.** It was "Reading your
home" on the first round and "Working it out" after, which described a request
for a rule and nothing else — asked how something works, or sent a photo, the
round still opened on a line saying it had read the house. What happens in that
silence is the model thinking, so that is what it says. It follows that a
`thinking` step with no `detail` says only that the model was asked, which is
true of every round: it is the wait, not part of the account of what was done.
The one round that opens on something else is the write-up a silent submission
is sent back for: it says "Writing it up for you" (also `thinking`) and not
"Thinking" after it, which would only write over the line that says what the
wait is for.

**`kind` is what an app draws a mark from** — `reading` · `checking` · `writing`
· `asking` · `thinking` — and it is about the *shape of the act* rather than the
tool that did it: three tools all mean "reading your home", and an app that had
to map seven tool names would need updating every time the agent learns an
eighth. It is an open string, so a word a client has never met falls back to a
neutral mark and still shows the sentence.

There is a sixth, `said`, and it is the one kind that **never arrives as a
frame** — see *What a round said before it went off to work* below.

**The sentences live in `automation-tools.ts`**, beside the tools, so adding one
puts its wording in the same edit. They are sentences rather than tool names:
`Looked up list_rooms_zones.` is a function signature read out loud, on the one
screen whose whole job is telling somebody who does not write software what
their house is doing. Present tense and unfinished, because a step goes up while
it is happening.

**And the working outlives the wait.** The steps used to be a stream and
nothing else: they filled the seconds before a word of the reply existed and
were gone the moment the turn landed, on the reasoning that the answer is the
content. That holds for a dozen open rows above every answer somebody ever got,
and it does not hold for the *fact* that there were a dozen — a rule arrives out
of a handful of tool calls, and discarding all of them leaves the one page whose
job is explaining a house to somebody who does not write software with nothing
but the conclusion. So the round's steps are written into the **first row that
round records** (`data.steps`, `[{text, kind, detail?, done?}]`), whichever kind
of row it is, and an app draws them folded above the answer. `done: true` marks
a step whose change to the home took — a device worked, a scene pressed, a job
handed over — and is what a model asked a failed round again is told stays done
(`docs/api.md`); a step that only read, or tried and was refused, has none.

Five rules hold that to the size of a transcript row.

**The first row of the round, not each row.** A submission writes the model's
line and then the rule's card; the working is one account of how the round got
there, so a copy between the two would read as two rounds.

**Every kind of ending, including the ones that failed.** Prose, a question, a
line plus a card, or a note saying the model could not be reached — the working
is worth the same in all four, and most in the last. So the rule is a *position*
rather than a list of cases, which is also what keeps a row shape added later
carrying it without knowing it exists.

**The person's own row never takes them**, and the round's buffer is cleared
when a round **begins** rather than when it ends — so a turn that throws between
the two cannot hand its working to the next round's answer.

**Twelve, and the last twelve.** A transcript row is a few hundred bytes by
design, and this is the one field that could quietly make it kilobytes; twelve
covers every round this agent actually runs, and a round that did more than
twelve things went wrong in a way those twelve show. The *last* twelve, which is
the direction an app's live trail drops from as well, so what somebody watched
is a suffix of what they read back rather than a different set. A long sentence
or detail is **cut rather than dropped**: a step that ran over still says what
it was.

**And it is the `step` frame's own three fields.** An app draws the live trail
from the frames and the stored one from these, so one shape rather than two that
would drift; `kind` stays open there too.

**And the same row says how long the round took** — `data.tookMs`, the whole
milliseconds from the round beginning to that row being written. Same position
rule, same reason: one account of one round, on the first thing it wrote.
Additive, so an app that has never heard of it draws the row exactly as before.

**And how much of that was work rather than writing** — `data.workedMs`, from
the round beginning to the first word of the reply that ended it, which is what
"worked for 9s" means on a conversation read back. `tookMs` runs on to the row,
so it also counts the reply arriving word by word: seconds somebody spent
reading the answer rather than waiting for one. Three rules. **The reply is what
comes after the last thing the round did** — a sentence a round writes and then
goes off to call something with is narration (`said`, below), so every step and
every interim sentence sets the clock back, and only the words after the last of
them stop it. **A hand-over does not**: it is reported once the words it is
about have already streamed. **And the first `delta` frame's `at` is the very
instant it counts to** — one clock reading for the record and the frame — **and
that frame carries the number itself** (`workedMs`), because the frames alone
cannot say it: the round's clock starts when its turn begins and its first
frame goes out only once the agent is ready to ask the model, which on a
conversation's first message, on a small board, is seconds later. A client
timing the wait between frames counted short, and changed its mind when the row
landed.
Absent on a round that ended without words of its own (a question, a card, a
note alone — the note a failure, a refusal, the cost limit or the rounds
running out writes included, whatever had streamed before the round broke off,
since a reply that never finished did not end it), and additive like `tookMs`.

### What a round said before it went off to work

**A model narrates as it works, and the narration was being thrown away.** It
writes *"I'll set that up for you."* and then calls something; that sentence
goes out over `delta` and never reaches the transcript, because only the **last**
round's text becomes the row. So a conversation read back showed the conclusion
with nothing of the commentary that led to it — and an app drawing it live had
it worse, since deltas accumulate: two rounds of prose arrived run together with
no space between them and were then replaced wholesale when the turn landed.

It is written into the round's working now, as a step of its own with
`kind: 'said'` and the model's own words as the `text`. Three rules.

**It is kept and not sent.** No `step` frame goes out for it: the words have
already reached the app as deltas while they were being written, and a frame
carrying the same sentence would put it on screen twice. This is the only kind
that behaves that way, which is why it is worth saying out loud — an app cannot
tell from the frames that a `said` step is coming, and does not need to, because
it already has the text.

**Prose with nothing after it is the answer, and is not a step.** The test is
`calls.length > 0` and nothing else; recording the final round's text as well
would put the reply in the transcript twice.

**And it is reported from `streamTurn`**, which both agents share, rather than
from either pump — it is the same fact in both, and the loop is the one place
that already has `said` and `calls` in hand.

**On Opus 5.6 and Sonnet 5.6 most of it arrives as reasoning instead, and that
is fine.** From Opus 5.5 (as on Fable 5.1 and 5.2) the short notes a model writes
between tool calls come back as *progress-update* `thinking` blocks rather than
`text` — at most one before each call; Sonnet does the same from Sonnet 5.5 with any note
longer than a sentence or two, and leaves a shorter remark as `text`. The
transport asks for `display: 'summarized'`, which returns their text mixed in
with the summarized reasoning, so the narration still reaches the page: over
`thinking` rather than `delta`, and on Opus 5.6 and Sonnet 5.6 a block at a
time, since each summary is sent whole once its block ends. It is hung on the step's `detail` with the rest of that
round's reasoning (next section) rather than written as a `said` step. `said`
still fires for whatever does arrive as `text`. The alternative,
`display: 'updates'` (a beta header), returns the notes *without* the reasoning
— which would give back a `said` step and take away the one sentence per round
that says *why*, so it is deliberately not used.

### Why, kept with the step it explains

The model's reasoning arrives between one step and the next, which makes it the
working of the step already on screen. It used to be streamed and dropped, so
the only sentence in a round that ever says *why* lasted exactly as long as the
wait — and a round read back was a thinner thing than the one somebody watched.

It is hung on that step's `detail` when the next step lands, when prose is said,
or when the reply starts — the last of those because a round can end without
another step, which would leave it with nowhere to go. **Only into an empty
slot**: a tool's own `detail` is the better sentence wherever there is one, and
the buffer is spent either way, since reasoning that belonged to a step which
already had a detail belongs to nothing else either.

**It is the model's own words, Markdown and all.** OpenAI's summary arrives in
parts, each opening on a bold heading (`**Clarifying the light**`) and none
saying where it ends — so the transport puts a blank line between parts, or the
second heading ran onto the last sentence of the first and nothing downstream
could tell where the join had been. Beyond that it is streamed and stored
verbatim, and an app renders it — the iOS app's `AgentLine` draws a
heading on a line of its own at one step of weight, code in a mono face, and
never a raw marker, not even the half of one still arriving. The Markdown stays
on the wire because what it means is the app's to draw: stripped here, a
heading could no longer be told from the paragraph it titles.

Both of these are what made `clip()` necessary. `slice` was enough while these
fields held the hub's own fixed sentences, which never came near either bound;
they hold model-written prose now, so a cut lands mid-word most times it happens
and reads as a bug rather than as a bound. It cuts at a word, appends an
ellipsis, and **counts the ellipsis against the bound** — or a "cut to 200" is
201, which is the kind of off-by-one that a limit written down in two
repositories gets wrong once and then disagrees about for ever.

### Which provider it runs on, and it is not the mapper's

**This agent picks its own, deliberately.** `ai.provider` answers "which model
reads a device's exposes tree" — a different question, and reading the same
field once turned an unrelated preference into a refusal: a home with both keys
that recognised devices with OpenAI could not write a rule at all, with a
perfectly good Anthropic key sitting beside it. It reads **its own model**
instead (`ai.automations`, chosen on the AI page from `AGENT_MODELS`), and the
vendor follows the model id. Resolution is **key-aware**: a stored choice
counts only while its vendor has a usable key, and otherwise falls to the one
that has — so a home whose one key is OpenAI's runs on OpenAI, and switching the
*mapping* provider changes nothing about whether rules can be written, in
either direction.

**And it thinks at its own word** (`ai.automations.effort`, `low`/`medium`/
`high`, set on the AI page beside its model and `medium` until somebody picks
another) — on every round nobody chose an effort for, which includes every job
the assistant hands it: nobody is in that conversation to pick one. A message
typed to it directly may still name its own for that round.

**Either vendor runs it, and nothing after that line asks again.** Both loops
have existed since the assistant got its `ChatTransport`, but a second check
further down `openConversation` still refused anything but Anthropic with "needs
an Anthropic key" — the assistant's twin of it had gone, this one had not, and a
test pinned the refusal as correct — so for a week an OpenAI home could talk to
the assistant and could not write a rule, while the assistant offered to hand
it the job. What the provider line resolves is what runs.

**`automation_needs_anthropic` is kept, and narrowed to what is still true of
it**: a Claude *subscription token* with nothing usable beside it. That is a
credential the hub holds and cannot use — the loops authenticate with an API
key — so a home holding only that is told which *kind* of key to add rather
than that it has none; an OpenAI key beside it simply runs. The code keeps its
name because both apps branch on it.

**And every way this can be refused is an `AutomationNotConfiguredError`**,
which the route turns into a `409` with a code *and a sentence*. That is the
whole of the fix for a real bug: an OpenAI home once threw an
`AiUnavailableError` past the refusal handler, Fastify answered
`{"statusCode":500,…}`, and the app printed "The hub answered 500." over a hub
that was working perfectly and had just said exactly what was wrong.

The **test seam** (`createConversation`) therefore sits *after* every one of
these checks. It stands in for the network, not for the rules — above them it
was a bypass that let the suite reach a conversation the real hub would have
refused, which is why the refusal shipped with no coverage at all.
