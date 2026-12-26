# Hub API

Base URL: `http://<hub>:8420/api/v1`. JSON everywhere. Discover hubs via mDNS
(`_gethome._tcp`, TXT: `id`, `ver`, `api`, `claimed`) or connect by address.

## Authentication

`GET /hub` is public (discovery/health), and so are `POST /pair` and
`POST /hub/proof`. Everything else requires `Authorization: Bearer <token>`,
where the token is a member's — from [claiming](#claiming) — or one of a
member's [API keys](#api-keys). A member token may also ride `?token=`, which
the apps' sockets have used; an API key may do that on the WebSocket only.

### The hub only answers to local names

Every request — the public route and the WebSocket upgrade included — is
refused `403 {error: "host_not_allowed", host}` when its `Host` header is a
**registrable public domain**. Nothing a real client sends is one, so no app
changed and none has to: an address (which is how both apps connect when they
are not using discovery), `localhost`, a bare machine name, and anything under
`.local`, `.home.arpa`, `.lan`, `.internal` and friends are all recognised. A
missing `Host` passes too — HTTP/1.1 requires one, so its absence marks a
client that is not a browser.

This closes **DNS rebinding**, which is the one attack the bearer-token scheme
cannot see. A page on `evil.com` is served from a name whose DNS record flips
to `192.168.1.50` a moment later; the browser re-resolves, connects to the hub,
and hands the page the response because the origin still reads `evil.com`. No
token is involved, so nothing about tokens helps — and the `Host` header is the
only place the lie shows, because the browser faithfully sends the name it
believes it dialled. It is also why no CORS plugin is registered: the absence
of `Access-Control-Allow-Origin` *is* the policy for everything else, and
rebinding is what walks past it.

The refusal echoes the name back, because the person who meets it is almost
never an attacker — it is somebody who reached their own hub by a name nobody
anticipated. `EXTRA_ALLOWED_HOSTS` (comma separated, in `hub.env`) **adds** to
the recognised set for the one arrangement that cannot be recognised: a real
domain resolved to a LAN address by a resolver inside the house. It is additive
rather than a replacement on purpose — a list that replaced the local rule is
one somebody sets to their own domain and thereby stops their own phone, which
reaches the hub by address, from connecting at all. It is a list of names and
nothing else: there is deliberately **no wildcard** that switches the check off,
because a hub is a board on a home network and that is the only deployment there
is — and `*` is exactly what somebody reaches for when a name is refused.

### Claiming

Tokens come from the claim flow, and **a token never expires** — a device
connects once and is never asked again. That is the point of the whole design:
the code is a one-time proof of physical access, not a password.

1. An unclaimed hub writes an 8-digit **pairing code** to `<data>/pairing-code`
   (0600) and logs it, and **keeps it** until somebody claims the hub. It used
   to be re-minted on every boot, which meant any code that had been read — the
   `@@PAIRING@@` marker from the install, or a value fetched a minute ago — was
   a different number by the time it was used. On a small board where the hub
   restarts (an update, a power cut, the OOM killer) that turned a finished
   install into `invalid_code` with nothing the user could do. Rotation bought
   nothing either: the code only ever proves access to the machine, and reading
   the file *is* that access. Moving the file, or the `Pairing code: <digits>`
   log line, breaks gethome studio's fallback path.
2. `POST /pair {"code","memberName","deviceName"?,"claimId"?}` — the first
   successful claim creates the **owner** and returns `{token, member}`. The
   code dies with the claim. `claimId` is the client's own UUID for *this
   attempt*, kept across retries: a hub can commit a claim and lose the
   response on the way back, and without an id the retry finds a code that is
   already spent and is told it is wrong. With one, the hub replays the
   original answer for five minutes. Failed attempts are rate-limited per
   address.
3. Owners mint **invite codes** (`POST /invites`, 15-minute TTL, single use);
   claiming one through the same `/pair` endpoint creates a **member**. This is
   how a phone or a second Mac joins.
