import path from 'node:path';
import { CommissioningController } from '@project-chip/matter.js';
import { NodeStates, type Endpoint, type PairedNode } from '@project-chip/matter.js/device';
import { Environment, Millis, ServerAddress } from '@matter/main';
import { GeneralDiagnostics, NetworkCommissioning } from '@matter/main/clusters';
import { ActiveDiscoveries } from '@matter/main/node';
import { ClusterId, NodeId } from '@matter/main/types';
import type { AdapterBus, ProtocolAdapter } from '../adapter.js';
import type { EndpointState, HubCommand } from '../../schema/index.js';
import { descriptorFor, isInfrastructureOnly, restrictToClusters } from '../../schema/index.js';
import { reduceReports, type AttributeReport } from './reducer.js';
import { executeMatterCommand } from './commands.js';
import { installBle, type BleRadio, type BleStatus } from './ble.js';
import { settlingUntil } from './settling.js';
import { applyMatterLogLevel } from './log-level.js';
import {
  classifyCommissionError,
  CommissionError,
  commissionFailure,
  type CommissionFailure,
} from './commission-failures.js';
import {
  discoveryCapabilitiesFor,
  InvalidSetupCodeError,
  needsBluetooth,
  parseSetupCode,
} from './setup-code.js';
import type { WifiCredentials } from '../../core/wifi.js';
import { commissioningFor } from './commissioning-options.js';
import { MATTER_NEIGHBOURS_FILE, MatterNeighbourFile, neighboursOf } from './neighbours.js';
import { wifiNetworkOf } from './wifi-network.js';
import type { Logger } from '../../logging.js';

const SWITCH_CLUSTER = 0x003b;

/** General Diagnostics, and its `NetworkInterfaces` attribute — where an accessory says where it is. */
const GENERAL_DIAGNOSTICS_CLUSTER = 0x0033;
const NETWORK_INTERFACES_ATTRIBUTE = 0x0000;

/**
 * How long the neighbour file waits for the commissioned nodes to attach
 * before it is written anyway, so one that never does cannot keep the rest
 * from the keep-alive. Attaching reads the cache and is well under a second
 * each on a Zero 2 W; this is a bound, not an expectation.
 */
const NEIGHBOURS_OPEN_MS = 30 * 1000;

/** Switch cluster feature bits (Matter spec 1.13.4). */
const SWITCH_FEATURE = {
  momentary: 0x02,
  momentaryRelease: 0x04,
  momentaryLongPress: 0x08,
  momentaryMultiPress: 0x10,
} as const;

/** Switch cluster event ids → the canonical gesture they complete. */
const SWITCH_EVENT = {
  switchLatched: 0x00,
  initialPress: 0x01,
  longPress: 0x02,
  shortRelease: 0x03,
  longRelease: 0x04,
  multiPressComplete: 0x06,
} as const;

const PRESS_COUNT_GESTURES = ['single', 'double', 'triple', 'quadruple'] as const;

/**
 * How long the hub looks for an accessory before saying it isn't there.
 *
 * Three minutes is the Matter spec's own minimum commissioning window
 * (§ 5.4.2.3), so it is the longest a correctly-behaved accessory can be
 * waiting to be found, and matter.js defaults to the same number. It is set
 * here rather than left to the default for two reasons: the number is a
 * promise the apps make to somebody watching a spinner, so it has to be a
 * number this repository owns; and matter.js applies **no timeout at all**
 * when one is not reached — `Discovery` guards its `withTimeout` on
 * `!== undefined` — so a version that stopped filling the default in would
 * turn every failed pairing into a job that never settles. It did exactly
 * that once, and the screen said "Pairing with your hub" until the app was
 * force-quit.
 */
const DISCOVERY_TIMEOUT_MS = 3 * 60 * 1000;

/**
 * The whole job's budget, discovery *and* everything after it.
 *
 * Finding the accessory is only the first half: PASE, attestation, the
 * fabric, the network credentials and the first CASE session all follow, and
 * each of them can stall against a device that has wandered off mid-flow. The
 * discovery bound says nothing about those, so the job carries its own — half
 * again, which is enough for a slow Thread join on a small board and short
 * enough that nobody is left watching.
 */
const COMMISSION_TIMEOUT_MS = DISCOVERY_TIMEOUT_MS + 90 * 1000;

export interface MatterAdapterOptions {
  dataDir: string;
  log: Logger;
  /**
   * Whether to bring Bluetooth up for commissioning. Off leaves the hub able
   * to take in only accessories already on the network — which is what it
   * could do before this existed.
   */
  ble?: boolean;
  /** Which HCI adapter, on a machine with more than one. */
  hciId?: number;
  /** Bluetooth became usable, or stopped being: `GET /hub` answers otherwise now. */
  onBluetoothChanged?: () => void;
  /**
   * The Wi-Fi to hand an accessory that has none, read afresh each time: the
   * home may have retyped its password since the hub booted.
   */
  wifi?: () => WifiCredentials | undefined;
  /**
   * The country this hub's Wi-Fi is set for, told to an accessory as it is
   * commissioned so it may use every channel that country allows — see
   * `readWifiCountry`. Read per pairing, like `wifi`.
   */
  country?: () => string | undefined;
}

