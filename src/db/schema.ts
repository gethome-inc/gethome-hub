import { randomUUID } from 'node:crypto';
import { index, integer, primaryKey, real, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';

/**
 * The hub's store is a single SQLite file (`<data>/hub.db`).
 *
 * It used to be Postgres, which cost a second daemon, a TCP connection pool
 * and — with stock `shared_buffers` — more memory than the hub itself on a
 * 512 MB Raspberry Pi. Nothing here needed a server: one process writes, the
 * reads are small and local, and there is not a transaction in the codebase.
 *
 * Three conventions carry over from the Postgres schema and must stay, because
 * the column names are the wire contract with the GetHome apps:
 *  - ids are uuid *text*, generated in JS (`randomUUID`) rather than by
 *    `gen_random_uuid()`;
 *  - JSON columns are text in `json` mode — drizzle serialises on the way in
 *    and parses on the way out, so callers see the same objects as before;
 *  - timestamps are integer milliseconds in `timestamp_ms` mode, which still
 *    hands JavaScript a `Date`, so `JSON.stringify` still emits ISO-8601.
 */

const uuidPk = () =>
  text('id')
    .primaryKey()
    .$defaultFn(() => randomUUID());

const createdAt = (column = 'created_at') =>
  integer(column, { mode: 'timestamp_ms' })
    .notNull()
    .$defaultFn(() => new Date());

/**
 * One hub hosts exactly one home — sharing means granting members access to
 * this hub. The single `home` row is created at first boot.
 */
export const home = sqliteTable('home', {
  id: uuidPk(),
  name: text('name').notNull(),
  createdAt: createdAt(),
});

/**
 * The optional layer above rooms: "Upstairs", "Garden", "Guest house".
 *
 * Deliberately a *zone* rather than a floor. A room with no zone is the normal
 * case — a flat has no floors, and a garage isn't one either — where a room
 * with no *floor* reads as missing data somebody should go and fill in. It is
 * also Apple Home's own word (`HMZone`), which matters because the GetHome app
 * mirrors Apple Homes beside hub homes and both have to use one vocabulary.
 */
export const zones = sqliteTable('zones', {
  id: uuidPk(),
  name: text('name').notNull(),
  sortOrder: integer('sort_order').notNull().default(0),
  createdAt: createdAt(),
});

export const rooms = sqliteTable('rooms', {
  id: uuidPk(),
  name: text('name').notNull(),
  /**
   * Null is a room that belongs to no zone — the ordinary case, not a gap.
   *
   * **No `onDelete` action, and the route does that work instead.** SQLite
   * cannot attach a referential action to a column added by `ALTER TABLE`, and
   * the usual workaround — rebuild the table — is unsafe here: drizzle runs
   * migrations inside a transaction, `PRAGMA foreign_keys=OFF` is a no-op
   * inside one, and dropping `rooms` with enforcement on fires
   * `devices.room_id`'s own set-null, quietly emptying every room in the home
   * on upgrade. So `DELETE /zones/:id` clears this column first, and the plain
   * foreign key stays as the backstop that refuses if it ever forgets to.
   */
  zoneId: text('zone_id').references(() => zones.id),
  /**
   * How the apps draw this room: a glyph token and a palette token.
   *
   * Both are the *house's*, exactly like the room's name — everybody who opens
   * the home sees the same kitchen, in the same colour — which is the whole
   * reason they are here rather than in each phone's own storage.
   *
   * **Null means "you decide", and that is the ordinary state.** The apps
   * derive a glyph from the name (a room called Garage draws a car) and hand
   * out colours in turn, so a room nobody has styled has no rows to write and
   * keeps whatever the app would have chosen anyway. A value here is somebody
   * having overruled that, and it wins from then on.
   *
   * The hub deliberately does **not** validate the vocabulary. Which glyphs
   * exist and what "sky" looks like belong to the apps; an allowlist here
   * would mean a hub upgrade every time one of them adds a colour, and the
   * cost of a token an app doesn't know is that it falls back to the derived
   * look — which is where the room started.
   */
  icon: text('icon'),
  accent: text('accent'),
  sortOrder: integer('sort_order').notNull().default(0),
  createdAt: createdAt(),
});

export const devices = sqliteTable(
  'devices',
  {
    id: uuidPk(),
    /** Owning protocol adapter: zigbee | mqtt | matter. */
    adapter: text('adapter').notNull(),
    /** Adapter-scoped stable id: IEEE address, MQTT device id, Matter node id. */
    externalId: text('external_id').notNull(),
    vendor: text('vendor'),
    model: text('model'),
    name: text('name').notNull(),
    roomId: text('room_id').references(() => rooms.id, { onDelete: 'set null' }),
    /**
     * **Legacy, and kept only so a rollback still boots.** A favorite is one
     * person's pin, not a property of the home — see `deviceFavorites` — so
     * nothing reads this column any more. It is maintained as the *union* of
     * everybody's pins, because `install.sh` flips back to the previous release
     * when a new build fails its health check, and by then this migration has
     * already run: a dropped column would meet an older build that selects it
     * on every `GET /devices` and turn a routine rollback into a dead hub.
     * Dropping it belongs to a release nobody would roll back across.
     */
    favorite: integer('favorite', { mode: 'boolean' }).notNull().default(false),
    online: integer('online', { mode: 'boolean' }).notNull().default(true),
    /** Set when automatic (static or AI) mapping was incomplete. */
    needsReview: integer('needs_review', { mode: 'boolean' }).notNull().default(false),
    /**
     * How this device came to be understood — `DeviceRecognition` as JSON.
     *
     * `needsReview` is the *verdict* and was the only thing recorded, so the
     * apps could say "something is missing" and never which layer had placed
     * the device or which properties were left over. Kept on the row rather
     * than asked of the adapter, so it survives a restart and costs no
     * round-trip on `GET /devices`.
     */
    recognition: text('recognition', { mode: 'json' }),
    /**
     * Somebody in the home saying this one being offline is fine.
     *
     * Unplugging a heater for the summer is not a fault, and the apps had no
     * way to be told so: the dashboard counted it, put a red triangle over the
     * home and went on doing it until the thing was plugged back in. This is
     * the answer, and it is on the **device row** rather than in a phone,
     * because it is a fact about the house in exactly the way the device's
     * name is — one person unplugs the heater and nobody else should go on
     * being told the home needs looking at.
     *
     * Epoch ms rather than a boolean: "since when" is the question somebody
     * asks in September about a socket they silenced in May, and it costs the
     * same column.
     *
     * **Cleared when the device is reachable again** (`reachabilityChanged`),
     * which is what ties it to *this* absence rather than to the device: a
     * thing that comes back and goes again is a new event and is asked about
     * again. The member id and name follow `device_portraits`' rule — an
     * `ALTER TABLE` column gets no `ON DELETE` action in SQLite, so the id may
     * point at somebody long removed and the name is what is actually drawn.
     */
    offlineExpectedAt: integer('offline_expected_at'),
    offlineExpectedBy: text('offline_expected_by'),
    offlineExpectedByName: text('offline_expected_by_name'),
    createdAt: createdAt(),
  },
  (table) => [uniqueIndex('devices_adapter_external_id').on(table.adapter, table.externalId)],
);

export const endpoints = sqliteTable(
  'endpoints',
  {
    id: uuidPk(),
    deviceId: text('device_id')
      .notNull()
      .references(() => devices.id, { onDelete: 'cascade' }),
    endpointId: integer('endpoint_id').notNull(),
    deviceKind: text('device_kind').notNull(),
    /** CapabilityKind[] as JSON. */
    capabilities: text('capabilities', { mode: 'json' }).notNull(),
    primaryCapability: text('primary_capability').notNull(),
    /** Latest canonical EndpointState as JSON — survives restarts. */
    state: text('state', { mode: 'json' }).notNull(),
    updatedAt: createdAt('updated_at'),
  },
  (table) => [uniqueIndex('endpoints_device_endpoint').on(table.deviceId, table.endpointId)],
);

/**
 * Who has pinned what — one row per (device, member).
 *
 * Favorites used to be a boolean on the device row, which made them a property
 * of the *home*: one person pinning the kettle put it on the dashboard of
 * everybody who lived there, and unpinning it took it off theirs. Names and
 * rooms are shared because they describe the house; a favorite describes a
 * person, so it is keyed by member and travels with them. Both foreign keys
 * cascade, so a removed device or a departing member takes their pins with
 * them (`foreign_keys = ON`, see `db/client.ts`).
 */
export const deviceFavorites = sqliteTable(
  'device_favorites',
  {
    deviceId: text('device_id')
      .notNull()
      .references(() => devices.id, { onDelete: 'cascade' }),
    memberId: text('member_id')
      .notNull()
      .references(() => members.id, { onDelete: 'cascade' }),
    createdAt: createdAt(),
  },
  (table) => [uniqueIndex('device_favorites_device_member').on(table.deviceId, table.memberId)],
);

/**
 * A named set of permissions — what a role is allowed to do in this home.
 *
 * Roles are the *house's*, exactly like room names: everybody who opens the
 * home sees the same Guest, so they are rows here rather than a preference on
 * anybody's phone. Three ship built in (`owner`, `member`, `guest`) and the
 * home can add its own.
 *
 * **`permissions` is a JSON array rather than a join table**, for the reason
 * `endpoints.capabilities` is one: a home has a handful of roles and the
 * catalog is a dozen keys, the set is only ever read whole, and this runs on
 * an SD card where a join per authenticated request is a cost with nothing to
 * show for it. `core/access.ts` holds the whole table in memory anyway.
 *
 * **The owner's row is never consulted.** `AccessService.can` answers `true`
 * for the owner without reading `permissions`, which is what makes a hub
 * impossible to lock out of and what gives a future permission to the owner
 * automatically. The row exists so an app can draw the word "Owner"; editing
 * or deleting it is refused.
 */
export const roles = sqliteTable('roles', {
  id: uuidPk(),
  /**
   * The stable handle: `owner`, `member`, `guest`, or a minted one for a role
   * somebody in the home created. Names are renameable and translated; this
   * is what code compares against, and only ever for the three built-ins.
   */
  key: text('key').notNull().unique(),
  name: text('name').notNull(),
  /** Built-in roles cannot be deleted, and `owner` cannot be edited either. */
  builtin: integer('builtin', { mode: 'boolean' }).notNull().default(false),
  /**
   * `PermissionKey[]` as JSON.
   *
   * A key this build has never heard of is **ignored on read** — a role row
   * written by a newer build, met after `install.sh` rolled back to this one,
   * must not make `can()` throw or the role unreadable, and a permission this
   * build cannot enforce is one it must not claim to. The row keeps it, so
   * rolling forward restores it.
   *
   * It *is* dropped on write, and that asymmetry is the safer half of a real
   * trade: keeping unknown keys through an edit would mean a home that
   * revoked something on the older build finds it granted again the moment the
   * newer one comes back, with the matrix having said otherwise the whole
   * time. Losing a grant is visible and one tap to redo; a revoke that quietly
   * did not happen is neither.
   */
  permissions: text('permissions', { mode: 'json' }).notNull(),
  sortOrder: integer('sort_order').notNull().default(0),
  createdAt: createdAt(),
});

export const members = sqliteTable('members', {
  id: uuidPk(),
  name: text('name').notNull(),
  /**
   * **Legacy, and kept for the same reason `devices.favorite` is.** The role
   * is `roleId` now; this column is maintained as `'owner'` for the owner and
   * `'member'` for everybody else. `install.sh` rolls back to the previous
   * release when a build fails its health check — by which time this migration
   * has run — and that build reads this column on *every authenticated
   * request*. Dropping it would turn a routine rollback into a hub where
   * nobody can sign in.
   *
   * An older build therefore reads a guest as a member, which is more
   * permissive than the home asked for and lasts only as long as the failed
   * update. That is the honest trade: the alternative is a dead hub.
   */
  role: text('role').notNull(),
  /**
   * Which role this member holds.
   *
   * **Nullable, and with no `onDelete` action — both are forced.** SQLite
   * cannot `ADD COLUMN … NOT NULL` without a SQL-level default (drizzle's
   * `$defaultFn` runs in JS), and it cannot attach a referential action to a
   * column added by `ALTER TABLE` at all — the same pair of constraints that
   * shaped `rooms.zone_id`. So `DELETE /roles/:id` does that work by refusing
   * while a role still has members, and the plain foreign key is the backstop
   * that refuses if it ever forgets to. A null here resolves through `role`
   * above, which is what a row written by an older build looks like.
   */
  roleId: text('role_id').references(() => roles.id),
  createdAt: createdAt(),
});

export const tokens = sqliteTable('tokens', {
  id: uuidPk(),
  memberId: text('member_id')
    .notNull()
    .references(() => members.id, { onDelete: 'cascade' }),
  /** sha256 hex of the opaque bearer token; the plaintext is never stored. */
  tokenHash: text('token_hash').notNull().unique(),
  deviceName: text('device_name'),
  createdAt: createdAt(),
  lastUsedAt: integer('last_used_at', { mode: 'timestamp_ms' }),
});

/**
 * A member's keys for their own software — a script, a bridge, an AI agent.
 *
 * **A table of its own, not more rows in `tokens`, and the reason is the
 * rollback.** `install.sh` puts the previous release back when a build fails
 * its health check, by which time this table exists — and that build has never
 * heard of it. Here, it ignores the table and every key fails closed: a 401,
 * the integration stops, nothing is done. As rows in `tokens` the older build
 * would have accepted each key as the member's own token, with none of the
 * narrowing below — a read-only key quietly able to do everything its member
 * can, for as long as the failed update lasted.
 *
 * A key carries its member's authority, narrowed: `control` and `permissions`
 * are what it was *given*, and what it may actually do is asked live against
 * the member's role on every request (`AccessService.canThrough`), so a person
 * moved to a smaller role narrows their keys at once. The cascade is real —
 * this is a `CREATE TABLE`, so SQLite accepts the action — and removing a
 * member takes their keys with the row.
 *
 * Only the sha256 of the secret is stored, like a token's; `hint` is its last
 * four characters, which is what lets a person tell two keys apart without the
 * hub keeping anything that would let somebody use one.
 */
export const apiKeys = sqliteTable(
  'api_keys',
  {
    id: uuidPk(),
    memberId: text('member_id')
      .notNull()
      .references(() => members.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    /** sha256 hex of the whole secret, prefix included. */
    keyHash: text('key_hash').notNull().unique(),
    hint: text('hint').notNull(),
    /** Whether it may work the home — commands, scenes, modes, favorites. */
    control: integer('control', { mode: 'boolean' }).notNull().default(false),
    /**
     * `PermissionKey[]` as JSON — the grantable permissions it was given.
     * Written explicitly on every insert rather than defaulted, and read back
     * through the same allowlist, so a key a newer build wrote is never read
     * as holding more than this build would grant.
     */
    permissions: text('permissions', { mode: 'json' }).notNull(),
    createdAt: createdAt(),
    /** Null is a key that does not expire. */
    expiresAt: integer('expires_at', { mode: 'timestamp_ms' }),
    /**
     * When and from where it was last used — written at most hourly per key,
     * for the reason `tokens.last_used_at` is: every request through a key
     * would otherwise be a row write on an SD card. The hub holds the exact
     * answer in memory and serves that.
     */
    lastUsedAt: integer('last_used_at', { mode: 'timestamp_ms' }),
    lastUsedFrom: text('last_used_from'),
  },
  (table) => [index('api_keys_member').on(table.memberId)],
);

/**
 * A device's own account on the hub's MQTT broker (`core/mqtt-device-accounts.ts`).
 *
 * One row per device id on the MQTT convention — the id is the broker
 * username, which is what lets one static ACL line confine every account to
 * its own topics. **The password is not here**: the row keeps the broker's own
 * hash of it, in the form mosquitto's password file holds, and that is the
 * whole of what the hub writes down.
 *
 * A table of its own, and a new one, so the build before this never reads it:
 * `install.sh` rolls back after the migration has run, and that build simply
 * never asks. The accounts it leaves on the broker keep working until a newer
 * build manages them again.
 */
export const mqttDeviceAccounts = sqliteTable('mqtt_device_accounts', {
  /** The device's id on the MQTT convention, and its broker username. */
  deviceId: text('device_id').primaryKey(),
  /** `$7$<rounds>$<salt>$<hash>` — PBKDF2-SHA512, as mosquitto stores it. */
  passwordHash: text('password_hash').notNull(),
  /**
   * The project this device is a part of, when whoever set it up said so: the
   * one `gethome/project/<key>/…` branch its account may use. Null is a device
   * with no project topics at all.
   */
  projectKey: text('project_key'),
  /**
   * Who asked for it. Set null when that member leaves — a board stays in the
   * home after the person who joined it has gone — which is why the name is
   * kept beside it: "who gave this board its account" has to outlive the row
   * it points at.
   */
  memberId: text('member_id').references(() => members.id, { onDelete: 'set null' }),
  memberName: text('member_name').notNull(),
  createdAt: createdAt(),
});

export const invites = sqliteTable('invites', {
  id: uuidPk(),
  /** sha256 hex of the 8-digit invite code. */
  codeHash: text('code_hash').notNull(),
  /** Legacy mirror of `roleId`, kept for rollback — see `members.role`. */
  role: text('role').notNull().default('member'),
  /** Which role the person claiming this code joins as. Null = `member`. */
  roleId: text('role_id').references(() => roles.id),
  /**
   * Who this code is *for*, when it is a **sign-in code** rather than an
   * invite — the one field that tells the two apart.
   *
   * Null is the ordinary invite: claiming it inserts a member. A value here
   * means claiming it issues another token for the member already named, so a
   * second phone, or one whose app was deleted and installed again, comes back
   * as **the same person** — with their AI conversations, their line in the
   * activity log and their own favorites still theirs. Without it every
   * arrival was a new row and all of that was left behind on a member nobody
   * could sign in as again.
   *
   * **Nullable, and with no `onDelete` action — both are forced**, exactly as
   * on `members.role_id` and `rooms.zone_id`: SQLite cannot `ADD COLUMN … NOT
   * NULL` without a SQL-level default, and it cannot attach a referential
   * action to a column added by `ALTER TABLE` at all. So the routes that
   * delete a member drop the codes minted for them first — the
   * `invites.role_id` rule, and for the same reason: a code whose member is
   * gone means nothing, and the raw foreign key would otherwise turn removing
   * somebody into a 500.
   *
   * `role`/`roleId` beside it mirror the role that member *holds* when the
   * code is minted. Nothing reads them on this path — the member already has a
   * role — but `install.sh` rolls back to the previous release when a build
   * fails its health check, and that build has never heard of this column: it
   * would admit the holder as a new member, which is the behaviour this change
   * replaces, and the mirror at least admits them at the right level.
   */
  memberId: text('member_id').references(() => members.id),
  createdBy: text('created_by').references(() => members.id, { onDelete: 'set null' }),
  expiresAt: integer('expires_at', { mode: 'timestamp_ms' }).notNull(),
  usedBy: text('used_by').references(() => members.id, { onDelete: 'set null' }),
  createdAt: createdAt(),
});

export const activity = sqliteTable('activity', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  at: createdAt('at'),
  memberId: text('member_id').references(() => members.id, { onDelete: 'set null' }),
  deviceId: text('device_id').references(() => devices.id, { onDelete: 'set null' }),
  kind: text('kind').notNull(),
  message: text('message').notNull(),
  data: text('data', { mode: 'json' }),
});

/**
 * One recorded quantity: this device's temperature, that plug's power.
 *
 * A dictionary rather than three columns repeated on every sample — the whole
 * point of the split. A week of one series is 2 016 rows; carrying the uuid,
 * the endpoint and the word "temperature" on each of them would be more bytes
 * of *identity* than of readings, on a machine whose disk is an SD card.
 *
 * `id` is an autoincrement integer for the same reason: it is the first half
 * of every `history` row's key, and a uuid there would cost 36 bytes per
 * sample where a varint costs one or two.
 *
 * The cascade is real here, unlike `rooms.zone_id` — these are new
 * `CREATE TABLE`s rather than columns bolted on with `ALTER TABLE`, so SQLite
 * accepts a referential action and a removed device takes its history with it.
 */
export const historySeries = sqliteTable(
  'history_series',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    deviceId: text('device_id')
      .notNull()
      .references(() => devices.id, { onDelete: 'cascade' }),
    endpointId: integer('endpoint_id').notNull(),
    /** `HistoryKind` — `temperature`, `humidity`, `power`… see `core/history.ts`. */
    kind: text('kind').notNull(),
    createdAt: createdAt(),
  },
  (table) => [
    uniqueIndex('history_series_device_endpoint_kind').on(
      table.deviceId,
      table.endpointId,
      table.kind,
    ),
  ],
);

