import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { loadConfig } from './config.js';
import { createLogger } from './logging.js';
import { createDb } from './db/client.js';
import { runMigrations } from './db/migrate.js';
import { ensureHubSecret } from './core/crypto.js';
import { HubEventBus } from './core/bus.js';
import { ActivityService } from './core/activity.js';
import { HistoryService } from './core/history.js';
import { PortraitService } from './portraits/store.js';
import { PanelService } from './panels/store.js';
import { CameraProxy } from './cameras/proxy.js';
import { RoomPictureService } from './room-pictures/store.js';
import { PhotoStore } from './photos/store.js';
import { watchUpdateOutcomes } from './core/update.js';
import { createAutoUpdater } from './core/auto-update.js';
import { HomeService } from './core/home.js';
import { FavoritesService } from './core/favorites.js';
import { AccessService } from './core/access.js';
import { PairingService } from './core/pairing.js';
import { SettingsService } from './core/settings.js';
import { readWifiCountry, readWifiCredentials } from './core/wifi.js';
import { DeviceRegistry } from './core/registry.js';
import { AiRunLog } from './core/ai-runs.js';
import { MqttObserver } from './core/mqtt-observer.js';
import { MqttDeviceAccounts } from './core/mqtt-device-accounts.js';
import { brokerCredentials } from './mqtt-auth.js';
import { PermitJoinService } from './core/permit-join.js';
import { activityForLifecycleEvent, normalizeBridgeEvent } from './core/zigbee-events.js';
import { buildServer } from './api/server.js';
import { MdnsAdvertiser } from './mdns/advertiser.js';
import { createRadioPressureWatch, type RadioPressureWatch } from './core/radio-pressure.js';
import { StudioServices, studioServicesStoppedMessage } from './core/studio-services.js';
import { lazyAiAssist } from './ai/lazy.js';
import { MappingLibrary } from './ai/library.js';
import { AutomationStore } from './automations/store.js';
import { AutomationEngine } from './automations/engine.js';
import { AutomationChat } from './ai/automation-chat.js';
import { AssistantChat } from './ai/assistant-chat.js';
import { PanelChat } from './ai/panel-chat.js';
import type { ZigbeeAdapter } from './adapters/zigbee/adapter.js';
import type { MqttAdapter } from './adapters/mqtt/adapter.js';
import type { MatterAdapter } from './adapters/matter/adapter.js';

const installRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

const version = (() => {
  try {
    const packageJson = path.join(installRoot, 'package.json');
    return (JSON.parse(readFileSync(packageJson, 'utf8')) as { version: string }).version;
  } catch {
    return '0.0.0';
  }
})();

/**
 * Which build this is, stamped by CI into the bundle.
 *
 * `version` alone is the package version, which barely moves and is the same
 * on every build of a branch — so "0.1.0" was the only answer the app could
 * give to "what is running on my Pi", including after an update. This is
 * `<version>-<short sha>-<branch>`, it names the release directory the
 * installer unpacked into, and it is absent only for a hub built from source
 * on the machine itself.
 */
const build = (() => {
  try {
    const stamped = readFileSync(path.join(installRoot, 'VERSION'), 'utf8').trim();
    return stamped.length > 0 ? stamped : undefined;
  } catch {
    return undefined;
  }
})();