/**
 * A commissionable accessory the hub can hear right now.
 *
 * The point is not the list — it is the *answer to a yes/no question asked
 * before committing to a three-minute wait*: can this hub reach the thing in
 * somebody's hand at all? Bluetooth range is the one part of pairing nobody
 * can see, and until the hub could be asked, the only way to find out was to
 * try, wait out the whole discovery budget, and read "not found" — which is
 * the same sentence for "too far away" and "not in pairing mode", two problems
 * with completely different fixes.
 */
export interface DiscoverableAccessory {
  /** The 12-bit discriminator, which is what a scanned code can be matched to. */
  discriminator: number;
  vendorId?: number;
  productId?: number;
  /** The accessory's own advertised name, when it publishes one. */
  name?: string;
  /** How the hub can hear it — Bluetooth means it is not on a network yet. */
  transport: 'ble' | 'ip';
  /**
   * The accessory's own hint about how it was put into pairing mode (Matter
   * core spec § 5.4.2.4, Table 71) and, where it publishes one, the sentence
   * that goes with it. Passed through rather than interpreted: it is the
   * manufacturer talking, and an app that renders the sentence is right more
   * often than a hub that invents one from the bitmap.
   */
  pairingHint?: number;
  pairingInstruction?: string;
}

/** What the caller asked for, beyond the code itself. */
export interface CommissionRequest {
  pairingCode: string;
  /**
   * Wi-Fi for an accessory being taken on over Bluetooth. Overrides the hub's
   * own, for the hub that has none to offer — see `core/wifi.ts`.
   */
  wifi?: WifiCredentials;
  /** Reported as the job moves, so a screen can say more than "working…". */
  onProgress?: (step: CommissionStep) => void;
}

/**
 * Where a pairing has got to, in the two words that change what somebody
 * should do. **Looking** is when "hold the button until it blinks" is the
 * advice; **pairing** is when the accessory has answered and the only correct
 * advice is to leave it alone.
 */
export type CommissionStep = 'looking' | 'pairing';

/**
 * Matter controller on the hub's own fabric, built on matter.js.
 *
 * Accessories are commissioned either **over Bluetooth** — a factory-new or
 * factory-reset device, which has no network yet and is handed one during the
 * conversation — or **over IP**, for anything already on the LAN: Ethernet,
 * Thread behind a border router, or a device shared from another ecosystem
 * under multi-admin. Which of the two is used is the accessory's own answer,
 * carried in its QR payload, not a setting (see `setup-code.ts`).
 *
 * Needs the host's own network: Matter is site-local UDP (port 5540) plus
 * mDNS (5353), neither of which survives being NAT-ed. The hub runs directly
 * on the host as a systemd unit, so this costs nothing to arrange and is one
 * of the reasons it isn't containerised.
 */
export class MatterAdapter implements ProtocolAdapter {
  readonly id = 'matter' as const;

  private controller: CommissioningController | null = null;
  private bus: AdapterBus | null = null;
  private readonly nodes = new Map<string, PairedNode>();
  /**
   * Nodes taken out of the home that matter.js has not finished removing.
   *
   * Decommissioning is a round trip to the accessory, and the node's own
   * events keep firing until `removeNode` closes it — one that finishes
   * initialising, or changes its structure, in that window would announce it
   * to a registry that has already let it go, and it would come back as a new
   * device. Marked before anything is awaited, and read by `announceNode`.
   */
  private readonly forgetting = new Set<string>();
  /**
   * Nodes that have reached `Connected` since this controller started.
   *
   * The set is what makes `settlingUntil` an *answer* rather than a blind
   * timer: the controller knows exactly which accessories it is commissioned
   * to and exactly which of them it has reached, so "still looking" can end
   * the moment the last one arrives instead of when a clock runs out.
   */
  private readonly connectedOnce = new Set<string>();
  /** When `start()` finished, for the settling window below. 0 until then. */
  private startedAt = 0;
  /**
   * When `start()` was *entered*. 0 before that, and 0 again if it failed.
   *
   * The two stamps are different questions and the gap between them is real
   * seconds on a small board: this one is "the hub has been asked to run
   * Matter", the other is "the controller is up and the nodes have been told
   * to connect". Only the second may start the node budget — a clock running
   * while matter.js loads is a clock counting time no node could report in —
   * and only the first can answer the seconds before it, which is where every
   * `GET /hub` during a boot lands.
   */
  private startingAt = 0;
  /** Working states for the reducer, keyed `${nodeId}/${endpointId}`. */
  private readonly states = new Map<string, EndpointState>();
  /** Switch-cluster features per `${nodeId}/${endpointId}` (buttons). */
  private readonly switchFeatures = new Map<string, { multiPress: boolean }>();
  /** Whether commissioning may look over Bluetooth, and why not when it can't. */
  /**
   * Not `off`, which was a claim this adapter had not earned yet. `installBle`
   * runs in `start()`, and the API is already answering by then — see
   * `BleUnavailableReason.starting`.
   */
  private radio: BleRadio = { status: { enabled: false, reason: 'starting' } };
  /** The environment this controller runs in, kept so a job can stop a discovery. */
  private environment: Environment | null = null;
  /**
   * The pairing in flight, if any.
   *
   * One at a time, deliberately. Two commissionings share one BLE radio and
   * one mDNS scanner, and the only way to stop either is to stop *the*
   * discovery — so a second job would be a job whose cancel button cancelled
   * somebody else's. A hub takes in one accessory at a time in any case; the
   * person doing it is standing next to it.
   */
  private inFlight: { cancel: (failure: CommissionFailure) => void } | null = null;
  /**
   * Where every node can be reached on the link, for the Wi-Fi keep-alive —
   * see `neighbours.ts`. Made in `start()`, because the constructor must stay
   * free of side effects: the API reads this adapter before it has started.
   */
  private neighbours: MatterNeighbourFile | null = null;

