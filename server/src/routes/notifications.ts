import type express from "express";
import { AppError } from "../errors.js";
import { sameOriginOnly } from "../notifications/same-origin.js";
import { ADMIN_KINDS, NOTIFICATION_KINDS, defaultPrefs, type NotificationKind, type QuietHours } from "../notifications/types.js";
import type { NotificationStore } from "../notifications/store.js";
import { asyncRoute, type RouteContext } from "./context.js";

export interface NotificationRouteDeps extends RouteContext {
  notifications: NotificationStore;
}

const invalidRequest = () => new AppError("The request was not understood.", "err.invalidRequest", 400);
const quietPattern = /^([01]\d|2[0-3]):[0-5]\d$/;
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const jsonOnly: express.RequestHandler = (req, _res, next) => {
  if (typeof req.is(["application/json", "application/*+json"]) !== "string") {
    return next(new AppError("This request must be JSON.", "err.invalidRequest", 415));
  }
  next();
};

export function registerNotificationRoutes(app: express.Application, deps: NotificationRouteDeps): void {
  const response = (userId: string, admin: boolean) => ({
    available: deps.notifications.available,
    prefs: deps.notifications.available ? deps.notifications.prefsFor(userId) : defaultPrefs(admin),
    destinations: deps.notifications.available ? deps.notifications.destinationsFor(userId) : [],
    admin,
  });

  app.get("/api/notifications/settings", (req, res) => {
    res.setHeader("cache-control", "private, no-store");
    const user = deps.currentUser(req);
    if (!user) throw new AppError("Not signed in.", "err.notSignedIn", 401);
    if (user.child) throw new AppError("This account may not do that.", "err.notAllowed", 403);
    res.json(response(user.id, user.role === "admin"));
  });

  app.patch("/api/notifications/settings", sameOriginOnly, jsonOnly, asyncRoute(async (req, res) => {
    res.setHeader("cache-control", "private, no-store");
    const user = deps.currentUser(req);
    if (!user) throw new AppError("Not signed in.", "err.notSignedIn", 401);
    if (user.child) throw new AppError("This account may not do that.", "err.notAllowed", 403);
    if (!deps.notifications.available) {
      throw new AppError("Notifications are not available on this server.", "err.notificationsUnavailable", 409);
    }
    if (!isObject(req.body)) throw invalidRequest();

    const admin = user.role === "admin";
    const prefs = deps.notifications.prefsFor(user.id);
    const events = req.body.events;
    if (events !== undefined) {
      if (!isObject(events)) throw invalidRequest();
      for (const [kind, value] of Object.entries(events)) {
        if (!NOTIFICATION_KINDS.includes(kind as NotificationKind) || typeof value !== "boolean") throw invalidRequest();
        const known = kind as NotificationKind;
        if (value && ADMIN_KINDS.has(known) && !admin) {
          throw new AppError("This account may not do that.", "err.notAllowed", 403);
        }
        prefs.events[known] = value;
      }
    }

    const allAccounts = req.body.allAccounts;
    if (allAccounts !== undefined) {
      if (typeof allAccounts !== "boolean") throw invalidRequest();
      if (allAccounts && !admin) throw new AppError("This account may not do that.", "err.notAllowed", 403);
      prefs.allAccounts = allAccounts;
    }

    const quiet = req.body.quiet;
    if (quiet !== undefined) {
      if (quiet === null) {
        prefs.quiet = null;
      } else if (isObject(quiet)) {
        const from = quiet.from;
        const to = quiet.to;
        if (typeof from !== "string" || typeof to !== "string"
          || !quietPattern.test(from) || !quietPattern.test(to) || from === to) {
          throw invalidRequest();
        }
        prefs.quiet = { from, to } satisfies QuietHours;
      } else {
        throw invalidRequest();
      }
    }

    const saved = await deps.notifications.savePrefs(user.id, prefs);
    res.json({
      available: true,
      prefs: saved,
      destinations: deps.notifications.destinationsFor(user.id),
      admin,
    });
  }));

  app.use("/api/notifications/settings", (error: unknown, req: express.Request, _res: express.Response, next: express.NextFunction) => {
    const type = (error as { type?: unknown } | null)?.type;
    if (req.method === "PATCH" && type === "entity.parse.failed") return next(invalidRequest());
    next(error);
  });
}
