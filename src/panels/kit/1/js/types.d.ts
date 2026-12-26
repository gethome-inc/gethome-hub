/**
 * What the kit's parts share, for the type checker alone — nothing here ships.
 *
 * The parts are plain scripts, joined into one in the order of their names and
 * wrapped in one function (`src/panels/kit.ts`), so they see each other's names
 * without importing them.
 */

interface PanelEndpoint {
  endpointId: number;
  deviceKind: string;
  capabilities: string[];
  online: boolean;
  /** The hub's own state for the endpoint — `docs/device-schema.md`. */
  state: any;
}

interface PanelDevice {
  /** Absent for the panel's own device on an app that hands over only that one. */
  id?: string;
  name: string;
  room?: string;
  online: boolean;
  endpoints: PanelEndpoint[];
}

interface PanelScene {
  id: string;
  name: string;
  /** `button` or `toggle` — whether it is pressed or switched. */
  shape: string;
  active?: boolean;
  icon?: string;
}

interface PanelHome {
  devices: PanelDevice[];
  scenes?: PanelScene[];
}

interface HistoryQuery {
  device?: string;
  endpoint?: number;
  series: string[];
  from: number;
  to: number;
  points?: number;
}

interface HistoryAnswer {
  start: number;
  bucketMs: number;
  end: number;
  series: Array<{
    kind: string;
    unit: string;
    gapBuckets: number;
    leading?: { at: number; min: number; max: number; avg: number };
    /** `[offset, min, max, mean]` */
    points: Array<[number, number, number, number]>;
  }>;
}

interface GethomeBridge {
  readonly version?: number;
  readonly device: PanelDevice | null;
  onState(listener: (device: PanelDevice) => void): () => void;
  send(endpointId: number, command: object, device?: string): Promise<unknown>;
  readonly home?: PanelHome | null;
  onHome?(listener: (home: PanelHome) => void): () => void;
  history(query: HistoryQuery): Promise<HistoryAnswer>;
  haptic(kind: string): void;
  layout(size: { height: number }): void;
  fault(fault: { message: string; source?: string; line?: number }): void;
  run(sceneId: string): Promise<unknown>;
  readonly data?: any;
  onData?(listener: (data: any) => void): () => void;
  save(data: any): Promise<unknown>;
  open(target: { device: string }): void;
  /** Opens the home's assistant with these words said. */
  ask(text: string): void;
  readonly locale?: string;
  /** Where it is standing: `page`, `chat`, `home`, `preview`, `studio`. */
  readonly place?: string;
  /** `making` while an agent writes the panel, `reveal` on the page that is the finished one. */
  readonly stage?: string;
  /** What the agent has written so far, each time there is more of it. */
  onDraft?(listener: (draft: { html: string; done?: boolean }) => void): () => void;
}
