import type { FastifyInstance, FastifyReply, FastifyRequest, RouteShorthandOptions } from 'fastify';
import { z } from 'zod';
import type { ActivityService } from '../core/activity.js';
import type { PermissionKey } from '../core/access.js';
import type { RegistryDevice } from '../core/registry.js';
import { panelActivity, type PanelNews } from '../panels/activity.js';
import { readPanel, type PanelContext } from '../panels/check.js';
import { compileGlance } from '../panels/glance.js';
import { isWholePage, wrapPanel } from '../panels/kit.js';
import { describeSignals } from '../panels/signals.js';
import { CHAT_PLACE, HOME_PLACE, PANEL_ID_PATTERN, PanelError, type PanelAuthor, type PanelRefusal, type PanelService } from '../panels/store.js';

/**
 * The panel routes — `docs/api.md` (*Panels*) says them, `docs/panels.md` what
 * a panel is.
 *
 * Two families that are one: a device's panels at `/devices/:id/panels/…`,
 * where they have always been, and the home's own at `/panels/home/…`, with the
 * ones a chat showed beside them at `/panels/chat/…`. The handlers are the same
 * and only ask where they are standing.
 *
 * **The member's, never an API key's** — a panel is code every phone in the
 * house runs, which is more than `device.edit` hands a key elsewhere (a name, a
 * room, a portrait), and a key has nothing to run a panel in. Closed is the
 * default a key's route table gives an undecided write, and the reversible one:
 * opening it later is additive, closing it after it shipped is not.
 */

/** A `web` panel is half a megabyte decoded, base64 adds a third, and JSON a little more. */
const BODY_LIMIT = 1024 * 1024;

const STATUS: Record<PanelRefusal, number> = {
  invalid_panel: 400,
  unsupported_panel_kind: 400,
  too_many_panels: 409,
  panels_full: 409,
  no_such_version: 404,
  storage_low: 507,
};

const files = z
  .array(z.object({ path: z.string().min(1).max(120), dataBase64: z.string().max(BODY_LIMIT) }).strict())
  .min(1)
  .max(64);
const uses = z.object({ devices: z.array(z.uuid()).max(24).optional(), scenes: z.array(z.string().min(1).max(80)).max(24).optional() }).strict();

const uploadBody = z
  .object({
    kind: z.string().min(1).max(40),
    title: z.string().min(1).max(60),
    height: z.number().int().min(60).max(1200).optional(),
    files,
    kit: z.number().int().min(1).max(999).optional(),
    note: z.string().max(400).optional(),
    glance: z.string().max(20_000).optional(),
    uses: uses.optional(),
    draft: z.boolean().optional(),
    /** The tool that made it — an open word, shown as "Made in …". */
    madeBy: z.string().min(1).max(40).optional(),
    model: z.string().min(1).max(80).optional(),
  })
  .strict();

export interface PanelRouteDeps {
  panels: PanelService;
  activity: ActivityService;
  getDevice: (deviceId: string) => RegistryDevice | undefined;
  /** What is in the home for a place, for reading a panel without keeping it. */
  context: (place: string) => PanelContext;
  actor: (request: FastifyRequest) => { name: string; memberId: string; data: Record<string, unknown> };
  memberOnly: RouteShorthandOptions;
  memberOnlyNeeds: (permission: PermissionKey) => RouteShorthandOptions;
}

