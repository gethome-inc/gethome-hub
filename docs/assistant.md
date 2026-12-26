# The assistant, and the agents it hands work to

Canonical for `src/ai/assistant-*.ts`, `src/ai/agents/` and `src/ai/chat/`.
[`docs/automations.md`](automations.md) is canonical for the agent that writes
rules; [`docs/api.md`](api.md) for the routes and the socket frames.

## What it is

One conversation, on the hub, behind the assistant button in the app. It
answers questions about the home and about the app, works devices and presses
scenes, says what it can and cannot do — and hands the jobs that belong to
another agent over to it.

It runs on **either vendor**, on a model the home chooses: **Fable 5.2**, **Opus
5.6**, **Sonnet 5.6** or **Haiku 5.5** on Anthropic, **GPT-6.3 Astra**, **GPT-6.2
Sol**, **GPT-6.1 Terra** or **GPT-6 Luna** on OpenAI — the same four rungs on
both. That list is its own rather than the mapper's, and the difference is the
trade: a mapping descriptor is cached against a device *model* and shapes every
unit of it the home ever meets, so a cheaper tier that is wrong once is wrong
for ever and the mapper never offers one. A conversation is many small rounds,
read the moment they arrive and answered with another message when the reply is
poor — so what a round costs is a real choice somebody can make, and both halves
of it are visible. **A home that chose a model this build has retired is moved
to the one that replaced it** — Opus 5 → Opus 5.5 → Opus 5.6,
Sonnet 5 → Sonnet 5.5 → Sonnet 5.6,
GPT-5.6 Sol → GPT-6 Sol → GPT-6.1 Sol → GPT-6.2 Sol, GPT-6 Astra → GPT-6.2 Astra →
GPT-6.3 Astra, GPT-5.6 Terra → GPT-6.1 Terra, each on
its own tier — on the vendor it chose, resolved whenever the settings are read
and never written back (`src/ai/models.ts` says why that is the rollback-safe
half). **Its $0.50 cap is in the model's own dollars**: it was sized against
Opus 5, so `budgetScale` stretches it for GPT-6.3 Astra and Fable 5.2, at 1.6
times that price, and a conversation on the most capable model is not cut
off part way through the rounds.

**It was Anthropic-only, and not as a policy.** `chat/agent-loop.ts` typed every
signature against `Anthropic.*` and both agents imported the SDK at the top of
the file, so "the assistant runs on Claude" was a fact about the *module graph*
rather than about any setting — and `openConversation` refused outright when the
home had no Anthropic key, with a working OpenAI one beside it.
`ChatTransport` is what changed that: a `ChatRound` is `{said, calls, stop}`,
each vendor's shape lives behind one implementation of it, and
`createChatTransport` loads whichever half is needed, so a home with only an
OpenAI key never pulls the Anthropic client into its graph. That is
`agent-core.ts`'s rule, which the mapper has kept since it had two providers.

**The provider follows the model id**, and there is no second stored column —
ids do not collide across vendors, so one setting says both things and they can
never disagree. What is new beside it is that resolution is **key-aware**: a
home that has only ever had an OpenAI key still has `claude-opus-5-6` stored (it
is the default and nobody chose it), so a stored choice counts only while its
provider has a usable key, and otherwise falls back to the one that does. A
stored Claude *subscription token* is not a usable key — the loops authenticate
with an API key — and a home holding only that is the one case
`automation_needs_anthropic` is still for.

**`modelLabel` names a model that has already run, from that model's own
row.** It is the label an app draws over a finished conversation, and it used
to search the offered lists — first the mapper's alone, so a chat on Sonnet 5
(offered to the agents and nowhere else) reported `claude-sonnet-5` where a
chat on Opus reported "Opus 5", and an app drew a raw id at the top of one
conversation and a name at the top of the next. Searching the union of both
lists fixed that and left the same gap one retirement later: the day a model
leaves every list, every chat that ran on it drops to its raw id. So the name
lives on the model's row in `MODELS`, beside its price, which every model the
hub has ever run keeps — looked up **per provider**, because it says who ran
what — and a chat that ran on Opus 5 still says "Opus 5" after Opus 5.6 has
replaced it.

## Two agents, one runtime

`ChatRuntime` (`src/ai/chat/chat-runtime.ts`) is everything about *having* a
conversation that is not about which agent is having it: sessions with a
lifetime, a memory rebuilt from the transcript when the hub has forgotten how
to continue one, the four socket phases, per-round step capture, spend recorded
as deltas into `ai_runs`, a fortnight's retention, and the list that makes a
conversation findable again.

**Spend is banked at the end of every turn**, and that is a rule rather than a
detail. The row used to wait for a *delivery* — a rule submitted, a job handed
over — and otherwise for the idle sweep two hours later. This agent delivers
nothing: it answers a question, or switches a lamp on. So the whole price of a
conversation sat in `ChatSession` memory, and a hub restart — an update, a
radio switch, a power cut — took it with it; after updating a hub, every price
in both apps was simply gone. `ChatRuntime.bank` writes it as each turn lands,
awaited before the `turn` frame so an app re-reading on that signal finds the
round it has just watched, and swallowed if the write fails, because
bookkeeping must not be what ends a turn.

**And a round outlives the socket that was watching it**, so the transcript says
whether one is still going. A phone put away mid-round has its socket torn down
by its own system while the round runs on, writes its rows and sends a `turn`
frame to nobody — and that frame was the app's only reason to read the
transcript again and take its "thinking" down. `GET …/chat/:id` carries
`answering` (`ChatRuntime.isAnswering`): turns taken whose `turn` frame has not
gone out yet, the one running and any queued behind it — counted by `chain`,
and the running one let go of by `settle` itself (`ChatSession.settled`) rather
than when the turn has been tidied away behind it, since a rebase after a photo
or a declined message runs after the frame and a phone that came back in the
middle of one was told the rest was still to come — read by the route before
the rows. An app whose socket comes back reads it for every conversation it
was drawing a round in, and lands the ones that say no exactly as the missed
frame would have.

**What it missed of a round still running is sent to it as one frame.** The
frames are increments — a `delta` is the next few words — so a phone that came
back to a reply still being written joined it with a hole where the words
written while it was away belonged, and kept the hole until the round landed.
So a socket that subscribes to the conversations is sent `chatRound` first, for
every round running in its member's own conversations
(`ChatRuntime.roundsSoFar`): the steps as they will be stored, the reasoning not
yet hung on one, and the reply from its first word — or, while the round is back
at work, the words it paused on — beside `since`, the newest row the agent had
written when the round began, which is how an app tells it from a round that
ended while it was away. It is the round as its frames left it, read off the
session (`ChatSession.live`, which the callbacks keep beside the steps and
which goes once the round writes its answer), and it is sent in the same tick
the listeners go on, so it is ahead of every frame still to come and the frames
carry on from exactly there. A frame `type` of its own, never a phase, for
`chatTitle`'s reason. `docs/api.md` (*A socket that missed a round*) has the
contract.

It was all inside `AutomationChat`, and none of it was ever about automations.
A subclass supplies three things and nothing else: which model and prompt open
a conversation, what to write down for the turn arms only it can produce, and
which surface its rows belong to. The three arms **every** agent has — it said
something, it asked something, it ran out — are the runtime's, so a new agent
cannot get them subtly different.

`chat/agent-loop.ts` is the same argument one layer down — and it imports no
SDK. It holds the vocabulary a pump works in (`ChatRound`, `ChatToolCall`,
`ChatToolResult`, the four-word `ChatStop`) and `QuestionGate`, the rule that no
request may ever carry a tool call with no result after it. Each vendor's own
shape sits behind `ChatTransport`: `chat/anthropic-transport.ts` keeps the two
cache breakpoints, `display: 'summarized'` (the default is `omitted`, which
streams empty thinking blocks and reads as a silent minute) and the streamed
`messages.stream` that a non-streaming `create` would refuse outright. It keeps
nothing of a refusal on the history — declined before a word, that is an empty
assistant turn the API refuses anywhere but last, so every later message in the
conversation used to answer a 400 — and of a reply cut off at `max_tokens` only
its words, with none of its tool calls run, since a call cut off part way
through its input can still parse. It talks to `client.beta.messages`, because
every request opts into server-side fallback (*Refusals* below), and reads a
reply another Claude finished through `anthropic-fallback.ts`.
`chat/openai-transport.ts` is the Responses API over plain `fetch` — no second
SDK for a Pi to download — with `summary: 'auto'` as that vendor's spelling of
the same lesson and `store: false` with the encrypted reasoning replayed by hand.
A reply it cut off at `max_output_tokens` is read the Anthropic way: its words
are the answer and all that goes back onto the history, and none of its function
calls runs — a call whose arguments were cut off can still parse, and an unrun
call or a reasoning item left without the item it led to is a conversation that
vendor refuses on the next message.
Every one of those was learned by breaking something; a second copy is a second
place to unlearn it.