/**
 * What a series did, five minutes at a time.
 *
 * **One row per bucket, never one per report.** This is the `STATE_FLUSH_MS`
 * rule from `core/registry.ts` carried into storage: a power meter reports
 * every few seconds, forever, and a table that took a row each time would put
 * tens of thousands of writes a day onto a card for one device. Readings are
 * accumulated in memory (`core/history.ts`) and one bucket lands as one row.
 *
 * `min`/`max` are what the chart's band is drawn from and `sum`/`n` are what
 * its line is: the average is computed on read rather than stored, because a
 * *stored* average cannot be merged — and merging is exactly what the write
 * has to do when a hub restarts inside a bucket it had already half written.
 *
 * Values are **integers in the canonical wire units** (centi-°C, centi-%, mW,
 * ppm, %), so a sample costs a varint or two and no conversion happens between
 * here and the app. The two quantities the wire carries as floats get an
 * explicit scale, documented with `HISTORY_KINDS`.
 *
 * The migration declares this `WITHOUT ROWID`, which drizzle has no way to
 * express: the table then *is* its own index on `(series_id, bucket)` — no
 * rowid, no second b-tree to keep, and a chart's week of one series is one
 * contiguous range scan. Roughly 20 bytes a row all in.
 */
export const history = sqliteTable(
  'history',
  {
    seriesId: integer('series_id')
      .notNull()
      .references(() => historySeries.id, { onDelete: 'cascade' }),
    /** `floor(epochMs / BUCKET_MS)` — see `core/history.ts`. */
    bucket: integer('bucket').notNull(),
    min: integer('min').notNull(),
    max: integer('max').notNull(),
    /** Running total and count, so buckets merge and the average is exact. */
    sum: integer('sum').notNull(),
    n: integer('n').notNull(),
  },
  (table) => [primaryKey({ columns: [table.seriesId, table.bucket] })],
);