  constructor(private readonly options: MatterAdapterOptions) {}

  /** Whether Bluetooth pairing is available here, for `GET /hub`. */
  get bleStatus(): BleStatus {
    return this.radio.status;
  }

  /** Whether the hub can offer an accessory a network of its own. */
  get hasWifiCredentials(): boolean {
    return this.options.wifi?.() !== undefined;
  }

  /** Whether a pairing is running right now. */
  get isCommissioning(): boolean {
    return this.inFlight !== null;
  }

  /**
   * Until when this hub is still finding the Matter devices it already owns,
   * or absent once there is nothing left to wait for.
   *
   * The rule and the reasoning are in `settling.ts` — a pure module because
   * importing this one loads `@matter/main`, so anything that can only be read
   * through the adapter is a rule no test can reach. This end of it is the two
   * stamps and what the controller says it owns.
   */
  get settlingUntil(): number | undefined {
    return settlingUntil(
      {
        startingAt: this.startingAt,
        // The controller being null is `startedAt === 0` by another route —
        // that stamp is only ever written once it exists — so the phase is
        // read off the stamps alone and there is one condition to be wrong
        // about rather than two.
        startedAt: this.controller === null ? 0 : this.startedAt,
        commissioned: () => this.commissionedIds(),
        connected: this.connectedOnce,
      },
      Date.now(),
    );
  }

  /**
   * What the controller says it owns, or nothing if it will not say.
   *
   * **`GET /hub` is the health check `install.sh` gates on, so nothing it
   * reads may throw.** matter.js refuses `getCommissionedNodes()` until the
   * controller has started — and the controller *object* exists for the tens
   * of seconds `start()` spends loading and opening its storage on a small
   * board, which is exactly the window the installer polls in. Asking there
   * threw `ImplementationError` straight out of the route: a 500, `curl -fsS`
   * exiting 22, and an install aborting against a hub that was coming up
   * perfectly well and answered fine a minute later.
   *
   * `settlingUntil` already decides the phase before asking, so this should
   * never be reached in that state. The catch is the second layer, because the
   * cost of being wrong is a failed install rather than a wrong number: an
   * empty list reads as "settled", which is what this adapter answered before
   * it could ever be asked at all.
   */
  private commissionedIds(): readonly string[] {
    try {
      return this.controller?.getCommissionedNodes().map((nodeId) => nodeId.toString()) ?? [];
    } catch (error) {
      this.options.log.debug({ err: error }, 'Matter would not say what it is commissioned to yet.');
      return [];
    }
  }

