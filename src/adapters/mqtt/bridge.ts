import { z } from 'zod';
import type { AdapterBus } from '../adapter.js';
import { mqttDiscoverySchema, statePatchSchema, type EndpointState, type HubCommand } from '../../schema/index.js';
import { commandTopic, DEVICE_ID_PATTERN, MQTT_NAMESPACE } from './convention.js';

// One service owns only gethome/device/<service>/... . A slash cannot occur
// in either id, so a child never shadows a standalone device or a sibling.
const key = z.string().regex(DEVICE_ID_PATTERN);
export const bridgeStatusSchema = z.object({ name: z.string().min(1).max(120), host: z.string().min(1).max(120).optional(), enabled: z.boolean(), online: z.array(key).max(512) }).strict();
const snapshot = z.object({
  config: mqttDiscoverySchema,
  states: z.array(z.object({ endpointId: z.number().int().nonnegative(), state: statePatchSchema }).strict()).max(64),
}).strict().refine(({ config, states }) => {
  const endpoints = new Set(config.endpoints.map((e) => e.endpointId));
  return endpoints.size === config.endpoints.length && endpoints.size <= 64 &&
    config.endpoints.every((e) => e.endpointId <= 65535 && e.capabilities.includes(e.primary)) &&
    states.every((s) => endpoints.has(s.endpointId) && s.state.reachable === undefined && s.state.event?.action === undefined &&
      s.state.event?.gesture === undefined && s.state.event?.button === undefined && s.state.event?.at === undefined) &&
    new Set(states.map((s) => s.endpointId)).size === states.length;
});

type Publish = (topic: string, payload: string, retain: boolean) => Promise<void>;
type Child = { config: string; endpoints: Set<number>; online: boolean };
type Controller = { name?: string; host?: string | undefined; enabled?: boolean; connected?: boolean; online: Set<string>; children: Map<string, Child>; timer?: NodeJS.Timeout };

function bridgeTopic(externalId: string): string | undefined {
  const [service, child, ...rest] = externalId.split('/');
  if (!service || !child || rest.length || !DEVICE_ID_PATTERN.test(service) || !DEVICE_ID_PATTERN.test(child)) return;
  return `${MQTT_NAMESPACE}/device/${service}/bridge/${child}`;
}

/** The broker retains one complete record per child so replay order doesn't
 * matter. The service reports which children are reachable separately. */
export class MqttBridges {
  private readonly controllers = new Map<string, Controller>();
  private readonly removed = new Set<string>();

  constructor(private readonly bus: AdapterBus, private readonly publish: Publish) {}

  private availability(service: string, controller: Controller, online: Set<string>): void {
    controller.online = online;
    for (const [id, child] of controller.children) {
      if (child.online === online.has(id)) continue;
      child.online = online.has(id);
      this.bus.reachabilityChanged('mqtt', `${service}/${id}`, child.online);
    }
  }

  private offline(service: string, controller: Controller): void {
    clearTimeout(controller.timer);
    controller.connected = false;
    this.bus.reachabilityChanged('mqtt', service, false);
    this.availability(service, controller, new Set());
  }

  disconnected(): void {
    for (const [service, controller] of this.controllers) {
      this.offline(service, controller);
    }
  }