export const aiMappings = sqliteTable(
  'ai_mappings',
  {
    id: uuidPk(),
    adapter: text('adapter').notNull(),
    vendor: text('vendor'),
    model: text('model'),
    /** sha256 of the canonicalized exposes/definition JSON — the cache key. */
    exposesHash: text('exposes_hash').notNull(),
    /** MappingDescriptor as JSON. */
    descriptor: text('descriptor', { mode: 'json' }).notNull(),
    /** generated | verified | rejected */
    status: text('status').notNull().default('generated'),
    /**
     * Where the descriptor came from: `ai` (the mapping agent) or `imported`
     * (a file somebody uploaded). Separate from `status`, which says whether
     * it is *usable* — an imported descriptor can be rejected and an
     * AI-generated one can be perfect, and the apps need to say which is which
     * when they offer to have the agent repair it.
     */
    source: text('source').notNull().default('ai'),
    /** Why a rejected descriptor was rejected — `string[]` as JSON. Kept so a
     *  failed import can be explained, and handed to the agent to repair. */
    problems: text('problems', { mode: 'json' }),
    /**
     * What the run that wrote the descriptor thought a panel would add to such
     * a device's page (`PanelAdvice`), or null. A column of its own because the
     * descriptor is a strict document the build before this one has to read.
     */
    panel: text('panel', { mode: 'json' }),
    provider: text('provider'),
    createdAt: createdAt(),
    /**
     * Nullable, and it has to be: SQLite cannot `ADD COLUMN … NOT NULL`
     * without a SQL-level default, and drizzle's `$defaultFn` runs in JS. Null
     * on a row written before this column existed, which reads correctly as
     * "never touched since" — callers fall back to `createdAt`.
     */
    updatedAt: integer('updated_at', { mode: 'timestamp_ms' }),
  },
  (table) => [uniqueIndex('ai_mappings_adapter_hash').on(table.adapter, table.exposesHash)],
);

