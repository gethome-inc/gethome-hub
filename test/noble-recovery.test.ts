import { EventEmitter } from 'node:events';
import Module, { createRequire } from 'node:module';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bringRadioBack, type Noble } from '../src/adapters/matter/noble-recovery.js';

/**
 * The real noble, over an HCI socket of the test's own.
 *
 * `noble-recovery.ts` reaches into noble, so a stand-in for noble would prove
 * nothing: the names it uses, the once-a-second look and what a second start
 * does are the real `hci.js`'s here. The socket is what the native module does,
 * the fault included: started a second time, it reads a descriptor it closed.
 */

const radio = { there: true, up: true, answers: true, version: 0x0b };
let sockets: FakeSocket[] = [];

class FakeSocket extends EventEmitter {
  starts = 0;
  stopped = false;
  scans = 0;
  constructor() {
    super();
    sockets.push(this);
  }
  /** Its thread reads whatever has the number it closed: another connection's bytes. */
  get readsWhatIsNotIts(): boolean {
    return this.starts > 1;
  }
  getDeviceList() {
    return radio.there ? [{ devId: 0, devUp: radio.up }] : [];
  }
  bindRaw() {
    if (!radio.there) throw new Error('No such device');
    return 0;
  }
  isDevUp() {
    return radio.there && radio.up;
  }
  start() {
    this.starts += 1;
  }
  stop() {
    this.stopped = true;
  }
  setFilter() {}
  write(command: Buffer) {
    if (!this.isDevUp() || !radio.answers || this.starts !== 1) return;
    const [, low, high] = command as unknown as [number, number, number];
    // LE Set Scan Enable, switching it on.
    if (low === 0x0c && high === 0x20 && command[4] === 1) this.scans += 1;
    // Command Complete, with success and enough bytes for any answer.
    const answer = Buffer.concat([
      Buffer.from([0x04, 0x0e, 68, 1, low, high, 0]),
      // Its first byte is the version, to the one command that asks for it.
      Buffer.alloc(64, radio.version),
    ]);
    queueMicrotask(() => this.emit('data', answer));
  }
}

interface RealNoble extends Noble {
  startScanning(services: string[], duplicates: boolean): void;
  stopScanning(): void;
}

/** noble as a hub loads it, but asked for by its HCI bindings, so it is the same on a Mac. */
function loadNoble(): RealNoble {
  const require = createRequire(import.meta.url);
  const loader = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown };
  const load = loader._load;
  loader._load = (request, ...rest) =>
    request === '@stoprocent/bluetooth-hci-socket'
      ? { loadDriver: () => FakeSocket }
      : load.call(loader, request, ...rest);
  const inNoble = path.join('@stoprocent', 'noble', 'lib');
  const forget = () => {
    for (const file of Object.keys(require.cache)) {
      if (file.includes(inNoble)) delete require.cache[file];
    }
  };
  try {
    forget();
    const withBindings = require('@stoprocent/noble/lib/resolve-bindings') as (
      type: string,
      options: object,
    ) => RealNoble;
    return withBindings('hci', {});
  } finally {
    loader._load = load;
    forget();
  }
}

/** noble with its words written down, started the way the backend starts it: by listening. */
async function start(recover = true) {
  const noble = loadNoble();
  const said: string[] = [];
  noble.on('stateChange', (state) => said.push(state));
  if (recover) bringRadioBack(noble);
  await vi.advanceTimersByTimeAsync(10);
  return { noble, said };
}

