// @ts-check
/// <reference path="./types.d.ts" />
/*
 * Signals: what a device says and takes, by a name a person would use.
 *
 * On the wire a temperature is hundredths of a degree, a lamp's brightness runs
 * from 1 to 254, a blind at 10000 is shut and a plug counts in milliwatts. Those
 * are the hub's units and they are exact; they are also the first thing anybody
 * writing a panel gets wrong. So a panel names a **signal** — `temperature`,
 * `level`, `position`, `power` — and reads it in degrees, per cent and watts,
 * and an element that sets one sends the command the hub wants. Nothing in a
 * panel needs to know the wire, and `gh.signal()` gives a panel's own script the
 * same numbers.
 *
 * `catalog.json` says the same list in words for whoever writes panels, and a
 * test holds the two together.
 */

/**
 * @typedef {object} Signal
 * @property {'number' | 'boolean' | 'word' | 'color'} type
 * @property {string} [unit]
 * @property {'degree' | 'percent'} [tight] The unit stands against the number.
 * @property {number} [digits] Decimals when written.
 * @property {number} [min]
 * @property {number} [max]
 * @property {number} [step]
 * @property {string} label
 * @property {string} icon
 * @property {string} [tone] The hue its charts and marks take.
 * @property {(state: any) => any} read
 * @property {(state: any) => {min?: number, max?: number, step?: number}} [range]
 * @property {(value: any, state: any) => object | null} [command]
 * @property {Record<string, string>} [words] What each value is called.
 * @property {string} [history] The hub's name for its recorded series.
 * @property {number} [scale] What a recorded number is divided by.
 * @property {number} [span] The least an axis spans, so a still room looks still.
 * @property {string[]} [good] For a boolean: which word is the one to notice.
 */

const clamp = (/** @type {number} */ value, /** @type {number} */ low, /** @type {number} */ high) =>
  Math.min(Math.max(value, low), high);

/** A number, or nothing: a device can report anything at all. */
const finite = (/** @type {any} */ value) => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);
const over = (/** @type {any} */ value, /** @type {number} */ by) => {
  const number = finite(value);
  return number === undefined ? undefined : number / by;
};

