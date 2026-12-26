import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import path from 'node:path';
import { Environment, ServiceBundle } from '@matter/main';
import { Ble } from '@matter/main/protocol';
import { pino } from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installBle, type BleOptions, type BleStatus } from '../src/adapters/matter/ble.js';

/**
 * Bluetooth that the hub says it has is Bluetooth that Matter can use.
 *
 * `@matter/nodejs-ble` puts itself on a list kept by the copy of matter.js it
 * resolved. In November 2026 a dependency update moved it to 0.18 and left
 * `@matter/main` on 0.17: npm gave it a copy of its own, it registered there,
 * and every hub went on saying `bluetooth: true` while an accessory straight
 * out of its box could not be paired. Every suite was green, because nothing
 * here asked matter.js.
 */

const log = pino({ level: 'silent' });

/** An environment of a test's own, with the services the default one is given. */
function environment(name: string): Environment {
  const own = new Environment(name);
  ServiceBundle.default.deploy(own);
  return own;
}

describe('the Matter adapter', () => {
  afterEach(() => {
    vi.doUnmock('../src/adapters/matter/ble.js');
    vi.doUnmock('@project-chip/matter.js');
    vi.resetModules();
  });

  it('answers with the radio as it is now, and says when that changes', async () => {
    vi.resetModules();
    let status: BleStatus = { enabled: false, reason: 'starting' };
    let changed: (() => void) | undefined;
    vi.doMock('../src/adapters/matter/ble.js', () => ({
      installBle: (_environment: unknown, options: BleOptions) => {
        changed = options.onChange;
        return Promise.resolve({
          get status() {
            return status;
          },
        });
      },
    }));
    // The controller is after Bluetooth in the start, and opens the network.
    vi.doMock('@project-chip/matter.js', async (original) => ({
      ...(await original<object>()),
      CommissioningController: class {
        constructor() {
          throw new Error('as far as this test goes');
        }
      },
    }));
    const { MatterAdapter } = await import('../src/adapters/matter/adapter.js');
    const onBluetoothChanged = vi.fn();
    const adapter = new MatterAdapter({ dataDir: '/nonexistent', log, ble: true, onBluetoothChanged });
    await expect(
      adapter.start({} as unknown as Parameters<typeof adapter.start>[0]),
    ).rejects.toThrow('as far as this test goes');

    expect(adapter.bleStatus.reason).toBe('starting');
    status = { enabled: true };
    changed?.();
    expect(adapter.bleStatus).toEqual({ enabled: true });
    expect(onBluetoothChanged).toHaveBeenCalledTimes(1);
  });
});

describe('the Matter packages', () => {
  it('are one copy each, all of one version', () => {
    const lock = JSON.parse(
      readFileSync(path.join(import.meta.dirname, '..', 'package-lock.json'), 'utf8'),
    ) as { packages: Record<string, { version?: string }> };
    const matter = Object.entries(lock.packages).filter(([key]) =>
      /node_modules\/(@matter\/[^/]+|@project-chip\/matter\.js)$/.test(key),
    );
    expect(matter.length).toBeGreaterThan(5);
    // Nested under another package is a second copy.
    expect(matter.map(([key]) => key).filter((key) => key.lastIndexOf('node_modules/') > 0)).toEqual([]);
    expect(new Set(matter.map(([, entry]) => entry.version)).size).toBe(1);
  });
});

/** noble as far as the backend and the hub ask it, on a radio of the test's own. */
class StandInNoble extends EventEmitter {
  state = 'unknown';
  readonly hciStatusMessage = () => 'no reason';
  say(state: string): void {
    this.state = state;
    this.emit('stateChange', state);
  }
}

/** Every `require('@stoprocent/noble')` answered by the test, the backend's own among them. */
async function withNoble<T>(answer: () => unknown, run: () => Promise<T>): Promise<T> {
  const loader = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown };
  const load = loader._load;
  loader._load = (request, ...rest) =>
    request === '@stoprocent/noble' ? answer() : load.call(loader, request, ...rest);
  try {
    return await run();
  } finally {
    loader._load = load;
  }
}

