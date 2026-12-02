import type express from "express";
import { canonicalAddress, clientAddress } from "../client-address.js";
import { AppError } from "../errors.js";
import { sameOriginOnly } from "../notifications/same-origin.js";
import {
  decodeSignInCursor,
  SIGN_IN_OUTCOMES,
  type SignInOutcome,
} from "../sign-in-history.js";
import {
  SignInPolicyError,
  SignInPolicyRuleError,
  type BanDuration,
} from "../sign-in-policy.js";
import { asyncRoute, type RouteContext } from "./context.js";
import { privateAuthResponses, sendSignInUnavailable } from "./auth.js";

const HOUR_MS = 3_600_000;
const RULE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const USER_ID = /^usr_[0-9a-f]{8}$/;
const BAN_DURATIONS = ["hour", "day", "week", "permanent"] as const;

const invalidRequest = () =>
  new AppError("The request was not understood.", "err.invalidRequest", 400);

const signInUnavailable = () =>
  new AppError("Sign-in is temporarily unavailable. Try again later.", "err.signInUnavailable", 409);

const ruleNotFound = () =>
  new SignInPolicyRuleError("The rule or lock no longer exists.", "err.signInRuleNotFound", 404);

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const bodyOf = (value: unknown, allowed: readonly string[]): Record<string, unknown> => {
  if (!isObject(value)) throw invalidRequest();
  const keys = Object.keys(value);
  if (keys.some((key) => !allowed.includes(key))) throw invalidRequest();
  return value;
};

const stringOf = (value: unknown, maxLength: number): string => {
  if (typeof value !== "string" || value.length > maxLength) throw invalidRequest();
  return value;
};

const idOf = (value: string, pattern: RegExp): string => {
  if (!pattern.test(value)) throw invalidRequest();
  return value;
};

const queryOf = (req: express.Request, allowed: readonly string[]): Record<string, string> => {
  const raw = req.query as Record<string, unknown>;
  const query: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!allowed.includes(key) || typeof value !== "string") throw invalidRequest();
    query[key] = value;
  }
  return query;
};

const integer = (value: string | undefined, fallback?: number): number => {
  if (value === undefined && fallback !== undefined) return fallback;
  if (value === undefined || !/^\d+$/.test(value)) throw invalidRequest();
  const number = Number(value);
  if (!Number.isSafeInteger(number)) throw invalidRequest();
  return number;
};

const hoursOf = (query: Record<string, string>): number => {
  const hours = integer(query.hours);
  if (hours < 1 || hours > 2160) throw invalidRequest();
  return hours;
};

const outcomeOf = (value: string | undefined): SignInOutcome | undefined => {
  if (value === undefined) return undefined;
  if (!SIGN_IN_OUTCOMES.includes(value as SignInOutcome)) throw invalidRequest();
  return value as SignInOutcome;
};

