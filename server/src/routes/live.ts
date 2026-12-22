import type express from "express";
import { deviceKeyOf, type DeviceRegistry } from "../devices.js";
import { AppError } from "../errors.js";
import type { Viewer } from "../libraries.js";
import type { LiveHub } from "../live/hub.js";
import { readCommand, readPartyInvite, readPlay, readReply, readState, type LiveTitle } from "../live/messages.js";
import type { PartyRegistry } from "../live/party.js";
import { log } from "../logger.js";
import { ResourceError } from "../media-resources.js";
import type { UserRecord } from "../users.js";
import { asyncRoute, viewerOf, type RouteContext } from "./context.js";

export interface LiveRouteDeps extends RouteContext {
  devices: DeviceRegistry;
  hub: LiveHub;
  parties: PartyRegistry;
  /** Refuses a file outside the libraries the viewer may see, and one that is not there. */
  libraryTarget(value: string, viewer: Viewer): Promise<string>;
  /** The viewer's own library files of one title or episode. */
  localCopies(type: string, id: string, viewer: Viewer): Promise<Array<{ path: string; libraryId: string }>>;
}

const unknownTelevision = () => new AppError("That device is not signed in.", "err.unknownDevice", 404);
const notOpenable = () => new ResourceError(404, "RESOURCE_NOT_FOUND");

export function registerLiveRoutes(app: express.Application, deps: LiveRouteDeps): void {
  const { store, devices, hub, parties } = deps;

  const signedIn = (req: express.Request) => {
    const user = deps.currentUser(req);
    const info = deps.currentSession(req);
    if (!user || !info) throw new AppError("Not signed in.", "err.notSignedIn", 401);
    return { user, info, owner: { userId: user.id, sid: info.sid } };
  };

  const televisions = (userId: string) =>
    devices.list(userId, store.users(), { playing: new Set() }).filter((device) => device.kind === "tv");

  const target = (user: UserRecord, id: string): string => {
    if (!televisions(user.id).some((device) => device.id === id)) throw unknownTelevision();
    return id;
  };

  const receiver = (req: express.Request) => {
    const session = signedIn(req);
    const id = devices.televisionId(session.info, session.user);
    if (!id) throw unknownTelevision();
    return { ...session, id };
  };

  /** What the account may open, as the account may open it: without the catalogue a title is one of
   *  its own files or nothing. The television starts it through the ordinary routes, which check
   *  again; this one keeps a title the account may not see from being passed on at all. */
  const openable = async (req: express.Request, user: UserRecord, title: LiveTitle): Promise<LiveTitle> => {
    const viewer = viewerOf(user);
    if (title.kind === "file") {
      await deps.libraryTarget(title.path, viewer);
      return title;
    }
    if (title.kind === "remote") {
      deps.requireAccess(req, { libraryId: title.libraryId });
      return title;
    }
    if (!user.child || user.catalogue) return title;
    const id = title.season === undefined ? title.id : `${title.id}:${title.season}:${title.episode}`;
    const copy = (await deps.localCopies(title.type, id, viewer))[0];
    if (!copy) throw notOpenable();
    return { kind: "file", path: copy.path };
  };

  app.get("/api/live", (req, res) => {
    const { user, info, owner } = signedIn(req);
    deps.requireAccess(req);
    const isReceiver = req.query.receiver === "1";
    const televisionId = isReceiver ? devices.televisionId(info, user) : undefined;
    if (isReceiver && !televisionId) throw unknownTelevision();
    const watch = typeof req.query.watch === "string" ? target(user, req.query.watch) : undefined;
    const partyId = typeof req.query.party === "string" ? req.query.party : undefined;
    const member = partyId && parties.member(partyId, { key: deviceKeyOf(info), userId: user.id });
    if (partyId && !member) throw new AppError("This party has ended.", "err.partyGone", 404);
    if (!televisionId && !watch && !member) throw new AppError("The request is invalid.", "err.invalidRequest", 400);

    res.setHeader("content-type", "text/event-stream; charset=utf-8");
    res.setHeader("cache-control", "private, no-store");
    // nginx, and so the reverse proxy of a Synology, would otherwise hold the events back.
    res.setHeader("x-accel-buffering", "no");
    const forget = hub.open({
      owner,
      sink: {
        write: (chunk) => { res.write(chunk); },
        end: () => { res.end(); },
        destroy: () => { res.destroy(); },
        buffered: () => res.writableLength,
      },
      current: () => {
        try {
          deps.requireAccess(req);
          return true;
        } catch {
          return false;
        }
      },
      ...(televisionId ? { receiver: televisionId } : {}),
      ...(watch ? { watch } : {}),
      ...(partyId && member ? { party: { memberId: member.id, closed: () => parties.lost(partyId, member.id) } } : {}),
    });
    if (!forget) {
      res.removeHeader("content-type");
      throw new AppError("The server is busy. Try again in a moment.", "err.liveBusy", 503);
    }
    res.once("close", forget);
    if (partyId && member) parties.connected(partyId, member.id, info.sid);
  });

  app.get("/api/live/clock", (_req, res) => {
    res.setHeader("cache-control", "private, no-store");
    res.json({ now: Date.now() });
  });

  app.get("/api/live/targets", asyncRoute(async (req, res) => {
    const { user } = signedIn(req);
    const listed = televisions(user.id);
    const found = await hub.probe(user.id, listed.map((device) => device.id));
    deps.requireAccess(req);
    res.setHeader("cache-control", "private, no-store");
    res.json({
      targets: listed.map((device) => {
        const state = found.get(device.id);
        return {
          id: device.id,
          name: device.name ?? device.description,
          reachable: state?.reachable ?? false,
          playing: state?.state?.title ?? null,
        };
      }),
    });
  }));

  app.post("/api/live/targets/:id/play", asyncRoute(async (req, res) => {
    const { user, info } = signedIn(req);
    const id = target(user, String(req.params.id));
    const play = readPlay(req.body);
    const title = await openable(req, user, play.title);
    deps.requireAccess(req);
    const result = await hub.play(user.id, id, { ...play, title }, devices.nameOf(deviceKeyOf(info)) ?? null);
    log("INFO", "Title sent to a television", { kind: title.kind, result });
    res.json({ result });
  }));

  app.post("/api/live/targets/:id/command", asyncRoute(async (req, res) => {
    const { user } = signedIn(req);
    const id = target(user, String(req.params.id));
    res.json({ result: await hub.control(user.id, id, readCommand(req.body)) });
  }));

  app.post("/api/live/targets/:id/join", asyncRoute(async (req, res) => {
    const { user, info } = signedIn(req);
    const id = target(user, String(req.params.id));
    const { commandId, ...rest } = readPartyInvite(req.body);
    res.json({ result: await hub.invite(user.id, id, { id: commandId, ...rest, from: devices.nameOf(deviceKeyOf(info)) ?? null }) });
  }));

  app.post("/api/live/receiver/reply", (req, res) => {
    const { owner, id } = receiver(req);
    res.status(hub.reply(owner, id, readReply(req.body)) ? 204 : 409).end();
  });

  app.put("/api/live/receiver/state", (req, res) => {
    const { owner, id } = receiver(req);
    res.status(hub.report(owner, id, readState(req.body?.state)) ? 204 : 409).end();
  });
}
