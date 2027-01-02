# Installing and running a hub

How to put the hub on a machine, keep it running and update it — by hand, over
SSH. The installer's own rules (its progress markers, memory limits, rollback)
are in [`../deploy/CLAUDE.md`](../deploy/CLAUDE.md); what to buy is in
[`hardware.md`](hardware.md); what stays on your network is in
[`security.md`](security.md).

**The easiest way to set a hub up is gethome studio, the Mac app, and it is the
way we recommend.** It prepares the SD card or finds a Pi already on your
network, runs this same installer on it, watches every step, and claims the
hub for you — no terminal and no pairing code — and afterwards it shows the
broker's live traffic, the device-schema library and the AI's run log, which
the iPhone app doesn't. [Download it from gethome.me](https://gethome.me/studio/)
(macOS 14 or later). This page is the way by hand, for a terminal and for
anyone without a Mac, and what to do on the hub once it runs.

- [What you need](#what-you-need)
- [Install](#install)
- [Claim it](#claim-it)
- [Day to day](#day-to-day)
- [Updating](#updating)
- [How the installer gets the hub](#how-the-installer-gets-the-hub)

## What you need

- A **64-bit** Linux machine, ideally a small computer such as a Raspberry Pi
  with **2 GB of memory or more** — see [`hardware.md`](hardware.md).
- **Raspberry Pi OS Lite (64-bit)** on its card, with SSH switched on. Lite is
  one level down in Raspberry Pi Imager, under *Raspberry Pi OS (other)*.
- For Zigbee, a **USB coordinator** plugged in before or after installing
  (the SONOFF ZBDongle-E is the one we develop against). Without one you get
  Matter, Wi-Fi and MQTT devices only.
- The machine online while it installs: it downloads the hub from GitHub and
  Node.js from nodejs.org, installs Mosquitto with the system's package manager
  and fetches Zigbee2MQTT from npm.

Give it a **fixed address** while you are in the router — a DHCP reservation for
its MAC is enough. The apps find the hub over mDNS (`_gethome._tcp`) and remember
the address they last saw, so a hub that moves is a hub they have to find again.

## Install

Log in to the machine ([how](../README.md#getting-a-shell-on-the-hub)) and run:

```sh
curl -fsSL https://raw.githubusercontent.com/gethome-inc/gethome-hub/main/deploy/install.sh | bash
# to pin a specific Zigbee coordinator instead of letting it be detected:
curl -fsSL https://raw.githubusercontent.com/gethome-inc/gethome-hub/main/deploy/install.sh | bash -s -- --zigbee /dev/serial/by-id/usb-...
```

**Zigbee needs no flags.** The installer identifies an attached coordinator by
itself, and installs a udev rule so one plugged in *later* starts working
automatically too — see [`zigbee.md`](zigbee.md#finding-the-coordinator).

The installer downloads a prebuilt hub for this machine's processor, installs
Node.js 22 and Mosquitto, registers everything as systemd units, and prints the
**pairing code**. Every unit is enabled at boot with `Restart=always`, so the
hub comes back on its own after a power cut — plug the Pi in and it runs, with
nothing to start by hand. There is no Docker and no database server: the store
is one SQLite file ([`architecture.md`](architecture.md)).

**That includes its Wi-Fi.** A power cut while the system is saving its Wi-Fi
settings can leave the hub with none, and a hub off the network is one you
cannot reach to fix. So the hub keeps its own copy of the Wi-Fi it last
connected with, and if it ever starts up with no Wi-Fi settings at all — and is
not on your network some other way, such as a cable — it puts that copy back
and joins your network as before. It never changes Wi-Fi settings you have
made yourself. `journalctl -u gethome-wifi-restore` on the hub says whether it
ever had to.

**Prefer a guided setup?** That is gethome studio, the way we recommend: it
prepares the SD card or finds a Pi already on your network, gets this installer
running on it, and watches it step by step over SSH.
[Download it from gethome.me](https://gethome.me/studio/).

## Claim it

An unclaimed hub keeps an 8-digit **pairing code** until somebody uses it —
from gethome for iPhone, [free on the App Store](https://apps.apple.com/app/id6792362722), or
from gethome studio. The first claim makes that person the **owner**, and
the code is spent: it is not shown again, and `sudo gethome-hubctl pairing-code`
on a claimed hub says so.
Everybody else joins with an **invite code** the owner creates in the app
(short-lived, single use), and a person coming back on another device signs in
with a **sign-in code**. The whole flow is in [`api.md`](api.md#claiming).

The Mac app claims the hub for you at the end of its setup, so you never see the
pairing code at all; the phones and other Macs that follow use invite codes —
and your own iPhone a sign-in code, from **Add device** on your row in studio's
People tab, so it joins as you rather than as somebody new.
`sudo gethome-hubctl pairing-code` is for the other case — installing by hand and
claiming the hub yourself: it prints the code for as long as nobody has.

## When no owner can sign in

Only an owner can let an owner in, so a home whose one owner lost their one
device needs another way. It is on the hub itself —
[get a shell first](../README.md#getting-a-shell-on-the-hub):

```sh
sudo gethome-hubctl owner-code
```

It asks which owner you are and prints a code. Enter it in gethome on your phone
or in gethome studio, as you would an invite. Your devices, rules and history
stay as they are, and the home's activity says that a code was made.

Coming back as yourself leaves the devices you had signed in. If one was lost or
stolen, choose *somebody new* instead, and then remove the old owner in the app.

If it prints its list of commands instead, or says that this build can't do it
yet, the hub is from before this: `sudo gethome-hubctl update` first, which
changes nothing in the home.
**A home with two owners never needs any of this**: give the role to somebody
else in it, or to your own phone.

## Day to day

Everything here runs *on* the hub — [get a shell first](../README.md#getting-a-shell-on-the-hub).

```sh
sudo gethome-hubctl status          # every service, and what the API says
sudo gethome-hubctl logs 100
sudo gethome-hubctl zigbee          # the coordinator, and re-check what's attached
sudo gethome-hubctl pairing-code    # the code, until the hub is claimed
sudo gethome-hubctl owner-code      # a way back in, when no owner can sign in
sudo gethome-hubctl mqtt            # the broker's two shared accounts (--rotate to change them)
```

The API answers at `http://<hub>:8420/api/v1/hub`, and the MQTT broker at
`mqtt://<hub>:1883` for devices on the same network. The broker asks for a
username and password, and there are two shared accounts — which one to use for
your own devices, and why, is in [`mqtt-integrations.md`](mqtt-integrations.md#connecting).
A device set up from an app may hold an account of its own instead; rotating
the shared two leaves those alone.
Neither port should ever be forwarded through your router
([`security.md`](security.md)).

A hub on Wi-Fi checks its local network about every 20 seconds. If the router
keeps dropping out while other replies still get through, the hub can ask
NetworkManager to rejoin the same Wi-Fi network. This briefly interrupts Wi-Fi
and leaves the hub service running. It requires at least ten missed checks in
the last thirty, a fresh failed check and a profile set to reconnect and get
its address automatically. It can happen at most once an hour per boot.

If Wi-Fi stays connected but **nothing** answers for five minutes, the hub
restarts its Wi-Fi radio. If five more minutes bring no reply, it can restart
the machine. When the access point goes away, NetworkManager handles reconnecting.

After a problem, run `journalctl -t gethome-wifi-watchdog --since yesterday`
on the hub. The system journal records incidents, recovery attempts and whether
the gateway answered afterwards. It survives a reboot within the shared 64 MB
journal limit. Routine checks stay in memory. These checks cannot see a failure
confined to one phone while the router and other devices remain reachable.

## Moving it to another network

A hub joins the Wi-Fi it was set up on and nothing else, so one carried to a
new home finds a network it has never heard of and answers no app. **Tell it
about the new network before you unplug it.** It stays on the network it is on
now, and joins the new one the first time it powers up in range of it — at home
the home network still wins, because the hub prefers the one it used last.

An app that shows a *Wi-Fi networks* section on the hub's page does this for
you ([`api.md`](api.md#wi-fi-networks-settingswifi)): add the network there, and
remove ones the hub no longer needs — except the one it is on, which the hub
refuses to forget because nothing could reach it afterwards. On the hub itself
it is one command:

```sh
sudo nmcli connection add type wifi ssid "Dacha" wifi-sec.key-mgmt wpa-psk wifi-sec.psk "the password"
```

**Check the new network is on 2.4 GHz if the hub's radio is.** A Pi Zero 2 W
and a Pi 3B join 2.4 GHz networks only, and a hub told about a 5 GHz one keeps
it and never joins it. The app says so on the form when your hub is one of
them. An iPhone's Personal Hotspot is 5 GHz on an iPhone 12 or later unless
*Maximize Compatibility* is on in Settings › Personal Hotspot.

This needs NetworkManager, which is what Raspberry Pi OS Bookworm and later
manage Wi-Fi with. The hub only joins networks that have a password, and a
WPA3-only network has to be added with that command rather than from an app.
After the move the hub has a new address on the new network, and announces
itself there exactly as it did at home.

**Your Wi-Fi Matter accessories stay on the old network.** A hub can move an
accessory to another network only while it can reach it, so a plug left at home
keeps waiting on the home Wi-Fi. The apps show it as offline and say which
network it is on, without calling it a problem: it answers again as soon as the
hub is back on that network. One that moves for good — or one taken along to
the new place — has to be reset and paired again there. Zigbee devices travel
with the hub's stick and are unaffected.

## Updating

```sh
sudo gethome-hubctl version          # which build is running
sudo gethome-hubctl update           # install the latest build of main
sudo gethome-hubctl rollback         # go back to the previous one
```

**Or from an app.** The gethome iPhone app updates a hub from its Hub page, and
gethome studio does it over SSH — both run exactly this, so the atomic flip, the
health check and the automatic rollback are the same on every path. Updating
from an app needs the `hub.update` permission, which **Owner and Member have by
default and Guest does not** (the roles table is editable —
[`api.md`](api.md#roles-and-permissions-in-full)); every member can watch it
happen. A hub installed before that existed has to be updated once from gethome
studio or from here, after which it can do it itself.

**Or by itself, if you let it.** A hub can install new builds by itself, and
it is **off until somebody turns it on** — from an app that offers the switch
beside the hub's version, or with
[`PUT /system/update/automatic`](api.md#automatic-updates). Switched on, the hub
installs new builds at the two hours of the day your home asks least of it — it
learns which from the last fortnight, and uses 3 to 5 in the morning until it
has a few days to go on — and only once nothing is happening: nobody has used
the home for half an hour, no rule is running or about to, and nobody is
pairing a device. It waits until a build has been on `main` for a day before
installing it (a hub a week behind a `main` that never sits still that long
stops waiting), never retries one that put itself back, and writes each update
into the home's activity like any other. Turning it on needs the same
`hub.update` permission as pressing *Update*.

A hub running a branch build never updates itself, whatever the switch says —
`--branch` is somebody testing something, and an automatic update only ever
installs `main`. To keep a hub on `main` exactly where it is, leave the switch
off; `api.md` has [the whole of it](api.md#automatic-updates).

**Installing a branch.** `update` takes `--branch`, which is how an unmerged
change gets onto real hardware — and how you go back afterwards:

```sh
sudo gethome-hubctl update --branch my-feature
sudo gethome-hubctl update --branch main       # back to the released line
```

It installs the rolling `bundle-<branch>` release described
[below](#how-the-installer-gets-the-hub), with any `/` in the name flattened to
`-`: branch `alice/new-thing` installs `bundle-alice-new-thing`. If CI has not
published that branch for this processor yet, the installer says which release
it looked for; on a board with more than 1 GB of memory it then builds from
source instead, which takes a while, and on a smaller one it stops and tells you
to check the workflow rather than starting a build that cannot finish.

On a hub too old to have `gethome-hubctl`, the installer does the same job
directly. The options go **after** `bash -s --`, or they reach bash instead of
the script:

```sh
curl -fsSL https://raw.githubusercontent.com/gethome-inc/gethome-hub/my-feature/deploy/install.sh \
  | bash -s -- --branch my-feature
```

**A failed update leaves you where you were.** Each build lives in its own
directory under `/opt/gethome/releases/` and `current` is a symlink to the one
that runs, so an update is an atomic flip — and if the new build doesn't answer
its health check, the installer flips it back by itself and tells you why. The
hub keeps the build it was running until the new one answers.

## How the installer gets the hub

The Pi downloads the hub; it does not compile it. `.github/workflows/bundle.yml`
publishes one tarball per architecture (`linux-arm64`, `linux-x64`) — `dist/`
plus production `node_modules` with native modules already built for that
platform — and stamps each with a build id. Compiling *on* a Pi means `npm ci`
pulling a thousand packages onto an SD card and then `tsc`: twenty to forty
minutes, several hundred megabytes of memory, and on a 512 MB board an
out-of-memory kill at the end of it regardless.

`install.sh` falls back to building from source when there is no bundle — but
only on a machine with more than 1 GB of memory. Below that it stops and says
why, because starting a build that cannot finish is worse than an error.

**Two kinds of release, and only one of them lasts.** Pushing any branch
publishes a *rolling prerelease* named `bundle-<branch>`; its assets, its tag
and its description all move on every push, so the release page always names the
commit that is actually inside it. `bundle-cleanup.yml` deletes the whole thing
once the branch is gone. Pushing a `v*` tag publishes an immutable release under
that tag, which nothing re-points and nothing ever deletes. `install.sh --branch
X` looks for `bundle-X`, and everything defaults to `main`, so a hub installs
`bundle-main` unless someone says otherwise.

What the installer downloads is verified against a SHA-256 published beside it —
see [`security.md`](security.md#what-the-installer-verifies).
