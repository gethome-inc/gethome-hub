// @ts-check
/// <reference path="./types.d.ts" />
/*
 * What the panel knows of the home, and who is told when it changes.
 *
 * One device for a panel on a device's page; the handful it was made for when
 * it stands on the home's dashboard or in a chat. Everything draws from here
 * and nothing keeps a copy, so a lamp switched at the wall moves every element
 * that says anything about it in one pass.
 */

const model = {
  /** The panel's own device, where it has one. */
  self: /** @type {PanelDevice | null} */ (null),
  /** Every device it may see, by id. */
  devices: /** @type {Map<string, PanelDevice>} */ (new Map()),
  scenes: /** @type {PanelScene[]} */ ([]),
  /** The panel's own memory, where the app keeps one. */
  data: /** @type {any} */ (null),
};

/** Elements on the page and a script's own listeners, told together. */
const listeners = /** @type {Set<{ update(): void }>} */ (new Set());

let refreshing = false;
/**
 * Tells everybody, once however many things changed in this turn. A microtask
 * and not a frame: a page behind another gets no frames, and what it shows when
 * it comes back should already be right.
 */
function refresh() {
  if (refreshing) return;
  refreshing = true;
  queueMicrotask(() => {
    refreshing = false;
    for (const listener of [...listeners]) {
      try {
        listener.update();
      } catch (error) {
        report(error);
      }
    }
  });
}

/** Tells the app a panel's script failed, so whoever made it can be told why. */
function report(/** @type {any} */ error) {
  const message = error && error.message ? String(error.message) : String(error);
  if (host && can.fault) {
    try {
      host.fault({ message });
    } catch {
      // Nothing more can be done about a fault that cannot be reported.
    }
  }
  if (window.console) console.error('[gethome kit]', error);
}

function receiveDevice(/** @type {PanelDevice | null} */ device) {
  model.self = device;
  if (device && device.id) model.devices.set(device.id, device);
  refresh();
}

function receiveHome(/** @type {PanelHome | null | undefined} */ home) {
  if (!home) return;
  model.devices = new Map((home.devices || []).filter((device) => device.id).map((device) => [String(device.id), device]));
  if (model.self && model.self.id) model.self = model.devices.get(model.self.id) || model.self;
  model.scenes = home.scenes || [];
  refresh();
}

function receiveData(/** @type {any} */ data) {
  model.data = data;
  refresh();
}

/** The device an element speaks of: the one it names, one around it does, or the panel's own. */
function deviceFor(/** @type {string | null | undefined} */ id) {
  if (id) return model.devices.get(id) || (model.self && model.self.id === id ? model.self : null);
  return model.self || (model.devices.size === 1 ? [...model.devices.values()][0] : null) || null;
}

/** A signal by name, for one endpoint's state: the schema's, or the device's own field. */
function signalFor(/** @type {string} */ name, /** @type {any} */ state) {
  if (name.startsWith('custom.')) return customSignal(name.slice(7), state);
  return Object.prototype.hasOwnProperty.call(SIGNALS, name) ? SIGNALS[name] : null;
}

/**
 * @typedef {object} Reading
 * @property {Signal | null} signal
 * @property {any} value undefined until the device has said one
 * @property {any} state
 * @property {PanelDevice | null} device
 * @property {number} endpoint
 * @property {boolean} online
 */

/**
 * What a signal says right now. A device with several endpoints is asked in
 * order for the first that knows this one, so a two-gang switch needs
 * `endpoint` only to speak of its second gang.
 * @param {string} name
 * @param {{ device?: string | null, endpoint?: number | string | null }} [at]
 * @returns {Reading}
 */
function readSignal(name, at = {}) {
  const device = deviceFor(at.device);
  const none = { signal: signalFor(name, null), value: undefined, state: null, device, endpoint: 1, online: false };
  if (!device) return none;
  const wanted = at.endpoint === undefined || at.endpoint === null || at.endpoint === '' ? null : Number(at.endpoint);
  let first = null;
  for (const endpoint of device.endpoints || []) {
    if (wanted !== null && endpoint.endpointId !== wanted) continue;
    const state = endpoint.state || {};
    const signal = signalFor(name, state);
    if (!signal) continue;
    const reading = {
      signal, state, device, endpoint: endpoint.endpointId,
      value: signal.read(state),
      online: device.online !== false && endpoint.online !== false,
    };
    if (reading.value !== undefined) return reading;
    first = first || reading;
  }
  return first || none;
}

/**
 * Asks a device for a value of a signal: `gh.set('level', 40)`. Resolves to
 * whether the app took it — what the device then does arrives as its state.
 * @param {string} name
 * @param {any} value
 * @param {{ device?: string | null, endpoint?: number | string | null }} [at]
 */
