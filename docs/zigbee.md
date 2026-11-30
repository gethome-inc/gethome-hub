# Zigbee support

Zigbee devices join through [Zigbee2MQTT](https://www.zigbee2mqtt.io) (Z2M)
and a USB coordinator stick. The hub never speaks Zigbee itself — it consumes
Z2M's MQTT interface, which keeps the enormous Z2M device library and tooling
available.

## Which coordinator

The buyer's version, with the full list of what the hub recognises, is
[hardware.md](hardware.md#the-zigbee-coordinator). Known-good sticks, all of
which `zigbee-detect.sh` recognises without help:

- **SONOFF ZBDongle-E** (EFR32MG21) or **ZBDongle-P** (CC2652P)
- **dresden elektronik ConBee II / ConBee III**
- **Home Assistant SkyConnect / Connect ZBT-1**

Others usually work — anything Zigbee2MQTT supports does — but a stick built on
a bare USB-serial bridge (CP210x, CH340, FTDI) cannot be told apart from a 3D
printer or a UPS, so it is offered to you rather than adopted automatically.
See [Finding the coordinator](#finding-the-coordinator).

**Without a coordinator the hub runs Matter, Wi-Fi and MQTT devices only.** On a
board with **1 GB of memory or less** there is a second consequence: a full
house of Matter *and* Zigbee2MQTT does not comfortably fit, so that board is set
up to run *one* of them — see
[Zigbee or Matter on a small board](#zigbee-or-matter-on-a-small-board). A board
with **2 GB or more** runs both together and never makes the choice. It is the
memory that decides, not the model: a 1 GB Pi 4 and a Pi 3 are in the small tier
beside the Zero 2 W.

## Setup

1. Plug the coordinator into the hub machine. **Order doesn't matter** — before
   or after installing the hub, see
   [Finding the coordinator](#finding-the-coordinator).
2. Start Zigbee2MQTT:
   - **Linux/Pi:** nothing to do. `install.sh` installs Zigbee2MQTT and the
     detector; the detector starts the `gethome-zigbee2mqtt` service when a
     coordinator is there and stops it when there isn't — at every boot and on
     every plug or unplug. To pin a specific device (a generic USB-serial
     bridge the detector will never adopt on its own),
     `install.sh --zigbee /dev/serial/by-id/usb-...`. Prefer `by-id` paths:
     `/dev/ttyACM0` moves the moment another USB device appears.

   **The service is installed but not enabled**, and that is the point.
   Zigbee2MQTT is a second full Node.js process — around 150 MB — and on a
   512 MB board, holding that open to wait for hardware nobody has bought is
   memory the hub needs. The detector owns whether it runs.
3. Open the network from the gethome app (or
   `POST /api/v1/zigbee/permit-join {"seconds":120}`) and put the device in
   pairing mode.

### The channel, and why the default is the wrong one here

**Zigbee and Wi-Fi are the same 2.4 GHz band, and Zigbee2MQTT's default channel
sits inside the commonest Wi-Fi channel there is.** 802.15.4 channels 11–26 are
2 MHz wide and 5 MHz apart from 2405 MHz; a 20 MHz Wi-Fi channel covers its
centre ±11 MHz. So channel 11 — 2405 MHz — is inside Wi-Fi channel 1
(2401–2423), and on this hardware the two radios are centimetres apart: the
coordinator hangs off the Pi's USB socket and the Wi-Fi antenna is printed on
the board next to it.

**What it costs is retries and throughput, in proportion to how busy the Zigbee
side is**, and the size matters. A Zigbee frame is tens of bytes at 250 kbit/s,
so a quiet home occupies a fraction of a percent of the air and the collision
costs almost nothing; a chatty one — a power meter reporting every few seconds,
a network under load — costs progressively more. It is a **standing handicap on
the Wi-Fi**, not an outage: reach for it when a hub is slow or lossy, not when
it disappears completely, which is a link that is down or a path that is broken
and wants looking for elsewhere. What makes it worth avoiding is that it is free
to avoid before the network exists and expensive afterwards.

So `install.sh` picks the channel furthest from whatever Wi-Fi channel the hub
is associated on, and does it **only when this hub has never formed a network** —
no `configuration.yaml` and no `coordinator_backup.json`. Channel 26 is left out
(several regions cap its transmit power, and some devices will not join on it),
and a hub with no 2.4 GHz Wi-Fi to measure gets 25, which is clear of Wi-Fi 1
and 6. A hub on 5 GHz is one of those: its own uplink cannot collide with
Zigbee, but the home's 2.4 GHz radio still can, and measuring "furthest" from
5180 MHz would have picked channel 11, inside Wi-Fi 1.

**A hub that already has a network is told rather than moved.** Every install
before this chose nothing and formed on 11, so the installer compares the
network's channel against the Wi-Fi the hub is associated on and emits a
`@@WARN@@` when they overlap, naming both, the channel to move to, and the cost
of moving. It has to be said out loud because nothing else will say it: the
coordinator is reached, the devices report, `zigbee.connected` is `true`, and
what suffers is the other radio. It is worded as a standing handicap, never as
a diagnosis of an outage.

**And it is said once.** `gethome-hubctl update` re-runs the installer, and
`update-runner.sh` collects every `@@WARN@@` into `status.json`, which the hub
serves and the app draws on its update checklist — so a warning here is one the
owner meets on every update, for ever, about the one thing they cannot act on
without re-pairing their battery devices. The message is true and worth
hearing; hearing it eleven times is what makes it worthless. It is remembered
in `/etc/gethome/zigbee-channel-notice`, keyed on the **pair**: which Zigbee
channel against which Wi-Fi frequency. Move either — a router put on another
channel, a network re-formed — and it is said again, because the situation may
have become worse or gone away and the sentence names both frequencies. Clear
the collision entirely and the memory is deleted, so one appearing later is
announced afresh rather than swallowed by a note about the last one.

**An existing network keeps the channel it formed on**, whatever the Wi-Fi under
it has done since. Moving it is not an upgrade: mains-powered routers usually
follow, sleepy end devices usually do not, and the home wakes up to a list of
things that have to be paired again. Changing the channel of a home that already
works is the owner's decision, made in Zigbee2MQTT, with that cost understood.

### Finding the coordinator

`deploy/zigbee-detect.sh` is the single authority on which USB device is a
Zigbee coordinator, **and on whether Zigbee2MQTT runs at all**. `install.sh`
installs it as `gethome-zigbee-detect.service`, which runs at every boot and
from a udev rule that fires on any USB serial device appearing *or*
disappearing — so a stick bought two months later starts working the moment it
is plugged in, with nothing for the user to re-run and no reboot.

It classifies a device three ways, and the middle one is the point:

| Verdict | Signal | What happens |
|---|---|---|
| `certain` | the USB product string names a coordinator (`zigbee`, `zbdongle`, `conbee`, `slzb`, `cc2652`, `efr32`, …), or the `vendor:product` id is a coordinator and nothing else (ConBee, CC2531) | `/etc/gethome/zigbee.env` gets the device path and `gethome-zigbee2mqtt.service` is started |
| `maybe` | a generic USB-serial bridge (CP210x, CH340/CH9102, FTDI) — what a Sonoff uses, and also a 3D printer, a UPS, a GPS puck, an Arduino | reported as `@@ZIGBEE_MAYBE:<device>@@`, **never** configured automatically; gethome studio offers it for the user to pick |
| `no` | not USB serial, or unknown ids | ignored |

Auto-enabling on `maybe` would hand someone's 3D printer to Zigbee2MQTT, so
it deliberately does nothing instead.

Nothing found means the service is **stopped**, not left waiting. Zigbee2MQTT
is a second full Node.js process; leaving it up against a device node that has
gone is a restart loop, and leaving it up on a board with 512 MB is memory the
hub needs.

The device path is written as a `ZIGBEE2MQTT_CONFIG_SERIAL_PORT` override, never
into Zigbee2MQTT's own `configuration.yaml` — that file holds the network key
and the paired-device list, and rewriting it on a replug would lose the user's
whole Zigbee network.

**Two paths for one stick, and each is used for what it is good at.**
`ZIGBEE_ADAPTER` in `/etc/gethome/zigbee.env` is the stable `by-id` name: it is
our record of *which* device this is, and it survives reboots and replugging.
`ZIGBEE2MQTT_CONFIG_SERIAL_PORT` is the node that name resolves to
(`/dev/ttyACM0`), because that is the only form Zigbee2MQTT's adapter discovery
can match.

Since 1.41 Zigbee2MQTT will not guess an adapter type. With no `serial.adapter`
set it discovers one by comparing the configured port against
`SerialPort.list()`, which reports real device nodes — so a `by-id` path equals
none of them, every port is skipped, and it exits with `USB adapter discovery
error (No valid USB adapter found)` while a correctly identified coordinator
sits right there. Reproduced against zigbee-herdsman 10.8.0 with a real
dongle's port data.

Setting `serial.adapter` would also work and would keep the `by-id` path, and it
is the worse fix twice over: it means keeping a copy of upstream's device table
here, and with a `by-id` path the *options* lookup still misses, so the `rtscts`
some adapters need is silently not applied. Handing over the resolved node lets
upstream identify the stick from its own table, correctly, options included.

The instability `by-id` exists to avoid is handled rather than ignored: the
detector re-runs at boot and on every plug and unplug, `gethome-zigbee2mqtt` is
never enabled on its own so it only ever starts after the detector has written
the current node, and the change check covers both paths — a renumbered node is
rewritten and the service restarted before it can matter.

**One setting is the exception: `onboarding: false`.** Zigbee2MQTT 2.x offers a
browser setup wizard and does not bring the Zigbee stack up until somebody
completes it. On this hub there is nothing for that wizard to ask — the serial
port and the broker both arrive as environment overrides — so what it produces
is a service that is `active (running)`, holds a correctly identified
coordinator, reports nothing wrong, and never pairs anything. The only trace is
one journal line offering a page on port 8080.

The environment override can't carry this on its own: upstream ignores
`ZIGBEE2MQTT_CONFIG_ONBOARDING` when no `configuration.yaml` exists yet
([Koenkk/zigbee2mqtt#32224](https://github.com/Koenkk/zigbee2mqtt/issues/32224)),
which is exactly the fresh install. So `install.sh` sets the variable *and*
puts the setting in the file — creating it if absent, or replacing the single
`onboarding:` line if present. Never a rewrite: the network key and the device
list have to survive. If that change is made while Z2M is running, `install.sh`
restarts it, because the detector only restarts on a changed device path.

All of that is done as the hub's own account, which owns the directory, and
never as root. Root had been doing the checks in the name of whoever ran the
installer, and a login user running it with sudo (`curl … | bash`, or
`gethome-hubctl update` without sudo) cannot see into `/var/lib/gethome` while
the install has it at 0750. The existing `configuration.yaml` looked absent, and
a fresh one was written over a working network's key, PAN IDs and channel. Now
the file is only ever created where nothing exists (create-only, so a wrong
check cannot replace anything), and an edit writes the whole file beside the
old one and renames it into place, so a power cut leaves one or the other.

**And its log keeps none of the traffic.** At `info`, its default, Zigbee2MQTT
logs every message it publishes — `MQTT publish: topic '…', payload '…'`, a line
per device report — into `<Z2M data>/log/` and, through the console, into the
journal the installer makes persistent on the card; it also echoes each one on
`bridge/logging`, which doubles the Zigbee traffic on the broker. That is where
the traffic the hub's own tap never stores (`MqttObserver`, below) was being
written down after all. So the unit holds only the MQTT namespace at
`warning`, with
`ZIGBEE2MQTT_CONFIG_ADVANCED_LOG_NAMESPACED_LEVELS={"z2m:mqtt":"warning"}` —
the example upstream's own settings schema gives. Everything else it says at
`info` (a device joining, an interview, an update) still reaches the log, and so
does every error, including the lines `diagnosis.ts` and the write-failure relay
read; what is left of the MQTT namespace is the broker going wrong, which at
worst names a message it could not send. The whole assignment is single-quoted
in the unit because systemd removes double quotes anywhere in an `Environment=`
line, and `{z2m:mqtt:warning}` would stop Zigbee2MQTT starting at all. Upstream
copies the value into `configuration.yaml` at every start, as it does each
override here. Logs written before a hub got this still hold traffic until they
age out: Zigbee2MQTT keeps its ten newest runs' logs, and the journal is capped
at 64 MB.

**A started service is not a working radio, so the installer asks.** Presence of
a device node only proves something is plugged in, and the detector's success
means "I found a coordinator and started the unit" — neither says Zigbee2MQTT
ever reached the stick. The hub already answers that: `GET /api/v1/hub` carries
`zigbee: {enabled, connected}`, where `connected` is the Z2M bridge saying it is
online rather than the broker merely being up. So after starting the service
`install.sh` polls that for a minute and, if it stays false, emits `@@WARN@@`
naming the journal to read — and drops Zigbee from `@@CAPABILITIES@@`.

That check is not decoration. It is the difference between an install that ends
"this hub can talk to Zigbee" and a hub that pairs nothing: a missing
`ZIGBEE2MQTT_CONFIG_SERIAL_PORT` override, a coordinator on the GPIO header with
the UART still off (`enable_uart=1` plus the Bluetooth swap in `config.txt` —
the one case that genuinely needs a reboot), or a stick that needs its firmware
flashed all leave the unit running and the install "successful". A warning,
never a failure: the hub itself is fine and the coordinator stays configured.

**The identification tables are duplicated** in Studio's
`Models/ZigbeeModels.swift` (`ZigbeeCatalog`), which classifies devices during
the SSH preflight — before this script exists on the machine. Change both
together, or the two will disagree about the same hardware.

### The coordinator's own firmware

Identifying a stick and being able to talk to it are different things, and the
gap between them has one near-universal cause.

A **SONOFF ZBDongle-E ships running EmberZNet 6.10 (EZSP v8)**. Zigbee2MQTT's
`ember` driver needs **EZSP 13 or newer — NCP firmware 7.4.x**. So a brand-new
dongle gets all the way to a working serial link and then refuses:

```
zh:adapter:discovery: Matched adapter=ember path=/dev/ttyACM0, score=4
zh:ember:uart:ash: ======== ASH connected ========
zh:ember:ezsp: ======== EZSP started ========
error: Adapter EZSP protocol version (8) is not supported by Host [13-19]
```

Everything above that last line is the hub working correctly — the stick was
found, identified, opened and answered. Only the firmware is behind.

Flashing is a one-time job and needs no hardware. SONOFF's browser flasher —
<https://dongle.sonoff.tech/sonoff-dongle-flasher/>, the flasher itself and not
the site root — talks to the dongle over WebSerial in Chrome or Edge (Safari
cannot), identifies it, and proposes the current Stable build on its own. The
NCP images are at
<https://github.com/itead/Sonoff_Zigbee_Dongle_Firmware> for anyone who wants
them, but the browser flow never needs that page. Other EZSP coordinators
(SkyConnect, SLZB, Connect ZBT) have their maker's own equivalent; the steps are
the same.

**Never quote the log's numbers as the version to install.** `(8)` and `[13-19]`
are *EZSP protocol* versions. Every flasher shows *firmware* versions instead —
SONOFF's offers `6.10.3 → 8.0.2` for this very stick. Put "needs 13 or newer" in
front of somebody looking at an `8.0.2` and the download they should take looks
like the wrong one. So `install.sh`, the hub's `zigbee.problem` summary, and
Studio's card all say *what to do* and leave both numbers in the raw log line.

`install.sh` matches this case by name rather than pointing at the journal —
the person watching the install is usually on another machine, where "check
`journalctl`" is homework they cannot do.

**The repair path has a trap of its own, and the detector clears it.** A
coordinator with old firmware lets Zigbee2MQTT *start* and then refuses, so
`Restart=always` retries it every `RestartSec` until `StartLimitBurst` is spent —
five failures inside two minutes — and systemd parks the unit in `failed` with
`start-limit-hit`. After that `systemctl start` returns an error instead of
starting anything, until the failure is reset ([systemd.unit(5)][unit]). That is
exactly the state the owner is in when they unplug the stick, flash it, and plug
it back in: the fix worked, the device path is unchanged, and the start would
fail with *"start request repeated too quickly"* on a coordinator that is now
perfectly good. So `zigbee-detect.sh` runs `systemctl reset-failed` before
starting a unit that isn't active. It is not a way around the rate limit — that
exists to stop a *tight* loop, and this script only runs at boot and on USB
events, so reaching that line means the hardware situation just changed.

[unit]: https://www.freedesktop.org/software/systemd/man/systemd.unit.html#StartLimitIntervalSec=

**The hub is not flashing anything, and that is a decision.** Doing it from the
Pi would mean carrying a Python toolchain and a per-device firmware table onto a
415 MB board, writing images to radios nobody here can test, and doing it to
hardware the owner did not ask us to touch — and a bad write bricks the stick or
resets its NVM3, taking the paired network with it. The vendor's own browser
flasher is one cable and one click, it is the tool their firmware is published
for, and it is the user's decision to make. So the hub's job is to *say what is
wrong precisely enough that the fix is obvious*, which is the next section.

### The hub says why the radio is down (`zigbee.problem`)

`install.sh` only names this failure while the install is on screen. An owner
who plugs a coordinator in a month later gets `zigbee.connected: false` and
nothing else, and the reason is in a log on a machine they are not looking at.

The hub can answer this itself, and it needs no privileges to: Zigbee2MQTT
writes `<Z2M data>/log/<timestamp>/log.log` into a directory owned by the same
service account the hub runs as. So `src/adapters/zigbee/diagnosis.ts` reads the
newest run's log (tail only, seeked — these grow without bound), matches it
against the failures worth naming, and `GET /hub` carries the answer as
`zigbee.problem` — see [api.md](api.md#why-zigbee-is-down-zigbeeproblem) for the
wire shape and the `kind` list. Every app gets it, not just the one that
happened to be watching the install.

Four rules hold this together:

- **An unrecognised log yields nothing.** A wrong diagnosis is worse than
  `connected: false`, which the caller already has. Patterns are ordered
  most-specific-first because they co-occur — a stick with old firmware also
  logs the generic "Failed to start zigbee-herdsman" a line later, and only the
  specific one helps.
- **`summary` is a whole sentence written by the hub**, so an app that has never
  heard of a new `kind` still says something true. `kind` is what an app branches
  on to offer a fix.
- **Nothing here may throw.** No Zigbee2MQTT, never started, an unreadable
  directory — all expected, all mean "nothing to say", and none of them may turn
  `GET /hub` (public, the health check) into an error.
- **It is read behind a 30-second cache** and only while Zigbee is enabled and
  not connected. A healthy hub never touches the disk for this, and a broken one
  does not re-read a log for every poll.

### Zigbee or Matter on a small board

**"Small" is a memory reading, never a model name.** `install.sh` divides
`MemTotal` by a single threshold — **1024 MB** — and writes the answer into
`GETHOME_RADIO`:

| `MemTotal` | `GETHOME_RADIO` | Boards that land here |
|---|---|---|
| more than 1024 MB | `both` | Pi 5, Pi 4 (2/4/8 GB), Pi 400, Pi 500, CM4/CM5 at 2 GB+ |
| 1024 MB or less | `one` | Zero 2 W, Pi 3 A+ (512 MB) · **Pi 3 / 3B+, Pi 4 1 GB, CM4 1 GB** (1 GB) |
| less than 400 MB | — | refused by the installer |

A board advertised as "1 GB" reports rather less than 1024 MB once the GPU has
taken its share (~920 MB on a Pi 4, ~950 on a Pi 3), and a 2 GB board reports
~1900 — so in practice the threshold reads as **2 GB or more runs both**. Two
consequences that are easy to miss and are the reason the rule is written here
rather than inferred from the boards:

- **A 1 GB Pi 4 is a one-radio board.** Nothing in the installer looks at the
  model, so "Pi 4" is not a capability. Never write copy that says a Pi 4 runs
  both — say *2 GB or more*. The apps had this wrong in five places at once.
- **1 GB is unmeasured, and it has its own ceilings anyway.** Every figure in
  this section came off a 512 MB Zero 2 W. A 1 GB board has about twice the room
  and is very probably fine on both radios; nobody has run it for a day to find
  out, so it is recommended one at a time and allowed two, exactly like the
  smaller board. What it no longer shares is the *ceilings*. It ran on the
  512 MB board's `MemoryHigh=200M`, which was a real fault rather than an
  untidiness: 200 MB against ~920 MB of `MemTotal` throttles the hub with
  hundreds of megabytes free, and throttling is exactly what the radio watch
  acts on — so a 1 GB board running both radios could have one handed back while
  its memory was fine. `install.sh` splits the tier at `TIGHT_BOARD_MAX_MB`
  (768 MB, with 490 and 920 either side of it and no board near it):

  | | 512 MB | 1 GB |
  |---|---|---|
  | hub `MemoryHigh` | 200M | **400M** |
  | hub `--max-old-space-size` | 160 | **320** |
  | Z2M `MemoryHigh` / `MemoryMax` | 170M / 230M | **320M / 400M** |
  | hub V8 flags | `--optimize-for-size --max-semi-space-size=1 --expose-gc` | `--optimize-for-size` |
  | hub glibc | `MALLOC_MMAP_THRESHOLD_=131072 MALLOC_ARENA_MAX=2` | defaults |

  **Reasoned from the same arithmetic, not measured.** A full home is ~70 (OS)
  + ~180 (hub with Matter) + ~150 (Zigbee2MQTT), so the 1 GB ceilings sit at
  roughly 2.3× the hub's measured both-radio peak and 2.5× Z2M's assumed
  full-home working set — and, unlike the tier above, they are **not
  over-subscribed**: 400 + 400 + 70 is 870 of ~920, where the 512 MB board
  deliberately promises 200 + 230 + 70 out of 415 and leans on zram to make it
  true. A ceiling is a bound on a leak there, not a squeeze. The semi-space pin
  is dropped for the same reason: it buys memory with garbage-collection
  throughput, which is a trade a board with 500 MB spare has no reason to make,
  while `--optimize-for-size` is measured as most of that 176 → 139 MB for half
  a second of startup and is worth taking anywhere. **The budget is the
  separate decision and still wants hardware**: `radio-pressure.ts` gates
  *acting* on `budget === 'one'`, so promoting this tier to `both` would take
  away its safety net along with its warning.

The arithmetic behind the threshold: a 512 MB board fits the operating system
(~70 MB), the hub (~119 MB), and **one** of Zigbee2MQTT (~150 MB, its own
process) or Matter (~60 MB inside the hub). Not both — in a *full* home. That
qualification is the whole of
[running both anyway](#running-both-on-a-board-measured-for-one), and it is
why the budget below is a recommendation rather than a refusal. Two separate
things decide which radio runs:

> **Those figures have been measured again, and they are conservative.** On a
> Zero 2 W with the desktop switched off, the memory cgroup finally enforcing,
> and one zram device rather than two, ten minutes after a restart, with no
> devices paired:
>
> | | assumed above | Zigbee only | both radios | both + BLE + 1 device |
> |---|---|---|---|---|
> | hub | 119 MB | 56 MB (peak 59) | **139 MB** (peak 144) | 138–146 MB (**peak 170**) |
> | Zigbee2MQTT | 150 MB | 80 MB (peak 86) | 64 MB (peak 86) | 30–44 MB |
> | `MemAvailable` | — | 135 MB | **89 MB** | 100–110 MB |
>
> The fourth column is the same board a year of changes later: Bluetooth
> commissioning switched on, one Matter plug commissioned and three Zigbee
> devices, watched for an hour. `high 0` and `oom_kill 0` throughout, no
> restarts, both radios live the whole time.
>
> **Then it was watched for seven hours, and that run is what settles the
> question this table kept deferring.** Sampled every ten minutes, both radios
> live, one Matter plug and three Zigbee devices:
>
> | | |
> |---|---|
> | hub, resident | 156–165 MB, **0 in swap** |
> | hub, `memory.peak` | **175 MB** against a 200 MB `MemoryHigh` — **flat for the last six hours** |
> | Zigbee2MQTT | 17–22 MB resident, 67–72 MB in zram (≈90 MB total) |
> | `MemAvailable` | 85–95 MB of 415 |
> | `memory.events`, both units | `high 0`, `oom_kill 0` |
>
> **It plateaus, and that is the finding.** A fresh start with both radios is
> 141 MB resident; it climbs to about 160 over the first hour and then stops.
> The peak had not moved by as much as 4 MB in six hours. So the growth people
> reach for to explain a Zero 2 W falling over after a week is not happening
> here — the board reaches a steady state 25 MB under the ceiling and sits
> there. **It was never throttled once**, which is the signal the watchdog acts
> on and the reason it never fired.
>
> **Matter's own cost is about 55 MB**, measured cleanly by switching a live
> hub between modes twenty minutes apart: 87 MB resident on Zigbee alone
> against 141 MB freshly started on both. That is close to the ~60 MB this
> table assumed all along. An earlier reading of 80–90 MB was wrong and worth
> naming, because the mistake is easy to repeat: it compared a both-radio
> process that had been up for hours against a freshly started Zigbee-only one,
> so it was measuring the plateau climb and calling it Matter.
>
> **What the board gives up to do this is visible, and it is not the hub.**
> Zigbee2MQTT drifts from 22 MB resident down to 17 as its zram share rises to
> 72 — the kernel compressing the optional process to make room for the pinned
> one, exactly as `MemorySwapMax=0` on `gethome-hubd` intends. `sshd` pays too,
> and noticeably: interactive logins to this board routinely take more than
> fifteen seconds to answer while `GET /hub` returns instantly. A hub that is
> healthy on a board that is tight is precisely the designed outcome, and the
> slow login is what tight looks like from outside.
>
> **The one thing seven hours cannot tell you is what four devices cannot tell
> you.** Z2M's working set grows per device and it is already 90 MB here; this
> is a home with three Zigbee devices in it. The plateau is a fact about this
> home on this board, and the rule below is unchanged for that reason.
>
> #### How this was measured, so it can be measured again
>
> Nothing was installed permanently: a shell script on the Pi, a `crontab`
> line every ten minutes appending one CSV row, and both removed afterwards.
> The whole of what it read is four files, none of which need root:
>
> | | |
> |---|---|
> | `/sys/fs/cgroup/system.slice/gethome-hubd.service/memory.{current,peak,swap.current,events}` | the hub |
> | `…/gethome-zigbee2mqtt.service/memory.…` | the same for Z2M, **under that name** — the unit is `gethome-zigbee2mqtt`, not `zigbee2mqtt` |
> | `/proc/meminfo` | `MemTotal`, `MemAvailable`, `MemFree`, swap |
> | `GET /hub` on localhost | which radios were actually live |
>
> **Record which radios were up in every row.** It is the one column that
> cannot be reconstructed afterwards, and without it the rows either side of a
> radio switch look like an unexplained 80 MB cliff.
>
> Two traps, both of which caught this measurement before it was right:
>
> - **Never compare an aged process against a fresh one.** The first estimate
>   of Matter's cost was 80–90 MB and it was wrong by nearly half: it put a
>   both-radio hub that had been up for hours beside a freshly started
>   Zigbee-only one, so it measured the plateau climb and called it Matter.
>   Switch one live hub between modes twenty minutes apart instead, and the
>   answer is ~55 MB.
> - **`memory.peak` only rises, and a service restart resets it.** Every radio
>   switch restarts the hub, so a peak read after one is a peak for the new
>   process. Watch the *pid* alongside it or the series reads as a collapse.
>
> And do the comparing **on the Pi**, not across an `ssh` pipe: a previous
> attempt at this compared values in a command substitution that lost its word
> boundaries, and reported "hub restarted (0→)" on a hub that had not
> restarted.
>
> **Bluetooth is what moved the number, not the device.** noble and its native
> binding cost roughly 30 MB over the 139 MB beside it; the paired node itself
> costs far less than the radio that found it. And the peak is now firmly the
> **start**: a cold restart with Z2M already resident reached 170 MB loading
> `@matter/main` and bringing BLE up, and answered on port 8420 in 35 seconds
> with both radios live. A six-second BLE discovery scan moved `memory.peak` by
> **zero** — noble is loaded and powered on at startup, so scanning only turns
> the radio on. It is boot that has to fit, not commissioning.
>
> **And the split of who pays is exactly the designed one**: hubd 146 MB
> resident with **0 in swap** (`MemorySwapMax=0` holding it there), Z2M 40 MB
> resident with **70 MB in zram**. What that costs does not appear in any
> memory figure — it is a page fault and a zstd decompression on a 1 GHz A53
> every time a Zigbee device reports, so it surfaces as **Zigbee latency**, and
> that is the thing to measure before trusting `both` on this board.
>
> Both radios really did run together: `radio.matter: true` beside
> `zigbee.connected: true`, *Matter controller started with 0 commissioned
> node(s)* in the log, `memory.events` reporting `high 0` on both units against
> a 200 MB `MemoryHigh`, no OOM, and 34 MB of swap in use compressed to under
> 10 MB.
>
> **Fifteen hours later, still on both radios and still idle**, it had not
> degraded: `NRestarts` 0 on both units, `memory.events` still `high 0 max 0
> oom_kill 0`, `memory.peak` unchanged at 144 MB and 86 MB, not one warning or
> error in the hub's journal, both radios up. `MemAvailable` had *risen* to
> 172 MB.
>
> **Read why it rose, because it is the whole story.** The pair's own demand
> did not shrink — `rss + swap` was 133 MB for the hub and 90 MB for Z2M,
> within a couple of megabytes of the ten-minute figures. What changed is that
> 150 MB of it had been paged out to zram, where it compresses to 38 MB. So a
> Zero 2 W fits both radios by keeping two thirds of their memory compressed
> and cold, and that only works while it *is* cold: 133 + 90 resident at once,
> beside the OS and the page cache, does not fit in 415 MB.
>
> **So the rule does not move.** A hub with nothing paired is not a working
> home — a Matter fabric and Zigbee2MQTT's database both grow per device,
> Matter's peak is during commissioning rather than at rest, and, above all, a
> home with devices in it generates the steady traffic that keeps the working
> set hot. What is settled is that the budget's *inputs* are too high; what is
> not settled is its answer. Changing it needs this board with devices paired
> and days of real traffic, because being wrong here means hubs that run out of
> memory in people's homes a week after they were installed, which is the
> failure this whole architecture was chosen to avoid.
>
> **And the hub itself is now exempt from that paging** (`MemorySwapMax=0` on
> `gethome-hubd.service`). The paragraph above is the budget working as
> designed; it is also, unchanged, a fault that reads as a dead hub. Swap goes
> to whatever has been idle longest, and on a hub that is the hub — nobody asks
> it anything for hours — so its heap and its JIT code go to zram, and
> Raspberry Pi OS's own `rpi-zram-writeback` moves the idle part of that onto
> the SD card. Then somebody opens the app.
>
> Measured on a Zero 2 W up 38 hours with Zigbee only:
>
> | | resident | in swap |
> |---|---|---|
> | hub | 35 MB | **55 MB** |
> | Zigbee2MQTT | 24 MB | 83 MB |
>
> with `MemFree` 110 MB, `MemAvailable` 200 MB, the board at 0% CPU and 25 MB
> of the two written back onto the card. **Nothing needed that memory.** Waking
> it is ~14 000 single-page faults — `vm.page-cluster` is 0, so there is no
> readahead to amortise them — zstd decompression on a 1 GHz A53, and 4 KB
> random card reads for the written-back part, against an app that gives
> `GET /hub` four seconds.
>
> What that costs is the *first request* after a quiet spell: seconds, against
> an app that waits four. It is worth fixing on its own terms.
>
> **It is not what makes a hub unreachable, and reading it that way cost two
> rounds.** ICMP is answered by the kernel, so a hub that will not answer a
> ping is not a hub whose userspace has been paged out — and during a real
> outage the hub answered nothing at all, ping included. That fault is the
> quiet-path one in `CLAUDE.md` (`keep_wifi_reachable`), and it is a different
> thing entirely. The two look alike from an app, which is the whole trap.
>
> So the hub is pinned and everything else keeps the swap. Z2M is the optional
> process, which its hard `MemoryMax` and `OOMScoreAdjust=500` already say, and
> the page cache — 243 MB of `node_modules`, read once at startup — is what the
> kernel should be reclaiming instead. The cost is the hub's real working set
> resident, the 139 MB in the table above against a 200 MB `MemoryHigh`. Like
> `MemoryHigh`, it needs the memory cgroup and does nothing on a board that has
> not rebooted since the installer turned it back on.

| | Who sets it | Where it lives | What it means |
|---|---|---|---|
| **Budget** | `install.sh`, from the board's RAM | `GETHOME_RADIO` in `/etc/gethome/hub.env` | `both` (> 1 GB) or `one` (≤ 1 GB). Measured, not a preference — and **advice, not a ceiling**. |
| **Mode** | any member, from the gethome app | `<data>/radio-mode` | `auto` (default), `zigbee`, `matter` or `both`. |

`gethome-zigbee-detect` is where the two meet, because it is the only thing
that knows whether a coordinator is *actually plugged in* — it runs at boot, on
every USB plug and unplug, and at the end of the install:

"Coordinator" below has **three** states, not two, and the third is the one
that matters: *none has ever been set up here*, *one is plugged in*, and *this
hub's coordinator is unplugged right now*. `zigbee.env` tells the first from the
third — it is written the first time a coordinator is identified and is never
deleted.

| Budget | Mode | Coordinator | Result |
|---|---|---|---|
| `one` | `auto` | plugged in | Zigbee runs, `ADAPTER_MATTER=0` |
| `one` | `auto` | never any | Matter runs, Zigbee2MQTT stays down |
| `one` | `auto` | **unplugged** | **nothing changes** — Z2M stops, the board stays where it was |
| `one` | `zigbee` | plugged in | same as `auto` + coordinator |
| `one` | `zigbee` | never any | Matter runs — see below |
| `one` | `zigbee` | **unplugged** | **nothing changes** |
| `one` | `matter` | any | Matter runs; a plugged-in coordinator is recorded but Z2M stays down |
| `one` | `both` | plugged in | **both run** — the owner overriding the measurement, and the hub watches its own memory from then on |
| `one` | `both` | never any / unplugged | Matter runs; there is no second radio to run |
| `both` | `auto` | any | both run |
| `both` | `zigbee` | plugged in | Zigbee runs, Matter off (the owner asked for it) |
| `both` | `matter` | any | Matter runs, Z2M stays down |
| `both` | `both` | any | both run — the default written down, not a special case |

**Matter only ever gives way to Zigbee that is genuinely going to run.** That
is the row worth reading twice: `mode=zigbee` with no stick ever plugged in
still leaves Matter on. Reserving the memory for a coordinator that isn't there
is how a hub ends up talking to nothing at all — no Zigbee because there is no
stick, no Matter because we saved the room for one.

**And the mirror of it: follow a coordinator *in*, never follow one *out*.**
Plugging a stick in is an unambiguous instruction, so the detector acts on it
within seconds. Pulling one out is not — it is equally "I've finished with
Zigbee" and "I'll be back in two minutes", and the second is *step one of the
firmware update this project tells people to perform*.

The two guesses do not cost the same. Guessing "finished" rewrites `hub.env` and
restarts the hub — around 70 seconds of a closed port on a Zero 2 W — landing
exactly when the owner is reading the flashing steps off that hub's own page,
which goes unreachable and badges itself Offline while they read it. Then it
restarts a second time when the stick comes back. Guessing "back in a minute"
costs a radio that was not going to work anyway, because the stick is in their
other hand.

So on removal the board stays where it is, Zigbee2MQTT stops (there is nothing
to talk to), and a person decides in the app with `PUT /settings/radio` — one
button, reversible, already there.

**The apps are told the moment it happens**, which is what makes that an
informed decision rather than a discovery. Zigbee2MQTT going down publishes
`bridge/state: offline`, the adapter reports the radio, and the hub sends a
`hubStatus` WebSocket frame followed by a `deviceUpserted` for every Zigbee
device it just took offline — see [api.md](api.md#when-a-radio-comes-or-goes--or-is-switched-hubstatus).
Plugging the stick back in is the mirror image, except on a one-radio board
that had switched to Matter in the meantime: there the detector really does
change `ADAPTER_MATTER` and restart the hub, and the apps re-sync on the
`hello` of their reconnected socket. The whole flash-and-return trip now costs
**zero** hub restarts instead of two. The cost of the rule is that a hub whose
coordinator is gone for good keeps Matter off until somebody says so; the app
is what says so, and `test/deploy-radio.test.ts` pins every row above.

### Running both on a board measured for one

The budget is a measurement of a **full** home: the operating system, the hub
with Matter loaded, and a Zigbee2MQTT holding a hundred devices' state. Most
homes are nowhere near it. A Zero 2 W with three Zigbee devices and one Matter
plug ran both radios for an hour at `high 0` and `oom_kill 0`, the hub peaking
at 170 MB against a 200 MB ceiling — about 30 MB of headroom, which is real and
far too little to *promise*, but is not a reason to take Matter away from
somebody who has four devices.

**What the apps have to say about that, and why it is a copy rule rather than a
preference.** The failure this is written against is not a hub falling over; it
is somebody turning both radios on with four devices, being perfectly happy,
spending a year buying Zigbee devices, and meeting the trade long after the
point where a different board was the cheap answer. So every surface that offers
`both` on a `one` board says four things in this order: it works now, **what
changes it** (the Zigbee network growing, because Z2M holds state per device),
what the hub does when it stops fitting (stands a radio down, with an
explanation, nothing unpaired), and which board never has the question (2 GB or
more). Dropping the second of those turns an informed choice back into a
surprise, and it is the one most easily lost to editing for length.

So `mode: both` is accepted on any board, and the answer to the 30 MB is to
watch rather than to refuse. **Refusing would have been the worse of the two
mistakes in the common case, and allowing it unwatched the worse one in the
rare case** — the kernel picking which half of somebody's house stops, at
night, with nothing on screen to say why.

`src/core/radio-pressure.ts` is the watch. While **both radios are genuinely
up** — whatever route the board took to them — it reads three of the kernel's
own counters every 30 seconds:

| Signal | Where | Why this one |
|---|---|---|
| `high` | the hub's cgroup `memory.events` | how often systemd's `MemoryHigh` **throttled** the hub. Rises long before anything dies |
| `oom_kill` | the hub's cgroup and Zigbee2MQTT's | something was killed. The backstop, not the mechanism |
| `MemAvailable` | `/proc/meminfo` | works with no memory cgroup at all — which is every board that has not rebooted since the installer turned it on |

Two thresholds. The hub **says** something at three of the last ten checks and
**acts** at six — five minutes — except for `oom_kill`, which acts at once
because by then something has already gone. Pairing eight bulbs at once is
supposed to cost memory; that is the difference the second threshold is
drawing, and the gap between the two is the only warning a small board gets
before anything happens to it.

**The saying is for every board; the acting is only for a small one.** A board
measured for both radios — 2 GB or more — under real memory pressure has the
same symptom and a completely different answer: there is no second radio to hand
back, because the board is supposed to run both, so the hub reports it and does
nothing. Taking a radio
off a board that was measured for two would be making a working home smaller
to fix a problem that is somewhere else entirely. `radio.pressure` carries it,
with `willStandDown` separating *something is about to happen* from *somebody
should look at this*.

Three deliberate silences, each of which would otherwise be a false alarm:

- **Nothing is sampled for the first two minutes.** The peak *is* the start — a
  cold boot reached 170 MB loading `@matter/main` and bringing Bluetooth up,
  and a six-second BLE scan afterwards moved `memory.peak` by zero. Sampling
  through it would stand a radio down on every single boot.
- **One reading votes on nothing.** `high` and `oom_kill` are totals since
  boot, so the first sample after the settle window is a baseline.
- **A kernel that cannot answer abstains.** Every field is optional; a board
  with the memory controller off, or a developer's Mac, trips nothing.

**A room drawing reads exactly like trouble, so it is made to give its memory
back.** One drawing moves ~40 MB through the hub — the photos, three answers of
base64, the picture read twice — almost all of it in objects only a full garbage
collection frees, and a hub that is otherwise idle can go minutes without one;
what V8 does free, glibc then mostly keeps. On 2026-10-23 a Zero 2 W running
both radios drew one room and was held at its `MemoryHigh` for four minutes
after the night had landed, and the watch stood Matter down — correctly, and it
was left as it is. Instead a 512 MB board's hub runs with `--expose-gc`, which
`src/room-pictures/store.ts` uses to collect once the day has been answered and
again once the night lands (a pause of 0.3–0.5 s each on that board), and with
glibc told to hand freed memory back (`MALLOC_MMAP_THRESHOLD_=131072`,
`MALLOC_ARENA_MAX=2`). Replayed on the same board against a fake provider —
`scripts/replay-room-picture.mjs`, which spends nothing — one drawing's peak
fell from +40 MB to +26 MB, and three minutes after the night it held ~44 MB of
anonymous memory instead of ~64. Most of what is left is paid once: a second
drawing added 8.9 MB on top of the first before, and nothing after.

**And the watch counts the whole board.** `MemAvailable` falls for anything
running on it, so measuring a hub *on* the hub is enough to trip it: running
that replay for three-quarters of an hour beside a hub with both radios up
stood Matter down on 2026-10-26. Check which radios are live before loading a
hub that is somebody's home.

**Which is why gethome studio's services go first.** They can run on the
hub's own machine (units `ds-<service>-<project key>` in `ds.slice`), and the
same arithmetic made them the one thing on the board that was never given
back: short of memory, the hub stood a radio down while they
went on running. So when free memory is gone in three of the last ten checks —
the *warning* level, on any board and with one radio live or two — the hub
stops them first, and the starvation it counted starts again: a radio goes only
if six of the next ten checks are still short without them. Throttling and an
`oom_kill` still go straight to a radio. Throttling is the hub's own cgroup at
its own `MemoryHigh`, which stopping somebody else's service does not change;
and each of those units carries `OOMScoreAdjust=800` against Zigbee2MQTT's 500
and the hub's -500, so a kill counted in either is one the kernel made with no
service left to take first, or Zigbee2MQTT's own `MemoryMax`. The hub also
stops them when its card has less than 150 MB free, which is what its next
update needs. [api.md](api.md#gethome-studios-services-on-the-hubs-machine-studioservices)
has the wire shape.

When it fires, the hub writes `auto` to `<data>/radio-mode` and the path unit
applies it exactly as if somebody had pressed it in the app — `auto` rather
than a named radio, because that rule already exists and inventing a second one
for this case would be the policy nobody had read. It also writes
`<data>/radio-stand-down` (on disk, because this **restarts the process that
decided to**), a `hub.radio-stood-down` activity row with no member on it, and
a `hubStatus` frame — all three **before** the mode, since the mode write is
what kills this process. `GET /hub` reports it as `radio.standDown`; see
[api.md](api.md#running-both-radios-on-a-board-measured-for-one) for the
wire shape and the `count` / `acknowledged` split.

### The radio is suspended, not taken away

Writing `auto` is the only way a hub can change its own radios, so on its own
it would mean that protecting the board silently threw away the decision being
protected — and the owner's route back was to notice and press the switch
again. `wish` in the stand-down record is what stops that: the hub knows it
owes them a second radio.

**It cannot tell whether both would fit now, and does not pretend to.** The
board is no longer running the configuration that failed, so the pressure is
gone *because* the second radio is gone. No reading answers the question; a
watch that invented one would have it say yes for ever. So a retry is a
**trial**, and it turns on the machine rather than the memory:

| Evidence | Why it is the thing to ask about |
|---|---|
| the board has **restarted** (`/proc/sys/kernel/random/boot_id` differs) | a reboot is what puts a memory cgroup into force, what a desktop being switched off needs, what clears a process that had wandered off, and what happens when the card moves into a bigger Pi. A service restart does **not** change it, which matters because the hub restarts itself several times during one stand-down |
| **a week** has passed | the weak one, and the only thing that reaches a Pi up for months. A clock that went backwards is not evidence, so a record dated in the future falls back to the reboot test |

The budget is **two** automatic tries, because each costs a restart. When they
are spent the hub stops and says so, and `PUT /settings/radio` with `both`
hands them back — a person deciding is not the hub flapping, and whatever they
know that the hub does not is worth a fresh trial. So is time: a stand-down
more than a week after the previous one starts the budget over, since two bad
afternoons a year apart are not flapping.

A retry writes `both`, is announced as `applying` like any other switch, and
writes a `hub.radio-restored` row — a change with an explanation rather than an
unexplained outage. There is no countdown, because the answer to *when* is
"next time this board restarts, or within a week".

**It waits while somebody is standing in front of a device** — a Matter
commissioning in flight, or the Zigbee network open for joining — because a hub
that restarted itself mid-pairing would take the pairing with it, for a trial
that had no reason to happen in that particular minute. The **stand-down never
waits**, and keeping that asymmetry is the point: a retry is opportunistic and
can always happen in an hour, while a stand-down is the board being rescued and
deferring it risks the kill it exists to prevent.

### What this watch cannot see

**The hub being killed outright.** `memory.events` lives in the service's own
cgroup, and systemd recreates that on every restart, so a hub that is OOM-killed
comes back to counters at zero with no memory of it. Nothing here would notice.

That is a real gap and it is bounded by design rather than by luck: the hub's
`MemoryHigh` (200M on a 512 MB board, 400M on a 1 GB one) *throttles* it long
before the kernel kills anything, and
the watch samples every 30 seconds — so getting from a healthy board to a dead
process without six throttled samples in between takes a very sudden change.
The signal is deliberately the slow one.

Two things were considered and left out. Reading systemd's own `NRestarts`
would catch it, at the cost of spawning `systemctl` on a 1 GHz board and a
counter that rises for every kind of crash. And treating an unclean shutdown as
evidence is worse than useless on a Raspberry Pi, where the commonest unclean
shutdown by far is somebody pulling the plug.

Applying a mode is root work — editing `hub.env`, starting or stopping a unit,
restarting the hub — and the hub deliberately cannot do any of it. It writes one
word to `<data>/radio-mode`, a file it already owns; `gethome-radio.path`
(`PathModified`) notices and runs the detector, which applies it. So `PUT
/api/v1/settings/radio` records a *request* and returns immediately, the hub
restarts a moment later, and what `GET /api/v1/hub` reports as live comes from
`ADAPTER_MATTER` and the adapters themselves — never from the file.

The hub restarts only when the value really changes. This script runs on every
USB event, and a hub that restarted each time somebody plugged in a phone
charger would be worse than the problem it solves.

Switching costs nothing but the switch: the coordinator's device path stays in
`/etc/gethome/zigbee.env` and Zigbee2MQTT keeps its `configuration.yaml`, so
paired devices come back when the board is handed back to Zigbee. They show as
offline in the app while another radio has the board.

**That last sentence is a thing the hub has to do, not something that follows.**
Reachability only ever arrives *from* a running radio, so a radio that has been
switched off reports nothing at all — and the devices behind it were read back
out of SQLite with the `online` they had when it last ran. They kept it: a home
whose Zigbee half read perfectly healthy and answered no command, which is the
opposite of what switching radios is supposed to look like. So
`DeviceRegistry.start()` marks every device of an adapter that is **not
registered, or failed to start**, offline, through
`AdapterBus.radioReachabilityChanged`. It is the same statement the Zigbee
adapter makes when `bridge/state` goes `offline` — Zigbee2MQTT leaving takes
the whole network with it whether or not the broker noticed — and it is made in
both directions, because Zigbee2MQTT ships with per-device availability
tracking **off**, so a hub that only ever marked devices down would never bring
them back.

On a `both` board none of this normally fires — `auto` runs everything, and the
mode exists there only for somebody who wants a radio off deliberately.

## How the hub uses Zigbee2MQTT

Subscribed topics (base topic `zigbee2mqtt`, configurable via
`Z2M_BASE_TOPIC`):

| Topic | Use |
|---|---|
| `zigbee2mqtt/bridge/devices` | retained device registry incl. `definition.exposes` — the schema source, and the **only** thing that adopts a device |
| `zigbee2mqtt/bridge/state` | Z2M health — and, on each change, the reachability of every device on the radio (see [above](#zigbee-or-matter-on-a-small-board)) |
| `zigbee2mqtt/bridge/event` | a device joining, being interviewed, or leaving — relayed, never acted on |
| `zigbee2mqtt/bridge/info` | the live permit-join window (`permit_join`, `permit_join_end`) |
| `zigbee2mqtt/<friendly_name>` | state payloads |
| `zigbee2mqtt/<friendly_name>/availability` | online/offline — **parked if it arrives before the device is named**, see below |

**Retained availability outruns the registry that names the device.** All of
those topics are retained, so the broker replays the lot the instant the
adapter subscribes, and nothing orders `bridge/devices` ahead of the
`<friendly_name>/availability` messages it is the key to. `bridge/devices` is
dispatched as `void syncDevices(...)` and `syncDevices` awaits `adoptDevice`
per device, so only the **first** device is registered synchronously — every
device behind it is still nameless when its own availability is handled, and
the `byFriendlyName` lookup misses. Those messages used to be dropped, which
means Zigbee2MQTT's own account of which devices it can reach was discarded on
every start, for every device but one. All that was left was `bridge/state`
(the radio is up), which marks *everything* online — so a device that was
genuinely away came back reading healthy and stayed that way, because for a
device that is simply gone there is no later change to publish: the retained
message was the whole statement. An unrecognised name is now parked and
replayed the moment `adoptDevice` registers it. The buffer is bounded (one
entry per name, oldest evicted past the cap) because it is fed by whatever sits
on the broker's `zigbee2mqtt/` tree rather than by anything the hub knows. This
failed towards **falsely online**, never falsely offline.

`bridge/devices` lists a device only once its **interview has finished**, so
without `bridge/event` the whole of pairing — the minute somebody is standing
next to a device holding a paperclip in a reset hole — produced no output at
all. The adapter normalizes those events into the hub's own vocabulary
(`joined`, `announced`, `interviewing`, `interviewed`, `interview-failed`,
`left`) in `src/core/zigbee-events.ts` and emits them on the `zigbee`
WebSocket stream; only the *failure* and the *departure* are also written to
the activity log, because the rest is transient and the **registry** already
writes a `device.added` row once the device is adopted. That row comes from
the registry rather than from this adapter deliberately: the registry is keyed
on the database, so it is written once ever, while the adapter's own device map
is rebuilt from nothing on each process start. An adapter-side `zigbee.joined`
row existed until it was noticed re-announcing every paired device on every
hub restart, dated now.

### What a new device is called

Zigbee2MQTT names a freshly joined device **after its own IEEE address**, so
`friendly_name` is `0x54ef44100047c1bf` until somebody opens Z2M's frontend and
renames it there — which is exactly the errand this project exists to remove.
Passing it through unchanged is what put eighteen characters of hex on the tile
in the app, reading as a hub that had failed to recognise the device when it had
in fact mapped every one of its exposes.

`suggestedNameFor()` therefore names it from the rest of the same record, in
order: `definition.description` (upstream writes a short human one for every
device it supports — "Smart plug EU"), then `vendor` + `model`, then the address
if the record says nothing else at all. The last four hex digits ride along,
because two units of one model would otherwise be two identical rows with no way
to tell them apart.

It is deliberately **not** the device kind. "Outlet" is already a line of its own
in the apps, and a name repeating it says nothing about *which* outlet this is.

Two names always outrank it: one somebody chose in Zigbee2MQTT, and the owner's
own — `suggestedName` is read on the registry's insert only, never over an
existing row.

Two fields say whether that interview finished, and both are read:
Zigbee2MQTT 2.x replaced the boolean `interview_completed` with the four-valued
`interview_state`, so a version publishing only the new one made
`interview_completed === false` read `undefined === false` and adopted devices
mid-interview with whatever partial definition the bridge had at that instant.

**Everything else on the broker is visible but inert.** `MqttObserver`
(`src/core/mqtt-observer.ts`) subscribes to `#` for the apps' traffic
inspector — including `bridge/logging`, which is where Zigbee2MQTT publishes
its own log — but it is reference-counted, connects only while a client is
watching, writes nothing to disk, and is **not an input to anything**: device
adoption reads `bridge/devices` and the AI mapper reads a device entry, and
neither can see this. See `docs/api.md` ("Opt-in streams") and
`docs/ai-adaptation.md` ("What can reach the agent, and what cannot").

### A `set` that never reached the device

Publishing to `<name>/set` resolves when the **broker** takes the message.
Zigbee2MQTT has no per-command reply topic, so `execute()` returning has never
meant a device did anything — and on a battery device it usually hasn't yet:
zigbee-herdsman queues an attribute write for a sleeping end device until it
next checks in. A hub with no account of this answers 200 for a write that will
land in an hour, or never, and the apps are left showing an optimistic value
they then silently revert. That was a real bug: an Aqara motion sensor's
`detection_interval` was set from the phone, came back a minute later, and
nothing anywhere said why.

`bridge/logging` is the only place the outcome is written down, so it is the
**third** bridge topic the adapter relays. `parseWriteFailure`
(`src/adapters/zigbee/write-failures.ts`) reads one line:

```
Publish 'set' 'detection_interval' to '0x54ef4410006387bc' failed:
  'Error: ZCL command … failed (Request superseded)'
```

Four rules, and the first two are the ones that matter.

- **`Request superseded` is not a failure.** It means a *newer* write to the
  same property took this one's place in the queue, so the value the user asked
  for is still on its way. Somebody tapping − four times produces four of them
  for one correct outcome, and reporting those would be worse than reporting
  nothing. It is dropped in the adapter and again in `DeviceRegistry`, which is
  the seam a second adapter will arrive at.
- **Classification is most-specific-first**, the `diagnosis.ts` rule, and here
  it is load-bearing rather than tidy: a supersede error carries the whole ZCL
  command in its text, `"timeout":10000` included, so a generic "timed out"
  match placed ahead of it swallows the one outcome that must not be reported.
- An unrecognised line yields `null`. Nearly every line is one.
- What survives becomes `AdapterBus.commandFailed` → the `commandFailed`
  WebSocket frame (`docs/api.md` is canonical for its shape and for why `kind`
  is an open string). Nothing is written to the activity log: a write that
  failed at 17:11 is something on screen now, not history, and `device.command`
  already recorded the ask.

The hub does **not** try to wake the device, retry, or hold the value to
replay later. Waking an Aqara sensor means pressing its button, which is a
person's job; a retry loop against a sleeping device is the queue we already
have, wrapped in a second one.

Published topics:

| Topic | Use |
|---|---|
| `zigbee2mqtt/<friendly_name>/set` | commands (translated from canonical intents) |
| `zigbee2mqtt/<friendly_name>/get` | state refresh after join |
| `zigbee2mqtt/bridge/request/permit_join` | open/close the network, `{"time": <0–254>}` |
| `zigbee2mqtt/bridge/request/device/remove` | take a device off the network — asked plainly, then with `force: true` when the device could not be told; each carries a `transaction`, which is how its answer on `bridge/response/device/remove` is told apart from another client's |

### Taking a device off the network

`DELETE /devices/:id` takes the device out of the home at once and leaves the
radio to the adapter (`docs/api.md`, *Taking a device out of the home*). The
adapter asks Zigbee2MQTT to remove it the way Zigbee2MQTT's own frontend does
— the device is told to leave, which also leaves it ready to pair again — and
that is where the old code stopped. **Zigbee2MQTT keeps a device that did not
answer**: `removeFromNetwork` waits for the coordinator's ZDO timeout (around
fifteen seconds), the request comes back `status: "error"`, and the device stays
in its database. Its retained `bridge/devices` then handed it back on the next
hub start as a new device, with its default name and no room — and a device
that cannot answer (switched off, out of range, asleep, broken) is exactly the
kind somebody removes. So a refusal, or no answer in thirty seconds, is followed
by a forced removal (`force: true`): out of Zigbee2MQTT's database without the
device's say, which Zigbee2MQTT answers in a moment. A device removed by force
that later powers up still holds the network key; Zigbee2MQTT ignores what it
sends until it announces itself, and then interviews it as a new join, which is
what pairing it again would have done.

Three rules hold it together. **The device is let go when the bridge's own
list stops naming it**, which Zigbee2MQTT publishes just before it answers, and
which is the one answer that cannot be wrong; until then nothing about the
device is adopted — not from a republished list, not from a mapping run that was
already under way. **A bridge that is not running is asked the moment it is
back** (`bridge/state` turning `online`), because requests are not retained and
one published into a stopped bridge is never heard. And **the hub remembers
across restarts**: the registry keeps the device on a list in its settings table
until the adapter says it has gone, and hands it to the adapter again at every
start — which is what covers a board running Matter, where the Zigbee adapter
does not exist at all until the radio is switched back.

### The join window is several grants

A permit-join duration travels as a **uint8 of seconds**, so 254 is the most a
single grant can last — a fact about the Zigbee protocol, not about
Zigbee2MQTT. `PermitJoinService` (`src/core/permit-join.ts`) makes a longer
window out of repeated grants, sizing the last one to expire *on* the deadline
rather than past it: a window that stayed open for three minutes after the
countdown the owner was shown reached zero would be worse than not offering one.

Zigbee2MQTT is the authority, not that timer. `bridge/info` reports what the
coordinator is actually doing, so a window opened from Z2M's own UI is adopted
and a `permit_join: false` newer than our last grant closes ours whatever we
intended — it knows about restarts and radio failures and the hub does not. It
fails closed: a hub that restarts mid-window leaves at most one grant running
and nothing renews it.

Devices are keyed by IEEE address, so Z2M friendly-name changes don't
duplicate devices. The hub keeps its own device names — it never renames
devices inside Z2M. A device whose exposes definition changes (firmware or
Z2M update) is re-adopted automatically — the adapter fingerprints the
definition on every `bridge/devices` sync.

## "No stick" is two different homes

`zigbee.connected: false` is one word covering two situations that need
opposite words in an app, and until `GET /hub` carried
`zigbee.coordinator` there was no way to tell them apart:

- **This hub has never had a coordinator.** Perfectly normal — most hubs are
  bought before the stick is. *"No stick"* is exactly right.
- **A coordinator is plugged in and something has stood it down.** On a
  one-radio board that is nearly always the owner switching the radio to
  Matter, which is a deliberate, reversible choice. *"No stick"* here is the
  hub telling somebody their hardware has gone missing while they are looking
  at it.

The hub cannot see USB for itself and deliberately does not try:
`gethome-zigbee-detect` owns that decision, with a device table, a USB-id table
and a `maybe` tier, and a second dumber copy of it inside the hub would
eventually disagree with the first. So the detector records what it found in
`/etc/gethome/zigbee.env` (`ZIGBEE_ADAPTER`, world-readable) and
`src/adapters/zigbee/coordinator.ts` reads it back and asks whether the device
node is still there — two file operations, behind a five-second cache, on a
route that is polled.

It reads the **by-id name**, never the `/dev/ttyACM0` beside it: the by-id name
says *which device this is* and survives a reboot, while the node moves the
moment something else is plugged in — so checking the node would report a
coordinator present because a 3D printer took its number.

Three values, and `absent` is deliberately not folded into `unknown`: a stick
that was here and is out right now is most often one being reflashed, which is
[the repair this project tells people to do](#the-coordinators-own-firmware), and an
app can say "plug it back in" rather than "buy one".

## The three layers of device support

**The guiding principle: nothing is unsupported by default.** A Zigbee device
is made usable by three layers, tried in order — the first two are static (no
API key, no cost, instant), the third fills genuine gaps. Preserve this
model when editing the mapper; it is *why* leftover parameters must never be
silently dropped.

1. **Typed capabilities** *(static)* — devices that fit the canonical schema
   map to their exact capability: lights, plugs, switches, sensors, locks,
   covers, climate, fans, buttons (`event`), IR blasters (`irRemote`). This is
   the richest, most first-class experience. (The mapping detail below.)
2. **Generic custom fields** *(static, the universal fallback)* — **every
   other exposed parameter** becomes a controllable generic field
   (`custom` capability), generated from the expose's own Z2M metadata:
   `binary` → toggle (translating the device's own on/off vocabulary, e.g.
   `LOCK`/`UNLOCK`), `enum` → select with options, ranged `numeric` → slider
   with unit/min/max/step, anything else → a read-only readout. Settings that
   used to be discarded — child locks, presets, sensitivities, indicator LEDs,
   power-on behaviour, vendor knobs — are now adjustable. Only pure telemetry
   (linkquality, radio voltage, `action_*` sidecars) stays hidden. So a device
   is **never "unsupported" just because one of its knobs has no dedicated
   capability.**
3. **AI adaptation** *(bring-your-own-key, [ai-adaptation.md](ai-adaptation.md))* —
   reserved for the genuine gaps layer 2 can't hold: a parameter with **no
   representation at all** (`uncovered` — composites/lists, or a device Z2M
   barely supports), or an explicit remap. The AI can **declare custom fields
   itself** (making even a schema-less device controllable) and can **upgrade**
   a generic field to a richer typed capability on demand. Without a key,
   layers 1–2 still make the device work.

A device only carries `needsReview: true` when something is still `uncovered`
after layers 1–2 — i.e. genuinely nothing but AI can represent it.

## Exposes → canonical schema (layer 1: typed capabilities)

`src/adapters/zigbee/exposes-mapper.ts` statically maps Z2M's
[exposes](https://www.zigbee2mqtt.io/guide/usage/exposes.html) into canonical
capabilities. Aqara devices are the tuning baseline — their sensors, buttons,
remotes, cubes, relays and curtain drivers map fully with no AI round-trip.
Highlights (full unit table in [device-schema.md](device-schema.md)):

- `light`: state → `onOff`; brightness (0–254) → `level` (clamped to 1);
  color_temp (already mireds, expose min/max honored) → `colorTemperature`;
  color_hs/xy → `color` (hue° → 0–254, sat% → 0–254)
- `switch` → `onOff` (kind `outlet` for metering/plug singles, `wallSwitch`
  for bare relays and every multi-gang module)
- `cover`: position **0–100 where 100 = open** → canonical percent-100ths
  where **0 = open**: `percent100ths = (100 − position) × 100`; a
  `running`/`moving` flag folds into `covering.isMoving` (only alongside a
  position — a moving flag alone isn't wire-valid)
- `lock`: `lock_state` locked/unlocked/not_fully_locked → 1/2/0
- `climate`: `local_temperature`/setpoints °C → centi-°C; expose min/max →
  setpoint limits; `system_mode` off/auto/cool/heat → 0/1/3/4
- sensors: temperature ×100, humidity ×100, pressure (hPa), battery (direct),
  power W → mW, energy kWh → mWh, occupancy, **presence → occupancy** (Aqara
  FP1/FP2), contact (true = closed), water_leak → contact (inverted),
  smoke/carbon_monoxide → alarm 0/2, pm25, co2
- **`action`/`click` enums → the `event` capability**: the flat action
  vocabulary ("single", "double_left", "button_3_hold", "flip90") is parsed
  by `src/adapters/zigbee/actions.ts` into a button inventory
  (`event.buttons`, seeded as state at adoption) plus per-press
  `event.{action,button,gesture,at}` patches. Pure senders get kind `remote`.
- **IR blasters → the `irRemote` capability**: the three standard Zosung/Tuya
  properties (`learn_ir_code`, `learned_ir_code`, `ir_code_to_send`) map to a
  learn-and-replay library. See below.

Everything a typed handler doesn't claim falls through to **layer 2** (generic
custom fields, below); pure diagnostics (linkquality, radio voltage,
`action_*` sidecars, cube side telemetry…) are *known but ignored* — noise,
never shown, and they never trigger the AI.

### Multi-endpoint devices

Every Z2M endpoint label (`l1`/`l2`, `left`/`right`) becomes a canonical
endpoint, numbered 1..N in exposes order; unlabeled ("whole device") exposes —
battery, power, actions — attach to endpoint 1. Commands address channels by
their suffixed property (`{"state_l2": "ON"}` to `<friendly_name>/set`).

### IR blasters (learn + replay)

Universal IR remotes (Aubess ZXZIR-02, Tuya ZS06 and the wider Zosung family)
expose exactly three properties: `learn_ir_code` (SET, enter learn mode),
`learned_ir_code` (STATE, the captured blob), and `ir_code_to_send` (SET,
transmit a blob). They map to the `irRemote` capability
([device-schema.md](device-schema.md)):

- The **static mapper** declares `irRemote` (kind `remote`) and turns an
  incoming `learned_ir_code` into `irRemote.pendingCode`. The two SET-only
  properties are recorded as command targets, never as unmapped parameters.
- The **learned-code library is owned by the registry**, not the adapter,
  because it lives in endpoint state (persisted): `irSaveLearned`,
  `irDeleteCommand`, `irRenameCommand` mutate it; `irSend {commandId}` resolves
  the opaque blob and hands it to the adapter as the internal `irSendRaw`,
  which the adapter publishes as `{"ir_code_to_send": "<blob>"}`; `irLearn`
  publishes `{"learn_ir_code": "ON"|"OFF"}`.
- Because the whole flow maps statically, IR blasters need **no AI key** and no
  `needsReview`.

## Layer 2: generic custom fields

`makeCustomField` / `handleLeftover` in the exposes-mapper turn **every**
exposed property a typed handler didn't claim into a declared generic control
(the `custom` capability), from the expose's own metadata:

| Z2M expose | Generic control | Notes |
|---|---|---|
| `binary` | `toggle` | on/off translate through the expose's `value_on`/`value_off` (e.g. `LOCK`/`UNLOCK`); `settable` gates interactivity |
| `enum`, settable | `select` | `values` → options |
| `numeric`, settable, with `value_min`/`max` | `slider` | carries `unit`, `min`, `max`, `value_step` |
| `numeric` (no range), read-only `enum`, `text` | `value` | read-only readout |
| `composite` / `list` | — | can't be a generic field → `uncovered`, layer 3's job |

(`settable` = the expose's access bit 2; the `value` control is always
read-only.)

The field `id` is the device's own payload property; values read straight from
it, and `setCustomField {fieldId, value}` writes back (see
[device-schema.md](device-schema.md)). Settings (`SETTINGS_PROPERTIES` — child
locks, presets, sensitivities, indicator LEDs, power-on behaviour, calibration,
timeouts…) map to fields but never trigger the AI; there is no typed capability
to upgrade them to. Only `IGNORED_PROPERTIES` (pure telemetry) produce nothing.

## Layer 3: AI adaptation (the genuine gaps)

Because layers 1–2 make almost everything usable, the mapping agent
([ai-adaptation.md](ai-adaptation.md) — an autonomous researcher running as a
tool-use loop on the Anthropic Messages API, with the owner's own API key) is
reserved for real gaps:

- a property with **no representation at all** (`uncovered` — composites/lists,
  or a device Z2M barely supports), or nothing mapped → auto-trigger;
- an explicit `POST /devices/:id/remap` to **upgrade** generic fields to typed
  capabilities (e.g. a value field → a real `humidity` sensor), or to have the
  AI declare fields for shapes the static mapper couldn't.

A device only carries `needsReview: true` while something is `uncovered`.
Properties already covered by a generic field never auto-trigger the AI.

The adapter also watches **runtime payloads**: it keeps the last 3 state
payloads per device, and a payload key that neither the exposes nor an
existing AI mapping declares triggers a one-time, debounced AI remap grounded
in those samples. Each unknown key is asked about at most once per run.

When the owner's account is temporarily unusable (rate limit, exhausted
account cap, bad credentials…) the mapper backs off instead of
retrying — devices keep their static mapping and the reason is surfaced on
`GET /settings/ai` as `status.lastError` (see
[ai-adaptation.md](ai-adaptation.md) → taxonomy & backoff).

## Runtime external converters

Z2M supports loading converters for unsupported devices at runtime via
`zigbee2mqtt/bridge/request/converter/save`. The AI pipeline may use this in a
future iteration to teach Z2M itself about brand-new devices; today the AI
mapping operates purely on the hub side.
