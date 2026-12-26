/*
 * A home that isn't there, for looking at panels without one.
 *
 * It stands where an app does: `window.gethome`, with a dozen devices in the
 * hub's own wire shapes, a history that looks like a lived-in week, and
 * commands that are answered a moment later, as a real device answers. Nothing
 * here ships on a hub.
 */
(() => {
  const HOUR = 3_600_000;
  const now = Date.now();

  const field = (id, label, control, more = {}) => ({ id, label, control, settable: false, ...more });
  const one = (id, name, room, deviceKind, capabilities, state) => ({
    id, name, room, online: true, endpoints: [{ endpointId: 1, deviceKind, capabilities, online: true, state }],
  });

  const devices = [
    one('air', 'Bedroom air', 'Bedroom', 'sensor', ['temperature', 'humidity', 'battery'], {
      sensors: { temperatureCenti: 2140, humidityCenti: 4600, co2ppm: 912, pm25: 4, airQuality: 2, pressureHPa: 1013, illuminanceLux: 180, occupied: false },
      battery: { percent: 82 },
    }),
    one('lamp', 'Desk lamp', 'Study', 'light', ['onOff', 'level', 'colorTemperature', 'color'], {
      onOff: true, level: { current: 160, min: 1, max: 254 }, colorTemperature: { mireds: 345, minMireds: 153, maxMireds: 500 },
      colorHS: { hue: 20, saturation: 160, colorModeIsHueSaturation: false },
    }),
    one('heat', 'Living room heating', 'Living room', 'climate', ['thermostat'], {
      thermostat: { localTemperatureCenti: 2080, occupiedHeatingSetpointCenti: 2150, occupiedCoolingSetpointCenti: 2600, systemMode: 4, heatSetpointMinCenti: 700, heatSetpointMaxCenti: 3000 },
    }),
    one('washer', 'Washing machine', 'Laundry', 'outlet', ['onOff', 'power'], {
      onOff: true, power: { activeMilliwatts: 412_000, importedEnergyMilliwattHours: 86_400_000 },
      custom: {
        fields: [field('stage', 'Stage', 'text'), field('left', 'Time left', 'number', { unit: 'min' }), field('progress', 'Progress', 'number', { unit: '%', min: 0, max: 100 })],
        values: { stage: 'rinse', left: 38, progress: 62 },
      },
    }),
    one('blind', 'Bedroom blind', 'Bedroom', 'shade', ['windowCovering'], { covering: { currentPositionLiftPercent100ths: 3500, isMoving: false } }),
    one('door', 'Front door', 'Hall', 'sensor', ['contact', 'battery'], { sensors: { contactClosed: true, occupied: false }, battery: { percent: 64 } }),
    one('lock', 'Front door lock', 'Hall', 'lock', ['lock'], { lock: 1, battery: { percent: 71 } }),
    one('purifier', 'Air purifier', 'Bedroom', 'airPurifier', ['onOff', 'fan', 'pm25'], {
      onOff: true, fan: { mode: 5, percentCurrent: 35, percentSetting: 35 }, sensors: { pm25: 6, airQuality: 1 },
      custom: { fields: [field('filter', 'Filter left', 'number', { unit: '%', min: 0, max: 100 })], values: { filter: 46 } },
    }),
    one('tank', 'Rain tank', 'Garden', 'sensor', [], {
      custom: {
        fields: [
          field('level', 'Water', 'number', { unit: '%', min: 0, max: 100 }), field('litres', 'Water', 'number', { unit: 'L', min: 0, max: 800 }),
          field('pump', 'Pump', 'toggle', { settable: true }), field('soil', 'Soil', 'number', { unit: '%', min: 0, max: 100 }),
          field('minutes', 'Watering', 'number', { unit: 'min', min: 5, max: 60, step: 5, settable: true }),
        ],
        values: { level: 64, litres: 512, pump: false, soil: 31, minutes: 20 },
      },
    }),
    one('vacuum', 'Robot vacuum', 'Hall', 'vacuum', ['onOff', 'battery'], {
      onOff: true, battery: { percent: 58 },
      custom: { fields: [field('stage', 'Stage', 'text'), field('area', 'Cleaned', 'number', { unit: 'm²' })], values: { stage: 'clean', area: 34 } },
    }),
    one('car', 'Car charger', 'Garage', 'energy', ['onOff', 'power'], {
      onOff: true, power: { activeMilliwatts: 7_360_000, importedEnergyMilliwattHours: 18_200_000 },
      custom: { fields: [field('charge', 'Battery', 'number', { unit: '%', min: 0, max: 100 }), field('range', 'Range', 'number', { unit: 'km' })], values: { charge: 68, range: 284 } },
    }),
    one('meter', 'Home energy', 'Utility', 'energy', ['power'], {
      power: { activeMilliwatts: 3_180_000, importedEnergyMilliwattHours: 11_400_000 },
      custom: { fields: [field('sun', 'Solar', 'number', { unit: 'W' }), field('store', 'Battery', 'number', { unit: 'W' }), field('grid', 'Grid', 'number', { unit: 'W' })], values: { sun: 5420, store: -1650, grid: -590 } },
    }),
    one('feeder', 'Cat feeder', 'Kitchen', 'appliance', ['onOff'], {
      custom: { fields: [field('portion', 'Portion', 'number', { unit: 'g', min: 5, max: 100, step: 5, settable: true }), field('feed', 'Feed', 'toggle', { settable: true })], values: { portion: 40, feed: false } },
    }),
    one('agent', 'Weekly report', 'Study', 'appliance', ['onOff'], {
      onOff: true,
      custom: { fields: [field('stage', 'Stage', 'text'), field('cost', 'Spent', 'number', { unit: '$', step: 0.01 })], values: { stage: 'write', cost: 0.42 } },
    }),
    one('printer', '3D printer', 'Study', 'appliance', ['onOff'], {
      onOff: true,
      custom: {
        fields: [field('progress', 'Progress', 'number', { unit: '%', min: 0, max: 100 }), field('nozzle', 'Nozzle', 'number', { unit: '°C' }), field('bed', 'Bed', 'number', { unit: '°C' }), field('left', 'Time left', 'number', { unit: 'min' }), field('layer', 'Layer', 'text')],
        values: { progress: 74, nozzle: 214.6, bed: 60.1, left: 96, layer: '148 of 201' },
      },
    }),
  ];
  const scenes = [
    { id: 's1', name: 'Good night', shape: 'button', icon: 'moon' },
    { id: 's2', name: 'Movie', shape: 'toggle', active: false, icon: 'tv' },
    { id: 's3', name: 'Away', shape: 'toggle', active: true, icon: 'door-open' },
  ];

  // A steady noise, the same on every look at the page.
  let seed = 7;
  const noise = () => ((seed = (seed * 16807) % 2147483647) / 2147483647 - 0.5);
  const day = (t) => ((t - new Date(t).setHours(0, 0, 0, 0)) / HOUR) % 24;
  const shapes = {
    temperature: (t) => 2110 + 90 * Math.sin(((day(t) - 9) / 24) * 2 * Math.PI) + noise() * 14,
    thermostatTemperature: (t) => 2050 + 60 * Math.sin(((day(t) - 9) / 24) * 2 * Math.PI) + noise() * 12,
    humidity: (t) => 4600 - 500 * Math.sin(((day(t) - 9) / 24) * 2 * Math.PI) + noise() * 160,
    co2: (t) => (day(t) < 7.5 || day(t) > 22.5 ? 760 + 420 * Math.sin((((day(t) + 1.5) % 24) / 9) * Math.PI) : 560) + noise() * 40,
    pm25: (t) => (day(t) > 18 && day(t) < 20.5 ? 180 : 40) + noise() * 24,
    illuminance: (t) => Math.max(0, 420 * Math.sin(((day(t) - 6.5) / 12) * Math.PI)) + noise() * 10,
    pressure: (t) => 10120 + 40 * Math.sin(t / (40 * HOUR)) + noise() * 4,
    battery: (t) => 82 + (now - t) / (60 * HOUR),
    power: (t) => {
      const hour = day(t);
      const run = (from, to, watts) => (hour >= from && hour < to ? watts * (0.8 + noise() * 0.4) : 0);
      return (run(7.2, 8.4, 1900) + run(12.5, 13.2, 900) + run(18.4, 20.1, 2100) + 60 + noise() * 20) * 1000;
    },
    flow: (t) => (day(t) % 6 < 0.6 ? 900 : 0),
  };
  async function history(query) {
    await new Promise((done) => setTimeout(done, 40));
    const bucketMs = Math.max(300_000, Math.ceil((query.to - query.from) / (query.points || 160) / 300_000) * 300_000);
    const start = Math.floor(query.from / bucketMs) * bucketMs;
    return {
      start, bucketMs, end: query.to,
      series: query.series.filter((kind) => shapes[kind]).map((kind) => {
        const points = [];
        for (let offset = 0; start + offset * bucketMs < query.to; offset += 1) {
          const t = start + offset * bucketMs;
          const mean = shapes[kind](t);
          const spread = Math.abs(mean) * 0.004 + 2;
          points.push([offset, Math.round(mean - spread), Math.round(mean + spread), Math.round(mean)]);
        }
        return { kind, unit: '', gapBuckets: 6, points };
      }),
    };
  }

  const onState = new Set(), onHome = new Set(), onData = new Set();
  const own = new URLSearchParams(location.search).get('device');
  const params = window.mockHome || {};
  const self = () => devices.find((device) => device.id === (params.device || own)) || null;
  let data = params.data ?? null;
  const copy = (value) => JSON.parse(JSON.stringify(value));
  const tell = () => {
    if (self()) for (const listener of onState) listener(copy(self()));
    for (const listener of onHome) listener(copy({ devices, scenes }));
  };
  const apply = (state, command) => {
    switch (command.type) {
      case 'power': state.onOff = command.on; break;
      case 'toggle': state.onOff = !state.onOff; break;
      case 'setLevel': state.level.current = command.level; break;
      case 'setColorTemperature': state.colorTemperature.mireds = command.mireds; if (state.colorHS) state.colorHS.colorModeIsHueSaturation = false; break;
      case 'setHueSaturation': state.colorHS = { hue: command.hue, saturation: command.saturation, colorModeIsHueSaturation: true }; break;
      case 'setHeatingSetpoint': state.thermostat.occupiedHeatingSetpointCenti = command.centi; break;
      case 'setCoolingSetpoint': state.thermostat.occupiedCoolingSetpointCenti = command.centi; break;
      case 'setSystemMode': state.thermostat.systemMode = command.mode; break;
      case 'setCoveringPercent': state.covering.currentPositionLiftPercent100ths = command.percent100ths; break;
      case 'setFanPercent': state.fan = { ...state.fan, mode: 4, percentSetting: command.percent, percentCurrent: command.percent }; break;
      case 'setFanMode': state.fan.mode = command.mode; break;
      case 'setCustomField': state.custom.values[command.fieldId] = command.value; break;
      default: throw new Error(`No ${command.type} here`);
    }
  };

  const api = {
    version: 2,
    get device() { return self() ? copy(self()) : null; },
    get home() { return copy({ devices, scenes }); },
    get data() { return copy(data); },
    onState(listener) { onState.add(listener); if (self()) listener(copy(self())); return () => onState.delete(listener); },
    onHome(listener) { onHome.add(listener); listener(copy({ devices, scenes })); return () => onHome.delete(listener); },
    onData(listener) { onData.add(listener); return () => onData.delete(listener); },
    async send(endpointId, command, id) {
      const device = id ? devices.find((entry) => entry.id === id) : self();
      const endpoint = device && device.endpoints.find((entry) => entry.endpointId === endpointId);
      if (!endpoint) throw new Error('No such device');
      (window.sent = window.sent || []).push({ device: device.id, endpointId, command });
      setTimeout(() => {
        apply(endpoint.state, command);
        tell();
      }, params.lag ?? 180);
      return true;
    },
    history,
    haptic(kind) { (window.felt = window.felt || []).push(kind); },
    layout(size) {
      window.laidOut = size;
      if (window.parent !== window) window.parent.postMessage({ panel: params.id, height: size.height }, '*');
    },
    fault(fault) { (window.faults = window.faults || []).push(fault); console.error('fault', fault.message); },
    async run(id) {
      const scene = scenes.find((entry) => entry.id === id);
      if (!scene) throw new Error('No such scene');
      if (scene.shape === 'toggle') scene.active = !scene.active;
      setTimeout(tell, 200);
    },
    async save(next) { data = copy(next); for (const listener of onData) listener(copy(data)); },
    open() {},
    ask(text) { (window.asked = window.asked || []).push(text); },
    locale: params.locale || 'en-GB',
    place: params.place || 'preview',
    stage: params.stage,
    onDraft(listener) { window.pushDraft = listener; return () => {}; },
  };
  window.gethome = Object.freeze(api);
  window.mock = { devices, scenes, tell };
})();
