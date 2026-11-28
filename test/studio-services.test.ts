import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ApiDeps } from '../src/api/server.js';
import { createHubStatusReader } from '../src/core/hub-status.js';
import {
  CARD_MIN_FREE_BYTES,
  StudioServices,
  cardDetail,
  listRunningStudioServices,
  readStudioServicesStop,
  studioServicesStoppedMessage,
  type StudioServicesDeps,
} from '../src/core/studio-services.js';
import type { Space } from '../src/photos/space.js';
import { machine as stagedMachine, unitsOf, watchForRequests, type Unit } from './helpers/fake-systemctl.js';

/**
 * The hub's half of "stop gethome studio's services before giving anything of
 * its own away": seeing what is running, asking root to stop it, writing down
 * what was stopped, and watching the card.
 *
 * The round trips run the real root script against a pretend systemd, because
 * the two halves agreeing about three small files is the thing no other test
 * would notice breaking — and the one place that disagreement costs most is
 * here, where it reads as services stopped with nothing said about why.
 */

const dirs: string[] = [];
const stops: Array<() => void> = [];

function tmp(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'gethome-studio-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (stops.length > 0) stops.pop()!();
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const log = { info: () => {}, warn: () => {} };

const studio = (name: string, active = 'active'): Unit => ({
  name: `${name}.service`,
  slice: 'ds.slice',
  active,
  enabled: true,
});

/** A data directory with the capability the installer writes. */
function installed(dir = tmp()): string {
  mkdirSync(path.join(dir, 'studio-services'), { recursive: true });
  writeFileSync(path.join(dir, 'studio-services', 'enabled'), '');
  return dir;
}

function services(dataDir: string, extra: Partial<StudioServicesDeps> = {}): StudioServices {
  return new StudioServices({ dataDir, log, pollMs: 20, answerWaitMs: 10_000, ...extra });
}

/** A cgroup tree with one directory per unit and the `populated` line systemd's kernel writes. */
function cgroupTree(units: Record<string, boolean>, slice = 'ds.slice'): string {
  const root = tmp();
  for (const [unit, populated] of Object.entries(units)) {
    const dir = path.join(root, slice, unit);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'cgroup.events'), `populated ${populated ? 1 : 0}\nfrozen 0\n`);
  }
  return root;
}

describe('what is running', () => {
  it('reads the running units from the cgroup tree, by service name', () => {
    const root = cgroupTree({
      'ds-weather-0123abcd.service': true,
      'ds-counter-89abcdef.service': true,
      // A directory systemd has not tidied yet, with nothing left in it.
      'ds-idle-0123abcd.service': false,
      // Names of another shape, and things that are not services.
      'ds-Weather-0123abcd.service': true,
      'ds-weather-0123abcd.scope': true,
      'blinker.service': true,
    });
    // Called ds-something, in another slice.
    mkdirSync(path.join(root, 'system.slice', 'ds-backup-0123abcd.service'), { recursive: true });
    writeFileSync(path.join(root, 'system.slice', 'ds-backup-0123abcd.service', 'cgroup.events'), 'populated 1\n');
    // The slice's own files sit beside its units.
    writeFileSync(path.join(root, 'ds.slice', 'memory.max'), '83886080\n');

    expect(listRunningStudioServices(root)).toEqual(['ds-counter-89abcdef', 'ds-weather-0123abcd']);
  });

  it('is nothing where there is no such tree', () => {
    // cgroup v1, a container, or the Mac this is written on: nothing to stop
    // means nothing is asked for.
    expect(listRunningStudioServices(path.join(tmp(), 'nowhere'))).toEqual([]);
    expect(listRunningStudioServices(cgroupTree({}, 'system.slice'))).toEqual([]);
  });
});

describe('a machine that cannot stop them', () => {
  it('says nothing about them and asks for nothing', async () => {
    // No `enabled`: a hub installed by something older, or one whose installer
    // could not put the root script in place. Promising a protection it
    // cannot give would be worse than the block being absent.
    const dataDir = tmp();
    const hub = services(dataDir, { list: () => ['ds-weather-0123abcd'] });
    expect(hub.available).toBe(false);
    expect(hub.describe()).toBeUndefined();
    expect(hub.running()).toEqual([]);
    expect(await hub.stopServices('memory', 'whatever')).toEqual([]);
    expect(existsSync(path.join(dataDir, 'studio-services', 'request'))).toBe(false);
  });

  it('says it can, and that it has stopped nothing yet, where it can', () => {
    const hub = services(installed());
    expect(hub.describe()).toEqual({});
  });
});

