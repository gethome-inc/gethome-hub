# Panels

A panel is a card made for one home: on a device's page, on the home's own page,
or in a conversation. It shows what matters about something and lets somebody
work it, where the controls and charts an app draws by itself are not enough — a
feeder's day, a tank with its soil, where the power is going right now.

People don't write them. An agent does, from a sentence, and this document is
how that works: what a panel is made of, how one is made and changed, and what
an app has to give it. The routes are in [api.md](api.md#panels).

## What one is made of

Markup, in a vocabulary the hub serves:

```html
<gh-row>
  <gh-gauge signal="co2" min="400" max="2000" warning="900..1400" critical="1400.."></gh-gauge>
  <gh-stat signal="temperature" trend="1h"></gh-stat>
</gh-row>
<gh-text>A little stuffy. <b>Open a window</b> for ten minutes.</gh-text>
```

An element with a `signal` reads the device, writes the unit, keeps itself
current, and sets the value when it is a control. The words, the ranges and the
commands are the element's business, in the units people use: `level` in per
cent, `temperature` in degrees, a blind's `position` as how open it is.

Three things follow from a panel being words rather than a page of code.

- **It is short.** The same bedroom climate card is about 100 tokens like this
  and 1,250 as HTML with its styles and script. Shorter is quicker to appear,
  cheaper to change and harder to get wrong.
- **It looks like the rest, and goes on looking like it.** What
  `<gh-stat>` looks like is the kit's: a better one is better in every panel in
  the house with the hub's next update, with nothing made again. Colours come
  from the app, through variables, in light and in dark.
- **It can be read by something other than a browser.** The hub checks it against
  the device before anybody sees it, says it in words for whatever cannot draw
  it, and compiles it into a small tree a phone draws on its Home Screen.

**And it can still be anything.** A panel may carry its own `<style>`, `<script>`
and SVG, or be a whole HTML page that uses none of the kit. The kit is where to
start, not where to stop: a blind drawn as its own window is worth more than a
slider, and nobody will have made an element for it.

### The kit

`src/panels/kit/1/`: some forty elements (words, readings, charts, drawings,
controls), the signals they read, the tokens they are coloured with, 219 icons
([Lucide](https://lucide.dev), ISC), twenty finished panels to learn from, and
`guide.md`, which is how a panel should be designed and what every agent that
writes one is given. It has no build step and no dependencies: the parts are
plain scripts and styles, joined as they are served, 48 KB of script and 10 KB of
styles compressed.

`catalog.json` describes all of it, and it is held to the code: a suite runs the
script and refuses an element, an attribute or a signal that one of them has and
the other has not (`test/panels-kit.test.ts`). An agent's prompt is written from
the catalogue, so it can't offer what isn't there.

**A version of the kit is a contract.** Within one, an element may gain an
attribute and look better; it never loses one or changes what it means. What
would break a panel already written is the next version, in a folder beside this
one, and both are served. Every version of a panel records which kit it was
written for, so the ones made the old way can be found and offered to be made
again: `GET /panels` and a device's own `panels` carry `kit`, and one with none
was made without it.

`node scripts/panels/gallery.mjs out.html` writes one page with every template on
it, over a stand-in home, at three widths and in both appearances.

## Where one stands

| Place | What it is |
|---|---|
| a device's id | on that device's page. It speaks of that device alone, and never names it |
| `home` | on the home's own page, about anything in the home: every element says which `device` |
| `chat` | in the conversation it was shown in. Kept for as long as conversations are, and any of them can be kept for good, on a page |

A panel is the **house's**: everybody sees the same one. Its id is unique in its
place, whatever kind it is.

## Making one

**In conversation**, with an agent of its own (`src/ai/panel-*.ts`,
`/panels/agent/chat`). It is told what the device's page already has, what the
device really reports right now, and the whole kit. It writes, reads what the
hub says of what it wrote, puts that right, and says in a sentence what the
panel is for. The assistant hands it whatever should stay, and shows small cards
of its own in the chat for what shouldn't ([assistant.md](assistant.md)).

It is an agent of its own rather than a skill of the assistant's for the reason
the automations agent is: the vocabulary is five thousand tokens the assistant
would otherwise carry into every question about the hall light. And its
limits are its own — sixteen rounds, eight minutes, and two dollars a
conversation — because drawing something nobody has drawn takes longer than
answering a question. An ordinary panel is a few cents.

**From a tool**, over `PUT /devices/:id/panels/:panelId`: gethome studio installs
the ones its agent makes that way. The checker answers every write, and
`POST /panels/check` answers the same before there is one: what is wrong with a
panel, what a device has to show and to set, and the page as an app would be
served it, for a tool that shows it to somebody first.

**On a suggestion.** The agent that works out a new Zigbee device also judges
whether the page an app draws by itself does it justice, and may leave a title, a
reason and a brief on it (`recognition.panel`). It is only a suggestion: nothing
is made, or spent, until somebody asks.

### It is watched being drawn

The markup is one argument of one tool call and the slowest part of the round, so
the hub streams it out of the call as it is written (`panelDraft`,
[api.md](api.md#a-panel-being-drawn-the-paneldraft-frame)). The kit's `gh-panel`
draws it taking shape from that — a field of points that gathers into the outline
of what is coming, then a line that passes down it and leaves the real thing
behind — and does nothing of the sort under Reduce Motion.

### It is read before anybody sees it

`src/panels/check.ts` reads every write against the kit and against the home: an
element nobody knows, a signal this device hasn't got or can't set, a scene that
isn't there, a script that doesn't parse, a request to a network that isn't
there, a width that won't fit half a phone. Each comes back with its line and the
nearest thing that is right, to whoever wrote it. **It is never a refusal**: what
is wrong is the author's to fix, and a panel with a dead corner is still a panel.
A script is parsed and never run — nothing a model writes is executed on the hub.

## Versions

**Every write is a new version, and the last ten are kept**, each with what it
changed, when, who by and what with.

- A **draft** is a version on nobody's page. It can be looked at, and it works.
  Publishing shows it to everybody; discarding lets it go. What the agent writes
  is always a draft.
- **Going back** is a new version with the old one's contents, so it can itself
  be gone back on, and nothing is ever undone out of existence.
- An upload identical to what is shown writes nothing at all: tools install on
  every run, and the card is what is being protected.

Files are kept once each, under the digest of what is in them
(`<data>/panels/blobs/`), so ten versions of a panel cost what changed between
them.

## On the Home Screen

A phone's own widgets are drawn by the system, in another process, and run no web
page. So a panel's faces are compiled into a tree of the elements that have one
(`src/panels/glance.ts`): what `<gh-glance size="small">` says, or, where nobody
wrote one, the number the panel leads with and what fits beside it. Same words,
another renderer. An `item` there that names a device and nothing else is that
device in a row: its name, and what it is doing. `GET /panels/glances` lists them.

## What an app gives a panel

A web view with nothing in it but the panel, and three things: the page's own
files, the app's look, and `window.gethome`.

**Nothing else, on purpose.** No network of any kind, no navigation, no storage,
no cookies. A panel is code that runs on every phone in the house, and what it
can reach is the whole of the question; here it is one device, or the ones its
author named. See [security.md](security.md).

| Path inside the panel | Served by |
|---|---|
| everything relative | `GET …/panels/:panelId/files/*`, or one version's |
| `/_kit/<version>/kit.js` · `kit.css` | `GET /panels/kit/:version/:file`, kept by its `ETag` |
| `/_app/theme.css` | the app: the `--gh-*` tokens in its own colours, `--gh-pad` and `--gh-card-radius` |
| `/_app/…` | the app: its fonts, and `/_app/portrait?device=<id>` where a device has one |

`window.gethome`, before the page's own scripts:

| | |
|---|---|
| `version` | `2`. A panel made of the kit also works where only `device`, `onState` and `send` are there |
| `device` · `onState(f)` | the device whose page it is on, in the [wire's shape](device-schema.md), and every change |
| `home` · `onHome(f)` | `{devices, scenes}`: the ones a panel for the home or a chat named, and nothing else |
| `send(endpointId, command, deviceId?)` | a command, to a device it may reach. Resolves when the hub has taken it |
| `run(scene)` | press a scene |
| `history({device?, endpoint?, series, from, to, points})` | recorded readings, as `GET /devices/:id/history` answers them |
| `data` · `save(data)` · `onData(f)` | a few kilobytes the panel remembers, for everybody in the home |
| `open({device})` · `ask(text)` | a device's page; a question for the assistant |
| `haptic(kind)` · `layout({height})` · `fault({message, line?})` | a tap under the finger; the height it needs; a script that failed |
| `place` · `stage` · `onDraft(f)` · `locale` | `page`, `home`, `chat`, `preview` or `studio`; `making` or `reveal` while it is drawn |

A panel sizes itself: it is as wide as it is given, from half a phone to a desktop
window, and says how tall it came out. **The app enforces all of it.** The bridge
is where a command to another device is refused, not the panel's good manners.
Refusals an author meets, because every app should have them: **nothing
is worked, saved or opened by a panel nobody has touched** since it loaded, so a
script that sends a command as it starts sends nothing; **no more than eight
commands in a second**, so a slider sends once, when it is let go; and **no scene that can
unlock a door is pressed from a panel**, for the reason no command here is a
lock's — what a button is called is no promise of what it does.

## On a small board

Nothing here is heavy on the hub, the smallest one included. The model is
somebody else's machine; the hub streams its words through, reads a few kilobytes
of markup, and writes one file. A panel is drawn by the phone. What the hub keeps
is bounded — six panels a device, sixteen for the home, 24 MB in all, and nothing
written when the card is nearly full — and an update to the kit costs the phones
one download each.
