import { readFileSync } from 'node:fs';
import Module from 'node:module';
import path from 'node:path';
import { Environment, ServiceBundle } from '@matter/main';
import { Ble } from '@matter/main/protocol';
import { pino } from 'pino';
import { describe, expect, it, vi } from 'vitest';
import { installBle } from '../src/adapters/matter/ble.js';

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

// The backend is BlueZ's, so `installBle` stops before it anywhere else.
describe.runIf(process.platform === 'linux')('Bluetooth for pairing', () => {
  it('is there for Matter whenever the hub says it is', async () => {
    const hub = environment('ble-installed');
    expect(hub.has(Ble)).toBe(false);
    expect(await installBle(hub, { wanted: true, log })).toEqual({ enabled: true });
    expect(hub.has(Ble)).toBe(true);
  });

  it('is not claimed when noble did not install', async () => {
    // npm leaves out an optional package that failed, and the backend asks for
    // this one only when it is about to scan.
    const loader = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown };
    const load = loader._load;
    loader._load = (request, ...rest) => {
      if (request === '@stoprocent/noble') throw new Error("Cannot find module '@stoprocent/noble'");
      return load.call(loader, request, ...rest);
    };
    try {
      const status = await installBle(environment('ble-no-noble'), { wanted: true, log });
      expect(status).toMatchObject({ enabled: false, reason: 'not-installed' });
      expect(status.detail).toContain('@stoprocent/noble');
    } finally {
      loader._load = load;
    }
  });

  it('is not claimed when the backend belongs to another copy of matter.js', async () => {
    vi.resetModules();
    vi.doMock('@matter/nodejs-ble', () => ({}));
    try {
      const { installBle: install } = await import('../src/adapters/matter/ble.js');
      const status = await install(new Environment('ble-elsewhere'), { wanted: true, log });
      expect(status).toMatchObject({ enabled: false, reason: 'not-installed' });
      expect(status.detail).toContain('another version of matter.js');
    } finally {
      vi.doUnmock('@matter/nodejs-ble');
      vi.resetModules();
    }
  });
});