`ChatStop` is worth its own line. Anthropic says
`end_turn`/`tool_use`/`refusal`/`pause_turn` and OpenAI answers a `status` with
a refusal block inside the output; both collapse to the same four questions —
did it finish, does it want tools, did it decline, should we ask again — and a
pump that branched on the raw value would be a pump per vendor.

**Reporting what a round said before it went off to work is there too**, for
the same reason: a model narrates and then calls something, only the last
round's text becomes a transcript row, and the loop is the one place that has
`said` and `calls` in hand at once. It goes into the round's working as a
`said` step rather than out as a frame — `docs/automations.md` has the whole of
it.

What each agent keeps is its own `pump`, because what ends a turn genuinely
differs: a rule for one, a handoff for the other.

## A conversation's own model, effort and photos

A message can carry three things besides its words, on all four chat routes —
`model`, `effort` and `attachments` — and `GET /hub`'s `chat` block is how an
app knows a hub reads them rather than stripping them (`docs/api.md` has the
wire). Each is per conversation or per round, never per home: the home's own
setting is still `PATCH /settings/ai`, and nothing here writes to it.

**A model is a conversation, so a different model is a different
conversation.** A message naming the model already answering changes nothing;
one naming another moves the conversation when its turn *begins* (turns are
chained, so a switch queued behind a running round never pulls the
conversation out from under it). The new conversation is opened the way
`revive()` opens one — a fresh provider conversation primed with a recap of
everything said before this message (an answer written after it was taken
included, a message still queued behind it not), **all of what the old one
remembered rather than the last forty rows** a revival recaps (a revived
conversation's memory is that tail, and a switch keeps to it) — and opened on
what the conversation was *about* when it began, never on the first rule it
went on to write, which would turn an automations chat into an edit of that
rule — because a vendor's history
is its own shape, signed thinking blocks and encrypted reasoning included, and
no other model takes it. **The old conversation's spend is banked first and the ledger
cursor reset after**, or the delta `record` writes would lose what the old one
ran up since its last row and under-record the new one until it caught up. A
revived conversation reopens on the model the newest message that named one
asked for, or on the one that replaced it, while its key is usable; a message naming none leaves
a conversation on what it is running, live or revived, so the two cannot
disagree. A model this home cannot run is refused at the route
(`409 model_unavailable`) before the message is taken.

**Effort is the round's**, which it always was (`ChatTurnContext.effort`): a
typed message may ask for `low`, `medium` or `high`; one that asks for none
gets **the home's own word for that agent** (`GET /settings/ai`'s
`assistant.effort` / `automations.effort`, `medium` until somebody picks
another), read when its turn begins; and a spoken round's `low` keeps winning.
The home's word is the agent's own setting in the same way its model is — and
the one an agent works at on a job handed to it, where nobody is there to
choose.

**A change of effort mid-conversation re-reads it at full price, once.** The
effort goes on every request as the top-level `output_config.effort`, and on
Anthropic a different value from the request before it misses the cached
conversation: the tools and the system prompt stay cached, and the
conversation's tail is written again at the cache-write rate rather than read
at the cache-read one. Talking after typing (`low` against the home's word)
does it, and so does a chat picking another word; the round after is cached
again. Anthropic's **per-message effort** — an effort-only `role: "system"`
message under the `mid-conversation-output-config-2026-07-01` beta, which keeps
the cache — is **deliberately not used yet**. It already answers to three beta
names; raising effort through it (a spoken `low` back to a typed `medium`) is
the direction its own documentation calls less reliable; how it meets the
server-side fallback, whose targets (Opus 4.8) do not take it, is not
documented; and it is the kind of request-shaping change a harness in the wild
shipped and then had to take back off a platform that refused it — while a hub
is a board in somebody's house that updates when somebody asks it to. The cost
it would save is one cache rewrite per change of effort. Worth revisiting when
it leaves beta, or if the run log shows long conversations paying for it
often.

**A photo reaches the model for one round, and the hub keeps a copy only where
its sender asked** — `keepPhotos` on the message and the person's own switch on
(`PUT /photos/mine`), as a file for the conversation's fortnight, readable by
nobody else, and never handed to a model again (`src/photos/store.ts`;
`docs/api.md`, *Photos the hub keeps*). Everything below is unchanged by it. It
travels
`ChatTurnContext.images` → the agent's `send`/`answer` →
`ChatTransport.pushUser(text, images)` / `pushToolResults(results, images)`:
on Anthropic as image blocks ahead of the words (or after the tool results an
answer closes), on OpenAI as `input_image` data URLs (a user item after the
function outputs, since those are text only). A message with no photo sends
exactly the bytes it always did, so the cached prefix stays warm. The
transcript row says what each photo was — type, size, the app's `ref` — and
never its bytes. **And the provider history lets it go**: once a round that
carried a photo is over, the session is *rebased* — spend banked, a fresh
conversation on the same model, primed with the record of everything said —
before the next queued turn begins. The history cannot be edited instead,
because Fable 5.2, Opus 5.6 and Sonnet 5.6 bind each thinking block to
everything ahead of it and check it on every key — the models before them
checked only keys opened from 31 August 2026 — so a conversation may only be
appended to; a photo left in it would sit in memory
for the session's two hours on a board with thirty megabytes to spare, and be
re-sent and paid for every round after. **It happens whether or not the
conversation is still in memory** — one closed or evicted mid-round still has
its queued turns to run, and they must not run on the photo — and a rebase that
cannot reopen (the key removed while the round ran) drops the conversation and
answers each turn already queued on it with a note rather than running it on the
old history; the next message revives it. The recap says a photo was sent and is
no longer available, so "what about the colour?" reaches a model that knows
there was a picture it cannot see. What the rebase costs is what a revival
costs: the model's reasoning and an outstanding question. A photo never crosses
a handoff — the brief is text — so the assistant has to describe one in words
for the automations agent to know about it.

**What the hub holds of photos is bounded across every conversation, not only
per message** (`ChatPhotoBudget`). A message is acknowledged at once and its
photos wait in its conversation's chain until its turn has run, so the
per-message bounds alone let messages sent behind a running round, or into
several conversations at once, hold as many megabytes as anybody sent. The
budget is one message at the ceiling, held from before anything is written to
the end of the turn (its rebase included, whichever way it ended), and a message
past it is `409 photos_busy` — the `portrait_busy` rule, in bytes. Words alone
are never refused for it. **And a photo sent with no words stores a caption** —
`Photo`, `2 photos` — with `data.wordless: true`, because an older app draws a
person's row from `text` alone; the recap, the voice's history and the list
read the flag, and the model is sent the empty message the person sent.

## Stopping a round

`POST …/chat/:id/stop` (both agents, `docs/api.md` has the wire) stops the round
a conversation is running, part-way, and `GET /hub`'s `chat.stop` is how an app
knows the route is there. It is **acknowledged, never awaited**, like everything
else about a chat: the round winds down at its next safe point and says so on
the socket.

**The person's stop is the turn's `ChatTurnContext.signal`, and each loop listens
to it through a `TurnAbort`** (`chat/agent-loop.ts`), the watchdog and the stop
behind one signal whose *reason* says which fired (`StopRequested`, `haltedBy`).
A stop lands at one of three places, and each is a clean end:

- **mid-reply** — the transport answers a `halted` round carrying what had
  streamed, and pushes only those words onto the history: a thinking block cut
  off before its signature, or a tool call cut off half way through its input,
  is a conversation the API refuses, so neither is kept;
- **between tool calls** — the call already running finishes, the ones after it
  in the same response are answered *Not done* (every call still needs a result
  before the next request), and a question not yet put is retracted;
- **between rounds** — every call is answered and the next request has not gone.

**The turn ends as whatever it had got to, with `halted` on it**, so what it
did is written down exactly as it would have been: the words that reached the
page as the `agent` row; a job the assistant had handed over as its `handoff`
card; a rule the automations agent had been told is saved, saved, with its
`preview`. Then the runtime writes a note with `data.stopped: true` — `Stopped.`,
or `Stopped. What was already done stays done.` when the home had changed — and
puts one line on `ChatSession.priming` so the model learns on its next turn that
it was cut short rather than finished, and does not pick the old request back
up unasked. A loop that throws while stopping is still a stop, not "something
went wrong".

**Only the round somebody is watching.** `ChatSession.halt` is the running
turn's own controller, set when it begins (before a model switch, so a stop
pressed during one still lands) and cleared when it ends — a message sent behind
it is a turn of its own and still runs. And **a stop does not reach across a
handoff**: the job is the other agent's conversation now, which has its own stop.

