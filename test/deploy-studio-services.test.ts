import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  callsOf,
  machine as stagedMachine,
  runStudioServicesScript as run,
  unitsOf,
  type Machine,
  type Unit,
} from './helpers/fake-systemctl.js';

/**
 * `deploy/studio-services.sh` — the root half of "stop gethome studio's
 * services before the hub gives anything of its own away".
 *
 * The hub writes a request into its own data directory, a `.path` unit
 * notices, and this script stops every one of them that is running, with
 * `systemctl disable --now`. `deploy/` has no type checker behind it, so this drives the
 * real script against a staged data directory and a fake `systemctl` that
 * keeps its units in a file. What matters most here is what it does **not**
 * touch: it runs as root on somebody's machine, and a unit it stopped that was
 * not one of these is a home with something switched off that nobody asked for.
 */

const dirs: string[] = [];

function tmp(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'gethome-studio-svc-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function machine(units: Unit[]): Machine {
  return stagedMachine(tmp, units);
}

const studio = (name: string, active = 'active', slice = 'ds.slice'): Unit => ({
  name: `${name}.service`,
  slice,
  active,
  enabled: true,
});

const ID = '0f1e2d3c-4b5a-4968-8776-a5b4c3d2e1f0';

function ask(m: Machine, id = ID): void {
  writeFileSync(path.join(m.data, 'studio-services', 'request'), `id=${id}\n`);
}

function answer(m: Machine): string {
  return readFileSync(path.join(m.data, 'studio-services', 'result'), 'utf8');
}

/** Whether a name is a link, dangling or not — `existsSync` follows it. */
function isLink(file: string): boolean {
  try {
    return lstatSync(file).isSymbolicLink();
  } catch {
    return false;
  }
}

function stoppedIn(text: string): string[] {
  return text
    .split('\n')
    .filter((line) => line.startsWith('unit='))
    .map((line) => line.slice('unit='.length));
}

describe('stopping gethome studio’s services', () => {
  it('disables and stops every running one, and says which by the service’s name', () => {
    const m = machine([studio('ds-weather-0123abcd'), studio('ds-counter-89abcdef')]);
    ask(m);
    expect(run(m)).toBe(0);

    const text = answer(m);
    expect(text).toMatch(new RegExp(`^id=${ID}$`, 'm'));
    expect(text).toMatch(/^at=\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/m);
    // The service's name for each, without `.service` — what the hub reports.
    expect(stoppedIn(text).sort()).toEqual(['ds-counter-89abcdef', 'ds-weather-0123abcd']);

    // **Disabled as well as stopped**, so a reboot does not bring it back to
    // do the same thing to the same board; `enable --now` is what undoes it.
    for (const unit of unitsOf(m)) {
      expect(unit, unit.name).toMatchObject({ active: 'inactive', enabled: false });
    }
    const disables = callsOf(m).filter((call) => call[0] === 'disable');
    expect(disables).toEqual([
      ['disable', '--now', '--no-block', 'ds-weather-0123abcd.service'],
      ['disable', '--now', '--no-block', 'ds-counter-89abcdef.service'],
    ]);
  });

  /**
   * systemd gives a service ninety seconds to stop before it kills it, and the
   * unit this runs in has three minutes. Stopped one after another, three
   * services holding out against SIGTERM would outlast it, and systemd would
   * kill this script before it wrote an answer — leaving the hub to say
   * nothing about services it had in fact stopped. So every stop is asked for
   * before any is waited on, and the wait has a bound of its own.
   */
  it('asks for every stop before it waits for any, and answers inside its own bound', () => {
    const slow = ['ds-slow-0123abcd', 'ds-slower-0123abcd', 'ds-slowest-0123abcd'];
    const m = machine(slow.map((name) => studio(name)));
    ask(m);
    const started = Date.now();
    expect(run(m, { FAKE_SLOW_STOP: slow.map((name) => `${name}.service`).join(' ') })).toBe(0);
    // Two seconds' wait in the suite, two minutes on a hub: one bound for the
    // whole pass, not one per unit.
    expect(Date.now() - started).toBeLessThan(8_000);

    const calls = callsOf(m);
    const lastRequest = calls.findLastIndex((call) => call[0] === 'disable');
    const firstLook = calls.findIndex((call) => call[0] === 'show' && call.includes('ActiveState'));
    expect(lastRequest).toBeGreaterThan(-1);
    expect(firstLook).toBeGreaterThan(lastRequest);

    // Still on their way down at the deadline: a stop that is systemd's job by
    // then, which systemd finishes with SIGKILL — so they are reported.
    expect(stoppedIn(answer(m)).sort()).toEqual([...slow].sort());
  });

  it('stops one caught restarting, too — it would be back in a moment', () => {
    const m = machine([studio('ds-crashy-0123abcd', 'activating')]);
    ask(m);
    run(m);
    expect(stoppedIn(answer(m))).toEqual(['ds-crashy-0123abcd']);
  });

  it('falls back to a plain stop where disabling is refused', () => {
    const m = machine([studio('ds-weather-0123abcd')]);
    ask(m);
    run(m, { FAKE_DISABLE_FAILS: 'ds-weather-0123abcd.service' });
    expect(stoppedIn(answer(m))).toEqual(['ds-weather-0123abcd']);
    expect(callsOf(m).some((call) => call[0] === 'stop' && call.at(-1) === 'ds-weather-0123abcd.service')).toBe(true);
  });

  it('never reports a unit that would not stop as stopped', () => {
    const m = machine([studio('ds-weather-0123abcd'), studio('ds-stuck-0123abcd')]);
    ask(m);
    run(m, { FAKE_WONT_STOP: 'ds-stuck-0123abcd.service' });
    expect(stoppedIn(answer(m))).toEqual(['ds-weather-0123abcd']);
  });
});