  async start(bus: AdapterBus): Promise<void> {
    this.bus = bus;
    // First line of the method, because the point of it is to cover what
    // happens *during* the rest: from here on the hub is looking, and every
    // `GET /hub` answered before the controller exists says so instead of
    // calling a home half-offline. Cleared again if this throws — see the
    // catch below, where the registry has already decided to run without us.
    this.startingAt = Date.now();
    try {
      const environment = Environment.default;
      this.environment = environment;
      // First, because matter.js starts at debug and everything below logs:
      // left alone it wrote ~350 journal lines a minute about one plug. The
      // level is this adapter's own logger's, which is the hub's `LOG_LEVEL`,
      // so the two cannot disagree — see `log-level.ts`.
      applyMatterLogLevel(environment, this.options.log.level);
      environment.vars.set('storage.path', path.join(this.options.dataDir, 'matter'));

      // Before the controller is built: the BLE backend registers itself as a
      // service on the environment, and the controller reads the services it
      // has when it starts. Installed after that, it is a transport nothing is
      // holding — which is how "BLE is not enabled on this platform" ends up in
      // the log of a hub that has perfectly good Bluetooth.
      this.radio = await installBle(environment, {
        wanted: this.options.ble === true,
        ...(this.options.hciId !== undefined ? { hciId: this.options.hciId } : {}),
        log: this.options.log,
        ...(this.options.onBluetoothChanged !== undefined
          ? { onChange: this.options.onBluetoothChanged }
          : {}),
      });
      if (this.bleStatus.reason !== 'no-adapter' && this.bleStatus.detail !== undefined) {
        this.options.log.warn(this.bleStatus.detail);
      }

      this.controller = new CommissioningController({
        environment: { environment, id: 'gethome-hub' },
        autoConnect: false,
        adminFabricLabel: 'GetHome Hub',
      });
      await this.controller.start();

      this.neighbours = new MatterNeighbourFile(
        path.join(this.options.dataDir, MATTER_NEIGHBOURS_FILE),
        this.options.log,
      );
      const attaching = this.controller.getCommissionedNodes().map((nodeId) =>
        // Attach in the background — an unreachable device must not stall boot.
        this.attachNode(nodeId).catch((error) => {
          this.options.log.warn({ err: error }, `Could not attach Matter node ${nodeId}`);
        }),
      );
      void this.openNeighbours(this.neighbours, attaching);
      // **After** the nodes are attached, not before: `attachNode` is what
      // subscribes to the state changes that end the settling window, so a
      // stamp taken earlier would be counting time nothing could report in.
      this.startedAt = Date.now();
      this.options.log.info(
        `Matter controller started with ${this.controller.getCommissionedNodes().length} commissioned node(s).`,
      );
    } catch (error) {
      // The registry isolates this and carries on without Matter, marking
      // every Matter device unreachable as it does — so the one thing this
      // adapter must not go on doing is asking for patience. A controller
      // that failed to start is not one that is still looking.
      this.startingAt = 0;
      throw error;
    }
  }

  async stop(): Promise<void> {
    await this.controller?.close();
    // Kept on disk: the accessories are still commissioned, and a hub on its
    // way back up — or with Matter switched off for now — still owns them.
    await this.neighbours?.close();
    this.neighbours = null;
    this.controller = null;
    this.nodes.clear();
    this.connectedOnce.clear();
    this.startedAt = 0;
    this.startingAt = 0;
  }

  async execute(externalId: string, endpointId: number, command: HubCommand): Promise<void> {
    const node = this.nodes.get(externalId);
    if (!node) throw new Error(`Matter node ${externalId} is not connected`);
    const endpoint = node.getDeviceById(endpointId);
    if (!endpoint) throw new Error(`Matter node ${externalId} has no endpoint ${endpointId}`);
    await executeMatterCommand(endpoint, command);
  }

  /**
   * Take a node off the hub's fabric.
   *
   * matter.js tries to tell the accessory first — `removeFabric`, so it
   * forgets the hub too and can be paired again straight away — and removes
   * the node from the controller whether or not that works: an accessory that
   * is switched off, or already reset, cannot be told anything, and must not
   * keep the node commissioned here for ever. Not answered within the request
   * that asked (`DeviceRegistry.removeDevice`), so a slow accessory costs
   * nobody a wait.
   */
  async forget(externalId: string): Promise<void> {
    this.forgetting.add(externalId);
    // Thrown rather than returned: a node left commissioned is attached and
    // announced again at the next start, and the registry keeps the device
    // waiting until this has really run.
    if (!this.controller) throw new Error('The Matter controller is not running.');
    try {
      await this.controller.removeNode(NodeId(BigInt(externalId)), true);
      this.nodes.delete(externalId);
      this.neighbours?.delete(externalId);
    } finally {
      this.forgetting.delete(externalId);
    }
  }

