import type { CapabilityKind } from '../schema/index.js';
import type { DeviceSignals } from './check.js';
import type { PanelKit } from './kit.js';

/**
 * What a device has to show and to set, in the words a panel is written in.
 *
 * From two places, because each knows something the other doesn't: what it has
 * **said** (its state, read with the kit's own readers) and what it **can do**
 * (its capabilities), so a sensor that has not reported since the hub started
 * still has its temperature. A device's own fields come from what it declared.
 */
const OF_CAPABILITY: Partial<Record<CapabilityKind, readonly string[]>> = {
  onOff: ['on'],
  level: ['level'],
  colorTemperature: ['warmth'],
  color: ['color'],
  thermostat: ['target', 'climate', 'temperature'],
  fan: ['fan', 'fanMode'],
  doorLock: ['locked'],
  windowCovering: ['position', 'moving'],
  temperature: ['temperature'],
  humidity: ['humidity'],
  occupancy: ['motion'],
  contact: ['open'],
  illuminance: ['light'],
  pressure: ['pressure'],
  flow: ['flow'],
  airQuality: ['air'],
  pm25: ['pm25'],
  co2: ['co2'],
  smokeCOAlarm: ['smoke', 'co'],
  battery: ['battery'],
  electricalPower: ['power', 'energy'],
  mode: ['mode'],
  mediaPlayback: ['playing'],
};

/** As much of a device as this reads, so a test need not build a whole one. */
export interface SignalSource {
  name: string;
  endpoints: ReadonlyArray<{
    endpointId: number;
    capabilities: readonly string[];
    state: object;
  }>;
}

interface CustomField {
  id: string;
  label?: string;
  unit?: string;
  settable?: boolean;
  options?: ReadonlyArray<{ value: string | number; label: string }>;
  min?: number;
  max?: number;
}

/** One signal of a device, as it is told to whoever writes a panel. */
export interface SignalNote {
  name: string;
  label: string;
  settable: boolean;
  /** What it says now, in the unit an element shows it in. */
  value?: unknown;
  /** The words a device's own field has for its values: `0:Idle,1:Running`. */
  words?: string;
  unit?: string;
  min?: number;
  max?: number;
  endpoint?: number;
}

export function describeSignals(kit: PanelKit, device: SignalSource): SignalNote[] {
  const notes = new Map<string, SignalNote>();
  const several = device.endpoints.length > 1;
  for (const endpoint of device.endpoints) {
    const declared = new Set(endpoint.capabilities.flatMap((kind) => OF_CAPABILITY[kind as CapabilityKind] ?? []));
    for (const [name, signal] of Object.entries(kit.signals)) {
      const value = read(signal, endpoint.state);
      if ((value === undefined && !declared.has(name)) || notes.has(name)) continue;
      notes.set(name, {
        name,
        label: signal.label,
        // A reading that is only reported is not a control, whatever the word:
        // a sensor's temperature is not a thermostat's.
        settable: Boolean(signal.command) && declared.has(name),
        ...(value !== undefined ? { value } : {}),
        ...(several ? { endpoint: endpoint.endpointId } : {}),
      });
    }
    const custom = (endpoint.state as { custom?: { fields?: CustomField[]; values?: Record<string, unknown> } }).custom;
    for (const field of custom?.fields ?? []) {
      const name = `custom.${field.id}`;
      if (notes.has(name)) continue;
      const value = custom?.values?.[field.id];
      notes.set(name, {
        name,
        label: field.label ?? field.id,
        settable: field.settable === true,
        ...(value !== undefined ? { value } : {}),
        ...(field.unit ? { unit: field.unit } : {}),
        ...(field.options ? { words: field.options.map((option) => `${String(option.value)}:${option.label}`).join(',') } : {}),
        ...(field.min !== undefined ? { min: field.min } : {}),
        ...(field.max !== undefined ? { max: field.max } : {}),
        ...(several ? { endpoint: endpoint.endpointId } : {}),
      });
    }
  }
  return [...notes.values()];
}

export function deviceSignals(kit: PanelKit, device: SignalSource): DeviceSignals {
  return {
    name: device.name,
    signals: new Map(describeSignals(kit, device).map((note) => [note.name, { settable: note.settable }])),
  };
}

/** A device can report anything at all, and a reader that trips over it has read nothing. */
function read(signal: { read(state: unknown): unknown }, state: object): unknown {
  try {
    return signal.read(state);
  } catch {
    return undefined;
  }
}