/** @type {Record<string, Signal>} */
const SIGNALS = {
  on: {
    type: 'boolean', label: 'Power', icon: 'power',
    words: { true: 'On', false: 'Off' },
    read: (s) => (typeof s.onOff === 'boolean' ? s.onOff : undefined),
    command: (value) => ({ type: 'power', on: Boolean(value) }),
  },
  level: {
    type: 'number', unit: '%', tight: 'percent', digits: 0, min: 1, max: 100, step: 1, label: 'Brightness', icon: 'sun-dim', tone: 'warm',
    read: (s) => {
      const level = s.level;
      if (!level || finite(level.current) === undefined) return undefined;
      const low = finite(level.min) ?? 1, high = finite(level.max) ?? 254;
      return high > low ? clamp(Math.round(((level.current - low) / (high - low)) * 100), 1, 100) : undefined;
    },
    command: (value, s) => {
      const low = finite(s.level && s.level.min) ?? 1, high = finite(s.level && s.level.max) ?? 254;
      return { type: 'setLevel', level: clamp(Math.round(low + (clamp(value, 0, 100) / 100) * (high - low)), 1, 254) };
    },
  },
  warmth: {
    type: 'number', unit: 'K', digits: 0, min: 2000, max: 6500, step: 100, label: 'Warmth', icon: 'thermometer-sun', tone: 'warm',
    read: (s) => {
      const mireds = finite(s.colorTemperature && s.colorTemperature.mireds);
      return mireds ? Math.round(1e6 / mireds / 50) * 50 : undefined;
    },
    range: (s) => {
      const temperature = s.colorTemperature || {};
      const cold = finite(temperature.minMireds) || 153, warm = finite(temperature.maxMireds) || 500;
      return { min: Math.ceil(1e6 / warm / 100) * 100, max: Math.floor(1e6 / cold / 100) * 100 };
    },
    command: (value) => ({ type: 'setColorTemperature', mireds: Math.round(1e6 / clamp(value, 1000, 20000)) }),
  },
  color: {
    type: 'color', label: 'Color', icon: 'palette',
    read: (s) => (s.colorHS && s.colorHS.colorModeIsHueSaturation !== false ? hueToHex(s.colorHS.hue, s.colorHS.saturation) : undefined),
    command: (value) => {
      const color = hexToHue(String(value));
      return color ? { type: 'setHueSaturation', hue: color.hue, saturation: color.saturation } : null;
    },
  },
  temperature: {
    type: 'number', unit: '°', tight: 'degree', digits: 1, label: 'Temperature', icon: 'thermometer', tone: 'warm',
    read: (s) => over(s.sensors && s.sensors.temperatureCenti, 100) ?? over(s.thermostat && s.thermostat.localTemperatureCenti, 100),
    history: 'temperature', scale: 100, span: 2,
  },
  target: {
    type: 'number', unit: '°', tight: 'degree', digits: 1, min: 7, max: 30, step: 0.5, label: 'Target', icon: 'target', tone: 'warm',
    read: (s) => {
      const thermostat = s.thermostat;
      if (!thermostat) return undefined;
      return over(thermostat.systemMode === 3 ? thermostat.occupiedCoolingSetpointCenti : thermostat.occupiedHeatingSetpointCenti, 100);
    },
    range: (s) => {
      const t = s.thermostat || {};
      const cooling = t.systemMode === 3;
      return {
        min: over(cooling ? t.coolSetpointMinCenti : t.heatSetpointMinCenti, 100) ?? 7,
        max: over(cooling ? t.coolSetpointMaxCenti : t.heatSetpointMaxCenti, 100) ?? 30,
      };
    },
    command: (value, s) => ({
      type: s.thermostat && s.thermostat.systemMode === 3 ? 'setCoolingSetpoint' : 'setHeatingSetpoint',
      centi: Math.round(value * 100),
    }),
  },
  climate: {
    type: 'word', label: 'Mode', icon: 'air-vent',
    words: { 0: 'Off', 1: 'Auto', 3: 'Cool', 4: 'Heat' },
    read: (s) => finite(s.thermostat && s.thermostat.systemMode),
    command: (value) => ({ type: 'setSystemMode', mode: Number(value) }),
  },
  humidity: {
    type: 'number', unit: '%', tight: 'percent', digits: 0, min: 0, max: 100, label: 'Humidity', icon: 'droplet', tone: 'sky',
    read: (s) => over(s.sensors && s.sensors.humidityCenti, 100),
    history: 'humidity', scale: 100, span: 10,
  },
  light: {
    type: 'number', unit: 'lx', digits: 0, label: 'Light', icon: 'sun', tone: 'sun',
    read: (s) => finite(s.sensors && s.sensors.illuminanceLux),
    history: 'illuminance', scale: 1, span: 50,
  },
  pressure: {
    type: 'number', unit: 'hPa', digits: 0, label: 'Pressure', icon: 'gauge', tone: 'slate',
    read: (s) => finite(s.sensors && s.sensors.pressureHPa),
    history: 'pressure', scale: 10, span: 6,
  },
  flow: {
    type: 'number', unit: 'm³/h', digits: 1, label: 'Flow', icon: 'waves', tone: 'sky',
    read: (s) => finite(s.sensors && s.sensors.flowCubicMetersPerHour),
    history: 'flow', scale: 1000, span: 0.5,
  },
  motion: {
    type: 'boolean', label: 'Motion', icon: 'person-standing',
    words: { true: 'Motion', false: 'Clear' },
    read: (s) => (s.sensors && typeof s.sensors.occupied === 'boolean' ? s.sensors.occupied : undefined),
  },
  open: {
    type: 'boolean', label: 'Door', icon: 'door-open',
    words: { true: 'Open', false: 'Closed' },
    read: (s) => (s.sensors && typeof s.sensors.contactClosed === 'boolean' ? !s.sensors.contactClosed : undefined),
  },
  air: {
    type: 'word', label: 'Air quality', icon: 'wind',
    words: { 0: 'Unknown', 1: 'Good', 2: 'Fair', 3: 'Moderate', 4: 'Poor', 5: 'Very poor', 6: 'Extremely poor' },
    read: (s) => finite(s.sensors && s.sensors.airQuality),
  },
  pm25: {
    type: 'number', unit: 'µg/m³', digits: 0, label: 'PM2.5', icon: 'cloud-fog', tone: 'slate',
    read: (s) => finite(s.sensors && s.sensors.pm25),
    history: 'pm25', scale: 10, span: 10,
  },
  co2: {
    type: 'number', unit: 'ppm', digits: 0, label: 'CO₂', icon: 'cloud', tone: 'fresh',
    read: (s) => finite(s.sensors && s.sensors.co2ppm),
    history: 'co2', scale: 1, span: 200,
  },
  smoke: {
    type: 'word', label: 'Smoke', icon: 'alarm-smoke',
    words: { 0: 'Clear', 1: 'Warning', 2: 'Alarm' },
    read: (s) => finite(s.sensors && s.sensors.smokeAlarm),
  },
  co: {
    type: 'word', label: 'Carbon monoxide', icon: 'alarm-smoke',
    words: { 0: 'Clear', 1: 'Warning', 2: 'Alarm' },
    read: (s) => finite(s.sensors && s.sensors.coAlarm),
  },
  battery: {
    type: 'number', unit: '%', tight: 'percent', digits: 0, min: 0, max: 100, label: 'Battery', icon: 'battery', tone: 'good',
    read: (s) => finite(s.battery && s.battery.percent),
    history: 'battery', scale: 1, span: 10,
  },
  power: {
    type: 'number', unit: 'W', digits: 0, label: 'Power', icon: 'zap', tone: 'sun',
    read: (s) => over(s.power && s.power.activeMilliwatts, 1000),
    history: 'power', scale: 1000, span: 10,
  },
  energy: {
    type: 'number', unit: 'kWh', digits: 1, label: 'Energy', icon: 'plug', tone: 'sun',
    read: (s) => over(s.power && s.power.importedEnergyMilliwattHours, 1e6),
  },
  position: {
    type: 'number', unit: '%', tight: 'percent', digits: 0, min: 0, max: 100, step: 1, label: 'Open', icon: 'blinds', tone: 'clay',
    // The hub counts how far a blind has come *down*; a person asks how open it is.
    read: (s) => {
      const lift = over(s.covering && s.covering.currentPositionLiftPercent100ths, 100);
      return lift === undefined ? undefined : Math.round(100 - lift);
    },
    command: (value) => ({ type: 'setCoveringPercent', percent100ths: Math.round((100 - clamp(value, 0, 100)) * 100) }),
  },
  moving: {
    type: 'boolean', label: 'Moving', icon: 'move-vertical',
    words: { true: 'Moving', false: 'Still' },
    read: (s) => (s.covering ? Boolean(s.covering.isMoving) : undefined),
  },
  fan: {
    type: 'number', unit: '%', tight: 'percent', digits: 0, min: 0, max: 100, step: 1, label: 'Fan', icon: 'fan', tone: 'fresh',
    read: (s) => (s.fan ? finite(s.fan.percentSetting) ?? finite(s.fan.percentCurrent) : undefined),
    command: (value) => ({ type: 'setFanPercent', percent: Math.round(clamp(value, 0, 100)) }),
  },
  fanMode: {
    type: 'word', label: 'Fan', icon: 'fan',
    words: { 0: 'Off', 1: 'Low', 2: 'Medium', 3: 'High', 4: 'On', 5: 'Auto' },
    read: (s) => finite(s.fan && s.fan.mode),
    command: (value) => ({ type: 'setFanMode', mode: Number(value) }),
  },
  // Read and never set: no app lets a panel open a lock.
  locked: {
    type: 'boolean', label: 'Lock', icon: 'lock',
    words: { true: 'Locked', false: 'Unlocked' },
    read: (s) => (s.lock === 1 ? true : s.lock === 2 || s.lock === 0 ? false : undefined),
  },
  playing: {
    type: 'boolean', label: 'Playback', icon: 'play',
    words: { true: 'Playing', false: 'Paused' },
    read: (s) => (typeof s.playbackPlaying === 'boolean' ? s.playbackPlaying : undefined),
    command: (value) => ({ type: 'playPause', play: Boolean(value) }),
  },
  mode: {
    type: 'word', label: 'Mode', icon: 'settings-2',
    read: (s) => finite(s.currentMode),
    command: (value) => ({ type: 'setMode', mode: Number(value) }),
  },
};

