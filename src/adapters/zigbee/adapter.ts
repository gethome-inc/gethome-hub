import { randomUUID } from 'node:crypto';
import mqtt from 'mqtt';
import type { AdapterBus, DeviceRecognition, PanelAdvice, ProtocolAdapter } from '../adapter.js';
import type { CapabilityKind, DeviceKind, EndpointState, HubCommand } from '../../schema/index.js';
import { mergeStatePatch, UnsupportedCommandError } from '../../schema/index.js';
import {
  exposesHash,
  mapExposes,
  type CustomFieldSpec,
  type Z2mDevice,
  type Z2mProfile,
} from './exposes-mapper.js';
import { buildSetPayload } from './commands.js';
import { parseWriteFailure } from './write-failures.js';
import type { Logger } from '../../logging.js';
import { brokerCredentials } from '../../mqtt-auth.js';

/**
 * Hook the AI mapper implements (src/ai/mapper.ts). When the static exposes
 * mapping leaves properties unmapped — at adoption or when a device starts
 * publishing parameters nobody declared — the adapter asks for an
 * AI-generated mapping; a returned mapping overlays the static rules for the
 * endpoints and properties it declares.
 */
export interface ZigbeeAiAssist {
  requestMapping(
    device: Z2mDevice,
    staticProfile: Z2mProfile,
    options?: {
      /** Recent state payloads, newest last, to ground the mapping. */
      samples?: Record<string, unknown>[];
      /** Drop any cached mapping and regenerate. */
      force?: boolean;
    },
  ): Promise<AppliedAiMapping | null>;
}

export interface AppliedAiMapping {
  /** Whether the agent produced this descriptor or somebody uploaded it. */
  source?: 'ai' | 'imported';
  /** What the run thought a panel would add to the device's page. */
  panel?: PanelAdvice;
  endpoints: Array<{
    endpointId: number;
    deviceKind: DeviceKind;
    capabilities: CapabilityKind[];
    primary: CapabilityKind;
    /** Generic controls the AI declared for this endpoint. */
    customFields?: CustomFieldSpec[];
  }>;
  /** Every payload property the mapping reads (typed rules + custom fields). */
  properties: Set<string>;
  /** Properties mapped onto *typed* capabilities (supersede static fields). */
  typedProperties: Set<string>;
  extractState(payload: Record<string, unknown>): Map<number, Partial<EndpointState>>;
  buildCommandPayload(endpointId: number, command: HubCommand): Record<string, unknown> | null;
}

interface TrackedDevice {
  ieee: string;
  friendlyName: string;
  profile: Z2mProfile;
  /** JSON of the exposes definition, to detect schema changes on re-sync. */
  fingerprint: string;
  aiMapping?: AppliedAiMapping;
  /** Rolling buffer of recent state payloads (newest last, max 3). */
  samples: Record<string, unknown>[];
  /** Unknown payload keys we already asked the AI mapper about. */
  aiAskedKeys: Set<string>;
  remapTimer?: NodeJS.Timeout | undefined;
}

/** A device arriving on, or leaving, the network — from `<base>/bridge/event`. */
export interface Z2mBridgeEvent {
  type?: string;
  data?: {
    friendly_name?: string;
    ieee_address?: string;
    status?: string;
  };
}

/**
 * Zigbee2MQTT's answer to a request, on `<base>/bridge/response/<request>`.
 * `transaction` is ours, echoed back — the topic is shared with every other
 * client asking the same thing, so it is the only way to tell answers apart.
 */
interface Z2mResponse {
  status?: string;
  error?: string;
  transaction?: string;
}

/** A device being taken off the network — see `ZigbeeAdapter.forgetting`. */
interface Forgetting {
  /** The promise `forget` handed back, settled once the bridge lets it go. */
  promise: Promise<void>;
  settle: () => void;
  /** Zigbee2MQTT is being asked right now. */
  asking: boolean;
  /** When the last ask finished, epoch ms — 0 before the first, and after the bridge comes back. */
  askedAt: number;
}

/**
 * How long Zigbee2MQTT gets to answer a removal. It asks the device to leave
 * first, and a device that does not answer is given up on only after the
 * coordinator's own ZDO timeout — around fifteen seconds — so a shorter wait
 * would be forcing devices that were still being asked.
 */
const REMOVE_ANSWER_MS = 30_000;

/** A forced removal is a database delete inside Zigbee2MQTT: a moment. */
const FORCED_REMOVE_ANSWER_MS = 10_000;

/**
 * Least time between two attempts at one removal. The bridge republishes its
 * device list whenever anything on the network changes, and each of those is
 * a prompt to try again; this keeps a removal Zigbee2MQTT keeps refusing from
 * becoming a request per republish.
 */
const REMOVE_RETRY_MS = 60_000;

/** The join-window fields of `<base>/bridge/info`. `permit_join_end` is epoch
 *  seconds (current Z2M); `permit_join_timeout` is seconds remaining (older). */
export interface Z2mBridgeInfo {
  permit_join?: boolean;
  permit_join_end?: number;
  permit_join_timeout?: number;
}

/** How one pass of `adoptDevice` should treat the device's stored mapping. */
interface AdoptOptions {
  /** First sight: write an activity row and ask the device for a snapshot. */
  announce?: boolean;
  /** Throw the stored mapping away and ask the agent again. */
  regenerate?: boolean;
  /** Consult the library even for a device the static mapper placed fully. */
  consultMapping?: boolean;
  /**
   * Drop the AI overlay this device is carrying, and ask for nothing.
   *
   * The delete side of the library. Two things have to be suppressed at once,
   * and missing either makes a forget do nothing: `adoptDevice` deliberately
   * carries a previous mapping over (so a regeneration never leaves a device
   * less usable while a run is in flight), and `needsHelp` is true for any
   * device with an uncovered property — which is most devices an AI mapping
   * was ever made for. So a plain re-adopt after a delete would keep the
   * deleted overlay *and* immediately pay for a replacement.
   */
  forgetMapping?: boolean;
}