describe('what it never touches', () => {
  it('leaves every unit alone that is not both named as these are and in ds.slice', () => {
    const others: Unit[] = [
      // Called ds-something by somebody else, outside the slice.
      studio('ds-backup-0123abcd', 'active', 'system.slice'),
      // In the slice, under a name of another shape: lowercase letters, digits
      // and dashes only, starting with a letter or digit, 63 at most.
      studio('ds-Weather-0123abcd'),
      studio('ds-weather_0123abcd'),
      studio('ds--0123abcd'),
      studio(`ds-${'a'.repeat(64)}`),
      // Some other program on the board, and the hub's own.
      { name: 'blinker.service', slice: 'system.slice', active: 'active', enabled: true },
      { name: 'gethome-hubd.service', slice: 'system.slice', active: 'active', enabled: true },
      { name: 'gethome-zigbee2mqtt.service', slice: 'system.slice', active: 'active', enabled: true },
      // One of them, already stopped.
      studio('ds-idle-0123abcd', 'inactive'),
    ];
    const m = machine([studio('ds-weather-0123abcd'), ...others]);
    ask(m);
    run(m);

    expect(stoppedIn(answer(m))).toEqual(['ds-weather-0123abcd']);
    const after = new Map(unitsOf(m).map((unit) => [unit.name, unit]));
    for (const unit of others) {
      expect(after.get(unit.name), unit.name).toEqual(unit);
    }
    // And nothing was even asked to stop but the one.
    const stops = callsOf(m).filter((call) => call[0] === 'disable' || call[0] === 'stop');
    expect(stops.map((call) => call.at(-1))).toEqual(['ds-weather-0123abcd.service']);
  });

  it('answers with no units on a machine with none of them running', () => {
    // The hub only asks when it saw one running, so this is a race — and an
    // answer that says "none" lets it stop waiting rather than holding a radio
    // back for minutes over a question nobody is going to answer.
    const m = machine([studio('ds-idle-0123abcd', 'inactive')]);
    ask(m);
    run(m);
    expect(answer(m)).toMatch(new RegExp(`^id=${ID}$`, 'm'));
    expect(stoppedIn(answer(m))).toEqual([]);
    expect(callsOf(m).some((call) => call[0] === 'disable' || call[0] === 'stop')).toBe(false);
  });

  it('does nothing at all when nobody asked', () => {
    const m = machine([studio('ds-weather-0123abcd')]);
    expect(run(m)).toBe(0);
    expect(existsSync(path.join(m.data, 'studio-services', 'result'))).toBe(false);
    expect(callsOf(m)).toEqual([]);
    expect(unitsOf(m)[0]?.active).toBe('active');
  });

  it('does nothing for a request that is not one', () => {
    // The request is the hub user's file and this is root: an id of the shape
    // the hub writes, or nothing happens — and it is consumed either way, so a
    // bad one cannot hold the path unit re-firing for ever.
    for (const content of ['', 'id=\n', 'id=short\n', 'id=../../etc/passwd\n', `id=${'x'.repeat(65)}\n`]) {
      const m = machine([studio('ds-weather-0123abcd')]);
      writeFileSync(path.join(m.data, 'studio-services', 'request'), content);
      expect(run(m), JSON.stringify(content)).toBe(0);
      expect(existsSync(path.join(m.data, 'studio-services', 'request')), JSON.stringify(content)).toBe(false);
      expect(existsSync(path.join(m.data, 'studio-services', 'result')), JSON.stringify(content)).toBe(false);
      expect(unitsOf(m)[0]?.active, JSON.stringify(content)).toBe('active');
    }
  });
});

