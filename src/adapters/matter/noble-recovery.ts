import { EventEmitter } from 'node:events';

/**
 * noble, brought through a Bluetooth radio that goes and comes back.
 *
 * It does not manage that itself (2.8.0, and 3.0.0-beta.1 the same), and what
 * it does instead reaches past Bluetooth. noble looks once a second whether the
 * radio is up. When one that was down is up again it starts the same HCI socket
 * a second time, which makes that socket's reader thread end and close its file
 * descriptor, and starts a new thread that reads **the number it had**. The
 * radio is then lost for good, the thread spins on a closed descriptor and
 * takes a whole core, and as soon as the hub opens a connection that is given
 * the same number, the thread reads that connection's bytes instead: requests
 * to the hub go unanswered. `rfkill` blocking and unblocking the radio does it,
 * and a restart of bluetoothd can, which an update of the system's bluez is.
 *
 * And where there was no radio when noble started, it never looks again, so one
 * that is slow to appear at boot is missed until the hub restarts.
 *
 * So the socket is taken away the moment the radio is gone, before noble can
 * start it again, and one that does nothing stands in its place. The hub looks
 * for the radio on a socket of its own, and hands noble a new one, bound, once
 * the radio is up. From there it is noble's own start.
 *
 * All of this is noble's inside, which no version number promises to keep.
 * `test/noble-recovery.test.ts` runs the real noble over a socket of its own,
 * so an update that moves any of it fails there. A noble shaped otherwise is
 * left alone here.
 */

interface HciSocket extends EventEmitter {
  start(): void;
  stop(): void;
  bindRaw(deviceId?: number, params?: unknown): unknown;
  isDevUp(): boolean;
  getDeviceList(): { devId: number; devUp: boolean }[];
}

/** noble's `Hci`, as far as this goes into it. */
interface Hci extends EventEmitter {
  _socket: HciSocket;
  _bound?: boolean;
  /** Whether its start came to an end, after which it looks at the radio every second. */
  _isStarted: boolean;
  _userChannel: boolean;
  _deviceId?: number;
  _bindParams?: unknown;
  init(): void;
}

export interface Noble {
  readonly state: string;
  on(event: 'stateChange', heard: (state: string) => void): unknown;
}

const LOOK_EVERY_MS = 5_000;

const ignore = () => {};

/** What noble holds while there is no radio: everything it asks of a socket, and nothing happens. */
class NoSocket extends EventEmitter {
  start = ignore;
  stop = ignore;
  write = ignore;
  setFilter = ignore;
  bindRaw = ignore;
  getDeviceList = () => [];
  isDevUp = () => false;
}

/**
 * Sockets noble is done with, held for the life of the process. The native
 * object closes its descriptor's number once more when it is collected, and by
 * then the number is somebody else's.
 */
const retired: HciSocket[] = [];

function hciOf(noble: Noble): Hci | undefined {
  const hci = (noble as { _bindings?: { _hci?: Partial<Hci> | null } })._bindings?._hci;
  return hci?._socket !== undefined &&
    typeof hci.init === 'function' &&
    typeof hci.on === 'function' &&
    typeof hci._isStarted === 'boolean' &&
    // The user channel takes the radio from bluetoothd, and the hub never asks for it.
    hci._userChannel === false
    ? (hci as Hci)
    : undefined;
}

/**
 * Watches over a noble that has not started yet, or has: call it once for each.
 */
export function bringRadioBack(noble: Noble): void {
  let Socket: (new () => HciSocket) | undefined;
  // One, kept from look to look, since each opens a descriptor.
  let next: HciSocket | undefined;
  let looking: NodeJS.Timeout | undefined;

  const look = (hci: Hci) => {
    if (next === undefined) {
      if (Socket === undefined) return;
      next = new Socket();
      // A kernel without Bluetooth says so here, every time.
      next.on('error', ignore);
    }
    try {
      const up = next
        .getDeviceList()
        .some((device) => device.devUp && (hci._deviceId === undefined || device.devId === hci._deviceId));
      if (!up || typeof next.bindRaw(hci._deviceId, hci._bindParams) !== 'number') return;
    } catch {
      return; // Gone again since, or not ours to open.
    }
    clearInterval(looking);
    looking = undefined;
    hci._socket = next;
    hci._bound = true;
    next = undefined;
    // One that started finds the radio up within a second. One that never did
    // isn't looking.
    if (!hci._isStarted) hci.init();
  };

  const hear = (hci: Hci, state: string) => {
    if (state === 'poweredOn' || hci._socket instanceof NoSocket) return;
    // A radio older than Bluetooth 4: up, and of no use. A new socket would be
    // told the same, and that one after it, every few seconds for ever.
    if (state === 'unsupported' && hci._isStarted) return;
    const gone = hci._socket;
    Socket = gone.constructor as new () => HciSocket;
    hci._socket = new NoSocket() as unknown as HciSocket;
    gone.removeAllListeners();
    gone.on('error', ignore);
    gone.stop();
    retired.push(gone);
    looking = setInterval(() => look(hci), LOOK_EVERY_MS);
    looking.unref();
  };

  // noble's first word is only the sign that its `Hci` exists. From then on it
  // is the `Hci` that is listened to, because noble keeps a word that is the
  // same as its last to itself: a radio that goes a second time before it was
  // ever `poweredOn` again is not mentioned, and is started twice.
  let listening = false;
  noble.on('stateChange', (state) => {
    if (listening) return;
    const hci = hciOf(noble);
    if (hci === undefined) return;
    listening = true;
    hci.on('stateChange', (word: string) => hear(hci, word));
    hear(hci, state);
  });
}