export interface ZigbeeAdapterOptions {
  mqttUrl: string;
  /**
   * Broker credentials, when the broker asks for them. Empty on a hub
   * installed before `install.sh` started minting them — the drop-in it
   * writes then still says `allow_anonymous true`, so an anonymous connect is
   * the correct behaviour rather than a fallback.
   */
  username?: string;
  password?: string;
  baseTopic: string;
  log: Logger;
  aiAssist?: ZigbeeAiAssist;
  /** Debounce before a parameter-triggered AI remap (test seam). */
  parameterRemapDelayMs?: number;
  /**
   * Zigbee2MQTT's own account of devices joining and being interviewed. The
   * adapter relays it rather than acting on it: `bridge/devices` is still what
   * adopts a device, and it only lists devices whose interview finished — so
   * without this the whole of pairing, which is the minute a user is actually
   * watching, produced no output at all.
   */
  onBridgeEvent?(event: Z2mBridgeEvent): void;
  /** The bridge's own status, read for the live permit-join window. */
  onBridgeInfo?(info: Z2mBridgeInfo): void;
}

const SAMPLE_BUFFER_SIZE = 3;

/** How many unclaimed `<name>/availability` readings to hold — see below. */
const MAX_PENDING_AVAILABILITY = 200;

/**
 * Zigbee support via Zigbee2MQTT: consumes the retained
 * `<base>/bridge/devices` registry (definitions + exposes), maps devices into
 * the canonical schema (multi-endpoint aware), relays state topics, and
 * publishes `/set` commands. Payload keys that neither the static profile nor
 * the AI mapping understands trigger a one-time, sample-grounded AI remap.
 */
export class ZigbeeAdapter implements ProtocolAdapter {
  readonly id = 'zigbee' as const;

  private client: mqtt.MqttClient | null = null;
  private bus: AdapterBus | null = null;
  private readonly byIeee = new Map<string, TrackedDevice>();
  private readonly byFriendlyName = new Map<string, TrackedDevice>();
  /**
   * Availability that arrived before the device it is about.
   *
   * The broker replays every retained message the instant we subscribe, and
   * `<name>/availability` is retained — so a device's real reachability and
   * the `bridge/devices` registry that first *names* that device land in the
   * same burst, in whatever order the broker feels like. `bridge/devices` is
   * handled with `void syncDevices(...)`, so the registry is still at its
   * first `await` when the availability messages behind it are dispatched:
   * `byFriendlyName` is empty, the lookup misses, and Zigbee2MQTT's own word
   * on which devices are reachable is dropped on the floor on every single
   * start. What the hub had left was `bridge/state` — "the radio is up" —
   * which marks *everything* online, so a device that was genuinely away came
   * back up healthy and stayed that way until Z2M happened to publish a
   * change. For a device that is simply gone there is no change to publish:
   * the retained message was the whole statement, and it had been thrown
   * away.
   *
   * So an unrecognised name is parked rather than dropped, and `adoptDevice`
   * drains it the moment that name is registered. Bounded, because this is a
   * map fed by whatever is on the broker's `zigbee2mqtt/` tree rather than by
   * anything this hub knows: one entry per name, and past the cap the oldest
   * goes, since a name still unclaimed after that many others is not about to
   * be adopted.
   */
  private readonly pendingAvailability = new Map<string, boolean>();
  /**
   * Devices taken out of the home that Zigbee2MQTT still has, by IEEE.
   *
   * The hub's row goes at once and the bridge's entry may take a while — the
   * device has to be asked, and when it cannot answer it is removed by force,
   * a request later — or wait for a bridge that is not running. Until the
   * bridge's own list stops naming the device it is not adopted again, from
   * that list or from a mapping run that was already under way, and every
   * report about it falls through the lookups like a stranger's.
   */
  private readonly forgetting = new Map<string, Forgetting>();
  /** Requests to Zigbee2MQTT waiting for their answer, by `transaction`. */
  private readonly answers = new Map<string, (answer: Z2mResponse | null) => void>();
  /**
   * Every IEEE on the bridge's last device list, interviewed or not — what
   * Zigbee2MQTT actually holds. Null until a list has arrived.
   */
  private bridgeList: Set<string> | null = null;
  private readonly base: string;
  private bridgeOnline = false;

  constructor(private readonly options: ZigbeeAdapterOptions) {
    this.base = options.baseTopic.replace(/\/+$/, '');
  }

  /**
   * Whether Zigbee2MQTT is actually there, as opposed to the broker being up.
   * The two differ for most of a hub's life: Z2M only runs when a coordinator
   * is plugged in, so "no Zigbee" is the normal state, not a fault, and the
   * apps need to be able to tell that from a broken one.
   */
  get connected(): boolean {
    return this.bridgeOnline;
  }

  async start(bus: AdapterBus): Promise<void> {
    this.bus = bus;
    const client = await mqtt.connectAsync(this.options.mqttUrl, {
      clientId: `gethome-hub-zigbee-${Math.random().toString(16).slice(2, 8)}`,
      reconnectPeriod: 2000,
      ...brokerCredentials(this.options),
    });
    this.client = client;
    client.on('message', (topic, payload) => {
      try {
        this.handleMessage(topic, payload.toString('utf8'));
      } catch (error) {
        this.options.log.warn({ err: error, topic }, 'Failed to handle Zigbee2MQTT message');
      }
    });
    await client.subscribeAsync([`${this.base}/#`]);
    this.options.log.info(`Zigbee adapter subscribed to ${this.base}/#`);
  }