describe('asking root to stop them', () => {
  it('stops every one, writes down which and why, and says it once', async () => {
    const dataDir = installed();
    const m = stagedMachine(tmp, [studio('ds-weather-0123abcd'), studio('ds-counter-89abcdef')], { data: dataDir });
    stops.push(watchForRequests(m));
    const onStopped = vi.fn();
    const hub = services(dataDir, { onStopped, list: () => ['ds-counter-89abcdef', 'ds-weather-0123abcd'] });

    const detail = 'this board had almost no free memory left in 3 of the last 10 checks';
    const stopped = await hub.stopServices('memory', detail);

    expect(stopped.sort()).toEqual(['ds-counter-89abcdef', 'ds-weather-0123abcd']);
    expect(unitsOf(m).every((unit) => unit.active === 'inactive' && !unit.enabled)).toBe(true);
    expect(onStopped).toHaveBeenCalledTimes(1);
    expect(onStopped.mock.calls[0]![0]).toMatchObject({ reason: 'memory', detail });

    // What `GET /hub` carries, from memory — and from the disk for the next
    // process, because the last time is kept until the next time.
    const said = hub.describe()?.stopped;
    expect(said).toMatchObject({ reason: 'memory', detail });
    expect([...said!.units].sort()).toEqual(['ds-counter-89abcdef', 'ds-weather-0123abcd']);
    expect(Math.abs(Date.now() - said!.at)).toBeLessThan(10_000);
    expect(services(dataDir).describe()).toEqual({ stopped: said });

    // Looking again says nothing new: one stop, one row.
    await hub.collect();
    await hub.checkCard();
    expect(onStopped).toHaveBeenCalledTimes(1);
  });

  it('says nothing when nothing was running by the time root looked', async () => {
    const dataDir = installed();
    const m = stagedMachine(tmp, [studio('ds-idle-0123abcd', 'inactive')], { data: dataDir });
    stops.push(watchForRequests(m));
    const onStopped = vi.fn();
    const hub = services(dataDir, { onStopped, list: () => ['ds-idle-0123abcd'] });

    expect(await hub.stopServices('memory', 'short')).toEqual([]);
    expect(onStopped).not.toHaveBeenCalled();
    expect(hub.describe()).toEqual({});
    expect(readStudioServicesStop(dataDir)).toBeUndefined();
  });

  it('asks one question at a time', async () => {
    const dataDir = installed();
    const m = stagedMachine(tmp, [studio('ds-weather-0123abcd')], { data: dataDir });
    stops.push(watchForRequests(m));
    const onStopped = vi.fn();
    const hub = services(dataDir, { onStopped, list: () => ['ds-weather-0123abcd'] });

    // The card and the memory watch asking in the same moment get one
    // request, one answer, and one sentence — the first one's.
    const [first, second] = await Promise.all([
      hub.stopServices('memory', 'short of memory'),
      hub.stopServices('card', 'short of room'),
    ]);
    expect(first).toEqual(['ds-weather-0123abcd']);
    expect(second).toEqual(first);
    expect(onStopped).toHaveBeenCalledTimes(1);
    expect(hub.describe()?.stopped?.reason).toBe('memory');
  });

  it('waits no longer than it said, and writes a late answer down at the next look', async () => {
    // The hub can be restarted while root is still stopping things — a radio
    // stood down for an out-of-memory kill restarts it at once — and services
    // stopped with nothing said about them are the one outcome this exists to
    // prevent. So the reason is on disk before the request, and an answer
    // found later is said then, under the reason it was asked for.
    const dataDir = installed();
    const m = stagedMachine(tmp, [studio('ds-weather-0123abcd')], { data: dataDir });
    const onStopped = vi.fn();
    const hub = services(dataDir, { onStopped, answerWaitMs: 200, list: () => ['ds-weather-0123abcd'] });

    expect(await hub.stopServices('card', cardDetail(90_000_000))).toEqual([]);
    expect(onStopped).not.toHaveBeenCalled();

    // Root gets to it after the hub stopped waiting — and after a restart.
    stops.push(watchForRequests(m));
    await vi.waitFor(() => expect(existsSync(path.join(dataDir, 'studio-services', 'result'))).toBe(true), {
      timeout: 5_000,
    });
    const restarted = services(dataDir, { onStopped, list: () => [] });
    expect(await restarted.collect()).toEqual(['ds-weather-0123abcd']);
    expect(onStopped).toHaveBeenCalledTimes(1);
    expect(onStopped.mock.calls[0]![0]).toMatchObject({ reason: 'card', units: ['ds-weather-0123abcd'] });
    expect(restarted.describe()?.stopped?.detail).toBe(cardDetail(90_000_000));
  });
});

