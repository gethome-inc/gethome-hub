import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { measureSpace, type SpaceMeasure } from '../photos/space.js';

/**
 * gethome studio's services on the hub's own machine, and the hub stopping them
 * before it gives anything of its own away.
 *
 * They are systemd units named `ds-<service>-<project key>`, in `ds.slice`,
 * with memory ceilings set from what was free *when they were put there*. A
 * board changes after that — the hub grows, a home pairs more devices, a
 * service writes to the card — and the hub used to be the one that paid: short
 * of memory, it stood a radio down (`radio-pressure.ts`) while the services
 * went on running, and nothing at all stopped a service filling the card the
 * hub's next update has to fit on.
 *
 * So the order is now the other way round. The services are the visitors on
 * this machine, and they go first: when the board is starved of memory
 * (`radio-pressure.ts` decides that, because it already samples it) and when
 * the card runs low (this module watches that). A radio is stood down only if
 * the board is still short once they have gone.
 *
 * **The hub records the request; it never stops a unit itself.** Stopping a
 * unit is root's, and the account this process runs as must not be able to
 * touch somebody else's. So the shape `radio.ts`, `update.ts` and
 * `wifi-networks.ts` have: one line into the hub's own data directory,
 * `gethome-studio-services.path` notices, and `deploy/studio-services.sh`
 * stops them as root — `systemctl disable --now`, so each stays stopped across
 * a reboot until somebody starts it again — and writes back which units it
 * stopped.
 *
 * **What is running is read from the cgroup tree, not asked of systemd.**
 * `/sys/fs/cgroup/ds.slice/<unit>` exists while the unit has processes, and
 * any account may read it: no process to spawn every thirty seconds on a
 * 512 MB board, and nothing that needs a privilege. A machine without that
 * tree — cgroup v1, or the Mac this is written on — reads as running nothing,
 * so the hub asks for nothing there.
 */

/** Where the request, the answer and the record live, inside the hub's data directory. */
export const STUDIO_SERVICES_DIR = 'studio-services';

/** The slice gethome studio's services on this machine run in. */
export const STUDIO_SLICE = 'ds.slice';

/**
 * The one shape gethome studio's units are named in: `ds-`, a lowercase letter
 * or digit, then up to 62 more of those or dashes. **The service's name,
 * without `.service`** — what the hub reports a stopped service as. The root
 * script checks the same pattern before it stops anything.
 */
export const STUDIO_UNIT = /^ds-[a-z0-9][a-z0-9-]{0,62}$/;

/**
 * How much of the card the hub keeps for itself: its next update.
 *
 * An update downloads a 49 MB bundle and unpacks it beside the running build
 * into about 100 MB — and the running build stays, because it is what a failed
 * health check rolls back to. So a card with less than this free is a hub that
 * can no longer be updated, and the update is the one thing that could ever
 * fix what is wrong with it.
 *
 * Decimal, as phones and Macs count storage — the photos' rule, so the number
 * an app prints is the number written here.
 */
export const CARD_MIN_FREE_BYTES = 150 * 1000 * 1000;

/** How often the card is measured. One `statfs`; nothing measurable. */
const CARD_INTERVAL_MS = 5 * 60_000;
/** The first look, a minute after start: not inside the boot rush, and not five minutes late. */
const CARD_FIRST_CHECK_MS = 60_000;
/**
 * How long the hub waits for the root script's answer. Longer than the unit's
 * own `TimeoutStartSec` (180 s), so an answer can only arrive after the hub has
 * stopped waiting across a restart — which `collect()` is for.
 */
const ANSWER_WAIT_MS = 200_000;
const ANSWER_POLL_MS = 500;
/** A question older than this with no answer is one nothing is going to answer. */
const ASKED_STALE_MS = 10 * 60_000;
/**
 * After asking because of the card and getting nothing back, how long before
 * asking again. A script that is not there would otherwise be started every
 * five minutes for as long as the card stays full.
 */
const CARD_RETRY_MS = 30 * 60_000;
/** More units than any hub has room for; a bound on what is read back. */
const MAX_UNITS = 64;

/**
 * Why the hub stopped them. **An open word on the wire**: this build writes
 * these two, and a client that meets another falls back on `detail`.
 */
export type StudioServicesStopReason = 'memory' | 'card';