  async stop(): Promise<void> {
    for (const device of this.byIeee.values()) {
      if (device.remapTimer) clearTimeout(device.remapTimer);
    }
    // Nothing will answer now. `forgetting` stays: the bridge still has those
    // devices, and a start in this process asks again from its first list.
    for (const answer of [...this.answers.values()]) answer(null);
    await this.client?.endAsync();
    this.client = null;
    this.bridgeOnline = false;
    this.bridgeList = null;
  }

  async execute(externalId: string, endpointId: number, command: HubCommand): Promise<void> {
    const device = this.byIeee.get(externalId);
    if (!device) throw new Error(`Unknown Zigbee device ${externalId}`);

    let payload: Record<string, unknown> | null = null;
    if (device.aiMapping) {
      payload = device.aiMapping.buildCommandPayload(endpointId, command);
    }
    if (!payload) {
      const endpoint = device.profile.endpoints.find((candidate) => candidate.endpointId === endpointId);
      if (!endpoint) throw new UnsupportedCommandError(command.type, `no endpoint ${endpointId}`);
      payload = buildSetPayload(command, endpoint.features);
    }
    await this.publish(`${this.base}/${device.friendlyName}/set`, JSON.stringify(payload));
  }

  /**
   * Take a device off the Zigbee network.
   *
   * First the way Zigbee2MQTT's own frontend does it — the device is asked to
   * leave, which also leaves it ready to pair again — and, when it cannot be
   * told (switched off, out of range, asleep, broken), by force: out of
   * Zigbee2MQTT's database without its say. This used to ask plainly and
   * stop there, and Zigbee2MQTT keeps a device that did not answer — so its
   * retained device list handed that device back on the next hub start, as a
   * new one with its default name and no room. A device that cannot answer is
   * exactly the kind somebody removes.
   *
   * Resolves once the bridge's own list no longer has the device, which is the
   * one answer that cannot be wrong. Until then the removal is asked again
   * whenever the bridge comes back or republishes its list, because
   * Zigbee2MQTT may be stopped — a board running Matter instead — or
   * restarting. Its address is what is sent, rather than its friendly name,
   * which can change between the two requests.
   */
  forget(externalId: string): Promise<void> {
    // Before anything is awaited — see `ProtocolAdapter.forget`.
    const tracked = this.byIeee.get(externalId);
    if (tracked) {
      if (tracked.remapTimer) clearTimeout(tracked.remapTimer);
      this.byIeee.delete(externalId);
      this.byFriendlyName.delete(tracked.friendlyName);
    }
    this.rawDefinitions.delete(externalId);
    const existing = this.forgetting.get(externalId);
    if (existing) return existing.promise;
    let settle = (): void => {};
    const promise = new Promise<void>((resolve) => {
      settle = resolve;
    });
    this.forgetting.set(externalId, { promise, settle, asking: false, askedAt: 0 });
    if (this.bridgeList !== null && !this.bridgeList.has(externalId)) {
      // Already off the bridge's list: there is nothing to ask it.
      this.letGo(externalId);
    } else {
      void this.askToRemove(externalId);
    }
    return promise;
  }

  /** Open (or close, with 0) the network for joining, in seconds. */
  async permitJoin(seconds: number): Promise<void> {
    await this.publish(
      `${this.base}/bridge/request/permit_join`,
      JSON.stringify({ time: Math.max(0, Math.min(254, seconds)) }),
    );
  }

  /**
   * Re-run mapping (invalidating any cached AI descriptor) for one device.
   *
   * **It starts the run and answers, rather than awaiting it**, because an
   * agent run is minutes and an HTTP request is not. This used to await
   * `adoptDevice`, so `POST /devices/:id/remap` held its connection open for
   * the whole run — against a watchdog of ten minutes and a Studio client
   * whose timeout is ten seconds. The button therefore reported a failure on
   * every run that actually did any work, while the hub carried on happily,
   * and the only run it appeared to succeed on was one that failed instantly.
   * The runtime path beside it (`scheduleParameterRemap`) has always been
   * fire-and-forget; this is the same shape, and the same shape as
   * `PUT /settings/radio` — the request is recorded, and what happened is read
   * back from the `ai` stream and the run log.
   *
   * `false` means the radio has no published schema for this device *now* —
   * a device row can outlive its `bridge/devices` entry — which is a different
   * answer from a run that failed, and the only one that can be given
   * synchronously.
   */
  remap(externalId: string): boolean {
    const raw = this.rawDefinitions.get(externalId);
    if (!raw) return false;
    void this.adoptDevice(raw, { regenerate: true }).catch((error) => {
      this.options.log.warn({ err: error }, `Remap failed for ${raw.friendly_name}`);
    });
    return true;
  }

  /** The bridge entries of every tracked device whose published schema hashes
   *  to `hash` — that is, every device one library entry governs. */
  devicesOfModel(hash: string): Z2mDevice[] {
    return [...this.rawDefinitions.values()].filter((device) => exposesHash(device) === hash);
  }

  /**
   * Re-adopt every device of one model after its stored mapping changed.
   *
   * Distinct from `remap`, which *regenerates* — this applies what is already
   * in the library, which is what an import or a repair has just written.
   * Consulting the mapping is forced because a device the static mapper placed
   * completely would otherwise never ask for it, and somebody who uploaded a
   * mapping for that device plainly wants it used.
   */
  async applyStoredMapping(hash: string): Promise<string[]> {
    const applied: string[] = [];
    for (const device of this.devicesOfModel(hash)) {
      await this.adoptDevice(device, { consultMapping: true });
      applied.push(device.ieee_address);
    }
    return applied;
  }

