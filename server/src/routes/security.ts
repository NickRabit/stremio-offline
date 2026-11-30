import type express from "express";
import { canonicalAddress } from "../client-address.js";
import { AppError } from "../errors.js";
import {
  decodeSignInCursor,
  SIGN_IN_OUTCOMES,
  type SignInOutcome,
} from "../sign-in-history.js";
import { asyncRoute, type RouteContext } from "./context.js";
import { privateAuthResponses } from "./auth.js";

const HOUR_MS = 3_600_000;

const invalidRequest = () =>
  new AppError("The request was not understood.", "err.invalidRequest", 400);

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
}
