# Privacy and network security

What the hub keeps on your network, what leaves it, and what guards the door. It
is the long version of the README's *Private by design*. The gethome
[privacy policy](https://gethome.me/privacy) describes this same code from the
outside.

- [What stays home](#what-stays-home)
- [What leaves the hub](#what-leaves-the-hub)
- [Never forward a port](#never-forward-a-port)
- [Who can talk to the hub](#who-can-talk-to-the-hub)
- [What the installer verifies](#what-the-installer-verifies)
- [Remote access](#remote-access)

## What stays home

There is no cloud account, no relay and no tunnel: the hub opens no inbound
path through your router. Your devices, your rooms, your rules, your history and
your members live in one SQLite file on the hub's own card, and the apps reach
it over your own Wi-Fi.

Beside that file, as files of their own: the portraits and room pictures the
home has had drawn, and — **only where somebody switched it on** — photos. A
home may keep the photos its rooms and portraits were drawn from (off until a
member with `hub.ai` turns it on), and each person may keep the photos they add
to a chat (off until *they* turn it on, and readable by nobody else). A kept
photo lives as long as what it was kept for — a room photo as long as a drawing
made from it, a portrait photo as long as its portrait, a chat photo the 14
days its conversation is kept — and is kept only while the hub has more than
2 GB of space free. Like everything else on the card, the files are not
encrypted: anyone holding the card can read them
([`api.md`](api.md#photos-the-hub-keeps)).

## What leaves the hub

The only connections the hub itself ever makes outward are:

- **To your AI provider** — Anthropic or OpenAI — **if you gave it a key**, and
  only for the AI feature you use. What each feature sends, and to whom, is in
  the [privacy policy](https://gethome.me/privacy#ai); the engineering side is
  in [`ai-adaptation.md`](ai-adaptation.md), [`assistant.md`](assistant.md) and
  [`portraits.md`](portraits.md). Photos of a room somebody has drawn go to
  OpenAI and are kept on the hub only where the home switched that on; the
  picture is, and is shown to OpenAI to read its devices off — to Anthropic only when OpenAI cannot read it and the home holds
  an Anthropic key ([`api.md`](api.md#room-pictures)). A photo
  somebody attaches to a chat message goes to the provider of the model that
  chat runs on, for that one round, and **never again**: the transcript records
  only what the photo was — its type, its size in bytes and pixels, and the
  app's own short name for its local copy (`ref`) — never the image itself, and
  the hub rebuilds the conversation once the round is over so not even its
  memory keeps the picture. Where the sender chose to keep their chat photos,
  the hub keeps a copy as a file for the conversation's 14 days — to show them
  on that person's other devices, and to nobody else — which no provider is
  ever sent
  ([`api.md`](api.md#what-a-chat-message-can-carry-model-effort-attachments)).
  A conversation moves to the other provider only when somebody moves it — by
  choosing that provider's model for it, or by asking a failed answer again on
  the model its note offers ([`api.md`](api.md#asking-a-failed-round-again-post-chatidretry))
  — and then that provider is sent a written record of the conversation so
  far, as it is for any change of model. A request one Claude model declines
  may be answered by another Claude model inside the same request: still
  Anthropic, on the same key. To name a conversation for the list, the first
  thing said in it — and, where that was only a greeting, the next one or two —
  also goes to the cheapest model of the same provider, with nothing else from
  the home; only if that provider cannot name it does it go to the other one,
  and only where the home holds a key for that one
  ([`assistant.md`](assistant.md#a-conversations-name)). The name is kept with
  the transcript and goes when it does.
  With no key, nothing goes to any AI provider and devices still appear,
  flagged *needs review*.
- **To GitHub**, when it checks whether a newer build exists: when an app asks,
  and — only where somebody has switched on automatic updates — once a night, at
  the hour the hub has chosen to update in (asked again that night only if
  GitHub did not answer, or the build it is waiting for comes of age before the
  hour is over). What is sent is the request itself; nothing about your home.
- **To two documentation sites** — `zigbee2mqtt.io` and
  `raw.githubusercontent.com` — while the mapping agent is working out what a
  Zigbee device is, and only on a hub set up for OpenAI: on Anthropic the
  provider's own web tools do the reading, and with no key, or outside a run,
  the hub opens neither. What is fetched is a page about a public device model,
  never anything about your home
  ([why only those two](ai-adaptation.md)).

On your own network, the hub also fetches from **the cameras you have added**
— and only when somebody with `camera.view` opens one in an app, or software
holding an API key given it asks for one. The hub keeps no record of each look,
for a person or for a key, so give a key `camera.view` only for software you
trust with every camera in the home. It fetches only plain `http` from a
private address on the home network that isn't the hub's own, never follows a
redirect, sends no credentials, relays nothing but images, and only once the
board has proved it is the device it says it is
([`api.md`](api.md#cameras)). The pictures pass
through and are not stored. That rule exists because a camera's address is
announced by the device itself, and the broker account a device announces over
may be one every board in the house shares — without it, an announcement could
point the hub at your router.

Installing and updating the hub also download from GitHub, nodejs.org and npm,
and Zigbee2MQTT may ask GitHub whether your devices have new firmware. Those are
the installer's and Zigbee2MQTT's own downloads, not the hub reporting anything
about your home.

Your AI key is kept **encrypted on the hub** (AES-256-GCM, with a secret in a
file only the hub can read), and the API never returns it — not to the app, not
to anybody. Even the voice does not put it on a phone: the hub sets up that call
itself and hands the phone an answer, never the key.

## Never forward a port

The hub speaks two things on your network: its API on port **8420** (HTTP) and
its MQTT broker on port **1883**. Both are plain, unencrypted connections, which
is right behind your own router and wrong anywhere else — the token your phone
holds crosses the wire in the clear. **Don't forward either one.** Your router is
the boundary; nothing in the hub replaces it.

`BIND_ADDRESS` (in `/etc/gethome/hub.env`) can narrow which network interface the
hub answers on. It defaults to all of them, because a hub is found from a phone
on the same Wi-Fi; it is a way to keep a board that sits on a second network from
serving it, not a security boundary.

## Who can talk to the hub

- **Every request but four needs a token.** Only the public `GET /hub`, the
  claim, `POST /hub/proof` — the hub proving it is itself to an app that
  already holds one of its tokens — and `POST /hub/owner-code`, which answers
  the hub's own machine and nobody else, need none. A token comes from the claim
  flow, or is an API key a member made for their own software, and is never
  handed to a page — see [`api.md`](api.md#claiming).
- **An app follows a hub to a new address only once it has proved itself
  there.** A hub moved to another network, or given a new lease, is found
  again by its id — which is public, so anything on the LAN can announce it.
  Before an app sends its token to a new address it asks for an HMAC keyed by
  that token's hash, over a fresh nonce and the address it dialled, and the
  hub signs only for an address it holds, on the port the request reached it
  on; an impostor can neither compute it
  nor relay it — [`api.md`](api.md#following-a-hub-to-a-new-address-post-hubproof).
- **Whoever has root on the hub's machine can become an owner of the home.**
  They could always read and change everything the hub keeps. `gethome-hubctl
  owner-code` turns that into a way back for a home whose owner lost their only
  device, and writes a line in the activity log each time
  ([`api.md`](api.md#getting-back-in-post-hubowner-code)). So the machine's
  password matters as much as an owner's phone does. **Removing somebody from
  the home does not take away an SSH key they have on the machine**: a computer
  that set the hub up keeps one, in `~/.ssh/authorized_keys` of the account it
  signs in to. Delete its line there when somebody with such a computer leaves.
- **No web page can use it.** The hub sends no CORS headers, so a browser
  refuses to read its answers cross-origin, and a page cannot attach an
  `Authorization` header without a preflight the hub answers with a `404`.
- **The hub refuses any request whose `Host` is a public domain.** That is what
  stops a page on the internet pointing its own name at your hub's address and
  reading it through your browser (DNS rebinding). Reaching the hub by address,
  by `localhost` or by its `.local` name is untouched, so nothing about how the
  apps connect is different. If you reach yours by a real domain resolved inside
  your house, name it in `EXTRA_ALLOWED_HOSTS` in `/etc/gethome/hub.env`. The
  rule is about names, not addresses: a name an attacker controls has to be a
  registrable public domain, and nothing a hub is legitimately called is.
- **What a person may do is a table the home edits.** Owner, Member and Guest
  come built in, a home can add roles, and the owner is never locked out of it —
  [`api.md`](api.md#roles-and-permissions-in-full). Removing a member ends their
  tokens *and* closes the connections they already hold.
- **An API key is a bearer secret, so keep it like one.** Anything on your
  network that holds it can use it, and it crosses your Wi-Fi in the clear like
  every token here. So the hub shows it once and keeps only its hash; it does
  only what you gave it — never more than you can do yourself, and nothing that
  changes who is in the home, reads a conversation or touches the AI or broker
  keys; it stops working the moment it is revoked, and its open connections are
  hung up — unlike a broker password, nothing has to be changed on every board
  that had it; and it is refused in a URL. Keep it out of web pages (the hub
  will not answer one anyway), out of URLs, and out of anything you publish — a
  repository, a forum post, a conversation with an AI. When and from which
  address each key was last used stays on the hub, for the home to see —
  [`api.md`](api.md#api-keys).
- **The broker asks for a password, and a device can hold an account of its
  own.** `gethome` is the account you give to something you wire in yourself:
  it writes anywhere under `gethome/` and can watch what Zigbee devices report,
  but cannot switch one on or open the network for pairing. It is one password
  for everything that holds it, and the hub cannot take it back from a board —
  rotating it (`gethome-hubctl mqtt --rotate`) means visiting every device that
  had it. So an app that sets a device up can ask the hub for **that device's
  own account** instead: named for the device, able to read and write that
  device's topics and nothing else — not another device's, not Zigbee, and of
  a project's shared topics only its own project's. The hub hands the password
  over once and keeps only the broker's hash of it. Deleting the device ends
  the account and the broker hangs up on the board, so a deleted board stays
  deleted even if it was switched off at the time. Who gave which device an
  account is in the activity log, and a device or project somebody else set
  up is not anybody's for the asking: taking it over needs a role that may
  remove devices, which a plain Member's does not. One limit to be exact about: this confines
  the device that holds such an account, and does not stop somebody holding
  the shared `gethome` password from writing to that device's topics —
  [`api.md`](api.md#a-broker-account-for-each-device-mqttdevice-accounts).
- **No query string reaches the hub's log.** A credential sent in a URL is
  where it is most often leaked, so even at `debug` the hub writes the path of a
  request and never what follows the `?`.
- **A Wi-Fi password given to the hub never comes back out.** Adding a network
  for the hub to join somewhere else turns the password into that network's
  key before anything is written, the key goes into the system's own
  root-only network profile, and no route returns either. The hub refuses an
  open network outright, because on one every token a phone sends is readable
  by anyone in range — [`api.md`](api.md#wi-fi-networks-settingswifi).
- **Rules are data, not code.** A rule written by a person or by a model is
  interpreted by the hub and can never run arbitrary code, and a handful of
  guards hold whatever the document says — [`automations.md`](automations.md).
- **A panel is code that runs on every phone in the house** — a card on a
  device's page, of a kind the hub names (`web`, a few files of HTML, is the
  only one), installed by somebody with `device.edit`. The hub refuses a kind
  it doesn't keep and bounds what it keeps (a few hundred kilobytes of plain
  files of known types, every path checked, served only from the stored list
  of files with a content-security policy that allows no network), and the
  apps run it with no network of their own and nothing but its own device's
  controls — [`api.md`](api.md#panels).

## What the installer verifies

The bundle and the Node.js runtime under it are each verified against a SHA-256
published beside them. Anything the installer cannot verify — a mismatch, a
missing checksum, a machine with no `sha256sum` — stops the install with your
existing hub left running and untouched.

## Remote access

Controlling the home from away is not built: version one is LAN-only by design.
A relay is planned, authenticated end to end, and the hub will still never be
port-forwarded to get there.