/** The last time the hub stopped gethome studio's services, as `GET /hub` carries it. */
export interface StudioServicesStop {
  /** Epoch ms the services were stopped. */
  at: number;
  /** `memory` or `card` from this build; read as an open word. */
  reason: string;
  /** The hub's own clause naming what it measured, e.g. *the card had 112 MB free, …*. */
  detail: string;
  /** The services stopped, by name (`ds-<service>-<project key>`, no `.service`). */
  units: string[];
}

/** The `studioServices` block on `GET /hub` and on the `hubStatus` frame. */
export interface StudioServicesStatus {
  stopped?: StudioServicesStop;
}

/** gethome studio's units with processes in them right now, by Studio's names. */
export type ListStudioServices = () => string[];

interface Logger {
  info(obj: object, message: string): void;
  warn(obj: object, message: string): void;
}

/** What the hub asked and why, kept until the answer is written down. */
interface Asked {
  id: string;
  at: number;
  reason: StudioServicesStopReason;
  detail: string;
}

/** What the root script answered. */
interface Answer {
  id: string;
  units: string[];
  at?: number;
}

/** The record on disk carries the question's id, so one answer is never said twice. */
type Recorded = StudioServicesStop & { id: string };

const REQUEST_ID = /^[A-Za-z0-9._-]{8,64}$/;
const REASON = /^[a-z][a-z0-9-]{0,31}$/;

function dirOf(dataDir: string): string {
  return path.join(dataDir, STUDIO_SERVICES_DIR);
}

/**
 * Whether this machine can stop gethome studio's services at all.
 *
 * `install.sh` writes `enabled` in the same breath as the units — so a hub
 * installed by something older, or one whose installer could not put the root
 * script in place, says nothing about Studio's services rather than promising
 * a protection it cannot give. Never throws: `GET /hub` reads what this decides.
 */
export function studioServicesInstalled(dataDir: string): boolean {
  try {
    return existsSync(path.join(dirOf(dataDir), 'enabled'));
  } catch {
    return false;
  }
}

/**
 * gethome studio's services with processes in them right now.
 *
 * A unit's cgroup directory is there while it runs and systemd removes it when
 * it stops; `populated` says whether anything is still inside, which is the
 * difference between running and a directory systemd has not tidied yet. The
 * name and the slice must both match, so a unit somebody else called `ds-…`
 * in another slice, and anything else outside `ds.slice`, are not counted.
 * Never throws.
 */
export function listRunningStudioServices(cgroupRoot = '/sys/fs/cgroup'): string[] {
  const slice = path.join(cgroupRoot, STUDIO_SLICE);
  let entries: string[];
  try {
    entries = readdirSync(slice);
  } catch {
    return [];
  }
  const running: string[] = [];
  for (const entry of entries) {
    if (!entry.endsWith('.service')) continue;
    const name = entry.slice(0, -'.service'.length);
    if (!STUDIO_UNIT.test(name)) continue;
    let events: string;
    try {
      events = readFileSync(path.join(slice, entry, 'cgroup.events'), 'utf8');
    } catch {
      continue;
    }
    if (/^populated 1$/m.test(events)) running.push(name);
  }
  return running.sort();
}

/** The clause for a card that is too full: what was measured, and against what. */
export function cardDetail(freeBytes: number): string {
  const mb = (bytes: number) => Math.floor(bytes / 1_000_000);
  return `the card had ${mb(freeBytes)} MB free, less than the ${mb(CARD_MIN_FREE_BYTES)} MB the hub needs to update itself`;
}

/**
 * The activity row's sentence. Whole, because `message` is what every app
 * shows — and all an app older than this kind has to show.
 */
export function studioServicesStoppedMessage(reason: StudioServicesStopReason): string {
  const why = reason === 'card' ? 'its card was nearly full' : 'this board was running short of memory';
  return `The hub stopped gethome studio's services to keep itself running: ${why}.`;
}

/** Service names from a list somebody else wrote: each checked, once, and bounded. */
function cleanUnits(values: readonly unknown[]): string[] {
  const units: string[] = [];
  for (const value of values) {
    if (typeof value !== 'string' || !STUDIO_UNIT.test(value) || units.includes(value)) continue;
    units.push(value);
    if (units.length >= MAX_UNITS) break;
  }
  return units;
}