  /**
   * Re-adopt every device of one model after its stored mapping was *deleted*.
   *
   * The other half of `applyStoredMapping`, and it cannot be the same call.
   * `consultMapping: true` is right when there is something in the library to
   * consult; run it against a hash that was just deleted and the cache lookup
   * misses, so the mapper starts a **fresh paid run** — awaited, minutes long,
   * inside an HTTP request whose client gives up after ten seconds. That is
   * what "Studio couldn't remove that schema. The request timed out." was, and
   * the timeout was the least of it: pressing *Forget* bought a replacement
   * for the mapping you were forgetting, which is the opposite of what the
   * button says and costs real money to find out.
   *
   * So this asks for nothing. The device falls back to its static mapping,
   * which is the whole point of the three layers, and the next genuine
   * trigger — a restart, a parameter nothing can place, or the owner pressing
   * "Work it out again" — is what asks the agent. Deleting a bad import
   * without a credential works for the same reason.
   */
  async forgetStoredMapping(hash: string): Promise<string[]> {
    const forgotten: string[] = [];
    for (const device of this.devicesOfModel(hash)) {
      await this.adoptDevice(device, { forgetMapping: true });
      forgotten.push(device.ieee_address);
    }
    return forgotten;
  }

  // ── Internals ───────────────────────────────────────────────────────────

  /** Keep raw bridge entries so remap can re-run the full pipeline. */
  private readonly rawDefinitions = new Map<string, Z2mDevice>();

  private handleMessage(topic: string, payload: string): void {
    if (!topic.startsWith(`${this.base}/`)) return;
    const suffix = topic.slice(this.base.length + 1);

    if (suffix === 'bridge/devices') {
      const devices = JSON.parse(payload) as Z2mDevice[];
      void this.syncDevices(devices);
      return;
    }
    if (suffix === 'bridge/state') {
      const state = payload.startsWith('{') ? (JSON.parse(payload) as { state?: string }).state : payload;
      const online = state === 'online';
      // Zigbee2MQTT going away takes every device on the radio with it, and
      // nothing else was ever going to say so: per-device availability arrives
      // *through* the bridge, so a bridge that is gone reports no absences at
      // all and the whole network kept reading healthy — the broker is still
      // up, the hub is still up, and no command works. Both directions matter,
      // because Z2M ships with availability tracking off, so if a hub only ever
      // marked devices down they would never come back up. This is a statement
      // about the radio; the per-device reports correct it from there.
      if (online !== this.bridgeOnline) {
        this.bridgeOnline = online;
        this.bus?.radioReachabilityChanged('zigbee', online);
        // A bridge that has just come back is the moment a removal it never
        // heard can be heard — straight away, whatever the last try was.
        if (online) {
          for (const [ieee, request] of this.forgetting) {
            request.askedAt = 0;
            void this.askToRemove(ieee);
          }
        }
      }
      this.options.log.info(`Zigbee2MQTT is ${state}.`);
      return;
    }
    // Answers to what this adapter asked the bridge for — the only requests it
    // makes with a `transaction` are removals.
    if (suffix.startsWith('bridge/response/')) {
      if (!payload.startsWith('{')) return;
      const answer = JSON.parse(payload) as Z2mResponse;
      if (typeof answer.transaction === 'string') this.answers.get(answer.transaction)?.(answer);
      return;
    }
    // Two bridge topics are relayed rather than dropped. `bridge/event` is the
    // only account of a device joining *before* its interview finishes, which
    // is the whole of what the user is watching while they pair something; and
    // `bridge/info` is the coordinator's own word on whether the network is
    // open, which beats any timer the hub keeps for itself.
    if (suffix === 'bridge/event') {
      if (this.options.onBridgeEvent && payload.startsWith('{')) {
        this.options.onBridgeEvent(JSON.parse(payload) as Z2mBridgeEvent);
      }
      return;
    }
    if (suffix === 'bridge/info') {
      if (this.options.onBridgeInfo && payload.startsWith('{')) {
        this.options.onBridgeInfo(JSON.parse(payload) as Z2mBridgeInfo);
      }
      return;
    }
    // A third bridge topic, and the narrowest read of one yet: `bridge/logging`
    // is the *only* place a `set` that didn't land is written down. Publishing
    // to `<name>/set` resolves when the broker takes the message, so without
    // this the hub answers 200 for a write a sleeping sensor will not see for
    // an hour, and the apps have nothing to distinguish that from a refusal.
    // Everything that isn't a failed `set` is dropped by the parser.
    if (suffix === 'bridge/logging') {
      this.handleBridgeLog(payload);
      return;
    }
    if (suffix.startsWith('bridge/')) return;

    if (suffix.endsWith('/availability')) {
      const friendlyName = suffix.slice(0, -'/availability'.length);
      const state = payload.startsWith('{') ? (JSON.parse(payload) as { state?: string }).state : payload;
      const reachable = state === 'online';
      const device = this.byFriendlyName.get(friendlyName);
      if (!device) {
        // Not a device we know *yet* — see `pendingAvailability`.
        if (this.pendingAvailability.size >= MAX_PENDING_AVAILABILITY) {
          const oldest = this.pendingAvailability.keys().next();
          if (!oldest.done) this.pendingAvailability.delete(oldest.value);
        }
        this.pendingAvailability.set(friendlyName, reachable);
        return;
      }
      this.bus?.reachabilityChanged('zigbee', device.ieee, reachable);
      return;
    }

    // Plain `<base>/<friendly_name>` topics carry state payloads.
    const device = this.byFriendlyName.get(suffix);
    if (!device || !payload.startsWith('{')) return;
    const parsed = JSON.parse(payload) as Record<string, unknown>;

    device.samples.push(parsed);
    if (device.samples.length > SAMPLE_BUFFER_SIZE) device.samples.shift();

    // Static rules first, then the AI mapping overlays the endpoints and
    // properties it declares (it wins on conflicts).
    const patches = device.profile.extractState(parsed);
    if (device.aiMapping) {
      for (const [endpointId, aiPatch] of device.aiMapping.extractState(parsed)) {
        if (Object.keys(aiPatch).length === 0) continue;
        const existing = patches.get(endpointId);
        // `mergeStatePatch`, not a local merge: the overlay must *add* to what
        // the static rules read and never replace it, and the only shape in
        // `EndpointState` that is two levels deep — `custom.values` — is
        // precisely the one an overlay touches. A one-level merge silenced
        // every static generic field the moment a mapping declared one of its
        // own. See `schema/state.ts`.
        patches.set(endpointId, existing ? mergeStatePatch(existing, aiPatch) : aiPatch);
      }
    }
    for (const [endpointId, patch] of patches) {
      if (Object.keys(patch).length > 0) {
        this.bus?.stateChanged('zigbee', device.ieee, endpointId, patch);
      }
    }

    this.detectUnknownParameters(device, parsed);
  }