/**
 * What the mapping agent did, one row per run.
 *
 * A *summary*, never a transcript: the searches it made, the pages it read,
 * what it submitted and why that was refused. Enough for an owner to see where
 * their money went and why a device is or isn't understood, without storing
 * model prose on an SD card. Pruned to `RETAIN_RUNS` — see `core/ai-runs.ts`.
 */
export const aiRuns = sqliteTable('ai_runs', {
  id: uuidPk(),
  at: createdAt('at'),
  /** map | repair */
  kind: text('kind').notNull(),
  adapter: text('adapter').notNull(),
  vendor: text('vendor'),
  model: text('model'),
  exposesHash: text('exposes_hash').notNull(),
  /** Which model ran it — `claude-…` or `gpt-…`, depending on the provider. */
  modelId: text('model_id'),
  /** anthropic | openai. Absent on rows written before the second provider. */
  provider: text('provider'),
  /** Whether the run produced a mapping the hub accepted. */
  ok: integer('ok', { mode: 'boolean' }).notNull().default(false),
  costUsd: real('cost_usd'),
  turns: integer('turns'),
  durationMs: integer('duration_ms'),
  errorKind: text('error_kind'),
  errorMessage: text('error_message'),
  /**
   * The rule an `automate` run produced, when it produced one.
   *
   * Additive and nullable so the AI spend page stays **one** list: a device
   * recognition and a conversation that wrote an automation are both "what the
   * home spent on AI", and splitting them into two tables would mean two
   * screens answering one question. A mapping run leaves it null and an
   * `automate` run leaves `exposes_hash` empty, which is the honest reading of
   * a column that is about a device model.
   */
  automationId: text('automation_id'),
  /**
   * The picture a `portrait` run produced, when it produced one.
   *
   * The `automation_id` argument applied to the third thing that spends money:
   * a device recognition, a conversation and a portrait are all "what the home
   * spent on AI", so they are one list rather than three screens. Null on a
   * draw that failed, which is the honest reading — and a `portrait` row leaves
   * `exposes_hash` empty for the reason an `automate` one does, that column
   * being about a device model.
   */
  portraitId: text('portrait_id'),
  /**
   * The conversation this run belongs to, for an `automate` row.
   *
   * **Without it a conversation's own spend was unattributable.** The model,
   * the provider and the cost were all recorded — and linked to nothing a
   * person could point at: `automation_id` is null for a chat that never
   * submitted, and a conversation the hub *revived* writes a row per
   * incarnation, so even a successful one could not be totalled. Reading
   * "what did this cost, and what wrote it" back for one chat is a `where`
   * on this column and a `sum`.
   *
   * Nullable and additive, like `automation_id`: a mapping run has no session,
   * and rows written before this column stay readable.
   */
  sessionId: text('session_id'),
  /**
   * How hard the model was asked to work — `low` · `medium` · `high`.
   *
   * Recorded rather than derived, for the reason `provider`/`model_id` are:
   * this is a log of what *ran*, and every one of those is a setting that
   * moves. A spoken round is `low` where a typed one is `medium`
   * (`ChatTurnContext.effort`), and reading a slow answer back next week
   * without it leaves the one question worth asking — *was it thinking, or was
   * it the network?* — unanswerable. Null where the idea does not apply: a
   * portrait is an image model, and a `voice` row is the meter on the line
   * rather than a generation.
   */
  effort: text('effort'),
  /**
   * How the person reached the agent — `voice` · `typed`.
   *
   * `kind` says *which* agent spent the money and this says how it was asked,
   * which `kind` cannot: a spoken request is an ordinary `assist` row, so
   * without this the two halves of the same conversation are
   * indistinguishable in the ledger — and they are the two halves that behave
   * differently, one being answered at a lower effort while a meter runs on
   * the line beside it. Null where nobody asked: a mapping run, a portrait.
   */
  via: text('via'),
  /** `AgentStep[]` as JSON. */
  steps: text('steps', { mode: 'json' }).notNull(),
});

