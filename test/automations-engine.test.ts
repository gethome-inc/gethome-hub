import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { pino } from 'pino';
import { eq } from 'drizzle-orm';
import { emptyState, mergeState, type EndpointState, type HubCommand } from '../src/schema/index.js';
import { HubEventBus, type AutomationRunEvent } from '../src/core/bus.js';
import { ActivityService } from '../src/core/activity.js';
import { automations as automationsTable } from '../src/db/schema.js';
import { AutomationEngine, type EngineRegistry, type EngineStructure } from '../src/automations/engine.js';
import { AutomationStore } from '../src/automations/store.js';
import { DEFAULT_GUARD_LIMITS } from '../src/automations/guards.js';
import { automationDocumentSchema, type AutomationDocument } from '../src/automations/schema.js';
import { openTestDb, resetDb, type TestDb } from './helpers/db.js';

/**
 * The engine, over a real store and a fake home.
 *
 * The clock is injected and the scheduler's step is called by hand, so a day
 * of a home's behaviour is checked in milliseconds — which is the whole
 * reason `now` is a constructor argument rather than a call to `Date.now()`.
 */

const log = pino({ level: 'silent' });

const kitchenId = randomUUID();
const lampId = randomUUID();
const otherLampId = randomUUID();
const meterId = randomUUID();
const motionId = randomUUID();
const buttonId = randomUUID();

interface FakeDevice {
  id: string;
  name: string;
  roomId: string | null;
  online: boolean;
  endpoints: {
    endpointId: number;
    deviceKind: 'light' | 'outlet' | 'sensor' | 'remote';
    capabilities: ('onOff' | 'level' | 'electricalPower' | 'occupancy' | 'event' | 'battery')[];
    state: EndpointState;
  }[];
}

class FakeRegistry implements EngineRegistry {
  readonly sent: { deviceId: string; endpointId: number; command: HubCommand }[] = [];
  /** Set to make `execute` throw, for the "a command failed" path. */
  failNext = false;
  /**
   * Whether a device reports its new state back after a command.
   *
   * Off by default so a test can hold the home still, and **on for the loop
   * tests**, because reporting back is exactly what closes a loop: a mains
   * relay publishes its new state within a second of being switched, and that
   * report is what sets the next rule off.
   */
  echo = false;
  /**
   * Something to hold a command open on — a slow radio, a write queued for a
   * sleeping device, an action list with a `wait` in it. Called per command,
   * so a test can hold one and let the next through.
   */
  hold: (() => Promise<void>) | undefined;
  /** How many commands are in `execute` at once, and the most there have
   *  ever been — which is how "one at a time" is checked at all. */
  inFlight = 0;
  peakInFlight = 0;
  private readonly devices: FakeDevice[] = [];

  constructor(private readonly events: HubEventBus) {}

  add(device: FakeDevice): void {
    this.devices.push(device);
  }

  listDevices() {
    return this.devices;
  }

  async execute(deviceId: string, endpointId: number, command: HubCommand): Promise<void> {
    this.inFlight += 1;
    this.peakInFlight = Math.max(this.peakInFlight, this.inFlight);
    try {
      await this.run(deviceId, endpointId, command);
    } finally {
      this.inFlight -= 1;
    }
  }

  private async run(deviceId: string, endpointId: number, command: HubCommand): Promise<void> {
    if (this.failNext) {
      this.failNext = false;
      throw new Error('the radio refused');
    }
    // Recorded before the hold, so a test can see a command that has been
    // handed to the radio and not yet answered.
    this.sent.push({ deviceId, endpointId, command });
    if (this.hold) await this.hold();
    if (!this.echo) return;
    const endpoint = this.devices
      .find((entry) => entry.id === deviceId)
      ?.endpoints.find((entry) => entry.endpointId === endpointId);
    if (!endpoint) return;
    if (command.type === 'power') this.report(deviceId, endpointId, { onOff: command.on });
    if (command.type === 'toggle') {
      this.report(deviceId, endpointId, { onOff: !(endpoint.state.onOff ?? false) });
    }
  }

  /** What a radio reporting a device's new state looks like from the bus. */
  report(deviceId: string, endpointId: number, patch: Partial<EndpointState>): void {
    const device = this.devices.find((entry) => entry.id === deviceId);
    const endpoint = device?.endpoints.find((entry) => entry.endpointId === endpointId);
    if (!endpoint) throw new Error(`no such endpoint ${deviceId}:${endpointId}`);
    endpoint.state = mergeState(endpoint.state, patch);
    this.events.emit('stateChanged', deviceId, endpointId, endpoint.state);
  }
}

let test: TestDb;
let events: HubEventBus;
let registry: FakeRegistry;
let store: AutomationStore;
let activity: ActivityService;
let engine: AutomationEngine;
let runs: AutomationRunEvent[];
let now = Date.UTC(2026, 5, 15, 12, 0, 0);

const structure: EngineStructure = {
  rooms: [{ id: kitchenId, name: 'Kitchen', zoneId: null }],
  zones: [],
};

/** Let whatever the bus set off finish. Firing is deliberately fire-and-forget
 *  on the report path, so a test has to wait for it the way a hub does. */