  receive(service: string, parts: string[], payload: string, retained: boolean): void {
    if (!DEVICE_ID_PATTERN.test(service) || payload.length > 262144) return;
    if (!this.controllers.has(service) && this.controllers.size >= 512) return;
    const [id, leaf, ep] = parts;
    if (parts.length === 0) {
      if (payload === 'offline' || !payload) {
        const existing = this.controllers.get(service);
        if (existing) this.offline(service, existing);
        else this.bus.reachabilityChanged('mqtt', service, false);
        if (!payload) {
          this.controllers.delete(service);
          this.bus.deviceRemoved('mqtt', service);
        }
        return;
      }
      const { name, host, enabled, online } = bridgeStatusSchema.parse(JSON.parse(payload));
      const controller = this.controller(service);
      // The controller is itself a normal switch. Even a phone from
      // before bridges can pause the whole integration without deleting it.
      if (controller.name !== name || controller.host !== host) {
        controller.host = host;
        controller.name = name;
        this.bus.deviceUpserted({
          adapter: 'mqtt', externalId: service, suggestedName: name, model: 'MQTT controller',
          program: { mqttBridge: true, ...(host ? { host } : {}) },
          endpoints: [{ endpointId: 1, deviceKind: 'appliance', capabilities: ['onOff'], primary: 'onOff' }],
        });
      }
      if (!controller.connected) this.bus.reachabilityChanged('mqtt', service, true);
      if (!controller.connected || controller.enabled !== enabled) {
        this.bus.stateChanged('mqtt', service, 1, { onOff: enabled });
      }
      controller.connected = true;
      controller.enabled = enabled;
      this.availability(service, controller, new Set(enabled ? online : []));
      // The will handles a dead bridge. A dead broker cannot deliver it.
      clearTimeout(controller.timer);
      controller.timer = setTimeout(() => this.offline(service, controller), 90_000);
      controller.timer.unref();
      return;
    }
    if (!id || !DEVICE_ID_PATTERN.test(id)) return;
    const externalId = `${service}/${id}`;
    if (leaf === 'removed' && parts.length === 2) {
      if (payload === '1') {
        this.removed.add(externalId);
        this.controllers.get(service)?.children.delete(id);
        this.bus.deviceRemoved('mqtt', externalId);
      } else if (!payload) this.removed.delete(externalId);
      return;
    }
    if (this.removed.has(externalId)) return;
    if (leaf === 'event' && parts.length === 3 && ep && /^\d{1,5}$/.test(ep) && !retained) {
      const child = this.controllers.get(service)?.children.get(id);
      if (!child?.online || !child.endpoints.has(Number(ep))) return;
      const event = statePatchSchema.shape.event.parse(JSON.parse(payload));
      if (event) this.bus.stateChanged('mqtt', externalId, Number(ep), { event: { ...event, at: event.at ?? Date.now() } } as Partial<EndpointState>);
      return;
    }
    if (parts.length !== 1) return;
    if (!payload) {
      this.controllers.get(service)?.children.delete(id);
      this.bus.deviceRemoved('mqtt', externalId);
      return;
    }
    if (this.controllers.get(service)?.enabled === false && !retained) return;
    const { config, states } = snapshot.parse(JSON.parse(payload));
    const controller = this.controller(service);
    const previous = controller.children.get(id);
    if (!previous && controller.children.size >= 512) return;
    const structure = JSON.stringify(config);
    if (previous?.config !== structure) {
      const online = controller.online.has(id);
      controller.children.set(id, { config: structure, endpoints: new Set(config.endpoints.map((e) => e.endpointId)), online });
      this.bus.deviceUpserted({
        adapter: 'mqtt', externalId, suggestedName: config.name,
        ...(config.vendor ? { vendor: config.vendor } : {}),
        ...(config.model ? { model: config.model } : {}),
        endpoints: config.endpoints,
      });
      this.bus.reachabilityChanged('mqtt', externalId, online);
    }
    for (const { endpointId, state } of states) {
      this.bus.stateChanged('mqtt', externalId, endpointId, state as Partial<EndpointState>);
    }
  }

  private controller(service: string): Controller {
    let controller = this.controllers.get(service);
    if (!controller) {
      controller = { children: new Map(), online: new Set() };
      this.controllers.set(service, controller);
    }
    return controller;
  }

  owns(externalId: string): boolean {
    return !!bridgeTopic(externalId) || this.controllers.has(externalId);
  }

  async execute(externalId: string, endpointId: number, command: HubCommand): Promise<void> {
    const controller = this.controllers.get(externalId);
    if (controller) {
      if (!controller.connected || endpointId !== 1 || (command.type !== 'power' && command.type !== 'toggle')) {
        throw new Error('MQTT controller unavailable or unsupported command');
      }
      await this.publish(commandTopic(externalId, 1), JSON.stringify(command), false);
      return;
    }
    const [service, id] = externalId.split('/');
    const child = service && id ? this.controllers.get(service)?.children.get(id) : undefined;
    if (!child?.online || !child.endpoints.has(endpointId)) throw new Error('MQTT controller device unavailable');
    await this.publish(`${bridgeTopic(externalId)}/set/${endpointId}`, JSON.stringify(command), false);
  }

  async forget(externalId: string): Promise<void> {
    const topic = bridgeTopic(externalId);
    if (!topic) {
      // App removal withdraws the controller and disconnects its children.
      // They keep their own history and can be removed independently.
      const controller = this.controllers.get(externalId);
      if (controller) this.offline(externalId, controller);
      await this.publish(`gethome/device/${externalId}/bridge`, '', true);
      return;
    }
    // Ignore a new announcement immediately, even before the broker echo.
    this.removed.add(externalId);
    const [service, child] = externalId.split('/');
    if (service && child) this.controllers.get(service)?.children.delete(child);
    // Survives both a controller that re-announces and a hub restart.
    await this.publish(`${topic}/removed`, '1', true);
    await this.publish(topic, '', true);
  }
}
