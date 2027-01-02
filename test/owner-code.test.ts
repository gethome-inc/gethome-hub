import { execFile, execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { pino } from 'pino';
import type { FastifyInstance } from 'fastify';
import { buildServer } from '../src/api/server.js';
import { HubEventBus } from '../src/core/bus.js';
import { ActivityService } from '../src/core/activity.js';
import { PairingService } from '../src/core/pairing.js';
import { SettingsService } from '../src/core/settings.js';
import { DeviceRegistry } from '../src/core/registry.js';
import { PermitJoinService } from '../src/core/permit-join.js';
import { AiRunLog } from '../src/core/ai-runs.js';
import { MappingLibrary } from '../src/ai/library.js';
import { isFromThisMachine, OWNER_PROOF_MAX_AGE_MS, takeOwnerProof } from '../src/core/owner-proof.js';
import { invites, members, tokens } from '../src/db/schema.js';
import {
  startedAutomations,
  bootedHome,
  loadedAccess,
  loadedFavorites,
  openTestDb,
  resetDb,
  startedHistory,
  testBroker,
  testPortraits,
} from './helpers/db.js';

/**
 * Getting back into a home nobody can sign in to: `POST /hub/owner-code`, the
 * proof behind it, and `gethome-hubctl owner-code`, which is run here as it is,
 * against a real server, because the two are one contract and each half alone
 * could be right about the wrong one.
 *
 * What it must never be is a way in from the network, so the refusals are most
 * of this suite and every one of them is the same answer.
 */

const handle = await openTestDb();
const log = pino({ level: 'silent' });
const HUBCTL = path.resolve(import.meta.dirname, '../deploy/gethome-hubctl');

describe('the proof on the disk', () => {
  const dirs: string[] = [];
  const scratch = (): string => {
    const dir = mkdtempSync(path.join(tmpdir(), 'gethome-owner-proof-'));
    dirs.push(dir);
    return dir;
  };
  afterAll(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });
  const proof = randomBytes(32).toString('hex');

  it('works once', () => {
    const dir = scratch();
    writeFileSync(path.join(dir, 'owner-proof'), `${proof}\n`);
    expect(takeOwnerProof(dir, proof)).toBe(true);
    expect(existsSync(path.join(dir, 'owner-proof'))).toBe(false);
    expect(takeOwnerProof(dir, proof)).toBe(false);
  });

  it('is refused when it is another one, and is still there for the right one', () => {
    const dir = scratch();
    writeFileSync(path.join(dir, 'owner-proof'), `${proof}\n`);
    for (const wrong of [
      randomBytes(32).toString('hex'),
      proof.toUpperCase(),
      proof.slice(0, 62),
      '',
      undefined,
      null,
      [proof],
      { proof },
    ]) {
      expect(takeOwnerProof(dir, wrong), JSON.stringify(wrong)).toBe(false);
    }
    expect(takeOwnerProof(dir, proof)).toBe(true);
  });

  it('goes stale in a minute, whichever way the clock was set', () => {
    const dir = scratch();
    const file = path.join(dir, 'owner-proof');
    writeFileSync(file, `${proof}\n`);
    const written = statSync(file).mtimeMs;
    expect(takeOwnerProof(dir, proof, written + OWNER_PROOF_MAX_AGE_MS + 1)).toBe(false);
    expect(takeOwnerProof(dir, proof, written - OWNER_PROOF_MAX_AGE_MS - 1)).toBe(false);
    expect(takeOwnerProof(dir, proof, written + OWNER_PROOF_MAX_AGE_MS - 1)).toBe(true);
  });

  it('is never read through a link, or out of anything but a small file', () => {
    const dir = scratch();
    const elsewhere = path.join(scratch(), 'proof');
    writeFileSync(elsewhere, `${proof}\n`);
    symlinkSync(elsewhere, path.join(dir, 'owner-proof'));
    expect(takeOwnerProof(dir, proof)).toBe(false);
    rmSync(path.join(dir, 'owner-proof'));
    mkdirSync(path.join(dir, 'owner-proof'));
    expect(takeOwnerProof(dir, proof)).toBe(false);
    rmSync(path.join(dir, 'owner-proof'), { recursive: true });
    writeFileSync(path.join(dir, 'owner-proof'), proof + ' '.repeat(300));
    expect(takeOwnerProof(dir, proof)).toBe(false);
  });

  it('knows this machine from the network', () => {
    for (const here of ['127.0.0.1', '127.0.1.1', '::1', '::ffff:127.0.0.1', '::FFFF:127.0.0.1']) {
      expect(isFromThisMachine(here), here).toBe(true);
    }
    for (const elsewhere of [
      '192.168.1.60',
      '::ffff:192.168.1.60',
      'fe80::1',
      '::',
      '0.0.0.0',
      '',
      '127.0.0.1.example.com',
      '1127.0.0.1',
    ]) {
      expect(isFromThisMachine(elsewhere), elsewhere).toBe(false);
    }
  });
});

