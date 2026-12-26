import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, statfs, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { and, eq, inArray } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { devicePanels, panelVersions, panels } from '../db/schema.js';
import type { HubEventBus } from '../core/bus.js';
import type { Logger } from '../logging.js';
import { readPanel, usesKit, type PanelContext, type PanelProblem } from './check.js';
import { compileGlance, withoutGlance, type PanelGlance } from './glance.js';
import { PanelKits, isWholePage, wrapPanel } from './kit.js';
import { closeEmptyElements } from './markup.js';

/**
 * Panels: the cards the gethome apps draw for a device, for the home, and in a
 * chat — a gauge, a chart, a few buttons — made by an agent or by hand.
 *
 * **One collection for every kind of panel and every place one stands.** A
 * panel's `kind` says how the apps draw it, and `web` — a few files of markup,
 * CSS and script — is the only one today. Its `place` is a device's id, `home`
 * or `chat`; within a place an id names one panel, whatever kind it is, so an
 * app can key anything it remembers about a panel on the two.
 *
 * **A panel has versions.** Every write is a new one, the last few are kept, and
 * going back is a new version with an old one's content — so "undo that" is
 * always there, and is itself something that can be undone. A `draft` is a
 * version nobody has said yes to: it can be looked at and worked, and no page
 * shows it until it is published.
 *
 * **A panel is code that runs on every phone in the house**, so everything
 * here is about bounding it: a handful of plain files of known types, a few
 * hundred kilobytes, a strict name for every path, and an answer for each
 * request taken from the stored manifest rather than from whatever happens to
 * be on disk. What a panel may *do* on the phone — no network, only the devices
 * it was made for — is the apps' half (each app's panel host).
 */

/** The kinds of panel this hub keeps, each named for how the apps draw it. */
export const PANEL_KINDS = ['web'] as const;
export type PanelKind = (typeof PANEL_KINDS)[number];

export function isPanelKind(kind: string): kind is PanelKind {
  return (PANEL_KINDS as readonly string[]).includes(kind);
}

/** The home's own panels, and the ones a chat showed. Anything else is a device's id. */
export const HOME_PLACE = 'home';
export const CHAT_PLACE = 'chat';

export interface PanelFile {
  path: string;
  bytes: number;
  sha256: string;
  type: string;
}

/** What a panel for the home may reach, declared when it is made. */
export interface PanelUses {
  devices: string[];
  scenes: string[];
}

/**
 * What the wire carries for each panel. `kind` is read by the apps as an open
 * word: one they don't draw is left off the page, never an error. Everything
 * past `updatedAt` came with versions, and an app from before them reads none
 * of it.
 */
export interface PanelSummary {
  id: string;
  kind: string;
  title: string;
  height: number;
  sha256: string;
  updatedAt: number;
  /** Which version this is, and how many the hub still has. */
  version: number;
  versions: number;
  /** The design kit it was written for; absent for a page that uses none. */
  kit?: number;
  /** A version waiting for a yes. The same as `version` where nothing else of it is on any page yet. */
  draft?: number;
  /** It has a face for the Home Screen. */
  glance?: true;
  /** It remembers something, which `GET …/:panelId` answers with; most panels never do. */
  data?: true;
  uses?: PanelUses;
}

/** One version, as a person looks through them. */
export interface PanelVersionSummary {
  version: number;
  title: string;
  height: number;
  sha256: string;
  at: number;
  state: 'live' | 'draft' | 'kept';
  kit?: number;
  /** What this version names, which a draft may have more of than the one on the page. */
  uses?: PanelUses;
  note?: string;
  madeBy: string;
  model?: string;
  by?: { id: string | null; name: string };
}

export interface PanelDetail {
  panel: PanelSummary;
  versions: PanelVersionSummary[];
  /** The panel's own memory, null while it has none. */
  data: unknown;
}

export interface PanelLimits {
  /** A `web` panel's files together, decoded. */
  maxBytes: number;
  /** A `web` panel's files. */
  maxFiles: number;
  /** Panels on one device, of every kind together. */
  perDevice: number;
  /** Panels of the home's own. */
  home: number;
  /** Panels chats have shown and nobody kept. */
  chat: number;
  /** How long one of those lasts, which is as long as the chat it is in. */
  chatDays: number;
  /** Versions of one panel, the live one and any draft among them. */
  versions: number;
  /** A panel's memory, as JSON text. */
  dataBytes: number;
  /** Everything on the hub together. */
  budgetBytes: number;
  /** A write is refused below this much free space. */
  minFreeBytes: number;
}

export const DEFAULT_PANEL_LIMITS: PanelLimits = {
  maxBytes: 512 * 1024,
  maxFiles: 64,
  perDevice: 6,
  home: 16,
  chat: 60,
  chatDays: 14,
  versions: 10,
  dataBytes: 4096,
  budgetBytes: 24 * 1024 * 1024,
  minFreeBytes: 64 * 1024 * 1024,
};

