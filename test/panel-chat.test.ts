import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pino } from 'pino';
import { HubEventBus, type AutomationChatEvent, type PanelDraftEvent } from '../src/core/bus.js';
import { ActivityService } from '../src/core/activity.js';
import { AccessService } from '../src/core/access.js';
import { AiRunLog } from '../src/core/ai-runs.js';
import { HistoryService } from '../src/core/history.js';
import { SettingsService } from '../src/core/settings.js';
import { activity as activityTable, aiRuns as aiRunsTable, devices as devicesTable, members as membersTable } from '../src/db/schema.js';
import { AssistantChat } from '../src/ai/assistant-chat.js';
import { assistantSystemPrompt } from '../src/ai/assistant-prompts.js';
import { assistantTools } from '../src/ai/assistant-tools.js';
import { delegateAgents } from '../src/ai/agents/registry.js';
import { PanelChat } from '../src/ai/panel-chat.js';
import { PanelDrafts, dueAfter, partialString } from '../src/ai/chat/panel-draft.js';
import { CHAT_PLACE, PanelService } from '../src/panels/store.js';
import { homeContext } from '../src/panels/home.js';
import { openTestDb, resetDb, startedAutomations, type TestDb } from './helpers/db.js';

/**
 * The agent that makes panels, and the cards the assistant shows — run whole,
 * over a stubbed `fetch` that answers in the vendor's own stream of events.
 *
 * Nothing is mocked between the wire and the transcript, because the parts that
 * can be wrong are the joints: arguments arriving in pieces, a draft kept in
 * the middle of a round, the checker's answer going back as the call's own
 * result, and a card written down however the round ends.
 */

const log = pino({ level: 'silent' });
let handle: TestDb | null = null;
const engines: { stop: () => Promise<void> }[] = [];

afterAll(async () => {
  await Promise.allSettled(engines.map((engine) => engine.stop()));
  await handle?.close();
});
afterEach(() => vi.unstubAllGlobals());

