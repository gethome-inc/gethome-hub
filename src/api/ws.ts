import type { WebSocket } from 'ws';
import type { ApiDeps } from './server.js';
import type { MqttFrame } from '../core/mqtt-observer.js';
import type {
  ActivityEvent,
  CommandFailure,
  HomeStructure,
  ZigbeeLifecycleEvent,
} from '../core/bus.js';
import type { AiRunEvent } from '../core/ai-runs.js';
import type {
  AutomationChatEvent,
  AutomationRunEvent,
  AutomationStatusEvent,
  ChatRoundSoFar,
  PanelDraftEvent,
  ChatTitleEvent,
  CommissioningUpdate,
} from '../core/bus.js';
import { deviceWire, deviceWireView } from './dto.js';
import { HOME_PLACE } from '../panels/store.js';
import type { HubStatusReader } from '../core/hub-status.js';
import { apiKeyState, type ApiKeyRecord } from '../core/api-keys.js';
import type { PermissionKey } from '../core/access.js';

/** Controls a subscribed-but-not-yet-authorized WebSocket. */
export interface WebSocketHandle {
  /**
   * Send the hello frame plus any events buffered during auth, then go live.
   *
   * Takes the member because the socket has to be findable again: a member who
   * is removed has to lose the connection they are already holding, not just
   * the next one they open. And the key, when the socket came through one —
   * so revoking it can find the socket, and every frame is the key's view.
   */
  authorize(memberId: string, key?: ApiKeyRecord | null): void;
  /** Drop all listeners without ever sending a frame (auth failed). */
  close(): void;
}

/**
 * What the hub closes a socket with when the token behind it is no good.
 *
 * **A cross-repo contract.** GetHome Studio reads this code to tell "the hub
 * refused us" from "the network hiccuped" and stops reconnecting on it, which
 * is the correct behaviour for both cases it covers: a token that never
 * authenticated, and one that has stopped counting because its member is gone.
 * Reconnecting cannot fix either, and inventing a second code for the second
 * case would make every existing client retry it for ever.
 */
export const UNAUTHORIZED_CLOSE_CODE = 4001;

/**
 * A key already holds as many streams as one key may (`MAX_SOCKETS_PER_KEY`).
 * The standard's own "policy violation", because nothing about the key is
 * wrong — closing one of the others makes room.
 */
export const KEY_LIMIT_CLOSE_CODE = 1008;

/**
 * A key has opened streams faster than its rate allows. The standard's "try
 * again later", which is exactly the advice.
 */
export const KEY_RATE_CLOSE_CODE = 1013;

/**
 * The live authorized sockets, by member.
 *
 * Authorization happens once, when a socket opens, so without this a member
 * removed from the home kept the connection they already had: every REST call
 * refused from the moment their row went, while device state carried on
 * streaming down a socket nobody could close. The gap closed whenever the
 * connection happened to drop — a hub restart, a Wi-Fi blip — which is to say,
 * unpredictably and possibly not for days.
 *
 * Registration is scoped to the socket's own life: `authorize` adds and the
 * `close` handler removes, so a hub that has been up for a month holds one
 * entry per connection that is actually open and none per connection that
 * isn't.
 */
export interface MemberSession {
  /** Hang up on this socket — its member is gone, or its key. */
  revoke: () => void;
  /** The key behind this socket was changed; later frames are its new view. */
  rekey: (key: ApiKeyRecord) => void;
}

/**
 * How long the registry remembers what was done to a credential, for a socket
 * that was still being authenticated when it was done.
 *
 * A handshake reads the credential and then awaits — the member's row, the
 * hourly "last used" write — before it is filed here. A revocation landing in
 * that gap found nothing to close, so the socket then filed itself under a key
 * or a member that no longer existed and streamed the home until it happened
 * to drop; an edit landing there left it rendering with the grant from before
 * the edit, which is a key somebody narrowed on purpose staying wide. A minute
 * outlasts any handshake by orders of magnitude, and ids are never reused, so
 * remembering costs a few entries after a person did something and nothing
 * otherwise.
 */
export const LATE_ADMISSION_MS = 60_000;

/**
 * The same registry for keys, beside it: a socket opened with a key is filed
 * under its member *and* its key, so removing the member hangs it up as before
 * and revoking the key hangs up only that key's.
 */
export class MemberSessions {
  private readonly byMember = new Map<string, Set<MemberSession>>();
  private readonly byKey = new Map<string, Set<MemberSession>>();
  /** Members and keys revoked in the last `LATE_ADMISSION_MS`, and when. */
  private readonly revoked = new Map<string, number>();
  /** The newest record of each key edited in the last `LATE_ADMISSION_MS`. */
  private readonly edited = new Map<string, { key: ApiKeyRecord; at: number }>();

  /**
   * File a socket that has just authenticated — or turn it away.
   *
   * `null` when its member or its key was revoked while the handshake was
   * still running; otherwise the key record the socket is to render with,
   * which is the one an edit handed this registry if an edit landed in that
   * same gap. See `LATE_ADMISSION_MS`.
   */
  admit(
    memberId: string,
    session: MemberSession,
    key: ApiKeyRecord | null,
    now = Date.now(),
  ): { key: ApiKeyRecord | null } | null {
    this.prune(now);
    if (this.revoked.has(memberMark(memberId))) return null;
    if (key !== null && this.revoked.has(keyMark(key.id))) return null;
    const current = key !== null ? (this.edited.get(key.id)?.key ?? key) : null;
    add(this.byMember, memberId, session);
    if (current !== null) add(this.byKey, current.id, session);
    return { key: current };
  }