**It is paid for like any other round.** Neither vendor sends usage for a reply
it never finished, so the transport prices what it can: Anthropic counts the
prompt in the `message_start` that opens the stream and the SDK keeps that
snapshot through the abort; OpenAI counts nothing until `response.completed`,
so the prompt is estimated — a photo as `PHOTO_TOKENS`, never as its base64,
and what an earlier round already sent as a cache read. The reply is `tokensIn`
of what streamed, reasoning only as its summary, which is the low side of what
was billed.

**The watchdog is per turn because of this.** It used to be one controller for
the conversation's life, and a controller aborts once: the first turn to outlive
the watchdog left every later round refused the instant it was sent, until the
session was dropped two hours later. `TurnAbort` is new for every turn.

## One transcript store

`automation_chat_messages` carries both, told apart by a nullable `surface`
column — null meaning `automation`, which is what every row written before the
column existed is. One store rather than two, because everything around a row
is worth writing once: the retention sweep, the recap, the step capture, the
`ai_runs` link.

The rollback cost is named rather than discovered. A build older than the
column ignores it, so a hub that has rolled back would list assistant
conversations among the automations ones and could revive one under the wrong
prompt. That is a confusing row on a build that has already failed its health
check, against a second copy of all of the above for ever.

Spend is one ledger: `ai_runs` rows with `kind: 'assist'`, linked by
`session_id`, beside the mapper's `map`/`repair` and the automations agent's
`automate`. What a home spent on AI is one question.

Each row also says **what that turn ran at and how it was asked** — `effort`
(`low`/`medium`/`high`) beside `via` (`voice`/`typed`), filled from the turn's
own origin at the moment the round begins, the way `provider`/`modelId` are
read back rather than re-derived. Without them a spoken round and a typed one
on the same model were the same row twice at different prices, and the first
thing anybody asks about a poor answer is what was behind it. Both are
**nullable and null means the question does not apply**: a row written before
them has neither, a portrait has no effort, a device recognition nobody asked
for has no `via`, and the `voice` meter is a line rather than a generation, so
it carries `via: 'voice'` and no effort — GPT-Live has no such setting, and a
number invented here would be the one field in this log that was never true of
anything. They are two narrow columns rather than a `meta` blob because both
are closed vocabularies a screen groups and sums by; `ai_run_exchanges` is
where *content* goes, and its rule that request bodies are recorded and headers
never are is what keeps a run log safe to read.

## A conversation's name

The lists used to call a conversation by its first message, cut at 120
characters — always recognisable, and the reason a drawer of chats read as a
column of half-sentences. Now the hub names it: a few words saying what it is
about, in the language the person wrote in (`src/ai/chat/chat-title.ts`, asked
from `ChatRuntime.nameIfUntitled`). Six rules.

**Beside the round, never in front of it.** The person's row is written, the
round is queued, and the name is asked for in the same breath — off the turn
chain, which is where a follow-up message waits, and never awaited. It is a few
words from the cheapest model there is, so it is usually back before the round
has finished reading the home; nothing waits for it either way, and nothing it
does can fail a turn.

**The cheapest model of the conversation's own vendor, at the lowest effort,
then the other vendor's.** `TITLE_MODELS` — Haiku 5.5 and GPT-6 Luna — at
`low`, with Anthropic's thinking left adaptive rather than switched off (the
setting that vendor's guidance steers away from, for hundredths of a cent).
Every model on either list writes "Porch light at sunset" equally well, so the
choice is cost and speed, and it is not a setting. The vendor is the one this
message is answered on: the person's words go where they were already going.
Only a failure there — an error, a refusal, an answer with no name in it —
takes them to the other vendor, on a key the home holds; "nothing to name yet"
is an answer about the message, not a failure, and the other vendor is not
asked to overrule it.

**What was said is data.** It is quoted in tags it cannot close, and the
instructions say plainly that the model names it and does nothing it asks — the
worst a message can do is choose its own name. The instructions follow what the
chat apps that do this ask for (a few words, the conversation's language,
accuracy over flourish) and what this list is: one line in a quiet typeface, so
no quotation marks, no emoji, no full stop. What comes back is cleaned rather
than trusted — the first line, the dressing taken off, cut at a word past
60 characters — and a line past 80 is the model answering rather than naming,
which counts as a failure.

**A greeting is not a subject.** The model may answer `NONE`, and the next
message with words is asked about too, with everything said so far — up to
three, after which the conversation keeps its first words. A photo alone is not
named from (the words that come with it are, with a line saying photos were
sent; the photo itself is never sent again for a name), and one name is worked
out at a time. A message that arrives while a name is out waits for it, and is
offered the moment it comes back without one: that attempt read the rows before
the message was written, so "hi!" and the question a second behind it would
otherwise stay listed as "hi!".

