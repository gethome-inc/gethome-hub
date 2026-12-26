import { EventEmitter } from 'node:events';
import type { AdapterId } from '../adapters/adapter.js';
import type { EndpointState } from '../schema/index.js';
import type { MqttFrame } from './mqtt-observer.js';
import type { AiRunEvent } from './ai-runs.js';
import type { CommissionFailure } from '../adapters/matter/commission-failures.js';

/**
 * Events the hub fans out to WebSocket clients (and internal listeners).
 *
 * Everything above `mqttFrame` goes to every authorized socket. The three
 * below it are **opt-in streams** (`src/api/ws.ts`): they can be high-rate or
 * of interest only to a developer tool, and a phone showing a room of lights
 * must not pay for a traffic inspector nobody has open. A socket that never
 * subscribes never has a listener attached for them.
 */
export interface HubEvents {
  deviceUpserted: [deviceId: string];
  /**
   * A device left the home. The second argument says what it was on its own
   * protocol — by the time this fires the row has gone, and a listener that
   * holds something under the protocol's id rather than the hub's (a broker
   * account, for one) has no other way to find it. Optional, so a listener
   * that only wants the id reads it as it always did.
   */
  deviceRemoved: [deviceId: string, device?: { adapter: AdapterId; externalId: string }];
  stateChanged: [deviceId: string, endpointId: number, state: EndpointState];
  /**
   * Rooms or zones changed — the whole of both lists, not a diff.
   *
   * A home has a handful of each, so the lists cost less than the round trip a
   * "go and refetch" frame would provoke, and there is no partial-update path
   * to get wrong. Everyone in the house is looking at the same rooms, so one
   * person adding a room has to reach the other phones without waiting for
   * them to reconnect — which was the only thing that used to re-read them.
   */
  structureChanged: [structure: HomeStructure];
  /**
   * A device's portraits changed — one was drawn, chosen, or deleted.
   *
   * Carries the device id and nothing else: the list is a short read and the
   * *bytes* are a megabyte or two, which is not something to push down a
   * socket. Always-on, and to every socket rather than the member who asked,
   * because a portrait is the house's — the phone in the next room is looking
   * at the same kettle and would otherwise keep the old picture until it
   * happened to reconnect. Same argument as `structure`.
   */
  portraitsChanged: [deviceId: string];
  /**
   * A device's panels changed — one was installed, replaced or removed.
   *
   * Its own event rather than `deviceUpserted`, which is the registry's: the
   * automations engine reloads on that one, and a panel on a device's page
   * changes nothing a rule reads. The socket answers it with the same
   * `deviceUpserted` frame, because the panels are part of the device's wire.
   */
  panelsChanged: [deviceId: string];
  /** The home's own panels changed, which is the same news for a list every member reads (`homePanels`). */
  homePanelsChanged: [];
  /**
   * What a panel remembers changed — `gethome.save` on somebody's phone — so
   * the same panel open on another one says the same thing. `place` is a
   * device's id, `home` or `chat`.
   */
  panelData: [place: string, panelId: string, data: unknown];
  /**
   * A room's pictures changed (`room-pictures/store.ts`) — one drawn, its
   * night landed, its markers moved, or one removed. Carries the room and
   * nothing else, the portrait reason: the list is one short read.
   */
  roomPicturesChanged: [roomId: string];
  /**
   * The photos the hub keeps changed (`photos/store.ts`) — a switch turned,
   * photos kept or deleted. `null` is the home's (every member socket hears
   * it); a member id is that person's own chat photos (only their sockets do).
   * Carries nothing else: `GET /photos` is one short read, rendered per
   * caller.
   */
  photosChanged: [memberId: string | null];
  activity: [entry: ActivityEvent];
  permitJoin: [active: boolean, remainingSeconds: number];
  /**
   * A whole radio came up or went down.
   *
   * Not the per-device `deviceUpserted` storm that follows it: those say which
   * devices went, and this says *why*. Without it an app watched six Zigbee
   * devices grey out while its own "Zigbee · on" chip sat unchanged, because
   * what a hub can talk to only ever reached it through `GET /hub` and nothing
   * asks for that when a stick is pulled out.
   */
  radioChanged: [adapter: AdapterId, reachable: boolean];
  /**
   * The hub's capability picture changed for a reason that isn't a radio
   * coming up or going down — today, somebody recording a new radio *mode*.
   *
   * It carries nothing because the answer is `core/hub-status.ts`'s whole
   * snapshot either way, and a payload here would be a second shape for a
   * fact that already has one. Kept separate from `radioChanged` because that
   * one is the registry's statement about reachability and has arguments that
   * would have to be invented to reuse it.
   *
   * Without this, `PUT /settings/radio` wrote a file and told nobody: an app
   * that had not made the change learned of it only by polling — and only if
   * it polls at all, and only ever *some* of the time, since a mode change
   * that doesn't move Matter doesn't restart the hub and so doesn't even
   * bounce the socket.
   */
  hubStatusChanged: [];
  /**
   * What one or more members may do has changed — their role was swapped, or
   * the role they hold was edited.
   *
   * Carries member ids rather than the new permissions, because the answer is
   * per member and `api/ws.ts` renders the frame per socket anyway (the same
   * reason `deviceUpserted` is rendered there and not on the bus). A role edit
   * has to reach an app that is already open, or somebody sits looking at
   * controls that have quietly stopped working — the argument that put
   * `structure` and `hubStatus` on the socket, applied to access.
   */
  /**
   * Somebody's roles or permissions moved. No payload: every socket renders
   * its own `access` frame, and the frame's `roles` half is shared — see
   * `AccessService.announce`.
   */
  accessChanged: [];
  /**
   * A write the hub forwarded did not land on the device.
   *
   * `POST /devices/:id/commands` answers 200 for anything it can route,
   * because routing is all it does: the Zigbee adapter publishes to MQTT, and
   * MQTT resolves when the *broker* takes the message. So a client that asks
   * for a value and watches the old one come back has had no way to tell "on
   * its way to a sleeping sensor" from "refused", and the apps papered over
   * the difference by silently reverting.
   *
   * It goes to **every** socket rather than only the one that asked, for the
   * same reason `structure` does: the value is the house's, so a write made on
   * one phone that fails is a fact the phone in the next room is also drawing.
   */
  commandFailed: [failure: CommandFailure];
  /**
   * A Matter pairing moved.
   *
   * One object rather than three positional arguments, because what a pairing
   * has to say grew: which step it is on (which decides whether the advice is
   * "hold its button" or "leave it alone"), and, when it fails, *why* in words
   * an app can act on rather than matter.js's own sentence about
   * discriminators. `status` deliberately keeps its original three values —
   * a fourth is one an existing client drops on the floor.
   */
  commissioningProgress: [update: CommissioningUpdate];
  mqttFrame: [frame: MqttFrame];
  zigbeeEvent: [event: ZigbeeLifecycleEvent];
  aiRun: [event: AiRunEvent];
  /**
   * An automation was created, edited, enabled, switched on, or removed.
   *
   * Always-on and to every socket, like `structure` and `portraits`: a rule is
   * the *house's*, so somebody switching "Night" on from the kitchen has to
   * reach the phone in the bedroom that is drawing the same card. It carries
   * the id and nothing else — the list is a short read, and a payload here
   * would be a second shape for a fact `GET /automations` already has.
   */
  automationChanged: [automationId: string];
  /**
   * A rule fired, or declined to.
   *
   * An **opt-in** stream, unlike the change above: this is the trace a person
   * watches while working out why the light came on, and a home with a motion
   * rule in it produces one of these every time somebody walks through the
   * hall. A phone drawing a dashboard must not pay for that.
   */
  automationRun: [event: AutomationRunEvent];
  /**
   * Whether a rule is working moved: it ran, was skipped, was pressed.
   *
   * On the same opt-in stream as `automationRun` and **throttled per rule by
   * the engine** — at once the first time, then at most once every ten
   * seconds — because a rule can fire every few seconds and a status is a
   * thing somebody glances at, not a trace. It carries the status itself, the
   * same object `GET /automations` puts on the rule, so a client drawing a
   * list patches one card instead of re-reading the home.
   */
  automationStatus: [event: AutomationStatusEvent];
  /**
   * Something happened inside a conversation in which a rule is being written.
   *
   * On the same opt-in stream as `automationRun`, and for a sharper version of
   * the same reason: this carries the model's text **as it arrives**, so it is
   * the highest-rate thing the socket can emit, and it is of interest only to
   * the one client with the chat open. A phone drawing a dashboard must never
   * be attached to it.
   */
  automationChat: [event: AutomationChatEvent];
  /**
   * The same, for the assistant.
   *
   * A separate event rather than a `surface` field on the one above, because
   * the two are addressed differently: an app with the automations page open
   * wants one and an app with the assistant open wants the other, and telling
   * them apart in the client after the fact means every frame of the busiest
   * stream on the socket is delivered to a listener that will drop it.
   *
   * They ride the **same opt-in stream** (`automations`) all the same, which
   * is what lets the assistant follow a conversation it delegated without a
   * second subscription: a handoff's frames are that sub-agent's own
   * `automationChat` frames, arriving on a socket that already has them.
   */
  assistantChat: [event: AutomationChatEvent];
  /** The same, for the agent that makes panels. */
  panelChat: [event: AutomationChatEvent];
  /**
   * A panel an agent is writing in a conversation: its markup as far as it has
   * got, and then the version it was kept as.
   *
   * **An event and a frame of its own, never a phase of the conversation's**,
   * for `chatTitle`'s reason: a shipped app reads a phase it has never met as
   * the end of the round. To the sockets of the member whose conversation it is
   * and nobody else's: it is the one thing on the stream with a size.
   */
  panelDraft: [event: PanelDraftEvent];
  /**
   * A conversation was given its name — either agent's.
   *
   * **An event of its own rather than a fifth phase on the two above**, and
   * that is not tidiness: every shipped iOS build reads a chat phase it has
   * never met as `turn`, so a name landing in the middle of the first round
   * would end that round on every phone that has not updated — the trail taken
   * down, the transcript re-read, a "round over" haptic over a round that was
   * not. A frame `type` an app has never met is dropped by every client
   * instead, which is the fallback a name wants: the list says the first thing
   * said until it is next read, and then says the name.
   *
   * On the same opt-in stream as the conversations, and narrowed per socket
   * the same way, since a name is made of what somebody said.
   */
  chatTitle: [event: ChatTitleEvent];
}

