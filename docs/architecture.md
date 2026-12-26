# Architecture

The hub is a single Node.js service (`hubd`) with an MQTT broker beside
it (Mosquitto) and, when a coordinator is plugged in, Zigbee2MQTT. Its store is
a SQLite file. One hub hosts exactly **one home**; sharing a home means granting
members access to the hub. They therefore share **one name** — `HUB_NAME` seeds
it on a hub's first boot, `core/home.ts` owns it after that, and `PATCH /home`
is the only thing that changes it (see [api.md](api.md)).

Everything runs as systemd units on Linux — no Docker, and no database server.
That is a memory decision as much as a simplicity one: the smallest board this
is meant to run on, a Raspberry Pi Zero 2 W, has 512 MB, and the Docker daemon
plus a stock Postgres wanted half of it before the hub had started.

```
                       ┌────────────────────────────── hubd ─────────────────────────────┐
 Zigbee USB stick ──▶ Zigbee2MQTT ──MQTT──▶ ZigbeeAdapter ─┐                             │
 DIY / wired devices ────────────MQTT────▶ MqttAdapter ────┤        ┌─ REST /api/v1 ─────┼──▶ gethome apps
 Matter devices ◀──UDP/mDNS──▶ MatterAdapter (matter.js) ──┤        │                    │    (iOS, Studio)
                       │                                   ▼        │                    │
                       │                            DeviceRegistry ─┤                    │
                       │                       (canonical schema)   │                    │
                       │                                   │        └─ WebSocket events ─┼──▶ live state
                       │                               SQLite file                       │
                       └──────────── mDNS advertise _gethome._tcp ───────────────────────┘
```

## The pieces