const frame = (type: string, data: unknown): string => `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;

/** One round as the vendor streams it: words, and calls whose arguments come in pieces. */
interface Round {
  said?: string;
  calls?: Array<{ name: string; input: object }>;
}
let requests: Array<{ input: Array<Record<string, unknown>>; tools: Array<{ name: string }> }>;

function answers(rounds: Array<Round | 'broken'>): void {
  requests = [];
  let index = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init: { body: string }) => {
      requests.push(JSON.parse(init.body) as (typeof requests)[number]);
      const round = rounds[index];
      const at = index;
      index += 1;
      if (round === undefined) throw new Error('no round queued');
      if (round === 'broken') return new Response(JSON.stringify({ error: { message: 'The server is overloaded.' } }), { status: 503 });
      const output: object[] = [];
      const frames: string[] = [];
      for (const [number, call] of (round.calls ?? []).entries()) {
        const id = `fc_${String(at)}_${String(number)}`;
        const item = { type: 'function_call', id, call_id: `call_${String(at)}_${String(number)}`, name: call.name, arguments: JSON.stringify(call.input) };
        frames.push(frame('response.output_item.added', { item: { ...item, arguments: '' } }));
        const text = item.arguments;
        for (let cut = 0; cut < text.length; cut += 37) {
          frames.push(frame('response.function_call_arguments.delta', { item_id: id, delta: text.slice(cut, cut + 37) }));
        }
        output.push(item);
      }
      if (round.said !== undefined) {
        frames.push(frame('response.output_text.delta', { delta: round.said }));
        output.push({ type: 'message', content: [{ type: 'output_text', text: round.said }] });
      }
      frames.push(frame('response.completed', { response: { status: 'completed', output, usage: { input_tokens: 5000, output_tokens: 200 } } }));
      return new Response(frames.join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }),
  );
}
/** What the last request said back about the calls before it. */
const results = (): string[] => requests.at(-1)!.input.filter((item) => item['type'] === 'function_call_output').map((item) => String(item['output']));

describe('the panels agent', () => {
  let events: HubEventBus;
  let settings: SettingsService;
  let panels: PanelService;
  let chat: PanelChat;
  let assistant: AssistantChat;
  let memberId: string;
  let deviceId: string;
  let frames: AutomationChatEvent[];
  let drafts: PanelDraftEvent[];

  beforeEach(async () => {
    handle ??= (await openTestDb())!;
    const db = handle.db;
    await resetDb(db);
    events = new HubEventBus();
    settings = new SettingsService(db, Buffer.alloc(32).toString('base64'));
    await settings.setAiKey('openai', 'sk-proj-test');
    memberId = randomUUID();
    await db.insert(membersTable).values({ id: memberId, name: 'Anna', role: 'owner' });
    const [row] = await db.insert(devicesTable).values({ adapter: 'mqtt', externalId: 'air', name: 'Bedroom air' }).returning();
    deviceId = row!.id;
    const device = {
      id: deviceId,
      name: 'Bedroom air',
      roomId: null,
      online: true,
      endpoints: [
        {
          endpointId: 1,
          deviceKind: 'sensor',
          capabilities: ['temperature', 'co2'],
          state: { reachable: true, sensors: { temperatureCenti: 2140, co2ppm: 1260 } },
        },
      ],
    };
    const registry = { listDevices: () => [device] as never, execute: async () => undefined };
    const activity = new ActivityService(db, events);
    const started = await startedAutomations(db, events, registry, activity, { settings });
    engines.push(started.engine);
    panels = new PanelService(db, events, mkdtempSync(path.join(tmpdir(), 'gethome-panel-chat-')), log);
    panels.readsHomeWith(homeContext(panels.kits.current, registry, started.engine));
    const base = { db, settings, events, runs: new AiRunLog(db, events), log, askTitle: null };
    const history = new HistoryService(db, events, log);
    chat = new PanelChat({ ...base, panels, registry, engine: started.engine, history, activity });
    const access = new AccessService(db, events);
    await access.load();
    assistant = new AssistantChat({
      ...base, access, activity, registry, engine: started.engine, automationChat: started.chat, panelChat: chat, panels, history,
    });
    frames = [];
    drafts = [];
    events.on('panelChat', (event) => frames.push(event));
    events.on('panelDraft', (event) => drafts.push(event));
  });

  const write = (html: string, more: object = {}) => ({ name: 'write_panel', input: { place: deviceId, title: 'Air', note: 'The first', html, ...more } });

  it('draws, is told what is wrong, puts it right, and leaves a card with the words after it', async () => {
    answers([
      { calls: [write('<gh-gauge signal="co2" min="400" max="2000"></gh-gauge>\n<gh-stat signal="humidity"></gh-stat>')] },
      { calls: [{ name: 'edit_panel', input: { place: deviceId, panelId: 'air', note: 'Its own reading', edits: [{ find: 'signal="humidity"', replace: 'signal="temperature"' }] } }] },
      { said: 'It shows how stuffy the room is.' },
    ]);
    const { sessionId } = await chat.start({ memberId, message: 'Make something better for the bedroom air', place: deviceId });
    await chat.idle();

    // What it was told first is the device, with what it reads now.
    const opening = String(requests[0]!.input[1]!['content']);
    expect(opening).toContain('co2 (CO₂): now 1260');
    expect(opening).toContain(`place \`${deviceId}\``);
    // The checker's answer is the call's own result.
    expect(String(requests[1]!.input.at(-1)!['output'])).toContain('Bedroom air has no `humidity`');
    expect(results().at(-1)).toContain('Nothing is wrong with it');

    const rows = await chat.transcript(sessionId);
    expect(rows.map((row) => row.role)).toEqual(['user', 'panel', 'agent']);
    // One card for one panel, however often it was put right.
    expect(rows[1]).toMatchObject({
      text: expect.stringMatching(/^Air/),
      data: { place: deviceId, panelId: 'air', version: 2, title: 'Air', problems: 0, deviceName: 'Bedroom air', note: 'Its own reading' },
    });
    // The working is on the first row the round wrote, which is the card.
    expect((rows[1]!.data as { steps: Array<{ text: string }> }).steps.map((step) => step.text)).toContain('Changed the panel');

    // And it is a draft: nothing is on the device's page.
    expect(panels.list(deviceId)).toEqual([]);
    expect(panels.detail(deviceId, 'air')).toMatchObject({ panel: { draft: 2 } });
    expect(panels.detail(deviceId, 'air')?.versions[0]).toMatchObject({ madeBy: 'chat', model: expect.any(String), by: { name: 'Anna' } });
    expect(await handle!.db.select().from(aiRunsTable)).toEqual([expect.objectContaining({ kind: 'panel', sessionId, automationId: null })]);
  });

  it('lets a page watch it being written, and says which version to load', async () => {
    const html = '<gh-stat signal="co2" size="xl"></gh-stat>'.repeat(12);
    answers([{ calls: [write(html)] }, { said: 'There.' }]);
    const { sessionId } = await chat.start({ memberId, message: 'x', place: deviceId });
    await chat.idle();
    const [first] = drafts;
    expect(first).toMatchObject({ surface: 'panels', sessionId, memberId, place: deviceId, title: 'Air' });
    // As far as it had got: the start of what was written, decoded.
    expect(html.startsWith(first!.html!)).toBe(true);
    expect(drafts.at(-1)).toMatchObject({ callId: first!.callId, place: deviceId, panelId: 'air', version: 1, problems: 0 });
    expect(drafts.at(-1)).not.toHaveProperty('html');
    // The words of the row never ride on the frame.
    expect(drafts.at(-1)).not.toHaveProperty('words');
  });

  it('says a panel was dropped when nothing of it was kept, and keeps none of a half-made edit', async () => {
    await panels.put(deviceId, 'air', { kind: 'web', title: 'Air', files: [{ path: 'index.html', dataBase64: Buffer.from('<gh-stat signal="co2"></gh-stat>').toString('base64') }] }, null);
    answers([
      { calls: [{ name: 'edit_panel', input: { place: deviceId, panelId: 'air', note: 'x', edits: [{ find: 'co2', replace: 'temperature' }, { find: 'nowhere', replace: '' }] } }] },
      { calls: [write('<p>x</p>', { place: randomUUID() })] },
      { said: 'I could not.' },
    ]);
    await chat.start({ memberId, message: 'x', place: deviceId, panelId: 'air' });
    await chat.idle();
    expect(String(requests[1]!.input.at(-1)!['output'])).toContain('edit 2: that text stands there nowhere');
    expect(results().at(-1)).toContain('There is no device with id');
    expect(drafts.filter((draft) => draft.dropped)).toHaveLength(2);
    expect((await panels.source(deviceId, 'air'))?.markup).toBe('<gh-stat signal="co2"></gh-stat>');
  });

  it('keeps what else a panel is made of when it writes the page again', async () => {
    const encode = (text: string): string => Buffer.from(text).toString('base64');
    await panels.put(deviceId, 'air', { kind: 'web', title: 'Air', files: [{ path: 'index.html', dataBase64: encode('<img src="art.svg">') }, { path: 'art.svg', dataBase64: encode('<svg></svg>') }] }, null);
    answers([{ calls: [write('<gh-stat signal="co2"></gh-stat><img src="art.svg">', { panelId: 'air' })] }, { said: 'Done.' }]);
    await chat.start({ memberId, message: 'x', place: deviceId, panelId: 'air' });
    await chat.idle();
    expect((await panels.file(deviceId, 'air', 'art.svg', 2))?.data.toString()).toBe('<svg></svg>');
  });

  it('writes the card down when the round ends in a question, and when the vendor goes', async () => {
    answers([
      { calls: [write('<gh-stat signal="co2"></gh-stat>'), { name: 'ask_user', input: { question: 'Larger?', options: [{ id: 'y', label: 'Yes' }, { id: 'n', label: 'No' }] } }] },
      { calls: [write('<gh-stat signal="co2" size="xl"></gh-stat>', { panelId: 'air' })] },
      'broken', 'broken', 'broken', 'broken',
    ]);
    const { sessionId } = await chat.start({ memberId, message: 'x', place: deviceId });
    await chat.idle();
    expect((await chat.transcript(sessionId)).map((row) => row.role)).toEqual(['user', 'panel', 'question']);
    await chat.reply(sessionId, memberId, 'Yes');
    await chat.idle();
    const rows = await chat.transcript(sessionId);
    expect(rows.map((row) => row.role)).toEqual(['user', 'panel', 'question', 'user', 'panel', 'note']);
    // The failure is still one the round can be asked again from.
    expect(rows.at(-1)?.data).toMatchObject({ failure: { kind: expect.any(String) } });
    // What the question's answer closed was the question, and the write beside it had its own.
    expect(requests[1]!.input.filter((item) => item['type'] === 'function_call_output')).toHaveLength(2);
  });

  it('puts a draft on the page only when told to, and the home’s history says who', async () => {
    answers([
      { calls: [write('<gh-stat signal="co2"></gh-stat>')] },
      { said: 'There.' },
      { calls: [{ name: 'publish_panel', input: { place: deviceId, panelId: 'air' } }] },
      { said: 'It is on the page.' },
    ]);
    const { sessionId } = await chat.start({ memberId, message: 'x', place: deviceId });
    await chat.idle();
    await chat.reply(sessionId, memberId, 'Yes, put it there');
    await chat.idle();
    expect(panels.list(deviceId)).toEqual([expect.objectContaining({ id: 'air', version: 1 })]);
    expect((await handle!.db.select().from(activityTable)).map((row) => row.message)).toContain('Anna installed the panel “Air” on Bedroom air.');
  });

  it('is picked up again knowing which panel it made', async () => {
    answers([{ calls: [write('<gh-stat signal="co2"></gh-stat>')] }, { said: 'There.' }, { said: 'It shows the air.' }]);
    const { sessionId } = await chat.start({ memberId, message: 'x', place: deviceId });
    await chat.idle();
    await chat.close(sessionId);
    await chat.reply(sessionId, memberId, 'What does it show?');
    await chat.idle();
    const sent = String(requests.at(-1)!.input[1]!['content']);
    expect(sent).toContain(`You showed a panel (place ${deviceId}, id air, version 1)`);
    expect(sent).toContain('They opened this from the panel with id air');
  });

  // ── The assistant's cards ─────────────────────────────────────────────────

  it('shows a card in the chat of an app that draws them, and hands the lasting kind over', async () => {
    answers([
      { calls: [{ name: 'show_panel', input: { title: 'Last night', html: `<gh-chart device="${deviceId}" signal="temperature" range="12h"/>` } }] },
      { said: 'It was between 20 and 21 degrees.' },
    ]);
    const { sessionId } = await assistant.start({ memberId, message: 'How warm was it last night?', turn: { draws: ['panel'] } });
    await assistant.idle();
    expect(requests[0]!.tools.map((tool) => tool.name)).toEqual(expect.arrayContaining(['show_panel', 'read_history']));
    expect(JSON.stringify(requests[0]!.tools)).toContain('- panels: Makes and changes panels');
    const rows = await assistant.transcript(sessionId);
    expect(rows.map((row) => row.role)).toEqual(['user', 'panel', 'agent']);
    // With the devices it names, which is what an app hands its page.
    const card = { place: CHAT_PLACE, panelId: 'last-night', version: 1, uses: { devices: [deviceId], scenes: [] } };
    expect(rows[1]!.data).toMatchObject(card);
    expect(drafts.at(-1)).toMatchObject({ surface: 'assistant', ...card });
    // A card is on nobody's page.
    expect(panels.list(deviceId)).toEqual([]);
  });

  it('is what it always was for an app that has never heard of a card', async () => {
    answers([{ said: 'About 21 degrees.' }]);
    await assistant.start({ memberId, message: 'How warm is it?' });
    await assistant.idle();
    const names = requests[0]!.tools.map((tool) => tool.name);
    expect(names).not.toContain('show_panel');
    expect(JSON.stringify(requests[0])).not.toMatch(/panels agent|show_panel|SHOWING IT/i);
  });

  it('follows a job it handed to the panels agent, from working to delivered', async () => {
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    answers([
      { calls: [{ name: 'delegate', input: { agent: 'panels', brief: 'Make a panel for Bedroom air' } }] },
      { said: 'I have asked the panels agent.' },
      { calls: [write('<gh-stat signal="co2"></gh-stat>')] },
      { said: 'There.' },
    ]);
    // The other agent's rounds wait until the assistant has finished its own.
    const inner = globalThis.fetch as unknown as (url: string, init: { body: string }) => Promise<Response>;
    let count = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: { body: string }) => {
      if (init.body.includes('You make panels for gethome')) await held;
      count += 1;
      return inner(url, init);
    }));
    const { sessionId } = await assistant.start({ memberId, message: 'Make the bedroom air page nicer', turn: { draws: ['panel'] } });
    await assistant.idle();
    let card = (await assistant.transcript(sessionId)).find((row) => row.role === 'handoff');
    expect(card?.data).toMatchObject({ agent: 'panels', title: 'Panels agent', status: 'working' });
    const amended = new Promise<void>((resolve) => events.on('assistantChat', (event) => { if (event.phase === 'amend') resolve(); }));
    release();
    await chat.idle();
    await amended;
    card = (await assistant.transcript(sessionId)).find((row) => row.role === 'handoff');
    expect(card?.data).toMatchObject({ status: 'delivered', panels: [{ place: deviceId, panelId: 'air', title: 'Air' }] });
    expect(count).toBe(4);
    const child = (card!.data as { sessionId: string }).sessionId;
    expect(await chat.handedFrom(child)).toBe(sessionId);
  });
});