/** Which agent a conversation is with, in the routes' own words. */
export type ChatSurfaceName = 'assistant' | 'automations' | 'panels';

/** A panel being written in a conversation. */
export interface PanelDraftEvent {
  surface: ChatSurfaceName;
  sessionId: string;
  /** Whose conversation it is. Never on the wire. */
  memberId: string;
  /** The tool call writing it, which tells one panel of a round from the next. */
  callId: string;
  at: string;
  /** Where it is going, once the model has said: a device's id, `home`, `chat`. */
  place?: string;
  panelId?: string;
  title?: string;
  /** The markup so far — the whole of it, every time (`ai/chat/panel-draft.ts`). */
  html?: string;
  /** Kept: this version of the panel is on the hub, to be loaded. */
  version?: number;
  height?: number;
  /** How many things in it will not work as written. */
  problems?: number;
  /** What the kept version reads and works, for one that is not a device's own. */
  uses?: { devices: string[]; scenes: string[] };
  /** Nothing was kept of it. */
  dropped?: true;
}

/** A conversation's name, as it is settled. */
export interface ChatTitleEvent {
  /** Which agent — the routes' own word, `assistant` · `automations` · `panels`. */
  surface: ChatSurfaceName;
  sessionId: string;
  /** The name, which `GET /…/chats` now answers as the conversation's `title`. */
  title: string;
  at: string;
}