describe('a Bluetooth radio that goes and comes back', () => {
  const listeners = { exit: new Set<unknown>(), SIGINT: new Set<unknown>() };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    sockets = [];
    radio.there = true;
    radio.up = true;
    radio.answers = true;
    radio.version = 0x0b;
    listeners.exit = new Set(process.listeners('exit'));
    listeners.SIGINT = new Set(process.listeners('SIGINT'));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    // noble adds its own to the process, and never takes them away.
    for (const heard of process.listeners('exit')) {
      if (!listeners.exit.has(heard)) process.off('exit', heard);
    }
    for (const heard of process.listeners('SIGINT')) {
      if (!listeners.SIGINT.has(heard)) process.off('SIGINT', heard);
    }
  });

  it('is used again, every time, and no socket is started twice', async () => {
    const { noble, said } = await start();
    expect(said).toEqual(['poweredOn']);
    for (const time of [1, 2, 3]) {
      radio.up = false;
      await vi.advanceTimersByTimeAsync(1_100);
      expect(noble.state).toBe('poweredOff');
      expect(sockets[0]?.stopped).toBe(true);
      await vi.advanceTimersByTimeAsync(60_000);
      radio.up = true;
      await vi.advanceTimersByTimeAsync(6_100);
      expect(noble.state).toBe('poweredOn');
      expect(said).toHaveLength(1 + 2 * time);
    }
    expect(sockets.some((socket) => socket.readsWhatIsNotIts)).toBe(false);
    // One for each time it came back, and none for each look in between.
    expect(sockets).toHaveLength(4);
  });

  it('is used again when it went a second time before it had answered', async () => {
    const { noble, said } = await start();
    radio.answers = false;
    for (const _ of [1, 2, 3]) {
      radio.up = false;
      await vi.advanceTimersByTimeAsync(1_100);
      radio.up = true;
      await vi.advanceTimersByTimeAsync(6_100);
    }
    // noble said it once, whatever happened since.
    expect(said).toEqual(['poweredOn', 'poweredOff']);
    radio.up = false;
    await vi.advanceTimersByTimeAsync(1_100);
    radio.answers = true;
    radio.up = true;
    await vi.advanceTimersByTimeAsync(6_100);
    expect(noble.state).toBe('poweredOn');
    expect(sockets.some((socket) => socket.readsWhatIsNotIts)).toBe(false);
  });

  it('is left alone when it is too old to be of use', async () => {
    radio.version = 0x05;
    const { said } = await start();
    expect(said).toEqual(['unsupported']);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(said).toEqual(['unsupported']);
    expect(sockets).toHaveLength(1);
    // And it can still go and come back without harm.
    radio.up = false;
    await vi.advanceTimersByTimeAsync(1_100);
    radio.up = true;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(said).toEqual(['unsupported', 'poweredOff', 'unsupported']);
    expect(sockets).toHaveLength(2);
    expect(sockets.some((socket) => socket.readsWhatIsNotIts)).toBe(false);
  });

  it('is found when it appears after the hub has started', async () => {
    radio.there = false;
    const { noble, said } = await start();
    expect(said).toEqual(['unsupported']);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(said).toEqual(['unsupported']);
    radio.there = true;
    await vi.advanceTimersByTimeAsync(5_100);
    expect(noble.state).toBe('poweredOn');
    expect(sockets.some((socket) => socket.readsWhatIsNotIts)).toBe(false);
  });

  it('is found when it was blocked as the hub started', async () => {
    radio.up = false;
    const { noble, said } = await start();
    expect(said).toEqual(['poweredOff']);
    radio.up = true;
    await vi.advanceTimersByTimeAsync(6_100);
    expect(noble.state).toBe('poweredOn');
    expect(sockets.some((socket) => socket.readsWhatIsNotIts)).toBe(false);
  });

  it('can be unplugged and plugged in again', async () => {
    const { noble } = await start();
    radio.there = false;
    await vi.advanceTimersByTimeAsync(1_100);
    expect(noble.state).toBe('poweredOff');
    radio.there = true;
    await vi.advanceTimersByTimeAsync(6_100);
    expect(noble.state).toBe('poweredOn');
  });

  it('scans again after it went in the middle of a scan', async () => {
    const { noble } = await start();
    // What the backend does with the news: a scan is over when the radio goes.
    noble.on('stateChange', (state) => {
      if (state !== 'poweredOn') noble.stopScanning();
    });
    noble.startScanning([], true);
    await vi.advanceTimersByTimeAsync(10);
    expect(sockets.at(-1)?.scans).toBe(1);
    radio.up = false;
    await vi.advanceTimersByTimeAsync(1_100);
    radio.up = true;
    await vi.advanceTimersByTimeAsync(6_100);
    noble.startScanning([], true);
    await vi.advanceTimersByTimeAsync(10);
    expect(sockets).toHaveLength(2);
    expect(sockets.at(-1)?.scans).toBe(1);
  });

  // When this fails, noble no longer starts a socket twice, and
  // `noble-recovery.ts` may be able to go. A repair in the native module
  // would not show here: this socket is the test's.
  it('is still not brought back by noble', async () => {
    const { noble } = await start(false);
    radio.up = false;
    await vi.advanceTimersByTimeAsync(1_100);
    radio.up = true;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(noble.state).not.toBe('poweredOn');
    expect(sockets[0]?.readsWhatIsNotIts).toBe(true);
  });
});
