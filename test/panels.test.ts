import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { pino } from 'pino';
import { HubEventBus } from '../src/core/bus.js';
import { devicePanels, devices, panels, panelVersions } from '../src/db/schema.js';
import { CHAT_PLACE, HOME_PLACE, PANEL_KINDS, PanelService, pathProblem, type PanelServiceOptions, type PanelUpload } from '../src/panels/store.js';
import { openTestDb } from './helpers/db.js';

const handle = await openTestDb();
const log = pino({ level: 'silent' });

const file = (filePath: string, text: string) => ({ path: filePath, dataBase64: Buffer.from(text).toString('base64') });
const panel = (files: PanelUpload['files'], title = 'Weather', kind = 'web'): PanelUpload => ({ kind, title, files });
const page = (markup: string, more: Partial<PanelUpload> = {}): PanelUpload => ({ ...panel([file('index.html', markup)]), ...more });
const anna = { id: 'm1', name: 'Anna' };

describe.skipIf(!handle)('panels', () => {
  const db = handle?.db!;
  let dataDir: string;
  let events: HubEventBus;
  let store: PanelService;
  let deviceId: string;
  let changes: string[];
  let homeChanges: number;

  const service = (options: PanelServiceOptions = {}) => new PanelService(db, events, dataDir, log, options);
  const blobs = () => (existsSync(path.join(dataDir, 'panels', 'blobs')) ? readdirSync(path.join(dataDir, 'panels', 'blobs')) : []);
  const shown = async (place: string, id: string, version?: number) => (await store.file(place, id, '', version))?.data.toString();

  beforeEach(async () => {
    await db.delete(panels);
    await db.delete(devices);
    dataDir = mkdtempSync(path.join(tmpdir(), 'gethome-panels-'));
    events = new HubEventBus();
    changes = [];
    homeChanges = 0;
    events.on('panelsChanged', (id) => changes.push(id));
    events.on('homePanelsChanged', () => (homeChanges += 1));
    store = service();
    const [row] = await db
      .insert(devices)
      .values({ adapter: 'mqtt', externalId: 'desk-display', name: 'Desk display' })
      .returning();
    deviceId = row!.id;
  });

  afterAll(async () => {
    await handle?.close();
  });

  it('installs a panel, lists it with its kind, and serves its files from the manifest', async () => {
    const result = await store.put(
      deviceId,
      'weather',
      panel([file('index.html', '<script src="app.js"></script>'), file('app.js', 'console.log(1)')]),
      anna,
    );
    expect(result).toMatchObject({ changed: true, version: 1, problems: [] });
    expect(store.list(deviceId)).toEqual([
      {
        id: 'weather',
        kind: 'web',
        title: 'Weather',
        height: 240,
        sha256: result.panel.sha256,
        updatedAt: result.panel.updatedAt,
        version: 1,
        versions: 1,
      },
    ]);
    const index = await store.file(deviceId, 'weather', '');
    // A page that uses none of the kit is served as it was written, to the byte.
    expect(index?.data.toString()).toBe('<script src="app.js"></script>');
    expect(index?.file.type).toBe('text/html; charset=utf-8');
    expect((await store.file(deviceId, 'weather', 'app.js'))?.file.type).toBe('text/javascript; charset=utf-8');
    // Not in the manifest, so not served — whatever is on disk.
    expect(await store.file(deviceId, 'weather', '../../../etc/passwd')).toBeNull();
    expect(await store.file(deviceId, 'weather', 'missing.css')).toBeNull();
    expect(changes).toEqual([deviceId]);
  });

  it('says which kinds it keeps, each with its own bounds, and which kit it serves', () => {
    expect(store.describe()).toMatchObject({
      perDevice: 6,
      kinds: { web: { maxBytes: 512 * 1024, maxFiles: 64 } },
      home: 16,
      versions: 10,
      kit: { version: 1, sha256: store.kits.current.sha256 },
    });
    // Every kind the store takes is one `GET /hub` names, so a client that
    // reads `kinds` never offers one this hub would refuse.
    expect(Object.keys(store.describe().kinds).sort()).toEqual([...PANEL_KINDS].sort());
  });

  it('refuses a kind it does not keep, before looking at anything else', async () => {
    await expect(store.put(deviceId, 'gauge', panel([], 'Gauge', 'native'), null)).rejects.toMatchObject({
      code: 'unsupported_panel_kind',
    });
    expect(store.list(deviceId)).toEqual([]);
    expect(changes).toEqual([]);
  });

  it('writes nothing for an upload identical to what is there', async () => {
    const upload = page('<p>1</p>');
    await store.put(deviceId, 'panel', upload, null);
    const again = await store.put(deviceId, 'panel', upload, null);
    expect(again).toMatchObject({ changed: false, version: 1 });
    expect(changes).toHaveLength(1);
    const changed = await store.put(deviceId, 'panel', page('<p>2</p>'), null);
    expect(changed).toMatchObject({ changed: true, version: 2 });
    expect(await shown(deviceId, 'panel')).toBe('<p>2</p>');
  });

  it('refuses what a web panel may not be', async () => {
    const big = Buffer.alloc(600 * 1024, 65).toString('base64');
    const cases: Array<[string, string, PanelUpload]> = [
      ['no index.html', 'panel', panel([file('app.js', 'x')])],
      ['a bad id', 'Bad_Id', panel([file('index.html', 'x')])],
      ['a path up and out', 'panel', panel([file('index.html', 'x'), file('../escape.js', 'x')])],
      ['a hidden file', 'panel', panel([file('index.html', 'x'), file('.env', 'x')])],
      ['a type nobody serves', 'panel', panel([file('index.html', 'x'), file('run.sh', 'x')])],
      ['not base64', 'panel', panel([{ path: 'index.html', dataBase64: 'not base64!' }])],
      ['too big', 'panel', panel([{ path: 'index.html', dataBase64: big }])],
      ['the same file twice', 'panel', panel([file('index.html', 'a'), file('index.html', 'b')])],
      ['a file that is also a folder', 'panel', panel([file('index.html', 'x'), file('a.js', 'x'), file('a.js/b.js', 'x')])],
      ['no title', 'panel', panel([file('index.html', 'x')], '  ')],
    ];
    for (const [why, id, upload] of cases) {
      await expect(store.put(deviceId, id, upload, null), why).rejects.toMatchObject({ code: 'invalid_panel' });
    }
    expect(store.list(deviceId)).toEqual([]);
    expect(blobs()).toEqual([]);
    expect(pathProblem('css/site.css')).toBeNull();
    expect(pathProblem('a/b/c/d/e.css')).not.toBeNull();
    // What the apps serve inside every panel is not a panel's to name.
    expect(pathProblem('_app/theme.css')).not.toBeNull();
    expect(pathProblem('_kit/1/kit.js')).not.toBeNull();
  });

  it('holds a few panels per device, and the home a few of its own', async () => {
    store = service({ limits: { perDevice: 2, home: 1 } });
    for (const id of ['a', 'b']) await store.put(deviceId, id, page(id), null);
    await expect(store.put(deviceId, 'c', page('c'), null)).rejects.toMatchObject({ code: 'too_many_panels' });
    // Replacing one that is there is not another.
    await expect(store.put(deviceId, 'a', page('a2'), null)).resolves.toMatchObject({ changed: true });
    await store.put(HOME_PLACE, 'evening', page('x'), null);
    await expect(store.put(HOME_PLACE, 'morning', page('y'), null)).rejects.toMatchObject({ code: 'too_many_panels' });
  });

  it('counts uploads that arrive together one at a time', async () => {
    store = service({ limits: { perDevice: 4 } });
    const results = await Promise.allSettled(['a', 'b', 'c', 'd', 'e'].map((id) => store.put(deviceId, id, page(id), null)));
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(4);
    expect(results.filter((result) => result.status === 'rejected')).toHaveLength(1);
    // None of the four was lost from what GET /devices reads.
    expect(store.list(deviceId).map((entry) => entry.id).sort()).toEqual(['a', 'b', 'c', 'd']);
  });

  it('gives one id one panel in a place, whatever kind each upload is, and another place its own', async () => {
    await store.put(deviceId, 'gauge', page('1'), null);
    await store.put(deviceId, 'gauge', page('2'), null);
    await store.put(HOME_PLACE, 'gauge', page('3'), null);
    expect(store.list(deviceId).map((entry) => entry.id)).toEqual(['gauge']);
    expect(await shown(deviceId, 'gauge')).toBe('2');
    expect(await shown(HOME_PLACE, 'gauge')).toBe('3');
    expect(homeChanges).toBe(1);
  });

  // ── Versions ──────────────────────────────────────────────────────────────

  it('keeps what a panel was, says who changed it and why, and goes back as a new version', async () => {
    await store.put(deviceId, 'p', page('<p>one</p>', { note: 'The first' }), { ...anna, madeBy: 'studio' });
    await store.put(deviceId, 'p', page('<p>two</p>', { note: 'Bigger numbers' }), { ...anna, madeBy: 'chat', model: 'some-model' });
    expect(store.detail(deviceId, 'p')?.versions).toEqual([
      expect.objectContaining({ version: 2, state: 'live', note: 'Bigger numbers', madeBy: 'chat', model: 'some-model', by: { id: 'm1', name: 'Anna' } }),
      expect.objectContaining({ version: 1, state: 'kept', note: 'The first', madeBy: 'studio' }),
    ]);
    // An old one can be looked at before anybody goes back to it.
    expect(await shown(deviceId, 'p', 1)).toBe('<p>one</p>');
    expect(await store.restore(deviceId, 'p', 1, anna)).toMatchObject({ version: 3, versions: 3 });
    expect(await shown(deviceId, 'p')).toBe('<p>one</p>');
    expect(store.detail(deviceId, 'p')?.versions[0]).toMatchObject({ version: 3, note: 'Went back to version 1' });
    // Which is itself something to go back on.
    expect(await store.restore(deviceId, 'p', 2, anna)).toMatchObject({ version: 4 });
    expect(await shown(deviceId, 'p')).toBe('<p>two</p>');
    await expect(store.restore(deviceId, 'p', 9, anna)).rejects.toMatchObject({ code: 'no_such_version' });
  });

  it('lets the oldest go, never the one shown or the draft, and clears the card of what only it used', async () => {
    store = service({ limits: { versions: 3 } });
    await store.put(deviceId, 'p', page('v1'), null);
    await store.put(deviceId, 'p', page('v2', { draft: true }), null);
    // Drafts replace each other: the live one is version 1 through all of it.
    for (const text of ['v3', 'v4', 'v5']) await store.put(deviceId, 'p', page(text, { draft: true }), null);
    expect(store.detail(deviceId, 'p')?.versions.map((version) => [version.version, version.state])).toEqual([[5, 'draft'], [1, 'live']]);
    expect(await shown(deviceId, 'p')).toBe('v1');
    for (const text of ['v6', 'v7', 'v8']) await store.put(deviceId, 'p', page(text), null);
    expect(store.detail(deviceId, 'p')?.versions.map((version) => version.version)).toEqual([8, 7, 6]);
    expect(blobs()).toHaveLength(3);
  });

  it('shows a draft on no page until somebody says yes, and lets one go', async () => {
    const made = await store.put(deviceId, 'new', page('<p>draft</p>', { draft: true }), anna);
    expect(made).toMatchObject({ changed: true, version: 1 });
    // Not on the device's wire, and still there to be looked at.
    expect(store.list(deviceId)).toEqual([]);
    expect(await shown(deviceId, 'new')).toBeUndefined();
    expect(await shown(deviceId, 'new', 1)).toBe('<p>draft</p>');
    expect(await store.publish(deviceId, 'new')).toMatchObject({ version: 1 });
    expect(store.list(deviceId)).toHaveLength(1);

    await store.put(deviceId, 'new', page('<p>other</p>', { draft: true }), anna);
    expect(store.list(deviceId)[0]).toMatchObject({ version: 1, draft: 2 });
    expect(await store.discard(deviceId, 'new')).toBe(true);
    expect(store.list(deviceId)[0]).not.toHaveProperty('draft');
    expect(await store.discard(deviceId, 'new')).toBe(false);
    await expect(store.publish(deviceId, 'new')).rejects.toMatchObject({ code: 'no_such_version' });

    // A panel that was only ever a draft goes with it.
    await store.put(deviceId, 'passing', page('x', { draft: true }), anna);
    expect(await store.discard(deviceId, 'passing')).toBe(true);
    expect(store.detail(deviceId, 'passing')).toBeNull();
  });

  it('keeps each file once, however many versions have it', async () => {
    const shared = file('art.svg', '<svg></svg>');
    await store.put(deviceId, 'p', panel([file('index.html', '1'), shared]), null);
    await store.put(deviceId, 'p', panel([file('index.html', '2'), shared]), null);
    await store.put(HOME_PLACE, 'q', panel([file('index.html', '1'), shared]), null);
    expect(blobs()).toHaveLength(3);
    await store.remove(deviceId, 'p');
    // The home's panel still has two of them.
    expect(blobs()).toHaveLength(2);
    expect((await store.file(HOME_PLACE, 'q', 'art.svg'))?.data.toString()).toBe('<svg></svg>');
  });

  // ── The kit ───────────────────────────────────────────────────────────────

  it('gives a panel that is only markup its page, and remembers the kit it was written for', async () => {
    const result = await store.put(deviceId, 'climate', page('<gh-stat signal="temperature"/>\n<gh-stat signal="humidity"/>', { title: 'Air & heat' }), null);
    expect(result.panel).toMatchObject({ kit: 1, glance: true });
    const html = (await shown(deviceId, 'climate'))!;
    expect(html).toContain('<script src="/_kit/1/kit.js"></script>');
    expect(html).toContain('<link rel="stylesheet" href="/_app/theme.css">');
    expect(html).toContain('<title>Air &amp; heat</title>');
    // Two elements beside each other, not the second inside the first.
    expect(html).toContain('<gh-panel>\n<gh-stat signal="temperature"></gh-stat>\n<gh-stat signal="humidity"></gh-stat>\n</gh-panel>');
    // What an agent reads back is what was written, without the page round it.
    expect((await store.source(deviceId, 'climate'))?.markup).toBe('<gh-stat signal="temperature"></gh-stat>\n<gh-stat signal="humidity"></gh-stat>');
  });

  it('leaves a whole page and a root of its own as they are', async () => {
    await store.put(deviceId, 'whole', page('<!doctype html><html><body><gh-stat signal="power"></gh-stat></body></html>'), null);
    expect(await shown(deviceId, 'whole')).toBe('<!doctype html><html><body><gh-stat signal="power"></gh-stat></body></html>');
    await store.put(deviceId, 'root', page('<gh-panel ground="ink"><gh-stat signal="power"></gh-stat></gh-panel>'), null);
    expect((await shown(deviceId, 'root'))!.match(/<gh-panel/g)).toHaveLength(1);
  });

  it('takes the faces for the Home Screen out of the page, and lists them for the phone', async () => {
    await store.put(
      deviceId,
      'climate',
      page('<gh-stat signal="temperature"></gh-stat><gh-glance size="small"><gh-stat signal="temperature" size="xl"></gh-stat></gh-glance>'),
      null,
    );
    expect(await shown(deviceId, 'climate')).not.toContain('gh-glance');
    expect(store.glances()).toEqual([
      expect.objectContaining({ place: deviceId, id: 'climate', glance: { kit: 1, small: [{ el: 'stat', at: { signal: 'temperature', size: 'xl' } }] } }),
    ]);
  });

  it('finds the devices and scenes a panel for the home names', async () => {
    const lamp = '11111111-1111-4111-8111-111111111111';
    const { panel: made } = await store.put(HOME_PLACE, 'evening', page(`<gh-device device="${lamp}"></gh-device><gh-button scene="Good night"></gh-button>`), null);
    expect(made.uses).toEqual({ devices: [lamp], scenes: ['Good night'] });
    // A draft may name more than the one on the page, and says so itself.
    await store.put(HOME_PLACE, 'evening', page(`<gh-device device="${lamp}"></gh-device>`, { draft: true }), null);
    const detail = store.detail(HOME_PLACE, 'evening')!;
    expect(detail.panel.uses?.scenes).toEqual(['Good night']);
    expect(detail.versions.map((version) => [version.state, version.uses?.scenes])).toEqual([['draft', []], ['live', ['Good night']]]);
    // A device's own panel reaches its own device, so it declares nothing.
    const own = await store.put(deviceId, 'p', page('<gh-stat signal="power"></gh-stat>'), null);
    expect(own.panel).not.toHaveProperty('uses');
  });

  it('says which panels were written for an older kit, or for none', async () => {
    await store.put(deviceId, 'old', page('<h1>By hand</h1>'), null);
    await store.put(deviceId, 'new', page('<gh-stat signal="power"></gh-stat>'), null);
    expect(store.outdated()).toEqual([{ place: deviceId, id: 'old', title: 'Weather', kit: null }]);
  });

  // ── In a chat, and what it remembers ──────────────────────────────────────

  it('keeps what a chat showed for a device or the home, and lets the rest go with the chats', async () => {
    let now = 1_000_000_000_000;
    store = service({ now: () => now, limits: { chat: 3 } });
    await store.put(CHAT_PLACE, 'one', page('<gh-stat signal="power"></gh-stat>', { title: 'Power now' }), { ...anna, madeBy: 'chat', model: 'm' });
    const kept = await store.keep('one', { place: deviceId, panelId: 'power-now' }, anna);
    expect(kept).toMatchObject({ changed: true, version: 1, panel: { title: 'Power now', kit: 1 } });
    expect(store.detail(deviceId, 'power-now')?.versions[0]).toMatchObject({ note: 'Kept from a chat', madeBy: 'chat', model: 'm' });
    // The chat still has its own.
    expect(store.detail(CHAT_PLACE, 'one')).not.toBeNull();
    expect(await store.keep('gone', { place: HOME_PLACE, panelId: 'x' }, anna)).toBeNull();

    now += 15 * 24 * 3_600_000;
    await store.put(CHAT_PLACE, 'two', page('2'), null);
    expect(store.detail(CHAT_PLACE, 'one')).toBeNull();
    for (const id of ['three', 'four', 'five']) {
      now += 1000;
      await store.put(CHAT_PLACE, id, page(id), null);
    }
    expect(store.detail(CHAT_PLACE, 'two')).toBeNull();
    expect(store.detail(CHAT_PLACE, 'five')).not.toBeNull();
    // What was kept is a device's now, and outlives them all.
    expect(store.list(deviceId)).toHaveLength(1);
    // A chat's cards are nobody's page, so no page is told.
    expect(changes).toEqual([deviceId]);
  });

  it('remembers a few kilobytes for everybody, and tells the other phones', async () => {
    const heard: unknown[] = [];
    events.on('panelData', (...news) => heard.push(news));
    await store.put(HOME_PLACE, 'chores', page('x'), null);
    expect(store.list(HOME_PLACE)[0]).not.toHaveProperty('data');
    expect(await store.remember(HOME_PLACE, 'chores', { done: ['bins'] })).toBe(true);
    // So a phone asks for it only where there is something to ask for.
    expect(store.list(HOME_PLACE)[0]).toMatchObject({ id: 'chores', data: true });
    expect(await store.remember(HOME_PLACE, 'chores', { done: ['bins'] })).toBe(true);
    expect(heard).toEqual([[HOME_PLACE, 'chores', { done: ['bins'] }]]);
    expect(store.detail(HOME_PLACE, 'chores')?.data).toEqual({ done: ['bins'] });
    // A new version is the same panel, and remembers what it did.
    await store.put(HOME_PLACE, 'chores', page('y'), null);
    expect(store.detail(HOME_PLACE, 'chores')?.data).toEqual({ done: ['bins'] });
    await expect(store.remember(HOME_PLACE, 'chores', 'x'.repeat(5000))).rejects.toMatchObject({ code: 'invalid_panel' });
    expect(await store.remember(HOME_PLACE, 'nothing', 1)).toBe(false);
  });

  // ── Removing, and starting again ──────────────────────────────────────────

  it('removes a panel, and every panel with its device', async () => {
    await store.put(deviceId, 'one', page('1'), null);
    await store.put(deviceId, 'two', page('2'), null);
    expect(await store.remove(deviceId, 'one')).toBe(true);
    expect(await store.remove(deviceId, 'one')).toBe(false);
    expect(store.list(deviceId).map((entry) => entry.id)).toEqual(['two']);

    await db.delete(devices);
    events.emit('deviceRemoved', deviceId);
    // Behind the removal in the store's queue, so the removal is done by the time this is.
    await store.remove(deviceId, 'one');
    expect(store.list(deviceId)).toEqual([]);
    expect(blobs()).toEqual([]);
    expect(await db.select().from(panelVersions)).toEqual([]);
  });

  /**
   * The files are written before the row, and the row cannot be written for a
   * device that has gone, so a removal that overtook an upload left the files
   * of a panel nothing knew about, on a card nothing would ever clear them off.
   */
  it('leaves no files behind when the device is removed while its panel is being written', async () => {
    await store.put(deviceId, 'one', page('1'), null);
    const writing = store.put(deviceId, 'two', page('2'), null);
    await db.delete(devices);
    events.emit('deviceRemoved', deviceId);
    await expect(writing).rejects.toThrow();
    await store.remove(deviceId, 'one');
    expect(blobs()).toEqual([]);
    expect(store.list(deviceId)).toEqual([]);
  });

  it('keeps the old version whole when the new one cannot be recorded', async () => {
    await store.put(deviceId, 'weather', page('<p>old</p>'), null);
    const transaction = vi.spyOn(db, 'transaction').mockImplementationOnce(() => {
      throw new Error('SQLITE_FULL: database or disk is full');
    });
    await expect(store.put(deviceId, 'weather', page('<p>new</p>'), null)).rejects.toThrow(/SQLITE_FULL/);
    transaction.mockRestore();
    expect(await shown(deviceId, 'weather')).toBe('<p>old</p>');
    expect(store.detail(deviceId, 'weather')?.versions).toHaveLength(1);
    // Nothing of the new one is left on the card, and the next try goes through.
    expect(blobs()).toHaveLength(1);
    await store.put(deviceId, 'weather', page('<p>new</p>'), null);
    expect(await shown(deviceId, 'weather')).toBe('<p>new</p>');
  });

  it('reads what an earlier boot stored', async () => {
    await store.put(deviceId, 'weather', page('w1'), anna);
    await store.put(deviceId, 'weather', page('w2', { draft: true }), anna);
    await store.remember(deviceId, 'weather', { n: 1 });
    const reborn = service();
    await reborn.load();
    expect(reborn.detail(deviceId, 'weather')).toEqual(store.detail(deviceId, 'weather'));
    expect((await reborn.file(deviceId, 'weather', 'index.html'))?.data.toString()).toBe('w1');
  });

  it('keeps a panel of a kind a newer build wrote, and lists it as it is', async () => {
    // A hub that rolled back meets a row of a kind it has never heard of. It
    // is the newer build's, so it is carried rather than dropped: listed with
    // its own kind, which an app that doesn't draw it leaves off the page,
    // and counted against the device's panels.
    const at = new Date();
    const [row] = await db.insert(panels).values({ place: deviceId, deviceId, panelId: 'later', live: 1 }).returning();
    await db.insert(panelVersions).values({
      panel: row!.id, n: 1, kind: 'native', title: 'Later', sha256: 'f'.repeat(64), bytes: 10, height: 120, manifest: [], madeBy: 'studio', at,
    });
    const reborn = service({ limits: { perDevice: 2 } });
    await reborn.load();
    expect(reborn.list(deviceId)).toEqual([expect.objectContaining({ id: 'later', kind: 'native', title: 'Later' })]);
    await reborn.put(deviceId, 'a', page('a'), null);
    await expect(reborn.put(deviceId, 'b', page('b'), null)).rejects.toMatchObject({ code: 'too_many_panels' });
  });

  it('carries over a panel kept before panels had versions', async () => {
    const folder = path.join(dataDir, 'panels', deviceId, 'desk');
    mkdirSync(path.join(folder, 'art'), { recursive: true });
    writeFileSync(path.join(folder, 'index.html'), '<p>before</p>');
    writeFileSync(path.join(folder, 'art/sun.svg'), '<svg></svg>');
    const manifest = [
      { path: 'index.html', bytes: 13, sha256: 'x', type: 'text/html; charset=utf-8' },
      { path: 'art/sun.svg', bytes: 11, sha256: 'y', type: 'image/svg+xml' },
    ];
    const old = { kind: 'web', title: 'Desk', sha256: 'z', bytes: 24, height: 300, manifest, updatedAt: new Date(), memberId: 'm1', memberName: 'Anna' };
    await db.insert(devicePanels).values([{ deviceId, panelId: 'desk', ...old }, { deviceId, panelId: 'lost', ...old }]);
    const reborn = service();
    await reborn.load();
    expect(reborn.list(deviceId)).toEqual([expect.objectContaining({ id: 'desk', title: 'Desk', height: 300, version: 1 })]);
    expect(reborn.detail(deviceId, 'desk')?.versions[0]).toMatchObject({ madeBy: 'studio', by: { name: 'Anna' } });
    expect((await reborn.file(deviceId, 'desk', 'art/sun.svg'))?.data.toString()).toBe('<svg></svg>');
    // Taken once: its old row and folder are gone. One whose files are not there is left as it was.
    expect(existsSync(folder)).toBe(false);
    expect((await db.select().from(devicePanels)).map((row) => row.panelId)).toEqual(['lost']);
  });
});