  /**
   * A payload key nobody declared (not in the exposes, not AI-mapped) is a
   * new parameter — the "we can't interpret this yet" case. Ask the AI
   * mapper once per key, debounced so a burst of reports produces one
   * request grounded in fresh samples.
   */
  private detectUnknownParameters(device: TrackedDevice, payload: Record<string, unknown>): void {
    if (!this.options.aiAssist) return;
    const newKeys = Object.keys(payload).filter(
      (key) =>
        !device.profile.knownProperties.has(key) &&
        !(device.aiMapping?.properties.has(key) ?? false) &&
        !device.aiAskedKeys.has(key),
    );
    if (newKeys.length === 0) return;
    for (const key of newKeys) device.aiAskedKeys.add(key);
    this.options.log.info(
      `${device.friendlyName} published unknown parameter(s) ${newKeys.join(', ')} — scheduling an AI remap.`,
    );
    if (device.remapTimer) return;
    const timer = setTimeout(() => {
      device.remapTimer = undefined;
      const raw = this.rawDefinitions.get(device.ieee);
      if (!raw) return;
      // **Consulted, never forced.** This used to `regenerate`, which drops
      // the stored mapping and pays for a fresh run — so a model that had
      // already been recognised was re-recognised every time one more
      // property turned up, and `aiAskedKeys` is in-memory, so every hub
      // restart started the whole sequence again. Observed on one plug: four
      // runs in an hour, each costing real money, each producing a mapping
      // that covered whichever properties happened to be in that run's
      // samples. Consulting means a model this hub already knows costs
      // nothing to meet again — and *upgrading* one is what the owner's
      // "Work it out again" is for, which is the only thing that should
      // spend money without being asked to.
      void this.adoptDevice(raw, { consultMapping: true }).catch((error) => {
        this.options.log.warn({ err: error }, `Parameter remap failed for ${device.friendlyName}`);
      });
    }, this.options.parameterRemapDelayMs ?? 5000);
    timer.unref?.();
    device.remapTimer = timer;
  }

  private async syncDevices(devices: Z2mDevice[]): Promise<void> {
    // Everything the bridge holds, interviewed or not, and before the first
    // `await`: Zigbee2MQTT publishes this list just ahead of answering a
    // removal, and the device being gone from it is what `forget` waits for.
    this.bridgeList = new Set(devices.map((device) => device.ieee_address));
    for (const ieee of [...this.forgetting.keys()]) {
      if (this.bridgeList.has(ieee)) void this.askToRemove(ieee);
      else this.letGo(ieee);
    }
    const seen = new Set<string>();
    for (const device of devices) {
      if (device.type === 'Coordinator' || device.disabled) continue;
      if (!interviewFinished(device)) continue;
      // Taken out of the home, and still on the bridge's list.
      if (this.forgetting.has(device.ieee_address)) continue;
      seen.add(device.ieee_address);
      this.rawDefinitions.set(device.ieee_address, device);
      const known = this.byIeee.get(device.ieee_address);
      const fingerprint = JSON.stringify(device.definition?.exposes ?? []);
      if (!known || known.friendlyName !== device.friendly_name || known.fingerprint !== fingerprint) {
        await this.adoptDevice(device, { announce: !known });
      }
    }
    // Devices no longer in the bridge registry were removed from the network.
    for (const [ieee, tracked] of this.byIeee) {
      if (!seen.has(ieee)) {
        if (tracked.remapTimer) clearTimeout(tracked.remapTimer);
        this.byIeee.delete(ieee);
        this.byFriendlyName.delete(tracked.friendlyName);
        this.rawDefinitions.delete(ieee);
        this.bus?.deviceRemoved('zigbee', ieee);
      }
    }
  }

