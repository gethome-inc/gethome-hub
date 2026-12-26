import type { CapabilityKind, DeviceKind, EndpointState, HubCommand } from '../schema/index.js';

export type AdapterId = 'zigbee' | 'mqtt' | 'matter';

/**
 * How a device came to be understood.
 *
 * `needsReview` is the verdict and was for a long time the only thing recorded,
 * so an app could say "something about this device is missing" and never which
 * of the three layers had placed it or which properties were left over. That
 * made the layering — typed capabilities, then generic custom fields, then AI —
 * invisible to the person paying for the third one.
 *
 * `source` names the **highest layer that was needed**, so a device reading
 * `static` was fully understood with no key and no cost, and one reading `ai`
 * is the reason there is a bill.
 */
/**
 * What the agent that recognised a device thinks a panel would add to its page,
 * past the controls and charts the app draws by itself. A suggestion and
 * nothing more: an app offers it where the device has no panel, and `brief` is
 * the first message of the conversation that would make one.
 */
export interface PanelAdvice {
  title: string;
  /** One sentence for whoever lives there. */
  why: string;
  brief: string;
}

export interface DeviceRecognition {
  source: 'static' | 'custom-fields' | 'ai' | 'imported' | 'none';
  /** Properties with no representation at all — what `needsReview` is about. */
  uncovered: string[];
  /** Properties reachable only as generic controls, not typed capabilities. */
  unmapped: string[];
  /** Identifies the device *model*, and so its entry in the mapping library. */
  exposesHash?: string;
  /** Absent for a device whose own page is enough, and for one no agent looked at. */
  panel?: PanelAdvice;
}

/**
 * What a device that is a program said about itself: a script, a bridge or a
 * service running on a computer, rather than a board. An empty object is a
 * whole answer — a program, on a computer it didn't name. It will grow.
 */
export interface DeviceProgram {
  /** The computer it runs on, by name, for people to read — never an address the hub connects to. */
  host?: string;
}

/** What an adapter announces when it discovers (or re-reads) a device. */
export interface AdapterDeviceDescriptor {
  adapter: AdapterId;
  /** Adapter-scoped stable id: IEEE address, MQTT device id, Matter node id. */
  externalId: string;
  vendor?: string;
  model?: string;
  /** Used as the device name on first sight; user renames win afterwards. */
  suggestedName?: string;
  endpoints: Array<{
    endpointId: number;
    deviceKind: DeviceKind;
    capabilities: CapabilityKind[];
    primary: CapabilityKind;
  }>;
  /** Set when automatic mapping was incomplete — surfaced in the apps. */
  needsReview?: boolean;
  /** How it was placed, and what was left over. */
  recognition?: DeviceRecognition;
  /**
   * The Wi-Fi network this device is itself joined to, as the device says —
   * absent for anything not on Wi-Fi, or that has not said. A fact about the
   * device rather than the hub's network: the hub compares the two to say a
   * device is offline because they are apart (`core/device-network.ts`).
   */
  wifiNetwork?: string;
  /**
   * Set when the device said it is a program, and absent for every device
   * that didn't — hardware, and anything on Zigbee or Matter. Like
   * `wifiNetwork`, each announcement says it afresh: leaving it out of the
   * next one is how it is taken back. Only the MQTT adapter learns it, from
   * the device's own topic (`adapters/mqtt/program.ts`).
   */
  program?: DeviceProgram;
}

/**
 * The only surface adapters see of the rest of the hub. Deliberately narrow:
 * adapters never touch the database or the API — they announce devices,
 * report state, and execute commands.
 */
export interface AdapterBus {
  deviceUpserted(descriptor: AdapterDeviceDescriptor): void;
  deviceRemoved(adapter: AdapterId, externalId: string): void;
  stateChanged(
    adapter: AdapterId,
    externalId: string,
    endpointId: number,
    patch: Partial<EndpointState>,
  ): void;
  reachabilityChanged(adapter: AdapterId, externalId: string, reachable: boolean): void;
  /**
   * Whether this adapter's radio is up at all — a statement about every device
   * it carries, not about one of them.
   *
   * Per-device reachability only ever arrives *from* a running radio, so a
   * radio that is switched off, failed to start, or lost its bridge has no way
   * to say that the devices behind it are unreachable. They were loaded from
   * the database with the `online` they last had and would keep reading online
   * for ever — which on a one-radio board is the whole of what switching radios
   * does to a home. Reported as `false` when the radio goes, `true` when it
   * comes back; individual devices are corrected by the usual per-device
   * reports a moment later.
   */
  radioReachabilityChanged(adapter: AdapterId, reachable: boolean): void;
  /**
   * A write this adapter forwarded did not land.
   *
   * Commands are fire-and-forget below the registry — the Zigbee adapter
   * publishes to MQTT and MQTT resolves as soon as the broker takes the
   * message — so `execute()` resolving has never meant the device did
   * anything. Without this, an app that asks for a value and sees the old one
   * come back has no way to tell "still on its way to a sleeping sensor" from
   * "refused", and neither has the hub.
   *
   * It is a *report*, not a rejection: it arrives long after `execute()`
   * resolved, and it changes no stored state — the hub never applied the value
   * optimistically, so there is nothing to roll back. `property` names the
   * thing that was being written the way the adapter's own vocabulary does (a
   * generic field's id), because that is what the client asked for.
   */
  commandFailed(
    adapter: AdapterId,
    externalId: string,
    failure: { property: string; kind: string; detail: string },
  ): void;
  activity(entry: { kind: string; message: string; externalId?: string; adapter?: AdapterId }): void;
}

/** Where one camera stream is on the LAN, as an adapter knows it — never sent to an app. */
export interface CameraSource {
  kind: string;
  url: string;
}

export interface ProtocolAdapter {
  readonly id: AdapterId;
  start(bus: AdapterBus): Promise<void>;
  stop(): Promise<void>;
  execute(externalId: string, endpointId: number, command: HubCommand): Promise<void>;
  /**
   * Forget a device at the protocol level (unpair / decommission), if supported.
   *
   * Called after the device's row has already gone, and **not awaited by the
   * request that removed it** (`DeviceRegistry.removeDevice`). Three rules
   * follow. Stop treating the device as yours **before the first `await`**:
   * a report or an announcement in flight must not bring it back while the
   * radio is still being asked. **Resolve only once the radio has really let
   * it go** — the registry holds the device on a waiting list until then and
   * asks again on the adapter's next start, so resolving early is the one way
   * to lose it. And **reject, rather than resolve, when you cannot ask** —
   * no connection, no controller — for the same reason.
   */
  forget?(externalId: string): Promise<void>;
  /**
   * The LAN address of a camera stream this adapter's device announced, for
   * the hub's camera proxy (`src/cameras/`). Optional: only the MQTT adapter
   * has cameras today.
   */
  cameraSource?(externalId: string, endpointId: number, streamId: string): CameraSource | null;
}