/**
 * A device's own field — a setting or a reading the schema has no word for —
 * as a signal: `custom.water_level`. Its name, unit and range are the ones the
 * device declared.
 * @param {string} id
 * @param {any} state
 * @returns {Signal | null}
 */
function customSignal(id, state) {
  const custom = state && state.custom;
  const field = custom && (custom.fields || []).find((/** @type {any} */ entry) => entry.id === id);
  if (!field && !(custom && custom.values && id in custom.values)) return null;
  const value = custom.values ? custom.values[id] : undefined;
  const options = field && field.options;
  const type = options ? 'word' : typeof value === 'boolean' || (field && field.control === 'toggle') ? 'boolean' : typeof value === 'string' ? 'word' : 'number';
  const step = field && finite(field.step);
  const unit = field && field.unit ? field.unit : '';
  return {
    type,
    unit: unit === '°C' ? '°' : unit,
    ...(unit === '%' ? { tight: /** @type {const} */ ('percent') } : unit === '°C' || unit === '°' ? { tight: /** @type {const} */ ('degree') } : {}),
    ...(step !== undefined ? { step, digits: decimalsOf(step) } : {}),
    ...(field && finite(field.min) !== undefined ? { min: field.min } : {}),
    ...(field && finite(field.max) !== undefined ? { max: field.max } : {}),
    label: field ? field.label : id,
    icon: 'settings-2',
    ...(options ? { words: Object.fromEntries(options.map((/** @type {any} */ option) => [String(option.value), option.label])) } : type === 'boolean' ? { words: { true: 'On', false: 'Off' } } : {}),
    read: () => (typeof value === 'number' && !Number.isFinite(value) ? undefined : value),
    ...(field && field.settable
      ? {
          command: (/** @type {any} */ next) => {
            const option = options && options.find((/** @type {any} */ entry) => String(entry.value) === String(next));
            return { type: 'setCustomField', fieldId: id, value: option ? option.value : next };
          },
        }
      : {}),
  };
}