  /**
   * Commission a device onto the hub fabric using a manual pairing code
   * (e.g. "749701123365521327694") or a QR payload ("MT:..."). Resolves to
   * the node id once the device is attached, and rejects with a
   * `CommissionError` naming what went wrong.
   *
   * Two refusals happen *before* anything is searched for, because in both
   * cases the answer cannot change while somebody waits for it, and three
   * minutes of a spinner ending in the same word is worse than the word now:
   * a code this hub cannot read, and an accessory whose own code says
   * Bluetooth on a hub that hasn't got any.
   */
  async commission(request: CommissionRequest): Promise<string> {
    if (!this.controller) throw new Error('Matter controller is not running');
    if (this.inFlight) {
      throw new CommissionError(
        commissionFailure('failed', 'This hub is already pairing an accessory. Wait for that to finish.'),
      );
    }

    let code;
    try {
      code = parseSetupCode(request.pairingCode);
    } catch (error) {
      if (error instanceof InvalidSetupCodeError) {
        throw new CommissionError(commissionFailure('bad-code', error.message));
      }
      throw error;
    }

    if (needsBluetooth(code, { ble: this.bleStatus.enabled })) {
      throw new CommissionError(commissionFailure('needs-bluetooth', this.bleStatus.detail));
    }

    const capabilities = discoveryCapabilitiesFor(code, { ble: this.bleStatus.enabled });
    // Handed over only when Bluetooth is in play. An accessory found on the IP
    // network already has a network, and offering it another is a write it did
    // not ask for on a device somebody else may also own.
    const wifi = capabilities.ble ? (request.wifi ?? this.options.wifi?.()) : undefined;

    // The third refusal that belongs before the search rather than after it.
    // An accessory whose code says Bluetooth and *only* Bluetooth has no
    // network, and the whole point of the conversation it is waiting for is to
    // be given one — so a hub with no Wi-Fi password to pass on can start this
    // and cannot finish it. Saying so now is what lets the app ask for the
    // password, which is a thing somebody can do; three minutes of a spinner
    // is not.
    if (capabilities.ble && !capabilities.onIpNetwork && wifi === undefined) {
      throw new CommissionError(commissionFailure('needs-wifi'));
    }

    this.options.log.info(
      {
        ble: capabilities.ble,
        onIpNetwork: capabilities.onIpNetwork,
        wifi: wifi !== undefined,
        ...(code.vendorId !== undefined ? { vendorId: code.vendorId } : {}),
      },
      'Matter: looking for an accessory to pair.',
    );
    request.onProgress?.('looking');

    const nodeId = await this.runCommissioning(code, capabilities, wifi, request.onProgress);

    const externalId = nodeId.toString();
    await this.attachNode(nodeId);
    this.bus?.activity({
      kind: 'matter.commissioned',
      message: `A Matter accessory was commissioned onto the hub.`,
      adapter: 'matter',
      externalId,
    });
    return externalId;
  }

  /**
   * Listen for a moment and report every commissionable accessory the hub can
   * reach.
   *
   * **Short and explicit.** This holds an HTTP request open and it drives a
   * radio, so it is seconds rather than minutes and it is asked for rather
   * than run in the background: a hub nobody is pairing with should not be
   * scanning for accessories nobody is holding.
   *
   * **Refused while a pairing is running.** The two would be contending for
   * one Bluetooth controller, and a starved scan does not fail — it reports an
   * empty list, which is the wrong answer in the one direction that matters,
   * because somebody acts on it by concluding their accessory is broken. (That
   * is not a theory: running a second scanner beside this hub's own took
   * fifteen seconds of neighbourhood advertisements from 231 down to 2.)
   */
  async discoverable(seconds: number): Promise<DiscoverableAccessory[]> {
    if (!this.controller) throw new Error('Matter controller is not running');
    if (this.inFlight) {
      throw new CommissionError(
        commissionFailure('failed', 'This hub is pairing an accessory, so it cannot look around at the same time.'),
      );
    }

    const found = await this.controller.discoverCommissionableDevices(
      {},
      { ble: this.bleStatus.enabled, onIpNetwork: true },
      undefined,
      Millis(seconds * 1000),
    );

    const accessories = new Map<number, DiscoverableAccessory>();
    for (const device of found) {
      // `VP` is "<vendor>+<product>", and the product half is optional.
      const [vendor, product] = (device.VP ?? '').split('+');
      const vendorId = Number(vendor);
      const productId = Number(product);
      // matter.js's own type guard rather than reading a field: an IP
      // address carries no discriminant, so `address.type === 'ble'` does not
      // even type-check against the union.
      const overBle = device.addresses.some((address) => ServerAddress.isBle(address));
      const accessory: DiscoverableAccessory = {
        discriminator: device.D,
        ...(Number.isFinite(vendorId) && vendor ? { vendorId } : {}),
        ...(Number.isFinite(productId) && product ? { productId } : {}),
        ...(device.DN !== undefined && device.DN.length > 0 ? { name: device.DN } : {}),
        transport: overBle ? 'ble' : 'ip',
        ...(device.PH !== undefined ? { pairingHint: device.PH } : {}),
        ...(device.PI !== undefined && device.PI.length > 0 ? { pairingInstruction: device.PI } : {}),
      };
      // One entry per accessory, and Bluetooth wins a tie: a device answering
      // on both is one device, and the Bluetooth answer is the one that says
      // it has not got a network yet.
      const existing = accessories.get(device.D);
      if (existing === undefined || (existing.transport === 'ip' && overBle)) {
        accessories.set(device.D, accessory);
      }
    }
    return [...accessories.values()];
  }

  /**
   * Stop the pairing in flight, if there is one.
   *
   * Returns whether there was anything to stop, so a route can answer 404 for
   * a job that finished while the request was in the air rather than claiming
   * to have cancelled something.
   */
  cancelCommissioning(): boolean {
    if (!this.inFlight) return false;
    this.inFlight.cancel(commissionFailure('cancelled'));
    return true;
  }