  private async adoptDevice(device: Z2mDevice, options: AdoptOptions = {}): Promise<void> {
    if (this.forgetting.has(device.ieee_address)) return;
    const { announce = false, regenerate = false, consultMapping = false, forgetMapping = false } = options;
    const raw = this.rawDefinitions.get(device.ieee_address) ?? device;
    const profile = mapExposes(raw);
    const previous = this.byIeee.get(raw.ieee_address);
    const tracked: TrackedDevice = {
      ieee: raw.ieee_address,
      friendlyName: raw.friendly_name,
      profile,
      fingerprint: JSON.stringify(raw.definition?.exposes ?? []),
      samples: previous?.samples ?? [],
      aiAskedKeys: previous?.aiAskedKeys ?? new Set(),
    };
    if (previous?.remapTimer) clearTimeout(previous.remapTimer);
    // Whatever this device was already understood as, kept while a new run
    // is under way: a regeneration must not leave it less usable than it was
    // for the minutes the agent takes.
    if (previous?.aiMapping && !forgetMapping) tracked.aiMapping = previous.aiMapping;

    // **Registered before the agent is asked, never after.** These two maps
    // are how `handleMessage` finds a device, and a run takes tens of seconds
    // — so while one was in flight every state report and every
    // `<name>/availability` message for this device was looked up, missed,
    // and dropped on the floor. On the first adoption after a restart there
    // is no previous entry at all, which is exactly when Zigbee2MQTT
    // republishes its retained availability: the hub threw away the one
    // message that said the device was back, and the row kept the `offline`
    // it had been read out of SQLite with — a device stuck offline until it
    // next changed state, on a hub whose radio was working perfectly.
    if (previous) this.byFriendlyName.delete(previous.friendlyName);
    this.byIeee.set(raw.ieee_address, tracked);
    this.byFriendlyName.set(raw.friendly_name, tracked);

    // Whatever the radio said about this device before we knew its name.
    const parked = this.pendingAvailability.get(raw.friendly_name);
    if (parked !== undefined) {
      this.pendingAvailability.delete(raw.friendly_name);
      this.bus?.reachabilityChanged('zigbee', raw.ieee_address, parked);
    }

    // Ask the AI mapper when a property has NO representation at all
    // (uncovered — composites, or a device Z2M barely supports), when nothing
    // mapped, or on an explicit remap. Properties that got a generic custom
    // field are already controllable, so they don't auto-trigger the AI; a
    // remap can still upgrade them to typed capabilities.
    const staticallyEmpty = profile.endpoints.every((endpoint) => endpoint.capabilities.length === 0);
    const needsHelp =
      !forgetMapping &&
      (regenerate ||
        consultMapping ||
        raw.supported === false ||
        staticallyEmpty ||
        profile.uncovered.length > 0);
    if (needsHelp && this.options.aiAssist) {
      try {
        const mapping = await this.options.aiAssist.requestMapping(raw, profile, {
          samples: tracked.samples,
          ...(regenerate ? { force: true } : {}),
        });
        if (mapping) tracked.aiMapping = mapping;
      } catch (error) {
        this.options.log.warn({ err: error }, `AI mapping failed for ${raw.friendly_name}`);
      }
    }

    // Removed while the agent was working on it: `forget` has already taken
    // it out of the two maps, and announcing it now would bring it back.
    if (this.forgetting.has(raw.ieee_address)) return;

    this.bus?.deviceUpserted({
      adapter: 'zigbee',
      externalId: raw.ieee_address,
      ...(raw.definition?.vendor ? { vendor: raw.definition.vendor } : {}),
      ...(raw.definition?.model ? { model: raw.definition.model } : {}),
      suggestedName: suggestedNameFor(raw),
      endpoints: mergedEndpoints(tracked),
      needsReview: needsReview(tracked),
      recognition: recognitionOf(tracked, exposesHash(raw)),
    });

    // Seed the button inventory so the apps can render remotes before (and
    // regardless of) the first press.
    for (const endpoint of profile.endpoints) {
      if (endpoint.buttons && endpoint.buttons.length > 0) {
        this.bus?.stateChanged('zigbee', raw.ieee_address, endpoint.endpointId, {
          event: { buttons: endpoint.buttons },
        });
      }
    }

    // Seed the custom-field inventory: the static fields (minus any the AI
    // superseded with typed mappings or its own fields) plus the AI's fields.
    for (const [endpointId, fields] of mergedCustomFields(tracked)) {
      this.bus?.stateChanged('zigbee', raw.ieee_address, endpointId, {
        custom: { fields },
      });
    }

    if (announce) {
      // No activity row here. A join is already written — once, ever — by the
      // registry as `device.added`, which is keyed on the *database*; this
      // adapter's `byIeee` map is rebuilt from nothing on every process start,
      // so `announce` is true for every paired device after a restart. That
      // put "0x54ef44100047c1bf joined over Zigbee" in the feed each time the
      // hub came back, dated now, beside a `device.added` from months ago —
      // the same "start-up is not history" mistake as a reachability sweep,
      // and a duplicate of a better sentence even when it was right.
      // The live pairing timeline is unaffected: it rides the `zigbeeEvent`
      // stream, which is what Studio's pairing card watches.

      // Ask the device for a fresh snapshot of its readable controls.
      const get: Record<string, string> = {};
      for (const endpoint of profile.endpoints) {
        if (endpoint.features.hasOnOff && endpoint.features.stateProperty) {
          get[endpoint.features.stateProperty] = '';
        }
        if (endpoint.features.hasPosition && endpoint.features.positionProperty) {
          get[endpoint.features.positionProperty] = '';
        }
      }
      if (Object.keys(get).length > 0) {
        await this.publish(`${this.base}/${raw.friendly_name}/get`, JSON.stringify(get)).catch(() => {});
      }
    }
  }

  /**
   * One `bridge/logging` line, kept only if it reports a `set` that failed on
   * a device this adapter knows.
   *
   * Three things are dropped without a word, and each is deliberate. A line
   * the parser doesn't recognise — nearly all of them — because a wrong
   * diagnosis is worse than the silence the caller already has (the
   * `diagnosis.ts` rule). A `superseded` write, because that is a *newer*
   * write to the same property taking its place and the value is still on its
   * way; a person tapping − four times would otherwise watch four errors
   * arrive for one correct outcome. And a name that maps to no device we
   * track, which is the coordinator or a device mid-interview.
   */
  private handleBridgeLog(payload: string): void {
    if (!payload.startsWith('{')) return;
    const entry = JSON.parse(payload) as { level?: string; message?: string };
    if (entry.level !== 'error' || typeof entry.message !== 'string') return;

    const failure = parseWriteFailure(entry.message);
    if (!failure || failure.kind === 'superseded') return;

    const device = this.byFriendlyName.get(failure.name);
    if (!device) return;

    this.bus?.commandFailed('zigbee', device.ieee, {
      property: failure.property,
      kind: failure.kind,
      detail: failure.detail,
    });
  }

