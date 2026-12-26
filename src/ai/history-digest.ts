import type { HistoryKind, HistoryPage } from '../core/history.js';
import type { PanelKit } from '../panels/kit.js';

/**
 * What a device's readings did, said in numbers a model can talk about.
 *
 * A chart draws itself from the hub, so an agent that only *shows* one never
 * needs the points. This is for the sentence beside it — "it was coolest just
 * before six" — and that wants a couple of dozen figures in the unit people
 * read, never three hundred in the hub's.
 */

export interface HistoryReader {
  read(deviceId: string, options: { from: number; to: number; points?: number; kinds?: readonly HistoryKind[] }): Promise<HistoryPage>;
}

const POINTS = 24;

function clock(at: number, timezone: string, days: boolean): string {
  return new Date(at).toLocaleString('en-GB', {
    timeZone: timezone,
    hour: '2-digit',
    minute: '2-digit',
    ...(days ? { weekday: 'short' } : {}),
  });
}

export async function historyDigest(input: {
  history: HistoryReader;
  kit: PanelKit;
  deviceId: string;
  signal: string;
  hours: number;
  timezone: string;
  now?: number;
}): Promise<{ text: string; isError?: true }> {
  const reader = input.kit.signals[input.signal];
  if (reader?.history === undefined) {
    const recorded = Object.entries(input.kit.signals).filter(([, signal]) => signal.history !== undefined);
    return {
      text: `The hub keeps no history of \`${input.signal}\`. It records ${recorded.map(([name]) => name).join(', ')}.`,
      isError: true,
    };
  }
  const to = input.now ?? Date.now();
  const page = await input.history.read(input.deviceId, {
    from: to - input.hours * 3_600_000,
    to,
    points: POINTS,
    kinds: [reader.history as HistoryKind],
  });
  const series = page.series[0];
  if (series === undefined || series.points.length === 0) {
    return { text: `Nothing was recorded for \`${input.signal}\` in the last ${input.hours} hours.` };
  }
  const scale = reader.scale ?? 1;
  const figure = (value: number): number => Number((value / scale).toPrecision(4));
  const at = (offset: number): string => clock(page.start + offset * page.bucketMs, input.timezone, input.hours > 24);
  const low = series.points.reduce((least, point) => (point[1] < least[1] ? point : least));
  const high = series.points.reduce((most, point) => (point[2] > most[2] ? point : most));
  const mean = series.points.reduce((sum, point) => sum + point[3], 0) / series.points.length;
  const last = series.points.at(-1)!;
  return {
    text: [
      `${input.signal}, last ${input.hours} h (${input.kit.catalog.signals[input.signal]?.about ?? ''}), times in the home's own zone:`,
      `lowest ${figure(low[1])} at ${at(low[0])}, highest ${figure(high[2])} at ${at(high[0])}, average ${figure(mean)}, latest ${figure(last[3])}`,
      series.points.map((point) => `${at(point[0])} ${figure(point[3])}`).join(' · '),
    ].join('\n'),
  };
}