  // ── Internals ───────────────────────────────────────────────────────────

  /**
   * The commissioning call, bounded and interruptible.
   *
   * matter.js's `commissionNode` is a plain promise with no signal to abort —
   * the cancellable object is the `Discovery` underneath it, which the legacy
   * controller awaits and never hands back. So the race is here: the job
   * settles on whichever of the pairing, the budget, and a cancel arrives
   * first, and losing the race **stops the discovery** through the
   * environment's own registry of live ones rather than leaving a Bluetooth
   * scan running behind a screen that has moved on.
   */
  private async runCommissioning(
    code: ReturnType<typeof parseSetupCode>,
    capabilities: { ble: boolean; onIpNetwork: boolean },
    wifi: WifiCredentials | undefined,
    onProgress: ((step: CommissionStep) => void) | undefined,
  ): Promise<NodeId> {
    let settle: ((failure: CommissionFailure) => void) | undefined;
    const interrupted = new Promise<never>((_resolve, reject) => {
      settle = (failure) => reject(new CommissionError(failure));
    });
    const budget = setTimeout(
      () => settle?.(commissionFailure('not-found')),
      COMMISSION_TIMEOUT_MS,
    );
    budget.unref?.();
    this.inFlight = { cancel: (failure) => settle?.(failure) };

    // **A real signal, not a timer.** A candidate reaches `peers` when
    // discovery has actually found an accessory matching the identifier, which
    // is the exact moment the advice changes from "hold its button until it
    // blinks" to "leave it alone now". A five-second timeout would have said
    // the same thing about a hub that had found nothing at all, which is the
    // sort of progress report that teaches people to ignore progress reports.
    const found = (): void => onProgress?.('pairing');
    this.controller!.node.peers.added.on(found);

    const pairing = this.controller!.commissionNode({
      commissioning: commissioningFor(wifi, this.options.country?.()),
      discovery: {
        identifierData:
          code.longDiscriminator !== undefined
            ? { longDiscriminator: code.longDiscriminator }
            : code.shortDiscriminator !== undefined
              ? { shortDiscriminator: code.shortDiscriminator }
              : {},
        discoveryCapabilities: capabilities,
        timeout: Millis(DISCOVERY_TIMEOUT_MS),
      },
      passcode: code.passcode,
    });

    try {
      return await Promise.race([pairing, interrupted]);
    } catch (error) {
      if (error instanceof CommissionError) {
        // We lost the race, so the discovery is still running. Stopping it is
        // what makes a cancel a cancel rather than a screen that closed.
        this.stopDiscoveries();
        // The pairing may still reject later; nothing is waiting for it, and
        // an unhandled rejection would take the process down.
        void pairing.catch(() => undefined);
        throw error;
      }
      throw new CommissionError(classifyCommissionError(error));
    } finally {
      clearTimeout(budget);
      this.controller!.node.peers.added.off(found);
      this.inFlight = null;
      settle = undefined;
    }
  }

  /**
   * Ask matter.js to stop looking.
   *
   * `ActiveDiscoveries` is the environment's own set of live ones and is the
   * only handle on a discovery the legacy controller started. Cancelling every
   * member is right *because* this adapter allows one pairing at a time —
   * without that rule it would be one screen's Cancel stopping another's.
   */
  private stopDiscoveries(): void {
    try {
      const discoveries = this.environment?.get(ActiveDiscoveries);
      for (const discovery of discoveries ?? []) discovery.stop();
    } catch (error) {
      this.options.log.warn({ err: error }, 'Could not stop the Matter discovery.');
    }
  }

  private async attachNode(nodeId: NodeId): Promise<void> {
    if (!this.controller || !this.bus) return;
    const externalId = nodeId.toString();
    const node = await this.controller.getNode(nodeId);
    this.nodes.set(externalId, node);

    node.events.initializedFromRemote.on(() => {
      this.announceNode(externalId, node);
      this.recordNeighbours(externalId, node);
    });
    node.events.structureChanged.on(() => this.announceNode(externalId, node));
    node.events.stateChanged.on((nodeState) => {
      const connected = nodeState === NodeStates.Connected;
      // Once, and never unset: this records that the controller *has reached*
      // this node since it started, which is what ends the settling window.
      // A node that connects and later drops is a device that genuinely went
      // offline, and saying so is the whole point of the window ending.
      if (connected) this.connectedOnce.add(externalId);
      this.bus?.reachabilityChanged('matter', externalId, connected);
      // Where it answered this time, which one that was switched off may have
      // come back with changed. Unchanged, it costs no write.
      if (connected) this.recordNeighbours(externalId, node);
    });
    node.events.attributeChanged.on(({ path: attributePath, value }) => {
      if (
        attributePath.endpointId === 0 &&
        attributePath.clusterId === GENERAL_DIAGNOSTICS_CLUSTER &&
        attributePath.attributeId === NETWORK_INTERFACES_ATTRIBUTE
      ) {
        this.recordNeighbours(externalId, node, value);
      }
      const report: AttributeReport = {
        endpointId: attributePath.endpointId,
        clusterId: attributePath.clusterId,
        attributeId: attributePath.attributeId,
        value,
      };
      this.applyReports(externalId, attributePath.endpointId, [report]);
    });
    node.events.eventTriggered.on(({ path: eventPath, events }) => {
      if (eventPath.clusterId !== SWITCH_CLUSTER) return;
      for (const event of events) {
        this.handleSwitchEvent(externalId, eventPath.endpointId, eventPath.eventId, event.data);
      }
    });

    // From the cache, before it has connected: an accessory that is switched
    // off right now is exactly the one the keep-alive needs to know about.
    this.recordNeighbours(externalId, node);
    if (!node.isConnected) node.connect();
    if (node.initialized) this.announceNode(externalId, node);
  }