export function registerPanelRoutes(app: FastifyInstance, deps: PanelRouteDeps): void {
  const { panels, activity, actor, memberOnly, memberOnlyNeeds } = deps;
  const edits = memberOnlyNeeds('device.edit');

  /**
   * Answers a refusal as itself; anything else is the server's to say. The
   * sentence is under both names a client looks for one: `detail`, which every
   * other refusal here uses and the apps show, and `message`, which the tools
   * that install panels have read since there were any.
   */
  const refuse = (error: unknown, reply: FastifyReply): FastifyReply => {
    if (error instanceof PanelError) return reply.code(STATUS[error.code]).send({ error: error.code, message: error.message, detail: error.message });
    throw error;
  };
  const author = (request: FastifyRequest, extra: { madeBy?: string | undefined; model?: string | undefined } = {}): PanelAuthor => {
    const member = request.member!;
    return {
      id: member.id,
      name: member.name,
      ...(extra.madeBy !== undefined ? { madeBy: extra.madeBy } : {}),
      ...(extra.model !== undefined ? { model: extra.model } : {}),
    };
  };

  /** Where a request stands: a device that is there, the home, or a chat. */
  interface Standing {
    place: string;
    panelId: string;
    device: RegistryDevice | null;
  }
  const standing = (request: FastifyRequest): Standing | null => {
    const params = z.object({ id: z.uuid().optional(), place: z.enum([HOME_PLACE, CHAT_PLACE]).optional(), panelId: z.string().max(40) }).parse(request.params);
    if (params.id !== undefined) {
      const device = deps.getDevice(params.id);
      return device ? { place: params.id, panelId: params.panelId, device } : null;
    }
    return { place: params.place ?? HOME_PLACE, panelId: params.panelId, device: null };
  };
  const record = async (request: FastifyRequest, at: Standing, did: PanelNews['did'], about: Pick<PanelNews, 'title' | 'version' | 'from'>): Promise<void> => {
    // What a chat showed is on nobody's page, so there is nothing to tell the house.
    if (at.place === CHAT_PLACE) return;
    await activity.record(panelActivity({ did, who: actor(request), device: at.device, panelId: at.panelId, ...about }));
  };
  const missing = (reply: FastifyReply): FastifyReply => reply.code(404).send({ error: 'not_found' });

  const sendFile = async (request: FastifyRequest, reply: FastifyReply, found: Awaited<ReturnType<PanelService['file']>>): Promise<FastifyReply> => {
    if (!found) return missing(reply);
    const etag = `"${found.file.sha256}"`;
    if (request.headers['if-none-match'] === etag) return reply.code(304).send();
    return reply
      .header('content-type', found.file.type)
      .header('x-content-type-options', 'nosniff')
      .header('cache-control', 'no-cache')
      .header('etag', etag)
      .header(
        'content-security-policy',
        "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'",
      )
      .send(found.data);
  };

  for (const base of ['/api/v1/devices/:id/panels', '/api/v1/panels/:place']) {
    /**
     * Make a panel, or a new version of the one with that id, whatever kind
     * either is — one collection, so a place never has two panels under one id.
     *
     * `device.edit`, because a panel changes what everybody in the house sees —
     * the same reason a rename needs it. JSON with the files as base64 rather
     * than an archive, as portraits take a photo: no archive library on a
     * 512 MB board, and every byte is checked as it is decoded. An upload
     * identical to what is shown writes nothing and records nothing.
     *
     * `kind` is required and checked by the store rather than by zod, so a kind
     * this hub doesn't keep is its own refusal (`unsupported_panel_kind`) — a
     * client that skipped `GET /hub`'s `panels.kinds` learns this hub is older
     * than the panel, rather than that its request was malformed.
     *
     * The answer carries `problems`: what will not work or will not look right,
     * each with its line. They are never a refusal. Whoever wrote the panel is
     * still there to fix them, and is the only one who can.
     */
    app.put(`${base}/:panelId`, { ...edits, bodyLimit: BODY_LIMIT }, async (request, reply) => {
      const at = standing(request);
      // What a chat showed is the agent's to write, and a person's only to keep.
      if (!at || at.place === CHAT_PLACE) return missing(reply);
      const { madeBy, model, uses: named, ...body } = uploadBody.parse(request.body);
      try {
        const result = await panels.put(
          at.place,
          at.panelId,
          {
            kind: body.kind,
            title: body.title,
            files: body.files,
            ...(body.height !== undefined ? { height: body.height } : {}),
            ...(body.kit !== undefined ? { kit: body.kit } : {}),
            ...(body.note !== undefined ? { note: body.note } : {}),
            ...(body.glance !== undefined ? { glance: body.glance } : {}),
            ...(body.draft !== undefined ? { draft: body.draft } : {}),
            ...(named ? { uses: { ...(named.devices ? { devices: named.devices } : {}), ...(named.scenes ? { scenes: named.scenes } : {}) } } : {}),
          },
          author(request, { madeBy, model }),
        );
        if (result.changed && !body.draft) await record(request, at, 'shown', { title: result.panel.title, version: result.version });
        return result;
      } catch (error) {
        return refuse(error, reply);
      }
    });

    /** One panel, its versions newest first, and what it remembers. */
    app.get(`${base}/:panelId`, memberOnly, async (request, reply) => {
      const at = standing(request);
      const detail = at && panels.detail(at.place, at.panelId);
      return detail ?? missing(reply);
    });

    app.delete(`${base}/:panelId`, edits, async (request, reply) => {
      const at = standing(request);
      const title = at && panels.detail(at.place, at.panelId)?.panel.title;
      if (!at || !(await panels.remove(at.place, at.panelId))) return missing(reply);
      await record(request, at, 'removed', { title: title ?? undefined });
      return reply.code(204).send();
    });

    /** Show the draft to everybody. */
    app.post(`${base}/:panelId/publish`, edits, async (request, reply) => {
      const at = standing(request);
      if (!at) return missing(reply);
      try {
        const panel = await panels.publish(at.place, at.panelId);
        if (!panel) return missing(reply);
        await record(request, at, 'shown', { title: panel.title, version: panel.version });
        return { panel };
      } catch (error) {
        return refuse(error, reply);
      }
    });

    /** Let go of a draft nobody wants. */
    app.delete(`${base}/:panelId/draft`, edits, async (request, reply) => {
      const at = standing(request);
      if (!at || !(await panels.discard(at.place, at.panelId))) return missing(reply);
      return reply.code(204).send();
    });

    /** Go back to an earlier version, as a new one — which can itself be gone back on. */
    app.post(`${base}/:panelId/restore`, edits, async (request, reply) => {
      const at = standing(request);
      if (!at) return missing(reply);
      const { version } = z.object({ version: z.number().int().min(1) }).strict().parse(request.body);
      try {
        const panel = await panels.restore(at.place, at.panelId, version, author(request));
        if (!panel) return missing(reply);
        await record(request, at, 'restored', { title: panel.title, version: panel.version, from: version });
        return { panel };
      } catch (error) {
        return refuse(error, reply);
      }
    });

    /**
     * What a panel remembers — `gethome.save` in it. The floor, because it is
     * working a panel rather than changing one: a target somebody dragged, a
     * chore somebody ticked.
     */
    app.put(`${base}/:panelId/data`, { ...memberOnly, bodyLimit: 16 * 1024 }, async (request, reply) => {
      const at = standing(request);
      if (!at) return missing(reply);
      const { data } = z.object({ data: z.json() }).strict().parse(request.body);
      try {
        if (!(await panels.remember(at.place, at.panelId, data))) return missing(reply);
        return { data };
      } catch (error) {
        return refuse(error, reply);
      }
    });

    /**
     * One file of a panel, for the apps' panel host to load.
     *
     * The floor, as reading the device is. The path is looked up in the stored
     * manifest — never on disk — and every answer says what it is and that it
     * may not be sniffed into anything else; the CSP is for anything that opens
     * one of these outside an app, where it must not reach the network either.
     * Under `files/` rather than straight under the panel, so the panel's own
     * path stays free for whatever a later kind needs beside its files.
     */
    app.get(`${base}/:panelId/files/*`, memberOnly, async (request, reply) => {
      const at = standing(request);
      const { '*': file } = z.object({ '*': z.string().max(200) }).parse(request.params);
      return sendFile(request, reply, at && (await panels.file(at.place, at.panelId, file)));
    });

    /** The same of one version: a draft being looked at, or an old one before going back to it. */
    app.get(`${base}/:panelId/versions/:version/files/*`, memberOnly, async (request, reply) => {
      const at = standing(request);
      const { '*': file, version } = z.object({ '*': z.string().max(200), version: z.coerce.number().int().min(1) }).parse(request.params);
      return sendFile(request, reply, at && (await panels.file(at.place, at.panelId, file, version)));
    });
  }

  /** The home's own panels — the dashboard's — in the order they were made. */
  app.get('/api/v1/panels', memberOnly, async () => ({ panels: panels.list(HOME_PLACE) }));

  /**
   * Every panel with a face for the Home Screen, with it (`panels/glance.ts`):
   * what the phone's own widget draws, which is a tree of the kit's elements
   * and never a page.
   */
  app.get('/api/v1/panels/glances', memberOnly, async () => ({ glances: panels.glances() }));

  /**
   * Keep what a chat showed: on the dashboard, or on a device's page. It
   * becomes a panel like any other there, and the chat's own stays in the chat.
   */
  app.post('/api/v1/panels/chat/:panelId/keep', edits, async (request, reply) => {
    const { panelId } = z.object({ panelId: z.string().max(40) }).parse(request.params);
    const body = z
      .object({ place: z.union([z.literal(HOME_PLACE), z.uuid()]), id: z.string().regex(PANEL_ID_PATTERN).optional(), title: z.string().min(1).max(60).optional() })
      .strict()
      .parse(request.body);
    const device = body.place === HOME_PLACE ? null : deps.getDevice(body.place);
    const shown = panels.detail(CHAT_PLACE, panelId);
    if (device === undefined || !shown) return missing(reply);
    const title = body.title ?? shown.panel.title;
    const id = body.id ?? panels.freeId(body.place, title);
    try {
      const result = await panels.keep(panelId, { place: body.place, panelId: id, title }, author(request));
      if (!result) return missing(reply);
      if (result.changed) await record(request, { place: body.place, panelId: id, device }, 'kept', { title: result.panel.title, version: result.version });
      return { ...result, place: body.place };
    } catch (error) {
      return refuse(error, reply);
    }
  });

  /**
   * Read a panel without keeping it: what is wrong with it, what it reaches,
   * and its faces. For a tool that wants to know before it asks anybody.
   *
   * With no `html` it only says what the device has to show and to set, which
   * is what whoever writes a panel needs to know first. With `page: true` it
   * hands back the document an app would be served, so a tool can show the
   * panel to a person before it is on anybody's page — made here rather than
   * there, because what goes round a panel is this kit's business and changes
   * with it.
   */
  app.post('/api/v1/panels/check', { ...memberOnly, bodyLimit: BODY_LIMIT }, async (request, reply) => {
    const body = z
      .object({
        place: z.union([z.literal(HOME_PLACE), z.uuid()]),
        html: z.string().min(1).max(BODY_LIMIT).optional(),
        glance: z.string().max(20_000).optional(),
        title: z.string().min(1).max(60).optional(),
        page: z.boolean().optional(),
        /** The design kit it was written for; this hub's own where it is one this hub hasn't got. */
        kit: z.number().int().min(1).max(999).optional(),
      })
      .strict()
      .parse(request.body);
    const device = body.place === HOME_PLACE ? null : deps.getDevice(body.place);
    if (device === undefined) return missing(reply);
    const kit = (body.kit === undefined ? null : panels.kits.get(body.kit)) ?? panels.kits.current;
    const html = body.html ?? '';
    const reading = readPanel([{ path: 'index.html', text: html }], kit, deps.context(body.place));
    const face = html === '' ? { glance: null, problems: [] } : compileGlance(body.glance ?? html, kit);
    return {
      problems: [...reading.problems, ...face.problems.map((message) => ({ level: 'warning' as const, where: 'gh-glance', message }))],
      uses: { devices: reading.devices, scenes: reading.scenes },
      glance: face.glance,
      kit: { version: kit.version, sha256: kit.sha256 },
      ...(device ? { signals: describeSignals(kit, device).map((note) => ({ ...note, recorded: kit.catalog.signals[note.name]?.history === true })) } : {}),
      ...(body.page && html !== '' ? { page: isWholePage(html) ? html : wrapPanel(html, body.title ?? 'Panel', kit.version) } : {}),
    };
  });

  /**
   * The design kit's files (`panels/kit.ts`), which an app serves to every
   * panel at `/_kit/<version>/…`. The same digest is the same file for good, so
   * an app that has it asks only whether it still does.
   */
  app.get('/api/v1/panels/kit/:version/:file', memberOnly, async (request, reply) => {
    const { version, file } = z.object({ version: z.coerce.number().int().min(1), file: z.string().max(60) }).parse(request.params);
    const found = panels.kits.get(version)?.file(file);
    return sendFile(request, reply, found ? { data: found.data, file: { path: file, bytes: found.data.length, sha256: found.sha256, type: found.type } } : null);
  });
}