async function setSignal(name, value, at = {}) {
  const reading = readSignal(name, at);
  const command = reading.signal && reading.signal.command ? reading.signal.command(value, reading.state || {}) : null;
  if (!command) return false;
  return sendCommand(command, { device: reading.device, endpoint: reading.endpoint });
}

/**
 * @param {object} command
 * @param {{ device?: PanelDevice | null, endpoint?: number }} at
 */
async function sendCommand(command, at) {
  if (!host || !can.send) return false;
  const device = at.device === undefined ? deviceFor(null) : at.device;
  const endpoint = at.endpoint ?? (device && device.endpoints[0] ? device.endpoints[0].endpointId : 1);
  try {
    // A device of its own goes unnamed, which is what the first apps take.
    if (device && device.id && device !== model.self) await host.send(endpoint, command, device.id);
    else await host.send(endpoint, command);
    return true;
  } catch {
    // The app said no: too many at once, or a command it lets no panel send.
    // The device's own state is what shows, so there is nothing to undo.
    return false;
  }
}

/** One of the home's scenes, by id or by name. */
function sceneFor(/** @type {string | null} */ wanted) {
  if (!wanted) return null;
  return model.scenes.find((scene) => scene.id === wanted) || model.scenes.find((scene) => scene.name.toLowerCase() === wanted.toLowerCase()) || null;
}

// ── What it did ──────────────────────────────────────────────────────────────

const HOUR = 3_600_000;
const RANGES = /** @type {Record<string, number>} */ ({ '1h': HOUR, '3h': 3 * HOUR, '6h': 6 * HOUR, '12h': 12 * HOUR, '24h': 24 * HOUR, '3d': 72 * HOUR, '7d': 168 * HOUR });
/** How many readings a stretch is asked for in: as many as can be told apart, a quarter of an hour to a day's, an hour to a week's. */
const POINTS = /** @type {Record<string, number>} */ ({ '1h': 12, '3h': 36, '6h': 72, '12h': 72, '24h': 96, '3d': 144, '7d': 168 });

/** Answers kept a minute, so five elements asking one thing are one question. */
const asked = /** @type {Map<string, { at: number, answer: Promise<Series | null> }>} */ (new Map());

/**
 * @typedef {object} Point
 * @property {number} t When, in milliseconds.
 * @property {number} v The mean over the stretch.
 * @property {number} low
 * @property {number} high
 *
 * @typedef {object} Series
 * @property {number} start
 * @property {number} end
 * @property {number} gap How long a silence is before it is a hole.
 * @property {Point[]} points
 * @property {Point | null} before The reading just before the window, to draw the line in from.
 */

/**
 * What a signal did over a stretch of time — the hub's recorded readings, in
 * the units the signal is read in. `null` where the app or the hub keeps none.
 * @param {string} name
 * @param {string} range `1h`, `6h`, `24h`, `7d`
 * @param {{ device?: string | null, endpoint?: number | string | null }} [at]
 * @returns {Promise<Series | null>}
 */
function historyOf(name, range, at = {}) {
  const reading = readSignal(name, at);
  const signal = reading.signal;
  const length = RANGES[range];
  if (!host || !can.history || !signal || !signal.history || !length || !reading.device) return Promise.resolve(null);
  const key = [reading.device.id || '', reading.endpoint, signal.history, range].join(' ');
  const known = asked.get(key);
  if (known && Date.now() - known.at < 60_000) return known.answer;
  const to = Date.now();
  const query = {
    ...(reading.device.id && reading.device !== model.self ? { device: reading.device.id } : {}),
    endpoint: reading.endpoint, series: [signal.history], from: to - length, to, points: POINTS[range] || 160,
  };
  const scale = signal.scale || 1;
  const answer = host.history(query).then((/** @type {HistoryAnswer} */ history) => {
    const series = history && (history.series || []).find((entry) => entry.kind === signal.history);
    if (!series) return null;
    const points = series.points.map(([offset, low, high, mean]) => ({
      t: history.start + offset * history.bucketMs, v: mean / scale, low: low / scale, high: high / scale,
    }));
    const lead = series.leading;
    return {
      start: history.start, end: history.end, gap: (series.gapBuckets || 6) * history.bucketMs, points,
      before: lead ? { t: lead.at, v: lead.avg / scale, low: lead.min / scale, high: lead.max / scale } : null,
    };
  }).catch(() => {
    asked.delete(key);
    return null;
  });
  asked.set(key, { at: Date.now(), answer });
  return answer;
}