  private async publish(topic: string, payload: string): Promise<void> {
    if (!this.client) throw new Error('Zigbee adapter is not connected');
    await this.client.publishAsync(topic, payload);
  }

  /** The bridge has let a device go: settle its `forget`, and stop guarding it. */
  private letGo(ieee: string): void {
    const request = this.forgetting.get(ieee);
    if (!request) return;
    this.forgetting.delete(ieee);
    request.settle();
  }

  /**
   * Ask Zigbee2MQTT to remove a device being forgotten — plainly, then by
   * force if the device could not be told. Nothing while it is already being
   * asked, while the bridge is not up to hear it, or within `REMOVE_RETRY_MS`
   * of the last try. The answer that matters is not this one: an `ok` comes
   * after the bridge has published its list without the device, and that
   * list is what settles `forget` (`syncDevices`).
   */
  private async askToRemove(ieee: string): Promise<void> {
    const request = this.forgetting.get(ieee);
    if (!request || request.asking || !this.bridgeOnline || !this.client) return;
    if (request.askedAt > 0 && Date.now() - request.askedAt < REMOVE_RETRY_MS) return;
    request.asking = true;
    try {
      const plain = await this.request('device/remove', { id: ieee }, REMOVE_ANSWER_MS);
      if (plain?.status === 'ok' || !this.forgetting.has(ieee)) return;
      this.options.log.info(
        `${ieee} could not be asked to leave the Zigbee network (${plain?.error ?? 'no answer'}) — removing it from Zigbee2MQTT by force.`,
      );
      const forced = await this.request('device/remove', { id: ieee, force: true }, FORCED_REMOVE_ANSWER_MS);
      if (forced?.status !== 'ok' && this.forgetting.has(ieee)) {
        this.options.log.warn(
          `Zigbee2MQTT did not remove ${ieee} (${forced?.error ?? 'no answer'}); it will be asked again.`,
        );
      }
    } finally {
      request.asking = false;
      request.askedAt = Date.now();
    }
  }

  /**
   * One request to Zigbee2MQTT's bridge API, and its answer — or null when
   * nothing answered in time, because the bridge stopped or never heard it.
   */
  private request(name: string, body: Record<string, unknown>, timeoutMs: number): Promise<Z2mResponse | null> {
    const transaction = `gethome-${randomUUID()}`;
    return new Promise((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const settle = (answer: Z2mResponse | null): void => {
        clearTimeout(timer);
        this.answers.delete(transaction);
        resolve(answer);
      };
      timer = setTimeout(() => settle(null), timeoutMs);
      timer.unref?.();
      this.answers.set(transaction, settle);
      this.publish(`${this.base}/bridge/request/${name}`, JSON.stringify({ ...body, transaction })).catch(
        (error: unknown) => {
          this.options.log.warn({ err: error }, `Could not send Zigbee2MQTT a ${name} request.`);
          settle(null);
        },
      );
    });
  }
}

/**
 * The endpoints announced to the registry: static endpoints with the AI
 * mapping's endpoints overlaid — the AI's kind/primary win where both exist,
 * capabilities are the union, and AI-only endpoints are appended.
 */
function mergedEndpoints(tracked: TrackedDevice): Array<{
  endpointId: number;
  deviceKind: DeviceKind;
  capabilities: CapabilityKind[];
  primary: CapabilityKind;
}> {
  const merged = new Map<
    number,
    { endpointId: number; deviceKind: DeviceKind; capabilities: CapabilityKind[]; primary: CapabilityKind }
  >();
  for (const endpoint of tracked.profile.endpoints) {
    merged.set(endpoint.endpointId, {
      endpointId: endpoint.endpointId,
      deviceKind: endpoint.kind,
      capabilities: [...endpoint.capabilities],
      primary: endpoint.primary,
    });
  }
  for (const endpoint of tracked.aiMapping?.endpoints ?? []) {
    const existing = merged.get(endpoint.endpointId);
    if (!existing) {
      merged.set(endpoint.endpointId, {
        endpointId: endpoint.endpointId,
        deviceKind: endpoint.deviceKind,
        capabilities: [...endpoint.capabilities],
        primary: endpoint.primary,
      });
      continue;
    }
    existing.deviceKind = endpoint.deviceKind;
    for (const capability of endpoint.capabilities) {
      if (!existing.capabilities.includes(capability)) existing.capabilities.push(capability);
    }
    // **The AI may add capabilities; it may not demote the primary one.**
    // `primary` is the single field every app draws the tile from — a switch,
    // a dimmer, a reading — and `custom` is layer 2's generic catch-all, which
    // renders as no control at all. So a mapping that named `custom` as
    // primary turned a working plug into a dead grey tile in the phone app,
    // while the hub went on reporting it perfectly online: the switch was
    // still in `capabilities`, and nothing but `primary` had moved. That is
    // what "it worked until the AI mapped it" looked like from the sofa.
    // Two guards, and the second is not paranoia either: a primary the device
    // does not have is a tile bound to a capability with no state behind it.
    const hasTyped = existing.capabilities.some((capability) => capability !== 'custom');
    const demotes = endpoint.primary === 'custom' && hasTyped;
    if (!demotes && existing.capabilities.includes(endpoint.primary)) {
      existing.primary = endpoint.primary;
    }
  }
  return [...merged.values()]
    .sort((a, b) => a.endpointId - b.endpointId)
    .filter((endpoint) => endpoint.capabilities.length > 0);
}