describe('the files it shares with the hub', () => {
  it('consumes the request, so the path unit is not re-armed by an old one', () => {
    const m = machine([studio('ds-weather-0123abcd')]);
    ask(m);
    run(m);
    expect(existsSync(path.join(m.data, 'studio-services', 'request'))).toBe(false);
  });

  it('consumes a request planted as a link it cannot follow, and stops nothing for it', () => {
    // Pointing somewhere the hub's account cannot see, it is not "there" to a
    // plain existence test — and a link left in place would be a request
    // nothing ever reads. As root on a hub, the link may point at a file only
    // root could read; the container check in the pull request runs that case.
    const m = machine([studio('ds-weather-0123abcd')]);
    const request = path.join(m.data, 'studio-services', 'request');
    symlinkSync(path.join(tmp(), 'nowhere'), request);
    expect(run(m)).toBe(0);
    expect(existsSync(request) || isLink(request)).toBe(false);
    expect(unitsOf(m)[0]?.active).toBe('active');
  });

  it('writes its answer readable by the hub and nobody else', () => {
    const m = machine([studio('ds-weather-0123abcd')]);
    ask(m);
    run(m);
    expect((statSync(path.join(m.data, 'studio-services', 'result')).mode & 0o777).toString(8)).toBe('640');
  });

  it('writes past a name planted where its answer goes, rather than through it', () => {
    // The directory is the hub account's, so a name in it is whatever that
    // account made it. The answer is written beside its name and renamed over
    // it, so a link standing there is replaced — never followed into the file
    // it points at, which as root could be any file on the machine.
    const m = machine([studio('ds-weather-0123abcd')]);
    const elsewhere = path.join(tmp(), 'somebody-elses-file');
    writeFileSync(elsewhere, 'untouched\n');
    symlinkSync(elsewhere, path.join(m.data, 'studio-services', 'result'));
    ask(m);
    run(m);
    expect(readFileSync(elsewhere, 'utf8')).toBe('untouched\n');
    expect(stoppedIn(answer(m))).toEqual(['ds-weather-0123abcd']);
  });

  it('always exits 0, whatever happened', () => {
    const m = machine([studio('ds-stuck-0123abcd')]);
    ask(m);
    expect(run(m, { FAKE_WONT_STOP: 'ds-stuck-0123abcd.service', FAKE_DISABLE_FAILS: 'ds-stuck-0123abcd.service' })).toBe(0);
  });
});