async function main(): Promise<void> {
  const config = loadConfig();
  const log = createLogger(config.LOG_LEVEL);
  // The uptime is not decoration. Everything before this line is the module
  // graph loading, which on a Zero 2 W is the longest single step in a start
  // and the one that varies — and it cannot be read off the journal, because
  // the only other timestamp available is systemd's "Started", in wall-clock
  // time, on a board with no RTC. A Pi boots into whatever `fake-hwclock`
  // saved at the last shutdown and NTP corrects it seconds later, so the first
  // minute of the journal contains a jump of arbitrary size: on the hub this
  // was written for, `Started gethome-hubd` to this line read as 4 minutes 39
  // seconds and was 17.3. That is exactly the shape of an answer somebody acts
  // on — it was, for a while — so the hub says the one number that cannot lie.
  const loadedIn = `${process.uptime().toFixed(1)}s to load`;
  log.info(`GetHome Hub ${version} starting…${build ? ` (build ${build})` : ''} (${loadedIn})`);

  const secret = ensureHubSecret(config.DATA_DIR);
  const { db, close } = createDb(config.DATABASE_FILE);
  runMigrations(db);

  // The hub's name and the home's name are one string, stored once. `HUB_NAME`
  // only seeds it, on the first boot of a hub that has never had one — after
  // that the database owns it and `PATCH /home` is what changes it.
  const homeService = new HomeService(db, config.HUB_NAME);
  await homeService.boot();

  const events = new HubEventBus();
  const activity = new ActivityService(db, events);
  const settings = new SettingsService(db, secret.aesKey);
  // The home's timezone, read into memory once: the automation scheduler asks
  // for it on every tick and it must never become a database read.
  await settings.loadTimezone();
  // Who may do what. Loaded before the pairing service, which writes a
  // `role_id` on every claim and has to be able to ask for one — and before
  // anything can serve a request, since every authenticated route asks this.
  const access = new AccessService(db, events);
  await access.load();

  const pairing = new PairingService(db, config.DATA_DIR, log, access);
  await pairing.boot();

  const registry = new DeviceRegistry(db, events, activity, log.child({ module: 'registry' }));
  // What the readings did, so an app can draw the last few days. Listens on
  // the bus rather than hooking the registry: nothing on the report path
  // changes, and a hub that never serves a chart still costs only a `Math.min`
  // per report and one wakeup every five minutes.
  const history = new HistoryService(db, events, log.child({ module: 'history' }));
  await history.start();
  // Favorites are one member's pins rather than a property of the home, so they
  // live beside the registry instead of on the device row. Loaded once: this is
  // read for every device on every `GET /devices` and on every `deviceUpserted`
  // frame, and a household's worth of pins is a few hundred bytes.
  const favorites = new FavoritesService(db, events);
  await favorites.load();
  // What the AI has done, recorded and streamed — mapping runs, conversations
  // and portraits alike, because what a home spent on AI is one question.
  // Constructed unconditionally: a hub with no key never writes a row, and the
  // API still has to be able to answer "nothing has run". It is built *before*
  // the portrait service because that service now writes to it.
  const aiRuns = new AiRunLog(db, events);

  // The photos a home, or one person, chose to keep — the photos a room or a
  // portrait was drawn from, and the ones a person added to a chat. One store
  // for all of them, handed to every service that keeps into it, and keeping
  // nothing until somebody switches a kind on (`photos/store.ts`).
  const photos = new PhotoStore(db, settings, config.DATA_DIR, events, log.child({ module: 'photos' }));

  // The pictures a home has had drawn of its devices. Files under the data
  // directory with a row each; constructed unconditionally, because reading
  // them needs no credential and a hub with none simply has no rows.
  const portraits = new PortraitService(
    db,
    events,
    config.DATA_DIR,
    log.child({ module: 'portraits' }),
    aiRuns,
    {},
    photos,
  );

  // The panels on devices' pages, the portraits' shape: files under the data
  // directory with a row each, indexed in memory at boot because the device
  // wire that carries them is built synchronously.
  const panels = new PanelService(db, events, config.DATA_DIR, log.child({ module: 'panels' }));
  await panels.load();
  // The camera proxy keeps nothing but the streams it is relaying right now;
  // the server closes them when it closes.
  const cameras = new CameraProxy({ log: log.child({ module: 'cameras' }) });
  // The pictures of the home's rooms — built here rather than inside the API so
  // the photos they keep are reconciled against them at boot, below.
  const roomPictures = new RoomPictureService(
    config.DATA_DIR,
    events,
    log.child({ module: 'room-pictures' }),
    aiRuns,
    {},
    undefined,
    undefined,
    undefined,
    photos,
  );
  // Before the API answers anything: a drawing, a portrait or a message that
  // an older build removed after a rollback still has its photos here, and
  // this is where they go. It never throws — tidying is not a reason for a hub
  // not to start.
  await photos.reconcile({ roomPictureIds: roomPictures.list().map((picture) => picture.id) });
  photos.start();

  // The rules the home runs by itself — and, with a manual trigger, the things
  // the apps draw as scenes. Constructed here and *started* after the registry
  // has loaded, because `registry.start()` reads devices into its cache
  // without announcing them: an engine started first would prime every trigger
  // against an empty home and then watch nothing.
  const automationStore = new AutomationStore(db);
  const automations = new AutomationEngine({
    store: automationStore,
    registry,
    events,
    activity,
    log: log.child({ module: 'automations' }),
    readStructure: async () => {
      const [roomRows, zoneRows] = await Promise.all([
        db.query.rooms.findMany({ orderBy: (table, { asc }) => [asc(table.sortOrder)] }),
        db.query.zones.findMany({ orderBy: (table, { asc }) => [asc(table.sortOrder)] }),
      ]);
      return {
        rooms: roomRows.map((row) => ({ id: row.id, name: row.name, zoneId: row.zoneId })),
        zones: zoneRows.map((row) => ({ id: row.id, name: row.name })),
      };
    },
    timezone: () => settings.timezone,
  });

  // How every client of this hub's own broker signs in — read once, so the
  // three of them cannot drift. `loadConfig` has already lifted any credentials
  // out of `MQTT_URL`, so this is the only shape the rest of the process sees.
  const brokerAuth = { username: config.MQTT_USERNAME, password: config.MQTT_PASSWORD };

  // Adapters are *constructed* here and *started* after the API is listening.
  // The modules are imported dynamically for one reason that matters on a small
  // board: matter.js is by far the largest thing in the dependency graph, and a
  // static import loads it into memory whether or not the adapter is enabled —
  // so `ADAPTER_MATTER=0` used to save the work but not the megabytes.
  let zigbee: ZigbeeAdapter | undefined;
  let mqttAdapter: MqttAdapter | undefined;
  let matter: MatterAdapter | undefined;

  // The Zigbee join window, and its countdown. Constructed before the adapter
  // so the adapter's `bridge/info` relay has something to report to; the radio
  // is handed over below, once it exists.
  const permitJoin = new PermitJoinService(undefined, log.child({ module: 'zigbee' }), (state) => {
    events.emit('permitJoin', state.active, state.remainingSeconds);
  });

  if (config.ADAPTER_ZIGBEE) {
    const { ZigbeeAdapter } = await import('./adapters/zigbee/adapter.js');
    zigbee = new ZigbeeAdapter({
      mqttUrl: config.MQTT_URL,
      ...brokerCredentials(brokerAuth),
      baseTopic: config.Z2M_BASE_TOPIC,
      log: log.child({ module: 'zigbee' }),
      aiAssist: lazyAiAssist({ db, settings, log: log.child({ module: 'ai' }), runs: aiRuns }),
      onBridgeInfo: (info) => permitJoin.observeBridgeInfo(info),
      onBridgeEvent: (raw) => {
        const event = normalizeBridgeEvent(raw);
        if (!event) return;
        events.emit('zigbeeEvent', event);
        const entry = activityForLifecycleEvent(event);
        if (entry) void activity.record(entry).catch(() => undefined);
      },
    });
    permitJoin.useRadio(zigbee);
    registry.registerAdapter(zigbee);
  }
  if (config.ADAPTER_MQTT) {
    const { MqttAdapter } = await import('./adapters/mqtt/adapter.js');
    mqttAdapter = new MqttAdapter({
      mqttUrl: config.MQTT_URL,
      ...brokerCredentials(brokerAuth),
      log: log.child({ module: 'mqtt' }),
    });
    registry.registerAdapter(mqttAdapter);
  }
  if (config.ADAPTER_MATTER) {
    const { MatterAdapter } = await import('./adapters/matter/adapter.js');
    matter = new MatterAdapter({
      dataDir: config.DATA_DIR,
      log: log.child({ module: 'matter' }),
      ble: config.ADAPTER_MATTER_BLE,
      hciId: config.MATTER_BLE_HCI,
      // The radio is slower to answer than the adapter is to start, and can be
      // blocked or unblocked under a running hub.
      onBluetoothChanged: () => events.emit('hubStatusChanged'),
      // A function, not a value: the home may retype its Wi-Fi password long
      // after this hub booted, and the dispatcher that writes the file rewrites
      // it on every association. Read per pairing, which is once in a while.
      wifi: () => readWifiCredentials(config.WIFI_ENV_FILE),
      // The same, for the country: 12 and 13 are ordinary channels in much of
      // the world, and an accessory told nothing keeps to the ones that are not.
      country: () => readWifiCountry(),
    });
    registry.registerAdapter(matter);
  }

  // The broker tap behind the apps' traffic inspector. Constructed whenever a
  // broker is part of this hub's design, and *connected* only while somebody
  // is watching — a hub with no inspector open pays for none of it. Its
  // output goes to the UI and nowhere else: it is not an input to device
  // adoption, and never to the AI mapper.
  const mqttObserver =
    config.ADAPTER_ZIGBEE || config.ADAPTER_MQTT
      ? new MqttObserver({
          mqttUrl: config.MQTT_URL,
          ...brokerCredentials(brokerAuth),
          z2mBaseTopic: config.Z2M_BASE_TOPIC,
          log: log.child({ module: 'mqtt-observer' }),
          onFrame: (frame) => events.emit('mqttFrame', frame),
        })
      : undefined;

  // Constructed unconditionally and costing nothing until somebody opens a
  // chat: no client, no prompt and no vendor SDK is loaded until the first
  // message, which is `lazy.ts`'s seam one module over.
  const automationChat = new AutomationChat({
    db,
    settings,
    engine: automations,
    store: automationStore,
    events,
    runs: aiRuns,
    log: log.child({ module: 'ai' }),
    keptPhotos: photos,
  });
  // The agent that makes panels, on the same terms.
  const panelChat = new PanelChat({
    db,
    settings,
    events,
    runs: aiRuns,
    log: log.child({ module: 'ai' }),
    keptPhotos: photos,
    panels,
    registry,
    engine: automations,
    history,
    activity,
  });
  // The assistant. It holds the other two rather than the other way round,
  // because delegation only goes one way: the assistant hands a job over, and
  // the agent it hands to knows nothing about it.
  const assistantChat = new AssistantChat({
    db,
    settings,
    events,
    runs: aiRuns,
    log: log.child({ module: 'ai' }),
    access,
    activity,
    registry,
    engine: automations,
    automationChat,
    panelChat,
    panels,
    history,
    keptPhotos: photos,
  });
  // The fortnight a transcript is kept for, kept on a clock rather than only
  // when somebody happens to begin a conversation (`ChatRuntime.startSweeping`).
  const stopChatSweeps = [automationChat, assistantChat, panelChat].map((chat) => chat.startSweeping());

  let radioPressure: RadioPressureWatch | undefined;

  // gethome studio's services on this machine, which go before anything of the
  // hub's own: the memory watch below stops them before a radio, and this
  // watches the card for the hub's next update. It asks a root script to stop
  // them and says so afterwards — the record first, so `GET /hub` answers it,
  // then the row and the frame. `memberId` is absent for the reason the radio
  // stand-down's is: nobody did this.
  const studioServices = new StudioServices({
    dataDir: config.DATA_DIR,
    log: log.child({ module: 'studio-services' }),
    onStopped: async (stop) => {
      await activity.record({
        kind: 'hub.services-stopped',
        message: studioServicesStoppedMessage(stop.reason),
        data: { reason: stop.reason, detail: stop.detail, units: stop.units },
      });
      events.emit('hubStatusChanged');
    },
  });

  // Somebody standing in front of a device: a Matter pairing in flight, or the
  // Zigbee network open for joining. Neither the radio watch's retry nor an
  // automatic update restarts the hub in the middle of one.
  const somebodyIsPairing = (): boolean => matter?.isCommissioning === true || permitJoin.state.active;

  // The hub updating itself, when its home has said it may. *Loaded* here,
  // before the API listens, so `GET /system/update` never answers "off" for a
  // hub that is on in the seconds after a boot; counting from boot, below;
  // and looking at the clock only once there is a home and its rules to stay
  // out of the way of.
  const autoUpdate = createAutoUpdater({
    dataDir: config.DATA_DIR,
    build,
    settings,
    timezone: () => settings.timezone,
    activity,
    events,
    rules: automations,
    busy: somebodyIsPairing,
    log: log.child({ module: 'update' }),
  });
  await autoUpdate.load();
  autoUpdate.start();

  // An update restarts this process, so the hub cannot write down how its own
  // update went while it is happening. The runner leaves the outcome in a file
  // — and writes it only *after* the hub is back, so this boot finds the run
  // still going and the watch keeps looking until it is not. Then it becomes
  // one line of the home's history — once, keyed on the run id, so a reboot a
  // month later doesn't re-announce it — and the hub's own updates hear a
  // rollback before that line is written. After the updater is loaded,
  // because a run the hub asked for by itself says so.
  const updateOutcomes = watchUpdateOutcomes({
    dataDir: config.DATA_DIR,
    activity,
    log: log.child({ module: 'update' }),
    ended: (run) => autoUpdate.runEnded(run),
    automaticRunId: () => autoUpdate.automaticRunId(),
  });
  updateOutcomes.start();

  // The devices that hold a broker account of their own. Built here rather
  // than left to the server so the list can be settled against the broker once
  // the API is up, and so its one timer is stopped with everything else.
  const mqttDeviceAccounts = new MqttDeviceAccounts({
    db,
    dataDir: config.DATA_DIR,
    events,
    reserved: [config.MQTT_USERNAME, config.MQTT_INTEGRATION_USERNAME],
    log: log.child({ module: 'mqtt-accounts' }),
  });

  const app = await buildServer({
    db,
    log,
    events,
    registry,
    favorites,
    access,
    pairing,
    activity,
    history,
    portraits,
    panels,
    cameras,
    settings,
    home: homeService,
    hubId: secret.hubId,
    version,
    dataDir: config.DATA_DIR,
    allowedHosts: config.EXTRA_ALLOWED_HOSTS,
    radioBudget: config.GETHOME_RADIO,
    // Late-bound on purpose: the API listens *before* the adapters start (so a
    // slow radio cannot hold port 8420 closed), and the watch needs to know
    // which radios came up. One indirection is cheaper than moving either.
    radioPressure: { pressure: () => radioPressure?.pressure() },
    studioServices,
    z2mDataDir: config.Z2M_DATA_DIR,
    zigbeeEnvFile: config.ZIGBEE_ENV_FILE,
    mqtt: {
      url: config.MQTT_URL,
      username: config.MQTT_USERNAME,
      password: config.MQTT_PASSWORD,
      integrationUsername: config.MQTT_INTEGRATION_USERNAME,
      integrationPassword: config.MQTT_INTEGRATION_PASSWORD,
      publicHost: config.MQTT_PUBLIC_HOST,
      baseTopic: config.Z2M_BASE_TOPIC,
    },
    permitJoin,
    aiRuns,
    automations,
    automationStore,
    // Constructed unconditionally and costing nothing until somebody opens a
    // chat: no client, no prompt and no vendor SDK is loaded until the first
    // message, which is `lazy.ts`'s seam one module over.
    automationChat,
    assistantChat,
    panelChat,
    photos,
    roomPictures,
    mappings: new MappingLibrary({
      db,
      settings,
      registry,
      log: log.child({ module: 'ai' }),
      runs: aiRuns,
      ...(zigbee ? { zigbee } : {}),
    }),
    autoUpdate,
    ...(build ? { build } : {}),
    ...(matter ? { matter } : {}),
    ...(zigbee ? { zigbee } : {}),
    mqttDeviceAccounts,
    ...(mqttObserver ? { mqttObserver } : {}),
  });

  // Listen *before* the adapters start. Starting them first meant a broker that
  // wasn't up yet, or matter.js opening its storage on a slow SD card, held the
  // API closed — and with it the installer's health check and the claim. The
  // hub has always been designed to run with no devices and no radios; this
  // makes the boot match that.
  await app.listen({ port: config.PORT, host: config.BIND_ADDRESS });
  log.info(
    `API listening on ${config.BIND_ADDRESS}:${config.PORT} (hub ${secret.hubId}).`,
  );

  // After the API is up, and not awaited: it writes one small file when the
  // broker's accounts and the table have parted, and nothing about starting
  // the hub waits on a broker. It never throws.
  void mqttDeviceAccounts.reconcile();

  let mdns: MdnsAdvertiser | null = null;
  if (config.MDNS) {
    mdns = new MdnsAdvertiser({
      hubId: secret.hubId,
      hubName: homeService.name,
      port: config.PORT,
      version,
      backend: config.MDNS_BACKEND,
      servicesDir: config.AVAHI_SERVICES_DIR,
      log: log.child({ module: 'mdns' }),
    });
    try {
      await mdns.start(pairing.claimed);
    } catch (error) {
      log.warn({ err: error }, 'mDNS advertisement failed — discovery by address still works.');
    }
    // The TXT record used to say `claimed=0` until the next restart, which is
    // how a claimed hub kept advertising itself as available to claim.
    pairing.onClaimed = () => mdns?.updateClaimed(true);
  }

  // A rename has to reach the network too, or the hub answers to its new name
  // over HTTP and advertises its old one until the next restart. Set after the
  // advertiser exists; a rename in the milliseconds before this is covered by
  // `start()` publishing whatever the name is by then.
  homeService.onRenamed = (name) => {
    log.info({ name }, 'Hub renamed.');
    void mdns?.updateName(name);
  };

  void registry
    .start()
    // Automations begin once the home is loaded and the radios have had their
    // turn — never before, or the first thing a rule would react to is the
    // hub finding out what it owns.
    .then(() => automations.start())
    .catch((error) => {
      log.error({ err: error }, 'Device registry failed to start.');
    })
    // The hub's own updates look at the clock once the rules are running,
    // because the rules are what an update has to stay out of the way of —
    // and look even where the home failed to load, since an update is how a
    // hub gets past a build that cannot load it. With the switch off a look
    // is one comparison, and the switch can be turned on at any time without
    // a restart.
    .finally(() => autoUpdate.startLooking());

  // A hub asked to run both radios on a board measured for one is watched, and
  // hands a radio back itself if the board really does run out. Started
  // unconditionally and idle on every hub that is not in that position — the
  // tick is a mode read and returns, and the timer is `unref`ed — because the
  // alternative is deciding here, once, something that changes while the
  // process runs: a coordinator plugged in an hour from now is exactly how a
  // hub arrives at running two radios without anybody restarting it.
  radioPressure = createRadioPressureWatch({
    dataDir: config.DATA_DIR,
    radioBudget: config.GETHOME_RADIO,
    radiosLive: () => ({ zigbee: zigbee?.connected ?? false, matter: matter !== undefined }),
    // Somebody standing in front of a device. Only the retry waits for it: a
    // hub that restarted itself mid-pairing would take the pairing with it,
    // for a trial that had no reason to happen in that particular minute.
    busy: somebodyIsPairing,
    log: log.child({ module: 'radio' }),
    onStandDown: async (record) => {
      // Both, in this order, and both before the mode is written: the frame is
      // what the app on the sofa finds out from, and the row is what somebody
      // reads on Thursday wondering why half the house went quiet on Tuesday.
      // `memberId` is deliberately absent — nobody did this.
      await activity.record({
        kind: 'hub.radio-stood-down',
        message:
          record.reason === 'out-of-memory'
            ? 'The hub went back to one radio: this board ran out of memory running both.'
            : 'The hub went back to one radio: this board was running short of memory.',
        data: {
          reason: record.reason,
          ...(record.detail !== undefined ? { detail: record.detail } : {}),
          count: record.count,
        },
      });
      events.emit('hubStatusChanged');
    },
    onRestore: async (record) => {
      // Its own row and its own kind, because it is the opposite news: the
      // stand-down row says the home got smaller and nobody asked, and this
      // one says the hub is giving back what it took. A feed that showed only
      // the first would read as a hub that keeps taking things away.
      await activity.record({
        kind: 'hub.radio-restored',
        message: 'The hub is trying both radios again — this board has restarted since it stopped.',
        data: { attempt: record.autoRetries, count: record.count },
      });
      events.emit('hubStatusChanged');
    },
    // Pressure is news on every board, so this reaches every app whatever the
    // hardware — on a Pi 5 it is the *whole* of what the hub does about it.
    onPressure: () => events.emit('hubStatusChanged'),
    // Studio's services go first: a starved board stops them before it hands
    // a radio back, and the radio follows only if it is still short after.
    studioServices,
  });
  radioPressure.start();
  // The card, every few minutes — and any answer the root script gave while
  // the hub was restarting, written down and said now.
  studioServices.start();

  const stopping = { value: false };
  const shutdown = async (signal: string) => {
    if (stopping.value) return;
    stopping.value = true;
    log.info(`${signal} received, shutting down…`);
    permitJoin.stop();
    mqttDeviceAccounts.stop();
    radioPressure?.stop();
    studioServices.close();
    updateOutcomes.stop();
    photos.stop();
    for (const stop of stopChatSweeps) stop();
    // Before the database closes: the hour being counted is written here.
    await autoUpdate.stop().catch(() => {});
    await automations.stop().catch(() => {});
    await mdns?.stop().catch(() => {});
    await app.close().catch(() => {});
    await mqttObserver?.stop().catch(() => {});
    await registry.stop().catch(() => {});
    // Before `close()`: the bucket being filled right now has never been
    // written, and this is the one chance it gets.
    await history.stop().catch(() => {});
    try {
      close();
    } catch {
      // Already closed, or never opened.
    }
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((error) => {
  console.error('Fatal:', error);
  process.exit(1);
});