export type PanelRefusal =
  | 'invalid_panel'
  | 'unsupported_panel_kind'
  | 'too_many_panels'
  | 'panels_full'
  | 'storage_low'
  | 'no_such_version';

export class PanelError extends Error {
  constructor(
    readonly code: PanelRefusal,
    message: string,
  ) {
    super(message);
  }
}

export const PANEL_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/;

/** The file types a `web` panel may contain, by extension. */
const TYPES: Record<string, string> = {
  html: 'text/html; charset=utf-8',
  htm: 'text/html; charset=utf-8',
  css: 'text/css; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  json: 'application/json; charset=utf-8',
  txt: 'text/plain; charset=utf-8',
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  woff2: 'font/woff2',
};

export interface PanelUpload {
  /** How the apps draw it — one of `PANEL_KINDS`, refused otherwise. */
  kind: string;
  title: string;
  height?: number;
  files: Array<{ path: string; dataBase64: string }>;
  /** The kit it was written for; worked out from the markup otherwise. */
  kit?: number;
  /** What changed, for whoever looks through its versions. */
  note?: string;
  /** Its faces for the Home Screen, as `<gh-glance>` markup; taken from the page or derived otherwise. */
  glance?: string;
  /** Devices and scenes only its script names. The ones its markup names are found. */
  uses?: Partial<PanelUses>;
  /** Kept to be looked at, and shown on no page until it is published. */
  draft?: boolean;
}

/** Who made a version, and with what. */
export interface PanelAuthor {
  id: string | null;
  name: string | null;
  /** `studio`, `chat`, `app`, `hub` — an open word. */
  madeBy?: string;
  model?: string;
}

interface StoredVersion {
  n: number;
  kind: string;
  title: string;
  height: number;
  sha256: string;
  bytes: number;
  files: PanelFile[];
  kit: number | null;
  uses: PanelUses | null;
  glance: PanelGlance | null;
  note: string | null;
  madeBy: string;
  model: string | null;
  memberId: string | null;
  memberName: string | null;
  at: number;
}

interface StoredPanel {
  /** The row's own id, which no wire carries. */
  uid: string;
  place: string;
  id: string;
  live: number | null;
  draft: number | null;
  memory: unknown;
  createdAt: number;
  updatedAt: number;
  /** Oldest first. */
  versions: StoredVersion[];
}

export interface PanelServiceOptions {
  limits?: Partial<PanelLimits>;
  kits?: PanelKits;
  /** What is in the home for a place, for the checker. Without it a panel is read for what is true of any home. */
  context?: (place: string) => PanelContext;
  now?: () => number;
}

export interface PanelPut {
  changed: boolean;
  panel: PanelSummary;
  /** The version written, or the one that was already there. */
  version: number;
  problems: PanelProblem[];
}