describe('a conversation that draws no panels', () => {
  it('has the prompt and the tools it always had, to the byte', () => {
    const agents = delegateAgents({ automationChat: {} as never });
    // A home with the panels agent offers it only where the app draws them.
    expect(agents.map((agent) => agent.key)).toEqual(['automations']);
    expect(delegateAgents({ automationChat: {} as never, panelChat: {} as never }).at(-1)).toMatchObject({ key: 'panels', permission: 'device.edit', draws: 'panel' });
    expect(assistantSystemPrompt(agents)).toBe(assistantSystemPrompt(agents, false));
    expect(assistantSystemPrompt(agents, true).replace(/SHOWING IT[\s\S]*?(?=ABOUT THE APP)/, '')).toBe(assistantSystemPrompt(agents));
    expect(assistantTools(agents).map((tool) => tool.name)).not.toContain('show_panel');
  });
});

describe('a call as it is being written', () => {
  it('reads a string that is not finished, whatever stands before it', () => {
    const whole = JSON.stringify({ place: 'home', height: 240, edits: [{ find: '"a", {b}' }], title: 'Night “air”', html: '<p>\n\t"x" \\ é 😀</p>' });
    expect(partialString(whole, 'html')).toEqual({ value: '<p>\n\t"x" \\ é 😀</p>', whole: true });
    expect(partialString(whole, 'title')).toEqual({ value: 'Night “air”', whole: true });
    expect(partialString(whole, 'nothing')).toBeUndefined();
    // Cut anywhere at all it is a beginning of what is there, or nothing yet.
    for (let cut = 0; cut < whole.length; cut += 1) {
      const part = partialString(whole.slice(0, cut), 'html');
      if (part !== undefined) expect('<p>\n\t"x" \\ é 😀</p>'.startsWith(part.value)).toBe(true);
    }
    // Written as escapes, which some models do, half a character is not one.
    expect(partialString('{"html":"a\\ud83d', 'html')).toEqual({ value: 'a', whole: false });
    expect(partialString('{"html":"a\\ud83d\\ude00', 'html')).toEqual({ value: 'a😀', whole: false });
    for (const odd of ['', '[', '{', '{"html"', '{"html":', '{"html":4', 'null']) expect(partialString(odd, 'html')).toBeUndefined();
  });

  it('sends the whole of it each time, no oftener than a page can use', () => {
    const sent: Array<{ html?: string }> = [];
    let now = 0;
    const drafts = new PanelDrafts((draft) => sent.push(draft), () => now);
    const input = (html: string): string => `{"title":"T","html":"${html}`;
    drafts.wrote({ callId: 'c', tool: 'write_panel', input: '{"title":"T"' });
    for (const text of ['a', 'ab', 'abc', 'abcd']) {
      drafts.wrote({ callId: 'c', tool: 'write_panel', input: input(text) });
      now += 60;
    }
    expect(sent.map((draft) => draft.html)).toEqual(['a', 'abcd']);
    expect(dueAfter(500)).toBe(150);
    expect(dueAfter(60_000)).toBe(1500);
  });
});
