import type express from "express";
import { AppError } from "../errors.js";
import { subscribeUrl } from "../notifications/ntfy.js";
import { textFor } from "../notifications/render.js";
import { sameOriginOnly } from "../notifications/same-origin.js";
import type { NotificationTransport } from "../notifications/sender.js";
import type { NtfyChannel, NotificationStore } from "../notifications/store.js";
import { ADMIN_KINDS, NOTIFICATION_KINDS, defaultPrefs, type NotificationKind, type QuietHours } from "../notifications/types.js";
import { asyncRoute, type RouteContext } from "./context.js";

export interface NotificationRouteDeps extends RouteContext {
  notifications: NotificationStore;
  transports: Partial<Record<string, NotificationTransport>>;
  language: (userId: string) => string;
}

const TEST_COOLDOWN_MS = 30_000;
const invalidRequest = () => new AppError("The request was not understood.", "err.invalidRequest", 400);
const unavailable = () => new AppError(
  "Notifications are not available on this server.",
  "err.notificationsUnavailable",
  409,
);
const notFound = () => new AppError("The item was not found.", "err.itemNotFound", 404);
const quietPattern = /^([01]\d|2[0-3]):[0-5]\d$/;
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const jsonOnly: express.RequestHandler = (req, _res, next) => {
  if (typeof req.is(["application/json", "application/*+json"]) !== "string") {
    return next(new AppError("This request must be JSON.", "err.invalidRequest", 415));
  }
  next();
};

const adminServer = (value: unknown): string => {
  const invalid = () => new AppError(
    "Enter the ntfy server as an http or https address without a user name, query or fragment.",
    "err.ntfyServerInvalid",
    400,
  );
  if (typeof value !== "string") throw invalid();
  if (value === "") return "";
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw invalid();
  }
  if ((url.protocol !== "http:" && url.protocol !== "https:")
    || url.username || url.password || url.search || url.hash) {
    throw invalid();
  }
  const normalized = url.href.replace(/\/+$/, "");
  if (normalized.length > 300) throw invalid();
  return normalized;
};