/**
 * The custom-field inventories to seed, per endpoint: static fields whose
 * property the AI didn't claim (typed mapping or its own field wins), plus
 * the AI's declared fields.
 */
function mergedCustomFields(tracked: TrackedDevice): Map<number, CustomFieldSpec[]> {
  const result = new Map<number, CustomFieldSpec[]>();
  const aiClaimed = new Set<string>();
  for (const endpoint of tracked.aiMapping?.endpoints ?? []) {
    for (const field of endpoint.customFields ?? []) aiClaimed.add(field.id);
  }
  for (const property of tracked.aiMapping?.typedProperties ?? []) aiClaimed.add(property);

  for (const endpoint of tracked.profile.endpoints) {
    const statics = (endpoint.customFields ?? []).filter((field) => !aiClaimed.has(field.id));
    if (statics.length > 0) result.set(endpoint.endpointId, statics);
  }
  for (const endpoint of tracked.aiMapping?.endpoints ?? []) {
    if (!endpoint.customFields || endpoint.customFields.length === 0) continue;
    const existing = result.get(endpoint.endpointId) ?? [];
    result.set(endpoint.endpointId, [...existing, ...endpoint.customFields].slice(0, 32));
  }
  return result;
}

/**
 * Whether Zigbee2MQTT has finished interviewing a device, across both of the
 * fields it has used to say so.
 *
 * Zigbee2MQTT 2.x replaced the boolean `interview_completed` with the
 * four-valued `interview_state`, and a version that publishes only the new
 * field left the old check reading `undefined === false` — false — so a device
 * still being interviewed was adopted as if it were ready, with whatever
 * partial `definition` the bridge had at that instant. Absence of both fields
 * stays "finished": that is what every version published for a device it was
 * done with, and refusing an unrecognised shape would adopt nothing at all.
 */
function interviewFinished(device: Z2mDevice): boolean {
  if (device.interview_state !== undefined) {
    return device.interview_state.toUpperCase() === 'SUCCESSFUL';
  }
  return device.interview_completed !== false;
}

/**
 * What to call a device the first time it is seen.
 *
 * Zigbee2MQTT names a newly joined device **after its own address** — a device
 * is `friendly_name: "0x54ef44100047c1bf"` until somebody opens Z2M's frontend
 * and renames it there. Passing that straight through put an eighteen-character
 * hex string on the tile in the GetHome app, which reads as a hub that failed
 * to recognise the device. It hadn't: the same record carries a full `exposes`
 * schema, a vendor, a model and upstream's own one-line description, and every
 * one of them had been mapped correctly.
 *
 * So the description is the name — "Smart plug EU", not "Outlet", because the
 * device *kind* is already a line of its own on the tile and repeating it says
 * nothing about which plug this is. The short address rides along because two
 * units of one model would otherwise be two identical rows with no way to tell
 * them apart; four hex digits is the least that distinguishes them, and it is
 * the same tail Zigbee2MQTT and the sticker show.
 *
 * A name somebody has actually chosen always wins, in either place: Z2M's, when
 * it is not just the address, and the owner's, because the registry writes this
 * on the insert only and never over an existing row.
 */
export function suggestedNameFor(device: Z2mDevice): string {
  const chosen = device.friendly_name?.trim();
  if (chosen && chosen.toLowerCase() !== device.ieee_address.toLowerCase()) return chosen;

  const described = device.definition?.description?.trim();
  const madeBy = [device.definition?.vendor, device.definition?.model]
    .map((part) => part?.trim())
    .filter((part): part is string => !!part)
    .join(' ');
  const base = described || madeBy;
  if (!base) return chosen || device.ieee_address;
  return `${base} ${device.ieee_address.replace(/^0x/i, '').slice(-4).toUpperCase()}`;
}

/**
 * Review is needed only while some property has NO representation at all —
 * no typed mapping, no custom field, not AI-covered.
 */
function needsReview(tracked: TrackedDevice): boolean {
  if (leftoverProperties(tracked).length > 0) return true;
  return mergedEndpoints(tracked).length === 0;
}

/** Properties still with no representation after every layer that ran. */
function leftoverProperties(tracked: TrackedDevice): string[] {
  const aiProperties = tracked.aiMapping?.properties;
  return tracked.profile.uncovered.filter((property) => !(aiProperties?.has(property) ?? false));
}

/**
 * How this device was placed, for the apps to report.
 *
 * `source` is the *highest layer that was needed*, not every layer that ran:
 * almost every device uses typed capabilities, so saying so about all of them
 * would carry no information. What a reader wants to know is whether this one
 * cost an agent run — and, when it didn't, whether it is fully typed or is
 * only reachable through generic controls.
 */
function recognitionOf(tracked: TrackedDevice, hash: string): DeviceRecognition {
  const aiTyped = tracked.aiMapping?.typedProperties;
  const source: DeviceRecognition['source'] = tracked.aiMapping
    ? (tracked.aiMapping.source ?? 'ai')
    : mergedEndpoints(tracked).length === 0
      ? 'none'
      : tracked.profile.unmapped.length > 0
        ? 'custom-fields'
        : 'static';
  return {
    source,
    uncovered: leftoverProperties(tracked),
    unmapped: tracked.profile.unmapped.filter((property) => !(aiTyped?.has(property) ?? false)),
    exposesHash: hash,
    ...(tracked.aiMapping?.panel !== undefined ? { panel: tracked.aiMapping.panel } : {}),
  };
}