/** Written beside its name and renamed into place, so a reader never meets half of it. */
function writeJson(file: string, value: unknown): void {
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value)}\n`, { mode: 0o644 });
  renameSync(tmp, file);
}

function readJson(file: string): Record<string, unknown> | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
  return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : undefined;
}

/**
 * The last time the hub stopped them, or nothing if it never has.
 *
 * Damaged reads as absent, like the radio's stand-down record: a sentence
 * about something the hub cannot vouch for is worse than none. The reason is
 * read as an open word, so a record a newer build wrote survives a rollback to
 * this one and is still shown.
 */
export function readStudioServicesStop(dataDir: string): Recorded | undefined {
  const record = readJson(path.join(dirOf(dataDir), 'stopped.json'));
  if (record === undefined) return undefined;
  const { id, at, reason, detail, units } = record;
  if (typeof id !== 'string' || !REQUEST_ID.test(id)) return undefined;
  if (typeof at !== 'number' || !Number.isFinite(at) || at <= 0) return undefined;
  if (typeof reason !== 'string' || !REASON.test(reason)) return undefined;
  if (typeof detail !== 'string' || detail.length === 0 || detail.length > 500) return undefined;
  if (!Array.isArray(units)) return undefined;
  const clean = cleanUnits(units);
  if (clean.length === 0) return undefined;
  return { id, at, reason, detail, units: clean };
}

function readAsked(dataDir: string): Asked | undefined {
  const record = readJson(path.join(dirOf(dataDir), 'asked.json'));
  if (record === undefined) return undefined;
  const { id, at, reason, detail } = record;
  if (typeof id !== 'string' || !REQUEST_ID.test(id)) return undefined;
  if (typeof at !== 'number' || !Number.isFinite(at)) return undefined;
  if (reason !== 'memory' && reason !== 'card') return undefined;
  if (typeof detail !== 'string' || detail.length === 0) return undefined;
  return { id, at, reason, detail };
}

/**
 * The root script's answer: the request's id, one `unit=` line per unit it
 * stopped, and when. Read as the hub reads every file a root script writes —
 * each value checked, and nothing it does not know taken on trust.
 */
function readAnswer(dataDir: string): Answer | undefined {
  let raw: string;
  try {
    raw = readFileSync(path.join(dirOf(dataDir), 'result'), 'utf8');
  } catch {
    return undefined;
  }
  let id: string | undefined;
  let at: number | undefined;
  const units: string[] = [];
  for (const line of raw.split('\n')) {
    if (line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq);
    const value = line.slice(eq + 1).trim();
    if (key === 'id' && id === undefined) id = value;
    else if (key === 'unit') units.push(value);
    else if (key === 'at' && at === undefined) {
      const parsed = Date.parse(value);
      if (Number.isFinite(parsed) && parsed > 0) at = parsed;
    }
  }
  if (id === undefined || !REQUEST_ID.test(id)) return undefined;
  return { id, units: cleanUnits(units), ...(at !== undefined ? { at } : {}) };
}

function forgetAsked(dataDir: string): void {
  try {
    rmSync(path.join(dirOf(dataDir), 'asked.json'), { force: true });
  } catch {
    // Harmless: the record carries the id, so an answer already said is never said again.
  }
}

export interface StudioServicesDeps {
  dataDir: string;
  log: Logger;
  /**
   * Say so: the activity row, then the `hubStatus` frame. Called once per time
   * the hub actually stopped something, after the record is on disk, so an app
   * the frame sends to `GET /hub` reads what the frame was about.
   */
  onStopped?: (stop: StudioServicesStop & { reason: StudioServicesStopReason }) => Promise<void> | void;
  /** Whether the root script is installed. Read from `enabled` once when absent. */
  available?: boolean;
  list?: ListStudioServices;
  measure?: SpaceMeasure;
  /** The clock records are dated by. Injectable, like the radio watch's boot id. */
  now?: () => number;
  answerWaitMs?: number;
  pollMs?: number;
  cardIntervalMs?: number;
  cardFirstCheckMs?: number;
}

/**
 * The hub's half: what is running, asking for it to be stopped, writing down
 * what was, and watching the card.
 *
 * Memory is watched by `radio-pressure.ts`, which already samples it every
 * thirty seconds and is where the decision to give up a radio lives — so the
 * "services first" rule sits beside the thing it goes before, and this module
 * is only asked.
 */
export class StudioServices {
  /** Whether this machine can stop them. Read once: the installer writes it and then restarts the hub. */
  readonly available: boolean;
  private last: Recorded | undefined;
  private inFlight: Promise<string[]> | undefined;
  private checking = false;
  private cardQuietUntil = 0;
  private timer: NodeJS.Timeout | undefined;
  private firstTimer: NodeJS.Timeout | undefined;
  private readonly list: ListStudioServices;
  private readonly measure: SpaceMeasure;
  private readonly now: () => number;

  constructor(private readonly deps: StudioServicesDeps) {
    this.available = deps.available ?? studioServicesInstalled(deps.dataDir);
    this.last = readStudioServicesStop(deps.dataDir);
    this.list = deps.list ?? (() => listRunningStudioServices());
    this.measure = deps.measure ?? measureSpace;
    this.now = deps.now ?? Date.now;
  }

  /**
   * The `studioServices` block, or nothing on a machine that cannot stop them.
   *
   * **Presence is the capability**: an app that finds the block knows this hub
   * stops Studio's services before its own radios and when its card runs low,
   * and `stopped` is the last time it did — kept until the next time, so a
   * client can say why a service is not running. From memory, never the disk:
   * `GET /hub` is the health check every app polls.
   */
  describe(): StudioServicesStatus | undefined {
    if (!this.available) return undefined;
    const last = this.last;
    if (last === undefined) return {};
    return { stopped: { at: last.at, reason: last.reason, detail: last.detail, units: [...last.units] } };
  }

  /** Studio's services running on this machine — none where the hub could not stop them anyway. */
  running(): string[] {
    if (!this.available) return [];
    try {
      return this.list();
    } catch {
      return [];
    }
  }

  /**
   * Ask for every running service of Studio's to be stopped, and wait for the
   * answer. Resolves with the units that were stopped — empty when there were
   * none, or nothing answered in time — and never rejects.
   *
   * One at a time: a second caller while a request is out gets the first
   * one's answer rather than a second request, and the reason written down is
   * the one that asked first.
   */
  stopServices(reason: StudioServicesStopReason, detail: string): Promise<string[]> {
    if (!this.available) return Promise.resolve([]);
    if (this.inFlight !== undefined) return this.inFlight;
    const run = this.ask(reason, detail)
      .catch((error: unknown) => {
        this.deps.log.warn({ err: error }, "Asking for gethome studio's services to be stopped failed");
        return [] as string[];
      })
      .finally(() => {
        this.inFlight = undefined;
      });
    this.inFlight = run;
    return run;
  }

  private async ask(reason: StudioServicesStopReason, detail: string): Promise<string[]> {
    // An answer from before — one that arrived while the hub was restarting —
    // is written down under the reason it was asked for, before a new question
    // replaces it.
    await this.collect();
    const asked: Asked = { id: randomUUID(), at: this.now(), reason, detail };
    const dir = dirOf(this.deps.dataDir);
    try {
      mkdirSync(dir, { recursive: true });
      // The reason first, then the request: the request is what wakes the root
      // script, and an answer that arrives with no reason on disk is one the
      // hub could not say anything true about.
      writeJson(path.join(dir, 'asked.json'), asked);
      // In place, as one write, for the reason `radio.ts` gives: a plain write
      // is what `PathModified` is guaranteed to notice.
      writeFileSync(path.join(dir, 'request'), `id=${asked.id}\n`, { mode: 0o600 });
    } catch (error) {
      this.deps.log.warn({ err: error }, "Could not ask for gethome studio's services to be stopped");
      return [];
    }
    this.deps.log.info({ reason, detail, running: this.running() }, "Asking for gethome studio's services to be stopped");
    const pollMs = this.deps.pollMs ?? ANSWER_POLL_MS;
    const deadline = Date.now() + (this.deps.answerWaitMs ?? ANSWER_WAIT_MS);
    for (;;) {
      if (readAnswer(this.deps.dataDir)?.id === asked.id) return this.collect();
      const left = deadline - Date.now();
      if (left <= 0) break;
      await new Promise((resolve) => setTimeout(resolve, Math.min(pollMs, left)));
    }
    this.deps.log.warn({ reason }, "Nothing answered the request to stop gethome studio's services");
    return [];
  }

  /**
   * Write down an answer the hub has not written down yet, and say it.
   *
   * Called when an answer arrives, and again at start and on every look at the
   * card — because the hub can be restarted while the root script is still
   * stopping things (a radio stood down for an out-of-memory kill restarts it
   * at once), and services stopped with nothing said about them are the one
   * outcome this exists to prevent. Resolves with the units the answer named.
   *
   * Everything up to the announcement happens without an `await`, so two looks
   * at once cannot both find the same answer unwritten.
   */
  async collect(): Promise<string[]> {
    const dataDir = this.deps.dataDir;
    const asked = readAsked(dataDir);
    if (asked === undefined) return [];
    const answer = readAnswer(dataDir);
    if (answer?.id !== asked.id) {
      const age = this.now() - asked.at;
      if (age > ASKED_STALE_MS || age < -ASKED_STALE_MS) forgetAsked(dataDir);
      return [];
    }
    if (this.last?.id === asked.id) {
      forgetAsked(dataDir);
      return [...answer.units];
    }
    if (answer.units.length === 0) {
      // Nothing was running by the time root looked: nothing stopped, nothing to say.
      forgetAsked(dataDir);
      return [];
    }
    const record: Recorded = {
      id: asked.id,
      at: answer.at ?? this.now(),
      reason: asked.reason,
      detail: asked.detail,
      units: answer.units,
    };
    try {
      writeJson(path.join(dirOf(dataDir), 'stopped.json'), record);
    } catch (error) {
      // Still said, from memory: an activity row and a frame are worth more
      // than a record that would also have survived a restart.
      this.deps.log.warn({ err: error }, "Could not write down that gethome studio's services were stopped");
    }
    this.last = record;
    forgetAsked(dataDir);
    this.deps.log.warn(
      { reason: record.reason, detail: record.detail, units: record.units },
      "Stopped gethome studio's services to keep the hub running",
    );
    try {
      await this.deps.onStopped?.({
        at: record.at,
        reason: asked.reason,
        detail: record.detail,
        units: [...record.units],
      });
    } catch {
      // Saying so matters; it is not a reason to report the services as running.
    }
    return [...answer.units];
  }

  /**
   * One look at the card, exposed so a test can drive it without a clock.
   *
   * Measured as the hub's own account sees it — `bavail`, the blocks this
   * account may still write, which is what `photos/space.ts` measures too — so
   * ext4's reserve for root is never counted as room the update could use.
   */
  async checkCard(): Promise<void> {
    if (!this.available || this.checking) return;
    this.checking = true;
    try {
      if (this.inFlight === undefined) await this.collect();
      const space = await this.measure(this.deps.dataDir);
      // A filesystem that will not answer is an unknown, and an unknown stops nothing.
      if (space === null || space.freeBytes >= CARD_MIN_FREE_BYTES) return;
      if (this.now() < this.cardQuietUntil) return;
      // Stopping them frees nothing already written; it stops the card filling
      // further, which is the part the hub can still protect. A full card with
      // nothing of Studio's running is somebody else's to look at.
      if (this.running().length === 0) return;
      const stopped = await this.stopServices('card', cardDetail(space.freeBytes));
      if (stopped.length === 0) this.cardQuietUntil = this.now() + CARD_RETRY_MS;
    } catch (error) {
      this.deps.log.warn({ err: error }, 'Could not look at how full the card is');
    } finally {
      this.checking = false;
    }
  }

  /** Start watching the card, and write down any answer that arrived while the hub was away. */
  start(): void {
    if (!this.available || this.timer !== undefined) return;
    void this.collect().catch(() => undefined);
    this.firstTimer = setTimeout(() => void this.checkCard(), this.deps.cardFirstCheckMs ?? CARD_FIRST_CHECK_MS);
    this.timer = setInterval(() => void this.checkCard(), this.deps.cardIntervalMs ?? CARD_INTERVAL_MS);
    // Never a reason to hold the process open.
    this.firstTimer.unref();
    this.timer.unref();
  }

  close(): void {
    if (this.firstTimer !== undefined) clearTimeout(this.firstTimer);
    if (this.timer !== undefined) clearInterval(this.timer);
    this.firstTimer = undefined;
    this.timer = undefined;
  }
}
