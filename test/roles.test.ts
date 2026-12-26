import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { pino } from 'pino';
import WebSocket from 'ws';
import type { FastifyInstance } from 'fastify';
import { buildServer } from '../src/api/server.js';
import { HubEventBus } from '../src/core/bus.js';
import { ActivityService } from '../src/core/activity.js';
import { PairingService } from '../src/core/pairing.js';
import { SettingsService } from '../src/core/settings.js';
import { DeviceRegistry } from '../src/core/registry.js';
import { PermitJoinService } from '../src/core/permit-join.js';
import { AiRunLog } from '../src/core/ai-runs.js';
import { MqttObserver } from '../src/core/mqtt-observer.js';
import { MappingLibrary } from '../src/ai/library.js';
import { BUILTIN_ROLES, PERMISSION_KEYS, type RoleWire } from '../src/core/access.js';
import type { HubWifiView } from '../src/core/device-network.js';
import type { AdapterBus, ProtocolAdapter } from '../src/adapters/adapter.js';
import type { HubCommand } from '../src/schema/index.js';
import {
  startedAutomations,
  bootedHome,
  loadedAccess,
  loadedFavorites,
  openTestDb,
  resetDb,
  startedHistory,
  testBroker,
  testPortraits,
} from './helpers/db.js';

const handle = await openTestDb();
const log = pino({ level: 'silent' });

class FakeAdapter implements ProtocolAdapter {
  readonly id = 'mqtt' as const;
  bus: AdapterBus | null = null;
  executed: Array<{ externalId: string; endpointId: number; command: HubCommand }> = [];
  async start(bus: AdapterBus) {
    this.bus = bus;
  }
  async stop() {}
  async execute(externalId: string, endpointId: number, command: HubCommand) {
    this.executed.push({ externalId, endpointId, command });
  }
}

interface MemberRow {
  id: string;
  name: string;
  role: string;
  roleId: string | null;
  roleName: string | null;
  isSelf?: boolean;
}