/**
 * A round as far as it has got, for a socket that joins it part-way — the
 * `chatRound` frame.
 *
 * **A round outlives the socket that was watching it.** A phone put away
 * mid-round has its socket torn down while the round runs on here, and its
 * frames are not sent again: a `delta` is the next few words and nothing more,
 * so a phone that came back to a reply still being written joined it with a
 * hole in the middle — the words written while it was away — and kept the hole
 * until the round's `turn` put the stored row in its place. So a socket that
 * subscribes to the conversations is sent, before anything else of them, where
 * each round running in its member's conversations has got to: everything a
 * client needs to draw the round as it would stand had it seen every frame,
 * after which the frames carry on from exactly there.
 *
 * **A frame `type` of its own, never a phase** — `chatTitle`'s reasoning: every
 * shipped iOS build reads a chat phase it has never met as `turn` and ends the
 * round on screen, while a `type` it has never met is dropped.
 */
export interface ChatRoundSoFar {
  /** Which agent — the routes' own word, `assistant` · `automations` · `panels`. */
  surface: ChatSurfaceName;
  sessionId: string;
  /** When this was read, by the hub's clock. */
  at: string;
  /** How long the round has been running, in milliseconds — the span its first row will count as `tookMs` from. */
  elapsedMs: number;
  /**
   * The newest row the agent had written in this conversation when the round
   * began (any role but `user`) — absent for a conversation's first round.
   *
   * **What tells a client whether this is the round it was drawing.** A round
   * that ended while the client was away wrote its rows before the next one
   * began, so a `since` the client's copy of the transcript does not hold
   * means the round it has on screen is over — read the transcript again, and
   * draw this one as a round of its own.
   */
  since?: string;
  /** The person's row this round answers. */
  answering?: string;
  /**
   * What the round has done so far, oldest first, exactly as its `step` frames
   * said it — its last twelve — with the model's reasoning already hung on the
   * step it was produced under, and its narration as `said` steps: the shape
   * the first row the round writes will carry as `data.steps`.
   */
  steps: Array<{ text: string; kind: string; detail?: string }>;
  /** The model's reasoning since the last step, not yet hung on one. */
  thinking?: string;
  /** The words of the reply being written now, from its first — absent while the round is at work. */
  reply?: string;
  /**
   * The words the round wrote and then went back to work after — already a
   * `said` step — which a client keeps where the reply goes until new words
   * take their place. Absent while `reply` is present.
   */
  held?: string;
  /** With `reply`: the milliseconds from the round beginning to its first word, which the first `delta` carried. */
  workedMs?: number;
  /** The panel the round is writing or has just kept, as its newest `panelDraft` frame said it. */
  drawing?: Omit<PanelDraftEvent, 'surface' | 'sessionId' | 'memberId' | 'at'>;
}