  forget(memberId: string, session: MemberSession, keyId?: string): void {
    remove(this.byMember, memberId, session);
    if (keyId !== undefined) remove(this.byKey, keyId, session);
  }

  /** How many streams this key holds open right now. */
  countKey(keyId: string): number {
    return this.byKey.get(keyId)?.size ?? 0;
  }

  /** Close every socket this key holds — it was revoked. Returns how many. */
  revokeKey(keyId: string, now = Date.now()): number {
    this.prune(now);
    this.revoked.set(keyMark(keyId), now);
    this.edited.delete(keyId);
    const sockets = this.byKey.get(keyId);
    if (!sockets) return 0;
    const closing = [...sockets];
    for (const session of closing) session.revoke();
    this.byKey.delete(keyId);
    return closing.length;
  }

  /** A key was changed: every socket it holds renders with the new grant. */
  rekey(key: ApiKeyRecord, now = Date.now()): void {
    this.prune(now);
    this.edited.set(key.id, { key, at: now });
    for (const session of this.byKey.get(key.id) ?? []) session.rekey(key);
  }

  /**
   * Close every socket this member holds. Returns how many, for the log.
   *
   * The set is copied before iterating: each `revoke` removes its own entry as
   * the socket tears down, and mutating a `Set` mid-iteration is how you skip
   * half of it.
   */
  revoke(memberId: string, now = Date.now()): number {
    this.prune(now);
    this.revoked.set(memberMark(memberId), now);
    const sockets = this.byMember.get(memberId);
    if (!sockets) return 0;
    const closing = [...sockets];
    for (const session of closing) session.revoke();
    this.byMember.delete(memberId);
    return closing.length;
  }

  /** Let go of what is older than any handshake could be. */
  private prune(now: number): void {
    for (const [mark, at] of this.revoked) {
      if (now - at > LATE_ADMISSION_MS) this.revoked.delete(mark);
    }
    for (const [keyId, entry] of this.edited) {
      if (now - entry.at > LATE_ADMISSION_MS) this.edited.delete(keyId);
    }
  }
}

/** One map for both kinds of revocation, so the two id spaces are kept apart. */
const memberMark = (memberId: string) => `member:${memberId}`;
const keyMark = (keyId: string) => `key:${keyId}`;

function add(map: Map<string, Set<MemberSession>>, id: string, session: MemberSession): void {
  const existing = map.get(id);
  if (existing) existing.add(session);
  else map.set(id, new Set([session]));
}

function remove(map: Map<string, Set<MemberSession>>, id: string, session: MemberSession): void {
  const existing = map.get(id);
  if (!existing) return;
  existing.delete(session);
  if (existing.size === 0) map.delete(id);
}

/** Streams a client can ask for beyond the always-on events. */
const OPTIONAL_STREAMS = ['mqtt', 'zigbee', 'ai', 'automations'] as const;
type OptionalStream = (typeof OPTIONAL_STREAMS)[number];

/**
 * The optional streams that are a permission's, and whose.
 *
 * Each is the permission that guards the same thing over REST. `mqtt` is
 * every message on the broker — Zigbee2MQTT's `bridge/info` and its log among
 * them, more than the account `GET /settings/mqtt` hands over may read — and
 * that route's `hub.mqtt` is its permission. `ai` is every AI run as it
 * happens, with what it cost, which `GET /ai/runs` guards with `hub.ai`. The
 * other two are the floor: `zigbee` is devices arriving, and `automations`
 * narrows its conversations frame by frame below.
 *
 * Until this, both were asked of an API key and of nobody else, so any member
 * could subscribe to the whole broker, and a Guest to every AI run.
 */
const STREAM_PERMISSION: Partial<Record<OptionalStream, PermissionKey>> = {
  mqtt: 'hub.mqtt',
  ai: 'hub.ai',
};

/**
 * Most a socket is sent per second before frames start being counted instead
 * of forwarded. A Zigbee network with a few power meters on it publishes
 * steadily, and a hub whose job is the house must not spend a Zero 2 W's CPU
 * serialising traffic into an inspector nobody is reading that fast.
 */
const MQTT_FRAMES_PER_SECOND = 50;

/** Ignore oversized client frames rather than parsing them. */
const MAX_CLIENT_MESSAGE_BYTES = 4096;

