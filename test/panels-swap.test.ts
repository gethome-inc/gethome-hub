import { mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pino } from 'pino';
import { HubEventBus } from '../src/core/bus.js';
import { devices } from '../src/db/schema.js';
import { PanelService, type PanelUpload } from '../src/panels/store.js';
import { openTestDb } from './helpers/db.js';

/**
 * Replacing a panel when the disk, or the row after it, fails half-way. Its own
 * file because it needs `rename` to fail on cue, and a module mock is the
 * whole file's: everywhere else here the real one runs.
 */
const swap = vi.hoisted(() => ({ failStagedRename: false }));

vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...real,
    rename: async (from: string, to: string) => {
      // The staged copy moving into place: the second rename of a swap.
      if (swap.failStagedRename && path.basename(from).startsWith('.staging-')) {
        throw Object.assign(new Error('EIO: i/o error, rename'), { code: 'EIO' });
      }
      return real.rename(from, to);
    },
  };
});

const handle = await openTestDb();
const log = pino({ level: 'silent' });

const file = (filePath: string, text: string) => ({ path: filePath, dataBase64: Buffer.from(text).toString('base64') });
const panel = (text: string): PanelUpload => ({ kind: 'web', title: 'Weather', files: [file('index.html', text)] });

describe.skipIf(!handle)('replacing a panel', () => {
  const db = handle?.db!;
  let dataDir: string;
  let store: PanelService;
  let deviceId: string;

  beforeEach(async () => {
    await db.delete(devices);
    dataDir = mkdtempSync(path.join(tmpdir(), 'gethome-panels-swap-'));
    store = new PanelService(db, new HubEventBus(), dataDir, log);
    const [row] = await db
      .insert(devices)
      .values({ adapter: 'mqtt', externalId: 'desk-display', name: 'Desk display' })
      .returning();
    deviceId = row!.id;
  });

  afterEach(() => {
    swap.failStagedRename = false;
  });

  afterAll(async () => {
    await handle?.close();
  });

  it('puts the old panel back when the new one cannot be moved into place', async () => {
    await store.put(deviceId, 'weather', panel('<p>old</p>'), null);

    swap.failStagedRename = true;
    await expect(store.put(deviceId, 'weather', panel('<p>new</p>'), null)).rejects.toThrow(/EIO/);
    swap.failStagedRename = false;

    // The manifest still names the old panel, so its files have to be where
    // they were — not under a retired name nothing serves.
    expect((await store.file(deviceId, 'weather', ''))?.data.toString()).toBe('<p>old</p>');
    expect(readdirSync(path.join(dataDir, 'panels', deviceId)).sort()).toEqual(['weather']);

    // And the next try goes through as though nothing had happened.
    await store.put(deviceId, 'weather', panel('<p>new</p>'), null);
    expect((await store.file(deviceId, 'weather', ''))?.data.toString()).toBe('<p>new</p>');
    expect(readdirSync(path.join(dataDir, 'panels', deviceId))).toEqual(['weather']);
  });

  it('puts the old panel back when its new row cannot be written, and leaves nothing of a new one', async () => {
    await store.put(deviceId, 'weather', panel('<p>old</p>'), null);
    const full = () => {
      throw new Error('SQLITE_FULL: database or disk is full');
    };

    // The files are already swapped in by then, and the row still names the old ones.
    const insert = vi.spyOn(db, 'insert').mockImplementationOnce(full);
    await expect(store.put(deviceId, 'weather', panel('<p>new</p>'), null)).rejects.toThrow(/SQLITE_FULL/);
    expect((await store.file(deviceId, 'weather', ''))?.data.toString()).toBe('<p>old</p>');

    insert.mockImplementationOnce(full);
    await expect(store.put(deviceId, 'gauge', panel('<p>gauge</p>'), null)).rejects.toThrow(/SQLITE_FULL/);
    expect(readdirSync(path.join(dataDir, 'panels', deviceId))).toEqual(['weather']);
    insert.mockRestore();
  });
});