/**
 * What was actually said to a provider, round by round, for the runs somebody
 * asked to have recorded.
 *
 * `ai_runs` is a **summary** — searches, pages, submissions — and that is what
 * every run writes, forever, because model prose on an SD card is the write
 * amplification the rest of this store is arranged to avoid. This table is the
 * exception, and three things keep it affordable. It is written **only while
 * `ai_record_exchanges` is on**, so a hub nobody is debugging holds nothing.
 * It holds the round's **main data** rather than its bodies — a labelled,
 * excerpted part per thing sent or received, never the request as it went out,
 * which for a 40-turn loop would mean writing the same 9.9 KB system prompt
 * forty times. And it is bounded at **both ends**, seven days and a row cap,
 * whichever bites first — the two-bounds rule the activity log and the reading
 * history both follow.
 *
 * `run_id` cascades: this table was created with the foreign key rather than
 * gaining it by `ALTER TABLE`, so SQLite will accept the action and a pruned
 * run takes its rounds with it. See `core/ai-runs.ts`.
 */
export const aiRunExchanges = sqliteTable('ai_run_exchanges', {
  id: uuidPk(),
  runId: text('run_id')
    .notNull()
    .references(() => aiRuns.id, { onDelete: 'cascade' }),
  /** 1-based, in the order the rounds happened. */
  seq: integer('seq').notNull(),
  at: createdAt('at'),
  durationMs: integer('duration_ms'),
  /** anthropic | openai, and the model of theirs that answered — recorded per
   *  round rather than per run, because a run can be retried against another. */
  provider: text('provider').notNull(),
  modelId: text('model_id').notNull(),
  status: integer('status'),
  ok: integer('ok', { mode: 'boolean' }).notNull().default(false),
  inputTokens: integer('input_tokens'),
  outputTokens: integer('output_tokens'),
  /** `ExchangePart[]` as JSON — what this turn added to the request. */
  sent: text('sent', { mode: 'json' }).notNull(),
  /** `ExchangePart[]` as JSON — what came back, or the refusal. */
  received: text('received', { mode: 'json' }).notNull(),
}, (table) => ({
  // Every read of this table is "the rounds of one run", and every prune is
  // "the rounds of runs that are gone" — both a prefix of this key.
  byRun: index('ai_run_exchanges_run_idx').on(table.runId, table.seq),
}));