export function registerSecurityRoutes(app: express.Application, ctx: RouteContext): void {
  app.use("/api/security/sign-ins", privateAuthResponses);
  const privatePaths = [
    "/api/security/rules",
    "/api/security/bans",
    "/api/security/exceptions",
    "/api/security/locks",
  ];
  for (const path of privatePaths) {
    app.use(path, privateAuthResponses);
  }

  const admin = (req: express.Request) => {
    const user = ctx.currentUser(req);
    if (!user) throw new AppError("Not signed in.", "err.notSignedIn", 401);
    return user;
  };

  const policyRoute = (handler: express.RequestHandler): express.RequestHandler =>
    asyncRoute(async (req, res, next) => {
      try {
        await handler(req, res, next);
      } catch (error) {
        if (error instanceof SignInPolicyError) {
          sendSignInUnavailable(res);
          return;
        }
        throw error;
      }
    });

  app.get("/api/security/sign-ins/summary", asyncRoute(async (req, res) => {
    const query = queryOf(req, ["hours"]);
    const hours = hoursOf(query);
    const history = ctx.signInHistory;
    if (!history?.available) return res.json({ available: false });

    const to = Date.now();
    const from = to - hours * HOUR_MS;
    const result = await history.summary({ from, to });
    res.json({ available: true, from, to, ...result });
  }));

  app.get("/api/security/sign-ins", asyncRoute(async (req, res) => {
    const query = queryOf(req, ["hours", "before", "limit", "outcome", "source"]);
    const hours = hoursOf(query);
    const limit = integer(query.limit, 50);
    if (limit < 1 || limit > 100) throw invalidRequest();
    const outcome = outcomeOf(query.outcome);
    const source = query.source === undefined ? undefined : canonicalAddress(query.source);
    if (query.source !== undefined && source === undefined) throw invalidRequest();
    const before = query.before === undefined ? undefined : decodeSignInCursor(query.before);
    if (query.before !== undefined && before === undefined) throw invalidRequest();

    const history = ctx.signInHistory;
    if (!history?.available) return res.json({ available: false });
    const page = await history.page({
      hours,
      limit,
      ...(before ? { before } : {}),
      ...(outcome ? { outcome } : {}),
      ...(source ? { source } : {}),
      usernameOf: (userId) => ctx.store.users().find((user) => user.id === userId)?.username,
    });
    res.json({ available: true, ...page });
  }));

  app.get("/api/security/rules", policyRoute(async (req, res) => {
    queryOf(req, []);
    const policy = ctx.signInPolicy;
    if (!policy?.available) return res.json({ available: false });
    const [bans, exceptions] = await Promise.all([policy.listBans(), policy.listExceptions()]);
    const address = clientAddress(req);
    const currentAddress = address.resolved ? address.address : null;
    res.json({
      available: true,
      bans,
      exceptions,
      currentAddress,
      canCreateBan: currentAddress !== null,
    });
  }));

  app.post("/api/security/bans", sameOriginOnly, policyRoute(async (req, res) => {
    const policy = ctx.signInPolicy;
    if (!policy?.available) throw signInUnavailable();
    const body = bodyOf(req.body, ["range", "duration", "reason"]);
    const range = stringOf(body.range, 64);
    if (!BAN_DURATIONS.includes(body.duration as BanDuration)) throw invalidRequest();
    const duration = body.duration as BanDuration;
    const reason = stringOf(body.reason, 400);
    const ban = await policy.addBan({
      range,
      duration,
      reason,
      actor: { id: admin(req).id, address: clientAddress(req) },
    });
    res.status(201).json(ban);
  }));

  app.delete("/api/security/bans/:id", sameOriginOnly, policyRoute(async (req, res) => {
    const policy = ctx.signInPolicy;
    if (!policy?.available) throw signInUnavailable();
    const id = idOf(String(req.params.id), RULE_ID);
    const result = await policy.removeBan(id, admin(req).id);
    if (!result) throw ruleNotFound();
    res.json(result);
  }));

  app.post("/api/security/exceptions", sameOriginOnly, policyRoute(async (req, res) => {
    const policy = ctx.signInPolicy;
    if (!policy?.available) throw signInUnavailable();
    const body = bodyOf(req.body, ["range"]);
    const range = stringOf(body.range, 64);
    const exception = await policy.addException({
      range,
      actor: { id: admin(req).id, address: clientAddress(req) },
    });
    res.status(201).json(exception);
  }));

  app.delete("/api/security/exceptions/:id", sameOriginOnly, policyRoute(async (req, res) => {
    const policy = ctx.signInPolicy;
    if (!policy?.available) throw signInUnavailable();
    const id = idOf(String(req.params.id), RULE_ID);
    if (!await policy.removeException(id, admin(req).id)) throw ruleNotFound();
    res.status(204).end();
  }));

  app.get("/api/security/locks", policyRoute(async (req, res) => {
    queryOf(req, []);
    const policy = ctx.signInPolicy;
    if (!policy?.available) return res.json({ available: false });
    const users = new Map(ctx.store.users().map((user) => [user.id, user.username]));
    const locks = (await policy.listLocks()).flatMap((lock) => {
      const username = users.get(lock.userId);
      return username === undefined ? [] : [{ ...lock, username }];
    });
    res.json({ available: true, locks });
  }));

  app.delete("/api/security/locks/:userId", sameOriginOnly, policyRoute(async (req, res) => {
    const policy = ctx.signInPolicy;
    if (!policy?.available) throw signInUnavailable();
    const userId = idOf(String(req.params.userId), USER_ID);
    if (!await policy.unlock(userId, admin(req).id)) throw ruleNotFound();
    res.status(204).end();
  }));

  const privateGateErrors: express.ErrorRequestHandler = (error, _req, res, next) => {
    res.setHeader("cache-control", "private, no-store");
    res.setHeader("pragma", "no-cache");
    res.vary("Cookie");
    if (error instanceof SyntaxError && (error as { type?: unknown }).type === "entity.parse.failed") {
      next(invalidRequest());
      return;
    }
    next(error);
  };
  app.use(privatePaths, privateGateErrors);
}
