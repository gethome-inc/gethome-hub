import type { ActivityInput } from '../core/activity.js';

/**
 * What the home's history says when a panel changes — one set of sentences,
 * whether somebody pressed a button or asked an agent for it in words.
 */
export interface PanelNews {
  did: 'shown' | 'restored' | 'kept' | 'removed';
  who: { name: string; memberId: string; data?: Record<string, unknown> };
  /** The device whose page it stands on; null for the home's own. */
  device: { id: string; name: string } | null;
  panelId: string;
  title?: string | undefined;
  version?: number;
  /** For `restored`, the version gone back to. */
  from?: number;
}

export function panelActivity(news: PanelNews): ActivityInput {
  const { device, title, version } = news;
  const where = device ? `on ${device.name}` : 'for the home';
  const named = `the panel “${title ?? ''}” ${where}`;
  const did = {
    shown: version === 1 ? `installed ${named}` : `changed ${named}`,
    restored: `went back to version ${String(news.from)} of ${named}`,
    kept: `kept ${named}`,
    removed: `removed a panel ${device ? `from ${device.name}` : 'from the home'}`,
  }[news.did];
  return {
    kind: device ? 'device.panel' : 'home.panel',
    message: `${news.who.name} ${did}.`,
    memberId: news.who.memberId,
    ...(device ? { deviceId: device.id } : {}),
    data: {
      ...(device ? { deviceName: device.name } : {}),
      panelId: news.panelId,
      ...(news.did === 'removed' ? { removed: true } : {}),
      ...(title ? { title } : {}),
      ...(version !== undefined ? { version } : {}),
      ...news.who.data,
    },
  };
}