/**
 * A device's AI-drawn portraits — the picture the apps float on its page.
 *
 * A portrait is the *house's*, exactly like a room's icon: everybody in the
 * home should see the same kettle, so it is a row here rather than a file on
 * whoever generated it. The image itself is **not** in this table — a 1024²
 * transparent PNG is a megabyte or two, and putting that through the WAL on
 * every checkpoint is the write amplification the whole store is arranged to
 * avoid. The bytes live at `<data>/portraits/<device>/<id>.png`; this row is
 * the record of them, and the file is deleted with it.
 *
 * `selected` is which one the apps draw. **No row selected while portraits
 * exist is a state, not an absence**: it means somebody chose the procedural
 * sphere over every picture they have, which is a per-home preference the apps
 * already had and would otherwise need a column of its own to express.
 */
export const devicePortraits = sqliteTable(
  'device_portraits',
  {
    id: uuidPk(),
    deviceId: text('device_id')
      .notNull()
      .references(() => devices.id, { onDelete: 'cascade' }),
    at: createdAt('at'),
    /** Size of the stored PNG, so the hub can bound its own disk without stat-ing every file. */
    bytes: integer('bytes').notNull(),
    /** Who drew it and with what — recorded because both will change. */
    provider: text('provider').notNull(),
    model: text('model').notNull(),
    /** Whether a photo was the reference, which is the difference a person can see. */
    fromPhoto: integer('from_photo', { mode: 'boolean' }).notNull().default(false),
    selected: integer('selected', { mode: 'boolean' }).notNull().default(false),
    /**
     * Who had it drawn — and their name beside the id, for the activity log's
     * own reason one table over.
     *
     * The drawing is already recorded there (`device.portrait`, with the member
     * on it), and that row is **not** where this can be read from: the log is
     * bounded at 5 000 rows and 30 days while a portrait has no age bound at
     * all, so a picture outlives the only record of who asked for it. Nullable
     * because every portrait drawn before this column exists has no answer, and
     * carrying no `ON DELETE` action because SQLite gives an `ALTER TABLE`
     * column none — the `invites.member_id` situation exactly. Which is the
     * whole reason the name is copied: the id may point at somebody who has
     * since been removed, and the row read next week is all that is left.
     */
    memberId: text('member_id'),
    memberName: text('member_name'),
  },
  (table) => [index('device_portraits_device').on(table.deviceId)],
);

/**
 * Key-value settings. AI provider keys are stored here encrypted with the
 * hub secret (AES-256-GCM) — never in plaintext, never returned by the API.
 */
export const settings = sqliteTable('settings', {
  key: text('key').primaryKey(),
  value: text('value', { mode: 'json' }).notNull(),
});

/**
 * A rule the home runs by itself — and, with a `manual` trigger, the thing
 * the apps draw as a scene. There is deliberately no separate scenes table:
 * "press this and the house does that" is this object with one trigger kind,
 * and a second store would be a second vocabulary to keep in step.
 *
 * `document` is the whole `AutomationDocument` as JSON, validated by
 * `src/automations/schema.ts` on the way in and interpreted — never executed —
 * on the way out. `src/automations/` is canonical.
 */
export const automations = sqliteTable(
  'automations',
  {
    id: uuidPk(),
    name: text('name').notNull(),
    /**
     * The mark an app draws beside the rule, as an opaque token — `null`
     * meaning "the app decides", exactly as a room's `icon` does.
     *
     * The apps derive one from the rule's name and shape when this is empty,
     * so a rule nobody has styled stores nothing and looks as it always did.
     * The vocabulary belongs to the apps and is deliberately not validated
     * here: an allowlist would need a hub upgrade for every mark an app adds,
     * and a token this build has never heard of costs only a fallback to the
     * derived glyph.
     */
    icon: text('icon'),
    /**
     * Whether the rule exists and is listening. Changing this is an edit and
     * needs `automation.manage`.
     */
    enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
    /**
     * Whether a *manual toggle* is currently switched on — "Security is on".
     * Deliberately a different column from `enabled` and a different
     * permission: switching a mode on is working the home, which is the
     * floor, while enabling a rule is editing it.
     */
    active: integer('active', { mode: 'boolean' }).notNull().default(false),
    /**
     * Why the hub switched this off by itself — today, only the runaway
     * circuit breaker in `src/automations/guards.ts`. Null when a person did
     * it, so an app can tell "I turned this off" from "the hub stopped it and
     * here is the sentence".
     */
    disabledReason: text('disabled_reason'),
    /** `AutomationDocument` as JSON. */
    document: text('document', { mode: 'json' }).notNull(),
    /**
     * Who wrote it. `ON DELETE SET NULL` like every other member reference
     * here: a rule outlives the person who added it, and the home keeps
     * running it.
     */
    createdBy: text('created_by').references(() => members.id, { onDelete: 'set null' }),
    /**
     * How the rule reached the hub, written once when it is created and never
     * again — `StoredOrigin` as JSON (`src/automations/origin.ts`): in a chat,
     * from a template or as a document, and the API key when one sent it.
     *
     * Beside `created_by` rather than in it, because they go stale in opposite
     * ways: the member is a live reference that follows a rename and empties
     * when they leave, while *how* is a fact about one moment that nothing
     * afterwards changes. It was recoverable only from the first version's
     * note, which is the first thing ten versions evict.
     *
     * Null on a rule saved before the hub kept it, apart from what migration
     * `0022` could still read out of those notes — so null means "this hub
     * does not know", never "nothing in particular".
     */
    origin: text('origin', { mode: 'json' }),
    sortOrder: integer('sort_order').notNull().default(0),
    createdAt: createdAt(),
    updatedAt: createdAt('updated_at'),
  },
  (table) => [index('automations_enabled').on(table.enabled)],
);

/**
 * What a rule said before the last edit.
 *
 * An agent rewrites a document and the home behaves oddly at three in the
 * morning; without this the only way back is remembering what it used to say.
 * A document is a couple of kilobytes of JSON, so a handful of versions per
 * rule is nothing beside one portrait — this is a bound on *bulk*, like
 * `device_portraits`, not on write frequency.
 */
export const automationVersions = sqliteTable(
  'automation_versions',
  {
    id: uuidPk(),
    automationId: text('automation_id')
      .notNull()
      .references(() => automations.id, { onDelete: 'cascade' }),
    at: createdAt('at'),
    document: text('document', { mode: 'json' }).notNull(),
    /** Who made the edit this version replaced. */
    memberId: text('member_id').references(() => members.id, { onDelete: 'set null' }),
    /** One line: "created", "edited in chat", "reverted to an earlier version". */
    note: text('note'),
  },
  (table) => [index('automation_versions_automation').on(table.automationId, table.at)],
);

