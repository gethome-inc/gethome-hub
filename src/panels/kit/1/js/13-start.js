// @ts-check
/// <reference path="./types.d.ts" />
/*
 * The start: every element gets its name, the app's news comes in, and a
 * panel's own script gets `gh`.
 *
 * `gh` is the kit's half for somebody writing past its elements — the same
 * signals, in the same units, for a drawing of their own. `window.gethome` is
 * still there underneath, exactly as the app gives it.
 */

const ELEMENTS = /** @type {Record<string, any>} */ ({
  'gh-panel': GhPanel, 'gh-row': GhRow, 'gh-stack': GhStack, 'gh-grid': GhGrid, 'gh-tile': GhTile, 'gh-section': GhSection, 'gh-divider': GhDivider,
  'gh-icon': GhIcon, 'gh-portrait': GhPortrait, 'gh-text': GhText, 'gh-head': GhHead, 'gh-stat': GhStat, 'gh-v': GhV, 'gh-chip': GhChip, 'gh-list': GhList, 'gh-item': GhItem,
  'gh-meter': GhMeter, 'gh-rank': GhRank, 'gh-bar': GhBar, 'gh-steps': GhSteps, 'gh-chart': GhChart, 'gh-spark': GhSpark, 'gh-strip': GhStrip, 'gh-heat': GhHeat,
  'gh-gauge': GhGauge, 'gh-ring': GhRing, 'gh-tank': GhTank, 'gh-flow': GhFlow, 'gh-node': GhNode,
  'gh-switch': GhSwitch, 'gh-slider': GhSlider, 'gh-dial': GhDial, 'gh-stepper': GhStepper, 'gh-choice': GhChoice, 'gh-moods': GhMoods, 'gh-colors': GhColors,
  'gh-button': GhButton, 'gh-action': GhAction, 'gh-device': GhDevice,
});

/** What a script is told of a signal: its value, and everything needed to write it. */
function tell(/** @type {string} */ name, /** @type {any} */ at) {
  const reading = readSignal(name, at || {});
  const said = written(reading.signal, reading.value);
  const signal = /** @type {any} */ (reading.signal || {});
  const range = signal.range ? signal.range(reading.state || {}) : {};
  return {
    name, value: reading.value, text: inWords(reading.signal, reading.value), number: said.text, unit: said.unit, label: signal.label || name,
    online: reading.online, min: range.min ?? signal.min, max: range.max ?? signal.max, step: signal.step, words: signal.words, settable: Boolean(signal.command),
  };
}

const gh = {
  version: 1,
  get device() {
    return model.self;
  },
  get devices() {
    return [...model.devices.values()];
  },
  get scenes() {
    return model.scenes;
  },
  /** The panel's own memory, as the home keeps it; null until it has any. */
  get data() {
    return model.data;
  },
  can,
  signal: tell,
  /**
   * Runs `listener` now and whenever what it watches changes:
   * `gh.watch('temperature', t => …)`, `gh.watch(['power', 'on'], (p, on) => …)`,
   * or `gh.watch(() => …)` for anything at all.
   */
  watch(/** @type {any} */ what, /** @type {any} */ listener, /** @type {any} */ at) {
    const any = typeof what === 'function';
    const names = any ? [] : [].concat(what);
    let before = '';
    const told = {
      update() {
        if (any) return what(gh);
        const readings = names.map((name) => tell(name, at));
        const now = JSON.stringify(readings.map((reading) => [reading.value, reading.online]));
        if (now === before) return;
        before = now;
        listener(...readings);
      },
    };
    listeners.add(told);
    if (model.self || model.devices.size) queueMicrotask(() => {
      try {
        told.update();
      } catch (error) {
        report(error);
      }
    });
    return () => listeners.delete(told);
  },
  set: setSignal,
  /** A command in the hub's own words, for what no signal says. */
  send: (/** @type {number} */ endpoint, /** @type {object} */ command, /** @type {string | undefined} */ device) =>
    sendCommand(command, { device: device ? deviceFor(device) : model.self, endpoint }),
  /** `[{ t, v, low, high }]` over `1h`…`7d`, in the signal's units; empty where nothing is kept. */
  history: (/** @type {string} */ name, /** @type {string} */ range = '24h', /** @type {any} */ at) =>
    historyOf(name, range, at || {}).then((series) => (series ? series.points : [])),
  run(/** @type {string} */ name) {
    const scene = sceneFor(name);
    return scene ? runScene(scene) : Promise.resolve(false);
  },
  haptic,
  async save(/** @type {any} */ data) {
    model.data = data;
    refresh();
    if (!host || !can.memory) return false;
    try {
      await host.save(data);
      return true;
    } catch {
      return false;
    }
  },
  icon,
  roll,
  arrive,
  format: (/** @type {string} */ name, /** @type {any} */ value) => inWords(signalFor(name, null), value),
  /** A moment as the person writes the time: `gh.time(Date.now() + 38 * 60000)`. */
  time: (/** @type {number | Date} */ at) => clock.format(at),
};

if (!(/** @type {any} */ (window).gh)) {
  Object.defineProperty(window, 'gh', { value: Object.freeze(gh), writable: false, configurable: false });
  window.addEventListener('error', (event) => {
    // An element that grew while it was being measured is measured again next
    // frame; browsers say so as an error, and it is none.
    if (/ResizeObserver loop/.test(event.message || '')) return;
    if (host && can.fault) host.fault({ message: event.message || 'Something in the panel failed.', source: String(event.filename || '').split('/').pop() || '', line: event.lineno });
  });
  window.addEventListener('unhandledrejection', (event) => report(event.reason));

  if (host) {
    if (host.device) receiveDevice(host.device);
    if (host.home) receiveHome(host.home);
    if (host.data !== undefined) model.data = host.data;
    host.onState(receiveDevice);
    if (typeof host.onHome === 'function') host.onHome(receiveHome);
    if (typeof host.onData === 'function') host.onData(receiveData);
  }
  // Times go stale and windows move on by themselves, once a minute and only
  // while somebody can see them.
  setInterval(() => {
    if (!document.hidden) refresh();
  }, 60_000);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) refresh();
  });
  for (const [name, element] of Object.entries(ELEMENTS)) define(name, element);
}