  /**
   * Tell the neighbour file where this node is on the link — see
   * `neighbours.ts`. From matter.js's cache unless a report has just said, and
   * never allowed to throw: it helps the hub reach the accessory, and nothing
   * about reaching it may wait on it.
   */
  private recordNeighbours(externalId: string, node: PairedNode, reported?: unknown): void {
    if (!this.neighbours) return;
    try {
      const interfaces =
        reported ?? node.getRootClusterClient(GeneralDiagnostics.Complete)?.attributes.networkInterfaces?.getLocal();
      const known = (node.state.commissioning.addresses ?? []).flatMap((address) =>
        'ip' in address ? [address.ip] : [],
      );
      this.neighbours.set(externalId, neighboursOf(interfaces, known));
    } catch (error) {
      this.options.log.debug({ err: error }, `Could not read where Matter node ${externalId} is on the network.`);
    }
  }

  /**
   * The Wi-Fi network this accessory is joined to, by its own
   * `NetworkCommissioning` list — see `wifi-network.ts`. From matter.js's
   * cache, so an accessory out of reach right now still says where it is,
   * which is the one time anybody needs to know. Never allowed to throw, for
   * the reason `recordNeighbours` gives.
   */
  private readWifiNetwork(externalId: string, node: PairedNode): string | undefined {
    try {
      const client = node.getRootClusterClient(NetworkCommissioning.Complete);
      return wifiNetworkOf(client?.attributes.featureMap?.getLocal(), client?.attributes.networks?.getLocal());
    } catch (error) {
      this.options.log.debug({ err: error }, `Could not read which Wi-Fi Matter node ${externalId} is on.`);
      return undefined;
    }
  }