**Kept on the person's row, then announced.** `data.chatTitle` on the newest row
it was named from: the store the conversation already has, so retention takes
it with the rows, a revival reads it back with them (a restart neither names a
conversation twice nor forgets one is still owed a name), and `list` finds it in
the query it already makes. Only once it is written does it go out on the bus
and the socket as `chatTitle`, a frame of its own — never a phase on the chat
frames, which every shipped iOS build would read as `turn` and end the round on
screen with ([`api.md`](api.md#a-conversations-name-the-chattitle-frame)).

**What it costs is the conversation's.** About four thousandths of a cent,
added to the conversation's next ledger row (`sideUsd`, banked by `record`)
rather than written as a row of its own, which would spend the ledger's 250
rows on figures that round to nothing — or banked at once where the
conversation has gone by the time the name lands. A runtime whose conversations
are a suite's stand-ins names nothing unless the suite hands it a stand-in for
the vendor too (`askTitle`), so no test reaches a vendor through the name, or
takes the response a stubbed `fetch` had queued for the round.

## The tools

Seven, and short on purpose. Three of them — `list_devices`, `get_device`,
`list_rooms_zones` — plus `get_automation` are the automations agent's own
handlers, *called* rather than re-implemented: they are pure functions over a
home view, and two answers to "what devices are there" is two answers to drift.

What is new is the pair the automations agent must never have.

**`control_device`** works the home. It goes through `DeviceRegistry.execute`,
the same path `POST /devices/:id/endpoints/:id/commands` takes — already
serialised per device, already the one place a command reaches an adapter — and
is written to the activity log as `device.command`, **named for the person who
asked**. That last part matters: the feed is read a week later, and "the
assistant" is not somebody anybody in the home can go and ask about it. `data`
carries `via: "assistant"` for an app that wants to draw the difference.

It is bounded **per device**, at `ASSISTANT_MAX_COMMANDS_PER_DEVICE` (6) in one
reply, and deliberately not per reply. It was eight commands per reply, as a
guard against "turn everything off" read as the whole house when the kitchen
was meant — and it cut short every real request bigger than eight: "turn off
all the lights" in a flat with fifteen bulbs switched off eight and asked
permission for the rest, so a whole-home request could not be made in one
message at all. The model reads the whole home and the whole sentence and can
be asked for everything at once; what one reply should not do is work the same
device over and over, which is a loop rather than a request, and that is all
the bound stops.

**And one response carries every device a request covers.** Every call in a
response is carried out, in the order it was sent, while a message may take
only `ASSISTANT_MAX_TURNS` (10) rounds — so a model left to work one device a
round would run out of rounds at about nine devices, with nothing wrong except
the pacing, and a long list would end in "I have used all 10 steps". The
system prompt and `control_device`'s own description both ask for all of a
request's devices in the same response, however many there are, and
`test/assistant-tools.test.ts` drives twenty through one round.

**`delegate`** is below. `run_automation` presses a rule somebody could press,
through the engine's own `runManually`. `ask_user` is the automations agent's
schema **verbatim**, so a question the assistant asks draws with the same
tappable options a rule-writing question does.

There is no web search, for the reason the automations agent has none: an
assistant for one house has nothing to look up, and leaving it out is a plainer
promise than a paragraph asking the model not to search.

### Two more, for an app that draws cards

A message may say `draws: ["panel"]` ([api.md](api.md#cards-in-a-conversation-draws)),
and then the assistant has two tools more. Without it neither exists, and the
prompt is the one there was before, to the byte: an app from before cards would
meet a row it has no face for.

**`show_panel`** puts a small live card in the conversation, made of the same kit
every panel is ([panels.md](panels.md)): last night's temperature, three rooms
beside each other, a lamp to go on working. The card reads the home by itself, so
the model writes `signal="temperature"` and never a number it might have wrong —
a hundred tokens for a chart it does not have the data for. Its description
carries the kit in brief, some seven hundred tokens, and the checker's answer
teaches the rest. What it shows belongs to the conversation (`chat`), and what
should stay is the panels agent's.

**`read_history`** is the figures behind such a chart — a couple of dozen of them,
in the units people use — because the words are still the answer. The prompt says
so twice: a card is read by people who are listening, or scrolling, or using a
screen reader, and by this conversation itself when it is picked up again.

## The handoff

The assistant does not write automations. It hands the job to the agent that
does, and three rules carry the whole design.

**The brief is the interface.** The assistant writes a self-contained task in
the person's own language and hands that over. It never receives the
sub-agent's tool calls, its reasoning or its transcript — only a status. That
is not a preference: it is what keeps this conversation's context the size of a
conversation however many agents there come to be, and it keeps the rules each
agent has to be told its own.

**It is acknowledged, never awaited.** `delegate` starts the other agent's
conversation and returns in milliseconds with its session id, so the model can
say what it did in the same breath. This is the `POST /devices/:id/remap`
lesson, which this repository has now paid for twice.

**And a follow-up goes back to the conversation that did the work.** Every
handover used to open a fresh one, so "now make it 11:30 instead" reached an
agent that had never heard of the rule it had written five seconds earlier —
and paid to read the home again to work out what "it" was. `delegate` reads
back the last `handoff` row in *this* conversation for that agent and continues
that session (`DelegateAgent.resume`, which revives from the transcript where
the memory has gone, and answers `false` for a session that can no longer be
carried on — then it starts fresh rather than failing). Continuing is the
**default**, because the two failures are not the same size: an agent given a
follow-up in a conversation it has never seen has no idea what is being talked
about, where an agent carrying a little history it does not need is merely
carrying it. `fresh: true` on the tool is how the model says a job genuinely
starts over. The session is read off the rows rather than remembered in a map —
the `standingOf` rule: the transcript is the truth about what was handed over,
and it survives a restart.

A second handover to the same conversation writes a **second card**, and the
newest one is the live one: `AssistantChat` tracks a delegated session by the
row it should amend, and the later row replaces the earlier. So the status
belongs to the card somebody is looking at rather than to the one that has
scrolled off the top, and an app draws the trail and the rules against the
newest card for a session — see the iOS side's `overtakenHandoffRows`.

What the app draws is a `handoff` row on the assistant's transcript:

```json
{ "agent": "automations", "title": "Automations agent",
  "brief": "switch the hall lamp on at sunset",
  "sessionId": "…the other agent's conversation…",
  "status": "working", "automationIds": [] }
```

`sessionId` is the whole of it. The live trail, the sub-agent's questions and
the rules it wrote are read from *that* conversation — the same
`GET /automations/chat/:id` and the same `automationChat` frames an app already
draws — so nothing is copied and there is no second shape to keep in step. A
question the sub-agent asks is answered against its own session, which is why
the person never has to leave the assistant to answer it.

`status` moves as that agent's turns land (`working` → `asked` → `delivered` /
`failed`), written by `AssistantChat` reading the sub-agent's transcript on its
`turn` frame — **never by a second round with the model**. The assistant is not
re-entered for a job it has already handed on. A conversation reopened next
week reads "delivered · 2 rules" rather than a spinner frozen mid-sentence.

**And it says so on the right conversation, as `amend`.** The card is on the
*assistant's* transcript, so that is the session id the frame carries — under
the delegated session's id an app dutifully re-read the chat where nothing had
changed, and the card sat on "working" until somebody closed the page and came
back. It is `amend` rather than `turn` because nothing here is a round ending:
this lands whenever the other agent moves, including mid-round in the
conversation it is about, and `turn` would have taken that round's trail down
with it. `docs/api.md` is canonical on the phase.

## The voice

The same assistant, reached by talking. **GPT-Live (`gpt-live-1.1`; `gpt-live-1` until December 2026, which OpenAI
retires on 1 June 2027) is the voice
layer and nothing else** — it listens and speaks at once, so it can be
interrupted mid-sentence — and it delegates the thinking to a backend you
choose, which is exactly the split this hub already has: the brain stays here,
where the home is, on whatever model the home picked.

**`delegation.type: 'client'` is that architecture in one field**, and it is
the decision everything else on this surface follows from. GPT-Live offers two
modes. `responses` hands task reasoning to a model OpenAI hosts, configured
with its own instructions and its own tool list — which would quietly make the
home's model choice not apply the moment somebody started talking, and would
route every command around this hub's agent, its transcript and its handoff to
the rule writer. `client` asks *this hub* instead. So the home keeps all four.

**The cost of that choice is real and worth stating: client delegation makes no
structured tool calls.** `session.delegation.created` carries an id, a target
and a timing offset — no request text, no tool name, no parsed arguments — so
the voice has no catalog to declare and no fast path of its own. There *was*
one, for a few days: the phone proxied `control_device` and the read tools
through a `POST /assistant/voice/tool` route in one LAN hop, on the reasoning
that switching a lamp through a reasoning model is three seconds where it
should be a third of one. That route is gone, because the shape it was built on
does not exist in this API. What replaces it is not slow for the reason it
looks: the assistant's own `control_device` is an in-process call to the
registry that is already there, so a lamp is one model round rather than two
network hops — and the voice is told to say "one moment" and keep listening
while it happens, which the API is built for.

## The sideband, and where the loop belongs

**Somebody has to assemble the request, and for two days it was the phone.**
That is the shape client delegation forces: the notice says "I need help", the
transcript says what was asked, and the two have to be put together by whoever
is listening. Doing it on the phone meant every spoken request went OpenAI →
phone → hub → phone → OpenAI — two LAN legs added to the one thing on this
surface measured in how fast a lamp goes off, plus a transcript written by a
phone and a duration measured with a stopwatch on it.

A **sideband** is a second connection onto the *same* session, attached from
here at `wss://api.openai.com/v1/live/sessions/{id}/attach` with the home's own
key. It receives every event the phone's data channel receives and accepts
every command, so the request never leaves the machine that can answer it.

**Two files, and the split is what makes any of this checkable.**
`src/ai/voice/sideband.ts` is the socket — attach, hand each frame over, put a
frame on the wire, and make sure the cost is written down however the
connection ended. `src/ai/voice/delegation.ts` is what the frames *mean*, with
no connection in it, for the reason `adapters/matter/settling.ts` is its own
file: reading these rules through the socket means dialling `api.openai.com`,
so a rule every spoken request in the house goes through would be a rule no
test could reach. `test/voice-sideband.test.ts` drives it frame by frame — and
that suite is the only verification this loop has ever had, since the phone's
version of it lived in a repository with no test target.

**The API's own rule is one owner per action**, because both connections see
everything — so the split is written down rather than left to whichever side
happens to react first. The sideband owns **delegations** (the phone answers
none), **the transcript** and **what the line cost**. The phone owns the
**audio** and the live captions on its page, and it is the phone that sends
`session.close`, because it is the thing somebody presses stop on.

**A spoken round is answered at `low` effort where a typed one runs at the
home's word for the assistant (`medium` unless somebody chose another)**,
and the knob is on the turn (`ChatTurnContext.effort`) rather than on the
conversation, because a transport is built once and holds the history while one
conversation is both — typed in the morning, talked to in the evening. The
reason is the wait itself: a typed answer is read when it lands, so thinking
longer is free, and a spoken answer is a person standing in a room with the
voice having already said "one moment". The work behind most spoken requests is
also smaller than it looks — one tool call against a catalog the agent can
already see — so what the extra effort buys is deliberation about a decision
that was never in doubt. **A typed message may also ask for its own effort**
(`effort` on the message, from the hub's three words — see *A conversation's
own model, effort and photos* above), and the spoken `low` still wins for a
spoken round: the voice is answering somebody standing in a room, whatever the
chat's picker last said.

**`askAloud` is the whole delegation handler, and it is ten lines** where the
phone's was sixty — because the wait is the runtime's own. The phone could only
acknowledge a message, subscribe to a socket, and resume a continuation when a
`turn` frame came back with the rows re-read; here the conversation's
`inFlight` is the answer. It runs the **ordinary** path, so a spoken exchange
leaves exactly the two rows a typed one does, with the same trail on the socket
and the same conversation to carry on by typing. The person's row says it was
spoken (`data.via: "voice"`): it names no model and no effort, exactly as a
typed message following the home's does, so an app picking a conversation back
up reads the thinking word off the newest *typed* message and steps past it. That also fixed a real bug:
the phone wrote the person's sentence itself *and* sent it as a message, so
every spoken request landed in the transcript twice. Nothing writes rows now
but the round.

**Spoken or merely known, and the session's own clock is what decides.** The
answer goes back as `session.commentary.append` when it still matters and as
`session.thinking.append` when the person has moved on — the API's rule about
not announcing an outdated result, kept without throwing the fact away, since
by the time the hub answers it has *already done the thing*. What tells the two
apart has to be the timeline, and the first version counted fragments instead.
That is wrong in the ordinary case rather than at an edge: the model asks for
help the moment it has understood, so the closing fragments of "turn the
kitchen light off" are transcribed **after** the notice, and a fragment counter
demoted nearly every answer in the house using the very sentence that had asked
for it — a voice assistant that silently stops speaking its answers, which
looks exactly like a model that has decided to be quiet. So a delta's
`start_ms` is compared against the delegation's own offset: before it, the
fragment is already inside what was sent and is dropped (keeping it would also
put "off" on the front of the next request); after it, the person really has
said something new. With no timeline at all — a build of this API that stops
sending one — the answer is **spoken**, because a slightly late sentence about
something already done costs far less than never hearing that it happened.

**The same clock separates two things said from one.** The deltas carry no
punctuation between utterances, so "Hi", a pause, and then "turn the kitchen
light off" concatenated into one line — which is what the agent was asked, and
what the transcript row an app draws then showed, with the greeting stuck on
the front of the request as if it had been part of it. A gap of
`UTTERANCE_GAP_MS` (2 s) between one fragment's end and the next one's start is
written down as a **line break**: the agent reads two sentences, and the row
has them on two lines. Silent when either end of the gap is unknown, which is
the honest answer rather than a guess — a build of this API that stops sending
a timeline gets exactly the behaviour it had before. The iOS app's
`VoiceConversation.captionGap` is the same number doing the same job on the
live caption — measured on the same clock rather than on arrival, which is what
makes "the two agree about where one thing said ends" actually true.

**And what the voice answered by itself is not carried onto the front of the
next request.** `heard` was one buffer cleared only when a delegation took it,
which was right while every round went to the backend and wrong the moment the
policy told the voice to answer some things itself — a greeting, a repeat,
"what else can you do". That utterance stayed in the buffer, so the *next*
request was assembled out of both. Caught on a recording of a real
conversation: "what else can you do", answered aloud, reached the agent glued
to "tell me what's on then" as one two-line question, the agent answered the
pair, and the answer the voice had already given vanished off the page — the
phone drops a caption the moment a row lands that covers it.

So what has been heard is a **list of utterances** with their spans rather than
one string, and `session.output_transcript.delta` — which the sideband had no
case for at all — is what retires one: when the voice speaks after an utterance
has ended, and the person then opens a new one, that utterance is marked
answered and left out of the request. **The newest is never retired**, and that
single line is what keeps it safe: the policy asks the voice to say what it is
doing *before* it goes and does it, so "one moment" is assistant speech landing
a beat after the very request about to be delegated, and retiring on it would
hand the agent an empty question. With no timeline nothing is retired, which is
the conservative direction — too much context beats too little. The bound is
the same `CONTEXT_CHARS`, dropping whole utterances oldest-first rather than
slicing a string mid-word.

**The answer is written for the ear at the other end, which is where that
belongs.** For a while the voice prompt asked GPT-Live to relay the assistant's
answer word for word and never restate it, so that the row an app draws and the
sentence somebody hears would be the same. Two things were wrong with it.
`session.commentary.append` is documented as content "the model is trained to
paraphrase", so the rule was fighting the model's training for something the
API never promised. And it was defending the wrong text: the assistant writes
into a three-inch phone column, bold and bullets included — exactly what
OpenAI's delegation guide means by keeping "Markdown intended for display in
the backend" — so the voice was being asked to unfold a list it should never
have been handed.

So the **backend is told when it is being spoken to**. `askAloud` puts one line
on `ChatSession.priming` — the channel that reaches the model and is never
written down, so the transcript row stays exactly what the person said — and
the assistant's system prompt carries a *SOMETIMES YOU ARE BEING SPOKEN TO*
section it switches on: no formatting at all, numbers said the way a person
says them, one or two sentences, a transcript read as speech rather than as
something typed carefully, and nothing announced as done that was not done. The
rules live in the system prompt because it is byte-identical for the life of a
build and sits behind a cache breakpoint, so only the marker is paid for per
turn. What is left in the voice prompt is the half the model can actually keep:
every fact and number survives, nothing is added, and a caveat is not dropped
for being inconvenient.

**A spoken turn also carries what everything is doing right now**, which is
the one thing the cached first message cannot. The home goes into that message
rather than behind a tool because a round spent asking "what devices do you
have" is a round somebody watched go past — and live *values* were the
deliberate exception, since it is written once and sits behind the
conversation's cache breakpoint, so a snapshot put there would be answered from
confidently an hour later. `get_device` is the right answer for a chat. Out
loud it costs a whole model round: "is the kitchen light on" runs one round to
call the tool and a second to say the answer, which doubles the term that
dominates a spoken exchange, on the class of question that is most of what
anybody asks a house. So `spokenStateDigest` builds one **at the moment of the
turn** and puts it on `priming` beside the marker — fresh by construction,
never in the transcript and never in the cached message. Four bounds keep it
worth paying for on every spoken turn: only what somebody asks out loud (on,
bright, warm, humid, locked, open, playing, offline, a battery under 20% — the
device card's own threshold); an endpoint with nothing to report is left out
entirely, which in a real home is most of the buttons and remotes; it is keyed
by **id**, because the first message is already the index and a house with two
lamps called "Lamp" has to stay unambiguous; and it uses the same raw units
`get_device` does, because two vocabularies for one reading is how a model
comes to say twenty-one degrees about 2,140 of something. A fifth bound is on
the *house* rather than on a device: `DIGEST_LIMIT` caps how many readings one
round carries, since this is rebuilt and re-sent every spoken round and a home
grows. A cut list **says how many it left out** and sends the model to
`get_device` for them, because the sentence above it claims that anything
missing is reporting nothing — which a silent cut would turn into the hub
telling the model something untrue about a hundred devices.

**And it says out loud that it replaces the tool call**, which is the half that
makes it pay. Two other places point the model straight at `get_device` for
exactly this — its own description ("before working a device whose exact
endpoint or *current value* matters") and the system prompt's *Look before you
act* — and both are right for a typed turn, where the trail showing "Looking at
one device closely" is the wait being made legible rather than the wait itself.
So the digest is directive: the reading is current, a device missing from it is
reporting nothing, a plain reading is answered from it, and the things that
genuinely still need the tool are **named** — a colour, a thermostat's limits, a
fan percentage, a battery that is not low, settings, learned buttons. Vague was
not good enough: "call get_device for anything else" is an invitation, and a
model with two nudges towards a tool and one weak hint away takes the tool. The
spoken section of the system prompt carries the same rule, since that is where
behaviour is set and it is cached.

**And a round that outlives the phone's patience says so.** The app closes a
line after a minute with nothing said and nothing playing, and the assistant is
allowed a two-minute round — so a slow answer arrived at a session that had
already hung up, and the person heard "one moment" and then nothing, ever.
Making the phone more patient is the wrong side to fix it on: that clock exists
for a page left on a kitchen counter, where being generous is a meter running in
an empty room. This side is the one that knows a round is running, so every
`PATIENCE_MS` (20 s) an unanswered delegation gets a `session.commentary.append`
on its own id saying it is taking longer than usual — the model speaks, the
phone's transcript deltas reset its clock, and the wait stops being silence. It
says nothing about *what* is happening, because the hub knows a round is running
and no more; "checking the kitchen light" would be a sentence invented here
about a tool call nobody here can see. It is a signal rather than a guarantee —
the model decides when to speak — but what it cannot do is leave this side
silent for a minute, which is the failure it replaces. An ordinary round
finishes in two or three seconds and never sees it.

**A question is an answer, and for a while it was a refusal.** `askAloud`
returned `agent` and `note` rows only, which covers the two arms a typed reply
usually ends in — and silently drops the third. `ask_user` is precisely where
the assistant's own prompt sends it when a request is ambiguous in a way that
changes what it would *do* ("which of three lamps", "the room or the house"),
which is the commonest thing to be ambiguous about out loud. The scan fell off
the end, the sideband read `null` as "that could not be worked out", and
somebody who had just asked for a light to be turned off heard a refusal while
a perfectly good question with two tappable options landed on a page in their
pocket. Question rows are spoken now, with their **options folded into the
sentence** — the model writes the choices into `options` and leaves the
question bare, and "Which one?" is not answerable in a room. The reply comes
back through `askAloud` as another spoken turn and `say(…, 'auto')` already
routes it to `answer`, so nothing else had to change.

**A sideband is sent the audio, and dropping it unparsed is what makes
attaching affordable.** The server-side controls guide is explicit: a sideband
"receives copies of input and output audio, including audio in the replay
window", as base64 PCM16 at 24 kHz whatever the primary transport — about a
megabit a second across both directions. (`session.input_audio.append` and
`session.output_audio.delta` are marked "WebSocket only" in the reference
because the WebSocket is the only *primary* transport that carries them; this
page once read that as "never on a sideband", and it was wrong.)
`frameType`'s **bounded prefix** reads the type and drops both before a parse;
JSON promises no field order, so a frame whose `type` sits past the prefix
falls through to a full parse. Every frame this API actually sends puts `type`
first, and `test/voice-sideband.test.ts` pins both halves.

**An answer is capped at 500 tokens, and the cap is set from the worst side.**
The three append events take at most that much plain string and refuse anything
over it — which on this surface is not an error anybody sees, it is a person
standing in a room hearing nothing back. `LIVE_APPEND_CHARS` was 1,800, from
four characters to the token, which is English: Cyrillic runs closer to two, so
a Russian home hit the cap at about half the length an English one did and the
refusal landed on exactly the homes least likely to be testing this. Nine
hundred is inside 500 tokens in either script and is still around fifteen
seconds of speech — far more than a spoken answer should now be. **But nine
hundred was set from Cyrillic, and that was not the worst side.** Chinese,
Japanese, Korean and Thai run at about a token a character or more, so nine
hundred of them is nearly twice the cap, and an emoji is two or three tokens on
its own. An append is held to `LIVE_APPEND_CHARS` *and* to a tenth under
`LIVE_APPEND_TOKENS` as `src/ai/voice/token-estimate.ts` counts them —
pessimistically, per code point by how far it sits from ASCII — and cut at the
last whole sentence that fits, else at a word with an ellipsis, never inside a
character. In Latin and Cyrillic the character bound binds first, as before.

**A refusal that happens anyway is sent again shorter**, because the estimate is
an estimate of somebody else's tokenizer and the answer has already been worked
out — the lamp is already off. `error.client_event_id` correlates back to the
append that failed; the whole answer is kept beside its id, and it is cut again
at half the budget on the same delegation, down to about a hundred tokens,
three tries at most. A refusal that names a field other than `content` (an
unknown `delegation_id`, a session closing) is let go, since no shorter answer
fixes it, and the log says which happened rather than "the session reported an
error".

**A dropped sideband attaches again, because the person is still talking.**
The phone's audio is on its own connection, so when the hub's socket went — a
blip on the home's uplink, a connection recycled at the far end — the voice
carried on, the model asked for help, the notice reached nobody, and "one
moment" was followed by nothing until the page was closed; the line had also
been settled at whatever usage had arrived. Now an unexpected close reattaches
on a short backoff (250 ms, then doubling to 4 s, eight tries, about twenty
seconds — inside the minute the phone waits in silence), and the API is built
for it: **each attach replays the last three seconds** (`LIVE_REPLAY_MS`) with
their original `event_id`s, so a delegation the drop swallowed comes back and
is answered. What the replay sends again is read once — by `event_id`, or for a
transcript fragment with none by its place on the session clock — so the
person's last words are not put in front of what they say next a second time,
and a refusal is not retried twice. An answer that lands while the line is
down waits for it (up to sixteen frames) rather than being dropped. A drop
longer than the replay window may have lost a request for good, so the session
is told quietly (`thinking` on no delegation) that one may not have gone
through, for the model to ask again if it is still waiting. **And what was
heard before such a drop stops being a request**: the person may have taken it
back in the hole ("turn the heater on", then, unheard, "actually, leave it
off"), and a request that began in the hole reaches the hub as its last three
seconds only ("the heater on"). So the pre-drop transcript is let go and the
next delegation is answered with *ask them to say it again* rather than carried
out — unless the hub has itself seen a pause on both sides of the new request,
which is what says where a whole one began. Three things end it
for good, and only then is the line settled: `close()` (the session said
`session.closed`, the conversation moved on, the hour's ceiling), a refused
attach that will not change (a 4xx other than 408 and 429 — the session is
gone, the key is no good), and running out of tries. A connection counts as a
success only once it has held for ten seconds, so a session that accepts an
attach and drops it at once cannot keep it looping. `test/voice-sideband.test.ts`
drives all of it against a real socket on the machine running the suite
(`VoiceSidebandOptions.url`), since a reattach is the one rule here a
frame-by-frame harness cannot reach.

The registry of attached sidebands is **module-level rather than a service
threaded through `ApiDeps`**, and that is a trade rather than laziness: one hub
is one home and one process, so there is exactly one of these however it is
passed, and every field added to `ApiDeps` is a field two `buildServer` call
sites in `test/` have to learn about — which has already cost this repository a
CI failure that read as `list.map is not a function` a hundred lines from its
cause.

**The hub describes the session and the phone holds it**, and both halves of
that are deliberate. Audio has to go straight from the phone to OpenAI or it is
not a conversation — a hop through a Raspberry Pi on the way to the west coast
and back is latency nobody would tolerate, and a 1 GHz core has better things
to do than relay PCM. But the home's key must not leave the hub, which is the
rule portraits are drawn here for, and *what the model is told* is the home's
business.

**WebRTC is what makes that possible, and it is the API's own answer rather
than a preference.** Live has two transports: a primary WebSocket at
`wss://api.openai.com/v1/live/sessions`, authenticated with the **project API
key** and documented "for server-side audio integrations", and WebRTC,
documented for "browser and mobile applications". There is no ephemeral client
secret anywhere in the family — the thing Realtime had, and the thing this
route was first built around. So a phone cannot hold a Live WebSocket without
holding the home's key, and the alternatives were relaying PCM through a Pi or
putting a project key on every phone. Instead `POST /assistant/voice/session`
takes the phone's **SDP offer**, attaches the whole session, posts both with the
home's key and hands back the answer. The session itself is never sent to the
app, so a prompt change, a voice change or a configuration key this API grows
next month reaches the microphone with no app release — and the phone ends up
holding an audio connection it was never given a credential of any kind for,
which is a stronger containment than an expiring secret was.

It is the better transport by some distance too, which is a bonus rather than
the argument: a WebSocket carries 24 kHz PCM16 as base64 over TCP — about 64 kB
a second, with head-of-line blocking, retransmission instead of concealment and
no congestion control — where WebRTC carries Opus over SRTP at a twentieth of
that, with a jitter buffer, packet-loss concealment and congestion control, on
a path built for conversation. `audio.format` is deliberately **not** sent:
it is a WebSocket field and WebRTC refuses it, negotiating its own.

**The prompt is split the way OpenAI's own guides say to split it**, which
happens to be the split this hub already had. Conversation style and when to
ask for help go to the voice; business rules, tool workflows and the shape of
the home go to the backend — and the backend is the assistant, whose prompt
carries every one of them already. So `liveInstructions` is what is left after
that subtraction, **written to the prompting guide's own structure**, labels
included: a short personality, then `Backchannel policy`, `Interruption
policy`, and a `Delegation policy` split into *Backend tools*, *Delegate to the
backend when* and *Do not delegate to the backend when*. The guide asks for
those labels by name and for concrete conditions rather than "delegate when
needed", which is what makes the policy checkable against a handful of real
requests — and is how it should be revised when the voice turns out to delegate
too much or too little.

Two of the guide's *optional* controls are not optional here. A room is a noisy
place: a kitchen has a television in it, other people talking, and a kettle, so
"keep listening while they pause, and do not treat a television or a nearby
conversation as a new request" earns its place. Its sibling — ask about the part
you did not catch — earns it for the same reason, since the thing most often
misheard in this app is a room or device name.

What is left beside the policy is the home's **names**, and nothing else: a
device id, an endpoint number or a capability list is context a model with no
tools can only mispronounce. They are **bounded** (`NAME_LIMIT`), because the
live model's context window is small and a warehouse of eighty smart plugs must
not crowd out the policy above it.

**And the policy has to say what those names are *for*, because the model is
looking at the list and not at the heading over it.** Asked what scenes the
home had, the voice read the list back and said that was all there was — on a
home with three, off a list that deliberately leaves out the `watching` rules
and the switched-off ones, in a confident sentence nobody could tell was
invented. It is a snapshot for pronunciation and it says nothing about what
anything is doing, so every heading is hedged (`SOME ROOMS, BY NAME`), the
"do not delegate" clause names the backend as where a still-current result came
from, and one sentence says plainly that what the home has, what it is doing
and what a scene does are the backend's answers every time, even when a name is
right there. `test/voice-prompts.test.ts` pins the labels, the bound and this,
because the way this regresses is somebody flattening the policy into prose or
copying the assistant's prompt back in.

**It is the same transcript**, which is the part worth having. The rows are the
round's own, written here, so the page fills in while somebody talks, is there
when they open it afterwards, and can be *continued* by typing — `revive()`
rebuilds a model conversation from exactly those rows, so a typed follow-up
reaches an agent that has read what was spoken. It runs the other way too: when
the app sends a session id it already has, that conversation's last few
exchanges are seeded into `session.input`, so pressing the microphone on a page
you have been typing on carries one conversation on rather than starting a
second beside it. **That seed is bounded twice**, because the API bounds it
twice: 128 messages *and* 8,192 tokens, of which only the first is a count
anything here could keep by itself — a transcript row holds up to 4,000
characters, so a dozen long answers cleared twelve messages easily and had the
session creation refused outright, which repeats on every attempt because the
history that caused it has not changed. `LIVE_HISTORY_CHARS` is the second
bound, in characters and set from Cyrillic for `LIVE_APPEND_CHARS`'s own
reason, and `LIVE_HISTORY_TOKENS` the third, in tokens estimated from the worst
side (`src/ai/voice/token-estimate.ts`) — because Chinese, Japanese, Korean and
Thai run at about a token a character, so six thousand of their characters was
past the cap on its own. Both are spent newest-first, and in Latin or Cyrillic
text the token bound never binds first.

`beginVoice()` is still only an id and a mark: what it opens
is a conversation nothing has said anything in yet, which is why `askAloud`
reaches for `open()` — there is no transcript to revive from until the first
question arrives. **`open()` is also the one arm that refuses nothing**, so it
is guarded: a session id belonging to another member is refused by
`maySpeakInto` rather than opened under their transcript, which is `revive()`'s
own ownership rule held one arm further along. The route answers
`409 not_your_conversation` for it, before anything is opened or spent.
**And the mark is set after the sideband is attached, never before**: attaching
replaces whatever sideband the conversation was holding and a replaced sideband
settles, which is what *clears* the mark — so marking first meant stopping and
restarting the microphone quickly cleared the mark the new line had just set,
and a session nothing attaches to would stay marked for the life of the
process. That mark is what keeps **one word in the activity log** true: a command
somebody spoke and a command somebody typed are worth telling apart in a feed
read a week later, and since every spoken command now arrives as an ordinary
assistant turn, `spokenSessions` is the only thing left that knows which is
which. It is read at the moment of the command rather than closed over, because
one conversation can be typed in the morning and talked to in the evening.

**There is no turn-completed event**, so a transcript row is the client's to
assemble. `session.input_transcript.delta` and `session.output_transcript.delta`
carry fragments with `start_ms`/`end_ms` and no item id, both speakers can grow
at once, and a fragment is explicitly not a turn — so the app accumulates per
speaker and writes a row when that speaker has been quiet for a moment. The hub
takes finished rows only, which is the `STATE_FLUSH_MS` rule in another place: a
row per fragment would be a database write per syllable onto an SD card.

**Two meters, and pretending otherwise would hide one.** A voice session writes
its own `ai_runs` row (`kind: 'voice'`, $0.05 a minute) beside the `assist` rows
the delegated turns already write. GPT-Live bills for *time on the line* —
silence and backend thinking included — where the model behind it bills for
tokens; summed they are what the conversation cost, apart they answer why. The
seconds are the **session's own**, read off `session.usage.updated` and
`session.closed` on the sideband — which is what stopped them being the softest
number in this ledger. They used to be a stopwatch on a phone, gone entirely
when somebody force-quit; now a socket that drops before the final event
records the last snapshot it saw, which is the API's own advice, and a session
that never said anything records nothing rather than guessing. What is billed
is clamped to `SIDEBAND_MAX_SECONDS`, because the sideband is the thing doing
the reading and nothing can have cost more than it stayed attached for — it
said half an hour against the sideband's hour for a while, on a reason that had
already gone (an ephemeral client secret, from the design WebRTC replaced).

**But a session that never said still has to be settled**, which is the half
that was missing and the one the ledger does not see. `session.usage.updated`
arrives about **once a minute**, so the sessions that carry no number at all
are precisely the short ones — a phone force-quit forty seconds in, a train
tunnel. Settling does two things: it writes what the line cost, and it clears
the `spokenSessions` mark. Hanging both off there being a number meant the mark
survived exactly those endings, so a follow-up typed into the same conversation
hours later was logged as speech. Zero settles, and writes no row — `$0.00`
against a line that plainly ran is a claim where nothing is the truth.

**`live-wire.ts` is the containment, and it is a rule rather than tidiness.**
Every constant and every field name of an API weeks old lives in that one file,
mirrored by the app's own `LiveWire.swift`. It is the one thing here nobody can
check by running the suite — and it has been got wrong twice. First when
`Model "gpt-live-1" is not supported in realtime mode` was read as a wrong
model id rather than as the wrong *endpoint family*: the model was right and
everything around it was Realtime's. Then when the WebSocket was kept and a
client secret assumed to exist for it, because the pages describing the
transports had not been read yet — the containment is what made that a
constant and a route rather than a hunt. Read OpenAI's guides against those two
files before chasing anything else.

## The registry, and the third agent

`src/ai/agents/registry.ts` is a table with two entries: the automations agent,
and the one that makes [panels](panels.md). It was a table when there was one,
because of the entry that was not there yet. With a tool per agent, a third means
a new tool and a new paragraph in the system prompt naming it. With one
`delegate` tool whose description is **generated** from this table, a third agent
is one entry, and the model is told about it in the same breath as the others.

**What the third one taught is that an app still has to know the agent.** The
handoff card draws whoever it names, but a question is answered on that agent's
own page, and an app without one shows a card nobody can answer. So an entry may
say what an app has to draw for it to be offered at all (`draws`), and the panels
agent is only ever handed a job by a conversation whose app said so.

An entry keeps three rules. `start` and `resume` are both required, because a
job and a follow-up to it are two different things and an agent that could only
be started can only ever be told something once. `description` is written for
the model and is the only thing it knows about that agent, so it says what the
agent is for *and* what it is not — the failure it prevents is a job handed to the wrong agent and
a person watching a rule being written when they asked a question. And
`permission` is checked **when the tool runs**, not when the prompt is built: a
member whose role cannot hand a job over gets a sentence the model reads out,
rather than a capability that is silently absent for reasons nobody explains.

## Refusals

**Two kinds, and they are not the same thing.** A *classifier* refusal is the
model declining a request, and it reaches a pump as `ChatStop: 'refusal'` —
HTTP 200 on both vendors, `stop_reason: "refusal"` with a `stop_details`
category on Anthropic, a `refusal` content block on OpenAI, which reports no
category at all and therefore always takes the generic sentence. It is a content outcome, not an error — code that
reads `content[0]` without checking the stop reason breaks on it, which is why
both pumps check first. `refusalSentence` (`chat/agent-loop.ts`) turns the
category into words: `reasoning_extraction` is somebody asking the assistant to
show its own thinking, and `cyber` fires on benign security work, which for a
hub means questions about its own network — the two a home can plausibly trip
and the two a generic "try asking differently" helps least with. **The stop
reason decides *that* it was refused and the category decides only the
sentence**: `stop_details` is informational, is `null` on plenty of real
refusals, and its `explanation` is not guaranteed present.

**A declined request is asked again of another Claude, inside the same call**
(`fallbacks: "default"`, beta `server-side-fallback-2026-07-01`, in
`anthropic-fallback.ts`, on every Claude request the hub makes — both agents,
device recognition and reading a room picture). It was deliberately off for a
while, on two arguments that turned out weaker than the cost of a refusal: that
a domestic workload would almost never trip a classifier — but a home is full
of locks, alarms, cameras and its own network, which is exactly what `cyber`
fires on, and Opus 5.5 added a `bio` classifier — and that the parameter is a
beta with a history of renames under firmware that updates on its own
schedule. The second is answered rather than accepted: **a request the API
refuses because of the field is sent again without it, once, and when that one
is answered the process stops sending it** and says so in its log
(`withFallbacks`), so a retired beta costs a home its fallback and never its
assistant. Only a refusal about the beta's header or the `fallbacks` parameter
counts: one about a `fallback` block somewhere in a conversation's history is
that conversation's, and its note is the answer to it, never switching the
fallback off for every request the hub makes. Haiku has no server-side fallback and is sent
nothing. What a reply answered that way changes is all in that one module:
what the declined model began before the hand-over is not sent back (its
thinking and any tool call it started), only the answering model's calls run,
its words continue the declined model's sentence rather than starting a new
one, and each attempt is priced at its own model's rates from
`usage.iterations`. And **the round says so** — a step in its working,
*Answered by Opus 4.8* (`kind: "handover"`), since the chat's header names the
model somebody chose. Only a refusal the whole chain declines reaches a note.

**A declined message is left out of the model's memory and kept on the page.**
Left in the vendor's history it is part of every request after it — the
person's next message joins it as the same user turn — so the classifier that
declined it reads it again and declines what follows, and somebody rephrasing
is refused for what they already took back. So after a refused turn the
conversation is rebuilt (`ChatRuntime.rebase`, the way a photo is let go) from
the record *without* the message and its refusal — and so is every record it is
rebuilt from afterwards, on another model, after a photo, on a revival, until
the message is answered again. Where it was, the record says only that a
message was declined; and when that round had already done something, the
model is told what, which stays done. The transcript keeps both, and a retry on
another model still finds them.

**A note that ends a failed round says which model failed and why, and offers
the other vendor's** (`chat/failure.ts`): *GPT-6.2 Sol couldn't answer: this
home's OpenAI account is out of credit.*, with `data.failure` naming the model
and the kind, and `data.switchTo` the other vendor's model on the same tier
where this home has that key — a chat on GPT-6.1 Terra is offered Sonnet 5.6,
not Opus 5.6 at four times the price (`agentCounterpart`). It used to be the
provider's status and JSON relayed, in a home with a perfectly good key from
the other vendor beside it. An app can
offer the switch as a doorway on the note, and pressing it is
`POST …/chat/:id/retry`:
the message the note names (`failure.messageId`) answered again on that model,
with no second message written, on a conversation opened for it and told what
the failed round had already done — a change that took, never one it only
tried; `data.retried` on the note says where the conversation went once it is
open, and is what a revival reads. A message sent while that round ran is the
conversation moving on, and nothing is asked again past it. A refusal is a failure in this sense too — another
vendor's model may genuinely answer differently — while a turn that ran into
its cost cap or out of rounds is not. `docs/api.md` has the wire.

**The voice says it in the same words** (`voiceFailure`, beside
`failureSentence`): a session OpenAI would not open is `502 voice_unavailable`
with *The voice couldn't start: this home's OpenAI account is out of credit.*
in `detail` and `failure: {provider, kind, transient?}` beside it — one
taxonomy and one set of sentences, so a chat note and a voice refusal never
disagree about the same account. It used to be OpenAI's own sentence relayed,
which on an empty account was a billing URL a phone cut off mid-word. There is
no `switchTo`: GPT-Live is the only voice, so there is no other vendor to
offer. **And an empty OpenAI account reads as one wherever it arrives**:
OpenAI answers it with a 429 (`insufficient_quota`, "You have no credits
remaining…", "You exceeded your current quota…") or inside a stream that had
already answered 200, so `errors.ts` reads that wording as `billing` ahead of
the rate-limit patterns — unless the text says "rate limit" itself, since a
free-tier rate limit names the billing page too — and the OpenAI transport
classifies a failure inside the stream as it does one before it. **The code is
read as well as the sentence** (`errorCodeIn`, passed to `classifyApiError` as
`code`): a 429 carrying `insufficient_quota` under a sentence that says nothing
of credit, or no sentence at all, is an empty account, and every OpenAI caller
— the chat, the voice, recognition, portraits and room pictures — hands it over.

The other two refusals are the automations agent's, carrying the same codes
because both apps already branch on them: `ai_not_configured` and
`automation_needs_anthropic` — the second narrowed to what is still true of it,
a credential the hub holds and cannot use. **`ai_disabled` is not one of them
any more**: `ai_enabled` is device recognition's switch, and it stopped this
conversation too for a while, which silenced the house under a switch labelled
as recognition's. Both apps still read the code, because an older hub sends it.
The voice route asks it no more than the typed conversation does. Each carries a sentence, so an app that has never
met a code a later build adds still shows something true.

The test seam (`createConversation`) sits **after** every one of them. Above
them it is a bypass, letting a suite reach a conversation the real hub would
have refused — "a mock laxer than the thing it stands in for tests the mock",
which is exactly how the automations agent's own refusal shipped untested and
reached a phone as a 500.