// The backend is BlueZ's, so `installBle` stops before it anywhere else.
describe.runIf(process.platform === 'linux')('Bluetooth for pairing', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('is there for Matter whenever the hub says it is', async () => {
    const hub = environment('ble-installed');
    const noble = new StandInNoble();
    expect(hub.has(Ble)).toBe(false);
    const radio = await withNoble(() => noble, () => installBle(hub, { wanted: true, log }));
    noble.say('poweredOn');
    expect(radio.status).toEqual({ enabled: true });
    expect(hub.has(Ble)).toBe(true);
  });

  it("is the radio's to say, and it can change its mind", async () => {
    const noble = new StandInNoble();
    const onChange = vi.fn();
    const radio = await withNoble(
      () => noble,
      () => installBle(environment('ble-radio'), { wanted: true, log, onChange }),
    );
    // Not a fault, and not a promise either.
    expect(radio.status).toEqual({ enabled: false, reason: 'starting' });

    // What noble really says on a machine with no adapter, in its order.
    for (const state of ['unsupported', 'poweredOff', 'unsupported']) noble.say(state);
    expect(radio.status).toMatchObject({ enabled: false, reason: 'no-adapter' });
    expect(radio.status.detail).toContain('off or missing');
    expect(onChange).toHaveBeenCalledTimes(1);

    // Unblocked under a running hub, and blocked again.
    noble.say('poweredOn');
    noble.say('poweredOn');
    expect(radio.status).toEqual({ enabled: true });
    expect(onChange).toHaveBeenCalledTimes(2);
    noble.say('poweredOff');
    expect(radio.status).toMatchObject({ enabled: false, reason: 'no-adapter' });
    expect(onChange).toHaveBeenCalledTimes(3);
  });

  it('is not left to noble when the radio goes', async () => {
    const socket = Object.assign(new EventEmitter(), { stop: vi.fn() });
    const hci = Object.assign(new EventEmitter(), {
      _socket: socket,
      _isStarted: true,
      _userChannel: false,
      init: vi.fn(),
    });
    const noble = Object.assign(new StandInNoble(), { _bindings: { _hci: hci } });
    await withNoble(() => noble, () => installBle(environment('ble-gone'), { wanted: true, log }));
    noble.say('poweredOff');
    expect(socket.stop).toHaveBeenCalledTimes(1);
    expect(hci._socket).not.toBe(socket);
  });

  it('is not awaited for ever from a radio that says nothing', async () => {
    vi.useFakeTimers();
    const noble = new StandInNoble();
    const radio = await withNoble(
      () => noble,
      () => installBle(environment('ble-silent'), { wanted: true, log }),
    );
    vi.advanceTimersByTime(29_000);
    expect(radio.status.reason).toBe('starting');
    vi.advanceTimersByTime(1_000);
    expect(radio.status).toMatchObject({ enabled: false, reason: 'no-adapter' });
    // Late is not never.
    noble.say('poweredOn');
    expect(radio.status).toEqual({ enabled: true });
  });

  it('is known at once by an adapter that starts again', async () => {
    const noble = new StandInNoble();
    noble.state = 'poweredOn';
    const radio = await withNoble(
      () => noble,
      () => installBle(environment('ble-again'), { wanted: true, log }),
    );
    expect(radio.status).toEqual({ enabled: true });
  });

  it('is not claimed when noble did not install', async () => {
    // npm leaves out an optional package that failed, and the backend asks for
    // this one only when it is about to scan.
    const { status } = await withNoble(
      () => {
        throw new Error("Cannot find module '@stoprocent/noble'");
      },
      () => installBle(environment('ble-no-noble'), { wanted: true, log }),
    );
    expect(status).toMatchObject({ enabled: false, reason: 'not-installed' });
    expect(status.detail).toContain('@stoprocent/noble');
  });

  it('is not claimed when the backend belongs to another copy of matter.js', async () => {
    vi.resetModules();
    vi.doMock('@matter/nodejs-ble', () => ({}));
    try {
      const { installBle: install } = await import('../src/adapters/matter/ble.js');
      const { status } = await install(new Environment('ble-elsewhere'), { wanted: true, log });
      expect(status).toMatchObject({ enabled: false, reason: 'not-installed' });
      expect(status.detail).toContain('another version of matter.js');
    } finally {
      vi.doUnmock('@matter/nodejs-ble');
      vi.resetModules();
    }
  });
});
