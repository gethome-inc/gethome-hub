import { readFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pino } from 'pino';
import mqtt from 'mqtt';
import type { FastifyInstance } from 'fastify';
import { buildServer } from '../../src/api/server.js';
import { HubEventBus } from '../../src/core/bus.js';
import { ActivityService } from '../../src/core/activity.js';
import { PairingService } from '../../src/core/pairing.js';
import { SettingsService } from '../../src/core/settings.js';
import { DeviceRegistry } from '../../src/core/registry.js';
import { PermitJoinService } from '../../src/core/permit-join.js';
import { ZigbeeAdapter } from '../../src/adapters/zigbee/adapter.js';
import { MqttAdapter } from '../../src/adapters/mqtt/adapter.js';
import { AiRunLog } from '../../src/core/ai-runs.js';
import { MappingLibrary } from '../../src/ai/library.js';
import type { AdapterBus, AdapterDeviceDescriptor } from '../../src/adapters/adapter.js';
import type { HubCommand } from '../../src/schema/index.js';
import {
  startedAutomations,
  bootedHome,
  loadedFavorites,
  openTestDb,
  resetDb,
  loadedAccess,
  startedHistory,
  testBroker,
  testPortraits,
} from '../helpers/db.js';

/**
 * End-to-end proof over a real MQTT broker: a fake Zigbee2MQTT bridge and a
 * fake GetHome-convention device on one side, the full hub core + API on the
 * other. Gated on HUB_TEST_MQTT=1 (needs mosquitto on 127.0.0.1:1883 and
 * a local mosquitto).
 */
const enabled = process.env.HUB_TEST_MQTT === '1';
const MQTT_URL = process.env.HUB_TEST_MQTT_URL ?? 'mqtt://127.0.0.1:1883';

const handle = enabled ? await openTestDb() : null;
const log = pino({ level: 'silent' });

const fixtures = JSON.parse(
  readFileSync(path.join(import.meta.dirname, '../fixtures/z2m/devices.json'), 'utf8'),
) as unknown[];

const waitFor = async (predicate: () => boolean, timeoutMs = 8000, what = 'condition'): Promise<void> => {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
};

/** The fixture fleet the Zigbee adapter adopts — every entry but the coordinator, which it filters. */
const fleet = (fixtures as Array<{ friendly_name: string; type: string }>).filter(
  (device) => device.type !== 'Coordinator',
);