/**
 * WebSocket event stream. Frames (JSON, one per message):
 *
 *   {"type":"hello","hubId","name","apiVersion":1,"streams":[…],"permissions":[…],"apiKey"?:{…}}
 *   {"type":"access","role":{…},"permissions":[…],"roles":[…]}   what *you* may do
 *   {"type":"state","deviceId","endpointId","state":{…full canonical state…}}
 *   {"type":"deviceUpserted","device":{…GET /devices item…}}
 *   {"type":"deviceRemoved","deviceId"}
 *   {"type":"structure","rooms":[…GET /rooms…],"zones":[…GET /zones…]}
 *   {"type":"activity","entry":{id,at,kind,message,deviceId?,memberId?}}
 *   {"type":"permitJoin","active","remainingSeconds"}
 *   {"type":"commissioning","jobId","status","detail"?}
 *   {"type":"hubStatus","zigbee":{…},"radio":{…}}   a radio came up or went down
 *   {"type":"portraits","deviceId"} / {"type":"roomPictures","roomId"}
 *   {"type":"photos"}   what the hub keeps changed — re-read GET /photos
 *
 * and, only for a client that asked for them — `mqtt` and `ai` only where
 * its reader holds `hub.mqtt` or `hub.ai` (`STREAM_PERMISSION`):
 *
 *   {"type":"subscribed","streams":[…],"unavailable":[…]}
 *   {"type":"mqttBacklog","frames":[…]}      once, on subscribing to "mqtt"
 *   {"type":"mqtt","frame":{…}}
 *   {"type":"mqtt","dropped":N}              rate limit hit; N frames skipped
 *   {"type":"zigbeeEvent","event":{at,type,ieee,name?}}
 *   {"type":"aiRun","event":{phase,id,at,kind,exposesHash,step?,ok?,costUsd?}}
 *   {"type":"automationRun","run":{…}}
 *   {"type":"automationChat"|"assistantChat","chat":{sessionId,phase,at,text,…}}
 *   {"type":"panelChat","chat":{sessionId,phase,at,text,…}}
 *   {"type":"panelDraft","panelDraft":{surface,sessionId,callId,html?|version?,…}}
 *   {"type":"chatTitle","chatTitle":{surface,sessionId,title,at}}
 *   {"type":"chatRound","chatRound":{surface,sessionId,steps,reply?,…}}   on subscribing
 *       to "automations": each round already running in your conversations, so far
 *
 * Client → server (the only inbound frames read):
 *
 *   {"type":"subscribe","streams":["mqtt","zigbee"]}
 *   {"type":"unsubscribe","streams":["mqtt"]}
 *
 * **The optional streams are opt-in because they are not free.** The MQTT tap
 * is a wildcard subscription on the broker and can be thousands of messages a
 * minute; attaching it to every socket would make a phone showing a room of
 * lights pay for a developer tool it never opens. `hello` advertises what this
 * hub can offer so a client doesn't have to guess from its version, and a hub
 * with the MQTT adapter switched off simply lists fewer streams.
 *
 * Listeners for the always-on events attach synchronously (before the caller's
 * async token check) so an event fired the instant the socket opens can't slip
 * through the gap between "connected" and "authorized". The *events* are held
 * until `authorize()` and only then turned into frames — never the frames
 * themselves, because a frame is rendered for its reader and before
 * `authorize` there is no reader yet. A failed auth calls `close()` and
 * nothing is ever sent. A `subscribe` that arrives before authorization is
 * held and applied then — a client that sends it immediately must not be
 * silently ignored.
 */