/**
 * One firing, and what happened in it — the answer to "why did the light come
 * on at three in the morning".
 *
 * **A row per firing, never a row per state report**, which is the line
 * `device.command` and the reading history both hold. A rule that fires twice
 * a day writes two rows; a rule that fires every few seconds is one the
 * circuit breaker switches off, so this table cannot become the SD card
 * problem by itself.
 *
 * `steps` carries what was evaluated and what was sent — including the
 * commands a guard refused, which is the half that would otherwise be
 * invisible: "nothing happened" and "the hub declined to switch that relay for
 * the fortieth time this hour" look identical from outside.
 */
export const automationRuns = sqliteTable(
  'automation_runs',
  {
    id: uuidPk(),
    automationId: text('automation_id')
      .notNull()
      .references(() => automations.id, { onDelete: 'cascade' }),
    at: createdAt('at'),
    /** manual | deviceState | deviceEvent | schedule | interval | action */
    trigger: text('trigger').notNull(),
    /** One sentence naming what set it off. */
    cause: text('cause').notNull(),
    /**
     * The same cause in the hub's exact terms — the device, the path, the
     * comparator and the value as stored — which the sentence above
     * deliberately leaves out. Null on a run written before this column, and
     * on a cause that has no terms behind it (somebody pressed a button).
     */
    causeDetail: text('cause_detail'),
    /** ran | skipped | refused | failed | interrupted */
    outcome: text('outcome').notNull(),
    durationMs: integer('duration_ms'),
    /** `AutomationRunStep[]` as JSON — bounded when it is written. */
    steps: text('steps', { mode: 'json' }).notNull(),
  },
  (table) => [index('automation_runs_automation').on(table.automationId, table.at)],
);

/**
 * Whether a rule is working, kept across a restart.
 *
 * One row per rule: when it last ran and how that ended, how many times it has
 * fired in the home's own day, the last thing that went wrong. `automation_runs`
 * cannot answer any of that — it keeps twenty traces per rule, so a rule that
 * fires every few seconds has a minute of them — and the engine holds the
 * numbers in memory, which an update at four in the morning would otherwise
 * reset to "never ran".
 *
 * **Written on a timer, never per firing** — `STATE_FLUSH_MS`'s rule: a motion
 * rule fires all day and an SD card has a finite number of writes. The row is
 * one JSON document because every field in it is the engine's own and is read
 * back whole; a field a later build adds is simply absent from an older row.
 */
export const automationStatus = sqliteTable('automation_status', {
  automationId: text('automation_id')
    .primaryKey()
    .references(() => automations.id, { onDelete: 'cascade' }),
  data: text('data', { mode: 'json' }).notNull(),
  updatedAt: createdAt('updated_at'),
});

/**
 * What was said while a rule was being written.
 *
 * **The display transcript, not the conversation.** The provider's own message
 * history — thinking blocks, tool calls, tool results, the home inventory —
 * lives in memory inside the running conversation and dies with the process,
 * because it is tens of kilobytes per round and it is the write amplification
 * the rest of this store is arranged to avoid. What is written here is what an
 * app draws: a few hundred bytes a message.
 *
 * The cost of that split is honest and small: after a restart a chat is
 * readable history and continuing means starting a new one. The rule it
 * produced is a row in `automations` and is not lost.
 */
export const automationChatMessages = sqliteTable(
  'automation_chat_messages',
  {
    id: uuidPk(),
    sessionId: text('session_id').notNull(),
    at: createdAt('at'),
    /** user | agent | question | preview | handoff | note */
    role: text('role').notNull(),
    text: text('text').notNull(),
    /** Options for a question, the automation id for a preview, the delegated
     *  session for a handoff. */
    data: text('data', { mode: 'json' }),
    memberId: text('member_id').references(() => members.id, { onDelete: 'set null' }),
    /**
     * Which agent's conversation this row belongs to — `automation` or
     * `assistant`, null meaning `automation`.
     *
     * **One transcript store rather than two**, because everything around a
     * row is surface-agnostic and worth writing once: the fortnight's
     * retention sweep, the recap a revived conversation is primed with, the
     * per-round step capture, the spend link into `ai_runs`. A second table
     * would be a second copy of all of it, and the second copy is where the
     * bug lives.
     *
     * Nullable and additive, so a build older than this column still reads
     * every row — the migration rule. What that build cannot do is tell the
     * two apart, so a rolled-back hub lists assistant conversations among the
     * automations ones. That is a confusing row on a build that has already
     * failed its health check, which is the cheaper of the two costs.
     */
    surface: text('surface'),
  },
  (table) => [
    index('automation_chat_session').on(table.sessionId, table.at),
    index('automation_chat_surface').on(table.surface, table.at),
  ],
);

/**
 * Where the first hubs with panels kept them, one row each and no history.
 *
 * **Read once and emptied**: `PanelService.load` carries what it finds here into
 * `panels` below, with its files, and deletes the row. It stays in the schema
 * because a migration only ever adds — a hub that rolls back meets the table it
 * knows, if an empty one.
 */
export const devicePanels = sqliteTable(
  'device_panels',
  {
    deviceId: text('device_id')
      .notNull()
      .references(() => devices.id, { onDelete: 'cascade' }),
    panelId: text('panel_id').notNull(),
    kind: text('kind').notNull(),
    title: text('title').notNull(),
    sha256: text('sha256').notNull(),
    bytes: integer('bytes').notNull(),
    height: integer('height').notNull(),
    manifest: text('manifest', { mode: 'json' }).notNull(),
    updatedAt: integer('updated_at', { mode: 'timestamp_ms' })
      .notNull()
      .$defaultFn(() => new Date()),
    memberId: text('member_id'),
    memberName: text('member_name'),
  },
  (table) => [primaryKey({ columns: [table.deviceId, table.panelId] })],
);

/**
 * Panels — the cards made for a device, for the home, or in a chat
 * (`src/panels/`, `docs/panels.md`).
 *
 * **One table for every kind and every place**, keyed by where a panel stands
 * and its id, so no place ever holds two panels with one id whatever kind each
 * is. `place` is a device's id, `home` or `chat`, and `device_id` is the same
 * thing again only where it is a device's, because it is the column a cascade
 * can hang on: a device's panels go with the device.
 *
 * The row says which of the panel's versions is the one people see (`live`) and
 * which, if any, is waiting for somebody's yes (`draft`). A panel that has only
 * ever been a draft has no `live`, and no page shows it.
 */
