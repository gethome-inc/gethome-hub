import type { AccessService, KeyGrant } from '../core/access.js';
import { hubWifiView, offlineElsewhere, type HubWifiView } from '../core/device-network.js';
import type { RegistryDevice } from '../core/registry.js';
import type { PanelSummary } from '../panels/store.js';

/**
 * What a device's rendering depends on besides the device: the reader, and
 * the hub's own Wi-Fi at this moment.
 */
export interface DeviceWireView {
  /** See `core/device-network.ts`. Absent means the hub cannot say. */
  hubWifi?: HubWifiView | undefined;
  /**
   * Whether the reader may see Wi-Fi network names — `hub.wifi`, the
   * permission that already guards the hub's own list of them. Everybody else
   * is told a device is on another network and not which one.
   */
  namesNetworks?: boolean;
}

/**
 * The view for one reader, asked once per render rather than per device.
 *
 * `grant` is the key the reader came through, if they came through one — a
 * key reads as its member narrowed, and `hub.wifi` is not something a key is
 * ever given, so a key is told a device is on another network and not which.
 */
export function deviceWireView(
  deps: { dataDir: string; hubWifi?: () => HubWifiView | undefined; access: AccessService },
  memberId: string | null,
  grant?: KeyGrant | null,
): DeviceWireView {
  return {
    hubWifi: (deps.hubWifi ?? (() => hubWifiView(deps.dataDir)))(),
    namesNetworks: memberId !== null && deps.access.canAs(memberId, 'hub.wifi', grant),
  };
}

/**
 * Device shape served by GET /devices and the deviceUpserted WS frame.
 *
 * `favorite` is the **caller's** pin, not the device's — see
 * `core/favorites.ts`. The field name and shape are unchanged, deliberately:
 * an app written against the old shared flag reads its own favorites here
 * without knowing anything happened. It has to be passed in rather than read
 * off the device, because one device answers differently to each member, and
 * the WebSocket renders this per socket for exactly that reason.
 *
 * `panels` is the device's own — the panels installed on its page, of every
 * kind, `panels/store.ts` — and is passed per device rather than carried in
 * the view, which is the reader's and asked once per render.
 */
export function deviceWire(
  device: RegistryDevice,
  favorite: boolean,
  view: DeviceWireView = {},
  panels?: PanelSummary[],
) {
  const elsewhere = offlineElsewhere(device, view.hubWifi);
  return {
    id: device.id,
    // The device's address on its own protocol — a Zigbee IEEE, an MQTT
    // discovery id, a Matter node. `id` is a UUID this hub minted, so it is
    // the only thing an app can use to tie a device row to something a radio
    // said: the Zigbee lifecycle stream is keyed by IEEE, and without this the
    // two never met, leaving a pairing screen to draw one physical device as
    // two rows under two names.
    externalId: device.externalId,
    name: device.name,
    roomId: device.roomId,
    favorite,
    online: device.online,
    adapter: device.adapter,
    vendor: device.vendor,
    model: device.model,
    needsReview: device.needsReview,
    // Additive, and absent on a device adopted before the hub recorded it —
    // which an app must read as "not known", never as "recognised by nothing".
    ...(device.recognition ? { recognition: device.recognition } : {}),
    // **Presence is the answer**, as everywhere else on this wire: absent means
    // nobody has said this one being offline is fine, which is the state of
    // nearly every device in every home. `by` is dropped when the name is —
    // `drawnBy`'s rule — since the id may point at somebody long removed and
    // the name is the only half an app draws.
    ...(device.offlineExpectedAt !== null
      ? {
          offlineExpected: {
            at: device.offlineExpectedAt,
            ...(device.offlineExpectedByName !== null
              ? { by: { id: device.offlineExpectedBy, name: device.offlineExpectedByName } }
              : {}),
          },
        }
      : {}),
    // Presence is the answer here too: the device is offline because it is on
    // a Wi-Fi network the hub is not on, and every rule in
    // `core/device-network.ts` held. Rendered per reader, like `favorite`,
    // because the name is `hub.wifi`'s to show — the field is not, since
    // "this one is fine where it is" is what every member's dashboard needs.
    ...(elsewhere !== undefined
      ? { offlineElsewhere: view.namesNetworks === true ? { network: elsewhere.network } : {} }
      : {}),
    // **Presence is the answer** again: only a device that said it is a
    // program, through its program topic or its bridge status, carries
    // the key, so the wire of every other device is what it was. `host` is
    // the computer it named, left out when it named none, which makes `{}` a
    // whole answer. Built key by key rather than passed through, so the
    // object grows here on purpose and never by accident.
    ...(device.program !== null
      ? {
          program: {
            ...(device.program.host !== undefined ? { host: device.program.host } : {}),
            ...(device.program.mqttBridge ? { mqttBridge: true } : {}),
          },
        }
      : {}),
    // **Presence is the capability once more**: only a device with panels
    // carries the key, so the wire of every other device is byte-for-byte what
    // it was, and an app from before panels never meets it at all. Each
    // carries its `kind`, which an app reads as an open word and leaves off
    // the page when it doesn't draw it.
    ...(panels && panels.length > 0 ? { panels } : {}),
    endpoints: device.endpoints.map((endpoint) => ({
      endpointId: endpoint.endpointId,
      deviceKind: endpoint.deviceKind,
      primaryCapability: endpoint.primary,
      capabilities: endpoint.capabilities,
      state: endpoint.state,
    })),
  };
}
