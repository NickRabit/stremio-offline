import type express from "express";
import { deviceKeyOf, type DeviceRegistry } from "../devices.js";
import { AppError } from "../errors.js";
import type { LiveHub } from "../live/hub.js";
import { readMember, readPartyChange, readPartyCommand, readPartyStart, type LiveTitle } from "../live/messages.js";
import type { OwnTitle, PartyDevice, PartyRegistry } from "../live/party.js";
import { besides, nextTitle, ownForAll, ownTitle, underOneSetOfRights, type PartyTitleDeps, type PartyViewer } from "../live/party-title.js";
import { log } from "../logger.js";
import { authRequestLimiter } from "../request-limits.js";
import { findUserById, type UserRecord } from "../users.js";
import { asyncRoute, type RouteContext } from "./context.js";

export interface PartyRouteDeps extends RouteContext {
  devices: DeviceRegistry;
  hub: LiveHub;
  parties: PartyRegistry;
  titles: PartyTitleDeps;
}

/** Nothing about the title: neither its name nor that it was found. */
const notYours = () => new AppError("Your account cannot open what this party is playing.", "err.partyTitle", 403);

export function registerPartyRoutes(app: express.Application, deps: PartyRouteDeps): { recheck(): void } {
  const { store, devices, parties, titles } = deps;

  const viewerFor = (user: UserRecord): PartyViewer => ({
    id: user.id, role: user.role, catalogue: !user.child || user.catalogue === true, language: store.prefs(user.id).uiLanguage,
  });
  const openedBy = (userId: string, title: LiveTitle): Promise<OwnTitle | undefined> => {
    const active = () => {
      const user = findUserById(store.users(), userId);
      return user && !user.disabled ? user : undefined;
    };
    return underOneSetOfRights(() => active()?.permissionsVersion, async () => {
      const user = active();
      return user && ownTitle(titles, viewerFor(user), title);
    });
  };
  const signedIn = (req: express.Request): { user: UserRecord; device: PartyDevice } => {
    const user = deps.currentUser(req);
    const info = deps.currentSession(req);
    if (!user || !info) throw new AppError("Not signed in.", "err.notSignedIn", 401);
    const key = deviceKeyOf(info);
    return { user, device: { key, userId: user.id, sid: info.sid, name: user.username, child: user.child === true, label: devices.labelOf(key) } };
  };
  const answered = (res: express.Response) => res.setHeader("cache-control", "private, no-store");
  const codeLimit = authRequestLimiter({ userId: (req) => deps.currentUser(req)?.id });

  /** Reads what follows without holding anybody up; the party learns it when it is known. */
  const lookAhead = (partyId: string, title: LiveTitle, user: UserRecord) => {
    void nextTitle(titles, viewerFor(user), title)
      .then((next) => parties.setNext(partyId, title, next), () => undefined);
  };

  app.get("/api/parties", (req, res) => {
    const { user, device } = signedIn(req);
    answered(res);
    res.json({ parties: parties.ofAccount(user.id, device.key) });
  });

  app.post("/api/parties", asyncRoute(async (req, res) => {
    const { user, device } = signedIn(req);
    const start = readPartyStart(req.body);
    const own = await openedBy(user.id, start.title);
    if (!own) throw notYours();
    deps.requireAccess(req);
    const id = parties.create(device, start.title, own, start);
    const invite = parties.invite(id, device);
    lookAhead(id, start.title, user);
    log("INFO", "Party started", { party: id, kind: start.title.kind });
    answered(res);
    res.status(201).json({ id, ...invite });
  }));

  app.post("/api/parties/inspect", codeLimit, asyncRoute(async (req, res) => {
    const { user } = signedIn(req);
    const found = parties.find(user.id, { code: req.body?.code, id: req.body?.id });
    const own = await openedBy(user.id, found.title);
    deps.requireAccess(req);
    if (!own) throw notYours();
    answered(res);
    res.json({ ...parties.preview(user.id, found.id), name: own.name, episode: own.episode, poster: own.poster });
  }));

  app.post("/api/parties/join", codeLimit, asyncRoute(async (req, res) => {
    const { user, device } = signedIn(req);
    const { id, title } = parties.redeem(user.id, req.body?.nonce);
    const own = await openedBy(user.id, title);
    deps.requireAccess(req);
    if (!own) throw notYours();
    parties.join(id, device, title, own);
    log("INFO", "Party joined", { party: id, device: devices.nameOf(device.key) });
    answered(res);
    res.json({ id });
  }));

  app.post("/api/parties/:id/code", (req, res) => {
    const { device } = signedIn(req);
    answered(res);
    res.json(parties.invite(String(req.params.id), device));
  });

  const change = async (req: express.Request, id: string, revision: number, start: { title: LiveTitle; source?: string; position?: number }, offered = false) => {
    const { user, device } = signedIn(req);
    const current = parties.mayChangeTitle(id, device, revision, true);
    if (!offered && !await besides(titles, viewerFor(user), current, start.title)) parties.mayChangeTitle(id, device, revision, false);
    const own = await ownForAll(() => parties.people(id), (userId) => openedBy(userId, start.title));
    deps.requireAccess(req);
    if (!own.has(user.id)) throw notYours();
    const timeline = parties.changeTitle(id, device, revision, start.title, own, start);
    lookAhead(id, start.title, user);
    return timeline;
  };

  app.post("/api/parties/:id/command", asyncRoute(async (req, res) => {
    const { user, device } = signedIn(req);
    const id = String(req.params.id);
    const command = readPartyCommand(req.body);
    answered(res);
    if (command.action !== "next") return void res.json({ timeline: parties.command(id, device, command) });
    const title = parties.mayChangeTitle(id, device, command.revision, true);
    const next = parties.nextOf(id) ?? (await nextTitle(titles, viewerFor(user), title))?.title;
    if (!next) throw new AppError("There is no next episode.", "err.partyNoNext", 404);
    res.json({ timeline: await change(req, id, command.revision, { title: next }, true) });
  }));

  app.patch("/api/parties/:id", asyncRoute(async (req, res) => {
    const { device } = signedIn(req);
    const id = String(req.params.id);
    const { control, revision, start } = readPartyChange(req.body);
    if (control) parties.setControl(id, device, control);
    if (start) await change(req, id, revision ?? -1, start);
    res.status(204).end();
  }));

  app.put("/api/parties/:id/member", (req, res) => {
    const { device } = signedIn(req);
    answered(res);
    res.json({ timeline: parties.report(String(req.params.id), device, readMember(req.body)) });
  });

  app.delete("/api/parties/:id/member", (req, res) => {
    const { device } = signedIn(req);
    parties.leave(String(req.params.id), device);
    res.status(204).end();
  });

  return {
    recheck: () => {
      void parties.recheck(async (userId, title) => {
        const own = await openedBy(userId, title);
        const user = findUserById(store.users(), userId);
        return own && user ? { own, child: user.child === true } : undefined;
      });
    },
  };
}