export const panels = sqliteTable(
  'panels',
  {
    id: uuidPk(),
    place: text('place').notNull(),
    deviceId: text('device_id').references(() => devices.id, { onDelete: 'cascade' }),
    panelId: text('panel_id').notNull(),
    live: integer('live'),
    draft: integer('draft'),
    /** A few kilobytes the panel keeps for the whole home: a target, a count, a choice. */
    memory: text('memory', { mode: 'json' }),
    createdAt: createdAt(),
    updatedAt: createdAt('updated_at'),
  },
  (table) => [uniqueIndex('panels_place_panel').on(table.place, table.panelId)],
);

/**
 * Every version of a panel the hub still has: what it was made of, by whom, and
 * what they said they changed.
 *
 * **The bytes are files, the record is a row**, `device_portraits`' rule. The
 * files are kept once each under the digest of what is in them
 * (`<data>/panels/blobs/<sha256>`), so ten versions that differ by a line cost
 * a line, and going back to one is a row and no copying. Serving finds a path
 * in `manifest` and then reads the blob it names, never the filesystem's idea
 * of a path.
 *
 * `kit` is the design kit it was written for, null for a page that uses none —
 * which is how the panels of an older one are found when there is a newer.
 */
export const panelVersions = sqliteTable(
  'panel_versions',
  {
    panel: text('panel')
      .notNull()
      .references(() => panels.id, { onDelete: 'cascade' }),
    n: integer('n').notNull(),
    /** How the apps draw it — `web` today, an open word to every reader. */
    kind: text('kind').notNull(),
    title: text('title').notNull(),
    height: integer('height').notNull(),
    /** Over every file's path and digest — an identical upload writes nothing. */
    sha256: text('sha256').notNull(),
    bytes: integer('bytes').notNull(),
    /** `[{path, bytes, sha256, type}]` */
    manifest: text('manifest', { mode: 'json' }).notNull(),
    kit: integer('kit'),
    /** The devices and scenes a panel for the home may reach: `{devices, scenes}`. */
    uses: text('uses', { mode: 'json' }),
    /** Its faces for the Home Screen (`panels/glance.ts`). */
    glance: text('glance', { mode: 'json' }),
    /** What changed, in the words of whoever changed it. */
    note: text('note'),
    /** `studio`, `chat`, `app`, `hub` — an open word, for "Made in a chat". */
    madeBy: text('made_by').notNull(),
    model: text('model'),
    memberId: text('member_id'),
    /** Their name, for when the id points at somebody since removed. */
    memberName: text('member_name'),
    at: createdAt('at'),
  },
  (table) => [primaryKey({ columns: [table.panel, table.n] })],
);

/**
 * The photos a home, or one person, chose to keep on the hub
 * (`src/photos/store.ts`; `docs/api.md`, *Photos the hub keeps*).
 *
 * **Off by default, and only ever on request.** A photo lands here when the
 * request that carried it asked (`keepPhotos`) *and* the matching switch is on
 * *and* the hub has room — so a hub nobody has touched keeps exactly what it
 * always did: nothing.
 *
 * **The bytes are files, the record is a row**, the portraits' rule and for
 * their reason: `<data>/photos/<id>.<ext>`, because a photo through the WAL is
 * the write amplification the rest of the store is arranged to avoid.
 *
 * `kind` is an open word (`room`, `portrait`, `chat`), and `subject_id` is what
 * the photo is *of* or *whose* — a room's id, a device's id, or for a chat
 * photo the member who sent it — which is what a bulk delete and a cascade
 * from somewhere else are keyed on. A new table, so its foreign key may carry
 * an action: a member removed leaves their room and portrait photos behind as
 * the house's, with the name copied for the reason `device_portraits` copies
 * it, while their chat photos are deleted by `PhotoStore.forgetMember` before
 * the row goes.
 */
export const keptPhotos = sqliteTable(
  'kept_photos',
  {
    id: uuidPk(),
    kind: text('kind').notNull(),
    subjectId: text('subject_id').notNull(),
    memberId: text('member_id').references(() => members.id, { onDelete: 'set null' }),
    memberName: text('member_name'),
    /** The app's own name for a chat photo, so a bubble on another device finds it. */
    ref: text('ref'),
    mediaType: text('media_type').notNull(),
    bytes: integer('bytes').notNull(),
    width: integer('width'),
    height: integer('height'),
    at: createdAt('at'),
  },
  (table) => [
    index('kept_photos_subject').on(table.kind, table.subjectId),
    index('kept_photos_kind_at').on(table.kind, table.at),
  ],
);

/**
 * What each kept photo is kept *for* — a room picture, a portrait, or a chat
 * message — and the whole of how long it lives: **a photo goes with its last
 * use.** One photo can serve several, because drawing a room again from the
 * photos it was drawn from is the reason they are kept.
 *
 * `use_id` carries no foreign key on purpose: room pictures live in a
 * manifest, not a table, and a portrait or a message row going is answered by
 * `PhotoStore.release` from the code that removes it, with `reconcile()` at
 * boot for anything an older build removed after a rollback.
 */
export const keptPhotoUses = sqliteTable(
  'kept_photo_uses',
  {
    photoId: text('photo_id')
      .notNull()
      .references(() => keptPhotos.id, { onDelete: 'cascade' }),
    useId: text('use_id').notNull(),
    at: createdAt('at'),
  },
  (table) => [
    primaryKey({ columns: [table.photoId, table.useId] }),
    index('kept_photo_uses_use').on(table.useId),
  ],
);

/**
 * One person's own choice about their chat photos — the floor, like their
 * name and their favorites, so nobody decides it for them.
 *
 * `chat_cleared_at` is when they last deleted their chat photos, which is how
 * a device that was away when they did learns to let go of its own copies.
 */
export const memberPhotoSettings = sqliteTable('member_photo_settings', {
  memberId: text('member_id')
    .primaryKey()
    .references(() => members.id, { onDelete: 'cascade' }),
  keepChat: integer('keep_chat', { mode: 'boolean' }).notNull().default(false),
  chatClearedAt: integer('chat_cleared_at', { mode: 'timestamp_ms' }),
});