/**
 * One thing a conversation did, live.
 *
 * **Four phases, because a spinner is not an answer to "what is happening".**
 * A round of this agent is tens of seconds of the model reading the home and
 * thinking before a word of the reply exists, and a chat that shows nothing
 * for that long has failed whatever it is doing. Each phase fills a different
 * part of the wait:
 *
 *  - `step` — one line per thing the agent *did*: read the devices, checked
 *    the rule, wrote it. These accumulate into a trail an app can draw.
 *  - `thinking` — the model's own summarized reasoning, as it arrives. This is
 *    what fills the longest silence in a round, before any tool has been
 *    called or any reply written.
 *  - `delta` — the reply itself, as it is produced.
 *  - `turn` — the exchange is over and the stored transcript is what to draw.
 */
export interface AutomationChatEvent {
  sessionId: string;
  /**
   * `thinking` · `delta` · `step` · `turn`, and **`amend`**.
   *
   * The first four are one round happening. `amend` is not: it says a row
   * already *in* this transcript has changed and should be re-read, while the
   * round on screen — if there is one — carries on untouched. It exists
   * because a handoff card's status is written by the **other** agent
   * finishing a turn, which can land at any moment, including in the middle of
   * a round of this conversation. Sent as `turn` it took that round's trail
   * down with it; a client too old to know the word falls back to re-reading
   * and clearing, which is where it was before.
   */
  phase: 'thinking' | 'delta' | 'step' | 'turn' | 'amend';
  at: string;
  text: string;
  /**
   * On a `step`, what kind of thing it was, so an app can pick a mark for it
   * without reading the sentence: `reading` · `checking` · `writing` ·
   * `asking` · `thinking`.
   *
   * An **open** string, the `commandFailed.kind` rule: a client that meets a
   * word it does not know falls back to a neutral mark and still shows `text`,
   * so the hub can learn a new one without every app being updated first.
   */
  kind?: string;
  detail?: string;
  /**
   * On the `delta` that begins a round's reply — the first after the last
   * thing the round did — how long the round worked before it: the same
   * number the round's first row will store as `data.workedMs`, worked out
   * here at the same instant.
   *
   * **It is sent because the frames cannot say it.** The round's clock starts
   * when its turn begins, and its first frame goes out only once the agent is
   * ready to ask the model — seconds later on a first message, on a small
   * board — so a client timing the wait between frames counted short of the
   * stored number and changed its mind when the row landed. Absent on every
   * other frame, and from a hub older than it.
   */
  workedMs?: number;
}

/** One rule's status, as it moves. `status` is `AutomationStatus`
 *  (`automations/status.ts`), typed loosely here because the bus is below it. */
export interface AutomationStatusEvent {
  automationId: string;
  status: Record<string, unknown>;
}