export class PanelService {
  readonly kits: PanelKits;
  private readonly root: string;
  private readonly blobs: string;
  private readonly limits: PanelLimits;
  private readonly now: () => number;
  private context: (place: string) => PanelContext;
  /**
   * Every panel by place, in memory — what `GET /devices` reads. That route's
   * wire is built synchronously, device by device, so this is loaded once at
   * boot and kept current by every write, as favorites are.
   */
  private readonly index = new Map<string, StoredPanel[]>();
  /**
   * Writes run one at a time. Each one checks the limits against the index and
   * then awaits the disk, so two uploads side by side would both pass the
   * per-place count and the second to finish would put back an index without
   * the first. Writes are rare and a few hundred kilobytes, so one queue for
   * the whole hub costs nothing.
   */
  private writes: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly db: Db,
    private readonly events: HubEventBus,
    dataDir: string,
    private readonly log: Logger,
    options: PanelServiceOptions = {},
  ) {
    this.root = path.join(dataDir, 'panels');
    this.blobs = path.join(this.root, 'blobs');
    this.limits = { ...DEFAULT_PANEL_LIMITS, ...options.limits };
    this.kits = options.kits ?? new PanelKits();
    this.context = options.context ?? (() => ({}));
    this.now = options.now ?? Date.now;
    // The rows go with a device by cascade; the files do not. Queued behind
    // any write under way, which would otherwise finish putting its files down
    // after they had been cleared, for a device nothing will ever remove again.
    events.on('deviceRemoved', (deviceId) => {
      void this.serially(async () => {
        if (!this.index.delete(deviceId)) return;
        await this.sweep();
      }).catch((error: unknown) => this.log.warn({ err: error, deviceId }, 'Removing a removed device’s panels failed'));
    });
  }

  /** The home as the checker sees it, handed over once the services it reads exist. */
  readsHomeWith(context: (place: string) => PanelContext): void {
    this.context = context;
  }

  /**
   * Every row, whatever its kind. A kind this build doesn't know was written
   * by a newer one — a hub that rolled back — and is kept, listed and served
   * as it was: the wire says what it is, and an app that doesn't draw it
   * leaves it off the page.
   */
  async load(): Promise<void> {
    const [rows, versions] = await Promise.all([this.db.select().from(panels), this.db.select().from(panelVersions)]);
    this.index.clear();
    const byPanel = new Map<string, StoredVersion[]>();
    for (const row of versions) {
      const kept = byPanel.get(row.panel) ?? [];
      kept.push({
        n: row.n,
        kind: row.kind,
        title: row.title,
        height: row.height,
        sha256: row.sha256,
        bytes: row.bytes,
        files: row.manifest as PanelFile[],
        kit: row.kit,
        uses: row.uses as PanelUses | null,
        glance: row.glance as PanelGlance | null,
        note: row.note,
        madeBy: row.madeBy,
        model: row.model,
        memberId: row.memberId,
        memberName: row.memberName,
        at: row.at.getTime(),
      });
      byPanel.set(row.panel, kept);
    }
    for (const row of rows) {
      const kept = (byPanel.get(row.id) ?? []).sort((a, b) => a.n - b.n);
      if (kept.length === 0) continue;
      this.shelf(row.place).push({
        uid: row.id,
        place: row.place,
        id: row.panelId,
        live: row.live,
        draft: row.draft,
        memory: row.memory ?? null,
        createdAt: row.createdAt.getTime(),
        updatedAt: row.updatedAt.getTime(),
        versions: kept,
      });
    }
    await this.serially(() => this.carryOver());
  }

  /**
   * What `GET /hub` advertises — presence is the capability, and so is each
   * kind: a client offers a kind of panel only where `kinds` names it, so a
   * later kind never reaches a hub that would refuse it. `kit` says which
   * design kit this hub serves, and by its digest whether an app already has it.
   */
  describe() {
    return {
      perDevice: this.limits.perDevice,
      kinds: { web: { maxBytes: this.limits.maxBytes, maxFiles: this.limits.maxFiles } },
      home: this.limits.home,
      versions: this.limits.versions,
      dataBytes: this.limits.dataBytes,
      kit: this.kits.describe(),
    };
  }

  // MARK: Reading

  /** The panels people see in a place: the ones that have a live version, in the order they were made. */
  list(place: string): PanelSummary[] {
    return (this.index.get(place) ?? []).flatMap((panel) => {
      const live = versionOf(panel, panel.live);
      return live ? [summary(panel, live)] : [];
    });
  }

  /** One panel and what is kept of it, or null. A panel that is only a draft is one too. */
  detail(place: string, panelId: string): PanelDetail | null {
    const panel = this.find(place, panelId);
    const shown = panel && (versionOf(panel, panel.live) ?? versionOf(panel, panel.draft));
    if (!panel || !shown) return null;
    return {
      panel: summary(panel, shown),
      versions: [...panel.versions].reverse().map((version) => ({
        version: version.n,
        title: version.title,
        height: version.height,
        sha256: version.sha256,
        at: version.at,
        state: version.n === panel.live ? 'live' : version.n === panel.draft ? 'draft' : 'kept',
        ...(version.kit !== null ? { kit: version.kit } : {}),
        ...(version.uses ? { uses: version.uses } : {}),
        ...(version.note !== null ? { note: version.note } : {}),
        madeBy: version.madeBy,
        ...(version.model !== null ? { model: version.model } : {}),
        ...(version.memberName !== null ? { by: { id: version.memberId, name: version.memberName } } : {}),
      })),
      data: panel.memory,
    };
  }

  /** The markup of a version — the live one, or whichever is named — as it was written. */
  async source(place: string, panelId: string, version?: number): Promise<{ markup: string; title: string; version: number; kit: number | null } | null> {
    const panel = this.find(place, panelId);
    const wanted = panel && versionOf(panel, version ?? panel.draft ?? panel.live);
    const page = wanted?.files.find((file) => file.path === 'index.html');
    if (!wanted || !page) return null;
    const data = await this.blob(page.sha256);
    return data ? { markup: data.toString('utf8'), title: wanted.title, version: wanted.n, kit: wanted.kit } : null;
  }

  /**
   * Whatever a panel is made of beside its page — a picture, a script — ready to
   * go back into `put`. For whoever writes the page again and knows of nothing
   * else: a new version is all its files, so one left out would be one lost.
   */
  async otherFiles(place: string, panelId: string): Promise<PanelUpload['files']> {
    const panel = this.find(place, panelId);
    const version = panel && versionOf(panel, panel.draft ?? panel.live);
    const files: PanelUpload['files'] = [];
    for (const file of version?.files ?? []) {
      if (file.path === 'index.html') continue;
      const data = await this.blob(file.sha256);
      if (data) files.push({ path: file.path, dataBase64: data.toString('base64') });
    }
    return files;
  }

  /** Every panel that has a face for the Home Screen, with it. */
  glances(): Array<{ place: string; id: string; title: string; version: number; sha256: string; uses?: PanelUses; glance: PanelGlance }> {
    return [...this.index.values()].flat().flatMap((panel) => {
      const live = versionOf(panel, panel.live);
      return live?.glance && panel.place !== CHAT_PLACE
        ? [{ place: panel.place, id: panel.id, title: live.title, version: live.n, sha256: live.sha256, ...(live.uses ? { uses: live.uses } : {}), glance: live.glance }]
        : [];
    });
  }

  /** Panels written for an older kit than the hub's own, for whoever offers to make them again. */
  outdated(): Array<{ place: string; id: string; title: string; kit: number | null }> {
    return [...this.index.values()].flat().flatMap((panel) => {
      const live = versionOf(panel, panel.live);
      return live && panel.place !== CHAT_PLACE && (live.kit === null || live.kit < this.kits.current.version)
        ? [{ place: panel.place, id: panel.id, title: live.title, kit: live.kit }]
        : [];
    });
  }

  /**
   * One file of a panel, **found in the manifest**, never by asking the disk:
   * a path the manifest doesn't name is a 404 whatever is there. An empty path
   * is a `web` panel's `index.html`, which is given its page here when it was
   * written as markup alone (`kit.ts`).
   */
  async file(place: string, panelId: string, filePath: string, version?: number): Promise<{ data: Buffer; file: PanelFile } | null> {
    const panel = this.find(place, panelId);
    const shown = panel && versionOf(panel, version ?? panel.live);
    const wanted = filePath === '' ? 'index.html' : filePath;
    const file = shown?.files.find((candidate) => candidate.path === wanted);
    if (!shown || !file) return null;
    const data = await this.blob(file.sha256);
    if (!data) return null;
    if (wanted !== 'index.html' || shown.kit === null) return { data, file };
    const markup = withoutGlance(data.toString('utf8'));
    const page = Buffer.from(isWholePage(markup) ? markup : wrapPanel(markup, shown.title, shown.kit), 'utf8');
    return { data: page, file: { ...file, bytes: page.length, sha256: sha256(page) } };
  }

  // MARK: Writing

  /**
   * Makes a panel, or a new version of the one with that id — whatever kind
   * either is. Returns whether anything changed: an upload identical to what is
   * shown writes nothing, so a tool that installs on every run costs the card
   * nothing, and says so.
   *
   * `null` for the id makes a new one, named after its title by whoever is free
   * (`freeId`) — chosen here, in the store's own turn, so two made at once
   * never land on each other.
   */
  put(place: string, panelId: string | null, upload: PanelUpload, author: PanelAuthor | null): Promise<PanelPut> {
    return this.serially(() => this.write(place, panelId ?? this.freeId(place, upload.title), upload, author));
  }

  /** An id out of a title that nothing in the place has yet: "Bedroom air" is `bedroom-air`, then `bedroom-air-2`. */
  freeId(place: string, title: string): string {
    const word =
      title
        .normalize('NFKD')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 34)
        .replace(/-+$/, '') || 'panel';
    for (let count = 1; ; count += 1) {
      const id = count === 1 ? word : `${word}-${String(count)}`;
      if (!this.find(place, id)) return id;
    }
  }

  /** Shows the draft — or an earlier version — to everybody. */
  publish(place: string, panelId: string, version?: number): Promise<PanelSummary | null> {
    return this.serially(async () => {
      const panel = this.find(place, panelId);
      const wanted = panel && versionOf(panel, version ?? panel.draft);
      if (!panel) return null;
      if (!wanted) throw new PanelError('no_such_version', 'There is no draft to show.');
      const updatedAt = this.now();
      await this.db
        .update(panels)
        .set({ live: wanted.n, draft: null, updatedAt: new Date(updatedAt) })
        .where(eq(panels.id, panel.uid));
      Object.assign(panel, { live: wanted.n, draft: null, updatedAt });
      this.changed(place);
      return summary(panel, wanted);
    });
  }

  /** Lets go of the draft. A panel that was nothing else goes with it. */
  discard(place: string, panelId: string): Promise<boolean> {
    return this.serially(async () => {
      const panel = this.find(place, panelId);
      if (!panel || panel.draft === null) return false;
      if (panel.live === null) return this.erase(place, panelId);
      const gone = panel.draft;
      await this.db.update(panels).set({ draft: null }).where(eq(panels.id, panel.uid));
      await this.db.delete(panelVersions).where(and(eq(panelVersions.panel, panel.uid), eq(panelVersions.n, gone)));
      panel.draft = null;
      panel.versions = panel.versions.filter((version) => version.n !== gone);
      await this.sweep();
      this.changed(place);
      return true;
    });
  }

  /** An earlier version again, as a new one: going back is a change like any other, and can be gone back on. */
  restore(place: string, panelId: string, version: number, author: PanelAuthor | null): Promise<PanelSummary | null> {
    return this.serially(async () => {
      const panel = this.find(place, panelId);
      if (!panel) return null;
      const old = versionOf(panel, version);
      if (!old) throw new PanelError('no_such_version', `This panel has no version ${String(version)} any more.`);
      if (panel.live === version) return summary(panel, old);
      const next: StoredVersion = { ...old, n: nextNumber(panel), note: `Went back to version ${String(version)}`, ...authorship(author), at: this.now() };
      await this.record(panel, next, false);
      this.changed(place);
      return summary(panel, next);
    });
  }

  /** What a chat showed, kept for a device or for the home. */
  keep(chatId: string, to: { place: string; panelId: string; title?: string }, author: PanelAuthor | null): Promise<PanelPut | null> {
    return this.serially(async () => {
      const shown = this.find(CHAT_PLACE, chatId);
      const version = shown && (versionOf(shown, shown.live) ?? versionOf(shown, shown.draft));
      if (!version) return null;
      this.requireRoom(to.place, to.panelId, []);
      const files = await Promise.all(
        version.files.map(async (file) => ({ path: file.path, dataBase64: ((await this.blob(file.sha256)) ?? Buffer.alloc(0)).toString('base64') })),
      );
      return this.write(
        to.place,
        to.panelId,
        {
          kind: version.kind,
          title: to.title ?? version.title,
          height: version.height,
          files,
          note: 'Kept from a chat',
          ...(version.kit !== null ? { kit: version.kit } : {}),
          ...(version.uses ? { uses: version.uses } : {}),
        },
        { id: author?.id ?? null, name: author?.name ?? null, madeBy: 'chat', ...(version.model !== null ? { model: version.model } : {}) },
      );
    });
  }

  remove(place: string, panelId: string): Promise<boolean> {
    return this.serially(() => this.erase(place, panelId));
  }

  /** A panel's own memory: a few kilobytes everybody in the home shares. */
  remember(place: string, panelId: string, data: unknown): Promise<boolean> {
    return this.serially(async () => {
      const panel = this.find(place, panelId);
      if (!panel) return false;
      const text = JSON.stringify(data ?? null);
      if (Buffer.byteLength(text) > this.limits.dataBytes) {
        throw new PanelError('invalid_panel', `A panel remembers up to ${String(Math.round(this.limits.dataBytes / 1024))} KB.`);
      }
      if (text === JSON.stringify(panel.memory ?? null)) return true;
      await this.db.update(panels).set({ memory: data ?? null }).where(eq(panels.id, panel.uid));
      panel.memory = data ?? null;
      this.events.emit('panelData', place, panelId, panel.memory);
      return true;
    });
  }

  private serially<T>(work: () => Promise<T>): Promise<T> {
    const run = this.writes.then(work, work);
    this.writes = run.catch(() => {});
    return run;
  }

  private async write(place: string, panelId: string, upload: PanelUpload, author: PanelAuthor | null): Promise<PanelPut> {
    if (!PANEL_ID_PATTERN.test(panelId)) {
      throw new PanelError('invalid_panel', 'A panel id is lowercase letters, digits and dashes, up to 40.');
    }
    // Before anything else about it: the rest of the checks are a kind's own.
    if (!isPanelKind(upload.kind)) {
      throw new PanelError(
        'unsupported_panel_kind',
        `This hub keeps ${PANEL_KINDS.map((kind) => `“${kind}”`).join(', ')} panels, not “${upload.kind}”.`,
      );
    }
    const kind = upload.kind;
    const title = upload.title.trim();
    if (title.length === 0 || title.length > 60) throw new PanelError('invalid_panel', 'A panel needs a title of up to 60 characters.');
    const height = upload.height ?? 240;
    if (!Number.isInteger(height) || height < 60 || height > 1200) {
      throw new PanelError('invalid_panel', 'A panel is between 60 and 1200 points tall.');
    }
    const note = upload.note?.trim().slice(0, 200) || null;

    const decoded = this.decode(upload.files);
    const page = decoded.find((file) => file.path === 'index.html')!;
    const written = page.data.toString('utf8');
    const kit = this.kitOf(written, upload.kit);
    // What the kit's own shorthand means, written out before anything reads it.
    const markup = kit === null ? written : closeEmptyElements(written);
    if (markup !== written) page.data = Buffer.from(markup, 'utf8');

    const design = this.kits.get(kit ?? this.kits.current.version) ?? this.kits.current;
    const reading = readPanel(
      decoded.filter((file) => /\.(html?|css|m?js)$/i.test(file.path)).map((file) => ({ path: file.path, text: file.data.toString('utf8') })),
      design,
      place === CHAT_PLACE ? { ...this.context(HOME_PLACE) } : this.context(place),
    );
    const problems = [...reading.problems];
    const face = kit === null ? { glance: null, problems: [] } : compileGlance(upload.glance ?? markup, design);
    for (const message of face.problems) problems.push({ level: 'warning', where: 'gh-glance', message });
    const isDevices = place !== HOME_PLACE && place !== CHAT_PLACE;
    const uses: PanelUses | null = isDevices
      ? null
      : {
          devices: [...new Set([...reading.devices, ...(upload.uses?.devices ?? [])])].slice(0, 24),
          scenes: [...new Set([...reading.scenes, ...(upload.uses?.scenes ?? [])])].slice(0, 24),
        };

    const files = decoded.map(({ path: filePath, data }) => ({
      path: filePath,
      bytes: data.length,
      sha256: sha256(data),
      type: TYPES[extension(filePath)]!,
    }));
    const next: Omit<StoredVersion, 'n' | 'at'> = {
      kind,
      title,
      height,
      sha256: panelDigest(files),
      bytes: files.reduce((sum, file) => sum + file.bytes, 0),
      files,
      kit,
      uses,
      glance: face.glance,
      note,
      ...authorship(author),
    };

    const panel = this.find(place, panelId);
    const shown = panel && versionOf(panel, upload.draft ? (panel.draft ?? panel.live) : panel.live);
    if (panel && shown && isSame(shown, next)) {
      return { changed: false, panel: summary(panel, shown), version: shown.n, problems };
    }
    this.requireRoom(place, panelId, files);
    await this.requireFreeSpace();

    // The files first and the row after: a file nothing names yet is only
    // space, and what is there under a digest is already what it should be.
    try {
      await mkdir(this.blobs, { recursive: true });
      const already = new Set(await readdir(this.blobs));
      for (const [index, file] of files.entries()) {
        if (already.has(file.sha256)) continue;
        const staging = path.join(this.blobs, `.staging-${randomUUID()}`);
        await writeFile(staging, decoded[index]!.data);
        await rename(staging, path.join(this.blobs, file.sha256));
        already.add(file.sha256);
      }
      const at = this.now();
      if (panel) {
        const version: StoredVersion = { ...next, n: nextNumber(panel), at };
        await this.record(panel, version, upload.draft === true);
        this.changed(place);
        return { changed: true, panel: summary(panel, version), version: version.n, problems };
      }
      const version: StoredVersion = { ...next, n: 1, at };
      const fresh: StoredPanel = {
        uid: randomUUID(),
        place,
        id: panelId,
        live: upload.draft ? null : 1,
        draft: upload.draft ? 1 : null,
        memory: null,
        createdAt: at,
        updatedAt: at,
        versions: [version],
      };
      this.db.transaction((tx) => {
        tx.insert(panels)
          .values({
            id: fresh.uid,
            place,
            deviceId: isDevices ? place : null,
            panelId,
            live: fresh.live,
            draft: fresh.draft,
            createdAt: new Date(at),
            updatedAt: new Date(at),
          })
          .run();
        tx.insert(panelVersions).values(versionRow(fresh.uid, version)).run();
      });
      this.shelf(place).push(fresh);
      if (place === CHAT_PLACE) await this.tidyChat();
      this.changed(place);
      return { changed: true, panel: summary(fresh, version), version: 1, problems };
    } catch (error) {
      // Whatever was put down for a version nobody recorded is nobody's.
      await this.sweep().catch(() => {});
      this.log.error({ err: error, place, panelId }, 'Writing a panel failed');
      throw error;
    }
  }

  /** Adds a version to a panel that is there, makes it the one shown or the draft, and lets the oldest go. */
  private async record(panel: StoredPanel, version: StoredVersion, draft: boolean): Promise<void> {
    // A draft replaces the draft before it, and a version published past one
    // leaves it behind: it was made from what is no longer there.
    const dropped = panel.versions.filter((kept) => kept.n === panel.draft);
    const live = draft ? panel.live : version.n;
    const kept = [...panel.versions.filter((old) => !dropped.includes(old)), version];
    const spare = kept.filter((old) => old.n !== live && old.n !== version.n);
    while (kept.length > this.limits.versions && spare.length > 0) {
      const oldest = spare.shift()!;
      kept.splice(kept.indexOf(oldest), 1);
      dropped.push(oldest);
    }
    this.db.transaction((tx) => {
      tx.insert(panelVersions).values(versionRow(panel.uid, version)).run();
      if (dropped.length > 0) {
        tx.delete(panelVersions)
          .where(and(eq(panelVersions.panel, panel.uid), inArray(panelVersions.n, dropped.map((old) => old.n))))
          .run();
      }
      tx.update(panels)
        .set({ live, draft: draft ? version.n : null, updatedAt: new Date(version.at) })
        .where(eq(panels.id, panel.uid))
        .run();
    });
    Object.assign(panel, { live, draft: draft ? version.n : null, updatedAt: version.at, versions: kept });
    if (dropped.length > 0) await this.sweep();
  }

  private async erase(place: string, panelId: string): Promise<boolean> {
    const panel = this.find(place, panelId);
    if (!panel) return false;
    await this.db.delete(panels).where(eq(panels.id, panel.uid));
    const remaining = this.shelf(place).filter((other) => other !== panel);
    if (remaining.length > 0) this.index.set(place, remaining);
    else this.index.delete(place);
    await this.sweep();
    this.changed(place);
    return true;
  }

  // MARK: Pieces

  private find(place: string, panelId: string): StoredPanel | undefined {
    return this.index.get(place)?.find((panel) => panel.id === panelId);
  }

  private shelf(place: string): StoredPanel[] {
    const shelf = this.index.get(place) ?? [];
    this.index.set(place, shelf);
    return shelf;
  }

  private changed(place: string): void {
    if (place === HOME_PLACE) this.events.emit('homePanelsChanged');
    else if (place !== CHAT_PLACE) this.events.emit('panelsChanged', place);
  }

  /** Which kit a page is written for: the one it says, the hub's own where it only uses one, or none. */
  private kitOf(markup: string, said: number | undefined): number | null {
    if (said !== undefined && this.kits.get(said)) return said;
    return usesKit(markup) ? this.kits.current.version : null;
  }

  private async blob(digest: string): Promise<Buffer | null> {
    try {
      return await readFile(path.join(this.blobs, digest));
    } catch {
      return null;
    }
  }

  /** Clears the card of files no version names. */
  private async sweep(): Promise<void> {
    const named = new Set([...this.index.values()].flat().flatMap((panel) => panel.versions.flatMap((version) => version.files.map((file) => file.sha256))));
    const there = await readdir(this.blobs).catch(() => []);
    await Promise.all(there.filter((name) => !named.has(name)).map((name) => rm(path.join(this.blobs, name), { force: true })));
  }

  /** Whether one more, or one bigger, still fits — said before anything is written. */
  private requireRoom(place: string, panelId: string, files: readonly PanelFile[]): void {
    const shelf = this.index.get(place) ?? [];
    if (!shelf.some((panel) => panel.id === panelId)) {
      if (place === HOME_PLACE && shelf.length >= this.limits.home) {
        throw new PanelError('too_many_panels', `A home holds up to ${String(this.limits.home)} panels of its own.`);
      }
      if (place !== HOME_PLACE && place !== CHAT_PLACE && shelf.length >= this.limits.perDevice) {
        throw new PanelError('too_many_panels', `A device holds up to ${String(this.limits.perDevice)} panels.`);
      }
    }
    const held = new Map<string, number>();
    for (const panel of [...this.index.values()].flat()) {
      for (const version of panel.versions) for (const file of version.files) held.set(file.sha256, file.bytes);
    }
    for (const file of files) held.set(file.sha256, file.bytes);
    if ([...held.values()].reduce((sum, bytes) => sum + bytes, 0) > this.limits.budgetBytes) {
      throw new PanelError('panels_full', 'The hub holds no more panels — remove one first.');
    }
  }

  /** What chats showed goes when the chats do, and sooner when there are very many. */
  private async tidyChat(): Promise<void> {
    const shelf = this.shelf(CHAT_PLACE);
    const old = this.now() - this.limits.chatDays * 24 * 3_600_000;
    const byAge = [...shelf].sort((a, b) => b.createdAt - a.createdAt);
    const gone = byAge.filter((panel, index) => index >= this.limits.chat || panel.createdAt < old);
    if (gone.length === 0) return;
    await this.db.delete(panels).where(inArray(panels.id, gone.map((panel) => panel.uid)));
    this.index.set(CHAT_PLACE, shelf.filter((panel) => !gone.includes(panel)));
    await this.sweep();
  }

  /**
   * Brings in what a hub kept before panels had versions: one row in
   * `device_panels` and a folder of its files under `<data>/panels/<device>/`.
   * Each becomes the first version of the same panel, and the old row and
   * folder go once it has. One whose files cannot be read is left as it is.
   */
  private async carryOver(): Promise<void> {
    const rows = await this.db.select().from(devicePanels);
    for (const row of rows) {
      const folder = path.join(this.root, row.deviceId, row.panelId);
      try {
        const files = await Promise.all(
          (row.manifest as PanelFile[]).map(async (file) => ({ path: file.path, dataBase64: (await readFile(path.join(folder, file.path))).toString('base64') })),
        );
        if (isPanelKind(row.kind) && files.length > 0 && !this.find(row.deviceId, row.panelId)) {
          await this.write(
            row.deviceId,
            row.panelId,
            { kind: row.kind, title: row.title, height: row.height, files },
            { id: row.memberId, name: row.memberName, madeBy: 'studio' },
          );
        }
        await this.db.delete(devicePanels).where(and(eq(devicePanels.deviceId, row.deviceId), eq(devicePanels.panelId, row.panelId)));
        await rm(folder, { recursive: true, force: true });
      } catch (error) {
        this.log.warn({ err: error, deviceId: row.deviceId, panelId: row.panelId }, 'A panel from before versions could not be carried over');
      }
    }
  }

  /** A `web` panel's files: plain names of known types, `index.html` at the top, bounded. */
  private decode(files: PanelUpload['files']): Array<{ path: string; data: Buffer }> {
    if (!Array.isArray(files) || files.length === 0) throw new PanelError('invalid_panel', 'A panel needs at least an index.html.');
    if (files.length > this.limits.maxFiles) {
      throw new PanelError('invalid_panel', `A panel has at most ${String(this.limits.maxFiles)} files.`);
    }
    const seen = new Set<string>();
    let total = 0;
    const decoded = files.map(({ path: filePath, dataBase64 }) => {
      const problem = pathProblem(filePath);
      if (problem) throw new PanelError('invalid_panel', `${filePath}: ${problem}`);
      if (seen.has(filePath)) throw new PanelError('invalid_panel', `${filePath} is in the panel twice.`);
      seen.add(filePath);
      if (!isStrictBase64(dataBase64)) throw new PanelError('invalid_panel', `${filePath} is not base64.`);
      const data = Buffer.from(dataBase64, 'base64');
      total += data.length;
      if (total > this.limits.maxBytes) {
        throw new PanelError('invalid_panel', `A panel is at most ${String(Math.round(this.limits.maxBytes / 1024))} KB.`);
      }
      return { path: filePath, data };
    });
    // On the card a name is a file or a folder, never both.
    for (const filePath of seen) {
      for (let slash = filePath.indexOf('/'); slash >= 0; slash = filePath.indexOf('/', slash + 1)) {
        const folder = filePath.slice(0, slash);
        if (seen.has(folder)) {
          throw new PanelError('invalid_panel', `${folder} is both a file and a folder in the panel.`);
        }
      }
    }
    if (!seen.has('index.html')) throw new PanelError('invalid_panel', 'A panel needs an index.html at its top.');
    return decoded;
  }

  private async requireFreeSpace(): Promise<void> {
    await mkdir(this.root, { recursive: true });
    const stats = await statfs(this.root);
    if (stats.bavail * stats.bsize < this.limits.minFreeBytes) {
      throw new PanelError('storage_low', 'The hub’s card is nearly full.');
    }
  }
}