  /**
   * Start writing the neighbour file once every commissioned node has been
   * asked where it is, or after `NEIGHBOURS_OPEN_MS` if one never answers
   * that. The file is the one this `start()` made: a hub stopped and started
   * again in the meantime has a newer one, and this must not open that.
   */
  private async openNeighbours(file: MatterNeighbourFile, attaching: Promise<void>[]): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const bound = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, NEIGHBOURS_OPEN_MS);
      timer.unref?.();
    });
    await Promise.race([Promise.allSettled(attaching), bound]);
    clearTimeout(timer);
    if (this.neighbours === file) await file.open();
  }

  private announceNode(externalId: string, node: PairedNode): void {
    // Being taken off the fabric — see `forgetting`.
    if (this.forgetting.has(externalId)) return;
    const endpoints: Array<{
      endpointId: number;
      deviceKind: ReturnType<typeof descriptorFor>['kind'];
      capabilities: ReturnType<typeof descriptorFor>['capabilities'];
      primary: ReturnType<typeof descriptorFor>['primary'];
    }> = [];
    const announced: Endpoint[] = [];
    for (const device of node.getDevices()) {
      const typeIds = device.getDeviceTypes().map((deviceType) => deviceType.code);
      if (isInfrastructureOnly(typeIds)) continue;
      // **The device type is the looser of the two answers.** It says what an
      // endpoint *may* implement; the clusters actually on it say what it
      // does, and Matter is strict and machine-readable about the difference.
      // Announcing the type's list wholesale meant claiming capabilities the
      // accessory had already said it hasn't got — a reading slot in the apps
      // that could never fill.
      const descriptor = restrictToClusters(
        descriptorFor(typeIds),
        device.getAllClusterClients().map((client) => Number(client.id)),
      );
      endpoints.push({
        endpointId: device.number ?? 0,
        deviceKind: descriptor.kind,
        capabilities: descriptor.capabilities,
        primary: descriptor.primary,
      });
      announced.push(device);
    }
    if (endpoints.length === 0) return;

    const info = node.basicInformation;
    const wifiNetwork = this.readWifiNetwork(externalId, node);
    this.bus?.deviceUpserted({
      adapter: 'matter',
      externalId,
      ...(typeof info?.vendorName === 'string' ? { vendor: info.vendorName } : {}),
      ...(typeof info?.productName === 'string' ? { model: info.productName } : {}),
      ...(typeof info?.nodeLabel === 'string' && info.nodeLabel.length > 0
        ? { suggestedName: info.nodeLabel }
        : typeof info?.productName === 'string'
          ? { suggestedName: info.productName }
          : {}),
      ...(wifiNetwork !== undefined ? { wifiNetwork } : {}),
      endpoints,
    });

    for (const device of announced) {
      this.seedInitialState(externalId, device);
      this.seedSwitchButtons(externalId, device);
    }
  }

  /**
   * Push the node's cached attribute values through the reducer so a device
   * shows real state right after a hub restart or commissioning, instead of
   * an empty card until its first report.
   */
  private seedInitialState(externalId: string, device: Endpoint): void {
    const endpointId = device.number ?? 0;
    const reports: AttributeReport[] = [];
    for (const client of device.getAllClusterClients()) {
      for (const attribute of Object.values(client.attributes)) {
        try {
          const value = attribute.getLocal();
          if (value !== undefined && value !== null) {
            reports.push({ endpointId, clusterId: attribute.clusterId, attributeId: attribute.id, value });
          }
        } catch {
          // Attribute not cached yet — the subscription will deliver it.
        }
      }
    }
    if (reports.length > 0) this.applyReports(externalId, endpointId, reports);
  }

  /**
   * Generic Switch endpoints: derive the button inventory from the Switch
   * cluster's feature map so the apps can render the remote before (and
   * regardless of) the first press.
   */
  private seedSwitchButtons(externalId: string, device: Endpoint): void {
    const client = device.getClusterClientById(ClusterId(SWITCH_CLUSTER));
    if (!client) return;
    const endpointId = device.number ?? 0;
    let featureMap = 0;
    try {
      const raw = client.attributes.featureMap?.getLocal() as Record<string, boolean> | number | undefined;
      if (typeof raw === 'number') featureMap = raw;
      else if (raw && typeof raw === 'object') {
        // matter.js decodes featureMap into named booleans.
        featureMap =
          (raw.momentarySwitch ? SWITCH_FEATURE.momentary : 0) |
          (raw.momentarySwitchRelease ? SWITCH_FEATURE.momentaryRelease : 0) |
          (raw.momentarySwitchLongPress ? SWITCH_FEATURE.momentaryLongPress : 0) |
          (raw.momentarySwitchMultiPress ? SWITCH_FEATURE.momentaryMultiPress : 0);
      }
    } catch {
      // Feature map not cached — fall back to a plain single-press button.
    }
    const multiPress = (featureMap & SWITCH_FEATURE.momentaryMultiPress) !== 0;
    const longPress = (featureMap & SWITCH_FEATURE.momentaryLongPress) !== 0;
    this.switchFeatures.set(`${externalId}/${endpointId}`, { multiPress });

    const gestures = ['single'];
    if (multiPress) gestures.push('double');
    if (longPress) gestures.push('hold');
    this.bus?.stateChanged('matter', externalId, endpointId, {
      event: { buttons: [{ id: 'main', label: 'Button', gestures }] },
    });
  }

  /** Switch cluster events → the canonical event capability. */
  private handleSwitchEvent(externalId: string, endpointId: number, eventId: number, data: unknown): void {
    const features = this.switchFeatures.get(`${externalId}/${endpointId}`);
    let gesture: string | undefined;
    switch (eventId) {
      case SWITCH_EVENT.multiPressComplete: {
        const count = Number((data as { totalNumberOfPressesCounted?: unknown })?.totalNumberOfPressesCounted ?? 1);
        gesture = PRESS_COUNT_GESTURES[count - 1] ?? 'many';
        break;
      }
      case SWITCH_EVENT.shortRelease:
        // With multi-press, MultiPressComplete carries the semantic event.
        if (!features?.multiPress) gesture = 'single';
        break;
      case SWITCH_EVENT.longPress:
        gesture = 'hold';
        break;
      case SWITCH_EVENT.longRelease:
        gesture = 'release';
        break;
      case SWITCH_EVENT.switchLatched:
        gesture = 'single';
        break;
      default:
        return;
    }
    if (!gesture) return;
    this.bus?.stateChanged('matter', externalId, endpointId, {
      event: { action: gesture, button: 'main', gesture, at: Date.now() },
    });
  }

  private applyReports(externalId: string, endpointId: number, reports: AttributeReport[]): void {
    const key = `${externalId}/${endpointId}`;
    const { next, changed } = reduceReports(this.states.get(key), reports);
    if (!changed) return;
    this.states.set(key, next);
    this.bus?.stateChanged('matter', externalId, endpointId, next);
  }
}