async function settle(times = 12): Promise<void> {
  for (let index = 0; index < times; index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

function parse(document: unknown): AutomationDocument {
  return automationDocumentSchema.parse(document);
}

/** Save a rule and switch it on — creation is deliberately off by default. */
async function install(document: unknown): Promise<string> {
  const record = await store.create(parse(document), null);
  await store.setEnabled(record.id, true);
  await engine.reload();
  return record.id;
}

beforeEach(async () => {
  test ??= (await openTestDb())!;
  await resetDb(test.db);

  now = Date.UTC(2026, 5, 15, 12, 0, 0);
  events = new HubEventBus();
  registry = new FakeRegistry(events);
  store = new AutomationStore(test.db);
  activity = new ActivityService(test.db, events);
  runs = [];
  events.on('automationRun', (event) => runs.push(event));

  registry.add({
    id: lampId,
    name: 'Kitchen lamp',
    roomId: kitchenId,
    online: true,
    endpoints: [
      {
        endpointId: 1,
        deviceKind: 'light',
        capabilities: ['onOff', 'level'],
        state: { ...emptyState(), onOff: false },
      },
    ],
  });
  registry.add({
    id: otherLampId,
    name: 'Counter lamp',
    roomId: kitchenId,
    online: true,
    endpoints: [
      {
        endpointId: 1,
        deviceKind: 'light',
        capabilities: ['onOff'],
        state: { ...emptyState(), onOff: false },
      },
    ],
  });
  registry.add({
    id: meterId,
    name: 'Washing machine',
    roomId: kitchenId,
    online: true,
    endpoints: [
      {
        endpointId: 1,
        deviceKind: 'outlet',
        capabilities: ['onOff', 'electricalPower'],
        state: { ...emptyState(), onOff: true, power: { activeMilliwatts: 400_000 } },
      },
    ],
  });
  registry.add({
    id: motionId,
    name: 'Hall motion',
    roomId: kitchenId,
    online: true,
    endpoints: [
      {
        endpointId: 1,
        deviceKind: 'sensor',
        capabilities: ['occupancy', 'battery'],
        state: { ...emptyState(), sensors: { occupied: false } },
      },
    ],
  });
  registry.add({
    id: buttonId,
    name: 'Bedside button',
    roomId: kitchenId,
    online: true,
    endpoints: [
      { endpointId: 1, deviceKind: 'remote', capabilities: ['event'], state: emptyState() },
    ],
  });

  engine = new AutomationEngine({
    store,
    registry,
    events,
    activity,
    log,
    readStructure: async () => structure,
    timezone: () => 'Europe/Berlin',
    now: () => now,
    statusNotifyMs: 40,
  });
  await engine.start();
});

afterAll(async () => {
  await engine?.stop();
  await test?.close();
});

const lampOn = {
  name: 'Light on movement',
  triggers: [
    {
      kind: 'deviceState',
      target: { deviceIds: [motionId] },
      path: 'sensors.occupied',
      op: 'eq',
      value: true,
    },
  ],
  actions: [
    { kind: 'deviceCommand', target: { deviceIds: [lampId] }, command: { type: 'power', on: true } },
  ],
};

// ── Firing on the crossing ───────────────────────────────────────────────────

describe('a rule watching the home', () => {
  it('fires on the crossing and stays quiet while the test holds', async () => {
    await install(lampOn);

    registry.report(motionId, 1, { sensors: { occupied: true } });
    await settle();
    expect(registry.sent).toHaveLength(1);

    // The sensor goes on saying "occupied" every thirty seconds. That is not
    // news, and each repeat would otherwise be another command to the relay.
    registry.report(motionId, 1, { sensors: { occupied: true } });
    registry.report(motionId, 1, { sensors: { occupied: true } });
    await settle();
    expect(registry.sent).toHaveLength(1);
  });

  it('says nothing about a condition that was already true when it started', async () => {
    // The `REACHABILITY_QUIET_MS` judgement: a rule fires on a transition it
    // watched, and a hub that has just come back has watched none.
    registry.report(motionId, 1, { sensors: { occupied: true } });
    await install(lampOn);

    registry.report(motionId, 1, { sensors: { occupied: true } });
    await settle();
    expect(registry.sent).toHaveLength(0);
  });

  it('fires again once the test has stopped holding and comes back', async () => {
    await install(lampOn);
    registry.report(motionId, 1, { sensors: { occupied: true } });
    await settle();
    registry.report(motionId, 1, { sensors: { occupied: false } });
    await settle();

    now += 60_000;
    registry.report(motionId, 1, { sensors: { occupied: true } });
    await settle();
    expect(registry.sent).toHaveLength(2);
  });

  it('costs nothing on the report path for a device nothing watches', async () => {
    await install(lampOn);
    registry.report(meterId, 1, { power: { activeMilliwatts: 1_000 } });
    await settle(2);
    expect(runs).toHaveLength(0);
  });
});

// ── The guards, end to end ───────────────────────────────────────────────────

describe('protecting the devices', () => {
  it('does not send a command that would change nothing, and says so in the trace', async () => {
    registry.report(lampId, 1, { onOff: true });
    await install(lampOn);

    registry.report(motionId, 1, { sensors: { occupied: true } });
    await settle();

    expect(registry.sent).toHaveLength(0);
    const trace = await store.runs(runs[0]!.automationId);
    const steps = trace[0]!.steps as { kind: string; detail?: string }[];
    expect(steps.some((step) => step.kind === 'refused' && step.detail?.includes('already'))).toBe(true);
  });

  it('holds the minimum gap between two commands to one device', async () => {
    const flip = {
      name: 'Follow the meter',
      triggers: [
        { kind: 'deviceState', target: { deviceIds: [meterId] }, path: 'onOff', op: 'changed' },
      ],
      actions: [
        { kind: 'deviceCommand', target: { deviceIds: [lampId] }, command: { type: 'toggle' } },
      ],
    };
    await install(flip);

    registry.report(meterId, 1, { onOff: false });
    await settle();
    registry.report(meterId, 1, { onOff: true });
    await settle();

    // Two genuine crossings, half a second apart in the home's own clock.
    expect(registry.sent).toHaveLength(1);
    expect(runs.at(-1)?.refused).toBe(1);
  });

  it('switches a runaway rule off, records why, and puts it in the home’s history', async () => {
    const id = await install({
      name: 'Runaway',
      triggers: [
        { kind: 'deviceState', target: { deviceIds: [meterId] }, path: 'onOff', op: 'changed' },
      ],
      actions: [{ kind: 'logActivity', message: 'tick' }],
    });

    // The meter starts on, so the first report of `true` is not a change and
    // does not fire — hence two more turns than the limit.
    for (let index = 0; index <= DEFAULT_GUARD_LIMITS.runawayRuns + 1; index += 1) {
      registry.report(meterId, 1, { onOff: index % 2 === 0 });
      await settle(4);
      now += 1_000;
    }

    const [row] = await test.db.select().from(automationsTable).where(eq(automationsTable.id, id));
    expect(row?.enabled).toBe(false);
    expect(row?.disabledReason).toContain('switched off');

    // The one automatic firing that does reach the activity log, because it
    // is a discrete transition somebody has to be able to find a week later.
    const entries = await activity.list(50);
    expect(entries.some((entry) => entry.kind === 'automation.disabled')).toBe(true);
  });

  it('cuts a chain of automations that set each other off', async () => {
    // A watches one lamp and switches the other; B does the reverse. Every
    // link is legitimate on its own, and a mains relay reporting its new
    // state — which `echo` models — is what closes the circle.
    //
    // The per-device gap is turned off for this test on purpose: it would
    // stop the chain first and hide whether the *depth* cap works at all.
    await engine.stop();
    registry.echo = true;
    engine = new AutomationEngine({
      store,
      registry,
      events,
      activity,
      log,
      readStructure: async () => structure,
      timezone: () => 'Europe/Berlin',
      now: () => now,
      guardLimits: { minCommandIntervalMs: 0, maxCommandsPerHour: 10_000, maxCommandsPerDay: 10_000 },
    });
    await engine.start();

    await install({
      name: 'A',
      triggers: [
        { kind: 'deviceState', target: { deviceIds: [otherLampId] }, path: 'onOff', op: 'changed' },
      ],
      actions: [
        { kind: 'deviceCommand', target: { deviceIds: [lampId] }, command: { type: 'toggle' } },
      ],
    });
    await install({
      name: 'B',
      triggers: [{ kind: 'deviceState', target: { deviceIds: [lampId] }, path: 'onOff', op: 'changed' }],
      actions: [
        { kind: 'deviceCommand', target: { deviceIds: [otherLampId] }, command: { type: 'toggle' } },
      ],
    });

    // One change nobody automated: somebody flips the counter lamp.
    registry.report(otherLampId, 1, { onOff: true });
    await settle(40);

    // The chain runs and then stops. Without the depth cap this never ends.
    expect(runs.length).toBeGreaterThan(1);
    expect(runs.some((event) => event.refused > 0)).toBe(true);
    expect(
      runs.flatMap((event) => (event.detail ? [event.detail] : [])).join(' '),
    ).toContain('chain of automations');
    expect(registry.sent.length).toBeLessThan(12);
  });
});

// ── Holding a reading ────────────────────────────────────────────────────────

describe('"and it stayed there"', () => {
  const held = {
    name: 'Lights off when still',
    triggers: [
      {
        kind: 'deviceState',
        target: { deviceIds: [motionId] },
        path: 'sensors.occupied',
        op: 'eq',
        value: false,
        for: 60,
      },
    ],
    actions: [
      { kind: 'deviceCommand', target: { deviceIds: [lampId] }, command: { type: 'power', on: false } },
    ],
  };

  it('waits for the hold before it fires', async () => {
    registry.report(lampId, 1, { onOff: true });
    registry.report(motionId, 1, { sensors: { occupied: true } });
    await install(held);

    registry.report(motionId, 1, { sensors: { occupied: false } });
    await settle(2);
    expect(registry.sent).toHaveLength(0);

    await new Promise((resolve) => setTimeout(resolve, 90));
    await settle();
    expect(registry.sent).toHaveLength(1);
  });

  it('drops the hold if the reading comes back', async () => {
    // A PIR clears the second nobody moves; a room going dark around somebody
    // reading is why people give up on motion lighting.
    registry.report(lampId, 1, { onOff: true });
    registry.report(motionId, 1, { sensors: { occupied: true } });
    await install(held);

    registry.report(motionId, 1, { sensors: { occupied: false } });
    await settle(2);
    registry.report(motionId, 1, { sensors: { occupied: true } });
    await settle(2);

    await new Promise((resolve) => setTimeout(resolve, 90));
    await settle();
    expect(registry.sent).toHaveLength(0);
  });
});

// ── Conditions ───────────────────────────────────────────────────────────────

describe('conditions', () => {
  it('skips the run when one does not hold, and says which', async () => {
    await install({
      ...lampOn,
      // Noon in Berlin is 14:00; the window is the night.
      conditions: [{ kind: 'timeRange', from: '22:00', to: '06:00' }],
    });

    registry.report(motionId, 1, { sensors: { occupied: true } });
    await settle();

    expect(registry.sent).toHaveLength(0);
    expect(runs.at(-1)?.outcome).toBe('skipped');
    expect(runs.at(-1)?.detail).toContain('condition');
  });

  it('runs when the window is open', async () => {
    await install({
      ...lampOn,
      conditions: [{ kind: 'timeRange', from: '06:00', to: '22:00' }],
    });
    registry.report(motionId, 1, { sensors: { occupied: true } });
    await settle();
    expect(registry.sent).toHaveLength(1);
  });

  it('asks whether a mode is switched on', async () => {
    const securityId = await install({
      name: 'Security',
      triggers: [{ kind: 'manual' }],
      actions: [{ kind: 'logActivity', message: 'armed' }],
      offActions: [{ kind: 'logActivity', message: 'disarmed' }],
    });
    await install({
      ...lampOn,
      conditions: [{ kind: 'automationActive', automationId: securityId, is: true }],
    });

    registry.report(motionId, 1, { sensors: { occupied: true } });
    await settle();
    expect(registry.sent).toHaveLength(0);

    await engine.setActive(securityId, true, { name: 'Anna' });
    now += 60_000;
    registry.report(motionId, 1, { sensors: { occupied: false } });
    await settle();
    registry.report(motionId, 1, { sensors: { occupied: true } });
    await settle();
    expect(registry.sent).toHaveLength(1);
  });
});

// ── Buttons and modes ────────────────────────────────────────────────────────

describe('what a person presses', () => {
  it('runs a one-shot button and writes it to the home’s history', async () => {
    const id = await install({
      name: 'I’m leaving',
      triggers: [{ kind: 'manual' }],
      actions: [
        {
          kind: 'deviceCommand',
          target: { select: { roomId: kitchenId, kind: 'light', capability: 'onOff' } },
          command: { type: 'power', on: false },
        },
      ],
    });
    registry.report(lampId, 1, { onOff: true });
    registry.report(otherLampId, 1, { onOff: true });

    expect(await engine.runManually(id, { name: 'Anna' })).toBe(true);
    await settle();

    // The selector reached both lamps.
    expect(registry.sent).toHaveLength(2);
    const entries = await activity.list(10);
    expect(entries[0]?.kind).toBe('automation.ran');
    expect(entries[0]?.message).toContain('Anna');
  });

  it('writes the press as the presser’s, and still writes it once they have gone', async () => {
    const id = await install({
      name: 'Lights out',
      triggers: [{ kind: 'manual' }],
      actions: [{ kind: 'deviceCommand', target: { deviceIds: [lampId] }, command: { type: 'toggle' } }],
    });
    // Nobody has this id — a member removed while a `wait` held the run, and
    // `activity.member_id` is a foreign key, so the row naming them is
    // refused. The press is still written, with the sentence saying who.
    await engine.runManually(id, {
      name: 'Anna’s “Node-RED”',
      memberId: randomUUID(),
      data: { via: 'api', apiKeyName: 'Node-RED' },
    });
    await engine.settled();
    const [entry] = await activity.list(1);
    expect(entry).toMatchObject({ kind: 'automation.ran', message: 'Anna’s “Node-RED” pressed Lights out' });
    expect(entry?.memberId).toBeNull();
    expect(entry?.data).toMatchObject({ via: 'api', apiKeyName: 'Node-RED', automationName: 'Lights out' });
  });

  it('answers a press as soon as the run is under way, never when it ends', async () => {
    /**
     * The `POST /devices/:id/remap` lesson, in the module where it costs the
     * most: an action list can hold a `wait` of up to fifteen minutes, and the
     * phone that pressed the button gives the hub ten seconds. Awaiting the
     * run reported a failure on every press that did something slow, over a
     * house doing exactly what it was asked — and this call resolving at all
     * while the radio still has the first command is the whole assertion.
     */
    const id = await install({
      name: 'Slow one',
      triggers: [{ kind: 'manual' }],
      actions: [
        { kind: 'deviceCommand', target: { deviceIds: [lampId] }, command: { type: 'power', on: true } },
        { kind: 'deviceCommand', target: { deviceIds: [otherLampId] }, command: { type: 'power', on: true } },
      ],
    });

    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    registry.hold = () => held;

    expect(await engine.runManually(id, { name: 'Anna' })).toBe(true);
    await settle();
    // The first command is with the radio and the second has not been reached,
    // so the run is plainly still going — and the press has already answered.
    expect(registry.sent).toHaveLength(1);

    registry.hold = undefined;
    release();
    await engine.settled();
    expect(registry.sent).toHaveLength(2);
  });

  it('runs a queued rule one at a time, however many are waiting', async () => {
    /**
     * Two firings that arrive while a third is in flight both awaited the
     * *same* handle and then resumed in the same microtask drain — so they
     * ran side by side, which is the one thing `queued` promises not to do,
     * and the loser's handle replaced the winner's in the running map so a
     * fourth firing queued behind a run that had already been forgotten.
     *
     * Two holds, because the fault only shows when the *first* run finishes:
     * that is the moment both waiters wake.
     */
    const id = await install({
      name: 'Queued',
      mode: 'queued',
      triggers: [{ kind: 'manual' }],
      actions: [
        { kind: 'deviceCommand', target: { deviceIds: [lampId] }, command: { type: 'toggle' } },
      ],
    });

    let releaseFirst!: () => void;
    let releaseRest!: () => void;
    const first = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const rest = new Promise<void>((resolve) => {
      releaseRest = resolve;
    });
    let commands = 0;
    registry.hold = () => {
      commands += 1;
      // Past the two-second floor between commands to one endpoint, or the
      // second and third runs are refused for a reason that has nothing to do
      // with what this is testing.
      now += 5_000;
      return commands === 1 ? first : rest;
    };

    await engine.runManually(id, { name: 'Anna' });
    await settle();
    await engine.runManually(id, { name: 'Anna' });
    await engine.runManually(id, { name: 'Anna' });
    await settle();
    expect(registry.sent).toHaveLength(1);

    // The first finishes, and both waiters wake in the same drain.
    releaseFirst();
    await settle();
    expect(registry.peakInFlight).toBe(1);

    releaseRest();
    registry.hold = undefined;
    await engine.settled();
    expect(registry.sent).toHaveLength(3);
  });

  it('holds a rule to the limits its own author declared', async () => {
    /**
     * `guards: { minIntervalMs, maxRunsPerHour }` is validated, stored, and
     * set by a shipped template — and was read by nothing, so the "second
     * belt" the `low_battery` preset promises against a battery dithering
     * across 15% did not exist. Only ever *stricter*: everything in `admit`
     * still applies underneath.
     */
    const id = await install({
      name: 'Boiler',
      triggers: [
        {
          kind: 'deviceState',
          target: { deviceIds: [motionId] },
          path: 'sensors.occupied',
          op: 'eq',
          value: true,
        },
      ],
      actions: [
        { kind: 'deviceCommand', target: { deviceIds: [lampId] }, command: { type: 'toggle' } },
      ],
      guards: { minIntervalMs: 10 * 60_000 },
    });
    expect(id).toBeTruthy();

    registry.report(motionId, 1, { sensors: { occupied: true } });
    await settle();
    expect(registry.sent).toHaveLength(1);

    // Five minutes later — past the engine's own two-second floor, and well
    // inside the ten this rule asked for.
    now += 5 * 60_000;
    registry.report(motionId, 1, { sensors: { occupied: false } });
    await settle();
    registry.report(motionId, 1, { sensors: { occupied: true } });
    await settle();
    expect(registry.sent).toHaveLength(1);
    // And it says why, in the trace, rather than looking like nothing
    // happened.
    expect(runs.at(-1)?.outcome).toBe('skipped');

    now += 10 * 60_000;
    registry.report(motionId, 1, { sensors: { occupied: false } });
    await settle();
    registry.report(motionId, 1, { sensors: { occupied: true } });
    await settle();
    expect(registry.sent).toHaveLength(2);
  });

  it('runs offActions when a mode is switched off, and skips its conditions', async () => {
    const id = await install({
      name: 'Night',
      triggers: [{ kind: 'manual' }],
      // Never true at noon: turning a mode *off* must not be gated on it, or
      // a house stays locked in a mode because of the hour.
      conditions: [{ kind: 'timeRange', from: '22:00', to: '23:00' }],
      actions: [
        { kind: 'deviceCommand', target: { deviceIds: [lampId] }, command: { type: 'power', on: false } },
      ],
      offActions: [
        { kind: 'deviceCommand', target: { deviceIds: [lampId] }, command: { type: 'power', on: true } },
      ],
    });

    await engine.setActive(id, true, { name: 'Anna' });
    await settle();
    expect(registry.sent).toHaveLength(0);

    await engine.setActive(id, false, { name: 'Anna' });
    await settle();
    expect(registry.sent).toHaveLength(1);
    expect(registry.sent[0]?.command).toEqual({ type: 'power', on: true });
  });

  it('fires on a button press, and only for the gesture asked for', async () => {
    await install({
      name: 'Double press',
      triggers: [{ kind: 'deviceEvent', target: { deviceIds: [buttonId] }, gesture: 'double' }],
      actions: [
        { kind: 'deviceCommand', target: { deviceIds: [lampId] }, command: { type: 'toggle' } },
      ],
    });

    registry.report(buttonId, 1, { event: { button: 'main', gesture: 'single', at: 1 } });
    await settle();
    registry.report(buttonId, 1, { event: { button: 'main', gesture: 'double', at: 2 } });
    await settle();

    expect(registry.sent).toHaveLength(1);
  });
});

// ── The clock ────────────────────────────────────────────────────────────────

describe('the scheduler', () => {
  const atTwo = {
    name: 'Afternoon',
    triggers: [{ kind: 'schedule', at: '14:00' }],
    actions: [
      { kind: 'deviceCommand', target: { deviceIds: [lampId] }, command: { type: 'power', on: true } },
    ],
  };

  it('fires in the minute it is in, once', async () => {
    await install(atTwo);

    // 12:00 UTC is 14:00 in Berlin.
    await engine.tick();
    await settle();
    expect(registry.sent).toHaveLength(1);

    // Two more ticks inside the same minute change nothing.
    now += 20_000;
    await engine.tick();
    now += 20_000;
    await engine.tick();
    await settle();
    expect(registry.sent).toHaveLength(1);
  });

  it('does not make up an occurrence the hub was down for', async () => {
    await install(atTwo);
    // The hub comes back at half past — the minute has gone, and a heater
    // told to come on at seven should not come on at nine.
    now = Date.UTC(2026, 5, 15, 12, 30, 0);
    await engine.tick();
    await settle();
    expect(registry.sent).toHaveLength(0);
  });

  it('honours the days it was given', async () => {
    // 15 June 2026 is a Monday.
    await install({ ...atTwo, triggers: [{ kind: 'schedule', at: '14:00', days: [0, 6] }] });
    await engine.tick();
    await settle();
    expect(registry.sent).toHaveLength(0);
  });

  it('holds everything while the clock is implausible', async () => {
    await install(atTwo);
    now = Date.UTC(2001, 0, 1, 12, 0, 0);
    await engine.tick();
    await settle();
    expect(registry.sent).toHaveLength(0);
  });

  it('arms an interval rather than firing it on the first tick', async () => {
    await install({
      name: 'Every ten minutes',
      triggers: [{ kind: 'interval', everyMs: 10 * 60_000 }],
      actions: [{ kind: 'logActivity', message: 'tick' }],
    });

    await engine.tick();
    await settle();
    // A hub restart is not an interval elapsing.
    expect(runs).toHaveLength(0);

    now += 10 * 60_000;
    await engine.tick();
    await settle();
    expect(runs).toHaveLength(1);
  });
});

// ── What an automatic update has to stay out of the way of ───────────────────

describe('what the hub asks before updating itself', () => {
  const twentyMinutes = 20 * 60_000;
  const atFiveToMidnight = {
    name: 'Night',
    triggers: [{ kind: 'schedule', at: '00:05' }],
    actions: [{ kind: 'logActivity', message: 'night' }],
  };

  it('sees a schedule coming inside the horizon, and not one beyond it', async () => {
    await install({ ...atFiveToMidnight, triggers: [{ kind: 'schedule', at: '14:00' }] });
    // 11:50 UTC is 13:50 in Berlin: ten minutes out.
    expect(engine.scheduledWithin(Date.UTC(2026, 5, 15, 11, 50), twentyMinutes)).toBe(true);
    // Half an hour out is beyond twenty minutes.
    expect(engine.scheduledWithin(Date.UTC(2026, 5, 15, 11, 30), twentyMinutes)).toBe(false);
  });

  it('looks across midnight, at the day the rule fires on', async () => {
    // 15 June 2026 is a Monday, and 21:50 UTC is 23:50 in Berlin — so the next
    // 00:05 is Tuesday's, which is the day this rule is for.
    await install({ ...atFiveToMidnight, triggers: [{ kind: 'schedule', at: '00:05', days: [2] }] });
    expect(engine.scheduledWithin(Date.UTC(2026, 5, 15, 21, 50), twentyMinutes)).toBe(true);
  });

  it('honours the days a rule was given', async () => {
    // Monday's 00:05 has been and gone, and Tuesday is not one of its days.
    await install({ ...atFiveToMidnight, triggers: [{ kind: 'schedule', at: '00:05', days: [1] }] });
    expect(engine.scheduledWithin(Date.UTC(2026, 5, 15, 21, 50), twentyMinutes)).toBe(false);
  });

  it('counts only the rules that are switched on', async () => {
    const id = await install(atFiveToMidnight);
    expect(engine.scheduledHours()).toEqual([0]);
    await store.setEnabled(id, false);
    await engine.reload();
    expect(engine.scheduledHours()).toEqual([]);
    expect(engine.scheduledWithin(Date.UTC(2026, 5, 15, 21, 50), twentyMinutes)).toBe(false);
  });

  it('knows when a run is still going', async () => {
    // What a restart would end half done — a `wait`, or a radio still holding
    // the first of two commands.
    const id = await install({
      name: 'Slow one',
      triggers: [{ kind: 'manual' }],
      actions: [
        { kind: 'deviceCommand', target: { deviceIds: [lampId] }, command: { type: 'power', on: true } },
      ],
    });
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    registry.hold = () => held;

    expect(engine.hasRunInFlight()).toBe(false);
    await engine.runManually(id, { name: 'Anna' });
    await settle();
    expect(engine.hasRunInFlight()).toBe(true);

    registry.hold = undefined;
    release();
    await engine.settled();
    expect(engine.hasRunInFlight()).toBe(false);
  });

  it('counts a "for" still waiting out its time, and lets go of it with its rule', async () => {
    // "The hall has been empty for twenty minutes", ten minutes in. A restart
    // would adopt the hall as it finds it and say nothing, so the light this
    // rule was about to switch off would stay on all night.
    registry.report(lampId, 1, { onOff: true });
    registry.report(motionId, 1, { sensors: { occupied: true } });
    const id = await install({
      name: 'Hall empty',
      triggers: [
        {
          kind: 'deviceState',
          target: { deviceIds: [motionId] },
          path: 'sensors.occupied',
          op: 'eq',
          value: false,
          for: 20 * 60_000,
        },
      ],
      actions: [
        { kind: 'deviceCommand', target: { deviceIds: [lampId] }, command: { type: 'power', on: false } },
      ],
    });
    expect(engine.hasRunInFlight()).toBe(false);

    registry.report(motionId, 1, { sensors: { occupied: false } });
    await settle(2);
    expect(engine.hasRunInFlight()).toBe(true);

    // A rule switched off takes its hold with it, rather than holding off the
    // hub's updates for a light it will never switch.
    await store.setEnabled(id, false);
    await engine.reload();
    expect(engine.hasRunInFlight()).toBe(false);
  });
});

// ── Rules this build cannot read ─────────────────────────────────────────────

describe('a document from a newer build', () => {
  it('is kept, reported and not run', async () => {
    // What `install.sh` rolling back to the previous release looks like from
    // in here: the migration has run, and the row names a node this build has
    // never heard of.
    await test.db.insert(automationsTable).values({
      name: 'From the future',
      enabled: true,
      document: {
        version: 1,
        name: 'From the future',
        triggers: [{ kind: 'sunrise', offsetMinutes: -30 }],
        actions: [{ kind: 'teleport' }],
      },
    });
    await engine.reload();

    expect(engine.list()).toHaveLength(0);
    expect(engine.unreadableRules()).toHaveLength(1);
    expect(engine.unreadableRules()[0]?.name).toBe('From the future');

    // And the row is still there, so the newer build finds it again.
    const rows = await test.db.select().from(automationsTable);
    expect(rows).toHaveLength(1);
  });
});

// ── Traces ───────────────────────────────────────────────────────────────────

describe('the trace', () => {
  it('records what ran, per rule, and prunes to a bound', async () => {
    const id = await install({
      name: 'Noisy',
      triggers: [
        { kind: 'deviceState', target: { deviceIds: [meterId] }, path: 'onOff', op: 'changed' },
      ],
      actions: [{ kind: 'logActivity', message: 'tick' }],
    });

    for (let index = 0; index < 5; index += 1) {
      registry.report(meterId, 1, { onOff: index % 2 === 0 });
      await settle(3);
      now += 1_000;
    }

    const trace = await store.runs(id);
    expect(trace.length).toBeGreaterThan(0);
    expect(trace[0]?.cause).toContain('Washing machine');
    expect(trace[0]?.outcome).toBe('ran');
  });

  it('records a command the radio refused without failing the run', async () => {
    await install(lampOn);
    registry.failNext = true;
    registry.report(motionId, 1, { sensors: { occupied: true } });
    await settle();

    expect(runs.at(-1)?.refused).toBe(1);
    expect(runs.at(-1)?.outcome).toBe('ran');
  });
});

/** A stored trace's steps — a JSON column, so `unknown` until it is said. */
function stepsOf(trace: { steps: unknown } | undefined): { kind: string; summary: string; detail?: string }[] {
  return (trace?.steps ?? []) as { kind: string; summary: string; detail?: string }[];
}

describe('what a run says, in the home’s own words', () => {
  it('names what set it off by the room, and keeps the exact terms beside it', async () => {
    const id = await install(lampOn);
    registry.report(motionId, 1, { sensors: { occupied: true } });
    await settle();

    expect(runs.at(-1)?.cause).toBe('Motion in the Kitchen');
    expect(runs.at(-1)?.causeDetail).toBe('Hall motion · sensors.occupied eq true');

    const [trace] = await store.runs(id);
    expect(trace?.cause).toBe('Motion in the Kitchen');
    expect(trace?.causeDetail).toBe('Hall motion · sensors.occupied eq true');
    // The step says what happened to the device; the command is the detail.
    expect(trace?.steps).toMatchObject([
      { kind: 'command', summary: 'Kitchen lamp turned on', detail: 'power on=true' },
    ]);
  });

  it('says a device that did not answer did not answer, and that it was offline', async () => {
    const id = await install(lampOn);
    registry.listDevices().find((device) => device.id === lampId)!.online = false;
    registry.failNext = true;
    registry.report(motionId, 1, { sensors: { occupied: true } });
    await settle();

    const [trace] = await store.runs(id);
    expect(trace?.steps).toMatchObject([
      {
        kind: 'refused',
        summary: 'Kitchen lamp didn’t answer — it was offline',
        detail: 'power on=true · the radio refused',
      },
    ]);
  });

  it('reads a device already as asked as a fact about it, not as a refusal', async () => {
    const id = await install(lampOn);
    registry.report(lampId, 1, { onOff: true });
    registry.report(motionId, 1, { sensors: { occupied: true } });
    await settle();

    const [trace] = await store.runs(id);
    expect(stepsOf(trace)[0]?.summary).toBe('Kitchen lamp was already on');
    // …and the rule's status does not count it as something going wrong.
    expect(engine.statusOf(id).today).toMatchObject({ runs: 1, problems: 0 });
    expect(engine.statusOf(id).lastProblem).toBeUndefined();
  });

  it('says the time for a schedule and who for a press, and the log keeps its sentence', async () => {
    await install({
      name: 'Afternoon',
      triggers: [{ kind: 'schedule', at: '14:00' }],
      actions: [{ kind: 'logActivity', message: 'tick' }],
    });
    await engine.tick();
    await settle();
    expect(runs.at(-1)?.cause).toBe('14:00');

    const id = await install({
      name: 'Leaving',
      triggers: [{ kind: 'manual' }],
      actions: [
        { kind: 'deviceCommand', target: { deviceIds: [lampId] }, command: { type: 'power', on: true } },
      ],
    });
    await engine.runManually(id, { name: 'Anna' });
    await engine.settled();
    expect(runs.at(-1)?.cause).toBe('Pressed by Anna');
    // The activity row is read without the rule's name above it, so it keeps
    // the whole sentence every shipped app already shows.
    expect((await activity.list(10))[0]?.message).toBe('Anna pressed Leaving');
  });

  it('writes why a firing was declined into a trace that would otherwise be empty', async () => {
    const id = await install({
      ...lampOn,
      conditions: [{ kind: 'timeRange', from: '22:00', to: '06:00' }],
    });
    registry.report(motionId, 1, { sensors: { occupied: true } });
    await settle();
    const [trace] = await store.runs(id);
    expect(trace?.outcome).toBe('skipped');
    expect(stepsOf(trace)[0]?.summary).toBe('A condition didn’t hold, so nothing ran.');
  });
});

describe('whether a rule is working', () => {
  it('counts the home’s own day: runs, the ones with a problem, and skips apart', async () => {
    const id = await install(lampOn);
    expect(engine.statusOf(id)).toEqual({
      today: { date: '2026-06-15', runs: 0, problems: 0, skipped: 0 },
    });

    registry.report(motionId, 1, { sensors: { occupied: true } });
    await settle();
    registry.report(motionId, 1, { sensors: { occupied: false } });
    registry.report(lampId, 1, { onOff: false });
    now += 60_000;
    registry.failNext = true;
    registry.report(motionId, 1, { sensors: { occupied: true } });
    await settle();

    const status = engine.statusOf(id);
    expect(status.today).toEqual({ date: '2026-06-15', runs: 2, problems: 1, skipped: 0 });
    expect(status.lastRun).toMatchObject({
      outcome: 'ran',
      cause: 'Motion in the Kitchen',
      problem: 'Kitchen lamp didn’t answer',
      at: new Date(now).toISOString(),
    });
    expect(status.lastProblem).toMatchObject({ reason: 'Kitchen lamp didn’t answer' });
  });

  it('keeps a skip out of the runs, and remembers why', async () => {
    const id = await install({
      ...lampOn,
      conditions: [{ kind: 'timeRange', from: '22:00', to: '06:00' }],
    });
    registry.report(motionId, 1, { sensors: { occupied: true } });
    await settle();
    const status = engine.statusOf(id);
    expect(status.today).toMatchObject({ runs: 0, skipped: 1 });
    expect(status.lastRun).toBeUndefined();
    expect(status.lastSkipped).toMatchObject({
      cause: 'Motion in the Kitchen',
      reason: 'A condition didn’t hold, so nothing ran.',
    });
  });

  it('starts the count again at the home’s midnight, not at UTC’s', async () => {
    const id = await install(lampOn);
    // 21:30 UTC on the 15th is 23:30 in Berlin.
    now = Date.UTC(2026, 5, 15, 21, 30);
    registry.report(motionId, 1, { sensors: { occupied: true } });
    await settle();
    expect(engine.statusOf(id).today).toMatchObject({ date: '2026-06-15', runs: 1 });

    // 22:30 UTC is still the 15th in UTC and already the 16th at home — and
    // nothing has to fire for the count to have rolled over.
    now = Date.UTC(2026, 5, 15, 22, 30);
    expect(engine.statusOf(id).today).toEqual({ date: '2026-06-16', runs: 0, problems: 0, skipped: 0 });
    expect(engine.statusOf(id).lastRun?.cause).toBe('Motion in the Kitchen');
  });

  it('says when a button was pressed and by whom, and since when a mode has been on', async () => {
    const buttonRule = await install({
      name: 'Leaving',
      triggers: [{ kind: 'manual' }],
      actions: [{ kind: 'logActivity', message: 'bye' }],
    });
    await engine.runManually(buttonRule, { name: 'Anna' });
    await engine.settled();
    expect(engine.statusOf(buttonRule).lastPressed).toEqual({ at: new Date(now).toISOString(), by: 'Anna' });

    const mode = await install({
      name: 'Night',
      triggers: [{ kind: 'manual' }],
      actions: [{ kind: 'logActivity', message: 'on' }],
      offActions: [{ kind: 'logActivity', message: 'off' }],
    });
    expect(engine.statusOf(mode).activeSince).toBeUndefined();
    await engine.setActive(mode, true, { name: 'Anna' });
    await engine.settled();
    expect(engine.statusOf(mode).activeSince).toBe(new Date(now).toISOString());
    await engine.setActive(mode, false, { name: 'Anna' });
    await engine.settled();
    expect(engine.statusOf(mode).activeSince).toBeUndefined();
  });

  it('says when a rule on a clock fires next, in the home’s timezone and on its days', async () => {
    // Monday 15 June 2026, 12:00 UTC — 14:00 in Berlin.
    const evening = await install({
      name: 'Evening',
      triggers: [{ kind: 'schedule', at: '19:30' }],
      actions: [{ kind: 'logActivity', message: 'tick' }],
    });
    expect(engine.statusOf(evening).nextRunAt).toBe('2026-06-15T17:30:00.000Z');

    const morning = await install({
      name: 'Morning',
      triggers: [{ kind: 'schedule', at: '07:00', days: [3] }],
      actions: [{ kind: 'logActivity', message: 'tick' }],
    });
    // Wednesday the 17th, 07:00 Berlin summer time.
    expect(engine.statusOf(morning).nextRunAt).toBe('2026-06-17T05:00:00.000Z');

    // A rule that is switched off is not about to do anything.
    await store.setEnabled(evening, false);
    await engine.reload();
    expect(engine.statusOf(evening).nextRunAt).toBeUndefined();
    // …and neither is one with no clock in it.
    expect(engine.statusOf(await install(lampOn)).nextRunAt).toBeUndefined();
  });

  it('crosses a change of summer time without being an hour out', async () => {
    const id = await install({
      name: 'Morning',
      triggers: [{ kind: 'schedule', at: '07:00' }],
      actions: [{ kind: 'logActivity', message: 'tick' }],
    });
    // Saturday 24 October 2026, noon in Berlin (UTC+2); clocks go back that night.
    now = Date.UTC(2026, 9, 24, 10, 0);
    expect(engine.statusOf(id).nextRunAt).toBe('2026-10-25T06:00:00.000Z');
  });

  it('announces a rule that fires over and over once, then once more to catch up', async () => {
    const heard: unknown[] = [];
    events.on('automationStatus', (event) => heard.push(event));
    const id = await install({
      name: 'Noisy',
      triggers: [{ kind: 'deviceState', target: { deviceIds: [meterId] }, path: 'onOff', op: 'changed' }],
      actions: [{ kind: 'logActivity', message: 'tick' }],
    });

    // The throttle reads the process's clock, not the home's — `Date.now()`
    // and a timer — so that is the one held still here and moved by hand.
    // Left running, the test raced it: on a loaded machine six firings
    // outlast the forty milliseconds, and catch-ups went out mid-loop.
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    try {
      for (let index = 0; index < 6; index += 1) {
        registry.report(meterId, 1, { onOff: index % 2 === 1 });
        // In place of `settle`, whose timer is fake now: this lets the firing
        // finish, then moves the clock on five milliseconds.
        await vi.advanceTimersByTimeAsync(5);
        now += 1_000;
      }
      // Six firings inside one window, one frame so far: the first, at once.
      expect(runs).toHaveLength(6);
      expect(heard).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(40);
      // …and one catch-up carrying the rule as it is now, not five more. The
      // count alone cannot say when that was read — a frame holds the book's
      // own `today`, which goes on counting — so the last run has to be the
      // sixth.
      expect(heard).toHaveLength(2);
      expect(heard[1]).toMatchObject({
        automationId: id,
        status: { today: { runs: 6 }, lastRun: { at: runs.at(-1)?.at } },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('is written down on a flush, never per firing, and read back by the next boot', async () => {
    const id = await install(lampOn);
    registry.report(motionId, 1, { sensors: { occupied: true } });
    await settle();
    // Nothing on disk yet: a firing is not a write.
    expect((await store.loadStatus()).size).toBe(0);

    await engine.flushStatus();
    expect((await store.loadStatus()).get(id)).toMatchObject({ today: { runs: 1 } });

    await engine.stop();
    engine = new AutomationEngine({
      store,
      registry,
      events,
      activity,
      log,
      readStructure: async () => structure,
      timezone: () => 'Europe/Berlin',
      now: () => now,
    });
    await engine.start();
    expect(engine.statusOf(id)).toMatchObject({
      today: { runs: 1, problems: 0 },
      lastRun: { cause: 'Motion in the Kitchen', outcome: 'ran' },
    });
  });

  it('forgets a rule that has gone', async () => {
    const id = await install(lampOn);
    registry.report(motionId, 1, { sensors: { occupied: true } });
    await settle();
    await engine.flushStatus();
    await store.remove(id);
    await engine.reload();
    expect((await store.loadStatus()).has(id)).toBe(false);
    expect(engine.statusOf(id).lastRun).toBeUndefined();
  });
});

describe('a command the radio took is not a command the device did', () => {
  const failure = (deviceId: string, kind = 'unreachable') => ({
    deviceId,
    property: 'state',
    kind,
    detail: 'Publish \'set\' \'state\' failed: no response from the device',
  });

  it('says a device was offline when it was asked, rather than that it did the thing', async () => {
    const id = await install(lampOn);
    registry.listDevices().find((device) => device.id === lampId)!.online = false;
    registry.report(motionId, 1, { sensors: { occupied: true } });
    await settle();

    // Still sent — a sleeping device takes it when it wakes — and said truly.
    expect(registry.sent).toHaveLength(1);
    const [trace] = await store.runs(id);
    expect(stepsOf(trace)).toMatchObject([
      { kind: 'command', summary: 'Kitchen lamp was offline when this was sent' },
    ]);
    expect(engine.statusOf(id)).toMatchObject({
      today: { runs: 1, problems: 1 },
      lastProblem: { reason: 'Kitchen lamp was offline when this was sent' },
    });
  });

  it('puts a finished run right when the radio then says the write never landed', async () => {
    const id = await install(lampOn);
    registry.report(motionId, 1, { sensors: { occupied: true } });
    await settle();
    const ranAt = new Date(now).toISOString();
    expect(stepsOf((await store.runs(id))[0])[0]?.summary).toBe('Kitchen lamp turned on');
    expect(engine.statusOf(id).today).toMatchObject({ runs: 1, problems: 0 });

    const heard: unknown[] = [];
    events.on('automationStatus', (event) => heard.push(event));
    now += 9_000;
    events.emit('commandFailed', failure(lampId));
    await settle();

    // The step that was never true is replaced where it stood, not followed.
    expect(stepsOf((await store.runs(id))[0])).toEqual([
      {
        at: ranAt,
        kind: 'refused',
        summary: 'Kitchen lamp didn’t answer',
        detail: expect.stringContaining('power on=true · Publish'),
        problem: true,
      },
    ]);
    const status = engine.statusOf(id);
    expect(status.today).toMatchObject({ runs: 1, problems: 1 });
    expect(status.lastRun).toMatchObject({ at: ranAt, outcome: 'ran', problem: 'Kitchen lamp didn’t answer' });
    expect(status.lastProblem).toEqual({ at: ranAt, outcome: 'ran', reason: 'Kitchen lamp didn’t answer' });
    // …and whoever is watching the rule is told, inside the usual throttle.
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(heard.at(-1)).toMatchObject({ automationId: id, status: { today: { problems: 1 } } });

    // One failure, one problem: a second word about the same write changes nothing.
    events.emit('commandFailed', failure(lampId));
    await settle();
    expect(engine.statusOf(id).today.problems).toBe(1);
  });

  it('corrects a run that is still going, and counts the problem once when it reports', async () => {
    const id = await install({
      name: 'Both lamps',
      triggers: [{ kind: 'manual' }],
      actions: [
        { kind: 'deviceCommand', target: { deviceIds: [lampId] }, command: { type: 'power', on: true } },
        { kind: 'deviceCommand', target: { deviceIds: [otherLampId] }, command: { type: 'power', on: true } },
      ],
    });
    // The first command goes straight through; the second is held open.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let calls = 0;
    registry.hold = () => ((calls += 1) === 1 ? Promise.resolve() : gate);

    await engine.runManually(id, { name: 'Anna' });
    await settle();
    expect(registry.sent).toHaveLength(2);
    expect(runs).toHaveLength(0);

    events.emit('commandFailed', failure(lampId));
    release();
    await engine.settled();
    await settle();

    expect(stepsOf((await store.runs(id))[0]).map((step) => [step.kind, step.summary])).toEqual([
      ['refused', 'Kitchen lamp didn’t answer'],
      ['command', 'Counter lamp turned on'],
    ]);
    expect(engine.statusOf(id)).toMatchObject({
      today: { runs: 1, problems: 1 },
      lastRun: { problem: 'Kitchen lamp didn’t answer' },
    });
  });

  it('leaves a run alone over a failure too late, or about a device it never worked', async () => {
    const id = await install(lampOn);
    registry.report(motionId, 1, { sensors: { occupied: true } });
    await settle();

    events.emit('commandFailed', failure(otherLampId));
    now += 5 * 60_000;
    events.emit('commandFailed', failure(lampId));
    await settle();

    expect(stepsOf((await store.runs(id))[0])[0]?.summary).toBe('Kitchen lamp turned on');
    expect(engine.statusOf(id).today.problems).toBe(0);
  });
});

describe('which steps were a problem', () => {
  /**
   * `kind` cannot say it: a guard declining "it is already on" and a lamp that
   * did not answer are both `refused`, inside a run whose outcome is `ran`.
   * `problem` on the step is what the rule's status counted, said per step.
   */
  it('marks a device that did not answer, and not one that was already as asked', async () => {
    const id = await install({
      name: 'Both lamps',
      triggers: [{ kind: 'manual' }],
      actions: [
        { kind: 'deviceCommand', target: { deviceIds: [lampId] }, command: { type: 'power', on: true } },
        { kind: 'deviceCommand', target: { deviceIds: [otherLampId] }, command: { type: 'power', on: true } },
        { kind: 'deviceCommand', target: { deviceIds: [meterId] }, command: { type: 'power', on: false } },
      ],
    });
    // The first lamp is already on; the second will not answer; the third works.
    registry.report(lampId, 1, { onOff: true });
    let calls = 0;
    const execute = registry.execute.bind(registry);
    registry.execute = async (...args) => {
      if ((calls += 1) === 1) throw new Error('the radio refused');
      return execute(...args);
    };

    await engine.runManually(id, { name: 'Anna' });
    await engine.settled();
    await settle();

    const steps = stepsOf((await store.runs(id))[0]) as { kind: string; summary: string; problem?: true }[];
    expect(steps.map((step) => [step.kind, step.summary, step.problem])).toEqual([
      // The same `kind`, as every shipped build draws it — and only one is a problem.
      ['refused', 'Kitchen lamp was already on', undefined],
      ['refused', 'Counter lamp didn’t answer', true],
      ['command', 'Washing machine turned off', undefined],
    ]);
    // The frame counts the same steps, where `refused` counts both.
    expect(runs.at(-1)).toMatchObject({ outcome: 'ran', refused: 2, problems: 1 });
    // …and it is exactly what the rule's status counted.
    expect(engine.statusOf(id).today).toMatchObject({ runs: 1, problems: 1 });
  });

  it('marks nothing in a run that went as asked, or in one that was skipped', async () => {
    const id = await install(lampOn);
    registry.report(motionId, 1, { sensors: { occupied: true } });
    await settle();
    expect(runs.at(-1)).toMatchObject({ outcome: 'ran', problems: 0 });
    expect(stepsOf((await store.runs(id))[0]).some((step) => 'problem' in step)).toBe(false);

    const skipped = await install({
      ...lampOn,
      name: 'Night only',
      conditions: [{ kind: 'timeRange', from: '22:00', to: '06:00' }],
    });
    registry.report(motionId, 1, { sensors: { occupied: false } });
    now += 60_000;
    registry.report(motionId, 1, { sensors: { occupied: true } });
    await settle();
    const trace = (await store.runs(skipped))[0];
    expect(trace?.outcome).toBe('skipped');
    expect(stepsOf(trace).some((step) => 'problem' in step)).toBe(false);
  });

  it('marks a command sent to a device that was offline, though its kind is still "command"', async () => {
    const id = await install(lampOn);
    registry.listDevices().find((device) => device.id === lampId)!.online = false;
    registry.report(motionId, 1, { sensors: { occupied: true } });
    await settle();
    expect(stepsOf((await store.runs(id))[0])).toMatchObject([{ kind: 'command', problem: true }]);
    expect(runs.at(-1)).toMatchObject({ problems: 1 });
  });
});