/** Why a path can't be part of a `web` panel, or null. Plain names, one to four folders deep, of a known type. */
export function pathProblem(filePath: string): string | null {
  if (typeof filePath !== 'string' || filePath.length === 0 || filePath.length > 120) return 'not a usable path';
  const segments = filePath.split('/');
  if (segments.length > 4) return 'nested too deeply';
  // The apps serve their own theme and fonts at `/_app/` inside every panel,
  // and the kit at `/_kit/`, so a file of the panel's own there would never be
  // the one loaded.
  if (segments[0] === '_app' || segments[0] === '_kit') return `the ${segments[0]} folder is the apps’ own`;
  for (const segment of segments) {
    if (!/^[A-Za-z0-9._-]+$/.test(segment) || segment === '.' || segment === '..' || segment.startsWith('.')) {
      return 'a path is letters, digits, dots, dashes and underscores, with no hidden files';
    }
  }
  if (!TYPES[extension(filePath)]) return 'not a file type a panel may contain';
  return null;
}

function extension(filePath: string): string {
  const dot = filePath.lastIndexOf('.');
  return dot < 0 ? '' : filePath.slice(dot + 1).toLowerCase();
}

/** Canonical base64 only — `Buffer.from` would quietly skip anything else. */
function isStrictBase64(value: unknown): value is string {
  return typeof value === 'string' && value.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(value);
}