describe.skipIf(!handle)('owner-code', () => {
  const db = handle?.db!;
  let app: FastifyInstance;
  let dataDir: string;
  let conf: string;
  let bin: string;
  let pairing: PairingService;
  let port = 0;
  const hubId = 'hub-owner-code-test';

  interface Row {
    kind: string;
    message: string;
    memberId?: string | null;
    data?: Record<string, unknown> | null;
  }

  const ask = (body: object, remoteAddress = '127.0.0.1') =>
    app.inject({ method: 'POST', url: '/api/v1/hub/owner-code', payload: body, remoteAddress });
  const leaveProof = (): string => {
    const proof = randomBytes(32).toString('hex');
    writeFileSync(path.join(dataDir, 'owner-proof'), `${proof}\n`, { mode: 0o600 });
    return proof;
  };
  const pair = async (code: string, memberName: string, deviceName?: string) => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/pair',
      payload: { code, memberName, ...(deviceName ? { deviceName } : {}) },
    });
    return { status: response.statusCode, body: response.json() as any };
  };
  const activity = async (token: string): Promise<Row[]> =>
    (
      await app.inject({
        method: 'GET',
        url: '/api/v1/activity?limit=20',
        headers: { authorization: `Bearer ${token}` },
      })
    ).json() as Row[];

  /** The real script, whole, as root would run it but with nobody to drop to. */
  const hubctl = (
    args: string[],
    env: Record<string, string> = {},
  ): Promise<{ status: number; out: string; err: string }> =>
    new Promise((resolve) => {
      const child = execFile(
        'bash',
        [HUBCTL, ...args],
        {
          encoding: 'utf8',
          env: {
            ...process.env,
            PATH: `${bin}:${process.env.PATH ?? ''}`,
            GETHOME_DATA_DIR: dataDir,
            GETHOME_CONF: conf,
            GETHOME_USER: userInfo().username,
            AS_HUB_LOG: path.join(conf, 'as-hub.log'),
            CURL_LOG: path.join(conf, 'curl.log'),
            ...env,
          },
        },
        (error, out, err) =>
          resolve({ status: error ? Number(error.code ?? 1) : 0, out: String(out), err: String(err) }),
      );
      child.stdin?.end();
    });

  beforeAll(async () => {
    conf = mkdtempSync(path.join(tmpdir(), 'gethome-owner-conf-'));
    bin = path.join(conf, 'bin');
    mkdirSync(bin);
    // `sudo` runs the rest, and `setpriv` does too, past its own options: a
    // test cannot change who it is. So it writes down what it was asked, which
    // is the question: a command that is not in that log is one root ran by
    // itself. `curl` writes down what everybody on the machine could read of
    // it, and what the proof's file looked like while it was being asked.
    const curl = execFileSync('sh', ['-c', 'command -v curl'], { encoding: 'utf8' }).trim();
    for (const [name, body] of [
      ['sudo', 'exec "$@"'],
      [
        'setpriv',
        'printf \'%s\\n\' "$*" >> "$AS_HUB_LOG"; while [ "$1" != "--" ]; do shift; done; shift; exec "$@"',
      ],
      [
        'curl',
        `printf '%s\\n' "$*" >> "$CURL_LOG"
         [ ! -f "$GETHOME_DATA_DIR/owner-proof" ] || ls -l "$GETHOME_DATA_DIR/owner-proof" | cut -c1-10 >> "$CURL_LOG"
         exec '${curl}' "$@"`,
      ],
    ] as const) {
      writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`);
      chmodSync(path.join(bin, name), 0o755);
    }
  });

  beforeEach(async () => {
    await app?.close();
    await resetDb(db);
    dataDir = mkdtempSync(path.join(tmpdir(), 'gethome-owner-code-'));
    const events = new HubEventBus();
    const activityService = new ActivityService(db, events);
    const access = await loadedAccess(db, events);
    pairing = new PairingService(db, dataDir, log, access);
    await pairing.boot();
    const registry = new DeviceRegistry(db, events, activityService, log);
    await registry.start();
    const settings = new SettingsService(db, Buffer.alloc(32).toString('base64'));
    const started = await startedAutomations(db, events, registry, activityService);
    app = await buildServer({
      db,
      log,
      events,
      registry,
      favorites: await loadedFavorites(db, events),
      access,
      pairing,
      activity: activityService,
      automations: started.engine,
      automationStore: started.store,
      automationChat: started.chat,
      assistantChat: started.assistant,
      history: await startedHistory(db, events),
      portraits: testPortraits(db, events),
      settings,
      hubId,
      home: await bootedHome(db, 'Owner Hub'),
      version: '0.1.0-test',
      dataDir,
      radioBudget: 'one',
      z2mDataDir: path.join(dataDir, 'zigbee2mqtt'),
      zigbeeEnvFile: path.join(dataDir, 'zigbee.env'),
      mqtt: testBroker(),
      permitJoin: new PermitJoinService(undefined, log, () => {}),
      aiRuns: new AiRunLog(db, events),
      mappings: new MappingLibrary({ db, settings, registry, log }),
    });
    await app.listen({ port: 0, host: '127.0.0.1' });
    const address = app.server.address();
    port = typeof address === 'object' && address ? address.port : 0;
    writeFileSync(path.join(conf, 'hub.env'), `PORT=${port}\n`);
  });

  afterAll(async () => {
    await app?.close();
    await handle?.close();
    rmSync(conf, { recursive: true, force: true });
  });

  /** A home owned by a Mac that nobody has any more, with a Member in it. */
  const claimedHome = async () => {
    const code = readFileSync(path.join(dataDir, 'pairing-code'), 'utf8').trim();
    const owner = await pair(code, 'Anna’s MacBook', 'Anna’s MacBook');
    const invite = await pairing.createInvite(owner.body.member.id);
    const member = await pair(invite.code, 'Boris');
    return {
      owner: owner.body as { token: string; member: { id: string; name: string } },
      member: member.body as { token: string; member: { id: string } },
    };
  };

  it('is advertised, so an app knows before it asks for a password', async () => {
    const hub = (await app.inject({ method: 'GET', url: '/api/v1/hub' })).json() as any;
    expect(hub.pairing).toEqual({ signInCodes: true, ownerCodes: true });
  });

  it('gives everybody but this machine one refusal, before it says anything of the body', async () => {
    const { owner } = await claimedHome();
    const refusal = { status: 403, body: { error: 'not_on_this_machine' } };
    const answer = async (body: object, from?: string) => {
      const response = await ask(body, from);
      return { status: response.statusCode, body: response.json() };
    };
    // Nothing on the disk.
    expect(await answer({ proof: randomBytes(32).toString('hex') })).toEqual(refusal);
    // The right proof, from the network: the file alone is not enough.
    let proof = leaveProof();
    expect(await answer({ proof }, '192.168.1.60')).toEqual(refusal);
    expect(await answer({ proof, newOwner: true }, '::ffff:192.168.1.60')).toEqual(refusal);
    // From here, without it, and with bodies that would otherwise be a 400,
    // a 404 or an answer.
    for (const body of [
      {},
      { newOwner: true },
      { proof: '' },
      { proof: randomBytes(32).toString('hex'), newOwner: true },
      { memberId: 'not-an-id' },
      { memberId: owner.member.id },
      { memberId: owner.member.id, newOwner: true },
    ]) {
      expect(await answer(body), JSON.stringify(body)).toEqual(refusal);
    }
    // Gone stale.
    const old = new Date(Date.now() - 2 * OWNER_PROOF_MAX_AGE_MS);
    utimesSync(path.join(dataDir, 'owner-proof'), old, old);
    expect(await answer({ proof, newOwner: true })).toEqual(refusal);
    // Sent twice.
    proof = leaveProof();
    expect((await answer({ proof })).status).toBe(200);
    expect(await answer({ proof })).toEqual(refusal);
    // An owner's own token opens nothing here either.
    const signedIn = await app.inject({
      method: 'POST',
      url: '/api/v1/hub/owner-code',
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { newOwner: true },
    });
    expect(signedIn.statusCode).toBe(403);
    // And none of it left a code behind, or a line about one.
    expect((await db.select().from(invites)).filter((row) => row.usedBy === null)).toEqual([]);
    expect((await activity(owner.token)).map((row) => row.kind)).not.toContain('member.owner-code');
  });

  it('refuses what it cannot make a code for', async () => {
    let proof = leaveProof();
    expect((await ask({ proof, newOwner: true })).json()).toEqual({ error: 'not_claimed' });
    const { owner, member } = await claimedHome();
    for (const [body, status, error] of [
      [{ memberId: owner.member.id, newOwner: true }, 400, 'invalid_target'],
      [{ memberId: member.member.id }, 404, 'unknown_member'],
      [{ memberId: '11111111-1111-4111-a111-111111111111' }, 404, 'unknown_member'],
    ] as const) {
      proof = leaveProof();
      const response = await ask({ proof, ...body });
      expect(response.statusCode).toBe(status);
      expect(response.json()).toEqual({ error });
    }
    expect((await db.select().from(invites)).filter((row) => row.usedBy === null)).toEqual([]);
  });

  it('lists the owners and nobody else, the last to come by first', async () => {
    const { owner, member } = await claimedHome();
    const invite = await pairing.createInvite(owner.member.id, (await ownerRole())!);
    const second = await pair(invite.code, 'Georgy');
    // One person on two devices is one line, with the later of the two.
    const again = await pairing.createSignInCode(owner.member.id, owner.member.id);
    await pair(again!.code, 'ignored', 'iPad');
    const ids = await db.select().from(tokens).where(eq(tokens.memberId, owner.member.id));
    await db.update(tokens).set({ lastUsedAt: new Date('2026-03-01T10:00:00Z') }).where(eq(tokens.id, ids[0]!.id));
    await db.update(tokens).set({ lastUsedAt: new Date('2026-12-01T10:00:00Z') }).where(eq(tokens.id, ids[1]!.id));
    const response = await ask({ proof: leaveProof() });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      owners: [
        { memberId: owner.member.id, name: 'Anna’s MacBook', lastUsedAt: '2026-12-01T10:00:00.000Z' },
        { memberId: second.body.member.id, name: 'Georgy', lastUsedAt: null },
      ],
    });
    expect(response.body).not.toContain(member.member.id);
  });

  const ownerRole = async (): Promise<string | undefined> => {
    const rows = await db.query.roles.findMany();
    return rows.find((row) => row.key === 'owner')?.id;
  };

  it('brings an owner back as themselves, and the home is told', async () => {
    const { owner } = await claimedHome();
    const made = await ask({ proof: leaveProof(), memberId: owner.member.id });
    expect(made.statusCode).toBe(201);
    expect(made.json()).toMatchObject({
      memberId: owner.member.id,
      memberName: 'Anna’s MacBook',
      roleId: null,
      roleName: null,
    });
    const back = await pair((made.json() as { code: string }).code, 'Another name', 'New Mac');
    expect(back.status).toBe(200);
    expect(back.body.member).toMatchObject({ id: owner.member.id, name: 'Anna’s MacBook', role: 'owner' });
    expect(await db.select().from(members)).toHaveLength(2);
    // The device they had keeps working: this is another device, not a move.
    const rows = await activity(owner.token);
    const said = rows.find((row) => row.kind === 'member.owner-code')!;
    expect(said.message).toBe("A sign-in code for Anna’s MacBook was made on the hub's own machine.");
    expect(said.memberId ?? null).toBeNull();
    expect(said.data).toEqual({ subjectName: 'Anna’s MacBook' });
    expect(rows.map((row) => row.kind)).toContain('member.signed-in');
  });

  it('lets a new owner in, who can then remove the lost one', async () => {
    const { owner } = await claimedHome();
    const made = await ask({ proof: leaveProof(), newOwner: true });
    expect(made.statusCode).toBe(201);
    expect(made.json()).toMatchObject({ roleName: 'Owner', memberId: null, memberName: null });
    const code = (made.json() as { code: string }).code;
    const joined = await pair(code, 'New Mac');
    expect(joined.body.member.role).toBe('owner');
    expect((await pair(code, 'Mallory')).status).toBe(401);
    const said = (await activity(joined.body.token)).find((row) => row.kind === 'member.owner-code')!;
    expect(said.message).toBe("An invite for a new owner was made on the hub's own machine.");
    const removed = await app.inject({
      method: 'DELETE',
      url: `/api/v1/members/${owner.member.id}`,
      headers: { authorization: `Bearer ${joined.body.token}` },
    });
    expect(removed.statusCode).toBe(204);
  });

  // ── The script ────────────────────────────────────────────────────────────

  it('gethome-hubctl lists the owners on one line, and leaves nothing on the disk', async () => {
    const { owner } = await claimedHome();
    const { status, out, err } = await hubctl(['owner-code', '--list']);
    expect(err).toBe('');
    expect(status).toBe(0);
    const lines = out.trimEnd().split('\n');
    expect(lines[0]).toBe(`@@HUBID:${hubId}@@`);
    expect(lines).toHaveLength(2);
    const listed = /^@@OWNERS:(.*)@@$/.exec(lines[1]!)![1]!;
    expect(JSON.parse(listed)).toMatchObject({ owners: [{ memberId: owner.member.id }] });
    expect(existsSync(path.join(dataDir, 'owner-proof'))).toBe(false);
  });

  it('gethome-hubctl makes both codes, and each lets somebody in', async () => {
    const { owner } = await claimedHome();
    for (const [args, role, id] of [
      [['--as', owner.member.id], 'owner', owner.member.id],
      [['--new'], 'owner', undefined],
    ] as const) {
      const { status, out, err } = await hubctl(['owner-code', ...args]);
      expect(err).toBe('');
      expect(status).toBe(0);
      const code = /^@@OWNER_CODE:(\d{8})@@$/m.exec(out)![1]!;
      // Said to a person as well, in the halves an app shows it in.
      expect(out).toContain(`Code: ${code.slice(0, 4)} ${code.slice(4)}`);
      const back = await pair(code, 'New Mac');
      expect(back.body.member.role).toBe(role);
      if (id) expect(back.body.member.id).toBe(id);
      else expect(back.body.member.id).not.toBe(owner.member.id);
    }
    expect(existsSync(path.join(dataDir, 'owner-proof'))).toBe(false);
  });

  it('gethome-hubctl touches the hub’s directory only as the hub’s account, and shows nobody the proof', async () => {
    await claimedHome();
    for (const name of ['as-hub.log', 'curl.log']) rmSync(path.join(conf, name), { force: true });
    expect((await hubctl(['owner-code', '--new'])).status).toBe(0);
    const file = path.join(dataDir, 'owner-proof');
    const asHub = readFileSync(path.join(conf, 'as-hub.log'), 'utf8').trimEnd().split('\n');
    const dropped = /^--reuid=\d+ --regid=\d+ --clear-groups -- (.*)$/;
    // The write and the clearing up, and both of them dropped to the account:
    // a root-owned 0600 file is one the hub could not read besides.
    expect(asHub.map((line) => dropped.exec(line)?.[1])).toEqual([
      expect.stringMatching(/^sh -c umask 077; rm -f "\$1" && set -C && cat > "\$1" sh /),
      `rm -f ${file}`,
    ]);
    const curl = readFileSync(path.join(conf, 'curl.log'), 'utf8');
    expect(curl).toContain('/hub/owner-code');
    // Not in an argument, which every account on the machine can read.
    expect(curl).not.toMatch(/[0-9a-f]{64}/);
    // And nobody else's to open while it is there.
    expect(curl.trimEnd().split('\n').at(-1)).toBe('-rw-------');
  });

  it('gethome-hubctl clears its proof up when the terminal is closed on it', async () => {
    const { createServer } = await import('node:http');
    // A hub that says it is owned, and then never answers the question.
    let asked: () => void = () => undefined;
    const waiting = new Promise<void>((resolve) => {
      asked = resolve;
    });
    const slow = createServer((request, response) => {
      request.resume();
      if (request.url === '/api/v1/hub') response.end('{"hubId":"hub-slow","claimed":true}');
      else asked();
    });
    await new Promise<void>((resolve) => slow.listen(0, '127.0.0.1', resolve));
    const address = slow.address();
    writeFileSync(
      path.join(conf, 'hub.env'),
      `PORT=${typeof address === 'object' && address ? address.port : 0}\n`,
    );
    const child = spawn('bash', [HUBCTL, 'owner-code', '--new'], {
      detached: true,
      stdio: 'ignore',
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH ?? ''}`,
        GETHOME_DATA_DIR: dataDir,
        GETHOME_CONF: conf,
        GETHOME_USER: userInfo().username,
        AS_HUB_LOG: path.join(conf, 'as-hub.log'),
        CURL_LOG: path.join(conf, 'curl.log'),
      },
    });
    const ended = new Promise((resolve) => child.once('exit', resolve));
    await waiting;
    expect(existsSync(path.join(dataDir, 'owner-proof'))).toBe(true);
    // What a closed terminal does: everything in its group is told.
    process.kill(-child.pid!, 'SIGHUP');
    await ended;
    slow.closeAllConnections();
    await new Promise((resolve) => slow.close(resolve));
    await vi.waitFor(() => expect(existsSync(path.join(dataDir, 'owner-proof'))).toBe(false), {
      timeout: 5_000,
    });
  });

  it('gethome-hubctl takes a planted link away rather than writing through it', async () => {
    await claimedHome();
    const kept = path.join(conf, 'kept');
    writeFileSync(kept, 'somebody else’s\n');
    symlinkSync(kept, path.join(dataDir, 'owner-proof'));
    const { status } = await hubctl(['owner-code', '--new']);
    expect(status).toBe(0);
    expect(readFileSync(kept, 'utf8')).toBe('somebody else’s\n');
  });

  it('gethome-hubctl says why it made none', async () => {
    const unowned = await hubctl(['owner-code', '--new']);
    expect(unowned.status).toBe(2);
    expect(unowned.err).toContain('Nobody owns this hub yet');
    expect(unowned.out).toBe('');

    const { member } = await claimedHome();
    const notOwner = await hubctl(['owner-code', '--as', member.member.id]);
    expect(notOwner.status).toBe(1);
    expect(notOwner.err).toContain("isn't an owner of this home");

    // With nobody at a terminal it cannot ask back.
    const nobody = await hubctl(['owner-code']);
    expect(nobody.status).toBe(1);
    expect(nobody.err).toContain('--list, --as <member id> or --new');
    for (const args of [['--as', 'x; id'], ['--as'], ['--list', '--new'], ['--all']]) {
      const wrong = await hubctl(['owner-code', ...args]);
      expect(wrong.status, args.join(' ')).toBe(1);
      expect(wrong.out).toBe('');
    }

    // Its data somewhere else: the proof is left where this hub never looks.
    const elsewhere = mkdtempSync(path.join(tmpdir(), 'gethome-owner-elsewhere-'));
    const lost = await hubctl(['owner-code', '--new'], { GETHOME_DATA_DIR: elsewhere });
    expect(lost.status).toBe(1);
    expect(lost.err).toContain("didn't accept this machine's proof");
    // The proof that did not work is not left lying about.
    expect(existsSync(path.join(elsewhere, 'owner-proof'))).toBe(false);
    rmSync(elsewhere, { recursive: true });

    // The hub was never asked: its log has nothing to say about these.
    for (const [env, words] of [
      [{ GETHOME_USER: 'nobody-by-this-name' }, "couldn't write to"],
      [{ GETHOME_DATA_DIR: path.join(conf, 'not-there') }, "couldn't write to"],
    ] as const) {
      const unwritten = await hubctl(['owner-code', '--new'], env);
      expect(unwritten.status).toBe(1);
      expect(unwritten.err).toContain(words);
      expect(unwritten.err).not.toContain('Its log');
    }
    // Shaped like an id, and not one.
    const shaped = await hubctl(['owner-code', '--as', '12345678-1234-9234-9234-123456789012']);
    expect(shaped.status).toBe(1);
    expect(shaped.err).toContain("isn't a member's id");

    await app.close();
    const silent = await hubctl(['owner-code', '--new']);
    expect(silent.status).toBe(1);
    expect(silent.err).toContain("isn't answering");
  });

  it('gethome-hubctl says a hub that hangs up on it gave no answer', async () => {
    const { createServer } = await import('node:http');
    const gone = createServer((request, response) => {
      if (request.url === '/api/v1/hub') response.end('{"hubId":"hub-gone","claimed":true}');
      else request.socket.destroy();
    });
    await new Promise<void>((resolve) => gone.listen(0, '127.0.0.1', resolve));
    const address = gone.address();
    writeFileSync(
      path.join(conf, 'hub.env'),
      `PORT=${typeof address === 'object' && address ? address.port : 0}\n`,
    );
    const { status, err } = await hubctl(['owner-code', '--new']);
    await new Promise((resolve) => gone.close(resolve));
    expect(status).toBe(1);
    expect(err).toContain('the hub refused (no answer)');
    expect(existsSync(path.join(dataDir, 'owner-proof'))).toBe(false);
  });

  it('gethome-hubctl says a hub from before this has to be updated first', async () => {
    const { createServer } = await import('node:http');
    const older = createServer((request, response) => {
      request.resume();
      const hub = request.url === '/api/v1/hub';
      response.writeHead(hub ? 200 : 404, { 'content-type': 'application/json' });
      response.end(
        hub ? '{"hubId":"hub-old","claimed":true}' : '{"message":"Route POST:/x not found","error":"Not Found"}',
      );
    });
    await new Promise<void>((resolve) => older.listen(0, '127.0.0.1', resolve));
    const address = older.address();
    writeFileSync(
      path.join(conf, 'hub.env'),
      `PORT=${typeof address === 'object' && address ? address.port : 0}\n`,
    );
    const { status, err } = await hubctl(['owner-code', '--list']);
    await new Promise((resolve) => older.close(resolve));
    expect(status).toBe(4);
    expect(err).toContain('sudo gethome-hubctl update');
  });

  /** `choose_owner`, which only a terminal reaches, with `typed` at it. */
  const choose = (owners: object[], typed: string): Promise<{ status: number; out: string; err: string }> =>
    new Promise((resolve) => {
      const child = execFile(
        'bash',
        [
          '-c',
          `set -uo pipefail
           die() { echo "gethome-hubctl: $*" >&2; exit 1; }
           prog='/^choose_owner() {/,/^}/p'
           eval "$(sed -n "$prog" "$1")"
           choose_owner "$2"`,
          'bash',
          HUBCTL,
          JSON.stringify({ owners }),
        ],
        { encoding: 'utf8' },
        (error, out, err) =>
          resolve({ status: error ? Number(error.code ?? 1) : 0, out: String(out), err: String(err) }),
      );
      child.stdin?.end(typed);
    });

  it('asks who is at the keyboard, with every name as text', async () => {
    const owners = [
      { memberId: 'id-1', name: 'Anna\n9  Mallory \u001b[31m"$(id)"', lastUsedAt: '2026-12-01T10:00:00.000Z' },
      { memberId: 'id-2', name: 'Георгий', lastUsedAt: null },
    ];
    const first = await choose(owners, '1\n');
    expect(first).toMatchObject({ status: 0, out: 'id-1\n' });
    expect(first.err).toContain('  1  Anna 9  Mallory  [31m"$(id)", last here 2026-12-01\n');
    expect(first.err).toContain('  2  Георгий\n');
    expect(await choose(owners, '2\n')).toMatchObject({ status: 0, out: 'id-2\n' });
    expect(await choose(owners, 'n\n')).toMatchObject({ status: 0, out: 'new\n' });
    for (const typed of ['3\n', '0\n', 'id-1\n', '\n', '']) {
      const { status, out } = await choose(owners, typed);
      expect(status, JSON.stringify(typed)).toBe(1);
      expect(out).toBe('');
    }
  });
});