describe('the record of the last time', () => {
  function record(value: unknown): string {
    const dataDir = installed();
    writeFileSync(path.join(dataDir, 'studio-services', 'stopped.json'), JSON.stringify(value));
    return dataDir;
  }

  const good = {
    id: '0f1e2d3c-4b5a-4968-8776-a5b4c3d2e1f0',
    at: 1_764_400_000_000,
    reason: 'card',
    detail: 'the card had 120 MB free, less than the 150 MB the hub needs to update itself',
    units: ['ds-weather-0123abcd'],
  };

  it('reads what it wrote', () => {
    expect(services(record(good)).describe()).toEqual({
      stopped: { at: good.at, reason: good.reason, detail: good.detail, units: good.units },
    });
  });

  it('keeps a reason it does not know, because the word is open', () => {
    // A record a newer build wrote, read by this one after a rollback: still
    // true, and an app falls back on `detail` to say it.
    expect(services(record({ ...good, reason: 'temperature' })).describe()?.stopped?.reason).toBe('temperature');
  });

  it('reads a damaged record as no record', () => {
    for (const value of [
      'not json',
      {},
      { ...good, at: 0 },
      { ...good, reason: 'Memory!' },
      { ...good, detail: '' },
      { ...good, units: [] },
      { ...good, units: ['gethome-hubd'] },
      { ...good, id: undefined },
    ]) {
      const dataDir = installed();
      writeFileSync(
        path.join(dataDir, 'studio-services', 'stopped.json'),
        typeof value === 'string' ? value : JSON.stringify(value),
      );
      expect(services(dataDir).describe(), JSON.stringify(value)).toEqual({});
    }
  });
});

describe('the card', () => {
  const measured = (freeBytes: number) => async (): Promise<Space> => ({ totalBytes: 32e9, freeBytes });

  it('stops them when the hub’s next update would no longer fit', async () => {
    const stopServices = vi.fn(async () => ['ds-weather-0123abcd']);
    const hub = services(installed(), {
      list: () => ['ds-weather-0123abcd'],
      measure: measured(CARD_MIN_FREE_BYTES - 30_000_000),
    });
    hub.stopServices = stopServices;
    await hub.checkCard();
    expect(stopServices).toHaveBeenCalledWith(
      'card',
      'the card had 120 MB free, less than the 150 MB the hub needs to update itself',
    );
  });

  it('leaves them alone while there is room', async () => {
    const stopServices = vi.fn(async () => []);
    const hub = services(installed(), {
      list: () => ['ds-weather-0123abcd'],
      measure: measured(CARD_MIN_FREE_BYTES),
    });
    hub.stopServices = stopServices;
    await hub.checkCard();
    expect(stopServices).not.toHaveBeenCalled();
  });

  it('asks for nothing when none of them is running, or the card cannot be read', async () => {
    const stopServices = vi.fn(async () => []);
    const idle = services(installed(), { list: () => [], measure: measured(10_000_000) });
    idle.stopServices = stopServices;
    await idle.checkCard();
    const unknown = services(installed(), { list: () => ['ds-weather-0123abcd'], measure: async () => null });
    unknown.stopServices = stopServices;
    await unknown.checkCard();
    expect(stopServices).not.toHaveBeenCalled();
  });

  it('does not ask a script that did not answer again every five minutes', async () => {
    let now = 1_764_400_000_000;
    const stopServices = vi.fn(async () => []);
    const hub = services(installed(), {
      list: () => ['ds-weather-0123abcd'],
      measure: measured(10_000_000),
      now: () => now,
    });
    hub.stopServices = stopServices;
    await hub.checkCard();
    now += 5 * 60_000;
    await hub.checkCard();
    expect(stopServices).toHaveBeenCalledTimes(1);
    now += 30 * 60_000;
    await hub.checkCard();
    expect(stopServices).toHaveBeenCalledTimes(2);
  });

  it('runs the whole way: a full card, the real script, one sentence', async () => {
    const dataDir = installed();
    const m = stagedMachine(tmp, [studio('ds-logger-0123abcd')], { data: dataDir });
    stops.push(watchForRequests(m));
    const onStopped = vi.fn();
    const hub = services(dataDir, {
      onStopped,
      list: () => (unitsOf(m)[0]?.active === 'active' ? ['ds-logger-0123abcd'] : []),
      measure: measured(42_000_000),
    });
    await hub.checkCard();
    expect(onStopped).toHaveBeenCalledTimes(1);
    expect(hub.describe()?.stopped).toMatchObject({
      reason: 'card',
      detail: 'the card had 42 MB free, less than the 150 MB the hub needs to update itself',
      units: ['ds-logger-0123abcd'],
    });
    // Stopped now, so the next look asks nothing, though the card is as full.
    await hub.checkCard();
    expect(onStopped).toHaveBeenCalledTimes(1);
  });
});