export function attachWebSocket(
  socket: WebSocket,
  deps: ApiDeps,
  sessions: MemberSessions,
  hubStatus: HubStatusReader,
): WebSocketHandle {
  let authorized = false;
  let closed = false;
  /** Whose socket this is, once it is authorized — the registry key. */
  let memberId: string | null = null;
  /**
   * The key this socket came through, or null for the member themselves.
   * Replaced in place when the key is changed (`MemberSessions.rekey`), so a
   * frame is always rendered with what the key holds *now*.
   */
  let key: ApiKeyRecord | null = null;
  /**
   * What happened while the token was being checked, held as the events
   * themselves and replayed through the handlers once `authorize` says who is
   * reading.
   *
   * It held rendered frames until a review found what that meant: every
   * handler that asks about its reader asked about nobody. `onActivity` skips
   * its `activity.read` filter when there is no member yet, so an activity row
   * written during a handshake reached a key — or a guest — that may only read
   * its own, and the backlog was then written straight to the socket, past the
   * key check `send` makes on every other frame.
   */
  const held: Array<() => void> = [];
  const live =
    <A extends unknown[]>(handler: (...args: A) => void) =>
    (...args: A): void => {
      if (closed) return;
      if (!authorized) {
        held.push(() => handler(...args));
        return;
      }
      handler(...args);
    };
  const send = (frame: Record<string, unknown>) => {
    // Every listener goes through `live`, so nothing should reach this before
    // `authorize`; one that forgot to is dropped rather than written to a
    // socket nobody has authenticated.
    if (!authorized) return;
    // **A key is asked again before every frame, and nothing waits on a
    // timer for it.** Revoking one hangs its sockets up at once; expiring or
    // being paused by a role edit is noticed here, on the next thing the hub
    // would have said — which for a paused role is the `access` frame that
    // edit sends to everybody. A socket that hears nothing holds nothing.
    if (key !== null && memberId !== null) {
      const state = apiKeyState(key, deps.access);
      if (state !== 'active') {
        revoke(`key ${state}`);
        return;
      }
    }
    if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(frame));
  };

  const onState = live((deviceId: string, endpointId: number, state: unknown) =>
    send({ type: 'state', deviceId, endpointId, state }),
  );
  // Rendered per socket, because `favorite` is the *reader's* pin and this one
  // registry object goes to everybody — which is also why an upsert that lands
  // during the token check is held as an event and rendered after `authorize`,
  // when there is a reader whose pin it can be.
  const onUpserted = live((deviceId: string) => {
    const device = deps.registry.getDevice(deviceId);
    if (!device) return;
    const favorite = memberId !== null && deps.favorites.isFavorite(memberId, deviceId);
    // And the network name is `hub.wifi`'s, asked at send time like
    // `activity.read`, so a grant reaches an open socket with no reconnect.
    send({
      type: 'deviceUpserted',
      device: deviceWire(device, favorite, deviceWireView(deps, memberId, key), deps.panels?.list(deviceId)),
    });
  });
  const onRemoved = live((deviceId: string) => send({ type: 'deviceRemoved', deviceId }));
  /**
   * A write that reached the protocol and never reached the device.
   *
   * A default frame rather than one of the opt-in streams: it is about one
   * device rather than about the radio, every app that can *make* a write
   * needs it, and it is as rare as a command that fails — which is to say the
   * rate argument that put `mqtt`, `zigbee` and `ai` behind a subscription
   * does not apply. Sent to every socket, like `structure`, because the value
   * being written is the house's: the phone in the next room is drawing the
   * same setting and has the same wrong optimistic value on screen.
   */
  const onCommandFailed = live((failure: CommandFailure) =>
    send({ type: 'commandFailed', ...failure }),
  );
  const onStructure = live((structure: HomeStructure) =>
    send({ type: 'structure', rooms: structure.rooms, zones: structure.zones }),
  );
  /**
   * A device's portraits moved. Wired here **first**, before anything else in
   * this change: `activity`, `hubStatus` and `access` each spent a release
   * falling into a `default` arm and reaching nobody, and the pattern is now
   * four for four — the always-on frames are the ones to wire before the
   * heavy opt-in streams, not after.
   */
  const onPortraits = live((deviceId: string) => send({ type: 'portraits', deviceId }));
  /**
   * The home's own panels moved — the whole short list, `structure`'s reason:
   * everybody is looking at the same dashboard. Members' sockets alone, as the
   * routes are: a key has nothing to draw a panel in.
   */
  const onHomePanels = live(() => {
    if (key === null) send({ type: 'homePanels', panels: deps.panels?.list(HOME_PLACE) ?? [] });
  });
  /** A panel remembered something, so the same panel open on another phone says it too. */
  const onPanelData = live((place: string, panelId: string, data: unknown) => {
    if (key === null) send({ type: 'panelData', place, panelId, data });
  });
  /** A room's pictures moved — the `portraits` frame's reason, for a room. */
  const onRoomPictures = live((roomId: string) => send({ type: 'roomPictures', roomId }));
  /**
   * The photos the hub keeps changed (`photos/store.ts`). The home's changes
   * reach every member's socket; somebody's own — their chat photos, their
   * switch — reach only theirs. Never a key's socket: no key may read a photo,
   * so there is nothing for it to re-read. Bare, because `GET /photos` is one
   * short read rendered for its caller.
   */
  const onPhotos = live((target: string | null) => {
    if (key !== null || memberId === null) return;
    if (target !== null && target !== memberId) return;
    send({ type: 'photos' });
  });
  /**
   * One line of the home's history.
   *
   * Filtered per socket, and **asked at send time rather than captured when
   * the socket authorized** — so a member granted `activity.read` while their
   * app is open starts seeing the house on the next line, with no reconnect
   * and nothing to poll. A member without it still receives their own rows,
   * which is what keeps a guest's Recent feed a working screen; rows with no
   * `memberId` (a device dropping off, somebody leaving) are nobody's own and
   * are correctly withheld. With no reader at all nothing is sent: the filter
   * fails closed, which is the half a row held during the handshake was
   * missing.
   */
  const onActivity = live((entry: ActivityEvent) => {
    if (memberId === null) return;
    if (!deps.access.canAs(memberId, 'activity.read', key) && entry.memberId !== memberId) return;
    send({ type: 'activity', entry });
  });

  /**
   * What this member may do — the same answer `GET /me` gives, on the socket.
   *
   * Rendered per socket, like `deviceUpserted` and for the same reason: it is
   * the reader's own answer, not the home's. It carries the roles list too,
   * because a client redrawing "Anna — Guest" needs the names and a second
   * round trip for four rows is a round trip nobody needed.
   *
   * Sent once behind `hello`, and again whenever this member's role changes or
   * the role they hold is edited. Without it a phone would sit looking at
   * controls that had quietly stopped working until something else made it
   * refetch — the same failure `structure` and `hubStatus` exist to prevent.
   */
  const accessFrame = () => {
    if (memberId === null) return;
    const role = deps.access.roleFor(memberId);
    return {
      type: 'access',
      role: role ? { id: role.id, key: role.key, name: role.name } : null,
      // Through a key, what the key may do — `GET /me`'s answer, on the socket.
      permissions: deps.access.permissionsAs(memberId, key),
      roles: deps.access.list(),
    };
  };

  const notifyAccess = () => {
    const frame = accessFrame();
    if (frame) send(frame);
  };

  /**
   * The access picture moved somewhere in the home, so this socket re-sends
   * its own answer.
   *
   * Unconditional, and it used to name the members an edit touched. That was
   * right about `role`/`permissions` and wrong about `roles`, which every
   * frame also carries and which is the *home's* table, memberCounts and all —
   * so a socket that held none of the roles being edited went on drawing a
   * stale matrix. `accessFrame()` is per-socket, so everybody still receives
   * only their own answer.
   *
   * It is also when a socket lets go of an optional stream its reader may no
   * longer hear (`releaseRevoked`, below) — before the `access` frame, so the
   * two arrive in the order a client would act on them.
   */
  const onAccessChanged = live(() => {
    releaseRevoked();
    notifyAccess();
  });
  const onPermitJoin = live((active: boolean, remainingSeconds: number) =>
    send({ type: 'permitJoin', active, remainingSeconds }),
  );
  /**
   * `detail` is still the node id on success and the sentence on failure,
   * which is what every client built before this reads. The named reason and
   * the step ride beside it — additive, so an app that has never heard of
   * either draws exactly what it drew before.
   */
  const onCommissioning = live((update: CommissioningUpdate) => {
    const detail = update.nodeId ?? update.failure?.summary;
    send({
      type: 'commissioning',
      jobId: update.jobId,
      status: update.status,
      ...(detail !== undefined ? { detail } : {}),
      ...(update.step !== undefined ? { step: update.step } : {}),
      ...(update.failure !== undefined ? { failure: update.failure } : {}),
      ...(update.deadline !== undefined ? { deadline: update.deadline } : {}),
    });
  });
  /**
   * A radio came up or went down, so what this hub can talk to has changed.
   *
   * Carries the same `zigbee` and `radio` blocks `GET /hub` answers with,
   * from the same snapshot function, so a client never has to reconcile two
   * shapes. Fired on the transition only — never on the join window's
   * five-second heartbeat, which has its own frame.
   */
  const onRadioChanged = live(() => send({ type: 'hubStatus', ...hubStatus.snapshot() }));
  /**
   * An automation was created, edited, switched on, or removed.
   *
   * Always-on and to every socket, like `structure` and `portraits`: a rule is
   * the *house's*, so somebody switching "Night" on in the kitchen has to
   * reach the phone in the bedroom drawing the same card. The id and nothing
   * else — `GET /automations` is a short read, and a payload here would be a
   * second shape for a fact that already has one.
   */
  const onAutomationChanged = live((automationId: string) =>
    send({ type: 'automation', automationId }),
  );

  deps.events.on('stateChanged', onState);
  deps.events.on('deviceUpserted', onUpserted);
  deps.events.on('deviceRemoved', onRemoved);
  deps.events.on('commandFailed', onCommandFailed);
  deps.events.on('structureChanged', onStructure);
  deps.events.on('portraitsChanged', onPortraits);
  // A device's panels are part of its wire, so the device goes out again.
  deps.events.on('panelsChanged', onUpserted);
  deps.events.on('homePanelsChanged', onHomePanels);
  deps.events.on('panelData', onPanelData);
  deps.events.on('roomPicturesChanged', onRoomPictures);
  deps.events.on('photosChanged', onPhotos);
  deps.events.on('activity', onActivity);
  deps.events.on('accessChanged', onAccessChanged);
  deps.events.on('permitJoin', onPermitJoin);
  deps.events.on('commissioningProgress', onCommissioning);
  deps.events.on('radioChanged', onRadioChanged);
  deps.events.on('automationChanged', onAutomationChanged);
  // Same frame, other reason: a radio *mode* was recorded. One handler, since
  // the frame is the whole snapshot and the two causes are indistinguishable
  // to a client — which is the point, it just has to be current.
  deps.events.on('hubStatusChanged', onRadioChanged);

  // ── Optional streams ──────────────────────────────────────────────────────

  const subscribed = new Set<OptionalStream>();
  let pendingRequest: OptionalStream[] | null = null;

  let windowStart = 0;
  let windowCount = 0;
  let droppedInWindow = 0;

  const onMqttFrame = (frame: MqttFrame) => {
    // Asked at every frame as well as on every access change
    // (`releaseRevoked`), before the rate window counts it: whatever path
    // takes `hub.mqtt` away, the next message does not reach this socket and
    // nor does a count of what it missed.
    if (!mayRead('mqtt')) return;
    const now = Date.now();
    if (now - windowStart >= 1000) {
      // Report the previous second's losses on the first frame of this one.
      // Tying it to a frame rather than a timer means a hub that goes quiet
      // keeps no interval alive, and a hub that is dropping frames is by
      // definition about to send another one.
      if (droppedInWindow > 0) send({ type: 'mqtt', dropped: droppedInWindow });
      windowStart = now;
      windowCount = 0;
      droppedInWindow = 0;
    }
    if (windowCount >= MQTT_FRAMES_PER_SECOND) {
      droppedInWindow += 1;
      return;
    }
    windowCount += 1;
    send({ type: 'mqtt', frame });
  };

  const onZigbeeEvent = (event: ZigbeeLifecycleEvent) => send({ type: 'zigbeeEvent', event });
  /** Asked at every frame, as `onMqttFrame` is — `hub.ai`. */
  const onAiRun = (event: AiRunEvent) => {
    if (!mayRead('ai')) return;
    send({ type: 'aiRun', event });
  };
  /**
   * A rule fired, or declined to — **opt-in**, unlike the change above.
   *
   * This is the trace somebody watches while working out why the light came
   * on, and a home with a motion rule produces one every time anybody walks
   * through the hall. A phone drawing a dashboard must not pay for that, which
   * is the `MqttObserver` stance: a socket that never subscribes never has the
   * listener attached.
   */
  /**
   * `run` rather than `event`, and the key matters.
   *
   * `zigbeeEvent` and `aiRun` both carry theirs under `event`, with different
   * shapes — which is fine for a JavaScript client and fatal for a typed one:
   * the iOS app decodes one envelope struct for every frame, so a second type
   * under a key it already has means every automation frame fails to decode
   * and takes the whole socket message with it. A distinct key costs nothing
   * and names the thing.
   */
  const onAutomationRun = (event: AutomationRunEvent) => send({ type: 'automationRun', run: event });
  /**
   * Whether a rule is working, as it moves — already throttled per rule by
   * the engine. Under a key of its own for the reason `run` has one above: a
   * typed client decodes one envelope for every frame.
   */
  const onAutomationStatus = (event: AutomationStatusEvent) =>
    send({ type: 'automationStatus', automationStatus: event });
  /**
   * The model's text as it arrives, and one line per thing a turn did. On the
   * same opt-in stream: it is the highest-rate frame the hub can emit and it
   * matters only to the one client with the chat open.
   *
   * **Narrowed per socket the way the routes are, asked at send time.** A
   * conversation is what somebody in the home said, and reading one by REST
   * takes `automation.manage` and `hub.ai` — while the stream was open to any
   * member, so a guest who subscribed to `automations` heard every member's
   * replies, reasoning and steps live, from a role the transcript route turns
   * away with a 403. Asked when each frame goes out rather than when the
   * socket subscribed, the `activity.read` rule: a role edit lands on the next
   * frame, with no reconnect. Nothing a shipped app draws is lost — a member
   * without these cannot open the conversation the frames are about.
   */
  const onAutomationChat = (event: AutomationChatEvent) => {
    if (memberId === null) return;
    if (!deps.access.canAs(memberId, 'hub.ai', key)) return;
    if (!deps.access.canAs(memberId, 'automation.manage', key)) return;
    send({ type: 'automationChat', chat: event });
  };
  /**
   * The assistant's own frames, on the **same** opt-in stream.
   *
   * One subscription rather than two, because a handoff's frames are the
   * *other* agent's `automationChat` frames: an app watching an assistant
   * conversation has to receive both to draw the card, and asking it to
   * subscribe twice for one screen is a contract that will be got wrong once.
   * `hub.ai` alone, as `GET /assistant/chat/:id` asks.
   */
  const onAssistantChat = (event: AutomationChatEvent) => {
    if (memberId === null || !deps.access.canAs(memberId, 'hub.ai', key)) return;
    send({ type: 'assistantChat', chat: event });
  };
  /** The panels agent's, for whoever may read its conversations (`GET /panels/agent/chat/:id`). */
  const mayHearPanels = (): boolean =>
    memberId !== null && deps.access.canAs(memberId, 'hub.ai', key) && deps.access.canAs(memberId, 'device.edit', key);
  const onPanelChat = (event: AutomationChatEvent) => {
    if (mayHearPanels()) send({ type: 'panelChat', chat: event });
  };
  /**
   * A panel being written, to the member whose conversation it is and nobody
   * else's: it is the one frame here with a size, and no other page draws it.
   */
  const onPanelDraft = ({ memberId: whose, ...draft }: PanelDraftEvent) => {
    if (memberId === whose && deps.access.canAs(memberId, 'hub.ai', key)) send({ type: 'panelDraft', panelDraft: draft });
  };
  /**
   * A conversation's name, as it is settled — either agent's, narrowed the way
   * that agent's own frames are, since a name is made of what somebody said.
   *
   * **A frame `type` of its own** (`chatTitle`), never a phase on the two
   * above: every shipped iOS build reads a phase it has never met as `turn`,
   * so a name arriving mid-round would end that round on every phone not yet
   * updated, while an unknown `type` is dropped by every client. Its own key
   * (`chatTitle`) for the reason `run` has one: one struct decodes every frame
   * on the iOS side, and a second shape under a key it already knows would
   * take the whole frame with it.
   */
  const onChatTitle = (event: ChatTitleEvent) => {
    if (memberId === null || !deps.access.canAs(memberId, 'hub.ai', key)) return;
    if (event.surface === 'automations' && !deps.access.canAs(memberId, 'automation.manage', key)) return;
    if (event.surface === 'panels' && !mayHearPanels()) return;
    send({ type: 'chatTitle', chatTitle: event });
  };

  /**
   * Where each round running in this member's conversations has got to, sent
   * the moment the conversations' frames are attached (`chatRound`).
   *
   * **A round outlives the socket that was watching it**, and a phone that
   * comes back to one has missed whatever was said while it was away: a
   * `delta` is the next few words, so the reply it joined had a hole in it
   * until the round ended. Sent in the same tick the listeners go on, ahead of
   * every frame of the round still to come, so a client draws the round as it
   * stands and the frames carry on from exactly there — nothing missed and
   * nothing twice.
   *
   * Narrowed as the frames are — `hub.ai`, and `automation.manage` for the
   * automations agent's — and to the member's own conversations besides
   * (`roundsSoFar`). Only ever called for a member's own socket: a key's
   * stream carries no conversation, so `subscribe` never reaches here for one.
   * **It must never cost the subscription**, so a runtime that cannot answer
   * sends nothing.
   */
  const sendRoundsSoFar = (): void => {
    if (memberId === null || !deps.access.canAs(memberId, 'hub.ai', null)) return;
    let rounds: ChatRoundSoFar[];
    try {
      rounds = [deps.assistantChat, deps.automationChat, deps.panelChat].flatMap((chat) => chat?.roundsSoFar(memberId!) ?? []);
    } catch {
      return;
    }
    const readsAutomations = deps.access.canAs(memberId, 'automation.manage', null);
    for (const round of rounds) {
      if (round.surface === 'automations' && !readsAutomations) continue;
      if (round.surface === 'panels' && !mayHearPanels()) continue;
      send({ type: 'chatRound', chatRound: round });
    }
  };

  /**
   * Whether this socket's reader may hear a stream: the permission in
   * `STREAM_PERMISSION`, asked of the member — through the key, when there is
   * one — at the moment of asking, like `activity.read`. Nobody before
   * `authorize`.
   */
  const mayRead = (stream: OptionalStream): boolean => {
    const permission = STREAM_PERMISSION[stream];
    if (permission === undefined) return true;
    if (memberId === null) return false;
    return deps.access.canAs(memberId, permission, key);
  };

  /**
   * What this socket may subscribe to — what `hello` lists, and what a
   * subscription is accepted for.
   *
   * **A stream its reader may not hear is unavailable**, never a subscription
   * that succeeds and then stays silent: the socket says so in `hello` and in
   * `unavailable`, and attaches nothing — the broker tap included, which is
   * the one that costs the hub. A role granted the permission later is
   * accepted on its next subscription, with no reconnect. A role that loses
   * it while subscribed is let go of the stream (`releaseRevoked`).
   *
   * **A key gets neither the broker nor the AI** whatever its member holds:
   * neither permission is something a key is ever given (`KEY_GRANTABLE`), and
   * this line keeps that true should the list ever grow.
   */
  const available = (stream: OptionalStream): boolean => {
    if (key !== null && (stream === 'mqtt' || stream === 'ai')) return false;
    if (!mayRead(stream)) return false;
    return stream === 'mqtt' ? deps.mqttObserver !== undefined : true;
  };

  const subscribe = (streams: OptionalStream[]): void => {
    const unavailable: string[] = [];
    const accepted: string[] = [];
    for (const stream of streams) {
      if (!available(stream)) {
        unavailable.push(stream);
        continue;
      }
      accepted.push(stream);
      if (subscribed.has(stream)) continue;
      subscribed.add(stream);
      if (stream === 'mqtt' && deps.mqttObserver) {
        deps.mqttObserver.attach();
        deps.events.on('mqttFrame', onMqttFrame);
        send({ type: 'mqttBacklog', frames: deps.mqttObserver.recent() });
      }
      if (stream === 'zigbee') deps.events.on('zigbeeEvent', onZigbeeEvent);
      if (stream === 'ai') deps.events.on('aiRun', onAiRun);
      if (stream === 'automations') {
        deps.events.on('automationRun', onAutomationRun);
        deps.events.on('automationStatus', onAutomationStatus);
        // A key's stream is the rules firing and nothing else: the two
        // conversations are what people in the home said, which no key reads
        // by REST either — so the listeners are never attached, rather than
        // attached and filtered.
        if (key === null) {
          deps.events.on('automationChat', onAutomationChat);
          deps.events.on('assistantChat', onAssistantChat);
          deps.events.on('panelChat', onPanelChat);
          deps.events.on('panelDraft', onPanelDraft);
          deps.events.on('chatTitle', onChatTitle);
          sendRoundsSoFar();
        }
      }
    }
    send({
      type: 'subscribed',
      streams: accepted,
      ...(unavailable.length > 0 ? { unavailable } : {}),
    });
  };

  /** Take one optional stream's listeners off, the broker tap with it. */
  const release = (stream: OptionalStream): void => {
    if (!subscribed.delete(stream)) return;
    if (stream === 'mqtt') {
      deps.events.off('mqttFrame', onMqttFrame);
      deps.mqttObserver?.detach();
    }
    if (stream === 'zigbee') deps.events.off('zigbeeEvent', onZigbeeEvent);
    if (stream === 'ai') deps.events.off('aiRun', onAiRun);
    if (stream === 'automations') {
      deps.events.off('automationRun', onAutomationRun);
      deps.events.off('automationStatus', onAutomationStatus);
      deps.events.off('automationChat', onAutomationChat);
      deps.events.off('assistantChat', onAssistantChat);
      deps.events.off('panelChat', onPanelChat);
      deps.events.off('panelDraft', onPanelDraft);
      deps.events.off('chatTitle', onChatTitle);
    }
  };

  const unsubscribe = (streams: OptionalStream[]): void => {
    for (const stream of streams) release(stream);
    send({ type: 'subscribed', streams: [...subscribed] });
  };

  /**
   * Let go of every stream this socket is subscribed to and its reader may no
   * longer hear — a role edit took `hub.mqtt` or `hub.ai` away, or moved the
   * member to a role without it.
   *
   * Dropping the frames alone was not enough: the listener stayed on and so
   * did the broker tap, a wildcard subscription and a buffer held open for a
   * socket that could never be sent a word of it, for as long as the window
   * stayed open. So the stream is taken off exactly as an `unsubscribe` takes
   * it off, and the client is told with the subscription's own frame, the
   * lost stream named in `unavailable` as a refused `subscribe` names it — a
   * stream that simply went quiet would read as a broker with nothing to say.
   * A grant after this is accepted on the next `subscribe`, the same as for a
   * socket that was refused in the first place.
   */
  const releaseRevoked = (): void => {
    const lost = [...subscribed].filter((stream) => !mayRead(stream));
    if (lost.length === 0) return;
    for (const stream of lost) release(stream);
    send({ type: 'subscribed', streams: [...subscribed], unavailable: lost });
  };

  const parseStreams = (value: unknown): OptionalStream[] => {
    if (!Array.isArray(value)) return [];
    return value.filter((entry): entry is OptionalStream =>
      OPTIONAL_STREAMS.includes(entry as OptionalStream),
    );
  };

  socket.on('message', (data: unknown) => {
    if (closed) return;
    const text =
      typeof data === 'string'
        ? data
        : Buffer.isBuffer(data)
          ? data.toString('utf8')
          : null;
    if (text === null || text.length > MAX_CLIENT_MESSAGE_BYTES) return;
    let parsed: { type?: string; streams?: unknown };
    try {
      parsed = JSON.parse(text) as { type?: string; streams?: unknown };
    } catch {
      return;
    }
    const streams = parseStreams(parsed.streams);
    if (streams.length === 0) return;
    if (parsed.type === 'subscribe') {
      // Held rather than dropped: a client that subscribes the moment it
      // connects is doing the sensible thing, and the token check is async.
      if (!authorized) pendingRequest = [...(pendingRequest ?? []), ...streams];
      else subscribe(streams);
      return;
    }
    if (parsed.type === 'unsubscribe') {
      if (!authorized) pendingRequest = (pendingRequest ?? []).filter((s) => !streams.includes(s));
      else unsubscribe(streams);
    }
  });

  /**
   * Hang up on this socket because its member is gone — or its key is.
   *
   * Listeners come off first: closing a WebSocket is not instant, and a frame
   * fired in the meantime must not reach somebody who has just been removed.
   * The same 4001 for a key as for a member, because it means the same thing
   * and every client already stops reconnecting on it: this credential will
   * not work again until a person does something.
   */
  const session: MemberSession = {
    revoke: () => revoke(key !== null ? 'key revoked' : 'membership ended'),
    rekey: (next) => {
      key = next;
    },
  };

  const revoke = (reason: string) => {
    detach();
    if (socket.readyState === socket.OPEN) {
      socket.close(UNAUTHORIZED_CLOSE_CODE, reason);
    }
  };

  const detach = () => {
    if (closed) return;
    closed = true;
    if (memberId !== null) {
      sessions.forget(memberId, session, key?.id);
      memberId = null;
    }
    deps.events.off('stateChanged', onState);
    deps.events.off('deviceUpserted', onUpserted);
    deps.events.off('panelsChanged', onUpserted);
    deps.events.off('homePanelsChanged', onHomePanels);
    deps.events.off('panelData', onPanelData);
    deps.events.off('deviceRemoved', onRemoved);
    deps.events.off('commandFailed', onCommandFailed);
    deps.events.off('structureChanged', onStructure);
    deps.events.off('portraitsChanged', onPortraits);
    deps.events.off('roomPicturesChanged', onRoomPictures);
    deps.events.off('photosChanged', onPhotos);
    deps.events.off('automationChanged', onAutomationChanged);
    deps.events.off('activity', onActivity);
    deps.events.off('accessChanged', onAccessChanged);
    deps.events.off('permitJoin', onPermitJoin);
    deps.events.off('commissioningProgress', onCommissioning);
    deps.events.off('radioChanged', onRadioChanged);
    deps.events.off('hubStatusChanged', onRadioChanged);
    // Leaving these attached would leak one listener per socket against the
    // bus's cap of 100, and hold the broker tap open for a closed window.
    if (subscribed.has('mqtt')) {
      deps.events.off('mqttFrame', onMqttFrame);
      deps.mqttObserver?.detach();
    }
    if (subscribed.has('zigbee')) deps.events.off('zigbeeEvent', onZigbeeEvent);
    if (subscribed.has('ai')) deps.events.off('aiRun', onAiRun);
    if (subscribed.has('automations')) {
      deps.events.off('automationRun', onAutomationRun);
      deps.events.off('automationStatus', onAutomationStatus);
      deps.events.off('automationChat', onAutomationChat);
      deps.events.off('assistantChat', onAssistantChat);
      deps.events.off('panelChat', onPanelChat);
      deps.events.off('panelDraft', onPanelDraft);
      deps.events.off('chatTitle', onChatTitle);
    }
    subscribed.clear();
  };
  socket.on('close', detach);

  return {
    authorize(id: string, through?: ApiKeyRecord | null) {
      // A socket that has already gone must not register: `detach` has run, so
      // nothing would ever take the entry back out again.
      if (authorized || closed) return;
      // Turned away if its member or its key was revoked while the handshake
      // was still running — `LATE_ADMISSION_MS` — with the same 4001 as any
      // other credential that is no good; and handed the newest record if the
      // key was edited in that gap.
      const admitted = sessions.admit(id, session, through ?? null);
      if (admitted === null) {
        held.length = 0;
        pendingRequest = null;
        revoke('unauthorized');
        return;
      }
      authorized = true;
      memberId = id;
      key = admitted.key;
      if (socket.readyState !== socket.OPEN) return;
      // Read at send time, not captured at attach: the name can change under a
      // socket that is already open, and the next client to connect must be
      // told the current one.
      socket.send(
        JSON.stringify({
          type: 'hello',
          hubId: deps.hubId,
          name: deps.home.name,
          apiVersion: 1,
          streams: OPTIONAL_STREAMS.filter(available),
          // What this client may do, in its first frame. An app that had to
          // wait for a REST answer would draw one paint of every control it is
          // about to lose — and a client that has never heard of the field
          // reads none, which is exactly how it behaved before.
          permissions: deps.access.permissionsAs(id, key),
          // Present only on a socket opened with a key, which is how software
          // learns it is holding one — `control` included, since working the
          // home is not a permission and so is never in the list above.
          ...(key !== null ? { apiKey: { id: key.id, name: key.name, control: key.control } } : {}),
        }),
      );
      // Behind `hello` rather than inside it: the roles list is the *home's*
      // and belongs in the frame that carries it, and this is the same frame a
      // later role edit will send, so a client wires one handler, not two.
      const frame = accessFrame();
      if (frame) socket.send(JSON.stringify(frame));
      // Rendered now, for this reader, through the same handlers — and so
      // through `send`'s key check — as anything that happens from here on.
      for (const replay of held.splice(0)) {
        if (closed) break;
        replay();
      }
      if (closed) return;
      const requested = pendingRequest;
      pendingRequest = null;
      if (requested && requested.length > 0) subscribe(requested);
    },
    close() {
      held.length = 0;
      pendingRequest = null;
      detach();
    },
  };
}
