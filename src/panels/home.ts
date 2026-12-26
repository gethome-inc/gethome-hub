import type { DeviceSignals, PanelContext } from './check.js';
import type { PanelKit } from './kit.js';
import { deviceSignals, type SignalSource } from './signals.js';
import { CHAT_PLACE, HOME_PLACE } from './store.js';

/** As much of the home as a panel is read against. */
export interface HomeSource {
  listDevices(): ReadonlyArray<SignalSource & { id: string }>;
}
export interface SceneSource {
  list(): ReadonlyArray<{ name: string; enabled: boolean; document: { triggers: ReadonlyArray<{ kind: string }> } }>;
}

/** The home's scenes: the rules somebody can press, by the name they press them under. */
export function sceneNames(scenes: SceneSource): string[] {
  return scenes
    .list()
    .filter((rule) => rule.enabled && rule.document.triggers.some((trigger) => trigger.kind === 'manual'))
    .map((rule) => rule.name);
}

/**
 * What a panel in a place may speak of. A device's page speaks of that device
 * alone; a panel for the home, or in a chat, of any it names. Read each time it
 * is asked for: a home changes, and a panel is read a few times a month.
 */
export function homeContext(kit: PanelKit, home: HomeSource, scenes: SceneSource): (place: string) => PanelContext {
  return (place) => {
    const names = sceneNames(scenes);
    const all = home.listDevices();
    if (place !== HOME_PLACE && place !== CHAT_PLACE) {
      const device = all.find((candidate) => candidate.id === place);
      return device ? { own: deviceSignals(kit, device), scenes: names } : { scenes: names };
    }
    const devices = new Map<string, DeviceSignals>(all.map((device) => [device.id, deviceSignals(kit, device)]));
    return { own: null, devices, scenes: names };
  };
}