describe.skipIf(!handle)('roles and permissions', () => {
  const db = handle?.db!;
  let app: FastifyInstance;
  let adapter: FakeAdapter;
  let registry: DeviceRegistry;
  let events: HubEventBus;
  let dataDir: string;
  let port: number;
  /**
   * The broker tap, never connected: `ingest` is its test seam, as in
   * `test/mqtt-observer.test.ts`, so a frame can be put on the `mqtt` stream
   * without a broker. Attaching it only starts a connection to a closed port.
   */
  let observer: MqttObserver;

  let ownerToken: string;
  let memberToken: string;
  let memberId: string;
  let ownerId: string;
  let guestToken: string;
  let guestId: string;
  let deviceId: string;
  let roomId: string;
  /** What the hub knows of its own Wi-Fi — nothing, until a test says. */
  let hubWifi: HubWifiView | undefined;

  const auth = (token: string) => ({ authorization: `Bearer ${token}` });
  const roleId = async (key: string): Promise<string> => {
    const roles = (
      await app.inject({ method: 'GET', url: '/api/v1/roles', headers: auth(ownerToken) })
    ).json() as RoleWire[];
    const role = roles.find((entry) => entry.key === key);
    if (!role) throw new Error(`no role ${key}`);
    return role.id;
  };

  /** Mint an invite for a role and claim it, returning the new member's token. */
  const join = async (name: string, key: string): Promise<{ token: string; id: string }> => {
    const invite = await app.inject({
      method: 'POST',
      url: '/api/v1/invites',
      headers: auth(ownerToken),
      payload: { roleId: await roleId(key) },
    });
    expect(invite.statusCode).toBe(201);
    const { code } = invite.json() as { code: string };
    const joined = await app.inject({
      method: 'POST',
      url: '/api/v1/pair',
      payload: { code, memberName: name },
    });
    expect(joined.statusCode).toBe(200);
    const body = joined.json() as { token: string; member: { id: string } };
    return { token: body.token, id: body.member.id };
  };

  beforeAll(async () => {
    await resetDb(db);
    dataDir = mkdtempSync(path.join(tmpdir(), 'gethome-roles-'));
    events = new HubEventBus();
    const activity = new ActivityService(db, events);
    const access = await loadedAccess(db, events);
    const pairing = new PairingService(db, dataDir, log, access);
    await pairing.boot();
    adapter = new FakeAdapter();
    registry = new DeviceRegistry(db, events, activity, log);
    registry.registerAdapter(adapter);
    await registry.start();
    const settings = new SettingsService(db, Buffer.alloc(32).toString('base64'));
    observer = new MqttObserver({
      mqttUrl: 'mqtt://127.0.0.1:1',
      z2mBaseTopic: 'zigbee2mqtt',
      log,
      onFrame: (frame) => events.emit('mqttFrame', frame),
    });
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
      hubId: 'hub-roles-test',
      home: await bootedHome(db, 'Roles Hub'),
      version: '0.1.0-test',
      dataDir,
      radioBudget: 'one',
      z2mDataDir: path.join(dataDir, 'zigbee2mqtt'),
      zigbeeEnvFile: path.join(dataDir, 'zigbee.env'),
      mqtt: testBroker(),
      permitJoin: new PermitJoinService(undefined, log, () => {}),
      aiRuns: new AiRunLog(db, events),
      mappings: new MappingLibrary({ db, settings, registry, log }),
      hubWifi: () => hubWifi,
      mqttObserver: observer,
    });
    // A real socket is needed for the `access` frame test, and `inject` gives
    // no port. Everything else uses `inject`.
    await app.listen({ port: 0, host: '127.0.0.1' });
    const address = app.server.address();
    port = typeof address === 'object' && address ? address.port : 0;

    // Claim as owner, then admit one Member and one Guest.
    const code = readFileSync(path.join(dataDir, 'pairing-code'), 'utf8').trim();
    const claimed = await app.inject({
      method: 'POST',
      url: '/api/v1/pair',
      payload: { code, memberName: 'Georgy', deviceName: 'MacBook' },
    });
    ownerToken = (claimed.json() as { token: string }).token;
    ownerId = (claimed.json() as { member: { id: string } }).member.id;
    ({ token: memberToken, id: memberId } = await join('Anna', 'member'));
    ({ token: guestToken, id: guestId } = await join('Kolya', 'guest'));

    // One room and one device to act on.
    roomId = (
      await app.inject({
        method: 'POST',
        url: '/api/v1/rooms',
        headers: auth(ownerToken),
        payload: { name: 'Kitchen' },
      })
    ).json().id as string;
    adapter.bus!.deviceUpserted({
      adapter: 'mqtt',
      externalId: 'lamp-1',
      suggestedName: 'Desk lamp',
      endpoints: [{ endpointId: 1, deviceKind: 'light', capabilities: ['onOff'], primary: 'onOff' }],
    });
    await registry.flush();
    deviceId = registry.listDevices()[0]!.id;
  });

  afterAll(async () => {
    await observer.stop();
    await app.close();
    await handle?.close();
  });

  // ── The vocabulary ────────────────────────────────────────────────────────

  it('serves the permission catalog, so an app renders the hub’s own wording', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/permissions',
      headers: auth(guestToken),
    });
    expect(response.statusCode).toBe(200);
    const catalog = response.json() as Array<{ key: string; group: string; title: string; summary: string }>;
    expect(catalog.map((entry) => entry.key)).toEqual([...PERMISSION_KEYS]);
    // Every entry has to say something true, because an app one version behind
    // renders these strings rather than copy of its own.
    for (const entry of catalog) {
      expect(entry.title.length).toBeGreaterThan(0);
      expect(entry.summary.length).toBeGreaterThan(0);
    }
  });

  it('tells each caller who they are and what they may do', async () => {
    const asGuest = (
      await app.inject({ method: 'GET', url: '/api/v1/me', headers: auth(guestToken) })
    ).json() as { name: string; role: { key: string }; permissions: string[]; isOwner: boolean };
    expect(asGuest).toMatchObject({ name: 'Kolya', isOwner: false });
    expect(asGuest.role.key).toBe('guest');
    // A role with no keys at all: working the home and pinning your own
    // favorites are the floor, so there is nothing left for Guest to hold.
    expect(asGuest.permissions).toEqual([]);

    const asOwner = (
      await app.inject({ method: 'GET', url: '/api/v1/me', headers: auth(ownerToken) })
    ).json() as { permissions: string[]; isOwner: boolean };
    expect(asOwner.isOwner).toBe(true);
    expect(asOwner.permissions).toEqual([...PERMISSION_KEYS]);
  });

  // ── The claim this whole change rests on ──────────────────────────────────

  /**
   * The defaults are not a new policy — they are the old one, written down.
   *
   * `member` is, key for key, the routes that were `authed` before roles
   * existed, and the keys missing from it are the ones that were `ownerOnly`.
   * If this drifts, upgrading a hub silently changes what everybody in the
   * home can do, which is the one outcome this design must not have.
   *
   * `hub.update` is in the list for exactly that reason and not as a widening:
   * `POST /system/update` was `authed` when this branch met it, so a member who
   * could update yesterday still can. Guest is a role that did not exist, so it
   * takes nothing from anybody by arriving without it.
   */
  it('ships defaults that reproduce what the hub did before roles existed', async () => {
    const roles = (
      await app.inject({ method: 'GET', url: '/api/v1/roles', headers: auth(memberToken) })
    ).json() as RoleWire[];

    const member = roles.find((role) => role.key === 'member')!;
    expect(member.permissions).toEqual([
      'device.edit',
      'device.add',
      // Not something the hub did before roles — there were no cameras — and
      // on the household's own reading of who lives here: the person at the
      // door is looking at a phone. A migration adds it to hubs that already
      // exist, `hub.ai`'s path; the migration suite proves that half.
      'camera.view',
      'home.structure',
      'activity.read',
      'automation.manage',
      'hub.radio',
      'hub.update',
      // Newer than roles, and a Member default for the `hub.update` reason:
      // the person carrying the hub to its new home is rarely the Mac that
      // claimed it. `0017` adds it to hubs that already exist.
      'hub.wifi',
      // The one key in this row that `authed` never allowed, and it is here on
      // the same argument `hub.update` is: the owner is Studio's Mac, so a
      // member-only house could otherwise never add an AI key to its own hub.
      // A migration adds it to hubs that already exist; the suite below proves
      // that half.
      'hub.ai',
      // Newer than everything above, and on the same reading: the person who
      // wants their own software on the hub is the one standing in the house.
      // A key never holds more than its member, so this hands out nothing a
      // member does not already have. `0018` adds it to hubs that exist.
      'hub.apikeys',
    ]);
    // What the old `ownerOnly` guarded, minus the one key deliberately moved.
    for (const ownerOnly of [
      'device.remove',
      'home.rename',
      'member.invite',
      'member.remove',
      'role.manage',
      // Not what `ownerOnly` guarded — the broker had no password then — but
      // owner-only for a reason the others do not have: a credential that
      // leaves the building cannot be revoked by removing a member, so
      // handing one out defaults to the owner's call. See `BUILTIN_ROLES`.
      // (`hub.ai` used to be on this list and is a Member default now: it
      // spends money, which is a reason for care rather than for owner-only.)
      'hub.mqtt',
      'hub.mqtt.admin',
    ]) {
      expect(member.permissions).not.toContain(ownerOnly);
    }

    expect(roles.find((role) => role.key === 'guest')!.permissions).toEqual([]);
    expect(roles.map((role) => role.key)).toEqual(BUILTIN_ROLES.map((role) => role.key));
    // Everybody who was here is somewhere, and the counts say where.
    expect(roles.find((role) => role.key === 'owner')!.memberCount).toBe(1);
    expect(roles.find((role) => role.key === 'member')!.memberCount).toBe(1);
    expect(roles.find((role) => role.key === 'guest')!.memberCount).toBe(1);
  });

  // ── What a guest is ───────────────────────────────────────────────────────

  it('lets a guest work the lights', async () => {
    const response = await app.inject({
      method: 'POST',
      url: `/api/v1/devices/${deviceId}/endpoints/1/commands`,
      headers: auth(guestToken),
      payload: { type: 'power', on: true },
    });
    expect(response.statusCode).toBe(202);
    expect(adapter.executed.at(-1)?.command).toMatchObject({ type: 'power', on: true });
  });

  /**
   * A guest's own pin is part of the floor, which is why `PATCH /devices/:id`
   * is the one route whose permission check reads the body rather than sitting
   * in a preHandler. Guarding the whole route would take the kettle off the
   * guest's dashboard; guarding none of it would let them rename everybody's
   * devices.
   */
  it('lets a guest pin a device but not rename or move one', async () => {
    const pinned = await app.inject({
      method: 'PATCH',
      url: `/api/v1/devices/${deviceId}`,
      headers: auth(guestToken),
      payload: { favorite: true },
    });
    expect(pinned.statusCode).toBe(200);
    expect(pinned.json()).toMatchObject({ favorite: true });

    // `offlineExpected` is in this list rather than beside `favorite`: it
    // silences the home's own "needs attention" for **everybody**, so it is
    // the house's in exactly the way the name is, and a guest staying the
    // weekend has no business switching it off.
    for (const payload of [{ name: 'Not yours' }, { roomId }, { offlineExpected: true }]) {
      const refused = await app.inject({
        method: 'PATCH',
        url: `/api/v1/devices/${deviceId}`,
        headers: auth(guestToken),
        payload,
      });
      expect(refused.statusCode).toBe(403);
      expect(refused.json()).toMatchObject({ error: 'forbidden', permission: 'device.edit' });
    }

    // And the pin really was theirs alone.
    const ownerView = (
      await app.inject({ method: 'GET', url: '/api/v1/devices', headers: auth(ownerToken) })
    ).json() as Array<{ favorite: boolean }>;
    expect(ownerView[0]?.favorite).toBe(false);
  });

  it('refuses a guest the home’s shape, its name, and the network', async () => {
    // The payload column is `object | undefined`, not `unknown`: narrowing
    // `unknown` leaves `{} | null`, which is not an inject payload, and Fastify
    // then resolves `inject` to its chainable overload — so every
    // `response.statusCode` below silently stops being type-checked too.
    const cases: Array<[string, string, string, object | undefined]> = [
      ['POST', '/api/v1/rooms', 'home.structure', { name: 'Cellar' }],
      ['PATCH', `/api/v1/rooms/${roomId}`, 'home.structure', { name: 'Scullery' }],
      ['DELETE', `/api/v1/rooms/${roomId}`, 'home.structure', undefined],
      ['POST', '/api/v1/zones', 'home.structure', { name: 'Upstairs' }],
      ['PATCH', '/api/v1/home', 'home.rename', { name: 'Not yours' }],
      ['POST', '/api/v1/zigbee/permit-join', 'device.add', { seconds: 60 }],
      ['POST', '/api/v1/matter/commission', 'device.add', { pairingCode: '34970112332' }],
      // Cancelling is the same permission as starting, because the hub pairs
      // one accessory at a time: a member who cannot call off somebody else's
      // abandoned job cannot pair anything either until it times out. The
      // guard runs before the handler, so a job id that never existed still
      // proves the refusal.
      [
        'POST',
        '/api/v1/matter/commission/44444444-4444-4444-a444-444444444444/cancel',
        'device.add',
        undefined,
      ],
      // Looking around is the same act as adding, one step earlier — and it
      // drives a radio for a few seconds, which is on its own reason enough not
      // to leave it where anything could poll it.
      ['GET', '/api/v1/matter/discoverable', 'device.add', undefined],
      ['PUT', '/api/v1/settings/radio', 'hub.radio', { mode: 'matter' }],
      ['DELETE', `/api/v1/devices/${deviceId}`, 'device.remove', undefined],
      ['GET', '/api/v1/settings/ai', 'hub.ai', undefined],
      ['GET', '/api/v1/settings/mqtt', 'hub.mqtt', undefined],
      // A device's own account on the broker. Giving a board one is adding a
      // device, and so is reading who was given one; taking one away is what
      // removing a device does to it. The guard runs before the handler, so an
      // account that does not exist still proves the refusal. Both allowed
      // halves are in `test/mqtt-device-accounts-api.test.ts`, which has the
      // root script to apply them.
      ['GET', '/api/v1/mqtt/device-accounts', 'device.add', undefined],
      [
        'POST',
        '/api/v1/mqtt/device-accounts',
        'device.add',
        { deviceId: 'desk-light-x7k2q9' } as object,
      ],
      ['DELETE', '/api/v1/mqtt/device-accounts/desk-light-x7k2q9', 'device.remove', undefined],
      // Where the hub has been, and where it may go next. Reading the list is
      // the key too, not the floor: it names other people's homes. The guard
      // runs before the handler, so a network that does not exist still
      // proves the refusal.
      ['GET', '/api/v1/settings/wifi', 'hub.wifi', undefined],
      [
        'POST',
        '/api/v1/settings/wifi/networks',
        'hub.wifi',
        { ssid: 'Dacha', passphrase: 'correct horse' } as object,
      ],
      [
        'DELETE',
        '/api/v1/settings/wifi/networks/66666666-7777-8888-9999-000000000000',
        'hub.wifi',
        undefined,
      ],
      // Drawing a portrait spends the home's money, so it sits with the key it
      // spends; choosing which one everybody sees is an ordinary shared edit.
      [
        'POST',
        `/api/v1/devices/${deviceId}/portraits`,
        'hub.ai',
        {} as object,
      ],
      [
        'PATCH',
        `/api/v1/devices/${deviceId}/portraits`,
        'device.edit',
        { selected: null } as object,
      ],
      // The guard runs before the handler, so a portrait that does not exist
      // still proves the refusal — and every guarded route belongs in this
      // table, or a permission can be broken from one direction unnoticed.
      [
        'DELETE',
        '/api/v1/portraits/11111111-1111-4111-a111-111111111111',
        'device.edit',
        undefined,
      ],
      ['POST', '/api/v1/invites', 'member.invite', {}],
      ['GET', '/api/v1/roles', '', undefined],
      // A key for your own software is `hub.apikeys`, which Guest does not
      // hold — making one and changing one alike. Seeing your own keys (none,
      // here) is the floor, so somebody paused can still find and revoke theirs.
      ['POST', '/api/v1/api-keys', 'hub.apikeys', { name: 'Mine' } as object],
      [
        'PATCH',
        '/api/v1/api-keys/55555555-5555-4555-a555-555555555555',
        'hub.apikeys',
        { name: 'Renamed' } as object,
      ],
      ['GET', '/api/v1/api-keys', '', undefined],
      // Writing the rules the home runs by itself. **Pressing** one is
      // deliberately absent from this table: working the home is the floor, so
      // `POST /automations/:id/run` and `PUT …/active` take any token — see
      // the pair of tests below.
      ['POST', '/api/v1/automations', 'automation.manage', { name: 'x' } as object],
      [
        'PATCH',
        '/api/v1/automations/33333333-3333-4333-a333-333333333333',
        'automation.manage',
        { enabled: false } as object,
      ],
      [
        'DELETE',
        '/api/v1/automations/33333333-3333-4333-a333-333333333333',
        'automation.manage',
        undefined,
      ],
      ['POST', '/api/v1/automations/dry-run', 'automation.manage', { name: 'x' } as object],
      // Writing a rule in conversation needs `automation.manage` *and*
      // `hub.ai`, because it ends in a saved rule and spends the home's money.
      // The guard the route names first is the one a refusal reports.
      ['POST', '/api/v1/automations/chat', 'automation.manage', { message: 'hi' } as object],
      [
        'GET',
        '/api/v1/automations/chat/44444444-4444-4444-a444-444444444444',
        'automation.manage',
        undefined,
      ],
      // Stopping a round sits behind the key that started it, on each agent —
      // and so does asking a failed one again, which spends what it spends.
      [
        'POST',
        '/api/v1/automations/chat/44444444-4444-4444-a444-444444444444/stop',
        'automation.manage',
        undefined,
      ],
      [
        'POST',
        '/api/v1/automations/chat/44444444-4444-4444-a444-444444444444/retry',
        'automation.manage',
        { model: 'claude-opus-5-6' } as object,
      ],
      ['POST', '/api/v1/automations/templates/away', 'automation.manage', {} as object],
      // Making a panel in conversation ends in one on a page everybody sees, so
      // it takes the key that putting one there takes — and `hub.ai` besides.
      ['POST', '/api/v1/panels/agent/chat', 'device.edit', { message: 'hi' } as object],
      ['GET', '/api/v1/panels/agent/chats', 'device.edit', undefined],
      ['GET', '/api/v1/panels/agent/chat/44444444-4444-4444-a444-444444444444', 'device.edit', undefined],
      ['DELETE', '/api/v1/panels/agent/chat/44444444-4444-4444-a444-444444444444', 'device.edit', undefined],
      ['POST', '/api/v1/panels/agent/chat/44444444-4444-4444-a444-444444444444/messages', 'device.edit', { message: 'hi' } as object],
      ['POST', '/api/v1/panels/agent/chat/44444444-4444-4444-a444-444444444444/stop', 'device.edit', undefined],
      ['POST', '/api/v1/panels/agent/chat/44444444-4444-4444-a444-444444444444/retry', 'device.edit', { model: 'claude-opus-5-6' } as object],
      // **The assistant is `hub.ai` alone**, not `automation.manage`: asking
      // what the kitchen is doing and switching a lamp on is the floor, and a
      // conversation is guarded by the key it spends. Handing a job to the
      // automations agent is where `automation.manage` is asked, and it is
      // asked inside the tool — so a guest gets a sentence the model reads out
      // rather than a route that 403s at them.
      ['POST', '/api/v1/assistant/chat', 'hub.ai', { message: 'hi' } as object],
      ['GET', '/api/v1/assistant/chats', 'hub.ai', undefined],
      [
        'GET',
        '/api/v1/assistant/chat/44444444-4444-4444-a444-444444444444',
        'hub.ai',
        undefined,
      ],
      [
        'DELETE',
        '/api/v1/assistant/chat/44444444-4444-4444-a444-444444444444',
        'hub.ai',
        undefined,
      ],
      [
        'POST',
        '/api/v1/assistant/chat/44444444-4444-4444-a444-444444444444/stop',
        'hub.ai',
        undefined,
      ],
      [
        'POST',
        '/api/v1/assistant/chat/44444444-4444-4444-a444-444444444444/retry',
        'hub.ai',
        { model: 'claude-opus-5-6' } as object,
      ],
      // **Talking out loud is the same conversation by another route**, so it
      // takes the same key and nothing more — and there is now exactly one
      // route to guard. Client delegation makes no structured tool calls, so a
      // spoken request reaches the home through the ordinary message path; and
      // the hub's own sideband writes the transcript and reads the usage, so
      // the two routes the phone used for those are gone.
      ['POST', '/api/v1/assistant/voice/session', 'hub.ai', {} as object],
      ['PUT', '/api/v1/settings/timezone', 'automation.manage', { timezone: 'UTC' } as object],
      // Reading the home is the floor, and the rules are the home — including
      // what they are made of and why one fired.
      ['GET', '/api/v1/automations', '', undefined],
      ['GET', '/api/v1/automations/capabilities', '', undefined],
      ['GET', '/api/v1/automations/templates', '', undefined],
      ['GET', '/api/v1/settings/timezone', '', undefined],
      // What a run said to a provider is the home's AI, so it sits behind the
      // key it was spent with. The guard runs before the handler, so a run
      // that does not exist still proves the refusal.
      [
        'GET',
        '/api/v1/ai/runs/22222222-2222-4222-a222-222222222222/exchanges',
        'hub.ai',
        undefined,
      ],
      // A panel on a device's page is what everybody in the house sees there,
      // so installing or removing one is the rename's permission.
      [
        'PUT',
        `/api/v1/devices/${deviceId}/panels/panel`,
        'device.edit',
        { kind: 'web', title: 'Panel', files: [{ path: 'index.html', dataBase64: Buffer.from('<p>hi</p>').toString('base64') }] },
      ],
      ['DELETE', `/api/v1/devices/${deviceId}/panels/panel`, 'device.edit', undefined],
      // Going back, showing a draft and keeping what a chat showed change the
      // same page for the same people, and the home's own panels are the house's.
      ['POST', `/api/v1/devices/${deviceId}/panels/panel/restore`, 'device.edit', { version: 1 }],
      ['POST', `/api/v1/devices/${deviceId}/panels/panel/publish`, 'device.edit', undefined],
      ['DELETE', `/api/v1/devices/${deviceId}/panels/panel/draft`, 'device.edit', undefined],
      [
        'PUT',
        '/api/v1/panels/home/panel',
        'device.edit',
        { kind: 'web', title: 'Panel', files: [{ path: 'index.html', dataBase64: Buffer.from('<p>hi</p>').toString('base64') }] },
      ],
      ['DELETE', '/api/v1/panels/home/panel', 'device.edit', undefined],
      ['POST', '/api/v1/panels/home/panel/restore', 'device.edit', { version: 1 }],
      ['POST', '/api/v1/panels/home/panel/publish', 'device.edit', undefined],
      ['DELETE', '/api/v1/panels/home/panel/draft', 'device.edit', undefined],
      ['POST', '/api/v1/panels/chat/panel/keep', 'device.edit', { place: 'home' }],
      // A camera shows people, and Guest starts without it. The guard runs
      // before the handler, so a device with no camera still proves it.
      ['GET', `/api/v1/cameras/${deviceId}/1/live/snapshot`, 'camera.view', undefined],
      ['GET', `/api/v1/cameras/${deviceId}/1/live/mjpeg`, 'camera.view', undefined],
      // What the home keeps of the photos its drawings are made from is the
      // key that draws them (`photos/store.ts`) — switching it, deleting it and
      // seeing a drawing's photos. The guard runs before the handler, so a
      // picture that does not exist still proves the refusal.
      ['PUT', '/api/v1/photos/home', 'hub.ai', { room: true } as object],
      ['DELETE', '/api/v1/photos/home/room', 'hub.ai', undefined],
      ['GET', '/api/v1/room-pictures/33333333-3333-4333-a333-333333333333/photos', 'hub.ai', undefined],
      // And what is kept is the floor to read — the house, as any member
      // reads it — while your own chat photos are yours to switch.
      ['GET', '/api/v1/photos', '', undefined],
      // What the panels are, and the kit they are drawn with, is the floor.
      ['GET', '/api/v1/panels', '', undefined],
      ['GET', '/api/v1/panels/glances', '', undefined],
      ['GET', '/api/v1/panels/kit/1/kit.css', '', undefined],
      ['POST', '/api/v1/panels/check', '', { place: 'home', html: '<p>x</p>' }],
      ['PUT', '/api/v1/photos/mine', '', { chat: false } as object],
    ];
    for (const [method, url, permission, payload] of cases) {
      const response = await app.inject({
        method: method as 'GET',
        url,
        headers: auth(guestToken),
        ...(payload !== undefined ? { payload } : {}),
      });
      if (permission === '') {
        // Reading who is in the home, and in what capacity, is the floor.
        expect(response.statusCode, url).toBe(200);
        continue;
      }
      expect(response.statusCode, url).toBe(403);
      expect(response.json(), url).toMatchObject({ error: 'forbidden', permission });
    }
  });

  /**
   * The other half of the camera and panel rows above: a member gets past
   * both guards, and the panel a member installed is the floor to read — a
   * guest sees it on the device's page like everybody else.
   */
  it('lets a member at the cameras and the panels, and anybody read a panel', async () => {
    const camera = await app.inject({
      method: 'GET',
      url: `/api/v1/cameras/${deviceId}/1/live/snapshot`,
      headers: auth(memberToken),
    });
    // Past the guard: the refusal now is the device's, not the role's.
    expect(camera.statusCode).toBe(404);
    expect(camera.json()).toEqual({ error: 'camera_not_found' });

    const html = '<!doctype html><p>Hello</p>';
    const installed = await app.inject({
      method: 'PUT',
      url: `/api/v1/devices/${deviceId}/panels/hello`,
      headers: auth(memberToken),
      payload: { kind: 'web', title: 'Hello', files: [{ path: 'index.html', dataBase64: Buffer.from(html).toString('base64') }] },
    });
    expect(installed.statusCode).toBe(200);
    const read = await app.inject({
      method: 'GET',
      url: `/api/v1/devices/${deviceId}/panels/hello/files/index.html`,
      headers: auth(guestToken),
    });
    expect(read.statusCode).toBe(200);
    expect(read.body).toBe(html);
    const removed = await app.inject({
      method: 'DELETE',
      url: `/api/v1/devices/${deviceId}/panels/hello`,
      headers: auth(memberToken),
    });
    expect(removed.statusCode).toBe(204);
  });

  /**
   * The floor is what being a member *means*, and no role can take it away: a
   * member with nothing at all is a token that can only 401 behind an app with
   * nothing to draw.
   */
  it('leaves the floor standing for a guest', async () => {
    for (const url of ['/api/v1/home', '/api/v1/rooms', '/api/v1/zones', '/api/v1/devices', '/api/v1/members']) {
      const response = await app.inject({ method: 'GET', url, headers: auth(guestToken) });
      expect(response.statusCode, url).toBe(200);
    }
    const renamed = await app.inject({
      method: 'PATCH',
      url: '/api/v1/members/me',
      headers: auth(guestToken),
      payload: { name: 'Kolya’s iPad' },
    });
    expect(renamed.statusCode).toBe(200);
    expect(renamed.json()).toMatchObject({ name: 'Kolya’s iPad', roleName: 'Guest' });
  });

  // ── The activity log ──────────────────────────────────────────────────────

  /**
   * The other half of every guard row above: a permission with only a refusal
   * test can be broken by denying everybody. `hub.ai` is the one that moved in
   * this release, so it is the one worth spelling out — the phone in somebody's
   * hand has to be able to open the AI page it now has.
   */
  it('lets a member manage the home’s AI, and a guest neither read nor write it', async () => {
    const read = await app.inject({
      method: 'GET',
      url: '/api/v1/settings/ai',
      headers: auth(memberToken),
    });
    expect(read.statusCode).toBe(200);

    const written = await app.inject({
      method: 'PATCH',
      url: '/api/v1/settings/ai',
      headers: auth(memberToken),
      payload: { openaiApiKey: 'sk-proj-1234567890' },
    });
    expect(written.statusCode).toBe(200);
    expect(written.json()).toMatchObject({ providers: { openai: { hasKey: true } } });

    const refused = await app.inject({
      method: 'PATCH',
      url: '/api/v1/settings/ai',
      headers: auth(guestToken),
      payload: { enabled: false },
    });
    expect(refused.statusCode).toBe(403);
    expect(refused.json()).toMatchObject({ error: 'forbidden', permission: 'hub.ai' });

    // The same key covers reading what a run actually said, and a member has
    // to be able to open it — the refusal row above is only half the rule.
    const rounds = await app.inject({
      method: 'GET',
      url: '/api/v1/ai/runs/22222222-2222-4222-a222-222222222222/exchanges',
      headers: auth(memberToken),
    });
    expect(rounds.statusCode).toBe(200);
    expect(rounds.json()).toEqual([]);
  });

  /**
   * The allowed half of the voice routes, which the refusal table above cannot
   * prove on its own — a permission tested only one way can be broken by
   * denying everybody.
   *
   * There is one voice route left — the hub's own sideband writes the
   * transcript and reads the usage, so the two the phone used for those are
   * gone — and it is testable here because it gets as far as "this home has no
   * OpenAI key" without reaching a provider.
   */
  it('lets a member talk out loud, and says plainly when the home cannot', async () => {
    // Deterministically keyless, whatever an earlier case in this file stored:
    // the assertion below is about a *configuration* refusal, and a hub that
    // happens to have a key would go on to ask OpenAI and fail for a different
    // reason entirely.
    await app.inject({
      method: 'PATCH',
      url: '/api/v1/settings/ai',
      headers: auth(ownerToken),
      payload: { clear: 'openai' },
    });

    // Past the guard, and stopped by the thing that is actually missing. A
    // **409 is proof the member got past it** where a 403 would not be, and it
    // pins the fourth refusal code — the one genuinely new thing about this
    // surface: GPT-Live is OpenAI's and there is no substitute, so a home
    // answering perfectly well on Anthropic still cannot *speak* without a key
    // it may never have needed before.
    const opened = await app.inject({
      method: 'POST',
      url: '/api/v1/assistant/voice/session',
      headers: auth(memberToken),
      // The offer is required — Live has no client-secret path, so a session
      // is created by answering one — and the body is parsed before the key is
      // read, so omitting it would be a 400 rather than the refusal under test.
      payload: { sdp: 'v=0\r\no=- 0 0 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n' },
    });
    expect(opened.statusCode).toBe(409);
    expect(opened.json()).toMatchObject({ error: 'openai_not_configured' });
  });

  /**
   * What OpenAI refused, said in the hub's words rather than relayed.
   *
   * An account with no credit left used to reach the phone as OpenAI's own
   * sentence — "You have no credits remaining. Add credits to continue using
   * the API at https://platform.openai.com/settings/organization/billing/." —
   * which a phone cut off mid-URL in a header. The sentence is now the one a
   * failed chat round uses, and the kind rides beside it for an app that can
   * offer a way out by it. Only the dial to OpenAI is stubbed.
   */
  it('says what OpenAI refused a voice line for in the hub’s own words', async () => {
    await app.inject({
      method: 'PATCH',
      url: '/api/v1/settings/ai',
      headers: auth(ownerToken),
      payload: { openaiApiKey: 'sk-proj-1234567890' },
    });
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            error: {
              code: 'insufficient_quota',
              message:
                'You have no credits remaining. Add credits to continue using the API at https://platform.openai.com/settings/organization/billing/.',
            },
          }),
          { status: 429 },
        ),
      ),
    );
    try {
      const opened = await app.inject({
        method: 'POST',
        url: '/api/v1/assistant/voice/session',
        headers: auth(memberToken),
        payload: { sdp: 'v=0\r\no=- 0 0 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n' },
      });
      expect(opened.statusCode).toBe(502);
      expect(opened.json()).toEqual({
        error: 'voice_unavailable',
        detail: 'The voice couldn’t start: this home’s OpenAI account is out of credit.',
        failure: { provider: 'openai', kind: 'billing' },
      });

      // And with the code alone under a sentence that says nothing of credit,
      // which is read from the code rather than as a rate limit.
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(
          new Response(JSON.stringify({ error: { code: 'insufficient_quota', message: 'Request failed.' } }), {
            status: 429,
          }),
        ),
      );
      const coded = await app.inject({
        method: 'POST',
        url: '/api/v1/assistant/voice/session',
        headers: auth(memberToken),
        payload: { sdp: 'v=0\r\no=- 0 0 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n' },
      });
      expect(coded.statusCode).toBe(502);
      expect(coded.json()).toMatchObject({ failure: { provider: 'openai', kind: 'billing' } });
    } finally {
      vi.unstubAllGlobals();
      await app.inject({
        method: 'PATCH',
        url: '/api/v1/settings/ai',
        headers: auth(ownerToken),
        payload: { clear: 'openai' },
      });
    }
  });

  /**
   * The allowed half of the two stop routes. Nothing is running for an id the
   * hub holds no memory of, so a member gets the plain answer — and a 200 is
   * proof they got past the guard where the refusal table above holds a guest.
   */
  it('lets a member stop a round on either agent, and says when none is running', async () => {
    for (const surface of ['assistant', 'automations']) {
      const stop = await app.inject({
        method: 'POST',
        url: `/api/v1/${surface}/chat/44444444-4444-4444-a444-444444444444/stop`,
        headers: auth(memberToken),
      });
      expect(stop.statusCode, surface).toBe(200);
      expect(stop.json(), surface).toEqual({ stopped: false });
    }
  });

  it('does not ask device recognition’s switch before opening a voice line', async () => {
    // `ai_enabled` is recognition's switch alone. It used to be asked first
    // here, so a home that had switched recognition off heard `ai_disabled`
    // from the microphone. Keyless, so the answer that proves it is the
    // configuration refusal that sits *past* where that check stood.
    await app.inject({
      method: 'PATCH',
      url: '/api/v1/settings/ai',
      headers: auth(ownerToken),
      payload: { clear: 'openai', enabled: false },
    });

    const opened = await app.inject({
      method: 'POST',
      url: '/api/v1/assistant/voice/session',
      headers: auth(memberToken),
      payload: { sdp: 'v=0\r\no=- 0 0 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n' },
    });
    expect(opened.statusCode).toBe(409);
    expect(opened.json()).toMatchObject({ error: 'openai_not_configured' });

    // Back as it was, for whatever runs after this in the file.
    await app.inject({
      method: 'PATCH',
      url: '/api/v1/settings/ai',
      headers: auth(ownerToken),
      payload: { enabled: true },
    });
  });

  /**
   * `activity.read` narrows rather than refuses. A guest reading their own
   * actions is a working screen; a guest whose Recent feed 403s is a broken
   * one, and "what have I done in this house" is a fair question for anyone
   * standing in it.
   */
  it('shows a guest only their own lines, and everybody else the home’s', async () => {
    await app.inject({
      method: 'POST',
      url: `/api/v1/devices/${deviceId}/endpoints/1/commands`,
      headers: auth(memberToken),
      payload: { type: 'power', on: false },
    });
    await app.inject({
      method: 'POST',
      url: `/api/v1/devices/${deviceId}/endpoints/1/commands`,
      headers: auth(guestToken),
      payload: { type: 'power', on: true },
    });

    const asGuest = (
      await app.inject({ method: 'GET', url: '/api/v1/activity', headers: auth(guestToken) })
    ).json() as Array<{ memberId: string | null; message: string }>;
    expect(asGuest.length).toBeGreaterThan(0);
    expect(asGuest.every((row) => row.memberId === guestId)).toBe(true);

    const asMember = (
      await app.inject({ method: 'GET', url: '/api/v1/activity', headers: auth(memberToken) })
    ).json() as Array<{ memberId: string | null }>;
    expect(asMember.some((row) => row.memberId !== guestId)).toBe(true);
    expect(asMember.length).toBeGreaterThan(asGuest.length);
  });

  /**
   * The allowed half of `automation.manage`, and the line it draws.
   *
   * A permission with only a refusal test can be broken by denying everybody,
   * which is why every key needs both — and here the pair is the whole design:
   * **pressing** a rule is the floor and **writing** one is the permission, so
   * a guest arms the house and cannot rewrite what arming it does.
   */
  it('lets a guest press an automation and refuses to let them write one', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/automations',
      headers: auth(ownerToken),
      payload: {
        name: 'I am leaving',
        triggers: [{ kind: 'manual' }],
        actions: [{ kind: 'logActivity', message: 'Everyone out' }],
      },
    });
    expect(created.statusCode).toBe(201);
    const id = (created.json() as { id: string }).id;

    // Created switched off, always — the moment somebody can still look.
    expect((created.json() as { enabled: boolean }).enabled).toBe(false);
    await app.inject({
      method: 'PATCH',
      url: `/api/v1/automations/${id}`,
      headers: auth(ownerToken),
      payload: { enabled: true },
    });

    const pressed = await app.inject({
      method: 'POST',
      url: `/api/v1/automations/${id}/run`,
      headers: auth(guestToken),
    });
    expect(pressed.statusCode).toBe(202);

    const refused = await app.inject({
      method: 'PATCH',
      url: `/api/v1/automations/${id}`,
      headers: auth(guestToken),
      payload: { enabled: false },
    });
    expect(refused.statusCode).toBe(403);

    // The allowed half comes from an ordinary Member rather than by editing
    // the matrix: `automation.manage` is in the built-in set, so this asserts
    // the default as well as the guard, and leaves the shared log alone.
    const allowed = await app.inject({
      method: 'PATCH',
      url: `/api/v1/automations/${id}`,
      headers: auth(memberToken),
      payload: { enabled: false },
    });
    expect(allowed.statusCode).toBe(200);
    expect((allowed.json() as { enabled: boolean }).enabled).toBe(false);
  });

  // ── Editing the matrix ────────────────────────────────────────────────────

  it('grants a permission and takes it back, and says so in the log', async () => {
    const guestRole = await roleId('guest');
    const granted = await app.inject({
      method: 'PATCH',
      url: `/api/v1/roles/${guestRole}`,
      headers: auth(ownerToken),
      payload: { permissions: ['home.structure'] },
    });
    expect(granted.statusCode).toBe(200);

    const allowed = await app.inject({
      method: 'POST',
      url: '/api/v1/zones',
      headers: auth(guestToken),
      payload: { name: 'Upstairs' },
    });
    expect(allowed.statusCode).toBe(201);

    await app.inject({
      method: 'PATCH',
      url: `/api/v1/roles/${guestRole}`,
      headers: auth(ownerToken),
      payload: { permissions: ['activity.read'] },
    });
    const refused = await app.inject({
      method: 'POST',
      url: '/api/v1/zones',
      headers: auth(guestToken),
      payload: { name: 'Cellar' },
    });
    expect(refused.statusCode).toBe(403);

    const log = (
      await app.inject({ method: 'GET', url: '/api/v1/activity', headers: auth(ownerToken) })
    ).json() as Array<{ kind: string; message: string }>;
    // A sentence, and deliberately not the diff: this log is read a week later.
    expect(log.filter((row) => row.kind === 'role.changed').length).toBe(2);
    expect(log.find((row) => row.kind === 'role.changed')?.message).toBe(
      'Georgy changed what Guest can do.',
    );
  });

  /**
   * The broker credentials, both halves.
   *
   * A permission with only a refusal test can be broken by denying everybody,
   * and here that failure has a second shape worth pinning: `hub.mqtt.admin`
   * is an *addition* to `hub.mqtt` rather than a second door, so a member who
   * has been granted the base key must get the limited account and must not
   * get the hub's own one. Handing out the full-access password to somebody
   * the home only meant to let wire up a devboard is the whole thing this
   * split exists to prevent.
   *
   * It has to sit *below* the test that counts `role.changed` rows: that one
   * asserts an exact total over the whole log, so any test which edits a role
   * before it makes it fail on a number rather than on anything real.
   */
  it('gives an owner both broker accounts and a granted member only the safe one', async () => {
    const asOwner = (
      await app.inject({
        method: 'GET',
        url: '/api/v1/settings/mqtt',
        headers: auth(ownerToken),
      })
    ).json() as {
      requiresPassword: boolean;
      host: string;
      port: number;
      accounts: Array<{ id: string; username: string; password: string; recommended: boolean }>;
    };
    expect(asOwner.requiresPassword).toBe(true);
    expect(asOwner.port).toBe(1883);
    expect(asOwner.accounts.map((account) => account.id)).toEqual(['integrations', 'hub']);
    // The limited one leads, because it is the one almost everybody wants.
    expect(asOwner.accounts[0]).toMatchObject({
      username: 'gethome',
      password: 'integration-secret',
      recommended: true,
    });
    expect(asOwner.accounts[1]).toMatchObject({
      username: 'gethome-hub',
      password: 'hub-secret',
      recommended: false,
    });
    // Built from the address the request arrived on: the hub reaches its
    // broker over loopback and an ESP32 cannot, so answering with what the
    // hub dials would print an address that can never work.
    expect(asOwner.host.length).toBeGreaterThan(0);
    expect(asOwner.host).not.toContain(':');

    const memberRole = await roleId('member');
    const restore = (
      await app.inject({ method: 'GET', url: '/api/v1/roles', headers: auth(ownerToken) })
    ).json() as RoleWire[];
    const before = restore.find((role) => role.key === 'member')!.permissions;
    await app.inject({
      method: 'PATCH',
      url: `/api/v1/roles/${memberRole}`,
      headers: auth(ownerToken),
      payload: { permissions: [...before, 'hub.mqtt'] },
    });

    const asMember = (
      await app.inject({
        method: 'GET',
        url: '/api/v1/settings/mqtt',
        headers: auth(memberToken),
      })
    ).json() as { accounts: Array<{ id: string; password: string }> };
    expect(asMember.accounts.map((account) => account.id)).toEqual(['integrations']);
    expect(JSON.stringify(asMember)).not.toContain('hub-secret');

    // Reading a credential is written down, which is what makes delegating
    // `hub.mqtt` in the matrix a decision the home can review afterwards.
    const feed = (
      await app.inject({ method: 'GET', url: '/api/v1/activity', headers: auth(ownerToken) })
    ).json() as Array<{ kind: string; message: string }>;
    const looked = feed.filter((entry) => entry.kind === 'hub.mqtt');
    expect(looked.length).toBe(2);
    expect(looked.some((entry) => entry.message.includes('full access'))).toBe(true);
    expect(looked.some((entry) => entry.message.includes('Anna'))).toBe(true);

    await app.inject({
      method: 'PATCH',
      url: `/api/v1/roles/${memberRole}`,
      headers: auth(ownerToken),
      payload: { permissions: before },
    });
  });

  /**
   * The owner is answered without a table being read, which is what makes a
   * home impossible to lock out of itself — and what hands a permission added
   * by a later hub build to the owner automatically.
   */
  it('keeps the owner’s access when every stored role has been emptied', async () => {
    for (const key of ['member', 'guest']) {
      await app.inject({
        method: 'PATCH',
        url: `/api/v1/roles/${await roleId(key)}`,
        headers: auth(ownerToken),
        payload: { permissions: [] },
      });
    }
    const stillOwner = await app.inject({
      method: 'GET',
      url: '/api/v1/settings/ai',
      headers: auth(ownerToken),
    });
    expect(stillOwner.statusCode).toBe(200);
    expect(
      (
        await app.inject({ method: 'GET', url: '/api/v1/me', headers: auth(ownerToken) })
      ).json(),
    ).toMatchObject({ permissions: [...PERMISSION_KEYS] });

    // Put them back for the tests that follow.
    for (const [key, permissions] of [
      ['member', BUILTIN_ROLES[1].permissions],
      ['guest', BUILTIN_ROLES[2].permissions],
    ] as const) {
      await app.inject({
        method: 'PATCH',
        url: `/api/v1/roles/${await roleId(key)}`,
        headers: auth(ownerToken),
        payload: { permissions: [...permissions] },
      });
    }
  });

  it('refuses to edit or delete the owner’s role', async () => {
    const owner = await roleId('owner');
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: `/api/v1/roles/${owner}`,
          headers: auth(ownerToken),
          payload: { permissions: [] },
        })
      ).json(),
    ).toMatchObject({ error: 'role_is_owner' });
    expect(
      (
        await app.inject({
          method: 'DELETE',
          url: `/api/v1/roles/${owner}`,
          headers: auth(ownerToken),
        })
      ).json(),
    ).toMatchObject({ error: 'role_is_owner' });

    // The one owner this home has cannot be moved out of the role, because
    // granting it is itself owner-only and there would be nobody left who
    // could put it back. Assigning it to *somebody else* is allowed now, and
    // has its own test below.
    const members = (
      await app.inject({ method: 'GET', url: '/api/v1/members', headers: auth(ownerToken) })
    ).json() as MemberRow[];
    const georgy = members.find((row) => row.name === 'Georgy')!;
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: `/api/v1/members/${georgy.id}`,
          headers: auth(ownerToken),
          payload: { roleId: await roleId('guest') },
        })
      ).json(),
    ).toMatchObject({ error: 'cannot_change_owner' });

    // And they cannot leave or be removed while they are the only one.
    expect(
      (
        await app.inject({
          method: 'DELETE',
          url: '/api/v1/members/me',
          headers: auth(ownerToken),
        })
      ).json(),
    ).toMatchObject({ error: 'cannot_remove_owner' });

    // A built-in that isn't the owner cannot be deleted either.
    expect(
      (
        await app.inject({
          method: 'DELETE',
          url: `/api/v1/roles/${await roleId('guest')}`,
          headers: auth(ownerToken),
        })
      ).json(),
    ).toMatchObject({ error: 'role_is_builtin' });
  });

  // ── Roles the home invents ────────────────────────────────────────────────

  it('creates a role, assigns it, and refuses to delete it while it is worn', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/roles',
      headers: auth(ownerToken),
      payload: { name: 'Cleaner', permissions: ['activity.read'] },
    });
    expect(created.statusCode).toBe(201);
    const role = created.json() as RoleWire;
    expect(role).toMatchObject({ name: 'Cleaner', builtin: false, memberCount: 0 });

    const members = (
      await app.inject({ method: 'GET', url: '/api/v1/members', headers: auth(ownerToken) })
    ).json() as MemberRow[];
    const kolya = members.find((row) => row.name.startsWith('Kolya'))!;
    const assigned = await app.inject({
      method: 'PATCH',
      url: `/api/v1/members/${kolya.id}`,
      headers: auth(ownerToken),
      payload: { roleId: role.id },
    });
    expect(assigned.statusCode).toBe(200);
    expect(assigned.json()).toMatchObject({ roleName: 'Cleaner' });

    // Silently reassigning somebody's access as a side effect of a delete is
    // not a behaviour worth having — and `members.role_id` carries no
    // `ON DELETE` action, so this refusal *is* the referential integrity.
    const inUse = await app.inject({
      method: 'DELETE',
      url: `/api/v1/roles/${role.id}`,
      headers: auth(ownerToken),
    });
    expect(inUse.statusCode).toBe(409);
    expect(inUse.json()).toMatchObject({ error: 'role_in_use' });

    // The new role really is what answers for them now.
    expect(
      (await app.inject({ method: 'GET', url: '/api/v1/me', headers: auth(guestToken) })).json(),
    ).toMatchObject({ permissions: ['activity.read'] });

    // Move them back, and it goes.
    await app.inject({
      method: 'PATCH',
      url: `/api/v1/members/${kolya.id}`,
      headers: auth(ownerToken),
      payload: { roleId: await roleId('guest') },
    });
    expect(
      (
        await app.inject({
          method: 'DELETE',
          url: `/api/v1/roles/${role.id}`,
          headers: auth(ownerToken),
        })
      ).statusCode,
    ).toBe(204);
  });

  it('mints an invite for a role, and a member without the permission cannot', async () => {
    const refused = await app.inject({
      method: 'POST',
      url: '/api/v1/invites',
      headers: auth(memberToken),
      payload: {},
    });
    expect(refused.statusCode).toBe(403);
    expect(refused.json()).toMatchObject({ error: 'forbidden', permission: 'member.invite' });

    const { token } = await join('Masha', 'guest');
    expect(
      (await app.inject({ method: 'GET', url: '/api/v1/me', headers: auth(token) })).json(),
    ).toMatchObject({ role: { key: 'guest' } });

    // An invite with no role named is still a `member` invite, exactly as
    // every invite this hub has ever minted was.
    const plain = await app.inject({
      method: 'POST',
      url: '/api/v1/invites',
      headers: auth(ownerToken),
      payload: {},
    });
    expect(plain.json()).toMatchObject({ roleName: 'Member' });
  });

  /**
   * A sign-in code for **yourself** is the floor, and a guest is the proof:
   * they hold no permission at all, and adding their own tablet grants exactly
   * the authority they are already holding a token for. Anybody who can ask
   * could copy that token to the other device instead, so a key over this
   * would be a lock on the front door of a house with no walls.
   */
  it('lets any member mint a sign-in code for themselves, with no permission', async () => {
    // Whatever this guest is called by now — an earlier test renames them, and
    // a code's `memberName` is the row's, not a literal from up the file.
    const known = (
      await app.inject({ method: 'GET', url: '/api/v1/me', headers: auth(guestToken) })
    ).json().name as string;

    const minted = await app.inject({
      method: 'POST',
      url: '/api/v1/invites',
      headers: auth(guestToken),
      payload: { memberId: 'me' },
    });
    expect(minted.statusCode).toBe(201);
    expect(minted.json()).toMatchObject({ memberId: guestId, memberName: known, roleId: null });

    // And it really is a second device for the same person: no row is added,
    // the guest's own role comes back, and the token they already had is
    // untouched.
    const before = (
      await app.inject({ method: 'GET', url: '/api/v1/members', headers: auth(ownerToken) })
    ).json() as MemberRow[];
    const { code } = minted.json() as { code: string };
    const back = await app.inject({
      method: 'POST',
      url: '/api/v1/pair',
      payload: { code, memberName: 'someone else entirely', deviceName: 'iPad' },
    });
    expect(back.statusCode).toBe(200);
    const body = back.json() as { token: string; member: MemberRow & { permissions?: string[] } };
    expect(body.member.id).toBe(guestId);
    expect(body.member.name).toBe(known);
    expect(body.member.roleName).toBe('Guest');
    const after = (
      await app.inject({ method: 'GET', url: '/api/v1/members', headers: auth(ownerToken) })
    ).json() as MemberRow[];
    expect(after).toHaveLength(before.length);
    expect(
      (await app.inject({ method: 'GET', url: '/api/v1/me', headers: auth(body.token) })).json(),
    ).toMatchObject({ role: { key: 'guest' } });
    expect(
      (await app.inject({ method: 'GET', url: '/api/v1/me', headers: auth(guestToken) }))
        .statusCode,
    ).toBe(200);

    // Spent, exactly like an invite.
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/v1/pair',
          payload: { code, memberName: 'Kolya' },
        })
      ).statusCode,
    ).toBe(401);
  });

  /**
   * Somebody *else's* is `member.invite` — it is that permission's own
   * sentence, putting a person into this home, with the person already named.
   * What it adds over minting them a fresh invite is their history, not
   * authority: whoever can invite could already create a peer at any
   * non-owner role.
   */
  it('needs member.invite to mint a sign-in code for somebody else, and logs it', async () => {
    const refused = await app.inject({
      method: 'POST',
      url: '/api/v1/invites',
      headers: auth(guestToken),
      payload: { memberId: memberId },
    });
    expect(refused.statusCode).toBe(403);
    expect(refused.json()).toMatchObject({ error: 'forbidden', permission: 'member.invite' });

    const minted = await app.inject({
      method: 'POST',
      url: '/api/v1/invites',
      headers: auth(ownerToken),
      payload: { memberId: memberId },
    });
    expect(minted.statusCode).toBe(201);
    expect(minted.json()).toMatchObject({ memberId, memberName: 'Anna' });

    // Handing somebody their identity for fifteen minutes is what makes
    // `member.invite` safe to delegate only if the home can see who did it.
    const log = (
      await app.inject({ method: 'GET', url: '/api/v1/activity', headers: auth(ownerToken) })
    ).json() as Array<{ kind: string; message: string }>;
    expect(log[0]).toMatchObject({ kind: 'member.signin-code' });
    expect(log[0]!.message).toContain('Anna');

    // Signing in is its own line too — "joined the home as Member" every time
    // somebody picks up their tablet is a person arriving twice, in a feed
    // read a week later.
    const { code } = minted.json() as { code: string };
    await app.inject({
      method: 'POST',
      url: '/api/v1/pair',
      payload: { code, memberName: 'Anna', deviceName: 'iPad' },
    });
    const after = (
      await app.inject({ method: 'GET', url: '/api/v1/activity', headers: auth(ownerToken) })
    ).json() as Array<{ kind: string; message: string; data?: { deviceName?: string } }>;
    expect(after[0]).toMatchObject({ kind: 'member.signed-in' });
    // The device is named in the sentence and deliberately not in
    // `data.deviceName`, which means a device *in the home* everywhere else.
    expect(after[0]!.message).toBe('Anna signed in on iPad.');
    expect(after[0]!.data?.deviceName).toBeUndefined();
  });

  /**
   * An **owner's** needs an owner, because there the identity *is* the
   * authority: without this, `member.invite` — which a home may hand to a role
   * it invented — would quietly mean "become the owner", and every other key
   * would be a formality.
   */
  it('lets only an owner mint a sign-in code for an owner', async () => {
    const inviter = (
      await app.inject({
        method: 'POST',
        url: '/api/v1/roles',
        headers: auth(ownerToken),
        payload: { name: 'Housemate', permissions: ['member.invite'] },
      })
    ).json() as RoleWire;
    const { token } = await join('Masha', 'member');
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: `/api/v1/members/${(await app.inject({ method: 'GET', url: '/api/v1/me', headers: auth(token) })).json().id}`,
          headers: auth(ownerToken),
          payload: { roleId: inviter.id },
        })
      ).statusCode,
    ).toBe(200);

    // They may mint one for an ordinary member…
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/v1/invites',
          headers: auth(token),
          payload: { memberId },
        })
      ).statusCode,
    ).toBe(201);

    // …and not for the owner.
    const refused = await app.inject({
      method: 'POST',
      url: '/api/v1/invites',
      headers: auth(token),
      payload: { memberId: ownerId },
    });
    expect(refused.statusCode).toBe(403);
    expect(refused.json()).toMatchObject({ error: 'not_owner' });

    // The owner's own is the floor, like anybody else's.
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/v1/invites',
          headers: auth(ownerToken),
          payload: { memberId: ownerId },
        })
      ).statusCode,
    ).toBe(201);
  });

  it('refuses a code that names both a role and a member, and one that names nobody', async () => {
    const both = await app.inject({
      method: 'POST',
      url: '/api/v1/invites',
      headers: auth(ownerToken),
      payload: { memberId, roleId: await roleId('guest') },
    });
    expect(both.statusCode).toBe(400);
    expect(both.json()).toMatchObject({ error: 'invalid_target' });

    const unknown = await app.inject({
      method: 'POST',
      url: '/api/v1/invites',
      headers: auth(ownerToken),
      payload: { memberId: '11111111-1111-4111-a111-111111111111' },
    });
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json()).toMatchObject({ error: 'unknown_member' });
  });

  /**
   * Removing somebody takes the codes minted for them with it. Two things ride
   * on that: `invites.member_id` carries no `ON DELETE` action (SQLite cannot
   * attach one to a column added by `ALTER TABLE`), so without it the raw
   * foreign key turns an ordinary removal into a 500 — and a code left to
   * expire would be fifteen minutes in which a removed member could let
   * themselves back in.
   */
  it('takes a removed member\u2019s outstanding sign-in codes with them', async () => {
    const { token, id } = await join('Petya', 'guest');
    const { code } = (
      await app.inject({
        method: 'POST',
        url: '/api/v1/invites',
        headers: auth(token),
        payload: { memberId: 'me' },
      })
    ).json() as { code: string };

    expect(
      (
        await app.inject({
          method: 'DELETE',
          url: `/api/v1/members/${id}`,
          headers: auth(ownerToken),
        })
      ).statusCode,
    ).toBe(204);

    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/v1/pair',
          payload: { code, memberName: 'Petya' },
        })
      ).statusCode,
    ).toBe(401);
  });

  // ── Reaching an app that is already open ──────────────────────────────────

  /**
   * A role edit has to reach a phone that is already showing the home, or
   * somebody sits looking at controls that have quietly stopped working. Same
   * argument that put `structure` and `hubStatus` on the socket.
   */
  it('pushes an access frame when the role a socket is holding is edited', async () => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/api/v1/ws?token=${memberToken}`);
    const frames: Array<Record<string, unknown>> = [];
    socket.on('message', (data) => frames.push(JSON.parse(data.toString())));
    await new Promise<void>((resolve, reject) => {
      socket.on('open', () => resolve());
      socket.on('error', reject);
    });

    const waitFor = (predicate: (frame: Record<string, unknown>) => boolean) =>
      new Promise<Record<string, unknown>>((resolve, reject) => {
        const found = frames.find(predicate);
        if (found) return resolve(found);
        const timer = setTimeout(() => reject(new Error('timed out')), 3000);
        const check = () => {
          const hit = frames.find(predicate);
          if (!hit) return;
          clearTimeout(timer);
          socket.off('message', poll);
          resolve(hit);
        };
        const poll = () => check();
        socket.on('message', poll);
      });

    // It arrives once behind `hello`, without being asked for.
    const hello = (await waitFor((frame) => frame.type === 'hello')) as { permissions: string[] };
    expect(hello.permissions).toContain('home.structure');
    const first = (await waitFor((frame) => frame.type === 'access')) as {
      role: { key: string };
      permissions: string[];
    };
    expect(first.role.key).toBe('member');
    expect(first.permissions).toContain('home.structure');

    frames.length = 0;
    await app.inject({
      method: 'PATCH',
      url: `/api/v1/roles/${await roleId('member')}`,
      headers: auth(ownerToken),
      payload: { permissions: ['activity.read'] },
    });
    const pushed = (await waitFor((frame) => frame.type === 'access')) as { permissions: string[] };
    expect(pushed.permissions).toEqual(['activity.read']);

    // **A role this socket does not hold still reaches it**, because the frame
    // carries `roles` — the home's whole table — beside this member's own
    // permissions. This is the half that used to be silent, and the symptom
    // was a matrix that only moved when the page was closed and reopened.
    frames.length = 0;
    const added = await app.inject({
      method: 'POST',
      url: '/api/v1/roles',
      headers: auth(ownerToken),
      payload: { name: 'House sitter', permissions: ['activity.read'] },
    });
    const houseSitter = added.json() as RoleWire;
    const onAdd = (await waitFor((frame) => frame.type === 'access')) as {
      permissions: string[];
      roles: RoleWire[];
    };
    // Its own permissions are untouched; the table it can see is not.
    expect(onAdd.permissions).toEqual(['activity.read']);
    expect(onAdd.roles.map((role) => role.name)).toContain('House sitter');

    // Editing a role nobody on this socket holds — the owner's own case.
    frames.length = 0;
    await app.inject({
      method: 'PATCH',
      url: `/api/v1/roles/${await roleId('guest')}`,
      headers: auth(ownerToken),
      payload: { permissions: ['activity.read', 'home.structure'] },
    });
    const onEdit = (await waitFor((frame) => frame.type === 'access')) as { roles: RoleWire[] };
    expect(onEdit.roles.find((role) => role.key === 'guest')?.permissions).toEqual([
      'home.structure',
      'activity.read',
    ]);

    // And deleting one, which by definition has no holders left to tell.
    frames.length = 0;
    await app.inject({
      method: 'DELETE',
      url: `/api/v1/roles/${houseSitter.id}`,
      headers: auth(ownerToken),
    });
    const onDelete = (await waitFor((frame) => frame.type === 'access')) as { roles: RoleWire[] };
    expect(onDelete.roles.map((role) => role.name)).not.toContain('House sitter');

    socket.close();
    await app.inject({
      method: 'PATCH',
      url: `/api/v1/roles/${await roleId('guest')}`,
      headers: auth(ownerToken),
      payload: { permissions: [...BUILTIN_ROLES[2].permissions] },
    });
    await app.inject({
      method: 'PATCH',
      url: `/api/v1/roles/${await roleId('member')}`,
      headers: auth(ownerToken),
      payload: { permissions: [...BUILTIN_ROLES[1].permissions] },
    });
  });

  /**
   * `activity.read` narrows the socket the same way it narrows the route, and
   * the ask happens at **send** time rather than when the socket authorized.
   * A guest whose role gains the permission has to start seeing the home's
   * lines without reconnecting — an app has no reason to drop a working
   * connection because somebody edited a matrix on another phone.
   */
  it('narrows the activity stream per socket, and widens it without a reconnect', async () => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/api/v1/ws?token=${guestToken}`);
    const rows: Array<{ memberId: string | null; message: string }> = [];
    socket.on('message', (data) => {
      const frame = JSON.parse(data.toString()) as {
        type: string;
        entry?: { memberId: string | null; message: string };
      };
      if (frame.type === 'activity' && frame.entry) rows.push(frame.entry);
    });
    await new Promise<void>((resolve, reject) => {
      socket.on('open', () => resolve());
      socket.on('error', reject);
    });

    const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 120));
    const flip = async (token: string, on: boolean) => {
      await app.inject({
        method: 'POST',
        url: `/api/v1/devices/${deviceId}/endpoints/1/commands`,
        headers: auth(token),
        payload: { type: 'power', on },
      });
      await settle();
    };

    // Somebody else's line does not reach a guest's socket; their own does.
    await flip(memberToken, false);
    expect(rows).toEqual([]);
    await flip(guestToken, true);
    expect(rows.map((row) => row.memberId)).toEqual([guestId]);

    // Grant it — on the socket that is already open.
    rows.length = 0;
    await app.inject({
      method: 'PATCH',
      url: `/api/v1/roles/${await roleId('guest')}`,
      headers: auth(ownerToken),
      payload: { permissions: ['activity.read', 'home.structure'] },
    });
    await flip(memberToken, false);
    expect(rows.some((row) => row.memberId !== guestId)).toBe(true);

    socket.close();
    await app.inject({
      method: 'PATCH',
      url: `/api/v1/roles/${await roleId('guest')}`,
      headers: auth(ownerToken),
      payload: { permissions: [...BUILTIN_ROLES[2].permissions] },
    });
  });

  /**
   * A conversation is what somebody in the home said, and the routes that read
   * one ask `hub.ai` (and `automation.manage` for the automations agent's). The
   * socket used to ask nothing of a member: a guest who subscribed to
   * `automations` heard every member's replies, reasoning and steps live. Both
   * halves, and the widening without a reconnect — the `activity.read` shape.
   * A conversation's name (`chatTitle`) is narrowed exactly as its agent's own
   * frames are, since it is made of what somebody said.
   */
  it('narrows the conversations on the automations stream per socket, and widens them live', async () => {
    const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 120));
    /** Wait for what an assertion is about, by name — never for a fixed time
     *  alone (`test/CLAUDE.md`). */
    const until = async (done: () => boolean, label: string) => {
      const deadline = Date.now() + 3000;
      while (!done()) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    };
    const open = async (token: string) => {
      const socket = new WebSocket(`ws://127.0.0.1:${port}/api/v1/ws?token=${token}`);
      const frames: Array<{ type: string; streams?: string[]; chatTitle?: { surface: string } }> = [];
      socket.on('message', (data) => frames.push(JSON.parse(data.toString())));
      await new Promise<void>((resolve, reject) => {
        socket.on('open', () => resolve());
        socket.on('error', reject);
      });
      socket.send(JSON.stringify({ type: 'subscribe', streams: ['automations'] }));
      await until(() => frames.some((frame) => frame.type === 'subscribed'), 'the subscription');
      // The subscription itself is not what is refused — only what it carries.
      expect(frames.find((frame) => frame.type === 'subscribed')?.streams).toContain('automations');
      return { socket, frames };
    };
    const said = () => {
      const at = new Date().toISOString();
      events.emit('assistantChat', { sessionId: randomUUID(), phase: 'delta', at, text: 'The hall is warm.' });
      events.emit('automationChat', { sessionId: randomUUID(), phase: 'delta', at, text: 'Saved it.' });
      events.emit('chatTitle', { surface: 'assistant', sessionId: randomUUID(), title: 'Hall temperature', at });
      events.emit('chatTitle', { surface: 'automations', sessionId: randomUUID(), title: 'Hall lights at dusk', at });
    };
    /** Each conversation frame by what it is about: a chat's own phases by
     *  type, a name by the agent it names a conversation with. */
    const chats = (frames: Array<{ type: string; chatTitle?: { surface: string } }>) =>
      frames
        .map((frame) => (frame.type === 'chatTitle' ? `title:${frame.chatTitle?.surface}` : frame.type))
        .filter((type) => type === 'assistantChat' || type === 'automationChat' || type.startsWith('title:'));

    const guest = await open(guestToken);
    const member = await open(memberToken);
    said();
    // Gated on the member's copies arriving, then given time for a guest's to
    // have arrived too — an absence has no event of its own to wait for.
    await until(() => chats(member.frames).length === 4, "the member's chat frames");
    await settle();
    expect(chats(guest.frames)).toEqual([]);
    expect(chats(member.frames).sort()).toEqual([
      'assistantChat',
      'automationChat',
      'title:assistant',
      'title:automations',
    ]);

    // `hub.ai` alone is the assistant's; the automations agent's needs both.
    guest.frames.length = 0;
    await app.inject({
      method: 'PATCH',
      url: `/api/v1/roles/${await roleId('guest')}`,
      headers: auth(ownerToken),
      payload: { permissions: ['hub.ai'] },
    });
    said();
    await until(() => chats(guest.frames).length >= 2, "the guest's assistant frames");
    await settle();
    expect(chats(guest.frames).sort()).toEqual(['assistantChat', 'title:assistant']);

    guest.frames.length = 0;
    await app.inject({
      method: 'PATCH',
      url: `/api/v1/roles/${await roleId('guest')}`,
      headers: auth(ownerToken),
      payload: { permissions: ['hub.ai', 'automation.manage'] },
    });
    said();
    await until(() => chats(guest.frames).length >= 4, "the guest's chat frames");
    expect(chats(guest.frames).sort()).toEqual([
      'assistantChat',
      'automationChat',
      'title:assistant',
      'title:automations',
    ]);

    guest.socket.close();
    member.socket.close();
    await app.inject({
      method: 'PATCH',
      url: `/api/v1/roles/${await roleId('guest')}`,
      headers: auth(ownerToken),
      payload: { permissions: [...BUILTIN_ROLES[2].permissions] },
    });
  });

  /**
   * The panels agent's half of the same stream: its frames to whoever may read
   * its conversations, and a panel being written to the one person it is being
   * written for — the owner included in who does not hear it.
   */
  it('sends the panels agent’s frames to whoever may read it, and a drawing to its own person', async () => {
    const guest = await watch(guestToken);
    const member = await watch(memberToken);
    const owner = await watch(ownerToken);
    const all = [guest, member, owner];
    for (const { socket } of all) socket.send(JSON.stringify({ type: 'subscribe', streams: ['automations'] }));
    await until(() => all.every(({ frames }) => ofType(frames, 'subscribed').length === 1), 'the subscriptions');
    const at = new Date().toISOString();
    const memberId = (await app.inject({ method: 'GET', url: '/api/v1/me', headers: auth(memberToken) })).json().id as string;
    events.emit('panelChat', { sessionId: randomUUID(), phase: 'delta', at, text: 'There.' });
    events.emit('panelDraft', { surface: 'panels', sessionId: randomUUID(), memberId, callId: 'c', at, html: '<gh-text>Hi' });
    events.emit('chatTitle', { surface: 'panels', sessionId: randomUUID(), title: 'A panel for the air', at });
    await until(() => ofType(member.frames, 'chatTitle').length === 1 && ofType(owner.frames, 'chatTitle').length === 1, 'the frames');
    await settle();
    expect(ofType(member.frames, 'panelChat')).toHaveLength(1);
    expect(ofType(owner.frames, 'panelChat')).toHaveLength(1);
    // Whose it is stays on the hub.
    expect(ofType(member.frames, 'panelDraft')).toEqual([
      { type: 'panelDraft', panelDraft: expect.not.objectContaining({ memberId: expect.anything() }) },
    ]);
    expect(ofType(owner.frames, 'panelDraft')).toEqual([]);
    for (const type of ['panelChat', 'panelDraft', 'chatTitle']) expect(ofType(guest.frames, type), type).toEqual([]);
    for (const { socket } of all) socket.close();
  });

  // ── The two opt-in streams that are a permission's ────────────────────────

  /** A socket on a token, everything it hears, and how it ended. */
  const watch = async (token: string) => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/api/v1/ws?token=${token}`);
    const frames: Array<Record<string, unknown>> = [];
    const closed = new Promise<number>((resolve) => socket.on('close', (code) => resolve(code)));
    socket.on('message', (data) => frames.push(JSON.parse(data.toString()) as Record<string, unknown>));
    await new Promise<void>((resolve, reject) => {
      socket.on('open', () => resolve());
      socket.on('error', reject);
    });
    return { socket, frames, closed };
  };
  /** Wait for what an assertion is about, by name (`test/CLAUDE.md`). */
  const until = async (done: () => boolean, label: string) => {
    const deadline = Date.now() + 3000;
    while (!done()) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };
  /** Time for a frame that should not come to have come anyway — an absence
   *  has no event of its own to wait for. */
  const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 120));
  const ofType = (frames: Array<Record<string, unknown>>, type: string) =>
    frames.filter((frame) => frame.type === type);
  /** Topics a socket has been sent, from the backlog and the live frames alike. */
  const topicsHeard = (frames: Array<Record<string, unknown>>) =>
    frames.flatMap((frame) => {
      if (frame.type === 'mqttBacklog') return (frame.frames as Array<{ topic: string }>).map((f) => f.topic);
      if (frame.type === 'mqtt' && frame.frame) return [(frame.frame as { topic: string }).topic];
      return [];
    });
  const subscribe = async (watcher: Awaited<ReturnType<typeof watch>>, stream: string) => {
    const before = ofType(watcher.frames, 'subscribed').length;
    watcher.socket.send(JSON.stringify({ type: 'subscribe', streams: [stream] }));
    await until(() => ofType(watcher.frames, 'subscribed').length > before, `the answer to subscribing to ${stream}`);
    return ofType(watcher.frames, 'subscribed').at(-1)!;
  };
  const setRole = async (key: string, permissions: readonly string[]) => {
    const response = await app.inject({
      method: 'PATCH',
      url: `/api/v1/roles/${await roleId(key)}`,
      headers: auth(ownerToken),
      payload: { permissions: [...permissions] },
    });
    expect(response.statusCode).toBe(200);
  };

  /**
   * Every message on the broker — Zigbee2MQTT's own `bridge/info` and its log
   * included, which the `hub.mqtt` account is deliberately not allowed to read
   * — is `hub.mqtt`'s, the same permission `GET /settings/mqtt` asks. The
   * socket asked it of an API key and of nobody else, so every Member and
   * Guest could subscribe and be handed the backlog and every frame after it.
   * Refused the way a key's subscription is: left out of `hello` and named in
   * `unavailable`, with no listener attached. And a role that loses it while
   * subscribed is let go of the stream and told so — the broker tap with it,
   * which dropping the frames alone left open for as long as the window was.
   */
  it('gives the broker’s traffic only to a role that holds hub.mqtt', async () => {
    const owner = await watch(ownerToken);
    const member = await watch(memberToken);
    const guest = await watch(guestToken);
    for (const socket of [owner, member, guest]) {
      await until(() => ofType(socket.frames, 'hello').length === 1, 'hello');
    }
    expect(ofType(owner.frames, 'hello')[0]!.streams).toContain('mqtt');
    expect(ofType(member.frames, 'hello')[0]!.streams).not.toContain('mqtt');
    expect(ofType(guest.frames, 'hello')[0]!.streams).not.toContain('mqtt');

    // Something in the tap's buffer before anybody else asks for it, so a
    // backlog handed to the wrong socket would carry it.
    expect(await subscribe(owner, 'mqtt')).toMatchObject({ streams: ['mqtt'] });
    observer.ingest('zigbee2mqtt/bridge/info', Buffer.from('{"permit_join":false}'), true);
    await until(() => topicsHeard(owner.frames).includes('zigbee2mqtt/bridge/info'), "the owner's bridge/info");

    for (const refused of [member, guest]) {
      const answer = await subscribe(refused, 'mqtt');
      expect(answer.streams).toEqual([]);
      expect(answer.unavailable).toEqual(['mqtt']);
    }
    observer.ingest('zigbee2mqtt/bridge/logging', Buffer.from('{"level":"info","message":"x"}'));
    await until(() => topicsHeard(owner.frames).includes('zigbee2mqtt/bridge/logging'), "the owner's log line");
    await settle();
    expect(ofType(member.frames, 'mqttBacklog')).toEqual([]);
    expect(topicsHeard(member.frames)).toEqual([]);
    expect(ofType(guest.frames, 'mqttBacklog')).toEqual([]);
    expect(topicsHeard(guest.frames)).toEqual([]);

    // Granted: the next subscription is accepted, backlog and all, with no
    // reconnect.
    await setRole('member', [...BUILTIN_ROLES[1].permissions, 'hub.mqtt']);
    expect(await subscribe(member, 'mqtt')).toMatchObject({ streams: ['mqtt'] });
    await until(() => ofType(member.frames, 'mqttBacklog').length === 1, "the member's backlog");
    expect(topicsHeard(member.frames)).toEqual(['zigbee2mqtt/bridge/info', 'zigbee2mqtt/bridge/logging']);

    // Taken away from a socket that is already subscribed, with nobody else
    // watching: the member is let go of the stream and told so, and the tap
    // itself is released.
    owner.socket.send(JSON.stringify({ type: 'unsubscribe', streams: ['mqtt'] }));
    await until(() => ofType(owner.frames, 'subscribed').length === 2, "the owner's unsubscribe");
    expect(observer.watching).toBe(true);
    const answered = ofType(member.frames, 'subscribed').length;
    await setRole('member', BUILTIN_ROLES[1].permissions);
    await until(() => ofType(member.frames, 'subscribed').length > answered, "the member's release");
    expect(ofType(member.frames, 'subscribed').at(-1)).toEqual({
      type: 'subscribed',
      streams: [],
      unavailable: ['mqtt'],
    });
    expect(observer.watching).toBe(false);
    observer.ingest('zigbee2mqtt/kitchen lamp', Buffer.from('{"state":"ON"}'));
    await settle();
    expect(topicsHeard(member.frames)).not.toContain('zigbee2mqtt/kitchen lamp');
    expect(topicsHeard(guest.frames)).toEqual([]);

    for (const socket of [owner, member, guest]) socket.socket.close();
  });

  /** And a socket with no good token hears nothing at all, asked for or not. */
  it('sends the broker’s traffic to no socket that has not authenticated', async () => {
    const stranger = await watch(`gethome_${'0'.repeat(43)}`);
    stranger.socket.send(JSON.stringify({ type: 'subscribe', streams: ['mqtt', 'ai'] }));
    observer.ingest('zigbee2mqtt/bridge/info', Buffer.from('{"permit_join":false}'), true);
    expect(await stranger.closed).toBe(4001);
    expect(stranger.frames).toEqual([]);
  });

  /**
   * The mapping agent's runs — each one starting, its steps, what it cost and
   * how it ended — are what `GET /ai/runs` reads, behind `hub.ai`. The socket
   * asked that of an API key only, so a Guest subscribing to `ai` heard every
   * run in the home live. The same rule as the broker's traffic above.
   */
  it('gives the AI runs only to a role that holds hub.ai', async () => {
    const member = await watch(memberToken);
    const guest = await watch(guestToken);
    for (const socket of [member, guest]) {
      await until(() => ofType(socket.frames, 'hello').length === 1, 'hello');
    }
    expect(ofType(member.frames, 'hello')[0]!.streams).toContain('ai');
    expect(ofType(guest.frames, 'hello')[0]!.streams).not.toContain('ai');

    expect(await subscribe(member, 'ai')).toMatchObject({ streams: ['ai'] });
    expect(await subscribe(guest, 'ai')).toMatchObject({ streams: [], unavailable: ['ai'] });

    const run = (id: string) =>
      events.emit('aiRun', {
        phase: 'finished',
        id,
        at: new Date().toISOString(),
        kind: 'assist',
        exposesHash: '',
        ok: true,
        costUsd: 0.42,
      });
    const runsHeard = (frames: Array<Record<string, unknown>>) =>
      ofType(frames, 'aiRun').map((frame) => (frame.event as { id: string }).id);

    run('run-1');
    await until(() => runsHeard(member.frames).includes('run-1'), "the member's run");
    await settle();
    expect(runsHeard(guest.frames)).toEqual([]);

    // Taken away from a socket that is already subscribed: let go of, and told.
    const answered = ofType(member.frames, 'subscribed').length;
    await setRole('member', BUILTIN_ROLES[1].permissions.filter((key) => key !== 'hub.ai'));
    await until(() => ofType(member.frames, 'subscribed').length > answered, "the member's release");
    expect(ofType(member.frames, 'subscribed').at(-1)).toEqual({
      type: 'subscribed',
      streams: [],
      unavailable: ['ai'],
    });
    run('run-2');
    await settle();
    expect(runsHeard(member.frames)).toEqual(['run-1']);

    // Given back: the next subscription is accepted, with no reconnect.
    await setRole('member', BUILTIN_ROLES[1].permissions);
    expect(await subscribe(member, 'ai')).toMatchObject({ streams: ['ai'] });
    run('run-3');
    await until(() => runsHeard(member.frames).includes('run-3'), "the member's run after the grant");
    expect(runsHeard(member.frames)).toEqual(['run-1', 'run-3']);
    expect(runsHeard(guest.frames)).toEqual([]);

    member.socket.close();
    guest.socket.close();
  });

  // ── The escalation surface ────────────────────────────────────────────────

  /**
   * Nothing else in this file proves that somebody without `role.manage`
   * cannot simply rewrite the matrix — which would make every other refusal
   * here a formality. Four routes, two tokens, and the table has to come back
   * unchanged afterwards.
   */
  it('refuses everyone without role.manage the matrix itself', async () => {
    const before = (
      await app.inject({ method: 'GET', url: '/api/v1/roles', headers: auth(ownerToken) })
    ).json() as RoleWire[];
    const guestRole = await roleId('guest');
    const members = (
      await app.inject({ method: 'GET', url: '/api/v1/members', headers: auth(ownerToken) })
    ).json() as MemberRow[];
    const anna = members.find((row) => row.name === 'Anna')!;

    const cases: Array<[string, string, object | undefined]> = [
      ['POST', '/api/v1/roles', { name: 'Superuser', permissions: [...PERMISSION_KEYS] }],
      ['PATCH', `/api/v1/roles/${guestRole}`, { permissions: [...PERMISSION_KEYS] }],
      ['DELETE', `/api/v1/roles/${guestRole}`, undefined],
      ['PATCH', `/api/v1/members/${anna.id}`, { roleId: await roleId('owner') }],
    ];
    for (const token of [memberToken, guestToken]) {
      for (const [method, url, payload] of cases) {
        const response = await app.inject({
          method: method as 'GET',
          url,
          headers: auth(token),
          ...(payload !== undefined ? { payload } : {}),
        });
        expect(response.statusCode, `${method} ${url}`).toBe(403);
        expect(response.json(), `${method} ${url}`).toMatchObject({
          error: 'forbidden',
          permission: 'role.manage',
        });
      }
    }

    const after = (
      await app.inject({ method: 'GET', url: '/api/v1/roles', headers: auth(ownerToken) })
    ).json() as RoleWire[];
    expect(after).toEqual(before);
  });

  /**
   * Deleting a role takes the codes minted into it, because an invite's whole
   * content is "join as this" and the alternative is worse in both directions:
   * a cleared column would admit its holder as a plain Member, and a refusal
   * would be a dead end, since no route revokes an invite. It is also the
   * shape that used to answer 500 — `invites.role_id` carries no `ON DELETE`
   * action either, so the raw foreign key was what refused.
   */
  it('takes the outstanding invites with a deleted role', async () => {
    const role = (
      await app.inject({
        method: 'POST',
        url: '/api/v1/roles',
        headers: auth(ownerToken),
        payload: { name: 'Dog walker', permissions: ['activity.read'] },
      })
    ).json() as RoleWire;
    const { code } = (
      await app.inject({
        method: 'POST',
        url: '/api/v1/invites',
        headers: auth(ownerToken),
        payload: { roleId: role.id },
      })
    ).json() as { code: string };

    const removed = await app.inject({
      method: 'DELETE',
      url: `/api/v1/roles/${role.id}`,
      headers: auth(ownerToken),
    });
    expect(removed.statusCode).toBe(204);

    const outstanding = (
      await app.inject({ method: 'GET', url: '/api/v1/invites', headers: auth(ownerToken) })
    ).json() as Array<{ roleId: string | null }>;
    expect(outstanding.every((row) => row.roleId !== role.id)).toBe(true);

    // And the code itself is nothing now — not a Member invite.
    const claimed = await app.inject({
      method: 'POST',
      url: '/api/v1/pair',
      payload: { code, memberName: 'Nobody' },
    });
    expect(claimed.statusCode).toBe(401);
  });

  /**
   * An owner invite is the one route that hands out the role with no member
   * row existing yet to check against, so it carries the same guard as
   * `PATCH /members/:id`: only an owner may mint one.
   */
  it('lets an owner mint an owner invite, and nobody else', async () => {
    const owner = await app.inject({
      method: 'POST',
      url: '/api/v1/invites',
      headers: auth(ownerToken),
      payload: { roleId: await roleId('owner') },
    });
    expect(owner.statusCode).toBe(201);
    expect(owner.json()).toMatchObject({ roleName: 'Owner' });

    // `member.invite` is not enough — this is the escalation surface.
    const grant = async (permissions: string[]) => {
      await app.inject({
        method: 'PATCH',
        url: `/api/v1/roles/${await roleId('member')}`,
        headers: auth(ownerToken),
        payload: { permissions },
      });
    };
    await grant(['member.invite', 'role.manage']);
    const refused = await app.inject({
      method: 'POST',
      url: '/api/v1/invites',
      headers: auth(memberToken),
      payload: { roleId: await roleId('owner') },
    });
    expect(refused.statusCode).toBe(403);
    expect(refused.json()).toMatchObject({ error: 'not_owner' });
    // Deliberately not `owner_only`: both apps read that as "this hub is too
    // old, update it" and would send somebody to fix a working hub.
    expect(refused.json()).not.toMatchObject({ error: 'owner_only' });
    await grant([...BUILTIN_ROLES[1].permissions]);

    const unknown = await app.inject({
      method: 'POST',
      url: '/api/v1/invites',
      headers: auth(ownerToken),
      payload: { roleId: '00000000-0000-4000-a000-000000000000' },
    });
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json()).toMatchObject({ error: 'unknown_role' });
  });

  // ── Owner is an ordinary role now ─────────────────────────────────────────

  /**
   * **The escalation surface, and the reason `role.manage` is still safe to
   * delegate.** A home can grant that permission to a role it invented, so if
   * it alone could promote, it would quietly mean "can make myself owner" and
   * every other permission in the matrix would be a formality. Granting the
   * owner's role is owner-only; everything else about the matrix is not.
   */
  it('refuses to promote anybody unless the caller is already an owner', async () => {
    const ownerRole = await roleId('owner');
    const members = (
      await app.inject({ method: 'GET', url: '/api/v1/members', headers: auth(ownerToken) })
    ).json() as MemberRow[];
    const anna = members.find((row) => row.name === 'Anna')!;
    const kolya = members.find((row) => row.name.startsWith('Kolya'))!;

    // A role with `role.manage` and nothing owner-shaped about it.
    const deputy = (
      await app.inject({
        method: 'POST',
        url: '/api/v1/roles',
        headers: auth(ownerToken),
        payload: { name: 'Deputy', permissions: ['role.manage', 'member.remove'] },
      })
    ).json() as RoleWire;
    await app.inject({
      method: 'PATCH',
      url: `/api/v1/members/${anna.id}`,
      headers: auth(ownerToken),
      payload: { roleId: deputy.id },
    });

    // It may move other people around — that is what the permission is for.
    const ordinary = await app.inject({
      method: 'PATCH',
      url: `/api/v1/members/${kolya.id}`,
      headers: auth(memberToken),
      payload: { roleId: await roleId('guest') },
    });
    expect(ordinary.statusCode).toBe(200);

    // It may not make anybody an owner, itself included.
    for (const target of [kolya.id, anna.id]) {
      const refused = await app.inject({
        method: 'PATCH',
        url: `/api/v1/members/${target}`,
        headers: auth(memberToken),
        payload: { roleId: ownerRole },
      });
      expect(refused.statusCode, target).toBe(403);
      expect(refused.json(), target).toMatchObject({ error: 'not_owner' });
    }

    // Put Anna back, and the role with her.
    await app.inject({
      method: 'PATCH',
      url: `/api/v1/members/${anna.id}`,
      headers: auth(ownerToken),
      payload: { roleId: await roleId('member') },
    });
    expect(
      (
        await app.inject({
          method: 'DELETE',
          url: `/api/v1/roles/${deputy.id}`,
          headers: auth(ownerToken),
        })
      ).statusCode,
    ).toBe(204);
  });

  /**
   * The whole point of opening the role up: a second owner, and then the first
   * one able to step down. What no route may do is leave the home without one
   * — granting the role is owner-only, so there would be nobody left who could
   * put it right.
   */
  it('makes a second owner, lets the first step down, and keeps the last', async () => {
    const ownerRole = await roleId('owner');
    const members = (
      await app.inject({ method: 'GET', url: '/api/v1/members', headers: auth(ownerToken) })
    ).json() as MemberRow[];
    const anna = members.find((row) => row.name === 'Anna')!;
    const georgy = members.find((row) => row.name === 'Georgy')!;

    const promoted = await app.inject({
      method: 'PATCH',
      url: `/api/v1/members/${anna.id}`,
      headers: auth(ownerToken),
      payload: { roleId: ownerRole },
    });
    expect(promoted.statusCode).toBe(200);
    expect(promoted.json()).toMatchObject({ roleName: 'Owner', role: 'owner' });

    // She really is one: the owner is answered without a stored set being read.
    const asAnna = (
      await app.inject({ method: 'GET', url: '/api/v1/me', headers: auth(memberToken) })
    ).json() as { isOwner: boolean; permissions: string[] };
    expect(asAnna.isOwner).toBe(true);
    expect(asAnna.permissions).toEqual([...PERMISSION_KEYS]);
    expect(
      (
        await app.inject({ method: 'GET', url: '/api/v1/roles', headers: auth(ownerToken) })
      ).json() as RoleWire[],
    ).toContainEqual(expect.objectContaining({ key: 'owner', memberCount: 2 }));

    // With two, either may step down — and Anna, now an owner, may do it.
    const steppedDown = await app.inject({
      method: 'PATCH',
      url: `/api/v1/members/${georgy.id}`,
      headers: auth(memberToken),
      payload: { roleId: await roleId('member') },
    });
    expect(steppedDown.statusCode).toBe(200);
    expect(steppedDown.json()).toMatchObject({ roleName: 'Member', role: 'member' });

    // Anna is the last owner now, so nothing may move or remove her.
    for (const [method, url, payload] of [
      ['PATCH', `/api/v1/members/${anna.id}`, { roleId: await roleId('guest') }],
      ['DELETE', `/api/v1/members/${anna.id}`, undefined],
    ] as const) {
      const refused = await app.inject({
        method,
        url,
        headers: auth(memberToken),
        ...(payload !== undefined ? { payload } : {}),
      });
      expect(refused.statusCode, method).toBe(409);
      expect(refused.json(), method).toMatchObject({
        error: method === 'DELETE' ? 'cannot_remove_owner' : 'cannot_change_owner',
      });
    }
    // Nor may she leave.
    expect(
      (
        await app.inject({
          method: 'DELETE',
          url: '/api/v1/members/me',
          headers: auth(memberToken),
        })
      ).json(),
    ).toMatchObject({ error: 'cannot_remove_owner' });

    // And a plain member cannot take the role off an owner either.
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: `/api/v1/members/${anna.id}`,
          headers: auth(ownerToken),
          payload: { roleId: await roleId('guest') },
        })
      ).statusCode,
    ).toBe(403);

    // Put the home back the way the rest of this file expects it.
    await app.inject({
      method: 'PATCH',
      url: `/api/v1/members/${anna.id}`,
      headers: auth(memberToken),
      payload: { roleId: ownerRole },
    });
    await app.inject({
      method: 'PATCH',
      url: `/api/v1/members/${georgy.id}`,
      headers: auth(memberToken),
      payload: { roleId: ownerRole },
    });
    await app.inject({
      method: 'PATCH',
      url: `/api/v1/members/${anna.id}`,
      headers: auth(ownerToken),
      payload: { roleId: await roleId('member') },
    });
  });

  // ── Working the lights is a permission too ────────────────────────────────

  /**
   * Reading what the hub is running is the floor — somebody who cannot press
   * the button is exactly who needs to know why the home went quiet for two
   * minutes — while asking for it is `hub.update`, which Member holds and
   * Guest does not.
   *
   * A member gets past the guard and meets the *machine*: this test hub has no
   * runner installed, so `409 update_unsupported` is the guard having let them
   * through, which is the half being asserted.
   */
  it('lets anyone watch an update and only hub.update ask for one', async () => {
    for (const token of [ownerToken, memberToken, guestToken]) {
      const read = await app.inject({
        method: 'GET',
        url: '/api/v1/system/update',
        headers: auth(token),
      });
      expect(read.statusCode).toBe(200);
      expect(read.json()).toMatchObject({ canApply: false });
    }

    const refused = await app.inject({
      method: 'POST',
      url: '/api/v1/system/update',
      headers: auth(guestToken),
    });
    expect(refused.statusCode).toBe(403);
    expect(refused.json()).toMatchObject({ error: 'forbidden', permission: 'hub.update' });

    const allowed = await app.inject({
      method: 'POST',
      url: '/api/v1/system/update',
      headers: auth(memberToken),
    });
    expect(allowed.statusCode).toBe(409);
    expect(allowed.json()).toMatchObject({ error: 'update_unsupported' });
  });

  it('lets only hub.update decide that the hub updates itself', async () => {
    // The same key as the button: letting the hub start an update at an hour
    // the home is quiet is less than starting one now, never more.
    const refused = await app.inject({
      method: 'PUT',
      url: '/api/v1/system/update/automatic',
      headers: auth(guestToken),
      payload: { enabled: false },
    });
    expect(refused.statusCode).toBe(403);
    expect(refused.json()).toMatchObject({ error: 'forbidden', permission: 'hub.update' });

    const allowed = await app.inject({
      method: 'PUT',
      url: '/api/v1/system/update/automatic',
      headers: auth(memberToken),
      payload: { enabled: false },
    });
    expect(allowed.statusCode).toBe(200);
    expect(allowed.json()).toMatchObject({ automatic: { enabled: false } });
  });

  // ── What the wire actually carries ────────────────────────────────────────

  /**
   * Every one of these fields is something an app cannot work out for itself.
   * `POST /pair` carries the permissions so a phone that has just joined knows
   * what to draw before its second request; `GET /members` carries the role
   * three ways because the key is for code, the name is for the screen, and
   * `isSelf` is the only way a client that claimed over SSH can find its own
   * row; and `PATCH /members/me` answers with the permissions because renaming
   * yourself is the floor and must not read as a refusal.
   */
  it('carries the role and the permissions on every shape an app reads', async () => {
    const invite = await app.inject({
      method: 'POST',
      url: '/api/v1/invites',
      headers: auth(ownerToken),
      payload: { roleId: await roleId('guest') },
    });
    expect(invite.json()).toMatchObject({ roleName: 'Guest' });
    const { code } = invite.json() as { code: string };

    const joined = await app.inject({
      method: 'POST',
      url: '/api/v1/pair',
      payload: { code, memberName: 'Dasha' },
    });
    const body = joined.json() as {
      token: string;
      member: { id: string; role: string; roleKey: string; roleName: string; permissions: string[] };
    };
    expect(body.member).toMatchObject({
      role: 'member',
      roleKey: 'guest',
      roleName: 'Guest',
      permissions: [],
    });

    const rows = (
      await app.inject({ method: 'GET', url: '/api/v1/members', headers: auth(body.token) })
    ).json() as MemberRow[];
    const dasha = rows.find((row) => row.id === body.member.id)!;
    expect(dasha).toMatchObject({ roleName: 'Guest', isSelf: true });
    expect(dasha.roleId).toBe(await roleId('guest'));
    expect(rows.filter((row) => row.isSelf)).toHaveLength(1);

    const renamed = await app.inject({
      method: 'PATCH',
      url: '/api/v1/members/me',
      headers: auth(body.token),
      payload: { name: 'Dasha’s phone' },
    });
    expect(renamed.json()).toMatchObject({
      name: 'Dasha’s phone',
      roleName: 'Guest',
      permissions: [],
      isSelf: true,
    });

    // Tidy up, so the counts the tests below read are the ones they set.
    await app.inject({
      method: 'DELETE',
      url: '/api/v1/members/me',
      headers: auth(body.token),
    });
  });

  // ── The log names what changed ────────────────────────────────────────────

  /**
   * Every edit to the matrix is written down by name — that accountability is
   * what the three-part test for a *default* leans on ("bounded, destroys
   * nothing, named"), so a kind that silently stopped being recorded would take
   * the argument with it. `message` is the contract: Studio renders that
   * sentence, and an app that has never heard of the kind still says something
   * true.
   */
  it('writes a sentence for every kind of matrix edit', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/roles',
      headers: auth(ownerToken),
      payload: { name: 'Gardener', permissions: ['activity.read'] },
    });
    const role = created.json() as RoleWire;

    await app.inject({
      method: 'PATCH',
      url: `/api/v1/roles/${role.id}`,
      headers: auth(ownerToken),
      payload: { name: 'Groundskeeper' },
    });

    const members = (
      await app.inject({ method: 'GET', url: '/api/v1/members', headers: auth(ownerToken) })
    ).json() as MemberRow[];
    const kolya = members.find((row) => row.name.startsWith('Kolya'))!;
    await app.inject({
      method: 'PATCH',
      url: `/api/v1/members/${kolya.id}`,
      headers: auth(ownerToken),
      payload: { roleId: role.id },
    });
    await app.inject({
      method: 'PATCH',
      url: `/api/v1/members/${kolya.id}`,
      headers: auth(ownerToken),
      payload: { roleId: await roleId('guest') },
    });
    await app.inject({
      method: 'DELETE',
      url: `/api/v1/roles/${role.id}`,
      headers: auth(ownerToken),
    });

    const log = (
      await app.inject({
        method: 'GET',
        url: '/api/v1/activity?limit=200',
        headers: auth(ownerToken),
      })
    ).json() as Array<{ kind: string; message: string; data: Record<string, unknown> | null }>;
    const said = (kind: string) => log.find((row) => row.kind === kind);

    expect(said('role.added')?.message).toBe('Georgy added the role Gardener.');
    expect(said('role.renamed')?.message).toBe(
      'Georgy renamed the role Gardener to Groundskeeper.',
    );
    // Newest first, so this test's own two moves are the head of the list —
    // an earlier test moved the same member in and out of a role of its own.
    expect(
      log
        .filter((row) => row.kind === 'member.role-changed')
        .slice(0, 2)
        .map((row) => row.message),
    ).toEqual(['Georgy made Kolya’s iPad Guest.', 'Georgy made Kolya’s iPad Groundskeeper.']);
    expect(said('role.removed')?.message).toBe('Georgy removed the role Groundskeeper.');

    // `data` repeats it structured, so an app can pick an icon and write its
    // own wording — and it copies the *names*, because both ids are
    // `ON DELETE SET NULL` and this row may outlive the role it is about.
    expect(said('role.removed')?.data).toMatchObject({
      roleName: 'Groundskeeper',
      memberName: 'Georgy',
    });
  });

  // ── Network names ─────────────────────────────────────────────────────────

  /**
   * A device offline because the hub has moved to another Wi-Fi is told to
   * **everybody** — it is what keeps every dashboard from raising an alarm over
   * a plug that is exactly where it was left — but the network's *name* only to
   * those who may read the hub's own list of them, which is `hub.wifi`. Both
   * halves, on the route and on the socket, because a field narrowed in one
   * place and not the other is a name leaked through the second.
   */
  it('says a device is on another Wi-Fi to every member, and names it only with hub.wifi', async () => {
    const plug = {
      adapter: 'mqtt' as const,
      externalId: 'plug-elsewhere',
      suggestedName: 'Kettle plug',
      wifiNetwork: 'Keti',
      endpoints: [{ endpointId: 1, deviceKind: 'outlet' as const, capabilities: ['onOff' as const], primary: 'onOff' as const }],
    };
    adapter.bus!.deviceUpserted(plug);
    adapter.bus!.reachabilityChanged('mqtt', 'plug-elsewhere', false);
    await registry.flush();
    const plugId = registry.listDevices().find((device) => device.externalId === 'plug-elsewhere')!.id;
    const elsewhere = async (token: string): Promise<unknown> => {
      const devices = (
        await app.inject({ method: 'GET', url: '/api/v1/devices', headers: auth(token) })
      ).json() as Array<{ id: string; offlineElsewhere?: unknown }>;
      return devices.find((device) => device.id === plugId)?.offlineElsewhere;
    };

    try {
      // The hub cannot say: nothing at all, for anybody.
      expect(await elsewhere(ownerToken)).toBeUndefined();

      // Carried onto the owner's hotspot, with the home network still saved.
      hubWifi = { current: 'iPhone (George)', known: new Set(['Keti', 'iPhone (George)']) };
      expect(await elsewhere(ownerToken)).toEqual({ network: 'Keti' });
      expect(await elsewhere(memberToken)).toEqual({ network: 'Keti' });
      expect(await elsewhere(guestToken)).toEqual({});

      // The socket narrows the same way, per reader.
      const frames = async (token: string) => {
        const socket = new WebSocket(`ws://127.0.0.1:${port}/api/v1/ws?token=${token}`);
        const seen: unknown[] = [];
        socket.on('message', (data) => {
          const frame = JSON.parse(data.toString()) as {
            type: string;
            device?: { id: string; offlineElsewhere?: unknown };
          };
          if (frame.type === 'deviceUpserted' && frame.device?.id === plugId) {
            seen.push(frame.device.offlineElsewhere);
          }
        });
        await new Promise<void>((resolve, reject) => {
          socket.on('open', () => resolve());
          socket.on('error', reject);
        });
        return { socket, seen };
      };
      const member = await frames(memberToken);
      const guest = await frames(guestToken);
      await new Promise<void>((resolve) => setTimeout(resolve, 120));
      adapter.bus!.deviceUpserted(plug);
      await registry.flush();
      await new Promise<void>((resolve) => setTimeout(resolve, 120));
      expect(member.seen).toEqual([{ network: 'Keti' }]);
      expect(guest.seen).toEqual([{}]);
      member.socket.close();
      guest.socket.close();

      // Not a network the hub knows: an accessory somewhere it has never been,
      // which says nothing about the hub having moved.
      hubWifi = { current: 'iPhone (George)', known: new Set(['iPhone (George)']) };
      expect(await elsewhere(ownerToken)).toBeUndefined();

      // Back on the home network, and it is just offline again.
      hubWifi = { current: 'Keti', known: new Set(['Keti', 'iPhone (George)']) };
      expect(await elsewhere(ownerToken)).toBeUndefined();

      // And a device that answers is on a network the hub reaches, whatever
      // either is called.
      hubWifi = { current: 'iPhone (George)', known: new Set(['Keti', 'iPhone (George)']) };
      adapter.bus!.reachabilityChanged('mqtt', 'plug-elsewhere', true);
      await registry.flush();
      expect(await elsewhere(ownerToken)).toBeUndefined();
    } finally {
      hubWifi = undefined;
      adapter.bus!.deviceRemoved('mqtt', 'plug-elsewhere');
      await registry.flush();
    }
  });

  // ── The rest of the guest table ───────────────────────────────────────────

  /**
   * The zone routes were missing from the guest refusal table, and a zone is
   * exactly the kind of thing somebody staying in the spare room should not be
   * able to dissolve. The mixed body is the other half of the `PATCH
   * /devices/:id` rule: a request that asks for both must be refused *whole*,
   * or a guest renames a device by sending a favorite along with it.
   */
  it('refuses a guest the rest of the home’s shape', async () => {
    const zone = (
      await app.inject({
        method: 'POST',
        url: '/api/v1/zones',
        headers: auth(ownerToken),
        payload: { name: 'Garden' },
      })
    ).json() as { id: string };

    for (const [method, payload] of [
      ['PATCH', { name: 'Not yours' }],
      ['DELETE', undefined],
    ] as const) {
      const response = await app.inject({
        method,
        url: `/api/v1/zones/${zone.id}`,
        headers: auth(guestToken),
        ...(payload !== undefined ? { payload } : {}),
      });
      expect(response.statusCode, method).toBe(403);
      expect(response.json(), method).toMatchObject({
        error: 'forbidden',
        permission: 'home.structure',
      });
    }

    const mixed = await app.inject({
      method: 'PATCH',
      url: `/api/v1/devices/${deviceId}`,
      headers: auth(guestToken),
      payload: { favorite: false, name: 'Sneaky' },
    });
    expect(mixed.statusCode).toBe(403);
    // Refused whole: neither half was applied.
    const device = (
      await app.inject({ method: 'GET', url: '/api/v1/devices', headers: auth(guestToken) })
    ).json() as Array<{ name: string; favorite: boolean }>;
    expect(device[0]).toMatchObject({ name: 'Desk lamp', favorite: true });

    await app.inject({
      method: 'DELETE',
      url: `/api/v1/zones/${zone.id}`,
      headers: auth(ownerToken),
    });
  });

  /**
   * The allowed half of `hub.apikeys`, and the two rules for somebody else's
   * key: revoking it is `member.remove`, and an owner's needs an owner.
   * `test/api-keys.test.ts` is the whole of what a key may then do.
   */
  it('lets a member make and revoke their own keys, and member.remove revoke anybody’s', async () => {
    const made = await app.inject({
      method: 'POST',
      url: '/api/v1/api-keys',
      headers: auth(memberToken),
      payload: { name: 'Anna’s script', control: true, permissions: ['device.edit'] },
    });
    expect(made.statusCode).toBe(201);
    const annas = (made.json() as { key: { id: string } }).key.id;
    const owners = (
      (
        await app.inject({
          method: 'POST',
          url: '/api/v1/api-keys',
          headers: auth(ownerToken),
          payload: { name: 'Georgy’s script' },
        })
      ).json() as { key: { id: string } }
    ).key.id;

    // Not somebody else's, without `member.remove`.
    const refused = await app.inject({
      method: 'DELETE',
      url: `/api/v1/api-keys/${owners}`,
      headers: auth(memberToken),
    });
    expect(refused.statusCode).toBe(403);
    expect(refused.json()).toEqual({ error: 'forbidden', permission: 'member.remove' });

    // With it, anybody's but an owner's.
    const remover = (
      await app.inject({
        method: 'POST',
        url: '/api/v1/roles',
        headers: auth(ownerToken),
        payload: { name: 'Key keeper', permissions: ['member.remove'] },
      })
    ).json() as { id: string };
    const keeper = await join('Sasha', 'member');
    await app.inject({
      method: 'PATCH',
      url: `/api/v1/members/${keeper.id}`,
      headers: auth(ownerToken),
      payload: { roleId: remover.id },
    });
    const notOwner = await app.inject({
      method: 'DELETE',
      url: `/api/v1/api-keys/${owners}`,
      headers: auth(keeper.token),
    });
    expect(notOwner.statusCode).toBe(403);
    expect(notOwner.json()).toEqual({ error: 'not_owner' });
    const revoked = await app.inject({
      method: 'DELETE',
      url: `/api/v1/api-keys/${annas}`,
      headers: auth(keeper.token),
    });
    expect(revoked.statusCode).toBe(204);

    // And your own is the floor, whatever your role says now.
    const own = await app.inject({
      method: 'DELETE',
      url: `/api/v1/api-keys/${owners}`,
      headers: auth(ownerToken),
    });
    expect(own.statusCode).toBe(204);
  });

  /**
   * The two owner-side routes with no *allowed* case anywhere: taking a device
   * out of the home, and reading the invites that are outstanding. Last,
   * because the device does not come back.
   */
  it('lets the owner read the invites and take a device out of the home', async () => {
    const outstanding = await app.inject({
      method: 'GET',
      url: '/api/v1/invites',
      headers: auth(ownerToken),
    });
    expect(outstanding.statusCode).toBe(200);
    expect(Array.isArray(outstanding.json())).toBe(true);

    const removed = await app.inject({
      method: 'DELETE',
      url: `/api/v1/devices/${deviceId}`,
      headers: auth(ownerToken),
    });
    expect(removed.statusCode).toBe(204);
    expect(
      (
        await app.inject({ method: 'GET', url: '/api/v1/devices', headers: auth(ownerToken) })
      ).json(),
    ).toEqual([]);
  });
});