/** One firing, as it happens. The stored trace is `automation_runs`. */
export interface AutomationRunEvent {
  automationId: string;
  name: string;
  at: string;
  /** manual | deviceState | deviceEvent | schedule | interval | action */
  trigger: string;
  /** One sentence naming what set it off, the way somebody in the house
   *  would say it: "Motion in the Hall", "19:30", "Pressed by Anna". */
  cause: string;
  /** The same cause in the hub's exact terms — device, path, comparator,
   *  value. Absent where there are none behind it. */
  causeDetail?: string;
  outcome: 'ran' | 'skipped' | 'refused' | 'failed' | 'interrupted';
  /** How many commands actually reached a device. */
  commands: number;
  /** How many a guard declined to send, and why the first one was declined. */
  refused: number;
  /**
   * How many steps of the run were something asked for that did not happen —
   * the steps its trace marks `problem`. `refused` cannot say this: it also
   * counts a device that was already the way the rule wanted it. Absent from
   * a hub older than it; a run can gain one afterwards, when a radio reports
   * late, and that is the `automationStatus` frame's to say.
   */
  problems?: number;
  detail?: string;
}

/**
 * A command that reached the protocol and did not reach the device.
 *
 * `kind` is deliberately open (a plain `string`) rather than a union: the
 * adapters classify in their own vocabulary, an app that meets a word it does
 * not know falls back to `detail`, and a hub that learns a new one should not
 * need every client updated first. Today the Zigbee adapter answers
 * `unreachable` or `refused` — see `adapters/zigbee/write-failures.ts`, which
 * also explains why `superseded` never reaches here.
 */
/**
 * A Matter pairing's progress, as it reaches the sockets.
 *
 * `status` is the wire's original vocabulary and stays that way; everything
 * that grew is beside it. A **cancelled** pairing is `failed` carrying
 * `failure.kind === 'cancelled'`, so a client that has never heard of cancel
 * shows its ordinary refusal rather than nothing at all.
 */
export interface CommissioningUpdate {
  jobId: string;
  status: 'running' | 'done' | 'failed';
  /** `looking` while the hub is searching, `pairing` once it has answered. */
  step?: 'looking' | 'pairing';
  nodeId?: string;
  failure?: CommissionFailure;
  /** When the hub will give up, so a screen counts down rather than guessing. */
  deadline?: number;
}

export interface CommandFailure {
  deviceId: string;
  /** What was being written, in the vocabulary the client asked in. */
  property: string;
  kind: string;
  /** The protocol's own words. Apps show this rather than paraphrase it. */
  detail: string;
}

/**
 * A device arriving on, or leaving, the Zigbee network.
 *
 * Zigbee2MQTT's own vocabulary (`device_interview` with a `status` field) is
 * normalized here rather than passed through, so the apps learn one set of
 * names and an upstream rename is a change in one file.
 */
export interface ZigbeeLifecycleEvent {
  at: string;
  type: 'joined' | 'announced' | 'interviewing' | 'interviewed' | 'interview-failed' | 'left';
  ieee: string;
  name?: string;
}

/** The shape of the home: its rooms, and the zones some of them sit in. */
export interface HomeStructure {
  rooms: Array<{
    id: string;
    name: string;
    zoneId: string | null;
    /** App-defined glyph and palette tokens; null is "the app decides". */
    icon: string | null;
    accent: string | null;
    sortOrder: number;
  }>;
  zones: Array<{ id: string; name: string; sortOrder: number }>;
}

/**
 * One line of the home's history, as stored and as broadcast.
 *
 * `message` is the whole sentence and is what a client renders when it knows
 * nothing else — Studio does exactly that. `data` is the same facts in
 * structured form, so an app can compose its own sentence, pick an icon and a
 * tone, and fold a burst: `deviceName`/`memberName` are carried in it because
 * both foreign keys are `ON DELETE SET NULL`, so a row read next week may name
 * a device or a member that no longer exists. Optional, and every consumer
 * must survive its absence — rows written before it existed have none.
 */
export interface ActivityEvent {
  id: number;
  at: string;
  kind: string;
  message: string;
  deviceId?: string;
  memberId?: string;
  data?: Record<string, unknown>;
}

export class HubEventBus extends EventEmitter<HubEvents> {
  constructor() {
    super();
    // WS fan-out attaches one listener per connected client.
    this.setMaxListeners(100);
  }
}