describe.skipIf(!enabled || !handle)('MQTT round-trip (fake Z2M + convention device)', () => {
  // Skipped suites still have their body collected, so never deref a null
  // handle here; `db` is only read once the suite actually runs.
  const db = handle?.db!;
  let app: FastifyInstance;
  let registry: DeviceRegistry;
  let mqttAdapter: MqttAdapter;
  let fake: mqtt.MqttClient;
  let token: string;
  const observed: Array<{ topic: string; payload: string }> = [];

  const auth = () => ({ authorization: `Bearer ${token}` });
  const devices = async () =>
    (await app.inject({ method: 'GET', url: '/api/v1/devices', headers: auth() })).json() as Array<{
      id: string;
      name: string;
      adapter: string;
      endpoints: Array<{ endpointId: number; capabilities: string[]; state: Record<string, unknown> }>;
    }>;

  beforeAll(async () => {
    await resetDb(db);

    // The "device side": a fake Z2M bridge + a fake convention device.
    fake = await mqtt.connectAsync(MQTT_URL);
    await fake.subscribeAsync(['zigbee2mqtt/+/set', 'gethome/device/+/set']);
    fake.on('message', (topic, payload) => observed.push({ topic, payload: payload.toString() }));
    await fake.publishAsync('zigbee2mqtt/bridge/devices', JSON.stringify(fixtures), { retain: true });
    await fake.publishAsync(
      'gethome/discovery/pool-pump/config',
      JSON.stringify({
        name: 'Pool pump',
        vendor: 'Acme',
        endpoints: [
          { endpointId: 1, deviceKind: 'outlet', capabilities: ['onOff', 'electricalPower'], primary: 'onOff' },
        ],
      }),
      { retain: true },
    );

    // The hub side.
    const dataDir = mkdtempSync(path.join(tmpdir(), 'gethome-e2e-'));
    const events = new HubEventBus();
    const activity = new ActivityService(db, events);
    const access = await loadedAccess(db, events);
    const pairing = new PairingService(db, dataDir, log, access);
    await pairing.boot();
    registry = new DeviceRegistry(db, events, activity, log);
    const zigbee = new ZigbeeAdapter({ mqttUrl: MQTT_URL, baseTopic: 'zigbee2mqtt', log });
    registry.registerAdapter(zigbee);
    mqttAdapter = new MqttAdapter({ mqttUrl: MQTT_URL, log });
    registry.registerAdapter(mqttAdapter);
    await registry.start();

    const settings = new SettingsService(db, Buffer.alloc(32).toString('base64'));
    const {
    engine: automations,
    store: automationStore,
    chat: automationChat,
    assistant: assistantChat,
  } = await startedAutomations(
      db,
      events,
      registry,
      activity,
    );
    app = await buildServer({
      db,
      log,
      events,
      registry,
      favorites: await loadedFavorites(db, events),
      access,
      pairing,
      activity,
      automations,
      automationStore,
      automationChat,
      assistantChat,
      history: await startedHistory(db, events),
      portraits: testPortraits(db, events),
      settings,
      hubId: 'hub-e2e',
      home: await bootedHome(db, 'E2E Hub'),
      version: 'e2e',
      dataDir,
      radioBudget: 'both',
      z2mDataDir: path.join(dataDir, 'zigbee2mqtt'),
      zigbeeEnvFile: path.join(dataDir, 'zigbee.env'),
      mqtt: testBroker(),
      mqttBridges: true,
      zigbee,
      permitJoin: new PermitJoinService(zigbee, log, () => {}),
      aiRuns: new AiRunLog(db, events),
      mappings: new MappingLibrary({ db, settings, registry, log }),
    });
    await app.ready();

    const code = readFileSync(path.join(dataDir, 'pairing-code'), 'utf8').trim();
    const claim = await app.inject({
      method: 'POST',
      url: '/api/v1/pair',
      payload: { code, memberName: 'E2E' },
    });
    token = (claim.json() as { token: string }).token;
  }, 30_000);

  afterAll(async () => {
    await fake?.publishAsync('zigbee2mqtt/bridge/devices', '', { retain: true }).catch(() => {});
    await fake?.publishAsync('gethome/discovery/pool-pump/config', '', { retain: true }).catch(() => {});
    await fake?.endAsync().catch(() => {});
    await app?.close();
    await registry?.stop();
    await handle?.close();
  });

  it('discovers the Zigbee fleet and the MQTT convention device over the broker', async () => {
    // Two adapters fill this list and `registry.start()` starts them in turn,
    // so a bare count is met by the Zigbee flood on its own — sixteen fixtures
    // against the ten this used to ask for — while the convention device
    // behind the second adapter is still arriving. A gate something else can
    // satisfy never holds open the race it exists for: on a loaded runner this
    // read exactly the sixteen Zigbee devices and no Pool pump. So wait for
    // the fleet the test is named for — the Zigbee half by count, so adding a
    // fixture cannot quietly shrink the wait, and the convention device by
    // name, since it is the one that arrives last and from somewhere else.
    await waitFor(
      () =>
        registry.listDevices().length >= fleet.length + 1 &&
        registry.listDevices().some((device) => device.name === 'Pool pump'),
      8000,
      'the Zigbee fleet and the convention device',
    );
    const list = await devices();
    const names = list.map((device) => device.name);
    expect(names).toContain('Desk lamp');
    expect(names).toContain('Radiator valve');
    expect(names).toContain('Pool pump');
    // Coordinator is filtered.
    expect(names).not.toContain('Coordinator');
  });

  it('relays Zigbee state payloads into canonical typed state', async () => {
    await fake.publishAsync(
      'zigbee2mqtt/Desk lamp',
      JSON.stringify({ state: 'ON', brightness: 203, color_temp: 370, linkquality: 80 }),
    );
    await waitFor(() => {
      const lamp = registry.listDevices().find((device) => device.name === 'Desk lamp');
      return lamp?.endpoints[0]?.state.onOff === true;
    });
    const lamp = (await devices()).find((device) => device.name === 'Desk lamp')!;
    expect(lamp.endpoints[0]!.state).toMatchObject({
      onOff: true,
      level: { current: 203 },
      colorTemperature: { mireds: 370, minMireds: 250, maxMireds: 454 },
    });
  });

  it('routes a canonical command out as a Zigbee2MQTT /set publish', async () => {
    const lamp = (await devices()).find((device) => device.name === 'Desk lamp')!;
    observed.length = 0;
    const response = await app.inject({
      method: 'POST',
      url: `/api/v1/devices/${lamp.id}/endpoints/1/commands`,
      headers: auth(),
      payload: { type: 'setLevel', level: 128, transitionDs: 10 },
    });
    expect(response.statusCode).toBe(202);
    await waitFor(() => observed.some((message) => message.topic === 'zigbee2mqtt/Desk lamp/set'));
    const set = observed.find((message) => message.topic === 'zigbee2mqtt/Desk lamp/set')!;
    expect(JSON.parse(set.payload)).toEqual({ brightness: 128, transition: 1 });
  });

  it('round-trips the MQTT convention device: state in, command out', async () => {
    await fake.publishAsync(
      'gethome/device/pool-pump/state',
      JSON.stringify({ onOff: true, power: { activeMilliwatts: 740_000 } }),
      { retain: true },
    );
    await waitFor(() => {
      const pump = registry.listDevices().find((device) => device.name === 'Pool pump');
      return pump?.endpoints[0]?.state.onOff === true;
    });

    const pump = (await devices()).find((device) => device.name === 'Pool pump')!;
    expect(pump.endpoints[0]!.state).toMatchObject({ onOff: true, power: { activeMilliwatts: 740_000 } });

    observed.length = 0;
    await app.inject({
      method: 'POST',
      url: `/api/v1/devices/${pump.id}/endpoints/1/commands`,
      headers: auth(),
      payload: { type: 'power', on: false },
    });
    await waitFor(() => observed.some((message) => message.topic === 'gethome/device/pool-pump/set'));
    const set = observed.find((message) => message.topic === 'gethome/device/pool-pump/set')!;
    expect(JSON.parse(set.payload)).toEqual({ type: 'power', on: false });
  });

  it('routes a controller switch and its independent children through the same API as a phone', async () => {
    const root = 'gethome/device/e2e-bus/bridge';
    const child = (id: string) => registry.listDevices().find((device) => device.externalId === `e2e-bus/${id}`);
    const parent = () => registry.listDevices().find((device) => device.externalId === 'e2e-bus');
    const report = (name: string, ep: number) => JSON.stringify({
      config: { name, endpoints: [{ endpointId: ep, deviceKind: 'light', capabilities: ['onOff'], primary: 'onOff' }] },
      states: [{ endpointId: ep, state: { onOff: true } }],
    });
    const status = (enabled: boolean) => fake.publishAsync(root, JSON.stringify({ name: 'Hall controller', host: 'pi.local', enabled, online: ['a', 'b'] }), { retain: true });
    const send = (deviceId: string, ep: number, on: boolean) => app.inject({
      method: 'POST', url: `/api/v1/devices/${deviceId}/endpoints/${ep}/commands`, headers: auth(), payload: { type: 'power', on },
    });
    await fake.subscribeAsync(`${root}/+/set/+`);
    try {
      expect((await app.inject({ method: 'GET', url: '/api/v1/hub' })).json()).toMatchObject({ mqtt: { bridges: true } });
      await fake.publishAsync(`${root}/a`, report('Hall 1', 2), { retain: true });
      await status(true);
      await fake.publishAsync(`${root}/b`, report('Hall 2', 1), { retain: true });
      await waitFor(() => !!child('a')?.online && !!child('b')?.online && parent()?.endpoints[0]?.state.onOff === true);
      const [a, b, control] = [child('a')!.id, child('b')!.id, parent()!.id];
      expect(a).not.toEqual(b);
      expect((await devices()).find((device) => device.id === control)).toMatchObject({
        program: { host: 'pi.local', mqttBridge: true },
      });
      expect(child('a')?.program).toBeNull();
      expect((await devices()).find((device) => device.id === a)).toMatchObject({
        externalId: 'e2e-bus/a', adapter: 'mqtt', endpoints: [{ endpointId: 2, state: { onOff: true } }],
      });
      observed.length = 0;
      expect((await send(a, 2, false)).statusCode).toBe(202);
      await waitFor(() => observed.some(({ topic }) => topic === `${root}/a/set/2`));
      expect(observed.filter(({ topic }) => topic.startsWith(root))).toEqual([
        { topic: `${root}/a/set/2`, payload: '{"type":"power","on":false}' },
      ]);
      expect((await send(control, 1, false)).statusCode).toBe(202);
      await waitFor(() => observed.some(({ topic }) => topic === 'gethome/device/e2e-bus/set'));
      await status(false);
      await waitFor(() => child('a')?.online === false && child('b')?.online === false && parent()?.endpoints[0]?.state.onOff === false);
      expect((await send(a, 2, true)).statusCode).toBe(409);
      await fake.publishAsync(`${root}/a`, report('Hall 1', 2).replace('"onOff":true', '"onOff":false'));
      await fake.publishAsync(`${root}/bad`, report('Invalid endpoint', 65536));
      expect((await send(control, 1, true)).statusCode).toBe(202);
      await status(true);
      await waitFor(() => !!child('a')?.online && !!child('b')?.online);
      expect([child('a')!.id, child('b')!.id]).toEqual([a, b]);
      expect(child('a')?.endpoints[0]?.state.onOff).toBe(true);
      expect(child('bad')).toBeUndefined();
      await fake.publishAsync(root, 'offline', { retain: true });
      await waitFor(() => !child('a')?.online && !child('b')?.online && !parent()?.online);
      expect((await send(control, 1, true)).statusCode).toBe(409);

      // The will has replaced the complete status. Restart without the
      // service, so only the broker can tell the registry this is a bridge.
      await registry.stop();
      await registry.start();
      await waitFor(() => parent()?.program?.mqttBridge === true, 8000, 'offline controller identity');
      expect((await devices()).find((device) => device.id === control)).toMatchObject({
        online: false, program: { host: 'pi.local', mqttBridge: true },
      });
      expect([child('a')?.online, child('b')?.online]).toEqual([false, false]);
      expect((await send(control, 1, true)).statusCode).toBe(409);

      await status(true);
      await waitFor(() => parent()?.online === true);
      await registry.removeDevice(a);
      await fake.publishAsync(`${root}/a`, report('Hall 1', 2), { retain: true });
      await registry.removeDevice(control);
      await waitFor(() => !parent() && child('b')?.online === false);
      expect(child('b')?.id).toBe(b);
      await fake.publishAsync(`${root}/b`, '', { retain: true });
      await waitFor(() => !child('b'));
      expect(child('a')).toBeUndefined();
    } finally {
      for (const suffix of ['/a', '/b', '/a/removed', '-info', '']) await fake.publishAsync(root + suffix, '', { retain: true });
    }
  });

  it('tracks availability topics', async () => {
    await fake.publishAsync('zigbee2mqtt/Desk lamp/availability', 'offline');
    await waitFor(() => {
      const lamp = registry.listDevices().find((device) => device.name === 'Desk lamp');
      return lamp?.online === false;
    });
    await fake.publishAsync('zigbee2mqtt/Desk lamp/availability', 'online');
    await waitFor(() => {
      const lamp = registry.listDevices().find((device) => device.name === 'Desk lamp');
      return lamp?.online === true;
    });
  });

  it('splits a two-channel relay into endpoints and addresses each channel', async () => {
    const relay = (await devices()).find((device) => device.name === 'Hallway relay')!;
    expect(relay.endpoints.map((endpoint) => endpoint.endpointId)).toEqual([1, 2]);

    await fake.publishAsync('zigbee2mqtt/Hallway relay', JSON.stringify({ state_l1: 'ON', state_l2: 'OFF', power: 3.5 }));
    await waitFor(() => {
      const current = registry.listDevices().find((device) => device.name === 'Hallway relay');
      return current?.endpoints.find((endpoint) => endpoint.endpointId === 2)?.state.onOff === false;
    });
    const current = registry.listDevices().find((device) => device.name === 'Hallway relay')!;
    expect(current.endpoints.find((endpoint) => endpoint.endpointId === 1)?.state.onOff).toBe(true);
    expect(current.endpoints.find((endpoint) => endpoint.endpointId === 1)?.state.power?.activeMilliwatts).toBe(3500);

    observed.length = 0;
    await app.inject({
      method: 'POST',
      url: `/api/v1/devices/${relay.id}/endpoints/2/commands`,
      headers: auth(),
      payload: { type: 'power', on: true },
    });
    await waitFor(() => observed.some((message) => message.topic === 'zigbee2mqtt/Hallway relay/set'));
    const set = observed.find((message) => message.topic === 'zigbee2mqtt/Hallway relay/set')!;
    expect(JSON.parse(set.payload)).toEqual({ state_l2: 'ON' });
  });

  it('stamps event.at on MQTT convention presses that arrive without one', async () => {
    await fake.publishAsync(
      'gethome/discovery/doorbell/config',
      JSON.stringify({
        name: 'Doorbell button',
        endpoints: [{ endpointId: 1, deviceKind: 'remote', capabilities: ['event', 'battery'], primary: 'event' }],
      }),
      { retain: true },
    );
    await waitFor(() => registry.listDevices().some((device) => device.name === 'Doorbell button'));

    await fake.publishAsync(
      'gethome/device/doorbell/state',
      JSON.stringify({ event: { action: 'double', button: 'main', gesture: 'double' } }),
    );
    await waitFor(() => {
      const doorbell = registry.listDevices().find((device) => device.name === 'Doorbell button');
      return doorbell?.endpoints[0]?.state.event?.gesture === 'double';
    });
    const doorbell = registry.listDevices().find((device) => device.name === 'Doorbell button')!;
    expect(typeof doorbell.endpoints[0]!.state.event?.at).toBe('number');

    await fake.publishAsync('gethome/discovery/doorbell/config', '', { retain: true }).catch(() => {});
  });

  it('derives a camera from the camera topic, and no address ever reaches GET /devices', async () => {
    await fake.publishAsync(
      'gethome/discovery/porch-cam/config',
      JSON.stringify({
        name: 'Porch camera',
        endpoints: [{ endpointId: 1, deviceKind: 'camera', capabilities: ['onOff'], primary: 'onOff' }],
      }),
      { retain: true },
    );
    await fake.publishAsync(
      'gethome/device/porch-cam/camera',
      JSON.stringify({
        streams: [
          { id: 'still', kind: 'snapshot', url: 'http://192.168.1.31/snapshot' },
          { id: 'live', kind: 'mjpeg', url: 'http://192.168.1.31:81/stream' },
        ],
      }),
      { retain: true },
    );
    const porch = () => registry.listDevices().find((device) => device.externalId === 'porch-cam');
    await waitFor(() => porch()?.endpoints[0]?.capabilities.includes('camera') === true, 8000, 'the porch camera’s camera capability');
    await waitFor(() => porch()?.endpoints[0]?.state.camera?.streams.length === 2, 8000, 'the porch camera’s two streams');
    const body = (await app.inject({ method: 'GET', url: '/api/v1/devices', headers: { authorization: `Bearer ${token}` } })).body;
    expect(body).toContain('"camera"');
    expect(body).not.toContain('http://');
  });

  it('shows a device that says it is a program on the wire, and learns it again from the broker', async () => {
    // The camera from the test before says it is a program, with a key this
    // hub has never heard of beside the one it reads.
    await fake.publishAsync(
      'gethome/device/porch-cam/program',
      JSON.stringify({ host: 'nuc.local', runtime: 'python' }),
      { retain: true },
    );
    const porch = () => registry.listDevices().find((device) => device.externalId === 'porch-cam');
    await waitFor(() => porch()?.program?.host === 'nuc.local', 8000, 'the porch camera saying it is a program');
    const wire = async () =>
      (
        (await app.inject({ method: 'GET', url: '/api/v1/devices', headers: auth() })).json() as Array<
          Record<string, unknown>
        >
      ).map((device) => ({ name: device.name, program: 'program' in device ? device.program : 'absent' }));
    const list = await wire();
    expect(list.find((device) => device.name === 'Porch camera')?.program).toEqual({ host: 'nuc.local' });
    // And nothing else in the home carries the key: not the board beside it on
    // the same broker, and not one Zigbee device.
    const others = list.filter((device) => device.name !== 'Porch camera');
    expect(others.length).toBeGreaterThanOrEqual(fleet.length + 1);
    expect(others.filter((device) => device.program !== 'absent')).toEqual([]);
    expect(list.find((device) => device.name === 'Pool pump')?.program).toBe('absent');

    // A hub starting now is handed the retained document and the retained
    // program topic in the broker's own order, and ends at the same answer.
    const heard: AdapterDeviceDescriptor[] = [];
    const bus: AdapterBus = {
      deviceUpserted: (descriptor) => heard.push(descriptor),
      deviceRemoved: () => {},
      stateChanged: () => {},
      reachabilityChanged: () => {},
      radioReachabilityChanged: () => {},
      commandFailed: () => {},
      activity: () => {},
    };
    const fresh = new MqttAdapter({ mqttUrl: MQTT_URL, log });
    await fresh.start(bus);
    try {
      await waitFor(
        () => heard.filter((descriptor) => descriptor.externalId === 'porch-cam').at(-1)?.program?.host === 'nuc.local',
        8000,
        'a freshly started adapter learning the program from the broker',
      );
      expect(heard.filter((descriptor) => descriptor.externalId === 'pool-pump').every((descriptor) => !('program' in descriptor))).toBe(true);
    } finally {
      await fresh.stop();
    }

    // Taken back with an empty retained payload: hardware again.
    await fake.publishAsync('gethome/device/porch-cam/program', '', { retain: true });
    await waitFor(() => porch()?.program === null, 8000, 'the porch camera taking it back');
    expect((await wire()).find((device) => device.name === 'Porch camera')?.program).toBe('absent');

    // Said again, so the deletion below has a retained program topic to clear.
    await fake.publishAsync('gethome/device/porch-cam/program', JSON.stringify({ host: 'nuc.local' }), { retain: true });
    await waitFor(() => porch()?.program?.host === 'nuc.local', 8000, 'the porch camera saying it again');
  });

  it('deletes an MQTT device for good: its retained topics are cleared and it stays gone', async () => {
    const porch = registry.listDevices().find((device) => device.externalId === 'porch-cam');
    expect(porch, 'the camera from the test before').toBeDefined();
    const deleted = await app.inject({
      method: 'DELETE',
      url: `/api/v1/devices/${porch!.id}`,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(deleted.statusCode).toBe(204);
    await waitFor(() => !registry.listDevices().some((device) => device.externalId === 'porch-cam'), 8000, 'the camera leaving');

    // Somebody subscribing now is handed nothing retained for it.
    const probe = await mqtt.connectAsync(MQTT_URL);
    const retained: string[] = [];
    probe.on('message', (topic, payload) => {
      if (payload.length > 0) retained.push(topic);
    });
    await probe.subscribeAsync([
      'gethome/discovery/porch-cam/config',
      'gethome/device/porch-cam/camera',
      'gethome/device/porch-cam/program',
    ]);
    await new Promise((resolve) => setTimeout(resolve, 400));
    await probe.endAsync();
    expect(retained).toEqual([]);

    // And the hub coming back finds nothing to bring it back with.
    await mqttAdapter.stop();
    await mqttAdapter.start(registry);
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(registry.listDevices().some((device) => device.externalId === 'porch-cam')).toBe(false);

    // One removal, recorded once — our own empty config echoing back is not a
    // second — and in the name of whoever asked for it.
    const feed = (
      await app.inject({ method: 'GET', url: '/api/v1/activity?limit=50', headers: { authorization: `Bearer ${token}` } })
    ).json() as Array<{ kind: string; message: string; data?: { deviceName?: string; memberName?: string } }>;
    const removals = feed.filter((row) => row.kind === 'device.removed' && row.data?.deviceName === 'Porch camera');
    expect(removals).toHaveLength(1);
    expect(removals[0]).toMatchObject({ message: 'E2E removed Porch camera.', data: { memberName: 'E2E' } });
  });

  it('exposes device settings as generic custom fields and writes them back', async () => {
    // The TRV's child_lock (a settable binary) and preset (a settable enum)
    // have no typed capability — they surface as generic custom fields.
    const trv = (await devices()).find((device) => device.name === 'Radiator valve')!;
    const endpoint = trv.endpoints[0]!;
    expect(endpoint.capabilities).toContain('custom');
    const custom = endpoint.state.custom as {
      fields?: Array<{ id: string; control: string; settable: boolean }>;
      values?: Record<string, unknown>;
    };
    const fieldIds = (custom.fields ?? []).map((field) => field.id);
    expect(fieldIds).toContain('child_lock');
    expect(fieldIds).toContain('preset');

    // A state report populates the field values.
    await fake.publishAsync('zigbee2mqtt/Radiator valve', JSON.stringify({ child_lock: 'LOCK', preset: 'eco' }));
    await waitFor(() => {
      const current = registry.listDevices().find((device) => device.name === 'Radiator valve');
      return (current?.endpoints[0]?.state.custom?.values as Record<string, unknown>)?.preset === 'eco';
    });

    // Writing a field goes out on its own property, translating the toggle.
    observed.length = 0;
    await app.inject({
      method: 'POST',
      url: `/api/v1/devices/${trv.id}/endpoints/1/commands`,
      headers: auth(),
      payload: { type: 'setCustomField', fieldId: 'child_lock', value: false },
    });
    await waitFor(() => observed.some((message) => message.topic === 'zigbee2mqtt/Radiator valve/set'));
    const set = observed.find((message) => message.topic === 'zigbee2mqtt/Radiator valve/set')!;
    expect(JSON.parse(set.payload)).toEqual({ child_lock: 'UNLOCK' });
  });

  it('runs the IR blaster flow: learn → capture → save → send', async () => {
    const current = () => registry.listDevices().find((device) => device.name === 'Living room IR');
    const irState = () => current()?.endpoints.find((endpoint) => endpoint.endpointId === 1)?.state.irRemote;

    await waitFor(() => current() !== undefined);
    const device = current()!;
    expect(device.endpoints[0]!.capabilities).toContain('irRemote');
    // The library base is seeded even before anything is learned.
    expect(irState()).toEqual({ learning: false, commands: [] });

    // `HubCommand` rather than `unknown`: the intents below are the contract
    // this suite exists to prove, so a typo in one should be a compile error
    // and not a 400 nobody reads.
    const command = (payload: HubCommand) =>
      app.inject({
        method: 'POST',
        url: `/api/v1/devices/${device.id}/endpoints/1/commands`,
        headers: auth(),
        payload,
      });
    const lastSet = () =>
      observed.filter((message) => message.topic === 'zigbee2mqtt/Living room IR/set').at(-1);

    // Enter learn mode → publishes learn_ir_code, reflects the flag.
    observed.length = 0;
    await command({ type: 'irLearn', on: true });
    await waitFor(() => lastSet() !== undefined);
    expect(JSON.parse(lastSet()!.payload)).toEqual({ learn_ir_code: 'ON' });
    await waitFor(() => irState()?.learning === true);

    // The device captures a code off a physical remote.
    await fake.publishAsync('zigbee2mqtt/Living room IR', JSON.stringify({ learned_ir_code: 'RAW_TV_POWER==' }));
    await waitFor(() => irState()?.pendingCode === 'RAW_TV_POWER==');
    expect(irState()?.learning).toBe(false);

    // Name and save it.
    await command({ type: 'irSaveLearned', name: 'TV Power' });
    await waitFor(() => (irState()?.commands.length ?? 0) === 1);
    const saved = irState()!.commands[0]!;
    expect(saved.name).toBe('TV Power');
    expect(saved.code).toBe('RAW_TV_POWER==');
    expect(irState()?.pendingCode).toBeUndefined();

    // Send it → the opaque blob goes out on ir_code_to_send.
    observed.length = 0;
    await command({ type: 'irSend', commandId: saved.id });
    await waitFor(() => lastSet() !== undefined);
    expect(JSON.parse(lastSet()!.payload)).toEqual({ ir_code_to_send: 'RAW_TV_POWER==' });

    // Rename, then delete — the library reflects both.
    await command({ type: 'irRenameCommand', commandId: saved.id, name: 'Telly' });
    await waitFor(() => irState()?.commands[0]?.name === 'Telly');
    await command({ type: 'irDeleteCommand', commandId: saved.id });
    await waitFor(() => (irState()?.commands.length ?? 0) === 0);
  });

  it('serves a remote with its button inventory and relays presses as events', async () => {
    // The inventory is seeded at adoption, before any press.
    await waitFor(() => {
      const remote = registry.listDevices().find((device) => device.name === 'Bedside remote');
      return (remote?.endpoints[0]?.state.event?.buttons?.length ?? 0) === 3;
    });

    await fake.publishAsync('zigbee2mqtt/Bedside remote', JSON.stringify({ action: 'double_left', battery: 97 }));
    await waitFor(() => {
      const remote = registry.listDevices().find((device) => device.name === 'Bedside remote');
      return remote?.endpoints[0]?.state.event?.gesture === 'double';
    });
    const remote = (await devices()).find((device) => device.name === 'Bedside remote')!;
    expect(remote.endpoints[0]!.capabilities).toContain('event');
    expect(remote.endpoints[0]!.state).toMatchObject({
      event: { action: 'double_left', button: 'left', gesture: 'double' },
      battery: { percent: 97 },
    });
  });
});