function sha256(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

/** One digest for the whole panel: every file's path and digest, in path order. */
function panelDigest(files: PanelFile[]): string {
  const hash = createHash('sha256');
  for (const file of [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    hash.update(`${file.path}\0${file.sha256}\n`);
  }
  return hash.digest('hex');
}

function versionOf(panel: StoredPanel, n: number | null): StoredVersion | undefined {
  return n === null ? undefined : panel.versions.find((version) => version.n === n);
}

function nextNumber(panel: StoredPanel): number {
  return Math.max(...panel.versions.map((version) => version.n), panel.live ?? 0, panel.draft ?? 0) + 1;
}

/** Whether two versions would look the same to everybody, whoever made each. */
function isSame(a: StoredVersion, b: Omit<StoredVersion, 'n' | 'at'>): boolean {
  return (
    a.kind === b.kind &&
    a.sha256 === b.sha256 &&
    a.title === b.title &&
    a.height === b.height &&
    a.kit === b.kit &&
    JSON.stringify(a.uses) === JSON.stringify(b.uses) &&
    JSON.stringify(a.glance) === JSON.stringify(b.glance)
  );
}

function authorship(author: PanelAuthor | null): Pick<StoredVersion, 'madeBy' | 'model' | 'memberId' | 'memberName'> {
  return { madeBy: author?.madeBy ?? 'app', model: author?.model ?? null, memberId: author?.id ?? null, memberName: author?.name ?? null };
}

function versionRow(panel: string, version: StoredVersion): typeof panelVersions.$inferInsert {
  const { files, at, ...rest } = version;
  return { panel, ...rest, manifest: files, at: new Date(at) };
}

function summary(panel: StoredPanel, version: StoredVersion): PanelSummary {
  return {
    id: panel.id,
    kind: version.kind,
    title: version.title,
    height: version.height,
    sha256: version.sha256,
    updatedAt: version.at,
    version: version.n,
    versions: panel.versions.length,
    ...(version.kit !== null ? { kit: version.kit } : {}),
    ...(panel.draft !== null ? { draft: panel.draft } : {}),
    ...(version.glance ? { glance: true as const } : {}),
    ...(panel.memory !== null ? { data: true as const } : {}),
    ...(version.uses ? { uses: version.uses } : {}),
  };
}