export function registerNotificationRoutes(app: express.Application, deps: NotificationRouteDeps): void {
  const account = (req: express.Request) => {
    const user = deps.currentUser(req);
    if (!user) throw new AppError("Not signed in.", "err.notSignedIn", 401);
    if (user.child) throw new AppError("This account may not do that.", "err.notAllowed", 403);
    return user;
  };
  const admin = (req: express.Request) => {
    const user = account(req);
    if (user.role !== "admin") throw new AppError("This account may not do that.", "err.notAllowed", 403);
    return user;
  };
  const requireAvailable = () => {
    if (!deps.notifications.available) throw unavailable();
  };
  const response = (userId: string, isAdmin: boolean) => {
    const channel = deps.notifications.ntfyChannel();
    return {
      available: deps.notifications.available,
      prefs: deps.notifications.available ? deps.notifications.prefsFor(userId) : defaultPrefs(isAdmin),
      destinations: deps.notifications.available
        ? deps.notifications.destinationsFor(userId).map((destination) => ({
            ...destination,
            ...(destination.kind === "ntfy" && destination.topic && channel.server
              ? { subscribeUrl: subscribeUrl(channel.server, destination.topic) }
              : {}),
          }))
        : [],
      channels: deps.notifications.available ? deps.notifications.channelsView() : { ntfy: false },
      admin: isAdmin,
    };
  };
  const adminResponse = () => {
    const channel = deps.notifications.ntfyChannel();
    return {
      available: deps.notifications.available,
      ntfy: {
        enabled: channel.enabled,
        server: channel.server,
        allowLan: channel.allowLan,
        tokenSet: channel.token !== "",
      },
    };
  };
  const testSentAt = new Map<string, number>();

  app.get("/api/notifications/settings", (req, res) => {
    res.setHeader("cache-control", "private, no-store");
    const user = account(req);
    res.json(response(user.id, user.role === "admin"));
  });

  app.patch("/api/notifications/settings", sameOriginOnly, jsonOnly, asyncRoute(async (req, res) => {
    res.setHeader("cache-control", "private, no-store");
    const user = account(req);
    requireAvailable();
    if (!isObject(req.body)) throw invalidRequest();

    const isAdmin = user.role === "admin";
    const prefs = deps.notifications.prefsFor(user.id);
    const events = req.body.events;
    if (events !== undefined) {
      if (!isObject(events)) throw invalidRequest();
      for (const [kind, value] of Object.entries(events)) {
        if (!NOTIFICATION_KINDS.includes(kind as NotificationKind) || typeof value !== "boolean") throw invalidRequest();
        const known = kind as NotificationKind;
        if (value && ADMIN_KINDS.has(known) && !isAdmin) {
          throw new AppError("This account may not do that.", "err.notAllowed", 403);
        }
        prefs.events[known] = value;
      }
    }

    const allAccounts = req.body.allAccounts;
    if (allAccounts !== undefined) {
      if (typeof allAccounts !== "boolean") throw invalidRequest();
      if (allAccounts && !isAdmin) throw new AppError("This account may not do that.", "err.notAllowed", 403);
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
    const view = response(user.id, isAdmin);
    res.json({ ...view, prefs: saved });
  }));

  app.post("/api/notifications/ntfy", sameOriginOnly, jsonOnly, asyncRoute(async (req, res) => {
    res.setHeader("cache-control", "private, no-store");
    const user = account(req);
    requireAvailable();
    if (!deps.notifications.channelsView().ntfy) {
      throw new AppError(
        "Notifications through ntfy are not switched on on this server.",
        "err.notificationChannelOff",
        409,
      );
    }
    await deps.notifications.createOrRegenerateNtfy(user.id);
    res.json(response(user.id, user.role === "admin"));
  }));

  app.patch("/api/notifications/destinations/:id", sameOriginOnly, jsonOnly, asyncRoute(async (req, res) => {
    res.setHeader("cache-control", "private, no-store");
    const user = account(req);
    requireAvailable();
    const id = String(req.params.id);
    if (!isObject(req.body) || (req.body.detail !== "titles" && req.body.detail !== "plain")) {
      throw invalidRequest();
    }
    const destination = await deps.notifications.setDestinationDetail(user.id, id, req.body.detail);
    if (!destination) throw notFound();
    res.json(response(user.id, user.role === "admin"));
  }));

  app.delete("/api/notifications/destinations/:id", sameOriginOnly, jsonOnly, asyncRoute(async (req, res) => {
    res.setHeader("cache-control", "private, no-store");
    const user = account(req);
    requireAvailable();
    const id = String(req.params.id);
    if (!deps.notifications.ownedDestination(user.id, id)) throw notFound();
    await deps.notifications.removeDestination(user.id, id);
    res.json(response(user.id, user.role === "admin"));
  }));

  app.post(
    "/api/notifications/destinations/:id/test",
    sameOriginOnly,
    jsonOnly,
    asyncRoute(async (req, res) => {
      res.setHeader("cache-control", "private, no-store");
      const user = account(req);
      requireAvailable();
      const destination = await deps.notifications.destinationRow(String(req.params.id));
      if (!destination || destination.owner !== user.id) throw notFound();

      const now = Date.now();
      const previous = testSentAt.get(destination.id);
      if (previous !== undefined && now - previous < TEST_COOLDOWN_MS) {
        throw new AppError(
          "A test was sent a moment ago, try again shortly.",
          "err.notificationTestCooldown",
          429,
        );
      }
      testSentAt.set(destination.id, now);

      const transport = deps.transports[destination.kind];
      let ok = false;
      if (transport) {
        try {
          const result = await transport.send(destination, {
            title: "Stremio Offline",
            body: textFor("notify.test", deps.language(user.id)),
            kind: "queue.resumed",
            urgent: false,
            deliveryId: "test",
          });
          ok = result.ok;
          if (!result.ok) {
            if (result.gone === "disable") {
              await deps.notifications.disableDestination(destination.id, result.reason);
            } else if (result.gone === "delete") {
              await deps.notifications.deleteDestination(destination.id);
            }
          }
        } catch {
          ok = false;
        }
      }
      res.json({ ok });
    }),
  );

  app.get("/api/notifications/admin", (req, res) => {
    res.setHeader("cache-control", "private, no-store");
    admin(req);
    res.json(adminResponse());
  });

  app.patch("/api/notifications/admin", sameOriginOnly, jsonOnly, asyncRoute(async (req, res) => {
    res.setHeader("cache-control", "private, no-store");
    admin(req);
    requireAvailable();
    if (!isObject(req.body) || !isObject(req.body.ntfy)) throw invalidRequest();
    const patch: Partial<NtfyChannel> = {};
    const input = req.body.ntfy;
    if (input.enabled !== undefined) {
      if (typeof input.enabled !== "boolean") throw invalidRequest();
      patch.enabled = input.enabled;
    }
    if (input.server !== undefined) patch.server = adminServer(input.server);
    if (input.allowLan !== undefined) {
      if (typeof input.allowLan !== "boolean") throw invalidRequest();
      patch.allowLan = input.allowLan;
    }
    if (input.token !== undefined) {
      if (typeof input.token !== "string") throw invalidRequest();
      const token = input.token.trim();
      if (token.length > 200) throw invalidRequest();
      patch.token = token;
    }
    if (input.expectedOrigin !== undefined && typeof input.expectedOrigin !== "string") throw invalidRequest();
    // A token without a new address is for the server the caller saw; without saying which,
    // it could land on one another tab has switched to meanwhile.
    if (patch.token !== undefined && patch.server === undefined && input.expectedOrigin === undefined) throw invalidRequest();
    await deps.notifications.saveNtfyChannel(patch, {
      ...(typeof input.expectedOrigin === "string" ? { expectedOrigin: input.expectedOrigin } : {}),
    });
    res.json(adminResponse());
  }));

  app.use("/api/notifications", (error: unknown, req: express.Request, _res: express.Response, next: express.NextFunction) => {
    const type = (error as { type?: unknown } | null)?.type;
    if (["PATCH", "POST", "DELETE"].includes(req.method) && type === "entity.parse.failed") {
      return next(invalidRequest());
    }
    next(error);
  });
}