/** How many decimals a step needs: 0.5 is one, 0.25 is two. */
function decimalsOf(/** @type {number | string} */ step) {
  const text = String(step);
  const dot = text.indexOf('.');
  return dot < 0 ? 0 : Math.min(text.length - dot - 1, 3);
}

/** The hub's 0…254 hue and saturation as a colour to draw. */
function hueToHex(/** @type {number} */ hue, /** @type {number} */ saturation) {
  if (finite(hue) === undefined || finite(saturation) === undefined) return undefined;
  const h = (hue / 254) * 360, s = saturation / 254;
  const channel = (/** @type {number} */ n) => {
    const k = (n + h / 60) % 6;
    return Math.round((1 - s * Math.max(0, Math.min(k, 4 - k, 1))) * 255);
  };
  return `#${[channel(5), channel(3), channel(1)].map((value) => value.toString(16).padStart(2, '0')).join('')}`;
}

function hexToHue(/** @type {string} */ hex) {
  const match = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!match) return null;
  const number = parseInt(match[1] || '', 16);
  const r = ((number >> 16) & 255) / 255, g = ((number >> 8) & 255) / 255, b = (number & 255) / 255;
  const high = Math.max(r, g, b), spread = high - Math.min(r, g, b);
  let hue = 0;
  if (spread > 0) hue = high === r ? ((g - b) / spread) % 6 : high === g ? (b - r) / spread + 2 : (r - g) / spread + 4;
  return {
    hue: clamp(Math.round((((hue * 60 + 360) % 360) / 360) * 254), 0, 254),
    saturation: clamp(Math.round((high === 0 ? 0 : spread / high) * 254), 0, 254),
  };
}