| Module | Responsibility |
|---|---|
| `src/schema/` | The canonical device schema: 28 capability kinds (27 declarable, incl. a universal `custom` fallback, and `camera`, which the hub derives), 16 device kinds, typed endpoint state, command intents (incl. IR learn/replay + `setCustomField`), unit conversions, Matter device-type catalog, zod wire schemas. Dependency-free (zod only) — everything else derives from it. |
| `src/adapters/` | Protocol drivers. Each implements `ProtocolAdapter` and talks to the rest of the hub only through the narrow `AdapterBus` (announce devices, report state, execute commands). Adapters never touch the database or the API. |
| `src/core/registry.ts` | `DeviceRegistry` — implements the `AdapterBus`: persists devices/endpoints, merges state patches (per-device write queue + write-through cache), fans events out, routes commands back to the owning adapter. An adapter that fails to start is isolated; the hub keeps running — and its devices are marked offline, because a radio that isn't there cannot report them. A removed device is held off the home until its adapter has unpaired it (`pendingForgets`, kept in the settings table and handed to the adapter at its next start), so a radio that is slow or off cannot hand it back as a new device — see [api.md](api.md#taking-a-device-out-of-the-home-delete-devicesid). |
| `src/core/pairing.ts` | Claim flow: boot pairing code → first claim = owner; owner-minted invite codes (15 min TTL) → members. Opaque bearer tokens, sha256-hashed at rest. |
| `src/core/api-keys.ts` | A member's **API keys** for their own software — a table of their own (`api_keys`), sha256-hashed at rest, read on every request. A key acts as its member, narrowed to what it was given (`AccessService.canThrough`), and only while its member's role holds `hub.apikeys`. Holds in memory only what is deliberately not a row: the exact last use (written through hourly), the last refusal, and a per-key rate bucket. See [api.md](api.md#api-keys). |
| `src/core/crypto.ts` | Hub identity + AES-256-GCM key in `<data>/hub-secret.json` (survives database resets), token generation/hashing, secret encryption. |
| `src/core/radio.ts` | The owner's Matter-or-Zigbee choice on a board that affords one radio, as a word in `<data>/radio-mode`, plus the moment it was asked for in `<data>/radio-requested`. Records only — applying it is root work, so a `.path` unit hands it to `gethome-zigbee-detect`. The moment is on disk because applying a radio **restarts the process that recorded it**, and an app polling across that gap used to draw "can't reach your hub" over a deliberate change. See [zigbee.md](zigbee.md#zigbee-or-matter-on-a-small-board) and [api.md](api.md#a-radio-switch-in-flight-radioapplying). |
| `src/core/wifi.ts` | The Wi-Fi the hub hands a Matter accessory it is taking on over Bluetooth. Read from a file root writes for it (`/etc/gethome/wifi.env`), never from the system's own network configuration — the PSK is in a root-owned profile and the point of the service account is that it cannot read one. |
| `src/core/wifi-networks.ts` | The Wi-Fi networks the hub knows, so it can be told about another before it is moved. Records only, like `radio.ts` and `update.ts`: a change is one file in `<data>/wifi/`, a `.path` unit hands it to `deploy/wifi-networks.sh`, which changes NetworkManager as root and writes back the list and the outcome. The password is turned into the network's key before anything is written. See [api.md](api.md#wi-fi-networks-settingswifi). |
| `src/core/mqtt-device-accounts.ts` | A **broker account for each device**, named for the device and confined to its own topics by two static `%u` lines in mosquitto's ACL. A table of its own (`mqtt_device_accounts`) holding the broker's own hash of each password, never the password. Records only, like `wifi-networks.ts`: the whole list goes into `<data>/mqtt-accounts/`, a `.path` unit hands it to `deploy/mqtt-accounts.sh`, which rebuilds mosquitto's password file and ACL as root and has the broker read them again. Follows the registry's `deviceRemoved`, so an account ends with its device. See [api.md](api.md#a-broker-account-for-each-device-mqttdevice-accounts). |
| `src/core/studio-services.ts` | gethome studio's services on the hub's own machine (units `ds-<service>-<project key>` in `ds.slice`), which go **before anything of the hub's own**: the memory watch in `core/radio-pressure.ts` stops them at the warning level before it hands a radio back, and this watches the card every five minutes and stops them below the 150 MB the next update needs. What runs is read from the cgroup tree, so it needs no privilege and no process. Records only, like `wifi-networks.ts`: a request in `<data>/studio-services/`, a `.path` unit hands it to `deploy/studio-services.sh`, which stops them with `systemctl disable --now` and writes back which; the hub keeps the last time, says it in a `hub.services-stopped` row and on `GET /hub` (`studioServices`). See [api.md](api.md#gethome-studios-services-on-the-hubs-machine-studioservices). |
| `src/core/auto-update.ts` | The hub updating itself, **only once somebody in its home has switched that on** — off on every hub by default. Inside its quiet window, once nothing is happening (nobody has asked for anything for half an hour, no rule running or due, nobody pairing), it asks for the update exactly the way `POST /system/update` does, so the runner, health check and rollback are unchanged. A build is installed by itself only once it has been on `main` for a day; one that rolled back here is never tried by itself again — heard from `watchUpdateOutcomes` in `core/update.ts`, since the runner says how a run ended only after the hub is back; a branch build never updates itself. See [api.md](api.md#automatic-updates). |
| `src/core/quiet-hours.ts` | When the home is used, hour by hour, so an automatic update can pick the two hours it is used least. Counts requests somebody made and rules that did something — from the bus, in memory, written at most hourly — and keeps fourteen days in UTC buckets, read in the home's own timezone. Records only while automatic updates are on. |
| `src/core/device-network.ts` | Whether an offline device is on a Wi-Fi network the hub has left, compared on every render from what the device said (`wifiNetwork`) and the hub's own network list — `offlineElsewhere` on the device wire. Stores nothing. |
| `src/adapters/matter/setup-code.ts` | What a setup code actually says: passcode, discriminator, and — from a QR only — the accessory's own `discoveryCapabilities`, which decides whether the hub looks over Bluetooth, over IP, or both. A manual code says nothing about discovery, and that absence is answered by looking everywhere. |
| `src/adapters/matter/ble.ts` | Bluetooth for commissioning, and the named reason when there isn't any. The dependency is optional and the import dynamic, so a hub whose BLE stack is missing still runs Matter over IP and says so on `GET /hub`. |
| `src/adapters/matter/neighbours.ts` | Where every Matter accessory the hub owns is on the link — the link-local address and MAC it reports about itself — in `<data>/matter-neighbours`. Records only, like `radio.ts`: the Wi-Fi keep-alive runs as root, validates every line, and asks by unicast after each accessory the kernel has no link address for, because finding one again otherwise starts with a multicast some routers lose. See [matter.md](matter.md#the-network-matter-needs-and-what-the-hub-does-about-each-part). |
| `src/adapters/matter/wifi-network.ts` | Which Wi-Fi a Matter accessory is on, from its own cached `NetworkCommissioning` list, so it is known while the accessory is out of reach. Announced as the descriptor's `wifiNetwork`. |
| `src/adapters/zigbee/coordinator.ts` | Whether a Zigbee coordinator is plugged in, read back from what `gethome-zigbee-detect` recorded. What tells "this hub has no stick" apart from "the stick is here and Matter has the board" — both are `connected: false` and they need opposite words. |
| `src/core/permit-join.ts` | The Zigbee join window and its countdown. A window longer than one 254-second grant is several, with the last sized to land on the deadline; `bridge/info` is the authority over our own timer. See [api.md](api.md#the-zigbee-join-window). |
| `src/core/mqtt-observer.ts` | A read-only tap on the broker for the apps' traffic inspector. Reference-counted (connected only while somebody is watching), byte-bounded ring buffer, **nothing persisted**, and not an input to anything — see the design rule below. |
| `src/core/ai-runs.ts` | One row per mapping-agent run: what it searched for, what it read, what it submitted, what it cost. A summary, never a transcript; bounded at 40 steps and 250 runs. |
| `src/ai/library.ts` | The device-mapping library over the `ai_mappings` cache: list, download, upload, forget, and hand a rejected descriptor back to the agent to repair. Only `repair` needs a credential, and it loads the agent on demand so the API never carries the Anthropic SDK. |
| `src/core/favorites.ts` | Who has pinned what. A favorite is one **member's**, so it is a row per (device, member) and `GET /devices` renders the boolean per caller — see [api.md](api.md#favorites-are-per-member). Loaded once at boot and kept in memory; it forgets a device when the device is removed and a member when their membership ends, because both deletes are done by the cascade. |
| `src/core/home.ts` | The one name a hub and its home share. `HUB_NAME` seeds it on a first boot and is inert afterwards; `PATCH /home` is the only writer, and a rename re-publishes mDNS. |
| `src/cameras/` | The camera proxy. An app asks the hub for a still or a live MJPEG stream by device, endpoint and stream id; the hub fetches it from the address the camera announced — plain http to a private IPv4 address that isn't its own, after the board proves it is the device — and relays it with one upstream per stream. Nothing is recorded and no address reaches an app. See `src/cameras/CLAUDE.md` and [security.md](security.md). |
| `src/panels/` | Panels — on a device's page, on the home's, in a chat — every kind in one collection, with versions, drafts and what each remembers. Files under `<data>/panels/blobs/` by the digest of what is in them, served from the stored manifest, bounded in size, count and type, and indexed in memory because the device wire that carries them is synchronous. `kit/<version>/` is the design kit they are made of, served as it is; `check.ts` reads a panel against the kit and the home; `glance.ts` compiles its faces for a Home Screen. Nothing in it imports `src/ai/`. See [panels.md](panels.md) and `src/panels/CLAUDE.md`. |
| `src/db/` | drizzle over `better-sqlite3`, one file at `<data>/hub.db` (WAL, `synchronous = NORMAL`, foreign keys on). No pool, no socket, no second process. Schema + committed SQL migrations, run automatically at boot. |
| `src/automations/` | The rules a home runs by itself, and the scenes the apps draw — one object, since a scene is an automation with a `manual` trigger. A zod DSL that is **interpreted, never executed**; an engine hung off the bus so nothing on the report path changes; and five device guards that hold whatever a document says. See [automations.md](automations.md). |
| `src/ai/automation-*.ts` | Writing those rules in conversation. **Authoring only** — the engine above runs with no key and keeps running when one is taken away. Seven tools, no web access, `submit_automation` the only answer channel. See [automations.md](automations.md#writing-one-in-conversation). |
| `src/ai/panel-*.ts` | Making a panel in conversation: the third agent on the shared chat runtime. It writes drafts through `src/panels/` and is answered by its checker; nothing it writes is run here, or shown on a page before somebody says so. See [panels.md](panels.md#making-one). |
| `src/ai/` | AI device adaptation — the mapping agent (a tool-use loop on the Anthropic Messages API) plus descriptor DSL, model allowlist, failure taxonomy, and backoff — see [ai-adaptation.md](ai-adaptation.md). |
| `src/portraits/` | The pictures a home has had drawn of its devices — files under `<data>/portraits/` beside a `device_portraits` row, bounded per device and per hub, drawn by OpenAI on the home's key. See [portraits.md](portraits.md). |
| `src/room-pictures/` | The home's rooms drawn from photos of them, by day and by night, with the devices read off the picture — files and a manifest under `<data>/room-pictures/`. See [api.md](api.md#room-pictures). |
| `src/photos/` | The photos a home, or one person, chose to keep — the photos a room or a portrait was drawn from, and the ones a person adds to a chat. **Off until asked twice** (the request and the switch for its kind), kept only while the hub has more than 2 GB free, each living as long as what it was kept for; files under `<data>/photos/` beside a `kept_photos` row. Never processed and never sent anywhere by being kept. See [api.md](api.md#photos-the-hub-keeps). |
| `src/api/` | Fastify REST + WebSocket — see [api.md](api.md). |
| `src/mdns/` | `_gethome._tcp` advertisement with `id`/`ver`/`api`/`claimed` TXT records — through **avahi** where it exists (a static service file) and in-process `@homebridge/ciao` where it doesn't. **IPv4 only**, because the API binds `0.0.0.0`: publishing an AAAA a client would try first is publishing an address the hub does not answer on. |

## Design rules

1. **One schema.** Every protocol is translated *into* the canonical schema at
   the adapter boundary. Nothing downstream (registry, API, apps) knows or
   cares which protocol a device speaks.
2. **Adapters are plugins.** They see only the `AdapterBus`. Adding a protocol
   (e.g. a future BLE or KNX adapter) means one new directory under
   `src/adapters/` and one registration line in `src/index.ts`.
3. **Units are load-bearing.** The unit conventions in
   [device-schema.md](device-schema.md) are a compatibility contract with the
   gethome apps. Never change them; version the wire format instead.
4. **The hub must boot with nothing attached.** No Zigbee stick, no Matter
   device, no MQTT client — the API and claim flow still work.
5. **Fail soft.** Adapter crashes are logged + surfaced as activity, never
   fatal.
6. **Nothing is unsupported by default.** Devices are made usable in three
   layers, tried in order: (1) **typed capabilities** for anything that fits
   the canonical schema; (2) **generic custom fields** (the `custom`
   capability) for every other exposed parameter, generated statically from
   the protocol's own metadata; (3) **AI adaptation** for the genuine gaps
   layer 2 can't hold, and to upgrade generic fields to typed capabilities.
   Layers 1–2 are static (no key, no cost). A leftover parameter must never be
   silently dropped — settings and vendor knobs become fields, only pure
   telemetry is hidden. See [zigbee.md](zigbee.md) ("The three layers of
   device support") and [device-schema.md](device-schema.md) (the `custom`
   capability).
7. **Observing is not an input.** The hub can show an app everything on its
   broker (`core/mqtt-observer.ts`), and none of it feeds device adoption or
   the AI mapper: adoption reads the retained `bridge/devices` registry, and
   the agent's only input is one device's entry from it. Permit-join requests,
   bridge logs and hub status are not devices, and `notDeviceShaped()` refuses
   them rather than leaving that to convention — see
   [ai-adaptation.md](ai-adaptation.md) ("What can reach the agent, and what
   cannot").
8. **A radio that isn't running says so.** Per-device reachability only ever
   arrives *from* a running radio, so nothing but the radio itself can report
   that it has taken every device behind it away. `AdapterBus` therefore
   carries `radioReachabilityChanged(adapter, reachable)` beside the per-device
   one, and `DeviceRegistry.start()` fires it for any adapter that is not
   registered or failed to start. Without it the devices come back out of
   SQLite with the `online` they last had and keep it for ever: on a one-radio
   board, switching to Matter left the Zigbee half of a home reading perfectly
   healthy while answering no command — see
   [zigbee.md](zigbee.md#zigbee-or-matter-on-a-small-board).
9. **Watching costs nothing when nobody watches.** The traffic tap and the
   optional WebSocket streams are reference-counted and opt-in: no listener is
   attached and no broker connection is opened until a client asks, and none of
   what they carry is written to disk. A phone showing a room of lights must
   not pay for a developer tool it never opens, and a hub must not write one
   row per sensor report onto an SD card — the same arithmetic behind the
   registry's `STATE_FLUSH_MS` debounce.

## Data flow

*Inbound (device → app):* device report → adapter translates to a canonical
state patch → `DeviceRegistry.stateChanged` merges it into the endpoint's
stored state (jsonb, survives restarts) → `stateChanged` event → WebSocket
frame to every connected app.

*Outbound (app → device):* `POST /devices/:id/endpoints/:eid/commands` with a
canonical command → registry routes to the owning adapter → adapter translates
(Z2M `/set` payload, Matter cluster command, MQTT convention topic). The app
applies the change optimistically; the device's real report reconciles it.

*Sideways (what happened → everyone):* the outbound path also writes one
`activity` row, which is where the apps' history comes from — every member gets
it over REST and over the WebSocket, so a phone that was closed all day opens on
the same feed as one that was watching. Only *asks* and discrete transitions are
written; a device reporting is not one, or the log would be the write storm
`STATE_FLUSH_MS` exists to prevent. Bounded at 5 000 rows and 30 days — see
[api.md](api.md#the-activity-log).

## Security model (v1, LAN-only)

The owner-facing version — what stays home, what leaves, what never to forward —
is [security.md](security.md).

- Transport is plain HTTP/WS on the LAN; the API is bound to the local
  network. Remote access will arrive as an authenticated relay through the
  gethome server (future work) — the hub will never be port-forwarded.
- AuthN: opaque bearer tokens issued at claim time, sha256-hashed at rest —
  and a member's **API keys**, the same kind of secret with a leash: they act as
  their member and do only what they were given. `api/auth.ts` resolves either
  to the member row, so everything that writes a member id keeps working, and
  keeps the key beside it on the request.
- Every route declares what an API key may do there — `read`, `control`, a
  named permission, `deny` — and a route that declares nothing is closed to keys
  if it changes anything. `api/server.ts` records the table and
  `test/api-keys.test.ts` pins it, route by route.
- AuthZ: roles are rows and permissions are a named vocabulary — Owner, Member
  and Guest ship built in and a home can add its own; working a device is the
  floor, and the owner is never evaluated against a table (see
  [api.md](api.md#roles-and-permissions-in-full)). Favorites are per member, not
  per home.
- Secrets: the AI credential (an Anthropic API key) AES-256-GCM-encrypted
  with the hub secret; the key file is 0600 and never leaves the machine.
