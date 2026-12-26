# `src/panels/` — panels and the kit they are made of

Loaded when Claude works with files under `src/panels/`. `docs/panels.md` is
canonical for what a panel is and why, `docs/api.md` (*Panels*) for the wire, and
`docs/security.md` for what one is to the home; update them in the same change.

## The kit (`kit/<version>/`)

- **A version is a contract with every panel already written in it.** An element
  may gain an attribute, an element may be added, and any of them may look
  better; none loses an attribute, is renamed, or comes to mean something else.
  Anything that would is version 2, in a folder beside this one, with version 1
  still served: `PanelKits.get` answers for both, and every stored version of a
  panel says which it was written for.
- **`catalog.json` is what agents are told and what the checker reads, so it is
  changed in the same commit as the code.** `test/panels-kit.test.ts` runs the
  script against a stand-in DOM and holds the two together both ways, the tokens
  and the signals with them. An attribute's description opens with its words
  where it takes one of a few (`s m l`): the checker reads the list out of it.
- **No build step, no dependency, no network, and the floor is Safari 17.0**, the
  engine of a Mac nobody can update. The parts under `js/` are plain scripts
  joined in the order of their names inside one function; a suite looks for the
  features that floor lacks. Comments are taken out as it is served, so write
  them, and never put `*/` in a string.
- **Elements live in the light DOM, in cascade layers** (`gh-theme`, `gh-kit`). An
  app's theme and a panel's own styles are unlayered and so win without a fight,
  which is what makes the kit a place to start rather than a cage.
- **Nothing a device says is ever markup.** Text goes in through `textContent`; a
  value reaches a style only as a number the element worked out itself.
- **A control shows what the device says, never what was pressed** beyond the
  moment between, and sends once, when a finger lifts. A slow device is an
  element's problem and not an author's.
- **`js/02-signals.js` is read by the hub as well**, evaluated once from the hub's
  own disk (`PanelKit.signals`), so the hub's idea of what a device has and the
  page's cannot part. Keep it free of anything a browser gives.
- Look at it before calling it done: `node scripts/panels/gallery.mjs out.html`
  puts every template on one page at three widths, in both appearances.

## The store (`store.ts`)

- **One collection for every kind and every place.** A panel's `kind` says how the
  apps draw it, its `place` where it stands (a device's id, `home`, `chat`), and
  its id is unique in its place. **Never a second table, route family or wire
  field for a new kind**: an app keys what it remembers about a panel on its place
  and id alone. Who made one is no kind either; it is `madeBy` on a version.
- **`kind` is an open word on the wire and a closed one on the way in.** A kind this
  build doesn't keep is refused (`unsupported_panel_kind`), and a row of one a newer
  build wrote is loaded, listed and served as it was, never dropped.
- **Every write is a version, and history is only ever added to.** Going back is a
  new version. A draft is on nobody's page and in no list, there is one at a time,
  and publishing it changes which version is shown and nothing else. The oldest go
  past ten, never the one shown or the draft.
- **Files are kept by the digest of what is in them** (`blobs/`), written to
  `.staging-…` and renamed, before the rows that name them; what no row names is
  swept after every write and at boot. Files first and row after, because a file
  nobody names is only space, and a row naming a file that isn't there is a broken
  panel.
- **An identical upload writes nothing** — not a file, a row, an activity line or a
  frame. Tools install on every run, and the card is what is being protected.
- **`list()` reads an in-memory index**, loaded at boot and kept current by every
  write, because `deviceWire` is synchronous and is built device by device. All
  writes go through one queue (`serially`), a removed device's included: beside a
  write under way it would find its files coming back.
- **A panel is code that runs on every phone in the house**, so the bounds are the
  point: an id matching `PANEL_ID_PATTERN`, 64 files and 512 KB, every path through
  `pathProblem`, strict base64 (`Buffer.from` silently skips what it can't read),
  nothing under `_app/` or `_kit/`, and no write with the card nearly full. It is
  **served from the manifest, never the filesystem**, and what it may *do* is each
  app's panel host's to enforce.
- **A change is `panelsChanged` or `homePanelsChanged` on the bus, not
  `deviceUpserted`.** The socket turns the first into each connection's own device
  frame; the real event would make automations reload everything for a panel.
- `device_panels` is the table from before versions, read once at boot
  (`carryOver`) and never written. It stays until no hub can have a row in it.

## Reading a panel (`check.ts`, `markup.ts`, `glance.ts`)

- **What it finds is never a refusal.** Problems go back to whoever wrote the panel
  with a line and the nearest thing that is right; the store keeps the panel. A
  message is written for a model that will act on it: name the fault, then the fix.
- **A script is parsed and never run**: `new Function` is given the text and never
  called. Nothing a model or a person wrote is executed on this machine.
- **What a panel reaches is found, not declared** (`uses`): the devices and scenes
  its markup names, and the ones an author adds because only a script knows them.
  An app's host holds a home or chat panel to that list.
- `markup.ts` is a small forgiving parser of our own, because there is no DOM here
  and a dependency for this would be on every hub. It never throws.