describe('what the hub says', () => {
  it('says it in a whole sentence, for an app that has never heard of the kind', () => {
    expect(studioServicesStoppedMessage('memory')).toBe(
      "The hub stopped gethome studio's services to keep itself running: this board was running short of memory.",
    );
    expect(studioServicesStoppedMessage('card')).toBe(
      "The hub stopped gethome studio's services to keep itself running: its card was nearly full.",
    );
  });

  /**
   * The block rides in the same snapshot as `zigbee` and `radio`, so the
   * health check and the `hubStatus` frame can never tell an app two
   * different things.
   */
  it('puts the block on the snapshot only where the machine can stop them', () => {
    const dataDir = tmp();
    const deps = (studioServices: StudioServices) =>
      ({
        permitJoin: { state: { active: false, remainingSeconds: 0 } },
        zigbeeEnvFile: path.join(dataDir, 'zigbee.env'),
        z2mDataDir: path.join(dataDir, 'zigbee2mqtt'),
        dataDir,
        radioBudget: 'one',
        studioServices,
      }) as unknown as ApiDeps;

    expect(createHubStatusReader(deps(services(tmp()))).snapshot()).not.toHaveProperty('studioServices');
    expect(createHubStatusReader(deps(services(installed()))).snapshot().studioServices).toEqual({});

    const throwing = { describe: () => { throw new Error('boom'); } } as unknown as StudioServices;
    // Nothing that route reads may throw: it is the installer's health check.
    expect(createHubStatusReader(deps(throwing)).snapshot()).not.toHaveProperty('studioServices');
  });

  it('keeps the root script’s answer out of what it says unless the name has the shape', async () => {
    // The answer is a file in the hub user's directory, written by root, read
    // here — and repeated on a public route. Only names of the services' shape
    // are carried; anything else in the file is dropped, not passed on.
    const dataDir = installed();
    const hub = services(dataDir, { list: () => ['ds-weather-0123abcd'], answerWaitMs: 2_000 });
    const pending = hub.stopServices('memory', 'short');
    await vi.waitFor(() => expect(existsSync(path.join(dataDir, 'studio-services', 'request'))).toBe(true));
    const id = /^id=(.+)$/m.exec(readFileSync(path.join(dataDir, 'studio-services', 'request'), 'utf8'))![1];
    writeFileSync(
      path.join(dataDir, 'studio-services', 'result'),
      `id=${id}\nunit=ds-weather-0123abcd\nunit=<script>\nunit=gethome-hubd\nunit=ds-weather-0123abcd\nat=2026-11-29T10:00:00Z\n`,
    );
    expect(await pending).toEqual(['ds-weather-0123abcd']);
    expect(hub.describe()?.stopped).toMatchObject({
      units: ['ds-weather-0123abcd'],
      at: Date.parse('2026-11-29T10:00:00Z'),
    });
  });
});