4. `POST /invites {"memberId"}` mints a **sign-in code** instead — the same
   eight digits, TTL, single use and `/pair` route, for somebody who is
   *already* in the home. Claiming it creates nobody and issues another token
   for that member, so a second phone, or the same phone after the app was
   deleted and installed again, comes back as **the same person**. See
   [below](#signing-in-again-post-invites-with-a-memberid).

**On the hub's own machine there is a shorter route.** `gethome-hubctl claim
--name "…" --device "…"` reads the code and claims in one step, printing
`@@HUBID:…@@` and `@@TOKEN:…@@`. Anyone who can run that already holds root on
the machine the code exists to prove access to, so requiring them to recite the
number adds a step that can only fail. Studio uses it over SSH, which
is why the person who installs a hub is never shown a code at all.

### API keys

A member's token belongs to an app on a device the member holds. **An API key
is for their own software** — a script, a dashboard, a bridge to another
system, an AI agent writing an integration — and it is **a member's token with a
leash**: it acts as the member who made it, their name is on everything it does
and it goes when they do, but it does only what they chose to hand it, and only
while their role lets them have keys at all.

A hub that has them says so on `GET /hub` with `apiKeys: {grantable: […]}`;
presence is the capability. An older hub answers `404` on `/api-keys` and `401`
to a key.

**The secret** is `gethome_` followed by 43 letters and digits — 51 characters,
letters and digits only so it copies whole from a terminal. `POST /api-keys`
hands it back **once** and the hub keeps only its sha256, so an app that loses
it makes another; `hint` (its last four characters) is what tells two keys apart
in a list. Send it as `Authorization: Bearer <key>`. **Not in a query string**:
a key there is refused on REST (`401 {error:"unauthorized", reason:"key_in_query"}`)
and taken only on the WebSocket, where some clients cannot set a header — and
no query string reaches the hub's log either way.

**What a key may do.**

- **Read** everything its member may read — the floor's `GET`s, and those
  behind a permission it was given.
- **`control`** — work the home: send device commands (locks included: a key
  with `control` opens the door its member can), press a scene, switch a mode,
  pin a favorite. Without it a key is read-only and those answer
  `403 {error:"key_read_only"}`.
- **`permissions`** — any of the `grantable` ones: `device.edit`, `device.add`,
  `device.remove`, `camera.view`, `home.structure`, `home.rename`,
  `activity.read`, `automation.manage`, `hub.radio`, `hub.update`. A key can
  never be given what its member does not hold, and what it holds is **asked
  live**: move the member to a smaller role and every key they made narrows on
  the next request. `automation.manage` needs `control`, because a rule
  switches devices by itself. `camera.view` is given on purpose and is wide —
  every camera in the home, at any hour, with no record of each look — and a
  key may open only one live stream at a time; see
  [the built-in roles](#what-the-three-built-in-roles-start-with) and
  [Cameras](#cameras).
- **Never**, whatever it was given: `member.*`, `role.manage`, `hub.apikeys`
  (a key never makes another key), `hub.ai` (it would read and repoint the
  home's AI provider keys and read what was said to them), `hub.mqtt` and
  `hub.mqtt.admin` (a broker password is a secret of its own), `hub.wifi` (where
  the hub has been, and the one change that can take it off its network) — and
  **any permission a later build adds**, until somebody decides it is grantable.
  Those routes answer `403 {error:"key_not_allowed", permission}`. And a few
  routes are the member's and never a key's, with no permission named:
  `POST /invites`, `PATCH`/`DELETE /members/me`, every `/api-keys` route,
  every `/mqtt/device-accounts` route (a broker account is a credential, and a
  key mints none and ends none), a
  device's [panels](#panels) (`/devices/:id/panels/…` — a panel is code
  every phone in the house runs, which is more than `device.edit` hands a key
  anywhere else, and its files are for the apps' panel host), and
  every conversation — the automations agent's, the assistant's, reading them
  included, and the voice session. A key does not mint a credential, change or
  end a membership, install code on the phones, or read or speak in what
  people in the home said.
- **An owner's key is no exception.** The owner is never evaluated, because a
  person can always put the matrix back; a script cannot, so an owner's key
  holds what it was given and nothing more.

**A key works only while its member's role holds `hub.apikeys`.** Taking it away
from a role pauses every key its people have — `state: "suspended"`, and
`401 {error:"unauthorized", reason:"key_suspended"}` on use — and giving it back
resumes them; nothing about the keys changes. A key past its expiry answers
`reason: "key_expired"`, and changing its expiry brings it back.

**Rate.** A key may burst 50 requests and sustain 10 a second; past that,
`429 {error:"rate_limited", retryAfterMs}` with a `Retry-After` header. One key
holds at most five event streams. Member tokens are not limited. On a 512 MB
board the difference between a slow integration and an unreachable hub is a
loop with no sleep in it — prefer the WebSocket to polling.

**What it leaves behind.** Making, changing and revoking a key are activity rows
(`apikey.added`, `apikey.changed`, `apikey.removed`). Everything done *through*
one is written as its member — `memberId` and `data.memberName` are theirs — with
`data.via: "api"`, `data.apiKeyId` and `data.apiKeyName`, and the sentence names
it: `Anna’s “Node-RED” · Desk lamp: power`. See [the activity log](#the-activity-log).
Looking through a camera writes nothing, for a key as for a member.

**What the hub shows about each key** — `GET /api-keys`:

```json
{
  "id": "…", "name": "Node-RED", "hint": "X7aQ",
  "memberId": "…", "memberName": "Anna", "isMine": true,
  "state": "active",
  "control": true, "permissions": ["device.edit"], "effective": ["device.edit"],
  "createdAt": "2026-10-16T11:35:56.000Z", "expiresAt": null,
  "lastUsedAt": "2026-10-16T11:42:10.512Z", "lastUsedFrom": "192.168.1.40",
  "connections": 1,
  "lastRefusal": { "at": "…", "status": 403, "error": "forbidden",
                   "permission": "home.rename", "method": "PATCH", "path": "/api/v1/home" }
}
```

`permissions` is what it was given and `effective` is that narrowed by what its
member may do now, so an app can say a grant has gone inert rather than leave
somebody wondering why a key stopped. `state` is an **open** vocabulary —
`active`, `expired`, `suspended` today. `connections` is the event streams it
holds open. `lastRefusal` is the last thing the hub told it no, with the path
and never the query: the answer to "why has my integration stopped". It is
held in memory, so it starts empty after a restart, and `lastUsedAt` is exact
while the stored copy is written at most hourly. `lastUsedAt` is the last
request the hub **let in**: one turned away at the door — rate-limited, expired,
paused — is a `lastRefusal` and moves nothing.

**Why keys are a table of their own.** `install.sh` puts the previous build back
when a new one fails its health check, by which time the migration has run. An
older build has never heard of `api_keys`, so every key is a `401` there and an
integration stops — where keys stored as rows of `tokens` would have been taken
for full member tokens, with none of the narrowing, for as long as the rollback
lasted.

**The bodies are strict**, unlike nearly every other body here: an unknown field
is `400 invalid_body`. zod strips what it does not know, so a field a later build
adds to *narrow* a key would be dropped by an older one, which would then make
the key broader than the person asked for. A 400 is the only safe thing an older
hub can say.

### Roles and permissions

A **permission** is a verb this hub understands. A **role** is a named set of
them. A **member** holds exactly one role. Three roles ship built in — **Owner**,
**Member**, **Guest** — and a home can add its own; what each one may do is a
table the home edits, from either app. See
[Roles and permissions in full](#roles-and-permissions-in-full).

This replaced a single comparison — `member.role !== 'owner'` — which guarded
fifteen routes and left everything else open to anybody. The only knob was which
side of the owner line a whole route sat on, and moving it moved it for
everyone.

**Three things a client should know before reading the table below.**

- **The floor is not a permission.** Reading the home (`GET /hub`, `/home`,
  `/rooms`, `/zones`, `/devices`, `/members`, `/roles`, `/permissions`, `/me`,
  the WebSocket), **working a device**, renaming yourself, leaving, pinning
  your own favorites and putting yourself on another of your own devices
  ([a sign-in code for yourself](#signing-in-again-post-invites-with-a-memberid))
  are what *being a member* means. No role can take them
  away, and none of them appears in the matrix. A member with nothing at all
  would be a token that can only 401 behind an app with nothing to draw.

  Switching things on was a `device.control` key for a day, and retiring it is
  the clearest case the floor has. An app whose whole job is working the home
  cannot have a member who may not work the home — that is not a restricted
  member, it is a member with no reason to open the app. And a permission every
  role must hold is a row in the matrix that can only ever be wrong: somebody
  would turn it off, and find out. So the key is gone rather than shipped
  switched on for everybody, and `POST /devices/:id/endpoints/:id/commands`
  takes any member's token — and any of their [API keys](#api-keys) given
  `control`, since a key that may read has not thereby been given the house.
- **The owner is never evaluated.** Every check answers `true` for the owner
  without reading a stored set, so a permission a later hub build adds is theirs
  automatically and no edit to any table can lock a home out of itself. That
  backstop is why `role.manage` can be handed to anybody with no escalation
  guard behind it.
- **The defaults reproduce exactly what this hub did before roles existed.**
  `Member` is, key for key, the routes that were open to any member; the keys
  missing from it are the ones that were owner-only. Updating a hub changes
  nothing at all until somebody edits the matrix.

**Ask `GET /me` rather than inferring anything from a role name.** A home that
has edited its own matrix, or invented a role, is one where "member" says
nothing about what this caller may do — and a button that can only 403 is worse
than no button.

## REST routes

| Method & path | Needs | Notes |
|---|---|---|
| `GET /hub` | — | `{hubId, name, version, build?, apiVersion, claimed, zigbee: {enabled, connected}, radio: {budget, mode, matter, canRunBoth}}`. `name` is the home's name — see [below](#the-hubs-name-is-the-homes-name). `build` is CI's stamp (`<version>-<sha>-<branch>`) and names the release directory on the machine — `version` alone reads the same before and after an update, so it can't answer "did my update land?". Absent on a hub built from source. `zigbee.connected` is Zigbee2MQTT's bridge reporting itself online, not merely that the broker is up, so an app can say "plug a coordinator in" instead of showing an empty section; `zigbee.problem` is [below](#why-zigbee-is-down-zigbeeproblem); `zigbee.permitJoin: {active, remainingSeconds}` is the live join window and is [below](#the-zigbee-join-window). `radio` is [further below](#radio-get-hub-and-put-settingsradio). `history: {bucketSeconds, retentionDays}` (300 and 7 today) is present only on a hub that records readings — its *absence* is how an older hub says it doesn't, see [below](#recorded-readings-get-devicesidhistory). `portraits: {model, maxPerDevice, budgetBytes}` is the same shape of answer for device portraits: present means this hub can draw them, and whether a *key* has been saved is a different question `GET /settings/ai` answers — see [below](#device-portraits). `matter: {bluetooth, bluetoothReason?, wifi, commissioning, settlingUntil?}` is present only while Matter is running and says what pairing this hub can actually do — and, in `settlingUntil`, whether it has finished finding the devices it already owns — see [below](#pairing-a-matter-accessory). `pairing: {signInCodes: true}` is presence-means-capability once more, and the one where reading it matters most: an app that does not find it **must not** ask for a sign-in code, because an older hub strips the unknown field and answers with an ordinary invite — see [below](#signing-in-again-post-invites-with-a-memberid). `wifiNetworks: {available, reason?}` is present on a hub that can be told about another Wi-Fi network before it is moved — `available: false` with `reason` `"no-networkmanager"` or `"not-installed"` when this machine cannot — see [below](#wi-fi-networks-settingswifi). `apiKeys: {grantable}` is present on a hub that takes [API keys](#api-keys), and lists the permissions a key may be given. `mqtt: {deviceAccounts: {available, reason?, max}}` is present on a hub that can give each device [its own broker account](#a-broker-account-for-each-device-mqttdevice-accounts) — `available: false` with `reason: "not-installed"` when this machine cannot — and an app that does not find `available: true` there hands a board the shared `gethome` account from `GET /settings/mqtt`, as before. `aiRuns: {before: true, maxLimit}` is present on a hub whose `GET /ai/runs` reads a page at a time (`before`, in the [route table](#rest-routes)) — an app that does not find it asks for one page and stops, because an older hub strips `before` and answers the newest page again. `roomPictures: {model, maxPerRoom, maxPhotos}` is present on a hub that [draws rooms](#room-pictures). `photos: {kinds: ["room","portrait","chat"], minFreeBytes, chatRetainDays}` is present on a hub that can [keep photos](#photos-the-hub-keeps) — an app that does not find it never sends `keepPhotos` and says what it always said: photos stay on the device that took them. `chat: {models: true, stop: true, retry: true, efforts: ["low","medium","high"], draws: ["panel"], images: {maxCount, maxBytes, mediaTypes}}` is present on a hub whose chat routes take a message's own `model`, `effort` and photos — an app that does not find it must offer none of the three, because an older hub strips them and answers 201; see [below](#what-a-chat-message-can-carry-model-effort-attachments). `chat.stop` says a running round can be [stopped part-way](#stopping-a-round-post-chatidstop) — an older hub answers that route 404, so an app that does not find it offers no stop — and `chat.retry` the same for [asking a failed round again](#asking-a-failed-round-again-post-chatidretry). `automations: {status: true, devices: true, problems: true, origin: true}` is present on a hub that says [whether each rule is working](#whether-a-rule-is-working) and [which devices it uses](#the-devices-a-rule-uses) — both ride on every rule such a hub sends, so the block is for a home with no rule yet to look for them on — and, with `problems`, that [marks the steps of a run that were a problem](#what-a-run-says), and, with `origin`, that every rule says [who added it and how](#where-a-rule-came-from). `cameras: {kinds, maxStreams, maxStreamsPerKey}` and `panels: {perDevice, kinds: {web: {maxBytes, maxFiles}}, home, versions, dataBytes, kit: {version, sha256}, agent}` are the same answer for [cameras](#cameras) and [panels](#panels): what this hub relays and how many at once (and how many of those one API key may open — newer than the rest of the block); and which kinds of panel it keeps, each with its own bounds, how many in each place and how many versions of one, the design kit it serves, and that it makes them itself in conversation. A hub without them has never heard of either, so an app offers neither; a client offers a kind of panel only where `panels.kinds` names it, and each of the later fields is presence again |
| `POST /pair` | — | claim / join, returns `{token, member}`; 401 on bad code, 429 after repeated failures; reuse `claimId` when retrying |
| `POST /hub/proof` | — | `{nonce, address, tokenId}` → `{hubId, proof}`: this hub proving it is itself **at the address the app dialled**, to an app holding one of its tokens, without the token being sent. `403 proof_refused` for an address that is not this hub's or a token it does not hold — one answer for both. For an app following a saved hub to a new address — see [below](#following-a-hub-to-a-new-address-post-hubproof) |
| `GET /home` · `PATCH /home` | floor · `home.rename` | `{id, name}`. `PATCH {name}` (trimmed, 1–80 chars) renames the hub *and* the home — they are one name, see [below](#the-hubs-name-is-the-homes-name) |
| `GET /rooms` · `POST /rooms` · `PATCH /rooms/:id` · `DELETE /rooms/:id` | floor · `home.structure` | `{id, name, zoneId, icon, accent, sortOrder}`. `POST` takes `{name, zoneId?, icon?, accent?, sortOrder?}` — the name is the only required field anywhere here — and `PATCH` takes the same set with every field optional; `zoneId: null` means "in no zone", and `icon: null` / `accent: null` mean "back to the look the app derives" — each different from leaving the field out. `icon`/`accent` are opaque app tokens (1–40 chars, see [below](#rooms-and-zones)). Names are trimmed before they are measured (1–80), an unknown `zoneId` is `404 unknown_zone`, and a new room goes to the *end* of the order. Deleting a room does not delete its devices — they are simply in no room. Every write broadcasts the [`structure` frame](#rooms-and-zones) |
| `GET /zones` · `POST /zones` · `PATCH /zones/:id` · `DELETE /zones/:id` | floor · `home.structure` | `{id, name, sortOrder}` — the optional layer above rooms, see [below](#rooms-and-zones). `POST {name, sortOrder?}`, `PATCH {name?, sortOrder?}`; a zone carries no look of its own, since nothing draws a zone as a thing. Deleting a zone keeps its rooms and leaves them in none |
| `GET /devices` | floor | full device list (wire shape below) |
| `PATCH /devices/:id` | `device.edit` / floor (a key: `control`) | `{name?, roomId?, favorite?, offlineExpected?}`. Name, room and `offlineExpected` describe the house and everybody sees the same ones; **`favorite` is the caller's own** and nobody else's — see [below](#favorites-are-per-member). `roomId: null` takes a device out of its room; an unknown one is `404 unknown_room`. `offlineExpected` is a boolean in and a moment back out — see [below](#a-device-that-is-meant-to-be-offline). The response is this caller's view of the device |
| `DELETE /devices/:id` | `device.remove` | take a device out of the home and unpair it → `204`, or `404`. It answers once the home has let go — the row, a `device.removed` line naming who asked, the `deviceRemoved` frame — and **before the radio has**: the device is held off the home until its radio lets it go, however long that takes — see [below](#taking-a-device-out-of-the-home-delete-devicesid) |
| `POST /devices/:id/endpoints/:endpointId/commands` | floor (a key: `control`) | body = canonical command; `202`. IR-remote intents (`irLearn`/`irSaveLearned`/`irSend`/`irDeleteCommand`/`irRenameCommand`) are resolved against the endpoint's stored code library (see [device-schema.md](device-schema.md)) |
| `GET /devices/:id/history?from=&to=&points=&series=` | floor | what this device's readings did over a window, already thinned to a drawable size — see [below](#recorded-readings-get-devicesidhistory). `from`/`to` are epoch ms and default to the last day; `from >= to` is `400 invalid_range`; an unknown device is `404` |
| `GET /devices/:id/portraits` | floor | the pictures this home has had drawn of a device, newest first: `{id, at, bytes, provider, model, fromPhoto, selected, drawnBy?, photo?}`. `photo: {id, bytes}` is the [kept photo](#photos-the-hub-keeps) it was drawn from, present only where the home keeps those. `drawnBy: {id, name}` is who had it drawn — `id` is null once that person has left the home and absent altogether on a portrait drawn before the hub recorded it, so an app draws no line rather than an empty one. Reading is the floor — a portrait is what the device *looks like*, so a guest whose dashboard could not draw it would be looking at a different home. See [below](#device-portraits) |
| `GET /portraits/:portraitId` | floor | the PNG itself — `image/png`, a strong `ETag` and `Cache-Control: immutable`, because a portrait's bytes never change (a new one gets a new id) |
| `POST /devices/:id/portraits` | `hub.ai` | draw one. `{photo?: base64, photoType?, keepPhoto?, keptPhotoId?}` — absent draws from the device's kind alone; `keepPhoto: true` keeps the photo with the portrait where the home keeps portrait photos, and `keptPhotoId` draws again from one this device's portraits already keep (`404 photo_not_found` for any other; a `photo` beside it is a 400). The answer carries `photosKept: {kept, reason?}` when either was sent — see [below](#photos-the-hub-keeps). Synchronous, and it holds the request for the minutes an image takes. `409 openai_not_configured` (its own code: portraits are OpenAI's job, and a hub can be configured for recognition and not for this), `409 portrait_busy`, `409 no_space`, `502 {error:"provider_failed", kind, detail}` carrying OpenAI's own sentence |
| `GET /room-pictures` · `GET /room-pictures/:id/day\|night` | floor | pictures of the home's rooms, newest first, and the room being drawn: `{pictures: [{id, roomId, at, orientation, width, height, hasNight, photoCount, markers, bytes, model, drawnBy?, selected?, keptPhotos?}], drawing: [{roomId}]}` — `keptPhotos` is how many of the photos it was drawn from the hub keeps, absent at none; `drawing` is `[]` while nothing is drawn, and absent only on a hub older than it — and one picture's PNG, immutable — see [below](#room-pictures) |
| `POST /room-pictures` · `POST /room-pictures/:id/locate` | `hub.ai` | draw a room from photos of it (`{roomId, orientation?, photos: [{data, type}], keepPhotos?, keptPhotoIds?}`, one to eight between the two), or read its devices off a picture again. `keepPhotos: true` keeps the new photos with the drawing where the home keeps room photos; `keptPhotoIds` draws again from photos this room already keeps (`404 photo_not_found` for any other). The answer carries `photosKept: {kept, reason?}` when either was sent — see [below](#photos-the-hub-keeps). `409 openai_not_configured`, `409 picture_busy`, `409 no_space`, `502 {error:"provider_failed", kind, detail}` |
| `PATCH /room-pictures/:id` · `DELETE /room-pictures/:id` | `home.structure` | where the devices stand on a picture (`{markers: [{deviceId, x, y}]}`, the whole list) and/or show this picture for its room (`{selected: true}`), or take the picture away |
| `PATCH /devices/:id/portraits` | `device.edit` | `{selected: id\|null}` — which one the home sees. `null` is a *state*: the procedural sphere, chosen over every picture there is |
| `DELETE /portraits/:portraitId` | `device.edit` | forget one, file and row — and the [kept photo](#photos-the-hub-keeps) it was drawn from, unless another portrait was drawn from it too |
| `GET /photos` | floor, member only | what the hub keeps: `{space?, minFreeBytes, paused, reason?, chatRetainDays, home: {room, portrait: {keep, count, bytes}}, mine: {chat: {keep, count, bytes, clearedAt?}}, drawings: {count, bytes}}` — see [below](#photos-the-hub-keeps) |
| `PUT /photos/home` | `hub.ai`, member only | `{room?, portrait?}` → the `GET /photos` answer: whether the home keeps the photos rooms and portraits are drawn from. **Strict** (`400` on a field it does not know); each change writes a `photos.keep` row |
| `PUT /photos/mine` | floor, member only | `{chat}` → the `GET /photos` answer: whether the hub keeps *your* chat photos. **Strict** |
| `DELETE /photos/home/:kind` | `hub.ai`, member only | `room` or `portrait`: delete every kept photo of that kind → `{deleted, …GET /photos}`, with a `photos.deleted` row. The drawings stay |
| `DELETE /photos/mine/chat` | floor, member only | delete your chat photos → `{deleted, clearedAt, …GET /photos}` |
| `GET /photos/:id` · `DELETE /photos/:id` | member only | one kept photo's bytes (its own `content-type`, a strong `ETag`, `Cache-Control: private, immutable`), or delete it from everything it was kept for. A chat photo answers its sender alone — anybody else gets `404`; a room or portrait photo needs `hub.ai` (`403`) |
| `GET /room-pictures/:id/photos` | `hub.ai`, member only | the kept photos one drawing was made from, oldest first: `{photos: [{id, kind, subjectId, at, bytes, mediaType, width?, height?, takenBy?}]}` |
| `PUT /devices/:id/panels/:panelId` · `PUT /panels/home/:panelId` | `device.edit` · never a key | make a [panel](#panels), or a new version of the one with that id. `{kind, title, files: [{path, dataBase64}], height?, note?, draft?, kit?, glance?, uses?, madeBy?, model?}` → `{panel, changed, version, problems}`. `changed: false` is an upload identical to what is there, which wrote and logged nothing; `problems` is what the hub found wrong with it, which never refuses it. `400 unsupported_panel_kind`, `400 invalid_panel` (with a sentence in `detail`, and in `message`), `409 too_many_panels`, `409 panels_full`, `507 storage_low` |
| `GET …/panels/:panelId` · `DELETE …/panels/:panelId` | floor · `device.edit` — never a key | on every place (`/devices/:id/panels`, `/panels/home`, `/panels/chat`): `{panel, versions, data}`, the versions newest first, each with its `state` (`live`, `draft`, `kept`), `kit`, `uses`, `note`, `at`, `by`, `madeBy` and `model`. `DELETE` answers `204`, or `404` |
| `POST …/:panelId/publish` · `DELETE …/:panelId/draft` · `POST …/:panelId/restore` | `device.edit` · never a key | show the draft to everybody; let it go (`204`); go back to `{version}`, as a new version. `404 no_such_version` for one that isn't kept |
| `PUT …/:panelId/data` | floor · never a key | `{data}` — a few kilobytes the panel remembers for everybody. The floor, because it is working a panel and not changing one |
| `GET …/:panelId/files/*` · `GET …/:panelId/versions/:version/files/*` | floor · never a key | one file of what is shown, or of one version, looked up in the stored manifest and never on disk; an empty path is `index.html`. A strong `ETag` (`304` on a match), `no-cache`, `nosniff`, and a CSP that allows no network |
| `GET /panels` · `GET /panels/glances` | floor · never a key | the home's own panels, `{panels}`; every panel's faces for a Home Screen, `{glances: [{place, id, title, version, sha256, uses?, glance}]}` |
| `POST /panels/chat/:panelId/keep` | `device.edit` · never a key | keep what a conversation showed: `{place, id?, title?}` → as `PUT` |
| `POST /panels/check` | floor · never a key | read a panel without keeping it: `{place, html?, glance?, title?, kit?, page?}` → `{problems, uses, glance, kit}`, and for a device `signals`: what it has to show and to set, `[{name, label, value?, unit?, words?, min?, max?, settable, recorded, endpoint?}]` — all there is to say when `html` is left out. `page: true` adds `page`, the document an app would be served, for a tool that shows the panel before it is kept |
| `GET /panels/kit/:version/:file` | floor · never a key | the design kit's `kit.js`, `kit.css`, `stage.html` or `catalog.json`, with a strong `ETag`. `404` for a version this hub doesn't have |
| `POST /panels/agent/chat` | `device.edit` and `hub.ai` · never a key | start a conversation with the agent that makes panels: `{message, place?, panelId?, model?, effort?, attachments?}` → `201 {sessionId, messages}`. `place` and `panelId` are what it is about. Its other six routes — `/chat/:id/messages`, `/stop`, `/retry`, `GET /chats`, `GET` and `DELETE /chat/:id` — are the automations agent's over again, refusals included |
| `GET /cameras/:deviceId/:endpointId/:streamId/snapshot` · `GET /cameras/:deviceId/:endpointId/:streamId/mjpeg` | `camera.view` | a still (`image/jpeg`) or the live picture (`multipart/x-mixed-replace`) of a stream the device announced, fetched by the hub — see [below](#cameras). `404 camera_not_found` for a stream that isn't announced or is the other kind, `409 camera_busy` (for an API key, also when it already has a stream open or only the last one is free), and `502` with the reason: `camera_unreachable`, `camera_unverified`, `camera_address_refused`, `camera_bad_response` |
| `POST /devices/:id/remap` | `hub.ai` | force-regenerate the AI mapping (Zigbee devices) → `{requested}`. **It answers as soon as the run is under way, never when it ends**: a run is minutes and this is an HTTP request, so what the agent then did arrives on the `ai` stream and in `GET /ai/runs`. `requested: false` means the radio has no published schema for that device right now — a device row can outlive its `bridge/devices` entry — which is a different answer from a run that failed. Being explicit, it also drops a `rejected` mapping and **ignores the backoff gate**, because it is how somebody retries after fixing a key or changing the model. The hub also remaps automatically when a device publishes unknown parameters — see [ai-adaptation.md](ai-adaptation.md). `409 ai_not_configured` with no credential, `409 ai_disabled` when the owner has switched device recognition off |
| `POST /matter/commission` | `device.add` | `{pairingCode, wifi?: {ssid, passphrase}}` → `202 {jobId, deadline}` (async). `wifi` is only for a hub that cannot read its own — see [below](#pairing-a-matter-accessory). `409 already_commissioning` when one is already running, `409 matter_disabled` when this hub has no Matter |
| `GET /matter/commission/:jobId` | floor | `{status: running\|done\|failed, step?, nodeId?, error?, failure?, startedAt, deadline}` — see [below](#pairing-a-matter-accessory) |
| `POST /matter/commission/:jobId/cancel` | `device.add` | stop looking → the job as it now stands. `404` for a job the hub has forgotten; a job that has already finished is answered, not refused |
| `GET /matter/discoverable?seconds=` | `device.add` | what the hub can hear **right now** → `{scannedMs, bluetooth, devices: [{discriminator, vendorId?, productId?, name?, transport, pairingHint?, pairingInstruction?}]}`. `seconds` is 2–15, default 6, and the request is held open for all of it. `409 already_commissioning` — see [below](#what-the-hub-can-hear-get-matterdiscoverable) |
| `POST /zigbee/permit-join` | `device.add` | `{seconds}`, 0–900 (0 = close the network) → `{permitJoin, seconds}` describing the **live** window, which is not always what was asked for. See [below](#the-zigbee-join-window) |
| `GET /members` · `PATCH /members/me` · `DELETE /members/me` · `DELETE /members/:id` | floor · floor (itself) · floor (itself) · `member.remove` | rows carry `isSelf`, `roleId` and `roleName`; `PATCH` takes `{name}` and renames **the caller**; `DELETE` on either route answers `204` and revokes that member's tokens and API keys; the owner cannot be removed, by anyone or by itself. The two `/members/me` routes are never an API key's. See [below](#which-member-you-are-isself-and-patch-membersme) |
| `GET /invites` · `POST /invites` | `member.invite` · see notes | `POST {roleId?}` → `201 {code, expiresAt, roleId, roleName, memberId: null, memberName: null}`. Omitting `roleId` mints a **Member** invite, which is what every invite this hub has ever made was. An **owner** invite is allowed and needs the caller to be one (`403 not_owner`). **`POST {memberId}` mints a sign-in code** for somebody already here — `roleId` beside it is `400 invalid_target`, an unknown one is `404 unknown_member`, and the answer carries `memberId`/`memberName` with `roleId: null`. Who may ask is asked of the body: your own (`memberId: "me"` is accepted) is the **floor**, somebody else's is `member.invite`, an **owner's** needs an owner. `GET` lists the live codes, each with `memberId` — null for an invite — and `memberName`. `POST` is never an API key's: a key does not mint credentials. See [below](#signing-in-again-post-invites-with-a-memberid) |
| `GET /activity?limit=&before=` | floor · `activity.read` | reverse-chronological, cursor = `before` id; rows carry `data` — see [below](#the-activity-log) |
| `GET /api-keys` | floor (your own) · `member.remove` (everybody's) | the caller's [API keys](#api-keys), or everybody's: `[{id, name, hint, memberId, memberName, isMine, state, control, permissions, effective, createdAt, expiresAt, lastUsedAt, lastUsedFrom, connections, lastRefusal?}]`. Your own are the floor, so somebody whose role has stopped letting them have keys can still find and revoke theirs |
| `POST /api-keys` | `hub.apikeys` | `{name, control?, permissions?, expiresInDays?}` → `201 {key, secret}`. The **only** time the secret exists anywhere but in the caller's hands. `expiresInDays` is 1–3650, or `null`/absent for never. **Strict body** — an unknown field is `400 invalid_body`. `400 {error:"not_grantable", permission}` for one no key may hold, `400 {error:"needs_control", permission:"automation.manage"}`, `403 {error:"forbidden", permission}` for one the caller does not hold, `409 {error:"too_many_keys", limit:25}` |
| `PATCH /api-keys/:id` | `hub.apikeys`, **your own key** | the same fields, every one optional → the key. `null` expiry is never, a number restarts the count from now. `403 not_your_key` for anybody else's, an owner's edit included; only what is being *added* is checked against the caller's role, so renaming a key whose grant has since gone inert is not refused for it |
| `DELETE /api-keys/:id` | floor (your own) · `member.remove` (anybody's) | revoke → `204`, and its event streams are closed with `4001`. An owner's key needs an owner (`403 not_owner`). None of the four `/api-keys` routes is ever an API key's |
| `GET /settings/ai` · `PUT /settings/ai` · `PATCH /settings/ai` · `DELETE /settings/ai` | `hub.ai` | The home's AI: two credentials, a model per job (recognition, the assistant, the automations agent, the panels agent), which provider recognises devices, and the switch. **PATCH is the write** — every field optional, absence means "leave this alone": `{enabled?, recordExchanges?, anthropicApiKey?, openaiApiKey?, anthropicModel?, openaiModel?, model?, mappingProvider?, assistantModel?, automationsModel?, panelsModel?, assistantEffort?, automationsEffort?, panelsEffort?, clear?}`. `model` is `anthropicModel` under the name this route has always used; a model id this hub has **retired** is still taken, and resolved to its successor when it is read — see [below](#the-ai-settings-answer); `assistantModel` / `automationsModel` / `panelsModel` name the vendor as well as the model, and `null` puts one back on the default; `assistantEffort` / `automationsEffort` / `panelsEffort` (`low`/`medium`/`high`, `null` for the default) are how hard that agent works on a typed round nobody chose an effort for, and any other word is a 400; `clear: "anthropic"\|"openai"` forgets one credential and leaves the other; `recordExchanges` starts or stops keeping what each round said, and is off unless asked; `mappingProvider` naming a provider with no key is `400 provider_not_configured`. Keys are told apart by prefix, so one pasted in the other's field is a 400 rather than a 401 an hour later, and a `sk-ant-oat…` subscription token is still refused. **PUT is unchanged** (`{apiKey, model?}`, an Anthropic key, required) for apps that have not moved. See [the answer's shape](#the-ai-settings-answer) |
| `GET /ai/runs?limit=&before=` | `hub.ai` | what the mapping agent did, newest first: `{id, at, kind, vendor, model, exposesHash, provider, modelId, effort, via, ok, costUsd, turns, durationMs, errorKind, errorMessage, steps, exchanges}`. A page is at most `aiRuns.maxLimit` (100) runs and the hub keeps more than that, so the log is read **a page at a time**: `before` is the id of the oldest run the caller holds and the page is the runs older than it, by time and then by id, so two runs written in the same millisecond are neither skipped nor repeated; a page shorter than `limit` is the end, and a `before` that names no run answers `[]`. **Ask `GET /hub` for `aiRuns.before` first** — an older hub strips the field and answers the newest page again. A summary, never a transcript — see [ai-adaptation.md](ai-adaptation.md). `exchanges` is how many **rounds** this run kept, `0` unless recording was on when it ran. `effort` (`low`/`medium`/`high`) and `via` (`voice`/`typed`) say what that turn ran at and how it was asked — both **null** on a row written before them and on a run the idea does not apply to: a portrait has no effort, a device recognition nobody asked for has no `via`, and the `voice` meter is a line rather than a generation, so it carries `via` and no effort |
| `GET /ai/runs/:id/exchanges` | `hub.ai` | what that run actually said, round by round, oldest first: `[{seq, at, durationMs, provider, modelId, status, ok, inputTokens, outputTokens, sent, received}]`. `sent`/`received` are `[{kind, label, text?, bytes?}]` — the round's **main data**, not its bodies; `bytes` is present only on a part that was cut, and is what it weighed whole. A run is a *loop*, so one recognition is several rounds and a failed one is followed by the next in the same list. Empty is the ordinary answer — recording is off unless the owner asked, and rounds age out after a week. See [ai-adaptation.md](ai-adaptation.md) |
| `GET /automations` | floor | every rule in the home, plus `unreadable` — rules a **newer** build wrote that this one cannot parse. They are kept and not run; listing them is what stops a rule silently vanishing after `install.sh` rolls a build back. Each carries `summary` (a whole sentence — the contract) beside `document` (the structure — the convenience), the `activity.message` rule applied to rules, [`outline`](automations.md#a-rule-as-a-storyboard) — the same rule as a **storyboard** so an app can *draw* it rather than print it — `icon` — the mark somebody chose, or `null` for the one the app derives — `roomId`, [the one room the rule is about](#which-room-a-rule-is-in) or `null` for a rule about the whole house, [`devices`](#the-devices-a-rule-uses) — the ids of the devices it reads and the devices it works — [`status`](#whether-a-rule-is-working), whether it is working, and [`origin`](#where-a-rule-came-from) — who added it and how it reached the hub, or `null` |
| `GET /automations/:id` · `GET /automations/:id/runs` | floor | one rule, and why it fired — [in the home's own words](#what-a-run-says): `cause` and each step's `summary` are sentences to show as they are, with the exact terms beside them in `causeDetail` and `detail`. The trace names the commands a guard **refused** as well as the ones it sent: "nothing happened" and "the hub declined to switch that relay for the fortieth time this hour" look identical from outside |
| `GET /automations/capabilities` | floor | what a rule can be made of, **generated from the live zod schema**. Render this rather than shipping a copy — the `GET /permissions` rule applied to a vocabulary that will keep growing |
| `GET /automations/templates` | floor | the shipped presets, with the inputs each needs |
| `POST /automations/:id/run` | floor (a key: `control`) | press a button automation → `202`. **The floor, deliberately**: pressing "I'm leaving" switches lights, and working the home is what being a member means. `409 automation_disabled`, `409 not_pressable` for a rule that watches the home and has nothing to press |
| `PUT /automations/:id/active` | floor (a key: `control`) | `{active}` — switch a *mode* on or off. Also the floor, and a different thing from `enabled` below: turning a mode on is working the home, enabling a rule is editing it. `409 not_a_toggle` |
| `POST /automations` | `automation.manage` | the document as the body → `201`, **always switched off**, with `warnings`. `422 {error:"invalid_automation", issues}` for a shape the schema refuses, `422 {…, problems, warnings}` for one it accepts and the home cannot use — a threshold on a continuously-varying reading with no `for` or `hysteresis` is the commonest |
| `PATCH /automations/:id` | `automation.manage` | `{document?, enabled?, name?, icon?}`. Switching it back on clears whatever the circuit breaker wrote. **`name` and `icon` are what a rule is called and how it is drawn**, and they are here rather than only inside `document` because a rename is a different act from an edit: the apps hold the `summary`, so asking a phone to send a whole rule back to fix a typo would mean every app carrying a second copy of the DSL. A rename is written into `document.name` as well as the column — they are one fact stored twice, and an edit made in conversation afterwards would otherwise put the old name back. It costs no version (ten are kept per rule to walk back out of a bad afternoon, and the behaviour is untouched) and it *is* written to the activity log, where a restyle is not — the rooms rule. `icon` is an opaque app token, `null` for "the app derives one" |
| `DELETE /automations/:id` | `automation.manage` | forget it, and its versions and traces with it |
| `GET /automations/:id/versions` · `POST /automations/:id/revert` | `automation.manage` | what it used to say, and going back to it. `{versionId}` |
| `POST /automations/dry-run` | `automation.manage` | check a document without saving: `{problems, warnings, shape, summary, outline}` — the same pair every rule carries, so a preview draws exactly what the saved rule would |
| `POST /automations/templates/:key` | `automation.manage` | install a preset. A template may install **more than one** rule — "light on movement" is genuinely two — so this answers with a list |
| `POST /automations/chat` | `automation.manage` **+** `hub.ai` · never a key | start a conversation: `{message, automationId?, model?, effort?, attachments?}` → `201 {sessionId, messages}` — the last three are [below](#what-a-chat-message-can-carry-model-effort-attachments), and `message` may be empty when `attachments` is not. **An acknowledgement, not an outcome**: `messages` is the person's own row and nothing else, and it answers the moment the hub takes the message — a turn is a provider loop with a three-minute watchdog and no client waits that long. What the agent says arrives on the opt-in `automations` stream, and its `turn` frame is what says the transcript is ready to re-read. Two refusals, both `409 {error, detail}` because they lead to two different screens: `ai_not_configured` (no key) and `automation_needs_anthropic` (a key the hub holds and cannot use — a Claude subscription token, with no OpenAI key beside it; the code is kept because both apps branch on it, but it no longer means "only OpenAI's", since either vendor now runs either agent). **Device recognition's switch is not asked** — an older hub answered `ai_disabled` here too, which is why both apps still read that code. `detail` is a sentence, so an app that has never met one of these codes still shows something true. The route names `automation.manage` in a refusal; the second key is checked in the handler and refused in the same `{error, permission}` shape — **before** anything is taken (a build before this one sent the 403 and then started the conversation anyway). A third `409`, `model_unavailable`, is a `model` this home cannot run, and a fourth, `photos_busy`, is a message whose photos would take the hub past what it can hold at once — both refused before anything is taken |
| `POST /automations/chat/:id/messages` | `automation.manage` **+** `hub.ai` · never a key | `{message, model?, effort?, attachments?}` → the same acknowledgement shape, and the same rule: it returns when the message is taken, never when the turn ends. Turns are chained per conversation, so a second message sent while one is running is queued rather than run beside it. A typed reply to a question is treated as the *answer* to it, since only the conversation knows whether a tool call is outstanding. **`410 conversation_ended`** only when there is nothing left to read — a session that never existed, or one past the fortnight transcripts are kept for. A hub that has merely *forgotten how to continue* (a restart, or the two-hour idle sweep) rebuilds the model's memory from the stored transcript and carries on under the same session id, because that state is the ordinary one and refusing it made the whole conversations list read-only. A conversation that has to be rebuilt can be refused the way starting one can — the same `409`s, never a 500. **`410` also answers a conversation that is not yours**: reading is shared home-wide, continuing is the owner's — `mine` on the list says which before anybody types |
| `POST /automations/chat/:id/stop` | `automation.manage` **+** `hub.ai` · never a key | stop the round the conversation is running, part-way → `200 {stopped}` at once: `true` when a round was told to stop, `false` when none was running (one that finished a moment earlier, or a conversation the hub holds no memory of). The round winds down on the socket like any other — what had reached the page kept as the answer, then a `note` row with `data.stopped: true` — and only that round: a message sent behind it still runs. `409 not_your_conversation` for somebody else's. See [below](#stopping-a-round-post-chatidstop) |
| `POST /automations/chat/:id/retry` | `automation.manage` **+** `hub.ai` · never a key | ask the person's last message again after the round it started failed: `{model, effort?, attachments?}` → `202 {sessionId, retrying: true}`, on the model named — usually the other vendor's, which the failure's note offers. No second message is written. `409 nothing_to_retry` when the conversation has moved on from the failure or it is already being answered, `409 not_your_conversation`, `409 model_unavailable`, `410 conversation_ended`. See [below](#asking-a-failed-round-again-post-chatidretry) |
| `GET /automations/chats` | `automation.manage` **+** `hub.ai` · never a key | every conversation this home has had, newest first: `[{sessionId, startedAt, updatedAt, messageCount, title, live, spend?, mine, handedFrom?}]`. `title` is **the conversation's name**: a few words the hub had the cheapest model of the conversation's own vendor write from what the person said first, a moment after the first message (see [below](#a-conversations-name-the-chattitle-frame)) — and until it has one, or where none could be had, the **first thing the person said**, as it always was, never the agent's opening line, which is about the home rather than about what was asked; a conversation that opened with a photo and no words is `Photo` (or `2 photos`) until words come — and `live` is whether it can still be *continued*, which is a different question from whether it can be read. `spend` is `{usd, provider, modelId, model}`: what it cost and what answered, with `model` the label to draw and `modelId` the id as recorded. It is **absent rather than zero** when the hub cannot say — `ai_runs` keeps the last 250 runs of every kind and a transcript a fortnight, so a readable conversation can outlive its own spend row, and `$0.00` about one that plainly cost something is a claim. **`mine`** is whether the caller had the conversation — the first thing said in it was theirs — because every member's are listed and only the owner can carry one on; an app that wants a person's own list shows `mine !== false` (absent on an older hub). **`handedFrom`** is the *assistant* conversation that handed this one over, read back from its `handoff` row (the newest, when there were several) — absent for a chat somebody started themselves |
| `GET /automations/chat/:id` | `automation.manage` **+** `hub.ai` · never a key | `{sessionId, live, answering, spend?, handedFrom?, messages}` — the transcript, oldest first, with the same `spend` block the list carries so a chat opened from a link says what it cost without the list having been read. `live: false` is history. **`answering`** is whether a round is running or waiting behind one — from the moment a message is taken until its `turn` frame has gone out — for an app whose socket was down when that frame went: `false` means every round has ended and the rows say how, `true` that the rest is still to come on the socket. It is read before the rows and a round stops counting only once its rows are written, so the two never disagree; always present, so its absence is a hub older than it rather than an idle one (see [below](#a-socket-that-missed-a-round-answering)). A message is `{id, at, role, text, data?}` with `role` an **open** vocabulary (`user`/`agent`/`question`/`preview`/`note`); see [`docs/automations.md`](automations.md) for what `data` carries per row. **One turn can write several `preview` rows** — a reply that delivers two rules is one `agent` line followed by a card each, in submission order, so draw a card per row rather than assuming one per turn; a turn that reached the conversation's cost limit with rules already accepted still writes their cards, with a `note` after them saying so. The **first** row a round writes also carries `data.steps` — `[{text, kind, detail?, done?}]`, what the agent did to produce it: the same three fields the `step` frame streams, and `done: true` on a step whose change to the home took (a device worked, a scene pressed, a job handed over), which only the stored copy carries — so a conversation read back next week shows the working and not only the answer — and **`data.tookMs`**, the whole milliseconds from the round beginning to that row — and, where the round ended in words of its own, **`data.workedMs`**: the milliseconds from the round beginning to the first of those words, the first `delta` after the last thing the round did (narration a round wrote before going back to work does not count, a hand-over does not move it). `tookMs` therefore also counts the reply arriving word by word, while `workedMs` is the wait before there was anything to read; the first such `delta` frame's `at` is the very instant `workedMs` counts to, and that frame carries the number itself as `chat.workedMs` — the frames alone cannot say it, since a round's first frame goes out after its clock starts (seconds later on a conversation's first message, on a small board). Absent on a round that ended in a question, a card or a note alone (the note of a failure, a refusal, the cost limit or the rounds running out included, whatever had streamed before the round broke off), and on rows written before it existed. The person's own row carries `data` only when their message asked for something besides its words or was spoken: `{model?, effort?, attachments?: [{type: "image", mediaType, ref?, width?, height?, bytes}], wordless?, via?}`, only the keys the request named — **never a photo's bytes** — and, on the row the conversation was named from, **`chatTitle`**, the name the list answers with. `via: "voice"` marks a message spoken to the assistant: it names no model and no effort, exactly as a typed one following the home's does, so a client reading the newest typed message for the thinking word a conversation was left on steps past it. **A photo sent with no words stores a caption as `text`** — `Photo`, `2 photos`, the list's own words — with `data.wordless: true`: an app that predates photos draws a person's row from `text` alone, and shows that rather than an empty bubble; an app that draws the photos leaves the caption off when `wordless` is set |
| `DELETE /automations/chat/:id` | `automation.manage` **+** `hub.ai` · never a key | end it and write down what it spent |
| `POST /assistant/chat` | `hub.ai` · never a key | start a conversation with the **assistant** — the agent behind the app's assistant button: `{message, model?, effort?, attachments?}` → `201 {sessionId, messages}`. Same acknowledgement shape and same rule as the automations chat above, and the same `409` refusals, `model_unavailable` and `photos_busy` included. Guarded by `hub.ai` **alone**: asking what the kitchen is doing and switching a lamp on is the floor, and the key is asked because a conversation spends the home's money. Handing a job to another agent is where `automation.manage` is asked, and it is asked *inside the tool* — so a member whose role cannot do it gets a sentence the model reads out rather than a route that 403s |
| `POST /assistant/chat/:id/messages` | `hub.ai` · never a key | `{message, model?, effort?, attachments?}` → the same acknowledgement. `410 conversation_ended` only when there is nothing left to read — or when the conversation is somebody else's |
| `POST /assistant/chat/:id/stop` | `hub.ai` · never a key | the same, for the assistant. A job it has already handed to another agent goes on — that is the other agent's conversation now, with its own stop |
| `POST /assistant/chat/:id/retry` | `hub.ai` · never a key | the same retry, for the assistant |
| `GET /assistant/chats` | `hub.ai` · never a key | the assistant's own conversations, newest first, in the same shape `GET /automations/chats` answers (`mine` included; `handedFrom` never — nothing hands a conversation to the assistant). The two lists are **disjoint**: rows carry a `surface`, and a row written before that column existed is an automations row |
| `GET /assistant/chat/:id` | `hub.ai` · never a key | `{sessionId, live, answering, spend?, messages}`, the same shape as an automations transcript — `answering` included — with one more `role`: **`handoff`**, a job handed to another agent. Its `data` is `{agent, title, brief, sessionId, status, automationIds}` — `sessionId` is the *other* agent's conversation, which is where the live trail, its questions and the rules it wrote are read from; `status` is `working`/`asked`/`delivered`/`failed` and is an **open** string; `automationIds` fills as that agent saves rules. Nothing about the other conversation is copied into this one |
| `DELETE /assistant/chat/:id` | `hub.ai` · never a key | end it and write down what it spent |
| `POST /assistant/voice/session` | `hub.ai` · never a key | open a live **voice** session: `{sdp, sessionId?}` → `201 {answerSdp, audioRate, sessionId}`. `sdp` is the client's own **WebRTC offer** and is required, because that is the only transport a phone can hold: Live authenticates a WebSocket with the *project API key* and has no ephemeral client secret anywhere in the family, so the hub does the offer/answer exchange with the home's key and the client is handed **no credential at all** — a stronger containment than the expiring secret this route was first built around. The hub builds the whole session — model, voice, instructions, history, delegation mode — and never sends it to the app, so a prompt change or a configuration key this API grows next month reaches the microphone with no app release. `delegation.type` is **`client`**, which is the architecture in one field: the voice asks *this hub* for help rather than a model OpenAI hosts, so the home keeps its own agent, its own tools, its own transcript and whichever provider it picked. No `audio.format` is sent — WebRTC negotiates its own and refuses the field — and `audioRate` is the rate the app's graph is pointed at. `sessionId` is the assistant conversation to write into — **sent back** when the app already has one, since stopping and restarting the microphone on a page is one conversation rather than two, and minted fresh when it is absent; when it is sent, that conversation's last few exchanges are seeded into `session.input`, so pressing the microphone on a page you have been typing on continues one conversation. It grants nothing new — a home's transcripts are shared by design. When it is sent, that conversation's history is bounded in **characters as well as messages** — `session.input` is capped at 8,192 tokens as well as at 128 messages, and a transcript row holds up to 4,000 characters, so a count alone had a long conversation refused outright on every attempt. A `sessionId` belonging to **somebody else** in the home is `409 not_your_conversation`: reading a home's transcripts is shared by design and writing into one is not. Refuses `409 openai_not_configured` — a code of its own, and a real one: GPT-Live is OpenAI's and there is no substitute, so a home whose assistant answers perfectly well on Anthropic still cannot *speak* without an OpenAI key. `502 voice_unavailable` when OpenAI itself refuses — a different screen from a `409`, which is something in this home's settings — with the reason in the words a failed chat round uses for it in `detail` (*The voice couldn't start: this home's OpenAI account is out of credit.*; OpenAI's own sentence only for a refusal the hub does not recognise) and, additively, `failure: {provider, kind, transient?}` — the chat note's `failure` less the model, `kind` an open string (`billing`, `usage_limit`, `auth_failed`, `rate_limited`, `overloaded`, `network`, `failed`) and `transient` present where asking again may work. **The hub then attaches its own sideband** to the same session (`wss://api.openai.com/v1/live/sessions/{id}/attach`, the home's key again) and that is where the delegation loop lives: client delegation says "I need help" and nothing else, so somebody has to assemble the request from the transcript and answer it — doing that on the phone added two LAN legs to the one thing on this surface measured in how fast a lamp goes off. The sideband owns three facts outright, on the API's own rule that two connections onto one session need one owner per action: **delegations** (the phone answers none), **the transcript** (`askAloud` writes the person's row and the answer, so a spoken exchange leaves exactly what a typed one does) and **what it cost** (`session.usage.updated` / `session.closed`, the seconds OpenAI will bill). Audio is deliberately not one of them: media stays on the phone's WebRTC connection. `POST /assistant/voice/said` and `POST /assistant/voice/ended` are **gone** with it — the phone wrote the transcript and measured the seconds with a stopwatch only because the hub was not in the session at all |
| `GET /settings/timezone` · `PUT /settings/timezone` | floor · `automation.manage` | what "at ten in the evening" means. The system's zone seeds it and the database owns it; `400 unknown_timezone` for one `Intl` cannot use, refused here rather than taking every schedule down on every tick |
| `GET /device-mappings` | `hub.ai` | the mapping library: one entry per device model, `{adapter, exposesHash, vendor, model, status, source, problems, endpoints, deviceIds, createdAt, updatedAt}` |
| `GET /device-mappings/:exposesHash` | `hub.ai` | the download — an envelope naming the device, see [below](#the-device-mapping-library) |
| `PUT /device-mappings/:exposesHash` | `hub.ai` | the upload. Accepts the envelope or a bare descriptor. `422 {error:"invalid_mapping", problems, issues?}` when the hub can't use it — and it is **kept**, so `…/repair` can work from it |
| `DELETE /device-mappings/:exposesHash` | `hub.ai` | forget it; devices of that model fall back to their static mapping, and **nothing is asked of the agent** — a delete that re-consulted the library would miss the row it had just removed and start a fresh paid run inside the request, so Forget cost a replacement for the mapping being forgotten. The next genuine trigger asks |
| `POST /device-mappings/:exposesHash/repair` | `hub.ai` | hand a rejected descriptor to the agent with the complaints. `409 ai_not_configured` / `409 ai_disabled` / `409 nothing_to_repair`, `422 no_device` |
| `PUT /settings/radio` | `hub.radio` | `{mode: "auto"\|"zigbee"\|"matter"\|"both"}` → `{budget, mode, matter, canRunBoth, modes, applying: true}`. Records a *request*; see below. It also hands back the hub's two automatic retries when `mode` is `"both"`. `both` is accepted on **any** board — `budget` is advice, not a ceiling — and is refused with 400 by a hub too old for it, which is why `radio.modes` exists |
| `GET /settings/mqtt` | `hub.mqtt` | the broker's credentials: `{requiresPassword, host, port, baseTopic, accounts[]}`. Each account is `{id, username, password, recommended, title, summary, publish[], subscribe[]}`. `hub.mqtt.admin` **adds** the hub's own full-access account; without it only the limited one is returned. See [below](#the-mqtt-broker-asks-for-a-password) |
| `GET /mqtt/device-accounts` | `device.add` · never a key | the devices that hold a broker account of their own: `{available, reason?, max, pending?, accounts: [{deviceId, username, projectKey, topics[], createdAt, createdBy, device}]}`. `pending` is `true` while the broker is still behind this list. **No password ever comes back** — the hub keeps only the broker's hash of each. See [below](#a-broker-account-for-each-device-mqttdevice-accounts) |
| `POST /mqtt/device-accounts` | `device.add` · never a key | `{deviceId, projectKey?}` — give one device its own account on the broker, confined to its own topics. `201 {account, password, host, port, state: "applied"}`, the password **once**; `202` with `state: "pending"` if the machine has not applied it yet. Asking again for the same `deviceId` replaces the password. `403 forbidden {permission: "device.remove", reason}` for somebody else's: `reason` is `device_held` (another member gave that device its account, or it is in the home already) or `project_held` (accounts another member made carry that `projectKey`). `400` for an id or key that is not letters, digits, `_` and `-` (1–64), a key that is only `-`, or a body with a field this hub does not know; `409 mqtt_device_accounts_unavailable`, `409 device_id_reserved`, `409 too_many_device_accounts {limit}`, `502 mqtt_account_not_applied {detail?}` |
| `DELETE /mqtt/device-accounts/:deviceId` | `device.remove` · never a key | take a device's account away without removing the device. `204` once the broker has dropped it, `202 {state: "pending"}` if the machine has not got to it yet, `404 not_found`. **Deleting the device does this by itself** |
| `GET /settings/wifi` | `hub.wifi` | the Wi-Fi networks this hub knows: `{available, reason?, networks: [{id, ssid, connected}], updatedAt?, bands?, maxNetworks, pending, lastChange?}`. `bands` is what the hub's radio can join (`"2.4"`, `"5"`, `"6"`). **No password ever comes back** — the hub never has one to return. See [below](#wi-fi-networks-settingswifi) |
| `POST /settings/wifi/networks` | `hub.wifi` | `{ssid, passphrase, hidden?}` — tell the hub about a network to join when it is somewhere that network reaches. Nothing changes now. Answers with the outcome: `200 {…settings, change}` once the machine has applied it, `202` with `change.state: "pending"` if it has not got to it yet. `400` with a sentence in `detail` for a name or password Wi-Fi does not allow — including **no password**, which is refused. `409 wifi_network_exists`, `409 wifi_network_limit` (16), `409 wifi_change_pending`, `409 wifi_unsupported {reason}`, `409 wifi_change_failed {detail}` |
| `DELETE /settings/wifi/networks/:id` | `hub.wifi` | forget a network. **`409 wifi_network_connected` for the one the hub is on now** — never offered behind a confirmation, because it would take the hub off its only network. `404 not_found`, and the same `409`s as above |
| `GET /me` | floor | `{id, name, role: {id, key, name}, permissions, isOwner}` — who this token belongs to and what it may do. Through an [API key](#api-keys), `permissions` is what *the key* may do and `apiKey: {id, name, control, permissions, state, expiresAt}` says it is one; `role` and `isOwner` stay facts about the member. See [below](#roles-and-permissions-in-full) |
| `GET /permissions` | floor | the catalog: `{key, group, title, summary}` per permission. The hub owns the wording |
| `GET /roles` | floor | `[{id, key, name, builtin, permissions, memberCount, sortOrder}]` |
| `POST /roles` · `PATCH /roles/:id` · `DELETE /roles/:id` | `role.manage` | `POST {name, permissions?}` → 201. `PATCH {name?, permissions?}`. `409 role_is_owner`, `409 role_is_builtin`, `409 role_in_use` |
| `PATCH /members/:id` | `role.manage` | `{roleId}` — put somebody in a different role, the owner's included. Granting or revoking that one needs the caller to be an owner (`403 not_owner`); the last owner cannot be moved out of it (`409 cannot_change_owner`). `404 unknown_role` |
| `GET /system/update` | floor | what is installed, whether anything newer exists, how a run is going, and whether the hub updates itself (`automatic`) — see [below](#updating-the-hub). `?refresh=1` asks GitHub again, behind a one-minute floor. **Reading is the floor on purpose**: somebody who may not press the button still has to see why the home went quiet for two minutes |
| `POST /system/update` | `hub.update` | ask the hub to update itself → `202 {id, state:"queued"}`. `409 update_unsupported` on a machine with no update plumbing, `409 update_in_progress` while one is running |
| `PUT /system/update/automatic` | `hub.update` | `{enabled}` → `{automatic}`: let the hub update itself at an hour its home is quiet, or stop it — see [automatic updates](#automatic-updates). The body is **strict** (`400` on a field it does not know). `409 update_unsupported` switching it on where the machine has no update plumbing; switching it off is always allowed |
| `GET /system/update/log?tail=` | floor | the tail of what the installer printed: `{lines, total, truncated}`. Default 200 lines, max 2000 |

### Roles and permissions in full

#### The eighteen permissions

`GET /permissions` is the authority and carries a `title` and a `summary` for
each. **Render those rather than shipping copy of your own** — it is the
`activity.message` rule applied to a vocabulary that will grow, so an app a
version behind still draws a complete, truthful matrix instead of a row labelled
with a key nobody can read. What an app *does* hard-code is the handful of keys
it gates its own screens on.

| key | group |
|---|---|
| `device.edit` | Devices |
| `device.add` | Devices |
| `device.remove` | Devices |
| `camera.view` | Devices |
| `home.structure` | Home |
| `home.rename` | Home |
| `activity.read` | Home |
| `automation.manage` | Home |
| `member.invite` | People |
| `member.remove` | People |
| `role.manage` | People |
| `hub.radio` | Hub |
| `hub.update` | Hub |
| `hub.wifi` | Hub |
| `hub.ai` | Hub |
| `hub.mqtt` | Hub |
| `hub.mqtt.admin` | Hub |
| `hub.apikeys` | Hub |

#### What the three built-in roles start with

|  | Owner | Member | Guest |
|---|:--:|:--:|:--:|
| `device.edit` | ✓ | ✓ | |
| `device.add` | ✓ | ✓ | |
| `camera.view` | ✓ | ✓ | |
| `home.structure` | ✓ | ✓ | |
| `activity.read` | ✓ | ✓ | |
| `automation.manage` | ✓ | ✓ | |
| `hub.radio` | ✓ | ✓ | |
| `hub.update` | ✓ | ✓ | |
| `hub.wifi` | ✓ | ✓ | |
| `hub.ai` | ✓ | ✓ | |
| `hub.apikeys` | ✓ | ✓ | |
| `home.rename` · `device.remove` · `member.invite` · `member.remove` · `role.manage` | ✓ | | |
| `hub.mqtt` · `hub.mqtt.admin` | ✓ | | |

**Member is the old behaviour written down, with four deliberate exceptions.**
Those keys are, key for key, the routes that used to be open to any member; the
five on the row below them are the ones that used to be owner-only. A hub that
updates into this changes nothing about what anybody can do — the migration
backfills every existing member into Owner or Member accordingly, and only an
explicit edit moves anything after that.

`hub.update` is the one that looks like an exception and is not.
`POST /system/update` was owner-only for about a day, and what settled it was
who the owner *is*: Studio claims a hub as *the Mac*, so the owner is a laptop
in a drawer and every phone joins by invite (Owner is handed over by an owner,
which nobody had done) —
owner-only did not mean "an update needs care", it meant the phone in somebody's
hand could never update their own home. It was open to every member by the time
roles landed, so Member holding it takes nothing from anybody, and Guest is a
role that did not exist. Being a key rather than either extreme is what lets a
home that *does* want it kept from the spare room say so.

`hub.ai` is the second exception, and it moved on the same argument. It guards
the AI keys, device recognition's switch, the mapping library and *drawing a device
portrait* — all of which spend the home's money, which is a real reason for care
and not a reason for owner-only: the person standing in front of the kettle is
the one who wants a picture of it, and on a hub Studio claimed as the Mac that
person is never the owner. Guest is where the line falls. Unlike `hub.update`
this is a genuine change to what a member may do, so it travels with a migration
that grants it to hubs that already exist — `ensureBuiltins()` inserts with
`ON CONFLICT DO NOTHING` and would never reach a `member` row that is already
there.

`hub.wifi` is the third, on the `hub.update` argument again: the person carrying
the hub to its new home is rarely the Mac that claimed it. It passes the three
tests a default has to. **Bounded** — adding a network changes nothing until the
hub is somewhere its current network has gone, and at home the home network
still wins. **Destroys nothing that cannot be typed in again** — the one removal
that would cost a trip to the Pi, the network it is connected through, is
refused outright. **Named** — both changes write a `hub.wifi` row. Reading the
list needs the key too rather than the floor, because the list is where the hub
has been — and so does reading a device's network in `offlineElsewhere`, which
narrows to `{}` without it rather than refusing. `0017` grants it to hubs that already exist, as `0006` did for
`hub.ai`.

`hub.apikeys` is the fourth, on the same reading of who lives in a home: the
person who wants a lamp on a script, or an agent writing them a bridge, is the
one standing in the house. It passes the three tests the way `hub.update` does.
**Bounded** — a key carries its member's own authority narrowed and never more,
so it adds a way in for what that person could already do. **Destroys
nothing** — revoking one ends it on the next request and hangs up its streams,
unlike a broker password. **Named** — making, changing and revoking a key each
write a row, and what a key does is written as its member through it. Taking it
from a role pauses every key that role's people hold, which is what makes it
safe to grant: the switch that hands it out also stops it. `0018` grants it to
hubs that already exist.

**The two MQTT keys are neither exception, and they are the one place the
"bounded cost" test comes out the other way.** They are newer than the rest of
this table — the broker took anonymous connections when it was written — and
they are owner-only because **a broker password is a secret that leaves the
building.** Every other permission is a request the hub carries out and can stop
carrying out, so removing a member ends it within the second; nothing can
un-tell somebody a password, and taking one back means minting another and
revisiting every board in the house that had it. That is a front-door key rather
than a spending decision, which is why the argument that moved `hub.update` and
`hub.ai` does not reach it. A home that wants it otherwise grants `hub.mqtt` in
the matrix — the safe half, since the account it reveals cannot switch anything
on — and leaves `hub.mqtt.admin` where it is.

**Giving one device its own broker account is `device.add`, not either of
those**, and that is the same test coming out the ordinary way. The account
[`POST /mqtt/device-accounts`](#a-broker-account-for-each-device-mqttdevice-accounts)
makes is bounded — it reaches that device's own topics and nothing else. It
destroys nothing, and unlike the shared password it *can* be taken back:
deleting the device ends it, the connection it was holding included. And it is
named — the request writes a row saying who gave which device an account. So it
is what adding a device already means, for a device that arrives over MQTT
rather than over a radio; Guest is where the line falls, as it does for pairing.
Taking an account away on its own is `device.remove`, and so is **giving one to
somebody else's device or project**: a device another member gave an account,
a device already in the home, or a project key on accounts another member
made. A new password takes the old account away from the board that held it,
and the new one reaches that device's topics — its state, its commands and the
discovery document whose withdrawal takes it out of the home — so without this
`device.add` would quietly mean "may take over any device on the broker". Your
own device and your own project need `device.add` alone, again and again.

**`camera.view` is newer than every key above it, and Member holds it from the
start.** Watching the porch is what living in a home with a camera on its porch
means — the person at the door is looking at a phone, not at a laptop in a
drawer — so the argument that moved `hub.update` reaches it before it was ever
anybody's alone. It is a key at all, rather than the floor, because a camera
shows *people*: a home with somebody staying decides whether they see the
hallway. Nothing it guards existed before it, so updating takes nothing from
anybody; it still needs the `member` row to hold it, so it travels with a
migration (`0021`), the way `hub.ai` did.

**An [API key](#api-keys) may be given `camera.view` too, and only on
purpose.** Software that watches a camera for the home — somebody at the door,
a parcel left on the step — is a fair thing to want, and without the grant it
would have to be handed a member's own token, with everything else in it. What
the grant gives is wide, and worth saying in so many words wherever a key is
made: **every camera in the home, at any hour, and the hub keeps no record of
each look** — no activity row, for a key as for a person. A still is a fresh
request each time, paced by the key's rate limit. A live stream holds one of
the few the hub relays at once, so a key may open one at a time and never the
last one free, while joining a stream that is already open costs nothing — see
[Cameras](#cameras). Software should prefer a still on a schedule. A key is
still its member narrowed: a role without `camera.view` cannot hand it to a
key, taking it from a role takes it from every key that role's people made,
and a hub rolled back to a build from before this drops it from the key rather
than keeping it.

**Guest is somebody staying in the house** — and a role with **no keys at all**,
which is its honest shape rather than an oversight. They work the lights and keep
their own favorites because both are the *floor*; what they do not get is
everything above that line — they change no names, open no network, watch no
camera, and read only their own line in the activity log.

#### The owner is a special case on purpose

The owner's stored permission list is **for display only and is never read**.
Every check answers `true` for the owner without consulting it, which buys three
things worth keeping:

- a permission a later hub build adds is the owner's automatically, with no
  migration and nothing to forget;
- no edit to any table can lock a home out of itself, so editing the matrix is
  never the thing that takes a home away from the people in it;
- and one refusal follows: `PATCH /roles/:id` and `DELETE /roles/:id` answer
  `409 role_is_owner`, because nothing reads that row — a control that moved a
  number on a screen and nothing in the world would be worse than no control.

#### Owner is a role somebody holds, and a home always keeps one

The role itself is **ordinary**: it can be invited into (`POST /invites` with
its `roleId`), assigned (`PATCH /members/:id`) and taken away again. Several
people can hold it at once, and each of them is answered `true` without a stored
set being read.

Two rules replace what used to be a flat refusal on all of it.

**Only an owner may grant the owner's role, or take it back.** `role.manage` is
what edits the matrix and a home can hand it to a role it invented — so if that
permission alone could promote, it would quietly come to mean "can make myself
owner" and every other permission would be a formality. That check is what keeps
`role.manage` safe to delegate. Refused with **`403 not_owner`**, deliberately
*not* `owner_only`: both gethome apps read that word as "this hub predates roles,
update it", and would send somebody to fix a hub that is working perfectly.

**A home always keeps at least one owner.** Moving the last one out of the role
is `409 cannot_change_owner`; removing them, or their leaving, is
`409 cannot_remove_owner`. Both codes are the ones that already existed, narrowed
to the case that still matters — an app a version behind then shows its old
sentence, which is still roughly true, rather than nothing at all. The reason is
narrower than it used to be and is the whole of it: granting the role is
owner-only, so a home with no owner has nobody left who could give it one.

#### Roles a home invents

`POST /roles` mints one with a key of its own. Built-in roles cannot be deleted
(`409 role_is_builtin`) and **no role can be deleted while somebody holds it**
(`409 role_in_use`): `members.role_id` carries no `ON DELETE` action — SQLite
cannot attach one to a column added by `ALTER TABLE` — so that refusal *is* the
referential integrity, and quietly moving somebody to another role as a side
effect of a delete is not a behaviour worth having. Move them first, then
delete.

**An outstanding invite is not somebody holding it, and it goes with the role.**
`invites.role_id` is the same kind of column with the same missing action, so a
code minted into a role that is then deleted has to be dealt with here. The two
alternatives are both worse: clearing the column would let that code admit its
holder as a plain **Member** — an escalation nobody asked for, and the exact
silent reassignment the paragraph above refuses — while refusing the delete
would be a dead end, since no route revokes an invite, so the home would be told
`role_in_use` about a role nobody wears and could only wait out the expiry. An
invite's whole content is "join as this"; with the role gone it means nothing,
it lives fifteen minutes, and minting another is one tap. A client should
re-read `GET /invites` after deleting a role.

#### Learning what you may do

Three ways in, and they answer the same question:

- `GET /me` — `{id, name, role: {id, key, name}, permissions, isOwner}`. Asked
  through an [API key](#api-keys), `permissions` is what the key may do and
  `apiKey` is present.
- The WebSocket `hello` frame carries `permissions`, so a client knows in its
  first frame and never paints a control it is about to lose.
- The `access` frame — [below](#what-you-may-do-access) — arrives behind `hello`
  and again whenever it changes.

`POST /pair` and `PATCH /members/me` both answer with the member shape plus
`permissions`, so a client that has just joined needs no second request.

**A client that sees no `permissions` field is talking to a hub older than this,
and must fall back to the old rules — never to "nothing allowed".** Absence is
not a refusal, the same rule `radio.budget`, `zigbee.problem`, `isSelf` and
`recognition` all follow.

### The hub's name is the home's name

One hub hosts exactly one home and a home cannot move between hubs, so there is
**one name**, stored once, and `GET /hub`, `GET /home` and the WebSocket
`hello` frame all answer the same string.

There used to be two. `GET /hub` answered `HUB_NAME` from
`/etc/gethome/hub.env` — written once by the installer and never edited by
anyone — while `GET /home` answered a database row the apps could rename. So a
hub whose owner had called it "Summer House" in the app still advertised
itself as "gethome hub" over mDNS, still said "gethome hub" in gethome studio,
and two hubs on one Mac were two rows with the same name. The second name was
never a second fact, only a second place for the first one to be wrong.

- **`HUB_NAME` seeds; the database owns.** The environment variable names a hub
  that has no name yet — a first boot. After that it is inert: editing
  `hub.env` and restarting changes nothing, and `PATCH /home` is the only way
  to rename a hub.
- **A rename needs no restart and no root.** It reaches `GET /hub` (public, so
  an app that has not been claimed still sees it), the WebSocket hello, and the
  mDNS advertisement — which is re-published under the new name, by rewriting
  avahi's service file or by re-creating the `ciao` service.
- **The name is public.** `GET /hub` is unauthenticated and the name is the
  mDNS service instance name, so it is visible to anything on the LAN. That is
  the point — it is how a person with two hubs tells them apart before they can
  sign in to either — but it is worth knowing when choosing one.
- **The id is not the name.** `hubId` comes from `<data>/hub-secret.json` on
  the machine's own disk; devices, tokens and saved hubs are keyed by it, and
  renaming touches none of them.

### Why Zigbee is down (`zigbee.problem`)

`connected: false` is a fact with several very different causes, and the cause
used to live only in a log on the hub's own machine — where the person who needs
it, looking at an app somewhere else, cannot reach it. So the hub reads
Zigbee2MQTT's log itself (same service account, no privileges, no SSH) and puts
the answer in the API.

Present only while Zigbee is enabled, not connected, **and** the hub recognised
the failure. Absent otherwise — including for a hub older than the field — so
treat its presence as the signal and never its absence.

```json
"problem": {
  "kind": "firmware-too-old",
  "summary": "The Zigbee coordinator is working, but its firmware is too old for Zigbee2MQTT. …",
  "detail": "error: z2m: Error: Adapter EZSP protocol version (8) is not supported by Host [13-19]."
}
```

| `kind` | Means |
|---|---|
| `firmware-too-old` | The radio answered and refused: its EZSP version predates what Zigbee2MQTT supports. A **new SONOFF ZBDongle-E ships this way**, so this is the common one — flashing it once fixes it. |
| `adapter-unidentified` | Zigbee2MQTT could not work out what kind of coordinator it is. Usually a stick on a plain USB-serial chip with no name of its own. |
| `port-missing` | Zigbee2MQTT could not inspect the USB port (`udevadm` unavailable to the service). |
| `onboarding-pending` | Zigbee2MQTT is waiting on its own browser setup page. `install.sh` turns that off, so this means something reset it. |
| `radio-unreachable` | It reached for the radio and got nothing, with no more specific cause found. |

Branch on `kind` to offer a fix; show `summary` when the kind is unfamiliar — it
is a complete sentence written by the hub, so an app that has never heard of a
new kind still says something true. `detail` is the deciding line from the log,
for a disclosure.

An unrecognised log yields **no** `problem` at all. A wrong diagnosis is worse
than `connected: false`, which the caller already has.

### The MQTT broker asks for a password

The hub's broker used to take anonymous connections from anywhere on the home
network. That was a hole the size of the product: everything a member may do
over this API is behind a token and a role, while anybody on the Wi-Fi could
open a broker connection and publish `zigbee2mqtt/<device>/set` to work every
light and lock in the house — or `bridge/request/permit_join` to open the
Zigbee network — with no credential at all.

`install.sh` now writes two accounts and an ACL. **The apps do not need either
of them to show MQTT traffic**: the `mqtt` WebSocket stream is served by the
hub over the same token everything else uses, so nothing about the apps
changed. These credentials exist for hardware *you* connect. The stream is
`hub.mqtt`'s as well — see [Opt-in streams](#opt-in-streams) — since it
carries more of the broker than the account below may read.

| | `gethome` (`id: "integrations"`) | `gethome-hub` (`id: "hub"`) |
|---|---|---|
| Who uses it | anything you wire in yourself | hubd and Zigbee2MQTT |
| Publish | `gethome/#` | everything |
| Subscribe | `gethome/#`, `zigbee2mqtt/+`, and `bridge/state`, `bridge/event`, `bridge/devices` | everything |
| Permission to see it | `hub.mqtt` | `hub.mqtt` **and** `hub.mqtt.admin` |

`recommended: true` marks the first one, and an app should lead with it. It can
watch what the home reports without being able to drive it, so a devboard built
against it cannot take the home over if it is lost, resold, or reached by
somebody else. `zigbee2mqtt/bridge/info` is deliberately not readable by it —
that topic carries Zigbee2MQTT's own configuration, and nothing here depends on
upstream redacting the network key from it.

`host` is the address the request arrived on, because the hub reaches its own
broker over loopback and an ESP32 cannot follow it there — a Pi with Wi-Fi and
Ethernet has two addresses and no way to rank them, while the one the app just
used reaches the machine by construction. `MQTT_PUBLIC_HOST` overrides it.

`requiresPassword: false` is a hub whose installer predates all of this. It is
the only way an app can tell "there are no credentials because none exist" from
"you were not given any" — absence would read as the second.

**Reading this writes to the activity log** (`hub.mqtt`), which no other `GET`
here does. That is the point rather than an oversight, and it is what makes
`hub.mqtt` safe to delegate in the matrix: a password cannot be revoked the way
a token can, so the home should be able to see afterwards who was handed one.
Rotating is `gethome-hubctl mqtt --rotate` on the machine itself — root work,
like the radio and the update, and the only real answer to "somebody who had
the password has left".

### A broker account for each device (`/mqtt/device-accounts`)

The `gethome` account above is one password for everything somebody wires in,
and it may write anywhere under `gethome/`. That is right for a bench and
wrong for a house full of boards: every one of them could publish another
device's state, discovery document or commands, and a board that was switched
off while it was deleted came back when it was switched on, because the
password it held still worked.

So a hub can give **each device an account of its own**. The account is named
for the device — the username is the device's id on the
[MQTT convention](mqtt-integrations.md), the one in its topics — and it reaches
that device's topics and nothing else:

| | a device's own account |
|---|---|
| Username | the device's id, e.g. `desk-light-x7k2q9` |
| Publish and subscribe | `gethome/device/<id>/#` and `gethome/discovery/<id>/#` |
| With `projectKey` | also `gethome/project/<key>/#` — that one project's [own topics](mqtt-integrations.md#a-projects-own-topics-gethomeprojectkey), and no other project's |
| Never | another device's topics, the rest of `gethome/`, anything under `zigbee2mqtt/` — reading included |
| Ends | when the device is deleted, or `DELETE /mqtt/device-accounts/:deviceId` |

It is in the shape an [API key](#api-keys) has. **The password is in the answer
to the `POST` and nowhere afterwards** — the hub keeps the broker's own hash of
it, so an app hands it straight to the board and a board that loses it is set
up again. **Asking again for the same device replaces it**: the old password
stops working and the broker drops whatever was still connected with it.
**Deleting the device ends the account** — `DELETE /devices/:id`, or a device
that withdraws its own discovery document — and the broker hangs up on the
board if it is connected, about two seconds after the home lets go of it so
that a board listening to its own config topic hears *why* first. A board that
was switched off at the time finds its password refused when it comes back.

```http
POST /api/v1/mqtt/device-accounts
{"deviceId": "desk-light-x7k2q9", "projectKey": "9f3a11c2"}

201
{
  "account": {
    "deviceId": "desk-light-x7k2q9",
    "username": "desk-light-x7k2q9",
    "projectKey": "9f3a11c2",
    "topics": [
      "gethome/device/desk-light-x7k2q9/#",
      "gethome/discovery/desk-light-x7k2q9/#",
      "gethome/project/9f3a11c2/#"
    ],
    "createdAt": "2026-11-14T08:00:00.000Z",
    "createdBy": "Anna",
    "device": null
  },
  "password": "5f0c…32 hex characters",
  "host": "192.168.1.20",
  "port": 1883,
  "state": "applied"
}
```

- **`deviceId`** is chosen by whoever sets the device up, before the device has
  ever spoken — 1–64 letters, digits, `_` and `-`. The account can exist before
  the device does: `device` is `null` until something announces itself under
  that id, and `{id, name}` of the device in the home after. Neither of the
  broker's own two names can be a device (`409 device_id_reserved`).
- **`projectKey`** is optional, the same alphabet except a lone `-` (which is
  how the hub's own list says "no project"), and names the one
  `gethome/project/<key>/…` branch this device's account may use. Without it
  the account has no project topics at all. The hub does not know what a
  project is; it records the key it was given and the broker enforces it.
- **`host` and `port`** are where to point the device, worked out as
  `GET /settings/mqtt` works them out — so an app that may add devices needs
  nothing from that route, and no `hub.mqtt`, to set one up.
- **`state`** is `applied` once the broker has read the new account, which is
  the ordinary answer and takes well under a second. `pending` (with `202`)
  means the machine had not got to it within the wait: the account is recorded
  and on its way, and the password is still handed over, because it exists
  nowhere else. The broker refuses that password until the change lands, so
  wait before handing it to something that tries once: `GET
  /mqtt/device-accounts` answers `pending: true` for as long as the broker is
  behind the list — after a `202` here, or in the two seconds a removal waits
  before its reload — and `false` once every account on it works. The field is
  there only where `available` is `true`.
- **Somebody else's needs `device.remove`.** Setting up again a device you
  gave an account, or another part of a project you made accounts for, needs
  nothing beyond `device.add`. A device another member gave its account (or
  whose member has left), a device already in the home that holds none, and a
  `projectKey` on accounts another member made answer
  `403 {"error": "forbidden", "permission": "device.remove", "reason": "device_held"}`
  — or `"project_held"` — to a caller without it, the guard's own refusal with
  a `reason` beside it. Nothing is written. An owner, and anybody whose role
  holds `device.remove`, is never refused this way.
- **The body is strict**, as `/api-keys` bodies are: a field this hub does not
  know is a `400`, never an account broader than the caller meant.
- **`502 mqtt_account_not_applied`** is the machine refusing the change — its
  sentence is in `detail` — and nothing is kept: no row, no account, and a
  device that already had one keeps the one it had.

**Ask `GET /hub` for `mqtt.deviceAccounts.available` first.** A hub from before
this answers these routes `404`, and one whose installer could not set them up
— a broker that asks for no password, or an installer older than the hub build
— answers `available: false` there and `409 mqtt_device_accounts_unavailable`
here. Either way an app gives the board the shared `gethome` account, which
every hub with a password still has and which works exactly as it did.

**The shared account is unchanged, and so is what it can do.** Boards set up
before this hold it, and hand-wired devices are still told to use it. That is
worth being exact about: a device's own account confines *that device* — it
does not protect its topics from somebody holding the shared password, which
still writes all of `gethome/`. The way to close that is to give every device
its own account and then rotate the shared one (`gethome-hubctl mqtt --rotate`),
which no longer strands a device that holds an account of its own.

**How it reaches the broker.** The password file and the ACL belong to the
broker's own account and only root writes them, and the hub's account cannot
touch either. So the hub writes its whole list of
accounts — a name, a project key and a hash each, never a password — into
`<data>/mqtt-accounts/`, `gethome-mqtt-accounts.path` notices, and
`deploy/mqtt-accounts.sh` rebuilds the two files and has mosquitto read them
again; mosquitto re-checks every connected client as it does, which is what
ends a deleted device's connection. `<data>/mqtt-accounts/enabled`, written by
the installer beside the unit, is the capability. Every device's own topics are
two static lines in the ACL (`pattern readwrite gethome/device/%u/#` and the
same for `discovery`), where `%u` is the name a client signed in with; only a
project's line is written per device. **A device must therefore sign in under
a client id with no `+` or `#` in it** — mosquitto refuses those the pattern
lines outright. Using the device's id as its client id, as the convention's
own examples do, is always safe.

At most 250 devices hold an account (`max` in the list and on `GET /hub`).
Making one and taking one away each write an activity row
(`device.mqtt-account`), and so does replacing one **somebody else** made —
the device's account changed hands. Replacing one you made yourself does not:
the home was already told who gave that device its account, and a program
redeployed ten times would otherwise be ten lines. An account that goes with
its device is covered by that device's own `device.removed`. The row is
filed under the device once the device is in the home (`deviceId`, and
`data.deviceName`), and carries `data.mqttDeviceId`, `data.action`
(`add`, `replace`, `revoke`) and `data.projectKey` when one was given — and
deliberately **no `data.memberName`**: the sentence says who, and an app that
titles a row by that field would say it twice.

### Pairing a Matter accessory

**An accessory that has never been on a network cannot be found on one.** A
Wi-Fi Matter plug out of its box — or one somebody has just held the button on
to reset — advertises over Bluetooth LE and nowhere else, because it has no
network to advertise on yet. Its QR payload says so: the
`discoveryCapabilities` bitmap carries BLE and not `onIpNetwork`. A manual
pairing code carries no such field at all, and the hub treats that as *"the
code did not say"* — looking everywhere it can rather than guessing one place.

`GET /hub` carries a `matter` block whenever Matter is running, and an app
should read it before offering the flow:

| Field | Meaning |
|---|---|
| `bluetooth` | whether a factory-new accessory can be found at all |
| `bluetoothReason` | why not: `starting`, `off`, `unsupported-platform`, `not-installed`, `no-adapter`. Each has a different fix, which is why it is not one boolean. **`starting` is not a fault** — the API listens before the adapters do, so for about thirty seconds after every restart the hub has not decided yet; it used to answer `off` there, which means *nobody asked for it* and sends somebody to turn on a radio that is already coming up. **`no-adapter`** is the radio itself: missing, blocked or switched off. It can change while the hub runs, in both directions, and a `hubStatus` frame says so |
| `wifi` | whether the hub already has a Wi-Fi password to hand the accessory |
| `settlingUntil` | epoch ms until which Matter is still **finding the devices it already owns** — absent once settled. See [below](#a-matter-device-is-not-offline-because-the-hub-has-just-started-looking) |
| `commissioning` | a pairing is running right now, so a second `POST` would be `409` |

**`wifi: false` is what the request's `wifi` field is for.** Taking an accessory
on over Bluetooth means giving it a network — step 11 of the commissioning flow
is `AddOrUpdateWiFiNetwork` — and the hub cannot read the system's own
credentials: the PSK lives in a root-owned NetworkManager profile and the point
of the hub's service account is that it cannot read one. A root dispatcher
writes `/etc/gethome/wifi.env` for it on every association; where that has not
happened (an Ethernet hub, a machine with no NetworkManager, a hub installed
before this existed) the app should ask for the password and send it. It is
never logged and never stored — it goes into the commissioning conversation and
is forgotten with the job. **`false` also covers a hub on a network only 5 GHz
can see**, which almost no Wi-Fi accessory can join: the hub does not hand that
one over, so an app that asks should ask for a network on 2.4 GHz.

#### What the hub can hear (`GET /matter/discoverable`)

**Bluetooth range is the one part of pairing nobody can see**, and
`failure.kind: "not-found"` is the same sentence for *"too far from the hub"*
and *"never went into pairing mode"* — two problems with completely different
fixes. An app that cannot tell them apart sends half the people who meet it to
do the wrong thing, after three minutes of waiting to find out.

So the hub can be asked directly, and it is worth asking **before** the code is
committed rather than after the pairing fails:

```json
{ "scannedMs": 6000, "bluetooth": true,
  "devices": [ { "discriminator": 1938, "vendorId": 5130, "productId": 540,
                 "transport": "ble" } ] }
```

`transport` is `ble` or `ip`, and the difference is the accessory's own
situation rather than a detail of the scan: **`ble` means it has no network
yet** (factory-new, or just reset), `ip` means it is already on the LAN and
waiting to be taken on by a second admin. One entry per accessory, and a device
answering on both is reported as `ble`, because that is the half that says what
it still needs.

Two things an app can do with this that it could not do before:

- **Say whether pairing can work, before asking for a code.** "The hub can hear
  an accessory nearby" / "The hub can't hear anything — bring the accessory
  closer to the hub, or plug it in beside the hub to set it up." A Wi-Fi
  accessory only needs Bluetooth range *while it is being paired*; afterwards
  it lives on Wi-Fi and works anywhere in the house, so "set it up next to the
  hub and then move it" is a real answer rather than a fudge.
- **Match a scanned code to what is actually there.** The QR's discriminator
  and one of these are the same number when they are the same accessory — so an
  app can confirm *this* is the device in somebody's hand, or say that the hub
  can hear a different one.

`pairingHint` and `pairingInstruction` are the accessory's own answer to "how
do I put this into pairing mode" (core spec § 5.4.2.4, Table 71), passed
through rather than interpreted: it is the manufacturer talking, and an app
rendering their sentence is right more often than a hub inventing one from the
bitmap.

**It is refused while a pairing is running** (`409 already_commissioning`), and
that is not tidiness. The two would contend for one Bluetooth controller, and a
starved scan does not fail — it reports an empty list. Measured on a Raspberry
Pi Zero 2 W: a second scanner running beside the hub's own took fifteen seconds
of neighbourhood advertisements from **231 down to 2**. An empty list is the
wrong answer in the one direction that matters, because somebody acts on it by
concluding their accessory is broken.

The request is held open for `seconds` and drives a radio, which is why it is
`device.add` rather than the floor: it is the same act as adding a device, one
step earlier, and not something anything should poll.

#### Watching a job

Progress arrives two ways and they cannot disagree, because one function moves
the job and emits the frame: the WebSocket `commissioning` frame, and
`GET /matter/commission/:jobId` for a client that missed one.

`status` is `running`, `done` or `failed` — deliberately unchanged, since a
fourth value is one an existing client would drop on the floor. What grew sits
beside it:

- **`step`** is `looking` or `pairing`, on a running job. It is the difference
  between *"hold the accessory's button until the light blinks"* and *"leave it
  alone now"*, which is the only advice worth giving during the two minutes
  this takes — a screen that says "working…" through both is a screen somebody
  unplugs the accessory in the middle of. It moves on a real signal (a
  candidate reaching the controller's peer set), never on a timer.
- **`failure`** is `{kind, summary, detail?}` on a failed one. `summary` is a
  whole sentence, safe to show as-is for a `kind` an app has never met;
  `detail` is what matter.js actually said, for a disclosure.
- **`deadline`** is when the hub gives up (epoch ms), so a screen counts down
  rather than inventing a patience of its own. Discovery is bounded at three
  minutes — the Matter spec's own minimum commissioning window — and the job at
  four and a half.

| `failure.kind` | What happened |
|---|---|
| `not-found` | nothing answered anywhere the hub could look. Nearly always: the accessory was not in pairing mode |
| `needs-bluetooth` | the code says Bluetooth and this hub has none. **Refused before searching** |
| `needs-wifi` | the accessory has no network and the hub has no password to give it. Refused before searching; ask for one and retry |
| `cannot-join-wifi` | it was given a network and could not join it — a network only 5 GHz reaches, a wrong password, a router out of its reach. **Offer the same Wi-Fi sheet as for `needs-wifi`** and retry with the network somebody picks; `detail` carries matter.js's words, including its hint when the accessory's own scan did not find the network |
| `bad-code` | not a Matter setup code, or its checksum is wrong. Refused before searching |
| `wrong-code` | it answered and would not accept that passcode |
| `already-paired` | still commissioned elsewhere, or out of fabric slots |
| `cancelled` | somebody pressed Cancel |
| `failed` | anything else, carrying matter.js's own words in `detail` |

The three refusals marked *before searching* are the point: in each case the
answer cannot change while somebody waits for it, so three minutes of a spinner
ending in the same word is strictly worse than the word now.

**A cancelled job is `failed` with `kind: "cancelled"`.** That is not laziness —
it is what lets a client that has never heard of cancelling show its ordinary
refusal rather than nothing at all. A client that knows the kind should go
quietly back to its viewfinder instead of drawing a red card for a thing the
person just chose.

`POST /matter/commission/:jobId/cancel` needs the same permission as starting
one, because the hub pairs **one accessory at a time**: a member who could not
call off somebody else's abandoned job could not pair anything either until it
timed out.

### Radio (`GET /hub` and `PUT /settings/radio`)

A board with 1 GB of memory or less is set up for one radio at a time, so what a
hub can talk to is not the same on every machine and an app that assumes
otherwise shows sections that can never fill. **Ask this block; never infer it
from a board name.** The threshold is `MemTotal` against 1024 MB, so a 1 GB Pi 4
and a Pi 3 answer `budget: "one"` exactly as a Zero 2 W does — an app that tells
somebody "a Pi 4 runs both" is wrong for every 1 GB Pi 4 there is. The `radio`
block on `GET /hub` says which situation this hub is in:

| Field | Meaning |
|---|---|
| `budget` | `"both"` or `"one"` — the *board's*, measured at install time. Not a preference and not settable. **Advice, not a ceiling** — see [below](#running-both-radios-on-a-board-measured-for-one) |
| `mode` | `"auto"` (default), `"zigbee"`, `"matter"` or `"both"` — the choice somebody in the home has made, when one has been made |
| `matter` | whether the Matter adapter is **live right now** |
| `canRunBoth` | `budget === "both"`, restated so an app can hide the switch without parsing the enum. It says the board was *measured* for both, never that `both` may not be asked for |
| `modes` | every mode this build understands. Feature detection, never a version number: an app that does not find `"both"` here is talking to a hub too old to run both radios and must not offer it |
| `standDown` | `{at, reason, detail?, count, acknowledged, suspended, willRetry}` — present once this hub has ever handed a radio back by itself. See [below](#running-both-radios-on-a-board-measured-for-one) |
| `pressure` | `{since, detail, willStandDown}` — the board running short of memory **right now**, on any hardware. Live, so it clears on its own |
| `applying` | a switch asked for a moment ago is still landing — see [below](#a-radio-switch-in-flight-radioapplying) |
| `applyingSince` | epoch ms of the request, present only while `applying`, so a screen draws a bar rather than a spinner |
| `applyingWindowMs` | how long the hub is prepared to claim it (150 s), so no app has to invent the number |

`zigbee.coordinator` is the other half of that question and answers the one an
app actually has to draw. `connected: false` used to be two completely
different homes wearing one word:

| Value | What it means | What an app should say |
|---|---|---|
| `"unknown"` | no coordinator has ever been recorded on this machine | *no stick* |
| `"absent"` | one was recorded and its device node is gone right now | *no stick* — it is unplugged, or being reflashed |
| `"present"` | one is plugged in this second | **never** *no stick*. Either Zigbee is starting, or something has stood it down — usually Matter having the board |

The hub cannot see USB itself; `gethome-zigbee-detect` records what it found in
`/etc/gethome/zigbee.env` and this reads it back. Without it, switching a
one-radio Pi to Matter made the app say *"Zigbee · no stick"* about a
coordinator the owner could see from where they were standing.

`auto` follows the hardware **in one direction**: a coordinator takes the board
within seconds of being plugged in, and Matter takes it on a board where no
coordinator has ever been set up. Unplugging a coordinator changes *nothing* —
Zigbee2MQTT stops, the board stays where it was, and switching to Matter is left
to a person. Pulling a stick out is ambiguous (finished with Zigbee, or two
minutes into flashing it?) and the wrong guess restarts the hub under somebody
who is mid-repair. The full matrix, and why Matter never gives way to a
coordinator that isn't there, is in
[zigbee.md](zigbee.md#zigbee-or-matter-on-a-small-board).

So an app looking at `zigbee.connected: false` on a `budget: "one"` hub with
`matter: false` is looking at a board waiting for its coordinator to come back —
offer the Matter switch, don't assume it.

**`PUT` records a request and returns immediately — its response is not state.**
Applying a mode is root work (rewriting `/etc/gethome/hub.env`, stopping or
starting Zigbee2MQTT, restarting the hub), and the hub deliberately cannot do
any of it: it writes one word to a file it owns, a `.path` unit wakes
`gethome-zigbee-detect`, and that applies it. So `matter` in the PUT response is
still the *old* live value, `applying: true` says the switch is in flight, and
the hub will be briefly unreachable while it restarts. Re-read `GET /hub` a few
seconds later rather than trusting the response; a `mode` that is already in
force restarts nothing at all.

The switch is cheap to change your mind about: the coordinator's device path and
Zigbee2MQTT's paired-device list both survive, so devices on the radio that lost
the board come back when it is handed back. They read as offline meanwhile.

#### Running both radios on a board measured for one

**`standDown` is a small board's fact, and `suspended` says whether it is still
one.** The record outlives the board it was written for — an SD card moved into
a bigger Pi carries `<data>/` with it — so `suspended` and `willRetry` are false
whenever `budget` is `both`, however the record reads: there `auto` already runs
both radios, and an app drawing "went back to one radio" over a hub running two
is the reason the gate exists. The record itself stays (`at`, `reason`, `count`
are still true), so a client that wants to say *this happened once* still can.

`budget` is a **measurement, not a ceiling**, and the distinction is the whole
of this section. It is measured against a *full* home — the operating system,
the hub with Matter loaded, and a Zigbee2MQTT holding a hundred devices' state
— and a home with four devices is nowhere near it. Refusing `both` on a 512 MB
board therefore took Matter away from somebody to prevent a problem they did
not have, so the refusal is gone: **`PUT /settings/radio` accepts `"both"` on
any board.** What `budget: "one"` now means is *recommended one at a time*, and
it is the fact an app warns from.

**What an app owes the person at that switch is one specific sentence**, and it
is the one most easily dropped: *what changes this is your Zigbee network
growing*. Everything else about the offer is reassuring and true — it works now,
the hub watches itself, nothing is unpaired if it stands down — and an app that
says only those has described a setting somebody will meet again in a year with
twenty devices bought on the strength of it. Say what moves the margin, and name
the board that never has the question as **2 GB or more** rather than as a
model.

What makes that safe is that the hub watches itself. While the mode is `both`
**and both radios are actually up**, it samples the kernel's own counters every
30 seconds — the cgroup's `memory.events` `high` (how often systemd's
`MemoryHigh` throttled it), its `oom_kill`, and `MemAvailable` — and if the
board is in trouble across most of a five-minute window it writes `auto` back
and lets `gethome-zigbee-detect` hand a radio over. Throttling rather than
deaths is the point: `memory.high` holds a cgroup at its limit for a long time
before anything is killed, so acting on it means nothing is lost.

Three deliberate silences. Nothing is sampled for the **first two minutes**
after a start — the peak *is* the start (a cold boot reached 170 MB of a 200 MB
ceiling loading `@matter/main`, and a BLE scan afterwards moved the peak by
zero), so sampling through it would stand a radio down on every boot. A counter
read once votes on nothing, because these are totals since boot. And a kernel
that answers none of them — no memory controller, or not Linux — abstains
rather than being guessed at.

**The watch runs on every board; only a small one is acted on.** Two live
radios is the condition, whatever route the board took to them — a hub whose
`GETHOME_RADIO` was edited by hand runs two on `auto`, and so does one in the
seconds between a stand-down writing the mode and the detector applying it. On
a board measured for **both**, a reading that would stand a radio down on a
Zero 2 W instead only *reports*: there is no second radio to hand back, the
board is supposed to run them, and taking one off a 4 GB board would be the hub
making a working home smaller to fix a problem that is somewhere else.

**gethome studio's services go before a radio.** Where the hub's machine also
runs gethome studio's services, a board whose free memory is
almost gone in three of the last ten checks — the warning level, on any board,
with one radio live or two — stops them first, and the starvation it counted
starts again: a radio is handed back only if six of the next ten checks are
still short without them. Throttling and an out-of-memory kill still go
straight to a radio. Throttling is the hub's own cgroup at its own
`MemoryHigh`, which stopping somebody else's service does not change; and each
of these units carries `OOMScoreAdjust=800` against Zigbee2MQTT's 500 and the
hub's -500, so a kill counted in either is one the kernel made with no service
left to take first, or Zigbee2MQTT's own `MemoryMax`. See
[gethome studio's services](#gethome-studios-services-on-the-hubs-machine-studioservices).

That report is `radio.pressure`, and it is present on any hardware:

| Field | Meaning |
|---|---|
| `since` | epoch ms the board first looked like this |
| `detail` | one sentence naming what was measured |
| `willStandDown` | whether the hub is about to do something about it — *something is about to happen* against *somebody should look at this* |

It is **live**, not a record: it clears on its own when the board recovers, so
an app that was warning stops. The threshold to say it is lower than the
threshold to act (three of ten checks against six), which is also the only
warning a small board gets *before* anything happens to it — about ninety
seconds in which somebody watching their phone can make the choice themselves.

When a radio is actually handed back, `radio.standDown` appears and stays:

| Field | Meaning |
|---|---|
| `at` | epoch ms it happened |
| `reason` | `"memory-pressure"` (throttled or starved — caught **before** anything died) or `"out-of-memory"` (something was killed; the backstop, not the mechanism) |
| `detail` | one sentence naming what was measured, e.g. *the hub was held at its memory limit in 7 of the last 10 checks* |
| `count` | how many times this hub has ever had to do it |
| `acknowledged` | whether somebody has set a radio deliberately since |
| `suspended` | the owner asked for both and the hub is not running them — the choice is **parked, not cancelled** |
| `willRetry` | the hub will try both again by itself |

`count` and `acknowledged` have different lifetimes on purpose. The **notice**
is over the moment somebody chooses a radio — any radio, `both` included, since
choosing one means having seen where the hub left them — which is why
`PUT /settings/radio` is what sets `acknowledged`. The **count** outlives every
acknowledgement, because one stand-down on the afternoon somebody paired eight
bulbs is a board having a bad minute and a fourth is the board answering the
question: an app about to offer this switch again should be able to say so.

It also writes one activity row, `hub.radio-stood-down`, with **no**
`memberId` — nobody did this — carrying `reason`, `detail` and `count` in
`data`. That row is what somebody reads on Thursday wondering why half the
house went quiet on Tuesday.

`auto` rather than a named radio is what gets written back, and that is not a
choice about which radio wins so much as a refusal to invent a second rule for
it: `auto` already means *follow the hardware* — a coordinator somebody went
out and bought takes the board, and Matter takes it where there is none.

#### Getting the radio back

**The hub cannot tell whether both would fit now, and does not pretend to.**
Once a radio has been handed back, the board is no longer running the
configuration that failed — the pressure is gone *because* the second radio is
gone — so no reading it can take answers the question. There is no such number,
and a watch that invented one would have it say yes for ever.

So `suspended` is the hub owing somebody a radio, and a retry is a **trial**
rather than a measurement. It asks about the *machine* instead:

- **the board has restarted** since the stand-down (`/proc/sys/kernel/random/boot_id`
  differs — a service restart does not change it, and the hub restarts itself
  several times in the course of one stand-down). This is the strong evidence:
  a reboot is what puts a memory cgroup into force, what a desktop being
  switched off needs, what clears a process that had wandered off, and what
  happens when somebody moves the card into a bigger Pi;
- **or a week has passed**, which is the weak one and reaches a hub that runs
  for months without a restart. A clock that went backwards is not evidence at
  all, so a record dated in the future falls back to the reboot test.

The budget is **two** automatic tries, because each costs a restart. When they
are spent, `willRetry` goes false and the sentence an app owes somebody is
*the hub has stopped trying, and you can still turn it on*. `PUT /settings/radio`
with `mode: "both"` hands the two tries back — a person deciding is not the hub
flapping, and whatever they know that the hub does not (devices removed, a
desktop switched off, a bigger board) is worth a fresh trial. So is time: a
stand-down more than a week after the previous one starts the budget over,
since two bad afternoons a year apart are not flapping.

A retry writes `both` and is announced like any other switch — `applying`,
`applyingSince`, and a `hub.radio-restored` activity row — so it is a change
with an explanation rather than an unexplained outage. There is deliberately
**no countdown**: the answer to *when* is "next time this board restarts, or
within a week", and a timer to a restart that has to happen anyway is a number
nobody can use.

It also **waits while somebody is pairing** — a Matter commissioning in flight,
or an open Zigbee join window — because a hub that restarted itself mid-pairing
would take the pairing with it. The stand-down never waits: it is the board
being rescued, and deferring it risks the kill it exists to prevent.

#### A Matter device is not offline because the hub has just started looking

Zigbee2MQTT hands its whole device list over in one retained message, so a
Zigbee home is complete a second after the radio is. A Matter controller has to
open a CASE session with every node it owns, in turn, over Wi-Fi — twenty to
thirty seconds on a Raspberry Pi Zero 2 W. And those devices were read back
from the database with the `online: false` they were given when Matter was last
switched *off*, so for that whole window a perfectly healthy home reported
*"1 device offline · needs attention"* about an accessory that was about to
answer.

`matter.settlingUntil` is the hub saying **"I have not finished looking"**. An
app should treat a device on that transport as *connecting* rather than offline
while it is present and in the future: not counted in a needs-attention total,
not drawn with an offline badge.

Three properties matter more than the number:

- **It covers the controller coming up as well as the nodes connecting**, and
  that half was the one this first shipped without. The adapters start *after*
  the API is listening — deliberately, so matter.js opening its storage on a
  slow card cannot hold the health check and the claim closed — so every
  `GET /hub` in those seconds was answered by an adapter that had not begun
  looking at all, reporting a settled home while `radio.matter` already said
  `true` because the adapter had been constructed. The two phases are bounded
  separately, because a clock running while matter.js loads is a clock counting
  time in which no node *could* have reported in: charging it to the nodes
  would shorten the window they actually get, on precisely the boards slow
  enough to need all of it.
- **It clears when the last node connects, not when the clock runs out.** The
  controller knows what it is commissioned to and what it has reached, so there
  is nothing to guess — a hub whose devices all answer in four seconds stops
  making excuses after four seconds.
- **Every clock here is a bound, not a promise.** The node window is only ever
  *reached* by a node that is genuinely not there — the one real offline
  device — and the start-up window only by a `start()` that never returns.
  Neither may hide an unreachable device behind "still looking" for ever.

Absent means settled. The whole `matter` block is absent on a hub with no
Matter running, which is the same presence-is-the-capability rule as
everywhere else here.

#### And how long it takes to notice one has gone

The mirror of the section above, and the question a real hub provokes: a
mains-powered Matter socket pulled out of the wall reads offline **two to four
minutes later**, not at once. That is the protocol working rather than a fault,
and it is worth writing down because it looks exactly like a fault.

Matter has no ping. A controller learns a node is gone when the node stops
feeding a **subscription**, and how long that takes is a device-type decision
matter.js makes for us. It asks for a maximum report interval of one minute for
a mains-powered Wi-Fi or Thread node, three minutes for a Thread sleepy end
device, **ten minutes for a battery-powered one**, or an intermittently
connected device's own idle-mode duration — plus up to ten per cent of jitter,
so a home's accessories do not all report on the same second. The subscription
is then declared timed out at that interval *plus twice the MRP peer-response
budget*, which is itself tens of seconds. Only after that does matter.js probe
the peer's address, close the session, and try once to re-subscribe; when that
attempt fails it reports the node not-live, which is the `stateChanged` the
adapter turns into `reachabilityChanged('matter', id, false)` and the registry
writes to `devices.online`.

So the sum for an unplugged mains socket is roughly: ~70 s of keepalive window,
~35 s of response budget, a failed probe, and a failed re-subscribe.

**The case where the delay would actually matter is already fast.** Any
exchange whose MRP retransmissions are exhausted calls `peerLost`, the CASE
session is deleted, and the node drops to *Reconnecting* immediately — so a
**command** sent to a device that is no longer there marks it offline within one
MRP budget, seconds rather than minutes. The slow path is only the passive one,
where nobody has touched the device and the hub is waiting on a keepalive.

**Do not reach for `subscribeMaxIntervalCeilingSeconds` to shorten it.** It is
one number for every node the hub connects, applied at `connect()` — before the
hub knows whether it is talking to a mains plug or a door sensor — so a 30 s
ceiling to make one socket prompt would take the battery default from ten
minutes to thirty seconds and pay for that impatience out of somebody's sensor
batteries, for ever. matter.js says the same thing in its own API docs: it
"tries to set meaningful values based on the device type, connection type, and
other details", so do not set it unless you know better than that.

For scale: Zigbee2MQTT ships with per-device availability tracking **off** and
the config `install.sh` writes leaves it off, so a Zigbee device that dies is
not marked offline at all until the bridge itself goes down. Two to four
minutes is the *tightest* answer this hub currently gives about a device that
has silently stopped answering.

#### And how long it takes to notice one is back

A socket plugged back in reads online **within a few minutes — usually two,
rarely more than four** — however long it was out: matter.js retries an
unreachable node every two minutes, and on a Wi-Fi hub the keep-alive asks for
each accessory the kernel has lost by unicast on the same two-minute beat, so
the first retry after that answer goes through. Before the keep-alive knew about Matter accessories, that
second half was a multicast, and behind a router that loses them it was
luck — a plug out for days came back on the network at 09:58 and was reached at
10:07. An app has nothing to do about either: `reachabilityChanged` turns it
online the moment the session is back, as it always has. See
[matter.md](matter.md#the-network-matter-needs-and-what-the-hub-does-about-each-part).

#### A device that is meant to be offline

Somebody unplugs a heater for the summer. It is offline, and it is not a fault
— but nothing could say so, so the dashboard counted it, put *Needs attention*
over the home and went on doing it until the thing was plugged back in. The
person who unplugged it is the only one who knows, and the only thing they
could do about it was ignore a warning for four months.

`PATCH /devices/:id { offlineExpected: true }` is them saying it. The device
comes back carrying `offlineExpected: { at, by? }` — the moment, and who said
it — and an app draws it as offline **without counting it as something needing
attention**. `false` takes it back, which is what somebody does after plugging
the socket back in and finding it still does not answer.

It is the **house's**, not a phone's dismissal, and that is the whole of why it
is a column on the device row rather than something each app remembers. One
person unplugs the heater; nobody else in the home should go on being told the
home needs looking at. It is under `device.edit` for the same reason: silencing
the home's own alarm for everybody is not something a guest staying the weekend
should be able to do — unlike `favorite`, which sits in the same body and needs
nothing.

**It is an excuse for *this* absence, not for the device.** The hub clears it
the moment the device is reachable again, so a socket excused in May, plugged
back in and pulled out again in September is a new thing to be told about. That
is a per-device report doing the clearing, never the *radio* coming back up:
`radioReachabilityChanged` speaks for everything behind it and is an assumption
rather than a report, and Zigbee2MQTT's bridge says `online` on every hub
restart — which would have cleared every excuse in the home overnight, on a hub
nobody had touched. Nothing is hidden by holding them across that: while a radio
is down its devices are already explained by the resting-radio rule in both
apps, and the first real report that the device is back ends it properly.

Setting it writes one `device.offline-expected` activity row, and only when it
is a change — an app re-sending what the hub already holds says nothing worth
reading a week later. The automatic clear writes nothing of its own: the device
coming back already writes `device.online`, and two lines for one event is the
burst the feed's whole shape exists to avoid.

#### A device on another Wi-Fi (`offlineElsewhere`)

A hub can be told about another Wi-Fi network before it is carried there, and
when it arrives it joins that one. Its Wi-Fi accessories cannot follow: a
Matter accessory is moved to another network by its administrator *while it is
reachable*, and once the hub has gone it never is. So every one of them goes
offline the moment the hub moves, and both apps drew a plain "Offline" under
*Needs attention* over a plug that was exactly where it had been left. Found on
a hub carried onto its owner's iPhone hotspot.

A device in that state comes back carrying `offlineElsewhere`, and **presence
is the answer**, as for `offlineExpected`. An app draws it as offline, says
why, and **does not count it as something needing attention** — nothing in the
house is broken, and it comes back by itself when the hub and the device are on
the same network again. The hub claims it only when every one of these holds,
because a device it covers is one the apps stop raising an alarm about:

- the device is **offline** — one that answers is on a network the hub
  reaches, whatever it is called;
- it **said which Wi-Fi it is on** — a Matter accessory's own
  `NetworkCommissioning` list, read from matter.js's cache, so it is known for
  an accessory out of reach right now. Nothing else reports one yet;
- the hub is on **Wi-Fi and only Wi-Fi** — a hub on a cable reaches a Wi-Fi
  accessory through the router, whatever its radio is joined to;
- the device's network is **one the hub holds a profile for, and not the one
  it is on**. That is what makes it the hub having moved: an accessory paired
  by this hub was given the network the hub was on at the time. And it keeps a
  router with a name per band out of it — a hub on the 5 GHz name holds no
  profile for the 2.4 GHz one its accessories use, so an accessory there that
  goes offline is reported as offline.

`offlineElsewhere.network` names the device's network **only to a member with
`hub.wifi`** — the key that already guards the hub's own list of them, which is
where it has been. Everybody else gets `offlineElsewhere: {}`: told that the
device is on another network, not which. Narrowed rather than refused, like
`activity.read`, because the field is what keeps every dashboard calm and the
name is only a convenience. The WebSocket's `deviceUpserted` renders it the same
way, per socket, asking at send time.

Nothing is stored: the hub compares what the device last said with its own
network list on every render, so it is right the moment the hub moves and gone
the moment the device answers. An older app reads past the field and draws a
plain "Offline", which is what it drew before.

#### Taking a device out of the home (`DELETE /devices/:id`)

Removing a device is two things: the home lets go of its row — its name, its
room, its history, its portraits, its place on everybody's dashboard — and the
radio unpairs it. Only the first can be done on the spot. The second is
seconds for a Zigbee device that has to be asked to leave and then removed by
force, and has no end at all for one whose radio is off on a board that runs one
at a time. So the route **answers once the home has let go** — `204`, with a
`device.removed` activity row naming who asked (`data.memberName`, the key's
name when it was one, and `memberId` on the row) and a `deviceRemoved` frame on
every socket — and the radio is asked afterwards. It used to wait for the
radio, and a removal that worked read as one that failed in both apps.

**The device is held off the home until its radio lets it go.** A radio that has
not unpaired a device still *has* it, and the next time it speaks — Zigbee2MQTT's
retained device list, a Matter node attaching at start — it would hand the
device back as a new one: a fresh id, its default name, no room, in a home whose
owner had removed it. So the hub keeps a short list of removed devices whose
radio has not let go (in its settings table, so a restart remembers them),
adopts nothing a radio announces about them, and asks their radio again whenever
it starts. Per radio:

- **Zigbee** is asked the way Zigbee2MQTT's own frontend asks: the device is
  told to leave, which also leaves it ready to pair again. A device that cannot
  answer — switched off, out of range, asleep, broken — is refused by
  Zigbee2MQTT and kept in its database, so the hub then removes it **by force**
  (`force: true`, out of the database without the device's say). It is let go
  when the bridge's own device list stops naming it, and a bridge that is not
  running is asked the moment it comes back.
- **Matter** takes the node off the hub's fabric, telling the accessory first
  when it can be reached, so it forgets the hub too and can be paired again
  straight away; one that cannot be reached is removed from the hub regardless.
- **MQTT** clears the device's retained discovery document and its heartbeat,
  camera and program topics, so a board that is switched on hears that it was
  removed and stays out. A board that is **switched off** misses it, and an
  empty retained message leaves nothing to hear later, so it comes back as a
  new device when it is switched on again — the device SDK's documented limit,
  which per-device broker accounts are what fix.

A device removed and then paired again is a new device, with a new id, whichever
radio it is on.

#### A radio switch in flight (`radio.applying`)

Applying a radio **restarts the hub** — around seventy seconds of a closed port
on a Zero 2 W. That is the whole difficulty of reporting it: the process that
took the request is killed by the thing it was asked to do, so an app polling
across the gap saw a refused connection, then a hub reporting the old radios,
then the new ones, and drew *"can't reach your hub"* over a change somebody had
just made deliberately.

So the moment is written to the hub's data directory rather than held in
memory, and `GET /hub` reports it from there — which means it survives the
restart it is describing. An app that finds `applying: true` should say the hub
is switching radios and treat an unreachable hub as *expected* until
`applyingSince + applyingWindowMs`, rather than as a fault.

**It ends when the hub is in the arrangement that was asked for, or when the
window runs out** — whichever comes first, and both halves are load-bearing.
A mode names the *whole* arrangement, so each one asserts what must be **off**
as well as what must be on: asking only whether the wanted radio was up was
right for every switch that turns one on and wrong for every switch that turns
one off. Leaving `both` for `zigbee` left Zigbee already connected, so the
switch read as landed the instant it was recorded — no progress bar, no planned
downtime — and the hub then went off the network for seventy seconds with
nothing on screen to say why. `both` → `matter` had it too. `both` is still the
one mode that lands in two stages, and is over only when both radios are up. A mode change that
resolves to the radio already running (`auto` → `matter` on a hub already on
Matter) is one the detector correctly answers by restarting nothing, and the
window alone left every app drawing "switching radios" over a hub that was
never going anywhere. The window is what covers the other direction: asking for
Zigbee on a hub with no coordinator is a reasonable thing to do, correctly
changes nothing, and has no target that will ever be live — so it has to end by
timing out. `auto` always uses the window, because it names no single radio to
check against.

### gethome studio's services on the hub's machine (`studioServices`)

gethome studio's services can run on the hub's own machine: systemd units
named `ds-<service>-<project key>`, in `ds.slice`, under memory ceilings set
from what was free when they were put there. A board changes after that, and
the hub used to be the one that paid. Now it stops them **before it gives
anything of its own away**:

- **When memory runs short** — free memory almost gone (`MemAvailable` below 8%
  of the board, or 40 MB) in three of the last ten checks, before the six that
  hand a radio back. See
  [above](#running-both-radios-on-a-board-measured-for-one) for what still goes
  straight to a radio, and why.
- **When the card runs low** — less than **150 MB** free on the hub's data
  partition, as the hub's own account sees it, checked every five minutes.
  That is what the hub's next update needs: a 49 MB download unpacked beside
  the running build into about 100 MB, with the running build kept for a
  rollback. Stopping one frees nothing already written; it stops the card
  filling further.

Stopping one is `systemctl disable --now`, so it **stays stopped across a
reboot until somebody starts it again**. The hub never stops a unit itself: it
records a request in `<data>/studio-services/`, `gethome-studio-services.path`
notices, and a root oneshot (`deploy/studio-services.sh`) stops every running
unit that both has a name of that shape and sits in `ds.slice`, then writes
back which. Nothing else on the machine is ever touched.

`GET /hub` carries what happened as a top-level block, and so does the
[`hubStatus` frame](#when-a-radio-comes-or-goes--or-is-switched-hubstatus),
from the same snapshot:

```json
"studioServices": {
  "stopped": {
    "at": 1764400000000,
    "reason": "card",
    "detail": "the card had 112 MB free, less than the 150 MB the hub needs to update itself",
    "units": ["ds-weather-0123abcd"]
  }
}
```

| Field | Meaning |
|---|---|
| `stopped` | the last time the hub stopped them. Absent until it first has to, then **kept until the next time**, so a client can say why a service is not running |
| `stopped.at` | epoch ms they were stopped |
| `stopped.reason` | `"memory"` or `"card"`. **An open word**: a client that meets one it does not know falls back on `detail` |
| `stopped.detail` | one clause naming what was measured, in the form `radio.standDown.detail` takes — *this board had almost no free memory left in 3 of the last 10 checks*, or the card's above |
| `stopped.units` | the services it stopped, **by name** — `ds-<service>-<project key>`, without `.service` |

**Presence is the capability**, the `history` way. A hub carrying the block
stops Studio's services before its radios and when its card runs low, and
`{}` is one that has never had to. A hub without it is older than this, or its
installer could not put the root script in place (the installer writes
`<data>/studio-services/enabled` beside the units, and the hub reads that once
at start) — either way it stops nothing, and an app should not say it would.
The block is on the public route like the rest of it, so the unit names are
readable by anything on the home's network that can ask `GET /hub`.

Each stop also writes one activity row, `hub.services-stopped`, with **no**
`memberId` — nobody did this — whose `message` is the whole sentence (*The hub
stopped gethome studio's services to keep itself running: its card was nearly
full.*) and whose `data` is `{reason, detail, units}`; then a `hubStatus`
frame. A request that found nothing of Studio's running by the time root looked
stops nothing, and writes and says nothing.

### Which member you are (`isSelf` and `PATCH /members/me`)

`GET /members` marks the caller's own row:

```json
[{ "id": "…", "name": "Georgy’s MacBook Pro", "role": "owner",
   "roleId": "…", "roleKey": "owner", "roleName": "Owner",
   "createdAt": "…", "isSelf": true }]
```

`role` is the legacy two-word string and stays for apps written before roles;
`roleId`/`roleKey`/`roleName` are the real answer, and the one to render. Note
that `role` says only *whether this is the owner* — a Guest and a member of a
role somebody invented both read `"member"` there, which is exactly why an app
must not infer what somebody may do from it.

It is there because nothing else answers the question. The member id is returned
exactly once, by `POST /pair`, and the shorter route on the hub's own machine —
`gethome-hubctl claim` — prints the hub id and the token and no member at all,
so a client that claimed over SSH holds a working token and no idea which of
these names is its own. Additive: a client that ignores it loses nothing.

`PATCH /members/me {"name": "…"}` → the member shape above plus `permissions`,
renaming whoever the bearer token belongs to. Addressed as `me` for the same reason: the token
already says who this is, and asking for an id as well only adds a way to get it
wrong. **Any member may rename itself** — the owner-only rule guards the shape
of the home, not what somebody calls themselves — and renaming *another* member
is not offered. Names are trimmed and must be 1–80 characters after trimming;
`POST /pair` applies the same rule. A rename posts `member.renamed` to the
activity feed, and a name that is already in force writes nothing.

An app that lets a device claim a hub should say what that name will be and let
it be changed later: gethome studio, which has no accounts and no user name of
its own, offers the Mac's own name and renames through this route from the hub
page.

### Signing in again (`POST /invites` with a `memberId`)

**A person is a member row; a device is a token row.** Everything personal on
this hub hangs off the first — the AI conversations in
`automation_chat_messages.member_id`, the lines attributed to somebody in the
activity log, their own favorites, the name the whole home reads. Every arrival
used to insert a member, so a second phone, or the same phone after the app was
deleted and installed again, walked in as a stranger with the same name and left
all of it behind on a member nobody could ever sign in as again.

A sign-in code fixes that by naming the person on the code:

```
POST /invites  {"memberId": "…"}      →  201 {code, expiresAt, memberId, memberName, roleId: null, roleName: null}
POST /pair     {"code", "memberName"} →  200 {token, member}   // the member already here
```

**Ask `GET /hub` for `pairing.signInCodes` first, and offer nothing without
it.** Presence is the capability, as it is for `history` and `portraits` — but
here the reason is sharper than "don't draw a button that can only fail". An
older hub parses this body with a schema that has never heard of `memberId`,
and zod *strips* what it does not know, so the request **succeeds** and mints an
ordinary invite. Claiming that adds exactly the duplicate person this exists to
prevent, and nothing on the way back says so.

Deliberately the **same** route, table, 15-minute expiry, single use, per-address
rate limit, `claimId` replay and `/pair` endpoint as an invite — two ways to mint
one code beats a second code with its own way of being wrong. `memberId` is the
only thing that tells them apart, on `POST` and in `GET /invites` alike, where
`null` means an invite; there is no derived `kind` beside it, because that would
be a second copy of one fact.

Four things follow from it.

**The name on the claim is ignored.** The code says who this is, and a field
somebody fills in on a reconnect screen must not rename them for the whole
house. `PATCH /members/me` is where a rename lives. An app should show the name
that comes *back*, which is the member's own.

**The token they already had keeps working.** This is "another device", not
"moved to a new phone" — a tablet and a phone are two tokens on one member.
Ending access is still `DELETE /members/:id`, which takes every token with the
row.

**Who may ask is asked of the body**, which is why this route is authenticated
with the check inside rather than gated at the door — the shape `PATCH
/devices/:id` already has, and for the same reason: one field decides which
question to ask.

| Code for | Needs | Why |
|---|---|---|
| yourself (`memberId: "me"` or your own id) | **the floor** | It grants exactly the authority you are already holding a token for, and anyone who can ask could copy that token to the other device instead. The companion to `PATCH /members/me` and `DELETE /members/me` |
| somebody else | `member.invite` | That permission's own sentence — putting a person into this home — with the person already named. What it adds over minting them a fresh invite is their *history*, not authority: whoever can invite could already create a peer at any non-owner role |
| somebody holding the **owner** role | the caller must be an owner (`403 not_owner`) | There the identity **is** the authority. Without this, `member.invite` — which a home may hand to a role it invented — would quietly mean "become the owner", and every other key would be a formality. The same guard `POST /invites {roleId: owner}` and `PATCH /members/:id` carry |

**Minting one for somebody else writes `member.signin-code` to the activity
log**; minting your own writes nothing. Handing over an identity for fifteen
minutes is what makes `member.invite` safe to delegate only if the home can see
who did it — the reason reading the broker password writes a line — while
logging every "and my tablet too" would be noise in a feed read a week later.
Claiming writes `member.signed-in` rather than `member.joined`, because somebody
picking up their tablet is not a person arriving; the device is named in the
**sentence** and deliberately not in `data.deviceName`, which means a device *in
the home* everywhere else in the log.

**Removing a member takes their outstanding codes with them.**
`invites.member_id` is a column added by `ALTER TABLE`, so SQLite gives it no
`ON DELETE` action — the `invites.role_id` situation exactly — and the raw
foreign key would otherwise turn an ordinary removal into a 500. Both delete
routes clear the codes first, which also closes the fifteen-minute window in
which a removed member could have let themselves back in.

One rollback note. The column is additive, so a build from before it ignores it
and would admit a sign-in code's holder as a *new* member — the behaviour this
replaces, for a code minted in the minute a failed build was live.
`createSignInCode` writes `role`/`roleId` as the role that member currently
holds so that even then they arrive at the right level; nothing on the current
path ever reads them back.

### Leaving and removing (`DELETE /members/me`, `DELETE /members/:id`)

Both answer `204` and both really do end that member's access, on both
channels. The row's tokens are deleted with it (`tokens.member_id` cascades,
and this hub runs with `foreign_keys = ON`), so every later request is a `401`
— and **any WebSocket that member is already holding is closed**, with code
`4001`, before the departure is written to the activity log.

That second half is not implied by the first. A socket authorizes once, when
it opens, so the token cascade alone would have left the connection they
already had streaming device state until it happened to drop — a hub restart,
a Wi-Fi blip, possibly days. `4001` is the same code an unauthorized socket
gets on connect, deliberately: it means the same thing, and a client that
already stops reconnecting on it needs no change. Closing before the log write
is what stops a removed member receiving, as their last frame, the
announcement of their own removal.

`DELETE /members/me` is **leaving**, addressed as `me` for the same reason
`PATCH` is, and open to any member: whether to stay in somebody's home is the
one decision about a member that is entirely their own. `DELETE /members/:id`
is **removal**, and is the owner's.

**The last owner can do neither**, to itself or through anyone else — `409
cannot_remove_owner` from both routes — and taking an owner out of the home at
all needs the caller to be one (`403 not_owner`). An owner who has made somebody
else one can leave like anybody else; the only one left cannot, because a home
with no owner has nobody who could grant the role back. An owner finished with a
hub and alone in it is finished with the hub, which is `gethome-hubctl` on the
machine rather than a route.

Each writes one activity entry — `member.left` or `member.removed` — naming the
member in the message and carrying **no `memberId`**. That is deliberate twice
over: `activity.member_id` is a foreign key, so naming a row that has just been
deleted fails the insert and naming one about to be deleted would be nulled by
the cascade; and a departure is the one entry whose subject can never be looked
up afterwards, so the name has to live in the sentence. Clients watching the
`activity` WebSocket stream get both, which is how a member list stays right
without polling.

### Rooms and zones

A home has **rooms**, and rooms may sit in a **zone**: "Upstairs", "Garden",
"Guest house". A room in no zone is the ordinary case, not a gap to fill in.

It is deliberately a zone and not a floor. A flat has no floors and a garage
isn't one, so a *floor* field asks every home that isn't a house either to
leave it blank or to lie in it, while a zone that happens to be called "Second
floor" covers the house perfectly. It is also Apple Home's own word (`HMZone`),
and the gethome app shows Apple Homes beside hub homes — one vocabulary for
both.

Rooms and zones are shared, so a change made on one phone has to reach the
others without waiting for them to reconnect — which, before this, was the only
thing that ever re-read them. Every write to either broadcasts one frame
carrying **both lists in full**:

```
{"type":"structure","rooms":[{id,name,zoneId,icon,accent,sortOrder}],"zones":[{id,name,sortOrder}]}
```

Both, because a client redraws its zone sections from the pair and sending half
would make every app hold the other half from memory; in full, because a home
has a handful of each and a diff is a way to be subtly wrong for less than it
costs to send. A client that has never heard of the frame ignores it and keeps
re-reading on `hello`, as it always did.

Deleting is the case worth knowing: **a deleted room keeps its devices** (they
end up in no room, and the hub says so on the socket for each of them), and a
**deleted zone keeps its rooms**. Neither is a way to lose anything.

#### How a room looks is the house's too

`icon` and `accent` are a glyph token and a palette token, stored beside the
name for the same reason the name is stored at all: everybody who opens the
home should see the same kitchen, in the same colour.

**Null is the ordinary state, and it means "you decide".** Apps derive a glyph
from the name — a room called Garage draws a car — and hand out colours in
turn, so a room nobody has styled stores nothing and looks exactly as it always
did. A value is somebody having overruled that, and it wins from then on;
writing `null` hands the room back to the app's own judgement.

The hub does not police the vocabulary. Which glyphs exist, and what `sky`
looks like, belong to the apps — an allowlist here would mean a hub upgrade
every time one of them added a colour, and the cost of a token an app doesn't
recognise is that it falls back to the derived look. They are bounded (1–40
characters) because a token is a word, not a payload.

Changing a room's look is **not** written to the activity log, where a rename
is. That log is read a week later, and "somebody changed the kitchen's colour"
is not what anyone is looking for in it; the `structure` frame above still
tells every open app the moment it happens.

#### What a structural edit writes to the log

Reshaping the home writes one line each: **`room.added` · `room.renamed` ·
`room.removed` · `zone.added` · `zone.renamed` · `zone.removed` ·
`device.renamed` · `device.moved`**, naming the member who did it and what
they touched — the whole vocabulary and the `data` each kind carries is in
[the activity log](#the-activity-log).

Two deliberate silences, and both are the same rule: **an edit is logged when
it changes what other people see, not when it changes how it looks to them.**
A room's `icon`/`accent` write nothing, and neither does the order rooms are
listed in — that one never reaches the hub at all, because it is each phone's
own preference (see the gethome app's `CLAUDE.md`).

### What a run says

`GET /automations/:id/runs` answers the last twenty firings of a rule, newest
first, and the `automationRun` frame carries each one as it happens:

```json
{
  "id": "…", "automationId": "…", "at": "2026-11-10T18:30:02.114Z",
  "trigger": "deviceState",
  "cause": "Motion in the Living Room",
  "causeDetail": "Motion sensor T1 87BC · sensors.occupied eq true",
  "outcome": "ran",
  "durationMs": 412,
  "steps": [
    { "at": "…", "kind": "command", "summary": "Motion LED turned on", "detail": "power on=true" },
    { "at": "…", "kind": "command", "summary": "Bedroom blind closed to 40%", "detail": "setCoveringPercent percent100ths=4000" },
    { "at": "…", "kind": "refused", "summary": "Hall lamp didn’t answer — it was offline", "detail": "power on=true · Device is unreachable", "problem": true }
  ]
}
```

**`cause` and `summary` are sentences, written to be shown as they are.**
`cause` says what set the rule off the way somebody in the house would —
"Motion in the Living Room", "19:30", "Front door opened", "Pressed by George",
"No motion in the Hall for 20 minutes" — and it is read *under the rule's
name*, so it does not repeat it. A step's `summary` says what happened to the
device: "Motion LED turned on", "Bedroom blind closed to 40%", "Hall lamp
didn’t answer — it was offline", "Hall lamp was already on". They are made from
the home's own names — the device as the home calls it, the room it is in —
and from real units, never from a capability path.

**The exact terms are kept beside each sentence, and are optional.**
`causeDetail` is the device, the path, the comparator and the value as stored
(`null` where there are none behind the cause — somebody pressed a button — and
on a run written before this field); a step's `detail` is the command exactly as
it was sent, and after a `·` the guard's or the radio's own words when it did
not go through. Show them where somebody asks for more, never instead of the
sentence.

Both strings are English and plain, as `summary` and `outline` are. `kind` on a
step is an **open** string — `command`, `refused`, `condition`, `wait`, `note`
today.

**`problem: true` marks a step that was something asked for that did not
happen**, and is the only thing that says so. `kind` cannot: a `refused` step
is a command the hub declined or a device did not take, *and* a device that was
already the way the rule wanted it ("was already on"), which is the house being
as asked — while a command sent to a device that was offline is still
`kind: "command"`. And `outcome` cannot: a run in which one lamp of four did
not answer is still `ran`. So:

- a step is a problem when it carries `problem: true` — the flag is absent,
  never `false`, on every other step;
- a run had a problem when any of its steps does, which is exactly what
  [`status`](#whether-a-rule-is-working) counts in `today.problems`;
- the `automationRun` frame has no steps, so it carries the count:
  `problems`, beside `refused` (which also counts the "already so" steps).

`kind` and `outcome` mean what they always did, so a client that draws by them
is unchanged. A run written before a hub marked its steps carries no flags —
`GET /hub`'s `automations.problems` says a hub marks them, and from then on an
unmarked step is one that was fine.

A firing the rule declined before doing anything — a condition did not hold, it
was already running — is `outcome: "skipped"` with one step saying why.

**A step says what the hub knows, and is put right when it learns more.** A
command is handed to a radio, and the radio taking it is not the device doing
it. So:

- a device the hub could not reach when the command went out reads "Hall lamp
  was offline when this was sent" rather than "turned on" — it is still sent,
  since a sleeping battery device takes it when it wakes — and the step is
  `problem: true`, so the run counts as one with a problem;
- a device that could be reached reads "Hall lamp turned on", and if the radio
  reports within a minute that the write never landed, **that step is replaced
  where it stands** by "Hall lamp didn’t answer" (or "refused the command"),
  `kind: "refused"` and `problem: true`, with the radio's own words in `detail`. The run's `status`
  moves with it — `today.problems`, `lastRun.problem`, `lastProblem` — and an
  `automationStatus` frame says so.

So a trace read a minute after a run can differ from the one read straight
away: re-read it when the rule's status reports a problem you have not shown.
A reading that is a *state* rather than an amount is said by the state reached
— "Smoke in the Hall", "Front door was unlocked", "Air quality in the Bedroom
became poor" — and a numbered mode only as having changed; the number tested
and the number read are in `causeDetail`.

### Whether a rule is working

Every automation carries `status`:

```json
"status": {
  "today":       { "date": "2026-11-10", "runs": 14, "problems": 1, "skipped": 3 },
  "lastRun":     { "at": "2026-11-10T18:30:02.114Z", "outcome": "ran", "cause": "Motion in the Living Room" },
  "lastProblem": { "at": "2026-11-10T07:12:40.008Z", "outcome": "ran", "reason": "Hall lamp didn’t answer — it was offline" },
  "lastSkipped": { "at": "2026-11-10T13:05:11.500Z", "cause": "Motion in the Living Room", "reason": "A condition didn’t hold, so nothing ran." },
  "lastPressed": { "at": "2026-11-10T08:01:00.000Z", "by": "George" },
  "activeSince": "2026-11-10T21:58:03.000Z",
  "nextRunAt":   "2026-11-11T18:30:00.000Z"
}
```

| Field | When it is there | What it says |
|---|---|---|
| `today` | always | the home's own day, `date` in the home's [timezone](#rest-routes): `runs` — firings that got as far as their actions; `problems` — how many of those had something asked for that did not happen; `skipped` — firings the rule declined before acting. It answers zero for a new day when it is *read*, without anything having to fire first. `problems` can rise up to a minute *after* a run, when a radio reports that one of its commands never landed |
| `lastRun` | once it has run | the last firing that got as far as its actions: `at`, `outcome` (`ran`/`failed`/`refused`/`interrupted`, an **open** string) and its `cause`. `problem` is added — a sentence — when something in it did not happen |
| `lastProblem` | once something has gone wrong | the last run with a problem, and `reason`: a sentence to show as it is |
| `lastSkipped` | once it has declined | the last firing it declined, what set it off, and why in a sentence |
| `lastPressed` | a button or a mode, once pressed | when somebody last pressed or switched it, and `by` — their name as the activity log would say it |
| `activeSince` | a mode that is on | since when. Absent for a mode switched on before the hub kept this |
| `nextRunAt` | an enabled rule with a `schedule` or an armed `interval` | when it fires next, worked out in the home's timezone and across a change of summer time. Absent when it cannot be said — no clock in the rule, the rule switched off, the hub's clock not set yet |

**A skip is not a run and is not a problem.** "Only at night" declines most of
its firings and is working; counting those as runs would say a night light fired
two hundred times today, and counting them as problems would paint it red for
doing its job. **A device already the way the rule wanted it is not a problem
either** — the hub does not send a command that would change nothing, and that
is the rule succeeding.

**`status` is always present on a hub that keeps it**, with `today` at zero for
a rule that has never fired — so its *absence* means "this hub does not say",
never "this rule has not run". `GET /hub` carries `automations.status` for the
home with no rule to look at.

It is current on every read. To follow it live, subscribe to the `automations`
stream:

```
{"type":"automationStatus","automationStatus":{"automationId":"…","status":{…the object above…}}}
```

**At most one per rule every ten seconds**: the first change is sent at once,
and however often the rule fires after that, one catch-up follows carrying the
status as it then is. A rule that fires every few seconds is therefore six
frames a minute rather than one per firing — which is what `automationRun` is,
on the same stream, for somebody watching a trace. `nextRunAt` and `activeSince`
also move when the rule is edited or switched, and that is the always-on
`automation` frame's business: re-read the list on it, as before.

The hub keeps these numbers in memory and writes them down about once a minute,
so they survive a restart; a power cut can cost the last minute of counting.

### The devices a rule uses

Every automation carries `devices`:

```json
"devices": { "reads": ["…motion sensor id…"], "controls": ["…lamp id…", "…blind id…"] }
```

`reads` is every device the rule watches — its triggers and its conditions,
nested ones included. `controls` is every device it sends a command to, a
mode's off-branch included. A device can be in both. To show on a device's page
which rules use it, look for its id in these two lists across `GET /automations`.

**Derived on every read, like `roomId`**, and it moves the same way: a target
written as "every light in the Kitchen" means the lights that are in the Kitchen
*now*, so the lists change when a device is paired, removed or moved, with no
`automation` frame — re-read on a change to the home's structure or devices as
well as on a rule's. A rule that runs *another* rule does not list that rule's
devices. Both lists are always present, empty for a rule that touches no device;
absent on a hub that does not say, which `GET /hub`'s `automations.devices`
tells apart for a home with no rules.

### Where a rule came from

Every automation carries `origin` — who added it, and how it reached the hub —
or `null`:

```json
"origin": {
  "sentence": "Added by Anna in a chat",
  "kind": "chat",
  "memberId": "…",
  "memberName": "Anna"
}
```

| Field | When it is there | What it says |
|---|---|---|
| `sentence` | always | the whole answer in words, to show as it is: `Added by Anna in a chat`, `Added by Anna from the “Night” template`, `Added by Anna’s “Node-RED”`, `Added by Anna`. It carries no date — `createdAt` is beside it on the rule |
| `kind` | a rule saved by a hub that keeps this | how it reached the hub, an **open** string: `chat` — written in a conversation with the hub's agent, a job the assistant handed over included; `template` — installed from a template; `document` — a rule document sent to `POST /automations`. Draw the ones you know and show `sentence` for one you do not |
| `memberId` · `memberName` | while the member who added it is still in the home | who, by the name they have now |
| `via` · `apiKeyId` · `apiKeyName` | when an [API key](#api-keys) sent it | `via` is `"api"`, and the three are the ones an [activity row](#the-activity-log) carries for a key. The key is named as it is called now, and by the name it had once it has been revoked |
| `template` · `templateTitle` | `kind: "template"` | the template's key, and its title while this hub still ships that template |

**The hub says what it can see, and no more.** It knows the route a rule arrived
by and the credential that carried it. It does not know which app was holding a
member's own sign-in, so a `document` with no key beside it means exactly that:
somebody's sign-in sent a finished rule. A key is beside `kind` rather than a
kind of its own because a key can install a template as well as send a document.

**Who is live, how is written once.** The member is a reference: it follows a
rename, and it empties when they leave the home — nothing keeps a copy of a
name to outlive its person. *How* is a fact about the moment the rule was
saved, so nothing afterwards moves it: a template's rule edited in a chat a
year later is still a template's rule. Who changed it last is the
[versions](#rest-routes)' and the activity log's to say.

**`null` means there is nothing to say**, and is not an error: a `document`
whose author has since left the home, or a rule saved before the hub kept this
whose author has. It is present and `null` there, and *absent* on a hub older
than the field — which `GET /hub`'s `automations.origin` tells apart for a home
with no rules.

**A rule from before this was kept has what could still be found.** How a rule
arrived used to survive only as the note on its first version, and ten versions
are kept. Updating the hub reads `chat` and `template` back out of the notes
that are still there; every other earlier rule has no `kind`, and reads
`Added by Anna` for as long as Anna is in the home.

Reading it is the floor, like the rule: the names in it are ones the member
list and a run's trace already carry.

### Which room a rule is in

Every automation on the wire carries `roomId`: **the one room every device the
rule touches sits in**, or `null`. It is what lets an app put a rule on the page
of the room it belongs to instead of only in one long list, and say on the
rule's own page whose room it is.

`null` is the ordinary answer for a rule about the whole house, and it means one
thing — *this rule is not one room's*. Four ways to get it: the rule reaches
into two rooms, it touches a device nobody has placed yet, it touches no devices
at all (a button that only writes a line in the history), or the only room it
named has since been deleted.

**It is derived on every read and stored nowhere.** A rule's room is a function
of the document *and of the home as it is right now*: a selector picks up a lamp
paired next month, and a device moved from the Kitchen to the Hall changes which
room a rule belongs to with the rule untouched. A column would be a second copy
of that going stale in the dark. The consequence for a client is the one worth
knowing: **`roomId` can change without an `automation` frame**, because nothing
about the automation changed — so re-read the list when the structure it is
derived from moves (a room or zone written, a device added, removed, or moved to
another room), not only when a rule does.

Two halves to how it is worked out, and the second is why a resolver alone would
not do:

- **A selector naming a room declares one.** "Every light in the Kitchen" is the
  Kitchen's rule on the day it is written, before anybody has paired a lamp.
  Everything such a target resolves to is in that room by construction, so
  naming it is the whole of that target's answer.
- **Everything else is resolved against the home**, exactly as the engine
  resolves it — triggers, conditions (nested ones included) and actions, plus a
  toggle's off-actions. A rule that *watches* the Kitchen and switches something
  in the Hall is not the Kitchen's, and a walk that looked only at what a rule
  does would have said it was.

A `runAutomation` action is deliberately not followed: the rule it names is its
own rule, with its own room and its own page.

### Favorites are per member

`favorite` is the **caller's** pin. `GET /devices` answers a different value to
each member, `PATCH /devices/:id {"favorite":true}` pins the device for whoever
sent it, and the `deviceUpserted` frame is rendered per socket for the same
reason.

It used to be one boolean on the device row, which quietly made a favorite a
property of the *home*: one person pinning the kettle put it on everybody's
dashboard, and the next person to unpin it took it off yours. Names and rooms
are shared because they describe the house; a favorite describes a person.

The wire is unchanged — still a field called `favorite`, still a boolean — so
an app written against the old shared flag reads its own favorites without
knowing anything happened. Existing pins were carried over to every member the
hub had at upgrade time, since "everyone can see this" is the honest reading of
a flag that was shared. The `devices.favorite` column still exists and is
maintained as the union of everybody's pins; nothing reads it, and it is there
only so that rolling back to an older build (which `install.sh` does by itself
when a new one fails its health check) meets a schema it understands.

### Device wire shape (`GET /devices` item)

```json
{
  "id": "8b6c…uuid", "externalId": "0x54ef44100047fea7",
  "name": "Desk lamp", "roomId": null,
  "favorite": false, "online": true,
  "adapter": "zigbee", "vendor": "IKEA", "model": "LED2003G10",
  "needsReview": false,
  "endpoints": [{
    "endpointId": 1, "deviceKind": "light", "primaryCapability": "onOff",
    "capabilities": ["onOff", "level", "colorTemperature"],
    "state": { "reachable": true, "onOff": true,
               "level": {"current": 203, "min": 1, "max": 254},
               "colorTemperature": {"mireds": 370, "minMireds": 250, "maxMireds": 454},
               "sensors": {} }
  }]
}
```

**`online` and each endpoint's `state.reachable` are one fact, and a client
should read whichever it prefers rather than combining them.** The hub keeps
them in step — the guard in `reachabilityChanged` asks whether *either* is
behind, so a restart that loaded the two out of step from their separate
tables is repaired the next time a radio reports, and the correction arrives
as an ordinary `deviceUpserted` frame with no activity row behind it (nothing
about the device changed; one of the two records of it was late). They drifted
once, and an app ANDing them showed a device as offline while another app,
reading `online` alone, showed the same device online at the same moment.

`id` is a UUID this hub minted; **`externalId` is the device's address on its
own protocol** — a Zigbee IEEE, an MQTT discovery id, a Matter node. It is the
only handle an app has for tying a device row to something a *radio* said,
because the Zigbee lifecycle stream (`zigbeeEvent`) is keyed by IEEE and knows
nothing about the hub's UUIDs. Without it a pairing screen watching both had no
way to tell that "New device fea7" finishing its interview and "Smart
temperature and humidity sensor FEA7" arriving were one sensor, and drew them
as two. It is stable for the life of the pairing and is not a secret — it is
what Zigbee2MQTT and every MQTT integration already call the device.

`needsReview: true` marks devices whose automatic mapping was incomplete
(see [ai-adaptation.md](ai-adaptation.md)).

Two optional fields explain an offline device and are absent for nearly every
one: `offlineExpected` (somebody said it is meant to be —
[A device that is meant to be offline](#a-device-that-is-meant-to-be-offline))
and `offlineElsewhere` (it is on a Wi-Fi network the hub is not on —
[A device on another Wi-Fi](#a-device-on-another-wi-fi-offlineelsewhere)).
Neither is counted as needing attention.

`online` is **whether the hub can reach the device**, and it answers for the
radio as well as for the device. A radio that is switched off, failed to start,
or lost its Zigbee2MQTT bridge takes every device behind it `offline` — with a
`deviceUpserted` frame each, exactly as one device going would. That is what a
one-radio board looks like after `PUT /settings/radio`: half the home reads
offline until the radio is handed back, and reads online again when it is.
Without it those devices would have kept the `online` they had before the
switch, since reachability only ever arrives from a radio that is running.

`recognition` is additive and says **how** the device came to be understood:

```json
"recognition": {
  "source": "static",
  "uncovered": [],
  "unmapped": ["power_on_behavior"],
  "exposesHash": "3f2a…64 hex"
}
```

`source` names the *highest layer that was needed* — `static` (typed
capabilities, no key and no cost), `custom-fields` (some parameters are
reachable only as generic controls), `ai`, `imported`, or `none`. `uncovered`
is what `needsReview` is about: properties with no representation at all.
`exposesHash` identifies the device *model*, and so its entry in the mapping
library. Absent on a device adopted before the hub recorded it, which an app
must read as "not known" rather than "recognised by nothing".

`recognition.panel`, `{title, why, brief}`, is there when the agent that worked
the device out thinks a [panel](#panels) would do more for it than the page an
app draws by itself. It is a suggestion: `why` is a sentence for whoever lives
there, and `brief` the first message to `POST /panels/agent/chat` when somebody
takes it up. An app offers it on a device that has no panel yet.

`panels` is present only on a device that has [panels](#panels) — each
`{id, kind, title, height, sha256, updatedAt, version, versions, kit?, draft?, glance?, data?}`,
with `updatedAt` in epoch ms like `offlineExpected.at` — so every other device's
wire is byte-for-byte what it was, and an app from before panels never meets the
key. `kind` is how the apps draw it (`web` today) and **an app reads it as an
open word**, leaving a panel of a kind it doesn't draw off the page — never
failing the device, or the list, over it. `sha256` covers everything the panel is
made of and changes when any of it does, which makes it the key an app caches a
panel under. `id` is unique among the device's panels of every kind. `version`
is which one is shown and `versions` how many are kept; `draft` is one waiting
for a yes; `kit` the design kit it was written for, absent for a page that uses
none; `glance: true` that it has a face for a Home Screen; `data: true` that it
remembers something, which `GET …/panels/:panelId` answers with.

`program` is present only on a device that said it is a **program** — a
script, a bridge or a service running on a computer, rather than a board — on
its own MQTT topic
([mqtt-integrations.md](mqtt-integrations.md#a-device-that-is-a-program)):

```json
"program": { "host": "nuc.local" }
```

`host` is the name of the computer it runs on, as the program gave it: at most
120 characters, for people to read, and never an address to connect to. It is
left out when the program named none, so `"program": {}` is a whole answer.
**Presence is the answer**, as for `offlineExpected`: every other device's
wire is byte-for-byte what it was, a Zigbee or Matter device never carries the
key, and an app from before it reads past it and draws the device as it draws
any other. The object may gain keys, so read past the ones you don't know.
Nothing is stored: the hub learns it again from the broker's retained message
after a restart, so for a moment after one a program reads as an ordinary
device. Every change — the hub learning it, a program saying so for the first
time, naming another computer, or taking it back — arrives as an ordinary
`deviceUpserted` frame.

An endpoint with the `camera` capability carries `state.camera.streams` — ids,
kinds and sizes, never an address. See [Cameras](#cameras).

### Updating the hub

A hub can update itself when asked. That is what lets a phone do it — gethome
studio drives `gethome-hubctl update` over SSH with a key it planted at install
time, and an iPhone has no such thing.

**The hub records the request; it never applies it.** Updating means writing
`/opt/gethome`, moving the `current` symlink and restarting a systemd unit — all
root, none of it something a network-facing process should be able to do. So
`POST /system/update` writes one line into the hub's own data directory,
`gethome-update.path` notices, and `/usr/local/lib/gethome-update.sh` does the
work as root. The same trade `PUT /settings/radio` makes, for the same reason:
no sudo rule, nothing new to lock down.

Three consequences for a client, and none of them is optional.

- **The response is a receipt.** Nothing has happened yet, and this process is
  about to be restarted by what happens next. Poll `GET /system/update`.
- **The hub goes away in the middle, on purpose.** `install.sh` restarts it, and
  on a Zero 2 W coming back is over a minute. A failing poll during a run is the
  expected state, not evidence of anything — an app that concludes "unreachable"
  there is wrong for the two minutes it matters most.
- **What is running afterwards comes from `GET /hub`'s `build`**, never from the
  log. `version` reads the same before and after an update, which is why the
  stamp exists.

```jsonc
// GET /system/update
{
  "current": { "build": "0.1.0-1590564-main", "version": "0.1.0",
               "sha": "1590564", "channel": "main" },
  "latest":  { "sha": "a86c1dc", "checkedAt": "2026-08-24T18:00:00Z" },
  "available": true,
  "canApply": true,
  "run": {
    "id": "8c1f…", "state": "running", "step": "download",
    "startedAt": "…", "finishedAt": "…", "heartbeat": "…",
    "fromBuild": "0.1.0-1590564-main", "liveBuild": "0.1.0-a86c1dc-main",
    "hubAnswering": true, "warnings": ["…"], "error": "…"
  }
}
```

**`available` is absent when the hub cannot tell**, and that is the field's whole
point. Nothing anywhere knows what "the latest build" is: `bundle-main` is a
rolling release that always exists and always moves, so the only answer is to
compare the commit inside `build` against the head of `main`, which the hub asks
GitHub for. That call can fail — no internet, a rate limit (unauthenticated
GitHub allows sixty an hour per address, and one hub is one address for every
phone in the house) — and a hub built from source has no commit to compare at
all. Each of those sets `checkError` (`offline` / `rate_limited` /
`no_build_stamp`) and leaves `available` out. **A missing `available` read as
`false` tells somebody they are up to date on the strength of a failed network
call.** The check is lazy and cached six hours: a hub nobody asks never calls out.

`canApply` is whether this machine has the runner and the units at all. A hub
installed before they existed answers `false` — and one older still has no route
here, so a `404` means the same thing and is the honest thing for an app to
report. The way out of both is one update from Studio, after which the hub can
update itself.

**`state` is five-valued and two of them are easy to get wrong.**
`succeeded` / `failed` are what they sound like. **`rolled-back` means the new
build wouldn't start and the hub put itself back — the hub is up and healthy**,
and reporting it as a failure is the wrong sentence to show somebody whose home
is working. It is a separate state because the installer cannot say so with its
exit status: it ends in failure either way and the `current` symlink points at
the same build either way, so `install.sh` prints a `@@ROLLBACK@@` marker and the
runner reads that. `stalled` is a run whose heartbeat stopped — the board lost
power, or the OOM killer took the runner — and it exists so that one power cut
does not leave a progress bar that never moves and a `409` on every attempt to
try again. `running` is the rest.

The outcome also reaches the activity log as a `hub.update` row, written once the
runner says how the run ended. That is never at the boot that follows it: the
runner writes its last word only after the hub it restarted is answering again
(or, for a rollback, after the old build is), so the hub keeps reading the
status file — every ten seconds while a run is going, every five minutes
otherwise, which also catches a run that ended without restarting the hub at
all. The request is recorded straight away, with the member's name.

**Why `hub.update` is a key, and why Member starts with it.** It was owner-only
first, on the reasoning that an update is not quite "bringing something new in" —
it replaces the code everybody depends on. What that missed is who the owner
*is*: gethome studio claims a hub as *the Mac*, so the owner is a laptop in a
drawer, every phone joins by invite as a plain member, and [there is no ownership
transfer](#which-member-you-are-isself-and-patch-membersme) to fix it with. The
rule therefore did not mean "an update needs care"; it meant the phone in the
owner's own hand could never update their own hub, for the life of that hub.
Found on the first one this shipped to — the same discovery that moved renaming a
device out of `ownerOnly`.

So it went to every member, which was right about the household and wrong about
the mechanism: "every member" is not something a home can revisit, and this is
exactly the kind of thing a home might want kept away from whoever is staying in
the spare room. As a permission it is both — the default hands it to Member, so
nobody who could update yesterday has lost anything, while Guest arrives without
it and either can be moved from the matrix.

The default passes the three tests every default here passes. **Bounded**:
`install.sh` unpacks beside the running build and only moves the symlink once the
new one answers, so a build that won't start puts itself back unattended.
**Destroys nothing**: no device leaves, no membership ends — and migrations are
written to be readable by the build before them, which the automatic rollback
turns from a hope into a rule. **Named**: the `hub.update` row carries the
member's name.

Reading is the floor rather than a key of its own, and deliberately: somebody who
*cannot* press the button is exactly who needs to see why the home went quiet for
two minutes.

Taking something *away* is still guarded harder — a device, a member, the
credential that spends their money. That line has not moved.

### Automatic updates

A hub can also update itself, **once somebody in its home has said it may** —
at an hour the home is usually quiet, and only when nothing is happening. It is
**off on every hub until somebody switches it on**, new and old alike: a hub
installed from a branch on a developer's desk, or one somebody deliberately
keeps on the build they know, must not move under them, and an app built before
this existed has no way to say no to it. It asks for the update exactly the way
`POST /system/update` does, so the runner, the health check and the automatic
rollback are the same on every path; what is new is only *when*.

```jsonc
// GET /system/update — beside everything above
"automatic": {
  "enabled": true,
  "window": { "from": "2026-10-22T01:00:00.000Z", "to": "2026-10-22T03:00:00.000Z" },
  "learned": true,
  "last": { "at": "2026-10-21T01:10:00.000Z", "outcome": "postponed", "reason": "in_use" }
}

// PUT /system/update/automatic   {"enabled": true}   → 200 {"automatic": {…}}
```

**`automatic` is always there on a hub that has this**, so its presence is how
an app knows to offer the switch; a hub without it is older, and one update
brings it. Every field but `enabled` is optional:

- **`blocked`** — why it cannot run here even switched on, said whether or not it
  is: `branch_build` (the hub runs a `--branch` build, and the runner only ever
  installs `main`, so updating by itself would undo somebody's test),
  `no_build_stamp` (built from source — there is no commit to compare) or
  `unsupported` (no update runner on this machine; `canApply` is `false` too).
- **`window`** — the stretch of time it will look in next, or is in now, as
  absolute times. Absent while it is off or blocked. Draw it in the reader's own
  time; it was chosen in the home's (`GET /settings/timezone`).
- **`learned`** — whether that window came from this home, or is the default
  night, 03:00 to 05:00 home time.
- **`last`** — what the hub decided the last time it looked inside its window:
  `started`, `up_to_date`, `postponed` (with a `reason`), `waiting` (the newest
  build may not be installed by itself yet; `until` says when it may — a day
  after it merged, or sooner where the hub has been behind for a week) or
  `skipped` (with a `reason`). Absent while it is off. Reasons today are `in_use`, `pairing`,
  `rule_running`, `rule_due`, `update_running`, `offline`, `rate_limited`,
  `request_failed`, `rolled_back` and `too_many_attempts`. **Treat both
  vocabularies as open** — a word an app has not met gets a general sentence.

**The window is the two hours this home asks least of the hub.** While the
switch is on, the hub counts two things per hour: a request somebody made (an
activity row with a member on it — a command, a press, a setting, through an
app, a key or a conversation) and a rule that ran and sent a command. A sensor
report that caused nothing is not counted, because nobody it would disturb is
using the hub. It keeps fourteen days of that, in UTC hours, and turns them
into the home's own hours when it chooses: the 2-hour block with the fewest
uses, half-weighting the hour either side of it, with a heavy weight on any hour
a scheduled rule fires in and ties going to the night. Under three days of
counting, it is the default night. **Counting starts again from nothing each
time the switch is turned on, and switching it off forgets it** — a fortnight
with the switch off was not a quiet fortnight. The activity log could not have
carried this: it holds three days of a busy home, and a rule that fires by
itself never reaches it.

**Inside the window it waits until nothing is happening**, looking every five
minutes: nobody has asked for anything, and no device has set a rule off, for
half an hour (a rule the *clock* starts does not count — one that runs every
ten minutes all night must not hold the hub off for ever); nobody is pairing a
device; no rule is mid-run or waiting out a `for` (neither survives a restart);
none is due in the next twenty minutes; and no update is already running. Only
then is GitHub asked, and **once a window**: its answer holds until the window
closes — or, for a build that is not old enough yet, until it is, if that comes
first. A question it could not get answered is asked again half an hour later.
Then:

- **A build is installed by itself only once it has been on `main` for a day**,
  read from the commit's own date. Merging is releasing, and without the wait
  every hub that updates itself would carry a merge into its home the same
  night. A `main` that never sits still for a day stops being waited for once
  the build the hub runs has been behind for a week — counted from nothing
  again whenever the hub updates — and even then a build gets two hours, long
  enough for CI to publish its bundle.
- **Never a build that put itself back here.** A rolled-back automatic update is
  remembered as soon as the runner says so, and that build is not tried by
  itself again; nor is any one build tried more than three times. A nightly update that rolls back is a home that
  restarts every night for nothing.
- **One request a night.**

**It keeps its books before it asks, and says so the moment it has.** The
bookkeeping is written before the request, because the request restarts the
process, and the activity row straight after it — so a request that could not
be written is never announced. A postponement is *not* written to the activity
log — that would be a
line in the feed every night — and `last` answers "why hasn't my hub updated"
for anybody who looks. Three `hub.update` rows are new, and each carries a whole
sentence for an app that has never heard of this:

- `outcome: "auto-on"` / `"auto-off"` — somebody switched it, named like every
  member's row.
- `outcome: "auto-started"` — the hub asking for an update by itself. **No
  member**, like `hub.radio-stood-down`: nobody pressed anything. `data` carries
  `automatic: true`, `fromBuild` and `toSha`.
- The outcome, written once the runner says how it went, keeps its five words,
  and adds `automatic: true` with a sentence that says the hub did it itself.

**Who may switch it is `hub.update`** — whoever may start an update may decide
that the hub starts one at an hour the home is quiet, which is less disruption,
not more. A key holding `hub.update` may switch it too. **The body is strict**,
the [API key](#api-keys) reasoning: a field a later build adds to *narrow* this
— certain nights, say — would be stripped by an older hub, which would then
update itself more freely than it was asked to.

**What leaves the hub changes, a little.** With the switch on, the hub asks
GitHub for `main`'s newest commit once a night — again that night only if GitHub
did not answer, or a build it waits for comes of age before the window closes.
It is the same address it already asks when an app opens its Software card,
through the commit list rather than the commit, since one entry of the list
carries the date and none of the files. With it off, a hub nobody looks at still
never calls out.

### Wi-Fi networks (`/settings/wifi`)

A hub is set up on one Wi-Fi and then carried somewhere else — a new flat, a
house in the country — where it finds a network it has never heard of, joins
nothing, and answers no app. These routes are how it is told about the other
network **before** the move. NetworkManager already joins any network it holds a
profile for, preferring the one it used most recently, so that is the whole of
the fix: the hub stays on the network it is on today, and joins the new one the
first time it powers up in range of it.

**The hub records the request; it never applies it** — the shape of
`PUT /settings/radio` and `POST /system/update`. The profiles are root's, so the
hub writes one file into its own data directory, `gethome-wifi.path` notices,
and `deploy/wifi-networks.sh` changes NetworkManager as root and writes back
the list and the outcome. Unlike an update this is quick — a path unit and one
`nmcli` call — so **the route waits for it** (up to twenty seconds) and answers
with what happened, rather than a receipt to poll.

```jsonc
// GET /settings/wifi
{
  "available": true,
  "networks": [
    { "id": "1f0c…", "ssid": "Flat 3", "connected": true },   // the one it is on: first
    { "id": "8a2d…", "ssid": "Dacha", "connected": false }
  ],
  "updatedAt": "2026-10-07T09:12:44Z",  // when the list was last read off the machine
  "bands": ["2.4"],                     // what the radio can join — a Pi Zero 2 W
  "maxNetworks": 16,
  "pending": false,                     // a change is in hand and not yet answered
  "lastChange": {                       // what became of the last one, from anybody
    "id": "…", "action": "add", "state": "applied", "ssid": "Dacha",
    "networkId": "8a2d…", "at": "2026-10-07T09:12:44Z"
  }
}
```

`POST /settings/wifi/networks` and `DELETE /settings/wifi/networks/:id` answer
with the same object plus `change` — `200` and `change.state: "applied"`, or
`202` and `"pending"` on a board too busy to finish inside the wait (the change
is still queued; `GET` reports it when it lands). A refusal is the usual
`{error}`. Eight things a client has to know.

- **`available` is the machine, not the build.** `false` with
  `reason: "no-networkmanager"` is a system that manages Wi-Fi some other way —
  Bullseye's `wpa_supplicant`, Ubuntu's netplan — and changing that is not an
  app's business; `"not-installed"` is a hub whose installer predates this, and
  updating it is the fix. `GET /hub` carries the same `wifiNetworks` block, read
  once at start, so an app can decide whether to draw the section without a
  second request. A hub without either is older still.
- **The password never comes back, and is never stored as typed.** The hub turns
  it into the network's 64-hex WPA key before anything is written — the
  derivation Raspberry Pi Imager and gethome studio use for a card, so the
  passphrase somebody uses everywhere is not on the Pi. `passphrase` may also
  *be* that 64-hex key, which is what a card carries. The cost is a **WPA3-only**
  network, whose handshake needs the passphrase; WPA2 and mixed-mode networks —
  every home router's default — join with the key.
- **`bands` is what the hub's radio can join, and an app says so before a
  network is added.** A Pi Zero 2 W and a Pi 3B answer `["2.4"]`, and a hub
  given a 5 GHz network stores it, answers `applied`, and never joins it — the
  hub cannot see the network it is being told about, so this is advice in the
  form rather than a refusal. The case that found it: an iPhone 12 or later
  runs its Personal Hotspot on 5 GHz unless *Maximize Compatibility* is on, and
  a hub carried onto its owner's hotspot stayed off the network until it was.
  Read from NetworkManager's own report of the radio on every association,
  never from a board name; **absent** means the hub cannot say (a
  build older than the field, an `nmcli` that does not report bands, no Wi-Fi
  device), and an app then says nothing.
- **An open network is refused** (`400`, with the reason in `detail`). This API is
  plain HTTP with bearer tokens, and on a network with no password every token
  a phone sends is readable by anybody in range.
- **The network the hub is connected through cannot be removed** —
  `409 wifi_network_connected`, from the hub and again from the root script
  against NetworkManager itself. Deleting an active profile takes the
  connection down with it, and a hub off its only network is one no app can
  reach to put it back. An app should not offer the button on that row at all.
- **One profile per name.** Adding a name the hub already knows is
  `409 wifi_network_exists`; changing a saved network's password is remove,
  then add — which is why the connected network's password cannot be changed
  from here either.
- **`hidden` is opt-in, and should stay that way.** It is for a network whose
  router does not announce its name, and it costs something: to find one, the
  hub calls the name out when it scans, wherever it is — NetworkManager's own
  reference calls those probes "distinctly recognizable on the air" — and a
  device heard asking for a network by name invites somebody to stand one up
  under that name and collect a handshake to attack the password offline.
  Marking every network hidden would join just as well, since a router that
  announces its name answers a probe for it too, and would pay that cost for
  every network to spare the rare hidden one a switch. An app should ask it as
  something a person can check from anywhere — *did you have to type its name
  to join it?* — because the network being added is usually one they are not
  in range of.
- **One change at a time.** `409 wifi_change_pending` while a request is written
  and unconsumed (a request nothing picks up within a minute is treated as
  abandoned), and after a `202` until that change's own result lands (two
  minutes at most), so a second change cannot write its result over the first
  before `GET` has reported it. `pending` is `true` for the whole of that. `409 wifi_change_failed` carries NetworkManager's own sentence in
  `detail` for the refusals that have no better name.

The move itself changes the hub's address, and that is the client's half. The
hub advertises `_gethome._tcp` with its `id` TXT record on whatever network it
joins, and its address there is a new DHCP lease — so an app has to find a hub
it has saved **by that id** and take the new address, rather than trust the one
it saved at the claim.

#### Following a hub to a new address (`POST /hub/proof`)

The `id` in an mDNS record and in `GET /hub` is public, and anything on the LAN
can announce it — so before an app writes a new address down, and before it
sends a token there, it asks that address to prove it is the hub:

```jsonc
// POST /hub/proof — no Authorization header
{ "nonce": "<64 hex, random per attempt>",
  "address": "192.168.1.60:8420",        // exactly the host:port the app dialled
  "tokenId": "<64 hex>" }                // sha256 of the raw sha256 of the token
// 200
{ "hubId": "…", "proof": "<64 hex>" }
```

`proof` is HMAC-SHA256, keyed by the **raw 32 bytes of sha256(token)** — which
is all the hub stores of a token — over the UTF-8 bytes of
`gethome-hub-proof\n<hubId>\n<nonce>\n<address>`. The app computes the same
and compares, in constant time. Three rules.

- **The hub signs only for an IPv4 address it holds right now, on the port
  the challenge arrived on.** That is what stops an impostor relaying the
  challenge to the real hub: the relayed `address` is the impostor's, which
  the real hub refuses, and rewriting it to the real hub's makes the proof
  cover an address the app never dialled. The port is checked as well because
  the host alone was not enough. Anything able to listen on another port of
  the hub's own machine could otherwise relay a challenge naming `<hub>:9999`
  and be signed for.
- **No answer but a valid proof moves an app.** `403 proof_refused`, a `404`
  from a hub older than this route, a timeout and a proof that does not match
  all mean "not proven", and the app keeps the address it has. There is no
  capability on `GET /hub` for this on purpose: the address in question is the
  one that cannot be trusted to say so.
- **Nothing secret travels.** `tokenId` is a one-way function of the stored
  hash, and the nonce and address are the app's own. The token goes to the new
  address only after the proof has matched.

### The Zigbee join window

`POST /zigbee/permit-join` opens the network for `seconds` and the hub owns
what happens next. Three things follow from that, and a client should not
reimplement any of them.

**Any member may open one**, and every open and close is written to the
activity log with their name on it — see the roles note under
[REST routes](#rest-routes).

**A window is made of grants.** The Zigbee protocol carries a permit-join
duration as a uint8 of seconds, so **254 is the most a single grant can last**.
A longer window is several grants, re-issued by the hub, with the last one
*sized to land exactly on the deadline* rather than overshooting it. Asking for
900 is therefore fine; asking a hub older than this field for anything past 254
is a 400, so treat `zigbee.permitJoin` being present as the capability check.

**Zigbee2MQTT is the authority.** The hub reconciles against `bridge/info`, so
a window somebody opened from Z2M's own UI is adopted and reported, and a
`permit_join: false` closes ours whatever we intended. It fails closed: a hub
that restarts mid-window leaves at most one grant running and nothing renews it.

**The state is on `GET /hub`, not only on the event stream.** An app that has
just been opened, or has just reconnected, has no other way to learn it — which
is how gethome studio came to draw "Close Network" over a network that had shut
two minutes earlier. `permitJoin` frames repeat every five seconds while the
window is open, which is the right rate for a network message and the wrong one
for a countdown; drive the seconds from a local clock and re-sync on each frame.

### What a chat message can carry (`model`, `effort`, `attachments`)

The four routes that take a message — `POST /assistant/chat`,
`POST /assistant/chat/:id/messages`, `POST /automations/chat` and
`POST /automations/chat/:id/messages` — take three more fields beside
`message`, **all optional**: an app that sends none of them sees exactly what it
always did.

```json
{
  "message": "what is this, and can it be dimmed?",
  "model": "claude-sonnet-5-6",
  "effort": "low",
  "attachments": [
    { "type": "image", "mediaType": "image/jpeg", "data": "<base64>",
      "ref": "7F1C…", "width": 1280, "height": 960 }
  ]
}
```

**Ask `GET /hub` for `chat` before sending any of them.** An older hub's schema
has never heard of them, and zod strips what it does not know — so the request
*succeeds*, the photo never reaches the model and the conversation never moves
model, with nothing on the way back to say so. The block also carries the bounds
to draw: `efforts` (the whole vocabulary, `["low","medium","high"]`) and
`images: {maxCount, maxBytes, mediaTypes}` — `maxBytes` per photo, decoded.

- **`model`** — an agent model id from `GET /settings/ai`'s `choices`. It
  applies to **this conversation and nobody else's**: the home's own setting
  for that agent (`PATCH /settings/ai`'s `assistantModel` on the assistant's
  two routes, `automationsModel` on the automations agent's) is untouched. A
  message that names the model already answering changes nothing; one that
  names another moves the conversation onto it when its turn begins — a fresh
  provider conversation, primed with the record of everything settled by then
  (an answer written after this message was taken included, a message still
  queued behind it not, and all of it rather than a tail — what the
  conversation it replaces remembered), because a vendor's history is not
  something another model will take. What that costs is
  what a [revived conversation](assistant.md#two-agents-one-runtime) loses: the
  model's reasoning and an outstanding question. **A message that names no model
  leaves the conversation on what it is running**, live or revived (a revived
  one reopens on the model the newest message that named one asked for, while its
  key is usable — otherwise on that agent's setting). To
  go back to the home's choice, send the id that agent's setting resolves to.
  **A retired id runs as the model that replaced it**, on this field and in a
  revived conversation alike: a chat put on Sonnet 5.5 carries on on Sonnet 5.6,
  and the message's own row (`data.model`) names the model that ran. An older
  hub refused one with the `409` below, so an app should still re-read `choices`
  when it meets that code. An id this hub never ran, or
  a model whose vendor has no usable key while the other vendor's does, is
  `409 {error: "model_unavailable", detail}` — refused **before** the message is
  taken, so nothing is written for a turn that would not run. A home with no
  usable key at all gets the conversation's own refusal instead.
- **`effort`** — `low`, `medium` or `high`: how hard the model works on **this
  round**. A message that names none runs at the home's own word for that agent
  (`GET /settings/ai`'s `effort` on the agent's block, `medium` unless somebody
  chose another), read when its turn begins — so a later message does not
  inherit an earlier one's. A spoken round keeps its own `low` whatever a typed
  one last asked for. Anything else is a 400; an older hub ignores it and runs
  at `medium`. The `ai_runs` row records what the round actually ran at.
- **`attachments`** — up to `maxCount` photos, each `{type: "image", mediaType,
  data, ref?, width?, height?}` with `mediaType` one of `mediaTypes` and `data`
  standard base64 of at most `maxBytes` decoded. `message` may then be empty —
  a photo on its own is a message — but a message with neither words nor a
  photo is still a 400. The four routes take bodies up to about 8 MB (four
  photos at the ceiling with every `/` escaped as `\/`, the way Apple's JSON
  encoders write them by default), the two photo routes (`POST /room-pictures`,
  `POST /devices/:id/portraits`) up to 12 MB, and every other route Fastify's
  1 MB default. **The hub holds about one message at the ceiling at a time**:
  a message is acknowledged at once and its photos wait with its turn, so a
  message whose photos would take what is held across every conversation past
  `maxCount` × `maxBytes` (as base64) is `409 {error: "photos_busy", detail}`,
  refused **before** anything is taken — send it again once the answer before
  it has arrived. Words alone are never refused for it, and a photo the app has
  downscaled to a few hundred kilobytes never meets it.

**A photo is sent to the model for that one round, and kept on the hub only
where its sender asked** — `keepPhotos: true` on the message, which an app sends
only where `GET /hub` has `photos` and the person has [switched keeping their
chat photos on](#photos-the-hub-keeps) — and then as a file, for the 14 days the
conversation is kept, never in a row or a run. The answer carries
`photosKept: {kept, reason?}` whenever it was asked. The person's row records
what each photo *was* —
`data.attachments: [{type, mediaType, ref?, width?, height?, bytes, kept?}]`,
`ref` echoed so an app can draw its own copy, `kept: {id}` where the hub has
one — and never its bytes; once the round is
over the hub rebuilds the conversation from its transcript so the provider
history stops holding the picture — closed or not, before any message queued
behind it runs — and that record says a photo was sent and is no longer
available. So a conversation read back on another device, or after a
restart, has the row and not the picture: fetch `GET /photos/:id` where the
attachment carries `kept`, and otherwise draw a placeholder when the app has no
copy of its own under that `ref`. Keeping changes none of this: the model is
sent the photo with its own round and never again.

### Cards in a conversation (`draws`)

An app that draws [panels](#panels) in a conversation says so on every message:
`"draws": ["panel"]`, on the routes above, on the panels agent's, and on
`POST /assistant/voice/session`. `GET /hub`'s `chat.draws` lists what this hub has
for such an app; one without it strips the field.

**The app says what it can draw, and the hub never guesses.** With it, the
assistant can show a small live card (a row of `role: "panel"`) and hand a job to
the panels agent. Without it there is neither, and the model is told exactly what
it was before there were any — so an app from before cards never meets a row it
has no face for, or a question from an agent it has no page for. A word this hub
has never met is let through and does nothing.

**A `panel` row** is a card: `data: {place, panelId, version, title, height,
problems, uses?, deviceName?, note?}`, to be loaded from `GET …/versions/:version/files/`
— an answer pinned to the version it was given with, however the panel changes
afterwards. `uses` is the devices and scenes that version names, which is what its
page is handed, and absent for a device's own. `text` is the same panel said in words, for whatever draws none. It is
written **before** the words of its round, the order it happened in, and whatever
ended the round: a question, a stop, a vendor that failed. What the panels agent
makes is a draft, and the row does not say whether anybody has taken it up since:
ask `GET …/:panelId`. A card in the assistant's chat has `place: "chat"`, and
`POST /panels/chat/:panelId/keep` is how somebody keeps it.

#### A panel being drawn: the `panelDraft` frame

What makes a panel is the longest part of the round that makes it, so the markup is
sent as it is written, on the conversations' [opt-in stream](#opt-in-streams), to
the member whose conversation it is and nobody else:

```
{"type":"panelDraft","panelDraft":{surface,sessionId,callId,at,place?,panelId?,title?,html}}         being written
{"type":"panelDraft","panelDraft":{surface,sessionId,callId,at,place,panelId,version,title,height,problems,uses?}}   kept: load it
{"type":"panelDraft","panelDraft":{surface,sessionId,callId,at,dropped:true}}                        nothing was kept
```

`html` is **the whole of it so far, every time**, a few times a second at most and
less often the longer it is, so a missed frame leaves no hole. `callId` tells one
panel of a round from the next. The [`chatRound`](#what-it-missed-of-a-round-still-running-the-chatround-frame)
frame carries the newest of them as `drawing`.

### Stopping a round (`POST …/chat/:id/stop`)

`POST /assistant/chat/:id/stop` and `POST /automations/chat/:id/stop` stop the
round a conversation is running, part-way. No body, or an empty JSON object. **Ask `GET /hub` for
`chat.stop` before offering it** — an older hub answers the route 404.

**It answers at once, `200 {stopped: true}`**, and the round winds down at its
next safe point, saying so on the socket like any other turn: the `turn` frame
goes out, and the transcript is what to draw. `{stopped: false}` means no round
was running — including one that finished a moment before the stop arrived, so
a stop is never a promise that an answer was cut short. `409
{error: "not_your_conversation", detail}` is somebody else's conversation:
reading is shared home-wide, and stopping is the owner's, as continuing is.

What a stopped round leaves behind:

- **What reached the page is the answer.** The words the model had streamed are
  written as an ordinary `agent` row — and only the words: a thought cut off
  before its signature, or a tool call cut off half way through its input, is
  dropped rather than kept where it would break the conversation.
- **Then a `note` row with `data.stopped: true`**: `Stopped.`, or
  `Stopped. What was already done stays done.` when something had already
  happened — a device worked, a scene pressed, a job handed over, a rule saved.
  A stop takes nothing back. An app that has never heard of `stopped` shows the
  sentence, which is true on its own; one that has draws it quietly, as a stop
  rather than a failure. When the stop came before a word, the note is the
  first row the round wrote, so it carries `data.steps` and `data.tookMs`.
- **What was done before the stop is written down as it would have been.** A
  job the assistant had handed over is still a `handoff` card — and goes on,
  since it is the other agent's conversation now. A rule the automations agent
  had been told is saved is saved, and its `preview` card written.
- **What was not started never starts.** A command already on its way to a
  device finishes; the ones after it in the same reply do not run, and a
  question not yet put is withdrawn.
- **The conversation carries on.** The model is told on its next turn that its
  last answer was stopped, and a message sent while the stopped round ran still
  runs after it — a stop is about the round on screen, never the next one.
- **What it had spent is written down**, as a turn's spend always is. Neither
  vendor reports usage for a reply it never finished, so the share they had not
  counted is estimated from what had streamed — on the low side.

### A socket that missed a round (`answering`)

A message is acknowledged the moment it is taken and its round is answered on
the socket — the `step`, `thinking` and `delta` frames, and the `turn` frame
that says the transcript is ready to read again. **A round outlives the socket
that was watching it**: a phone put away mid-round has its socket torn down by
its own system while the round runs on here, writes its rows and announces
itself to nobody, so the app comes back to a conversation drawn as still
thinking over an answer it never heard about.

So `GET /assistant/chat/:id` and `GET /automations/chat/:id` carry
**`answering`**: `true` from the moment a message is taken until its round's
`turn` frame has gone out — a message waiting behind a running round counts as
well — and `false` otherwise, a conversation this hub holds no memory of
included, since a round runs only in memory. An app whose socket comes back
(`hello`) reads the transcript of each conversation it was drawing a round in:
`false` means the round has ended and the rows say how, which is everything the
missed `turn` frame would have led it to; `true` means the rest is still to
come, on the socket it has now. The route reads `answering` before the rows,
and a round stops counting only once its rows are written — at the instant its
`turn` frame goes out, not once whatever the hub tidies away after it is done —
so a transcript read after `false` always holds how the round ended, and a
`true` read by a socket that has already subscribed means that frame will reach
it. Read it **after** `subscribed`, for that reason. **Always present** — its
absence is a hub older than it, which can only be judged from the rows.

#### What it missed of a round still running: the `chatRound` frame

The frames of a round are increments — a `delta` is the next few words — so a
socket that comes back to a reply still being written has missed the words
written while it was away, and drawing the rest on would leave a hole in the
middle until the round lands. So the moment a socket subscribes to
`automations`, before anything else of the conversations, it is sent one
`chatRound` frame for every round running in its member's **own** conversations
— narrowed by `hub.ai`, and `automation.manage` for the automations agent's,
like the frames, and never sent to a key:

```
{"type":"chatRound","chatRound":{
  "surface":"assistant", "sessionId":"…", "at":"…", "elapsedMs":8400,
  "since":"<the newest row the agent had written when the round began>",
  "answering":"<the person's row it answers>",
  "steps":[{"text":"Thinking","kind":"thinking","detail":"They want the desk lamp on."},
           {"text":"Looking at the lamps","kind":"reading"},
           {"text":"I'll switch it on.","kind":"said"},
           {"text":"Switching the desk lamp on","kind":"acting","detail":"Desk lamp"}],
  "reply":"Done — the desk", "workedMs":6100}}
```

It is the round **as its frames left it**, folded the way a client folds them:
`steps` exactly as the round's first row will store them (`data.steps`, without
`done`) — the reasoning hung on the step it was produced under, narration a
round wrote before going back to work as a `said` step — `thinking` the
reasoning that has arrived since the last step, and then either `reply`, the
reply from its first word with the `workedMs` its first `delta` carried, or,
while the round is back at work, `held`: the words it paused on, which a client
keeps where the reply goes until new ones arrive. `elapsedMs` is how long the
round has been running, for a client starting its clock from here.

**It comes ahead of every frame still to come**, in the same tick the listeners
go on, so the frames carry on from exactly where it leaves off — nothing missed
and nothing twice: draw it, then apply the frames as ever. **`since` says whether
it is the round you were drawing**: a round that ended while you were away wrote
its rows before this one began, so a `since` your copy of the transcript does
not hold means the round on your screen is over — read the transcript again and
draw this one as a round of its own; absent, this is the conversation's first
round. A round that has begun writing its answer is not sent: its `turn` frame
is the next thing to hear. A frame `type` of its own rather than a phase, for
the `chatTitle` reason — every shipped iOS build reads a phase it has never met
as `turn` — so a client that does not know it drops it and is where it was
before.

### When a round fails, and asking it again (`POST …/chat/:id/retry`)

<a id="asking-a-failed-round-again-post-chatidretry"></a>

A round that could not be answered ends in a `note` row, as it always has —
and the note now says **which model failed and why, in words somebody can act
on**, where it used to relay the provider's status and JSON. Its `data` says
what can be done about it:

```json
{
  "failure":  { "provider": "openai", "model": "gpt-6.2-sol", "kind": "billing", "messageId": "…" },
  "switchTo": { "model": "claude-opus-5-6", "label": "Opus 5.6", "provider": "anthropic" }
}
```

- **`failure.kind`** is an open word: `billing`, `usage_limit`, `rate_limited`,
  `auth_failed`, `overloaded`, `network`, `aborted` (the round ran out of
  time), `refused` (the model declined), `unavailable` (the model asked for
  cannot be run here right now) and `failed` (anything else, in the provider's
  own words). An app that meets one it has never seen still has the sentence.
  `failure.transient: true` says the same model may well answer if simply
  asked again — a busy vendor, a dropped connection, a round that ran out of
  time — and is absent where asking again would meet the same answer.
- **`failure.messageId`** is the person's message the round was answering,
  which is the one a retry answers. It is not always the row just above the
  note: a message sent while the round ran is written at once, ahead of the
  note. Absent on a note written before the field was.
- **`switchTo`** is the **other vendor's** agent model **on the tier the
  failed one was on** — the most capable, the recommended, the quicker one at
  half its price, the quickest: GPT-6.3 Astra and Fable 5.2, GPT-6.2 Sol and
  Opus 5.6, GPT-6.1 Terra and Sonnet 5.6, GPT-6 Luna and Haiku 5.5, each
  offered for the other — so a chat put on the cheaper model is not answered
  again at four times its price. Where the other vendor offers two models on
  that tier the nearer in price is offered, and where it offers none the
  nearest tier's; a retired model is read as the one that replaced it, and an
  id this hub never knew gets the other vendor's default. Which model it is
  may change with any hub build, as models come and go: read it, never infer
  it.
  Present only when this home has that vendor's key. Always the other vendor,
  never another model of the same one: credit, a key and capacity are the
  vendor's, so the same account meets them again, and a refusal is the one
  case a different vendor's model may genuinely answer differently. A turn that ran into its
  cost cap or out of rounds writes a note without `failure` — another model is
  not the answer to either.
- **A declined message stays in the transcript and leaves the model's
  memory.** The conversation is rebuilt without it and its note — and so is
  every record it is rebuilt from later, until the message is answered again —
  so the next message is not read beside it, and declined for it. The model is
  told only that a message was declined and what that round had already done.

**`POST /assistant/chat/:id/retry`** and **`POST /automations/chat/:id/retry`**
answer the failed message again: `{model, effort?, attachments?}`, with
`model` required — `switchTo.model` for the offer, or `failure.model` to try the
same one again. Ask `GET /hub` for `chat.retry` before offering it, as well as
reading the note: a transcript outlives the build that wrote it, and a hub put
back to an older build keeps the notes and has no route. Then:

- **No second message.** The person's row is already there; the turn runs on
  it, the note stays as the record of what failed, and
  `data.retried: {model, effort?}` is written onto the note once the
  conversation for it is open — where the conversation went next, which is
  what a conversation revived after a restart reads (the newest of the
  person's rows naming a model, or of the notes carrying `retried`), and what
  an app draws the change of model from. An `amend` frame (`text: "retry"`)
  tells a phone already showing the note. A model that cannot be started
  writes a note of its own instead (`failure.kind: "unavailable"`, naming the
  same message), and that newer note is the one to ask again from.
- **It answers at once, `202 {sessionId, retrying: true}`**, and the turn runs
  off the request like any other, saying so on the socket.
- **On a conversation opened for it**, even on the same model: whatever the
  failed round left in the vendor's history is not something to carry on
  from. The model is told the message was asked before and the model it went
  to could not answer it — **and what that round had already done**, when it
  had worked a device, pressed a scene or handed a job over before failing (a
  step marked `done`; never one the home refused), with the instruction to
  check before doing any of it again.
- **Photos are the app's to send again** in `attachments`, exactly as with the
  message: a retry never reads what the hub kept for the person, so a photo
  goes to a model only when an app sends it. A message whose photos do not come back is
  sent with a line telling the model they are no longer available.
- **Only the newest failure, and only once at a time.** `409
  {error: "nothing_to_retry", detail}` when the note is not the conversation's
  last row, or a message of the person's was written between the one it names
  and the note (it has moved on), or a retry of it is already running — a
  double tap, or two of somebody's phones, never runs the message twice. A
  retry accepted while another turn was still to run is asked again when its
  own turn comes: if that turn answered in between, the retry is let go, and
  the `turn` frame takes the wait down with nothing written.
  `409 not_your_conversation` for somebody else's, `409 model_unavailable` for a
  model this home cannot run, `409 photos_busy` for photos past what the hub
  can hold at once, `410 conversation_ended` for a conversation with no
  transcript left.

**Anthropic's own refusals are asked again before any of this.** Every Claude
request the hub makes opts into server-side fallback (`fallbacks: "default"`):
a request the model's safety classifiers decline is run again on the Claude
the API recommends for that kind of refusal, inside the same call. A round
answered that way says so in its working — a step with `kind: "handover"`,
*Answered by Opus 4.8* — since the header names the model somebody chose. Only
a refusal the whole chain declines reaches a note.

### The AI settings answer

`GET /settings/ai` carries every flat field it always did — an app that predates
the second provider reads exactly what it read before — plus a per-provider half:

```json
{
  "provider": "anthropic", "model": "claude-opus-5", "hasKey": true,
  "enabled": true, "legacySubscriptionToken": false,
  "status": { "lastRun": { "at": "…", "ok": true, "costUsd": 0.33, "model": "claude-opus-5-6" } },

  "anthropic": { "hasKey": true,  "model": "claude-opus-5" },
  "openai":    { "hasKey": true,  "model": null },
  "mappingChoosable": true,

  "providers": {
    "anthropic": { "hasKey": true, "model": "claude-opus-5-6",
                   "models": [ { "id": "claude-fable-5-2", "label": "Fable 5.2", … },
                               { "id": "claude-opus-5-6", "label": "Opus 5.6",
                                 "note": "Thorough, at half Fable’s price.",
                                 "recommended": true } ] },
    "openai":    { "hasKey": true, "model": "gpt-6.2-sol",
                   "models": [ { "id": "gpt-6.3-astra", "label": "GPT-6.3 Astra", … },
                               { "id": "gpt-6.2-sol", "label": "GPT-6.2 Sol", …, "recommended": true } ] }
  },
  "mapping":   { "provider": "anthropic", "choosable": true, "enabled": true },
  "assistant": { "model": "claude-opus-5-6", "provider": "anthropic", "choosable": true,
                 "models": [ { "id": "claude-fable-5-2", "label": "Fable 5.2", … },
                             { "id": "claude-opus-5-6", "label": "Opus 5.6",
                               "note": "Best when it has to work things out, …", "recommended": true },
                             { "id": "claude-sonnet-5-6", "label": "Sonnet 5.6",
                               "note": "Quicker, and half the price of Opus 5.6." },
                             { "id": "claude-haiku-5-5", "label": "Haiku 5.5", … } ],
                 "choices": { "anthropic": [ { "id": "claude-fable-5-2", … },
                                             { "id": "claude-opus-5-6", … },
                                             { "id": "claude-sonnet-5-6", … },
                                             { "id": "claude-haiku-5-5", … } ],
                              "openai":    [ { "id": "gpt-6.3-astra", "label": "GPT-6.3 Astra", … },
                                             { "id": "gpt-6.2-sol", "label": "GPT-6.2 Sol", … },
                                             { "id": "gpt-6.1-terra", "label": "GPT-6.1 Terra", … },
                                             { "id": "gpt-6-luna", "label": "GPT-6 Luna", … } ] } },
  "automations": { "model": "gpt-6.2-sol", "provider": "openai", "choosable": true, "models": [ … ], "choices": { … } },
  "panels":      { "model": "claude-opus-5-6", "provider": "anthropic", "choosable": true, "models": [ … ], "choices": { … } },
  "portraits": { "model": "gpt-image-2.6-flare", "maxPerDevice": 6, "budgetBytes": 314572800 }
}
```

(That home chose Opus 5 before this build retired it: the flat `model` is the
column as it was written, while everything under `providers`, `assistant` and
`automations` is what will run.)

A few things an app should not work out for itself.

**The model list is the hub's.** `providers.<name>.models` carries the id, a
label a person reads, a one-line note and exactly one `recommended`. **Every
model entry the hub offers** — in `providers.<name>.models` and in each agent
block's `models` and `choices` alike — carries `images: true` when the model
reads a photo sent with a chat message (every model offered to the agents
today); absent means no, so an app never ships its own list of which models
can see. A chat's photo button reads it from the `assistant`/`automations`
entry for the model that will answer — not from recognition's list, which
offers fewer models. This is the
`GET /permissions` rule applied to models: ids and tiers move, and an app that
shipped its own list would offer one this hub refuses or miss one it accepts.
The list the hub *accepts* is deliberately longer than any it *offers* — every
model it has ever run is still taken, so a hub already set to an older model
keeps working rather than being told its setting is invalid, and a run recorded
months ago still prices and names correctly when its log is read back. That is
the whole of what an app needs to add or retire a model without a release: the
ids, the labels and the notes all come from here.

**Draw the lists as one picker across both vendors.** Each list's notes are
written to be read side by side with the other vendor's — "OpenAI’s most
capable, at five times Sol’s price" rather than "the most capable" twice in one
menu. Where a vendor is not usable, an app still has its list (to show what a key
would unlock) but should not offer it as a choice: `mapping.choosable` and each
agent's `choosable` are the hub saying there are two real vendors to choose
between. A picker whose lists hold one model in total is a statement, not a
question — say which model spends the home's money even when there is nothing to
pick.

**Recognition offers strong models only.** `providers.<name>.models` answers
"which model reads a device's exposes tree", and it never offers a tier cheaper
than its default. The cheaper tier was retired from it after it produced
descriptors the hub had to reject and one that named `custom` as an outlet's
primary capability — a paid run whose result was a tile with no control on it,
cached against the device *model* for ever. That argument is about *cheaper*
models, so OpenAI offers GPT-6.3 Astra above GPT-6.2 Sol (the default) and
Anthropic offers Fable 5.2 above Opus 5.6 (the default). Writing it is
`anthropicModel` / `openaiModel`, with `mappingProvider` beside it when the
vendor changes too — one `PATCH` carries both, and the hub writes the models
before the vendor so neither half is refused for the other. Send the vendor only
when it actually changes: a one-key home that stores one has pinned it, and
adding a second key later no longer moves recognition to the default vendor.

**`model` is what will run, not what is stored — and a retired model is
succeeded.** Every model the hub has known carries the model that replaced it
(Opus 5 → Opus 5.5 → Opus 5.6; Sonnet 5 → Sonnet 5.5 → Sonnet 5.6; Fable 5.1 → Fable 5.2; GPT-5.6 Sol
and the `gpt-5.6` alias
→ GPT-6 Sol → GPT-6.1 Sol → GPT-6.2 Sol; GPT-6 Astra → GPT-6.2 Astra → GPT-6.3
Astra; GPT-5.6
Terra → GPT-6.1 Terra — a tier keeps its
tier), and a stored choice counts only while it is still offered: otherwise the
hub runs the first model along that chain which is, and only where there is none
the vendor's default. That is per list: recognition offers no Terra, so a
recognition setting of GPT-5.6 Terra walks off the end of its chain and runs
GPT-6.2 Sol, the default. A successor is always the same vendor's — the vendor
was a choice somebody made, the retired id
was not. **This is resolved on every read and never written back**, which is
what makes an update all it takes and a rollback harmless: the previous build,
which `install.sh` falls back to when a new one fails its health check, reads
the column exactly as it always did. The flat `model`, `anthropic.model` and
`openai.model` are those raw columns and have never been what runs; nothing
should draw them.

**`assistant` and `automations` are a different question from `providers`, and
they are offered a different list.** Those two answer "which model answers in
the assistant" and "which model writes the home's rules", and the lists differ
because the trades do. A conversation is many small rounds, read the moment they
arrive and answered with another message when the reply is poor — so what a
round costs is a real choice, and those lists add the cheaper tiers (Sonnet 5.6
and Haiku 5.5, GPT-6.1 Terra and GPT-6 Luna). Write them with
`PATCH /settings/ai {assistantModel}` and `{automationsModel}`; `null` clears
either back to the default. As above, both
`model` fields are what will **run**, and a retired id resolves to its
successor rather than being refused.

**Each block also carries the home's effort for that agent**: `effort`, how hard
it works on a typed round nobody chose an effort for, and `efforts`, the words it
may be (`["low","medium","high"]`, the list a chat message is validated against).
`effort` is `medium` on a home that never chose one, which is what every typed
round ran at before the field existed. Write it with `PATCH /settings/ai
{assistantEffort}` and `{automationsEffort}`; `null` puts it back on `medium`.
**It is a default and nothing more**: a message that names its own `effort`
[runs at that](#what-a-chat-message-can-carry-model-effort-attachments), a spoken
round still answers at `low`, and the home's word is read when each turn begins,
so a change reaches the next round of a conversation already open. **Unlike the
model fields it is validated** — a model id is resolved to what will run, while
an effort goes onto the wire as written, so a word a vendor does not take is
refused here rather than in somebody's conversation. **Its presence is the
capability**: an older hub answers without it and strips the two PATCH fields
without a word, so an app offers the control only where it finds `effort`.

**The two agents are offered the same list and choose separately**, which is the
point of them being two blocks: answering questions about the house and writing
the rules it runs by itself are different jobs, and a home may want to spend
differently on them. `automations` used to read `providers.anthropic.model`, the
*mapper's* choice, which never showed because that list offered one model and
Sonnet was not on it, and was one added choice away from making "which model
recognises a device" silently decide "which model writes a rule".

**And either agent runs on either vendor, so each block carries four fields
rather than two.** `provider` is who answers; `models` is **that provider's**
list, which is what an app a version behind draws its picker from — so a hub
that has grown a second provider never hands such an app a list mixing two
vendors it has no control for; `choices` is the whole table, keyed by provider,
for an app that knows about both; and `choosable` says there is a decision here
at all. **An agent's `choosable` is narrower than `mapping.choosable`**: both
vendors have to be ones a conversation can authenticate as, so a stored Claude
*subscription token* beside an OpenAI key counts for the mapper's picker (it is
a stored key) and not for an agent's (no conversation can run on one).

**There is no `assistantProvider` to write, and that is deliberate.** Model ids
do not collide across vendors, so the provider is *derived* from the model and
one column says both things — a provider picker writes that provider's default
model id. A second stored field would be a second thing to disagree with the
first. **And the resolution is key-aware**, which is the half a list-only
version gets wrong: a home that has only ever had an OpenAI key still has
`claude-opus-5-6` stored — it is the default and nobody chose it — so a stored
choice counts only while its provider has a usable key, and otherwise falls back
to the provider that does, at that provider's default. A stored Anthropic
*subscription token* is not a usable key here, since the loops authenticate with
an API key.

**`provider` and `mapping.provider` are the same answer**: which provider would
recognise a device right now. With one key there is no choice to make; with two,
the home's stored choice decides, and `mapping.choosable` is what an app shows
its picker on. A stored choice only counts while that provider still has a key,
so clearing a credential moves the answer rather than leaving the hub pointed at
something it cannot authenticate.

**`hasKey` is "can the agent run at all"** — either credential — because that is
the question `409 ai_not_configured` answers. Whether *Anthropic* is configured
is `providers.anthropic.hasKey`.

**`enabled` is device recognition's switch, and nothing else's.** Off, the
hub does not ask a model about a device it cannot place — automatically, or by
`remap` and `repair`, which answer `409 ai_disabled`. It defaults to on, and the
credential survives it: "stop spending my money on this for now" and "forget my
key" are different requests. **The assistant, the automations agent and the
voice do not read it.** They did for a while, answering `409 ai_disabled` too,
which meant a home that switched recognition off to save money could no longer
talk to itself — under a switch both apps had always labelled as recognition's.
Whether a phone may send anything at all is the app's own question, asked
before a message leaves it. Rules already written never depended on it
(`src/automations/` has no idea the agent exists), and portraits were never
gated on it: nobody draws a portrait by accident.

**`mapping.enabled` repeats it, and its presence is the capability.** The flat
`enabled` is what every app already reads and writes, so it stays; the copy in
recognition's own block tells an app that this hub asks the switch before
recognition alone. A hub without it is one that still pauses both agents and
the voice with the switch, and an app talking to one has to say so rather than
send a message into a refusal. `PATCH {enabled}` is still how it is written.

Key material is never returned, by any route, in any field.

### Device portraits

A portrait is the picture the apps float on a device's page, and it is the
**house's**: everybody in the home sees the same kettle, so it is drawn once on
the hub and stored there rather than on whichever phone asked for it. The hub
already knows the device's canonical `kind`, so a caller sends nothing but
"draw this device", optionally with a photo to restyle — which is also what
keeps two apps from producing two different-looking homes.

Drawing needs an **OpenAI** key (`gpt-image-2.6-flare`, the fast half of
OpenAI's 2.6 pair, which supports transparent backgrounds and is used for a
clean cut-out).
Recognition may be running on Anthropic at the same time, which is why the
refusal is `openai_not_configured` rather than `ai_not_configured`.

The bytes are files under `<data>/portraits/`, not rows: a 1024² transparent PNG
is a megabyte or two, and putting that through SQLite's WAL is the write
amplification the whole store is arranged to avoid. The row is the record of
one, and the file is deleted with it.

**Two bounds and a floor**, the shape every other store here has. Six per
device; 300 MB per hub, sweeping oldest-first; and a refusal to draw at all
below 500 MB of free disk — filling the card the home runs on is a far worse
outcome than not getting a picture. **A selected portrait is never evicted**: it
is the one on screen. Drawing takes the selection, so the newest is always the
one the home is looking at.

`selected: null` while portraits exist is a **state, not an absence** — it means
somebody chose the procedural sphere over every picture they have, which the
apps have always offered and which would otherwise need a field of its own.

Drawing is serialised hub-wide (`409 portrait_busy`) and synchronous: the
request is held for the minutes an image takes, which is what lets an
app run one uninterrupted animation from "reading your photo" to the finished
portrait. If the phone gives up or walks out of range the hub finishes, stores
and announces anyway — nothing is lost but the animation. Every change
broadcasts `{"type":"portraits","deviceId"}` to every socket, because the phone
in the next room is looking at the same device.

Only the *drawing* is written to the activity log (`device.portrait`). Choosing
between portraits and deleting one are restyles, and a restyle is not what
somebody reads the log for a week later — the same line `rooms.icon` holds.

**What a drawing cost goes in `ai_runs`, and who asked goes on the picture.**
They are two questions with two lifetimes, which is why they are stored in two
places rather than one.

A portrait is the third thing that spends the home's money on AI, so every
drawing writes one `ai_runs` row (`kind: "portrait"`, `adapter: "portraits"`)
beside the mapping runs and the conversations — the price, the wall-clock
`durationMs` and the model, in the one table whose whole argument is that *what
did this home spend on AI* is a single question and three tables would be three
screens answering it. `portraitId` links the row to the picture it bought, the
way `automationId` links a chat's row to the rule it wrote; `exposesHash` is
empty, that column being about a device model. A **failed** draw is recorded
too, with the provider's own `errorKind` and sentence, because it is what
answers "why did nothing happen" a day later — and it buys no picture, so
`portraitId` is null.

The price is read off the provider's own `usage`, never estimated from the size
and quality we asked for: 2.6 bills per token, so the response is the only thing
that actually knows. When it reports none, `costUsd` is **absent rather than
zero** — `$0.00` is a claim and "nothing was reported" is the truth, the line
`ai_runs` already holds for a conversation whose spend row has been pruned. And
when the response gives no `input_tokens_details`, the whole input is priced at
the dearer image rate, since there is then no way to tell a prompt from a
reference photo and an estimate that reads low is the one that surprises
somebody.

Per-portrait spend is therefore answerable only while that run row lives:
`ai_runs` keeps the last 250 runs of every kind, and a chat writes one per turn,
so a picture can outlive its own price. That is the same trade the conversations
already make, and it is the reason **`drawnBy` is on the portrait row instead**.
The drawing is in the activity log with the member on it, but that log is bounded
at 5 000 rows and 30 days while a portrait has no age bound at all — so the log
is not where "who drew this" can be read from a season later. The member's *name*
is copied beside the id for the activity log's own reason: the column carries no
`ON DELETE` action (SQLite gives an `ALTER TABLE` column none — the
`invites.member_id` situation), so the id may point at somebody who has since
been removed, and the row read next week is all that is left of them.

### Panels

A panel is a card made for one home: on a device's page, on the home's own, or
in a conversation. [panels.md](panels.md) is what one is, what it is made of and
how one gets made; this is the wire. It is the **house's**: everybody sees the
same one.

**One collection for every kind and every place.** A panel stands in a *place* —
a device's id, `home`, or `chat` — and its id is unique there, whatever `kind` it
is, so an app can key anything it remembers about a panel on the two together.
`kind` says how the apps draw it: `web`, a few files run in a sandbox, is the
only one today. `GET /hub` answers `panels: {perDevice, home, versions,
dataBytes, kinds, kit: {version, sha256}, agent}`: how many of each it keeps, the
kinds with their own bounds, the design kit it serves, and that it makes panels
itself in conversation. **Presence is the capability**, field by field: a hub from
before versions has only `perDevice` and `kinds`, and answers `404` to the rest.

`PUT /devices/:id/panels/:panelId` makes one, or a new version of the one there:

```json
{
  "kind": "web",
  "title": "Climate",
  "note": "Bigger numbers",
  "files": [{ "path": "index.html", "dataBase64": "PGdoLXN0YXQgc2lnbmFsPSJ0ZW1wZXJhdHVyZSI+…" }],
  "draft": true
}
```

`index.html` may be a whole page, which is served exactly as it was written, or
only what goes in one — the design kit's elements, with styles and scripts of its
own if it has any — which the hub gives its page. JSON with base64 files rather
than an archive, as a portrait takes its photo: no archive library on a 512 MB
board, and every byte is checked as it is decoded. **A panel is code that runs on
every phone in the house**, so the hub bounds a `web` one before it stores
anything:

- an id of lowercase letters, digits and dashes, up to 40;
- a title of 1–60 characters and a height of 60–1200 points — a guess at how
  tall it is, for the moment before it says; 240 when absent;
- at most 64 files and 512 KB decoded, `index.html` among them;
- every path at most three folders deep, each part letters, digits, `.`, `_`
  and `-` with nothing hidden and no `..`, and of a type the hub serves —
  html, css, js, json, txt, svg, png, jpeg, gif, webp, woff2 — and none under
  `_app/` or `_kit/`, which are the app's and the kit's inside a panel;
- strict base64, no path twice, and no name that is both a file and a folder
  (`a.js` beside `a.js/b.js`).

Any of those is `400 invalid_panel` with a sentence saying which, in `detail` and in `message`; a `kind` this
hub doesn't keep is `400 unsupported_panel_kind`, its own answer, so a client that
skipped `panels.kinds` learns the hub is older than the panel. Past them a device
holds six panels and the home sixteen (`409 too_many_panels` — a new version is
not another), the hub 24 MB of them together (`409 panels_full`), and nothing is
written with less than 64 MB of disk free (`507 storage_low`): a full card stops
the home, and a missing panel does not.

**`problems` says what is wrong with it, and never refuses it**:
`[{level, where, message}]`, `error` for what will not work here — a signal this
device hasn't got, a script that doesn't parse, a request to a network that isn't
there — and `warning` for what will not look right. They are for whoever wrote it.

**Versions.** Every write is one, and the last ten are kept. `draft: true` keeps
it on nobody's page: `GET …/versions/:version/files/` is how it is looked at,
`publish` shows it, `DELETE …/draft` lets it go, and a second draft takes the
first one's place. `restore {version}` goes back, as a new version. A panel that
is only a draft is in no list, and answers `GET …/:panelId` with `draft` equal to
its `version`.

**An identical upload writes nothing**: `changed: false`, no write to the card, no
activity row, no frame, which is what lets a tool install on every run and cost
nothing. A real change writes one `device.panel` or `home.panel` activity row and
sends every socket that device's `deviceUpserted` frame, or, for the home's own,
`{"type":"homePanels","panels":[…]}`. A draft writes no row and tells nobody.

**A panel is served from its manifest.** `…/files/<path>` looks the path up in
what was stored — never on the filesystem — so nothing but the panel's own files
can come out of it, whatever else is on the disk. Every answer carries its type
with `X-Content-Type-Options: nosniff`, `Cache-Control: no-cache` with a strong
`ETag` (`304` on `If-None-Match`), and a `Content-Security-Policy` that allows no
network at all. Reading is the floor: a panel is part of the page, and a guest
whose page could not draw it would be looking at a different home. What it may
*do* once it is on a phone — reach no network, command only the devices it is
for (`uses`, on the home's and a chat's) — is the apps' to enforce, in their
panel host.

**What a panel remembers** — a target, a list of chores — is `data` on it, four
kilobytes of JSON for everybody in the home. `PUT …/data` writes it and
`{"type":"panelData","place","panelId","data"}` tells the other phones.

A device's panels go with it. What a chat showed goes after the fortnight its
conversation is kept for, unless somebody kept it.

### Cameras

A camera is a capability **the hub derives**, never one a device declares. An
MQTT device announces the streams it serves on a retained
`gethome/device/<id>/camera` topic (see
[mqtt-integrations.md](mqtt-integrations.md#cameras)), and the hub adds `camera`
to that endpoint's `capabilities` and writes its state:

```json
"camera": { "streams": [
  { "id": "still", "kind": "snapshot", "label": "Still", "width": 640, "height": 480 },
  { "id": "live",  "kind": "mjpeg",    "label": "Live",  "width": 640, "height": 480 }
] }
```

Declaring it would have been simpler and wrong: a hub from before cameras
refuses a discovery document that names a capability it doesn't know — the whole
document — so a camera that declared one would not be a device at all on most
of the hubs it meets. Derived, the same board is a camera on this hub and a
plain device with a flash LED on an older one.

**There are no addresses in the state.** Where a camera sits on the LAN stays
on the hub — in memory, rebuilt from the retained topic after a restart — and an
app fetches through the hub, by the names the state gives it:

- `GET /cameras/:deviceId/:endpointId/:streamId/snapshot` — one `image/jpeg`,
  `Cache-Control: no-store`;
- `GET /cameras/:deviceId/:endpointId/:streamId/mjpeg` —
  `multipart/x-mixed-replace; boundary=gethomeframe`, one JPEG per part, for as
  long as the request is held open. Each part is written whole when its frame
  arrives — the boundary line, `Content-Type: image/jpeg` and `Content-Length`,
  the JPEG, a line end — so a picture can be shown as soon as its last byte is
  read, by its length or by its own markers, without waiting for the next
  boundary. The response carries `X-Content-Type-Options: nosniff`, and an
  Apple client depends on it: without it `URLSession` sniffs each part's type
  and holds a part under 512 bytes until the next frame's bytes arrive. A
  stand-in for the hub in an app's tests has to send the header too, or it
  shows a one-frame lag the hub does not have.

Both need `camera.view`, for a member or for an [API key](#api-keys) given it.
A stream that isn't announced, or is the other kind, is `404 camera_not_found`.
**A live stream ends when the access behind it does**, since it is authorized
once, when it opens: revoking its key or removing its member hangs it up at
once, and a key that expires, is paused or loses `camera.view` — or a role that
loses it — is sent no further frame and hung up instead. The app sees the
response end, and asking again is answered the way any request with that
credential is.

**What the hub will fetch is narrow on purpose.** The address came from a
device, every board in the house shares one broker account, and the hub is the
machine every phone trusts — so an announcement is untrusted input naming a URL
the hub will request on somebody's behalf:

- plain `http:` to an IPv4 literal in a private range (10/8, 172.16/12,
  192.168/16, 169.254/16) — never a name, never loopback, and never one of the
  hub's own addresses — or `502 camera_address_refused` before any request is
  made;
- no credentials in the address, no redirect followed, and the app's token never
  passed on;
- and only once the board has **said it is the device**: `GET /gethome/id`, on
  the stream's own port and then on 80, has to answer `{"id": "<externalId>"}`.
  An id that is somebody else's is `502 camera_unverified`, so a board can't aim
  the hub at the router; a proof holds for ten minutes.

What comes back is bounded as well: a still is a JPEG of at most 2 MB within five
seconds; a live part is at most 1 MB, the connection has three seconds to open
and the stream ten seconds of silence before it is closed. Anything else is
`502 camera_bad_response`, and a camera that doesn't answer at all is
`502 camera_unreachable`.

**One camera, one upstream.** A small camera serves one client at a time, so the
hub opens one connection per stream and hands every frame to everybody watching,
re-framed in its own multipart; a viewer that falls behind skips frames rather
than holding the others back. The upstream closes when the last viewer leaves.
`maxStreams` cameras stream at once (four); one more is `409 camera_busy`, and
so is one still being opened when the hub begins to shut down, which ends every
stream it has.
**Nothing is recorded** — frames pass through memory and are gone.

**An API key gets fewer of those streams than a person does**, because it
shares them with the people in the home, and software tends to hold a stream
for as long as it runs. A key may **open** `maxStreamsPerKey` streams at a time
(one), and never the last one free, so whoever is at the door with a phone can
always open the porch camera however many the home's software is watching.
Either refusal is the same `409 camera_busy` a person meets when every stream
is taken — to whoever reads it, both mean "take a still, or try again later".
A key may always **join** a stream somebody already has open, since that costs
the camera and the hub nothing, and a stream a key opened stays its own until
it closes, whoever joins it meanwhile. Stills are not counted: each one is a
fresh request, and the key's rate limit already paces them. A hub whose
`cameras` block has no `maxStreamsPerKey` is from before keys could watch a
camera, and refuses `camera.view` on a key with `400 not_grantable`.

Deleting the device clears its camera topic along with its discovery document,
so a camera that is removed stays removed.

### Room pictures

A room can be **drawn**: from one to eight phone photos of it, the hub has
OpenAI's `gpt-image-2.5-sunburst` (the quality half of the 2.5 pair) draw the
room as the isometric cutaway a smart-home app shows — seen from above one
corner, the two walls nearest the viewer removed like a dollhouse — on a
transparent ground, at `xhigh` quality: a 3D artist's model of this very room,
its real shape and proportions, every piece where the photos show it, in its
real colours, materials and textures, tidied (and by night, the same render
with the room's own lamps on). **Rooms are on 2.5 rather than the 2.6 the
portraits use**, deliberately: on 2.6 a long room with a kitchen niche came out
under a many-sided outline with the kitchen as a second box, with both prompts
it was given, while 2.5 draws it as itself — so the words are the first
drawings', kept verbatim, and a later model is a comparison on real rooms
before it is a change.
**Only what the
photos show is drawn**: the prompt names no device and asks for nothing the
photos don't have, since a sensor too small to see in a photo would otherwise
be invented — painted into the room, somewhere it isn't. A device the photos
show is drawn because they show it; every device gets its place from the
reading below.

**Then the devices are read off it.** The day picture is shown, with the room's
devices by name, to a model that answers a point for each — on the device where
it is drawn (`source: "seen"`), on what it works where it is a plug, and where
it would plausibly be otherwise (`"guessed"`). **OpenAI's GPT-6.1 Terra is
asked first**, on the home's OpenAI key: OpenAI drew the picture, so its key
has just answered, and the picture goes back to the vendor that already has the
photos. **Anthropic's Sonnet 5.6 is asked only when that reading fails** and
the home has an Anthropic key it can use. Each is its vendor's middle rung,
whatever recognition runs on: a point in the wrong place is one drag from
right, and the drawing is answered only once its devices are read, so a quicker
model shows the room sooner. `x` and `y` are fractions of the picture's width
and height from its top-left corner. A point a person moved (`PATCH`,
`source: "placed"`) is never read over: `POST /room-pictures/:id/locate` reads
only the devices nobody placed — the way to place a device added since. A
reading nobody could give — neither key usable, or both readings failed —
places no points, and the apps place those devices themselves until somebody
moves them. The reading is asked at a
moderate effort on either vendor, and on Anthropic a busy API is tried again
before the reading fails, and a reading the model declines is asked again of
another Claude in the same request; a refusal that stands, or an answer cut off
part way, places nothing rather than half the devices.

**The answer comes before the night.** `POST /room-pictures` answers once the
day picture is drawn and its devices read — about a minute — with
`hasNight: false`; the **night** picture, an edit of the day with the room's
lamps on and the window dark, is drawn after the answer and announced when it
lands. It is asked to change only the light, at `high` quality, because it
comes back on an opaque ground and the apps cut it out with the day picture's
own outline. A night that fails keeps the day. The hub draws **one
room at a time**, day to night, and refuses a second asker (`409
picture_busy`) rather than queueing a second bill. On a 512 MB board a drawing
is also the most memory the hub ever holds at once, and it hands it back when
the night lands ([zigbee.md](zigbee.md#running-both-on-a-board-measured-for-one)).

**A drawing outlives the request that asked for it, and the list says which
room is being drawn.** The hub finishes a drawing whether or not the app is
still connected — and an app often is not: a phone put away mid-drawing has its
request torn down by its own system while the hub carries on, finishes, stores
the picture and announces it to nobody. So `GET /room-pictures` carries
`drawing: [{roomId}]` from the moment a drawing is asked for until its night has
landed or failed, and `drawing: []` otherwise — **always present**, so its
absence is a hub older than it rather than an idle one. An app whose request
died that way asks the list until a new picture of its room is in it, and stops
asking once its room is no longer in `drawing` without one: the drawing ended
without a picture, or never arrived. The pair never disagrees in between,
because a drawing ends only after its picture is written and the route reads
`drawing` before the list.

**It is the house's**, the portraits' argument: drawn once, every member sees
it, markers included. **A room shows one picture** (`selected: true`): a new
drawing becomes it, `PATCH {selected: true}` chooses an older one, and taking
the chosen one away hands the choice to the newest left; a record without the
field — drawn before there was a choice — means the room shows its newest.
Drawing and reading need `hub.ai`; moving markers, choosing and removing a
picture need `home.structure`, since that is how the home is shown.
**Files and a manifest**: `<data>/room-pictures/<id>-day.png`, `-night.png`
and `pictures.json`, five per room (the newest kept, and the chosen one
whatever its age) and 200 MB in all, with a
refusal to draw on a nearly full card (`409 no_space`). **The photos are kept
only where the home keeps room photos and the app asked** (`keepPhotos`) — and
then for as long as a drawing made from them is; see
[Photos the hub keeps](#photos-the-hub-keeps). Deleting a room forgets its
pictures and its photos. Each drawing writes `ai_runs`
rows (`kind: "roompicture"` for the day and the night, `"roomlocate"` for each
reader asked) priced from the response's usage. Every change broadcasts
`{"type":"roomPictures","roomId"}`.

### The device-mapping library

`GET /device-mappings/:exposesHash` returns an **envelope**, not a bare
descriptor, because a descriptor does not say which device it is for:

```json
{
  "gethomeDeviceMapping": 1,
  "adapter": "zigbee",
  "vendor": "TuYa",
  "model": "TS0601_thermostat",
  "exposesHash": "3f2a…",
  "descriptor": { "version": 1, "endpoints": [ … ] }
}
```

`PUT` accepts either that or a bare descriptor — both are things a person
plausibly has in a file. An envelope whose own `exposesHash` disagrees with the
one in the URL is **accepted and flagged** (`hashMismatch: true`), not refused:
a mapping written for a device one firmware revision away is the case this
exists for, and the sanity checks still have to pass either way.

A document the hub cannot use is a **422 with the reasons, and it is stored**.
That is the difference between a dead end and a step: `POST …/repair` hands the
draft and the exact complaints to the agent. Only `repair` needs a credential —
listing, downloading, uploading and deleting are local operations on JSON.

### Photos the hub keeps

The photos a room or a portrait was drawn from, and the photos a person adds to
a chat, can be **kept on the hub** — so anybody who may draw can draw a room
again on any device, a portrait shows what it was drawn from, and a person's
chat photos appear on their other devices. `src/photos/store.ts` holds the
rules; this is the contract.

**Off by default, and asked twice.** A photo is kept only when the request that
carried it says so — `keepPhotos: true` on a chat message or a room drawing,
`keepPhoto: true` on a portrait — **and** the switch for its kind is on: the
home's for rooms and portraits (`PUT /photos/home`, `hub.ai`), the sender's own
for chat (`PUT /photos/mine`, the floor). Both apps that shipped before this
tell people their photos stay on the device that took them, and an app that
never asks is an app whose sentence stays true. A hub older than this strips the
field and keeps nothing; ask `GET /hub` for `photos` before offering any of it.

**Room, never a board.** Photos are kept only while the hub's data partition
keeps more than `minFreeBytes` free after the write — 2 GB, in the decimal
units phones and Macs count storage in, so an app prints it as "2 GB". That is
far above the 500 MB where drawing stops, so photos stop first. Below it keeping
**pauses** (`GET /photos` says `paused: true, reason: "low-space"`) and nothing
kept is deleted; it resumes once 2.5 GB is free again. Kept photos are never
processed: no thumbnail, no re-encode — an app downscales and caches its own.

`space` is `{totalBytes, freeBytes}` for that partition **as the hub's own
account sees it**, and absent when the disk would not say. Both leave out the
blocks ext4 keeps for root (about 5% of a card), so `totalBytes − freeBytes` is
what is really stored and a bar drawn from the two is the card's contents —
`totalBytes` is therefore a little under `df`'s *Size* and the card's label.

**A photo lives as long as what it was kept for.**

| Kind | Kept for | Goes when |
|---|---|---|
| `room` | each drawing made from it | its last drawing is deleted or pruned (five per room, 200 MB in all), or the room is deleted |
| `portrait` | each portrait drawn from it | its last portrait is deleted or pruned (six per device, 300 MB in all), or the device is removed |
| `chat` | the message it was sent with | `chatRetainDays` (14) after it was sent — the conversation's fortnight — or sooner past 512 MB of everybody's chat photos, oldest first; and at once when its sender leaves the home |

**The same photo is kept once.** A room or portrait photo sent again for the
same room or device — the same bytes, as when a room is drawn again from the
photos the phone that took them still has — is attached to the new drawing as
the copy already kept, never written a second time, even while keeping is
paused. Chat photos are never compared.

Turning a switch off keeps nothing new and deletes nothing; deleting is its own
act (`DELETE /photos/home/:kind`, `DELETE /photos/mine/chat`, `DELETE
/photos/:id`). **Keeping is not sending**: a kept photo reaches a provider only
when somebody draws again from it (`keptPhotoIds`, `keptPhotoId`) — a new
drawing, billed like any — and a chat photo never goes to a model again.

**Who sees what.** A chat photo is its sender's alone: to anybody else,
`GET /photos/:id` is a `404`, the owner included. A room or portrait photo is
the house's, for whoever may draw (`hub.ai`). No API key reaches any of it,
reading included.

**What happened is said at once.** Every request that asked to keep answers
`photosKept: {kept, reason?}` — `reason` an open word, today `off` (the switch
is off), `low-space` or `failed` — so an app can say where the photo went
without a second read. Absent when nothing was asked, so an older app's answer
is exactly what it was. A drawing made again from kept photos counts the ones
it named; one deleted before the new drawing could be attached to it is left
out, with `failed`.

**Frames.** `{"type":"photos"}` goes to every member socket when the home's
switches or photos change, and to one person's own sockets when theirs do —
re-read `GET /photos`. Deleting room or portrait photos also sends the
`roomPictures` / `portraits` frame for each room or device it touched.
`mine.chat.clearedAt` is when the person last deleted their chat photos: a
device that fetched copies of them from here lets go of the ones sent before
it. The device a photo was sent from keeps its own copy for as long as it always
has, which an app says before anybody deletes anything.

**The log.** Turning a home switch writes `photos.keep` ("Anna started keeping
room photos on the hub."), and deleting a kind writes `photos.deleted`; a
person's own chat photos write nothing.

### The activity log

The home's history: what people did through the apps, and the handful of things
that happened to the home itself. It is a feed somebody scrolls, not an audit
trail, and everyone who may read it reads the same one, by name — there is no
filtering by device, room or kind, and nothing in it is private *from the people
who can see it*. That is deliberate for a family home.

**`activity.read` decides who that is, and it narrows rather than refuses.** A
member without it still receives their own rows, on `GET /activity` and on the
socket alike, so their Recent feed is a working screen instead of a 403 — and
"what have I done in this house" is a fair question for anyone standing in it.
Rows with no `memberId` (a device dropping off the network, somebody leaving)
belong to nobody and are correctly absent from that view. Guest is the role that
ships without it.

The socket's filter is applied **at send time**, not captured when the socket
authorized, so granting somebody `activity.read` while their app is open starts
the house arriving on the next line, with no reconnect and nothing to poll.

```json
{
  "id": 4127,
  "at": "2026-08-22T09:14:02.482Z",
  "kind": "device.command",
  "message": "Anna · Desk lamp: setLevel",
  "deviceId": "…", "memberId": "…",
  "data": { "command": {"type":"setLevel","level":180},
            "deviceName": "Desk lamp", "memberName": "Anna" }
}
```

`message` is the whole sentence and is all a client needs — Studio renders
exactly that. `data` is the same facts structured, so an app can compose its
own wording ("Brightness set"), pick an icon and a tone, and fold a burst of
commands into one line; the gethome iOS app does. Both names are copied into it
because `member_id` and `device_id` are `ON DELETE SET NULL`: a row read next
week may be all that is left of a device somebody has since removed. `data` is
**optional everywhere** — rows written before it existed have none, and so do
kinds with nothing to add.

The kinds: `device.command`, `device.added`, `device.removed`,
`device.online`, `device.offline`, `device.renamed`, `device.moved`,
`device.portrait`, `device.offline-expected`, `device.panel`,
`device.mqtt-account`,
`room.added`, `room.renamed`, `room.removed`, `zone.added`, `zone.renamed`,
`zone.removed`, `member.joined`, `member.signed-in`, `member.signin-code`,
`member.left`, `member.removed`,
`member.renamed`, `member.role-changed`, `role.added`, `role.renamed`,
`role.changed`, `role.removed`, `home.renamed`, `hub.radio`,
`hub.radio-stood-down`, `hub.radio-restored`, `hub.services-stopped`,
`hub.mqtt`, `hub.update`, `hub.wifi`, `adapter.error`,
`zigbee.interview-failed`, `zigbee.left`, `zigbee.permit-join`,
`zigbee.permit-join-closed`, `matter.commission`, `apikey.added`,
`apikey.changed`, `apikey.removed`, `automation.added`, `automation.renamed`,
`automation.removed`, `automation.ran`, `automation.note`,
`automation.disabled`. Treat the list as open — a client must render an
unknown kind from `message` rather than drop it.

**What an [API key](#api-keys) does is written as its member, and says it came
through one.** `memberId` and `data.memberName` are the member's — the row is
still somebody's, and a member without `activity.read` still sees it among their
own — and `data.via: "api"`, `data.apiKeyId` and `data.apiKeyName` say which
key. The **sentence** names the key, because `message` is all an app that has
never heard of keys shows: `Anna’s “Node-RED” · Desk lamp: power` rather than a
line that reads as Anna's phone at three in the morning. A scene a key pressed,
or a mode it switched, says so the same way, in its run's `cause` and its
`automation.ran` row. The three `apikey.*` kinds are things
done *to* a key by a person, so they carry `data.apiKeyId`/`apiKeyName` with no
`via`; `apikey.removed` adds `subjectName` when it was somebody else's key, and
`apikey.changed` adds `previousName` on a rename.

The five that move access — `member.role-changed` and the `role.*` four —
carry `data.memberName` (who did it) and `data.roleName`, with `previousName`
on a rename and `subjectName` on `member.role-changed` — which
`member.signin-code` uses too, for the person the code was made for. A permission edit
records **a sentence, never the diff**: this log is read a week later, where
"Georgy changed what Guest can do" is the whole of what anybody is looking for,
and the [`access` frame](#what-you-may-do-access) is what tells an app that is
open right now. Restyling a role — like restyling a room — writes nothing.

The seven that reshape the home — the `room.*` and `zone.*` trio each, plus
`device.renamed` and `device.moved` — carry `data.memberName` and the name of
what was touched (`roomName`, `zoneName`, `deviceName`), with `previousName`
on the renames and `roomName` absent on a device taken out of every room. See
[what a structural edit records](#what-a-structural-edit-writes-to-the-log)
for the two things that are deliberately *not* logged.

`automation.ran` is somebody pressing a scene or switching a mode, written once
the run has sent a command — a rule firing by itself never reaches this log
(see [automations](automations.md#what-is-written-down)). It carries
`automationId`, `automationName` and `commands`, and `memberId` is whoever
pressed it, so a member without `activity.read` still finds their own presses;
through a key it adds the key's three fields as above. It is the one row about
somebody that carries **no** `data.memberName`: the gethome iPhone app titles a
row that names no device by that field, and this row's sentence already begins
with the presser's name. `automation.disabled` is the circuit breaker switching
a rule off and names nobody; `automation.note` is a rule's own `logActivity`
line.

The last three, plus `hub.radio`, all carry `data.memberName`: they are the
things any member may do to the whole home, so the log is where it says which
phone did. `hub.update` is the exception twice over: the outcome of an update is
written once the runner says how it ended, when there is nobody left to name, and an update
the hub [started by itself](#automatic-updates) names nobody because nobody
did. `hub.radio-stood-down` and `hub.radio-restored` are the two entries here with
**no member at all** — the hub handed a radio back by itself and later gave it
another go, and naming somebody would be attributing a decision nobody made.
They carry `reason`/`detail`/`count` and `attempt`/`count` instead. A feed that
showed only the first would read as a hub that keeps taking things away; both
are [described above](#running-both-radios-on-a-board-measured-for-one).
`hub.services-stopped` is the third with no member: the hub stopping gethome
studio's services on its own machine, for memory or for room, before giving up
anything of its own. It carries `reason`, `detail` and `units` (the services
it stopped, by name) — [described above](#gethome-studios-services-on-the-hubs-machine-studioservices). `zigbee.permit-join` also carries `data.seconds` — the **live**
window the hub ended up with, not the number that was asked for.
`matter.commission` is written when pairing *starts* and never carries the
pairing code: that is the accessory's credential, and every member reads this
log.

**What is not in it: state.** A device *reporting* — a power meter every few
seconds, a thermostat every minute — writes nothing here, the same rule that
keeps `STATE_FLUSH_MS` debouncing state rows onto an SD card. Only commands and
discrete transitions are recorded, which is also why a wall switch somebody
flips by hand is invisible: the hub logs what it was asked to do, plus a device
dropping off the network or coming back. `device.online`/`device.offline` are
silent for the first minute after start-up, because a reconnect sweep is the
hub catching up rather than something that happened in the house.

**Retention is two bounds, whichever bites first: 5 000 rows and 30 days.** The
row cap protects the disk; the age cap protects relevance, because 5 000 rows
is three days in a busy home and a year of nothing in a quiet one. Pruning runs
at most once an hour, hung off the next write rather than a timer, so the table
sits at the cap plus whatever has happened since the last pass — and a hub where
nothing is happening never wakes up to prune. There is no route to clear it and
no setting to change it.

### Recorded readings (`GET /devices/:id/history`)

What the temperature, the humidity or the power draw actually did, over the last
few days. The hub knew what a reading *is* — `endpoints.state` is one row,
rewritten in place — and had no way to say what it *was*.

**At most one row per five minutes per quantity, never one per report.** This is
the same line the activity log holds, for the same machine: a power meter
reports every few seconds, forever, onto an SD card. Readings are accumulated in
memory (`src/core/history.ts`) and a closed bucket lands as one row carrying its
low, its high, and the running total and count the mean is computed from. About
288 batched transactions a day; a week of an ordinary home is one to two
megabytes.

**"At most" matters**: a bucket nothing reported in writes no row, so a sensor
that speaks every ten minutes costs one row per report rather than one per
bucket.

A one-minute bucket was tried and reverted. It buys the *timing* of a spike and
nothing else — the band already carries the low and the high of everything
inside a bucket, so a kettle that ran for ninety seconds shows as a tall band
either way — and five times the rows on every chatty meter is the wrong trade
for that. An hour is thirteen bucket indices, which an app draws as a curve by
marking the points when a series is sparse.

**The bucket being filled right now is served from memory**, so the chart ends
*now* rather than up to five minutes ago — which matters because the live value
is usually on screen right beside it.

Retention is **two bounds**, like the activity log's: seven days, and 500
distinct recorded quantities. The age bound is also the row cap per quantity
(2 016, and only a device reporting in every single bucket for a week reaches
it), so the only axis that could grow without limit is how many quantities a
home has, and that is what the second bound is for.

Reading it is the **floor** — a temperature chart is the home being read, the
same answer `GET /devices` gives.

```
GET /api/v1/devices/<id>/history?from=1756108800000&to=1756195200000&points=300&series=temperature,humidity
```

```json
{
  "start": 1756108800000,
  "bucketMs": 300000,
  "end": 1756195200000,
  "retentionDays": 7,
  "series": [
    { "kind": "temperature", "unit": "centiCelsius", "gapBuckets": 6,
      "leading": { "at": 1756108200000, "min": 2130, "max": 2150, "avg": 2140 },
      "points": [[0, 2140, 2180, 2160], [1, 2150, 2190, 2170], [7, 2050, 2060, 2055]] }
  ]
}
```

Five things about that shape are load-bearing:

- **A point is `[offset, min, max, mean]`**, and `offset` counts `bucketMs` from
  `start`. Tuples rather than objects because a week of one series is hundreds
  of points and the field names would be most of the payload.
- **A gap is a missing offset.** Not a null, not a zero — the offsets that
  aren't there *are* the hole. In the example above nothing was recorded between
  offsets 1 and 7. Drawing a line through it would be the hub claiming to know
  something it doesn't; a device that is offline reports nothing, so its silence
  is a real absence.
- **`gapBuckets` says how long a hole has to be before it stops being a lull**,
  derived per series from its own observed cadence (the median spacing times
  four, floored at three points and capped at two hours of wall time). A fixed
  threshold gets one of the two cases wrong every time: a sensor that reports
  twice an hour drawn as permanently broken, or an afternoon of silence drawn as
  perfectly steady.
- **`bucketMs` is what the hub chose, not what it stores.** A week is 2 016
  five-minute buckets and a phone draws a few hundred points, so the hub thins to
  `points` (default 360, max 1 000) by folding whole buckets together — the band
  still reaches the real extremes — and states the width it used. Never assume
  five minutes.

  The fold is **rounded up to a width a clock recognises** (5, 10, 15, 20, 30,
  60 minutes, and so on): plain division lands on "every 25 minutes", which is
  honest and reads as a glitch in an app that prints that width and labels a
  time axis with it. And `points` means *at most* this many — an hour touches
  **thirteen** bucket indices rather than twelve, so a caller who wants every
  stored bucket of one asks for more than twelve.
- **`leading` is the reading *before* the window**, and it is optional. A chart
  drawn from `points` alone begins wherever the sensor happened to speak — for a
  sensor reporting every twenty minutes, an hour opens a third of the way across
  with empty axis to its left, which reads as "nothing recorded" when the hub
  knows perfectly well what the temperature was. This is the other end of the
  segment that crosses `from`, so an app can draw the line *entering* the window
  instead of starting in mid-air. It is **not a reading inside the window** and
  must not be charted as one: no marker, no place in a scrub, no contribution to
  a min/max readout.

  `at` is **epoch ms, not an offset** — it does not sit on the emitted grid.
  It is bounded by that series' own `gapBuckets`: past that the silence is a
  hole, there is nothing honest to join to, and the field is **absent** rather
  than null. Only the hub can answer this, which is why it is not left to an app
  widening its own `from`: that would change the span, and with it the emitted
  `bucketMs`, so asking for context would silently coarsen the whole chart.

  What happens at the **other** edge is deliberately not here. Whether to hold
  the last reading out to the right of the window is a drawing decision about a
  stretch both ends already agree is empty, and the app has `gapBuckets` to make
  it with; this field exists because only the hub can reach data the app does
  not have.

Values are **integers in the canonical wire units**, so nothing is converted
between the device report and the chart:

| `kind` | `unit` | from |
|---|---|---|
| `temperature` | `centiCelsius` | `sensors.temperatureCenti` |
| `humidity` | `centiPercent` | `sensors.humidityCenti` |
| `illuminance` | `lux` | `sensors.illuminanceLux`, rounded |
| `pressure` | `deciHectopascal` | `sensors.pressureHPa` × 10 |
| `co2` | `ppm` | `sensors.co2ppm` |
| `pm25` | `deciMicrogramsPerCubicMetre` | `sensors.pm25` × 10 |
| `flow` | `milliCubicMetresPerHour` | `sensors.flowCubicMetersPerHour` × 1000 |
| `power` | `milliwatt` | `power.activeMilliwatts` |
| `battery` | `percent` | `battery.percent` |
| `thermostatTemperature` | `centiCelsius` | `thermostat.localTemperatureCenti` |

The three quantities the wire carries as floats get an explicit scale here
because a `REAL` column costs eight bytes a value where a varint costs one or
two, and a whole lux or a tenth of a hPa is far below anything a chart shows. An
unknown name in `series=` is **dropped rather than refused**, so an app one
version ahead still gets the rest of its chart.

One quantity reported on several endpoints of the same device — a two-channel
meter — folds into one line: the device page asks about the device.

Booleans are deliberately **not** here. "When was the light on" wants transitions
rather than buckets and a step chart rather than a line; that is a different
table and a different control, not a widening of this one.

## WebSocket

`GET /api/v1/ws` upgrades to a WebSocket, authorized by the
`Authorization` header or by `?token=<token>` — an [API key](#api-keys) is taken
either way here, and only here. One JSON frame per message. These go to every
authorized socket:

```
{"type":"hello","hubId","name","apiVersion":1,"streams":["mqtt","zigbee","ai"],"permissions":[…],"apiKey"?:{id,name,control}}
{"type":"access","role":{id,key,name},"permissions":[…],"roles":[…]}   what *you* may do
{"type":"state","deviceId","endpointId","state":{…}}    full canonical state after each change
{"type":"deviceUpserted","device":{…}}                  new device, structure/name change, or its panels
{"type":"deviceRemoved","deviceId"}
{"type":"commandFailed","deviceId","property","kind","detail"}   a write never reached the device
{"type":"structure","rooms":[…],"zones":[…]}            rooms/zones changed — both lists in full
{"type":"portraits","deviceId"}                         a device's portraits changed — go and re-read the list
{"type":"roomPictures","roomId"}                        a room's pictures changed — re-read GET /room-pictures
{"type":"photos"}                                       what the hub keeps changed — re-read GET /photos (member sockets only)
{"type":"homePanels","panels":[…]}                      the home's own panels, whole (member sockets only)
{"type":"panelData","place","panelId","data"}           what a panel remembers changed (member sockets only)

{"type":"activity","entry":{id,at,kind,message,deviceId?,memberId?,data?}}
{"type":"permitJoin","active":true,"remainingSeconds":60}
{"type":"commissioning","jobId","status","detail"?,"step"?,"failure"?,"deadline"?}
                                                        Matter pairing progress — see above
{"type":"hubStatus","zigbee":{…},"radio":{…},"matter"?:{…}}
                                                        a radio came up, went down, or was switched
```

### A write that didn't land (`commandFailed`)

`POST /devices/:id/commands` answers **202-shaped success for anything it can
route**, and that is not a bug to be fixed at the route: routing is all it can
do. The Zigbee adapter publishes to `<base>/<name>/set` and MQTT resolves as
soon as the *broker* takes the message; Zigbee2MQTT has no per-command reply
topic, and the device may be a battery sensor that is asleep. So "the hub
accepted it" has never meant "the device did it", and a client that asks for a
value and watches the old one come back had no way to tell **still on its way**
from **refused**. Both apps papered over that by silently reverting, which is
the worst of the three answers.

```json
{ "type": "commandFailed", "deviceId": "…", "property": "detection_interval",
  "kind": "unreachable", "detail": "Device did not respond to attribute write" }
```

Four things to know.

**It is a report, not a rejection.** It arrives long after the command's own
response, carries no request id, and changes nothing the hub has stored — the
hub keeps what devices *report*, so a failed write leaves its state already
correct. The optimistic value is the client's, and the client is who this is
for.

**It goes to every socket**, like `structure` and for the same reason: the
value being written is the house's, so the phone in the next room is drawing
the same setting with the same wrong value on screen.

**`kind` is open**, deliberately a string rather than a union. Adapters
classify in their own vocabulary, a client that meets a word it doesn't know
falls back to `detail`, and a hub that learns a new one must not need every
client updated first. Zigbee answers two:

| `kind` | Means | What a client should say |
|---|---|---|
| `unreachable` | The device never answered. On a **battery** device this is ordinary rather than a fault — a sleeping end device takes a queued write when it next checks in. | "Waiting for the sensor" — and, for a battery device, that waking it applies it now |
| `refused` | The device or Z2M said no. | `detail`, in the protocol's own words |

**And a `superseded` write never arrives**, which is the one case worth naming
because it is the common one. When a person taps − four times, each write goes
into the queue for a sleeping device and each is cancelled by the next:
zigbee-herdsman reports four errors reading `Request superseded` for a value
that is about to be set correctly. That is not a failure, it is the queue
working, and it is dropped twice — in
`adapters/zigbee/write-failures.ts` where the log line is classified, and again
in the registry, because the registry is the seam a second adapter will arrive
at. Clients that coalesce their own writes (the gethome app debounces a
stepper) rarely produce one at all.

**Where it comes from.** `bridge/logging` — the third bridge topic the Zigbee
adapter relays rather than drops, and the narrowest read of one. It is the only
place the outcome of a `set` is written down. Reading another project's prose
is a real cost and the same rule applies here as in `diagnosis.ts`: an
unrecognised line yields nothing, because a wrong diagnosis is worse than the
silence the caller already has.

### What you may do (`access`)

Rendered **per socket**, like `deviceUpserted` and for the same reason: it is
the reader's own answer, not the home's. It arrives once behind `hello`, and
again on **any** access write anywhere in the home — a role created, renamed,
edited or deleted, or somebody moved between roles.

```json
{
  "type": "access",
  "role": { "id": "…", "key": "guest", "name": "Guest" },
  "permissions": ["activity.read"],
  "roles": [{ "id": "…", "key": "owner", "name": "Owner", "builtin": true,
              "permissions": [ … ], "memberCount": 1, "sortOrder": 0 }]
}
```

It carries the roles list too, because a client drawing "Anna — Guest" needs
those names and a second round trip for four rows is a round trip nobody needed.

**That list is why every write reaches every socket**, and it is worth being
precise about, because the narrower rule looks obviously right and is not. The
frame has two halves with two audiences: `role` and `permissions` are personal,
while `roles` — the whole table, each row carrying its own `memberCount` — is
the home's. Sending only to the members holding the role that changed got the
personal half right and left the shared half stale everywhere else: a role
somebody *created* reached nobody (a new role has no holders), a role they
*deleted* the same (it is refused while held), an owner editing Guest heard
nothing about their own edit, and moving one person between two roles left both
`memberCount`s wrong on every other screen. Every client rendering the matrix
saw it move only when the page was closed and reopened. A broadcast is not a
leak — each socket still renders its own answer, and the role table is readable
by every member anyway.

**Without it, an app sits looking at controls that have quietly stopped
working** until something else happens to make it refetch — the same argument
that put `structure` and `hubStatus` on the socket. It is not a poll and not a
heartbeat: it fires on the change.

A hub older than this sends no `access` frame and no `permissions` on `hello`.
That is "this hub has not said", never "you may do nothing" — fall back to the
old rules.

### When a radio comes or goes — or is switched (`hubStatus`)

Pulling the Zigbee coordinator out of a running hub produces two facts, and
only one of them used to travel. Zigbee2MQTT stops, so every Zigbee device goes
unreachable — those arrive as `deviceUpserted` frames, one per device. *Why*
they went is the `zigbee`/`radio` picture, and that only ever reached a client
through `GET /hub`, which nothing asks for at that moment. Apps drew a home
half offline under a chip still reporting Zigbee as live.

The frame carries **the same two blocks `GET /hub` answers with**, built from
the same snapshot (`src/core/hub-status.ts`) so a client is never told two
different things depending on which arrived first. Three rules:

- **It fires on the transition, not on a timer.** A join window's countdown has
  its own frame at its own rate; this one would otherwise repeat the whole
  status every five seconds while a network is open.
- **It is sent before the device frames.** The devices say *what*; this says
  *why*, and an app told in the other order has nothing to explain the grey
  cards with until it asks.
- **Absence still means nothing.** A hub older than these fields sends no
  frame and no blocks, which is not the same as reporting both radios off —
  the same rule that governs `radio.budget`.

**It also fires when somebody records a new `mode`.** A radio switch is a
change to the home that any member may make, and the other app in the house
has to see it — but `PUT /settings/radio` writes a file and returns, and the
hub restarts afterwards *only* when the change actually moves Matter. So a
client cannot wait for its socket to bounce: switching between two modes that
resolve the same way changes `mode` and restarts nothing. Polling is not the
answer either, since not every app polls — the gethome iOS app doesn't, so a
switch made in gethome studio never reached the phone at all. The frame is
sent from the route, and carries a **stale `matter`** for the same reason the
response does: what is live comes from the adapters, a moment later.

**And it fires when the hub stops gethome studio's services**, after the
`hub.services-stopped` row, carrying the `studioServices` block
`GET /hub` answers with — so a service's row in an app open at that moment
says why it stopped without asking. The block is in the same snapshot as
`zigbee` and `radio`, so the frame and the route never disagree about it; see
[gethome studio's services](#gethome-studios-services-on-the-hubs-machine-studioservices).

Note what this does **not** do: pulling a coordinator out does not switch a
one-radio board to Matter. That is deliberate and is covered in
[zigbee.md](zigbee.md#zigbee-or-matter-on-a-small-board) — removal is
ambiguous, so the board stays put and a person decides with
`PUT /settings/radio`. The frame is what makes that decision an informed one.

### Opt-in streams

`hello` advertises which of the four optional streams this hub can serve, so a
client never has to infer it from a version number — a hub with the MQTT
adapter off simply lists fewer. Ask for the ones you need:

```
→ {"type":"subscribe","streams":["mqtt","zigbee","ai","automations"]}
→ {"type":"unsubscribe","streams":["mqtt"]}
← {"type":"subscribed","streams":["zigbee","ai","automations"],"unavailable":["mqtt"]}
```

and then:

```
{"type":"mqttBacklog","frames":[…]}                     once, on subscribing to "mqtt"
{"type":"mqtt","frame":{seq,at,topic,channel,direction,payload,truncated,payloadBytes,retained}}
{"type":"mqtt","dropped":N}                             rate limit hit; N frames skipped
{"type":"zigbeeEvent","event":{at,type,ieee,name?}}     joined|announced|interviewing|interviewed|interview-failed|left
{"type":"aiRun","event":{phase,id,at,kind,exposesHash,vendor?,model?,step?,ok?,costUsd?,error?}}
{"type":"automationRun","run":{automationId,name,at,trigger,cause,causeDetail?,outcome,commands,refused,problems?,detail?}}
{"type":"automationStatus","automationStatus":{automationId,status}}  a rule's status moved; at most one per rule every ten seconds
{"type":"automationChat","chat":{sessionId,phase,at,text,kind?,detail?,workedMs?}}  phase: thinking | delta | step | turn | amend
{"type":"assistantChat","chat":{…the same shape…}}      the assistant, on the same stream
{"type":"panelChat","chat":{…the same shape…}}          the panels agent, the same
{"type":"panelDraft","panelDraft":{…}}                  a panel being written — to its own person only, see above
{"type":"chatTitle","chatTitle":{surface,sessionId,title,at}}  a conversation was named; surface: assistant | automations
{"type":"chatRound","chatRound":{surface,sessionId,at,elapsedMs,since?,answering?,steps,thinking?,reply?,held?,workedMs?}}
                                                        once, on subscribing to "automations": each round already running in your own conversations
```

**A socket opened with an [API key](#api-keys) is the key's view of all of
it.** `hello` carries `apiKey` and the key's own `permissions`, the `access`
frame is the key's, and the activity it hears is narrowed by the key's
`activity.read`. `mqtt` and `ai` are never available to a key — the broker's
traffic is `hub.mqtt`'s and the mapping agent's runs are `hub.ai`'s, neither of
which a key may hold — and on the `automations` stream a key hears the rules
firing (`automationRun`) and **never a conversation**: `automationChat`,
`assistantChat` and a conversation's name (`chatTitle`) are what people in the
home said. A key that is revoked, or
whose member is removed, is closed with `4001` at once; one that expires or is
paused by a role edit is closed with `4001` on the next frame the hub would have
sent it. A key holds at most five streams — a sixth is closed with `1008` — and
one opened faster than the key's rate allows is closed with `1013`, "try again
later".

**`mqtt` and `ai` are a permission's, for a member as much as for a key.**
`mqtt` is every message on the broker — Zigbee2MQTT's `bridge/info`, its log
and the hub's own commands among them, which is more than the account
[`GET /settings/mqtt`](#the-mqtt-broker-asks-for-a-password) hands over may
read — and it needs `hub.mqtt`, the permission that route asks; `ai` is every
AI run as it happens, with what it cost, and needs `hub.ai`, as `GET /ai/runs`
does. A socket whose reader lacks the one a stream needs is told so the way a
key is: the stream is left out of `hello.streams` and named in `unavailable`,
and nothing is attached for it, the broker tap included. A role granted one
later is accepted on its next `subscribe`, with no reconnect. A socket already
subscribed whose role loses one — the role is edited, or the member is moved to
another — is let go of that stream when the change lands: its listener comes
off, the broker tap with it, and the hub says so unasked with
`{"type":"subscribed","streams":[…what is left],"unavailable":["mqtt"]}`, the
frame a refused `subscribe` gets. A grant after that is the next `subscribe`
again. By default only an owner holds `hub.mqtt`, and Guest does not hold
`hub.ai`. A hub before this one offered both streams to every member and asked
these permissions of a key only.

**A conversation's frames are narrowed per socket, the way the routes are.**
`assistantChat` reaches a member whose role holds `hub.ai`, and
`panelChat` one holding `hub.ai` and `device.edit`, and
`automationChat` one holding `hub.ai` and `automation.manage` — what reading
each transcript takes. A `chatTitle` is narrowed by its `surface` the same way,
since a name is made of what somebody said. Asked when each frame goes out, so
a role edit lands on the next frame with no reconnect; the subscription itself
still succeeds, and `automationRun` is unaffected. A hub before this one sent
both to any member subscribed.

**The assistant rides the `automations` stream too, deliberately.** A job the
assistant hands over is an *automations* conversation, so an app drawing a
handoff card has to receive both kinds of frame for one screen — asking it to
subscribe twice for that is a contract that will be got wrong once. One
subscription, two frame types, told apart by `type`.

Both carry their payload under their **own key** rather than the `event` that
`zigbeeEvent` and `aiRun` use. That is not tidiness: a typed client decodes one
envelope for every frame, so a second shape under a key it already has makes
every automation frame fail to decode and takes the socket message with it.

`automationChat` has **four phases, because a spinner is not an answer to "what
is happening"** (and a fifth that is not about a round at all — see `amend`
below): one line per thing the agent did (`step`), its own summarized
reasoning as it arrives (`thinking`), the reply as it is produced (`delta`), and
the end of an exchange (`turn`) — after which the stored transcript is what to
draw. A round is tens of seconds of the model reading the home and deciding
before a word of the reply exists, so a client with only `delta` had a spinner
for the longest part of every one; a step goes up *before* each request, and the
reasoning fills the rest. Being the highest-rate frames the hub can emit and of
interest only to the one client with the chat open is why they are opt-in.

On a `step`, **`kind` is what an app draws a mark from** — `reading` ·
`checking` · `writing` · `asking` · `thinking` — and it names the *shape of the
act* rather than the tool, so a client draws seven tools with five marks and the
hub can grow an eighth without an app release. Open string, the
`commandFailed.kind` rule: an unknown word gets a neutral mark and keeps its
sentence. See [`docs/automations.md`](automations.md) for the vocabulary.

**`amend` is not a round.** The other four are one exchange happening; `amend`
says a row already *in* this transcript has changed and should be re-read,
while whatever round is on screen carries on untouched. Two things send it
today. A failure note being asked again (`text: "retry"`), whose
`data.retried` was just written. And a handoff card's status, which is written when the **other** agent
finishes a turn and can therefore land at any moment, including in the middle
of a round of this conversation. It goes out on the conversation the *card* is
in, which is the assistant's — sent under the delegated session's id an app
re-read the chat where nothing had changed and left the card on "working" until
the page was closed and reopened; sent as `turn` it took the live round's trail
down with it. A client too old to know the word falls through to re-read and
clear, which is where it was before.

**A stored round carries one kind the socket never sends.** `data.steps` on a
transcript row can hold `kind: "said"` — prose from a round that then went on to
call a tool, kept because only the *last* round's text becomes a row and that
narration would otherwise exist nowhere. No `step` frame goes out for it: the
words already reached the client as `delta`s while they were being written, and
a frame would draw the same sentence twice. A client that folds its own streamed
prose into its live trail therefore ends up with the same trail either way. A
step's `detail` can likewise now hold the model's **reasoning**, hung on the step
it was produced under wherever the tool sent no sentence of its own.

**`automationRun` is opt-in for the same reason the others are.** It is the
trace somebody watches while working out why the light came on, and a home with
a motion rule produces one every time anybody walks through the hall. The
*change* frame is not opt-in and arrives on every socket:

```
{"type":"automation","automationId":"…"}   created, edited, enabled, switched on, removed
```

because a rule is the **house's** — somebody switching "Night" on in the
kitchen has to reach the phone in the bedroom drawing the same card, which is
exactly why `structure` and `portraits` are always-on too. It carries the id and
nothing else: `GET /automations` is a short read, and a payload here would be a
second shape for a fact that already has one.

**They are opt-in because they are not free.** The MQTT tap is a wildcard
subscription on the broker and can be thousands of messages a minute; attaching
it to every socket would make a phone showing a room of lights pay for a
developer tool it never opens. A socket that never subscribes never has a
listener attached, and the hub connects to the broker only while at least one
client is watching — with a minute of linger, so switching screens and back
does not clear the log. Nothing about that traffic is written to disk: it is a
stream a person watches, not a record, and one row per sensor report onto an SD
card is what the registry's state debounce exists to avoid.

Frames are rate-limited per socket and the losses are **reported rather than
hidden** — a gap nobody is told about is worse than a gap. `mqttBacklog` is the
few hundred frames the hub had buffered when you subscribed; there is no
history before that, and an app should say so rather than implying otherwise.

A payload over **8 KB** arrives cut, with `truncated: true` and `payloadBytes`
giving the size of the whole message. In practice that is the two retained
Zigbee2MQTT registries — `bridge/devices` and `bridge/definitions`, hundreds of
kilobytes to megabytes of reference data — and nothing else: a device report is
a few hundred bytes and the bridge's own status topics are one to three
kilobytes. **Show the reader how much is missing rather than naming the limit**,
which is a number in this repository that an app cannot keep in step, and don't
offer a "copy the payload" that quietly hands over the cut copy. Nothing else in
the hub sees a cut payload: the adapters hold their own broker connections and
the observer is a separate, read-only tap.

Unauthorized sockets are closed with code `4001`. Clients should reconnect with
exponential backoff and re-`GET /devices` after reconnecting (frames may have
been missed) — but **not on `4001`**, which is the hub saying this token is no
good. It carries two cases and neither is fixed by trying again: a token that
never authenticated, and one belonging to a member who has since been removed
or left, whose live socket is closed with the same code the moment their row
goes. An [API key](#api-keys) that is revoked, expired or paused is the same case
and gets the same code. Treat it as a stop, and say so; every other close is
worth retrying — `1013` after a pause.

### A conversation's name: the `chatTitle` frame

A conversation is listed under a name the hub works out from what the person
said first — **beside** the first round, never in front of it: the person's row
is written, the round is queued, and the name is asked for at the same moment,
of the cheapest model of the vendor the conversation runs on (Haiku 5.5 or
GPT-6 Luna) at the lowest effort, so it is usually back before the round has
finished reading the home and nothing ever waits for it. A failure there —
an error, a refusal, an answer with no name in it — asks the other vendor's
cheapest model, where the home holds that key. Two to six words, in the
language the person wrote in.

Once the name is kept — on the person's row, as `data.chatTitle` — it goes out
as `{"type":"chatTitle","chatTitle":{surface,sessionId,title,at}}`, and the
lists (`GET /assistant/chats`, `GET /automations/chats`, `GET /panels/agent/chats`) answer it as the
conversation's `title` from then on. Until then, and for good where none could
be had, `title` is the first thing said. A greeting names nothing, so the next
message is asked about too — up to three, after which the conversation keeps
its first words. A photo alone is not named from; the words that come with it
are.

**It is a frame of its own rather than a phase on `assistantChat` or
`automationChat`,** and that is the whole reason it is safe to add: every
shipped iOS build reads a chat phase it has never met as `turn`, which ends
the round on screen — trail and all — and a name arriving in the middle of the
first round would have done exactly that on every phone not yet updated. A
frame `type` a client has never met is dropped instead, which is the fallback a
name wants: an older app shows the first thing said until it next reads the
list, and then shows the name. Its payload has its own key, the rule above.

## Errors

`400 {error:"invalid_body", issues:[…]}` (zod), `401 unauthorized`,
`403 {error:"forbidden", permission:"<key>"}`, `404 not_found`, `409` for
protocol-level refusals (unsupported command, adapter disabled,
`cannot_remove_owner`, `cannot_change_owner`, `not_owner`, `role_is_owner`,
`role_is_builtin`, `role_in_use`). The chat routes add
`409 {error:"model_unavailable", detail}` for a message whose own `model` this
home cannot run, `409 {error:"photos_busy", detail}` for photos past what the
hub can hold at once, `409 {error:"nothing_to_retry", detail}` for a
[retry](#asking-a-failed-round-again-post-chatidretry) of a failure the
conversation has moved on from or that is already being answered, and `413`
for a body past their own limit.

Through an [API key](#api-keys) there are a few more, each for a different fix:
`401 {error:"unauthorized", reason}` with `reason` one of `key_expired`,
`key_suspended` and `key_in_query`; `403 {error:"key_not_allowed", permission?}`
for a route no key may use — with the permission when it is one no key may
hold; `403 {error:"key_read_only"}` for working the home with a key that has no
`control`; and `429 {error:"rate_limited", retryAfterMs}` with `Retry-After`.
Making and changing keys adds `400 not_grantable`, `400 needs_control`,
`403 not_your_key` and `409 too_many_keys`.

**A refusal names the permission**, because "the hub said no" leaves a person
with no idea what to ask for; turn it into a sentence naming the thing, not the
role — a home that has edited its matrix may have granted it to Guest and
withheld it from Member. `403 owner_only` was the old shape and is gone; a
client that still recognises it loses nothing by keeping the branch for older
hubs.

Cameras and panels name their own refusals: `404 camera_not_found`,
`409 camera_busy`, and `502` for a camera the hub could not or would not relay
(`camera_unreachable`, `camera_unverified`, `camera_address_refused`,
`camera_bad_response`); `400 unsupported_panel_kind`, `400 invalid_panel`,
`404 no_such_version`, `409 too_many_panels`, `409 panels_full` and `507 storage_low`. Read the code as an open string —
the status alone already says which kind of answer it is.
