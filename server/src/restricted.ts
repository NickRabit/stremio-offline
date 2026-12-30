import type { Request, RequestHandler } from "express";
import { AppError } from "./errors.js";

export const restrictedMode = (): boolean => process.env.RESTRICTED_MODE === "1";

export class RestrictedError extends AppError {
  constructor() {
    super("This instance is in restricted mode.", "err.restricted", 403);
  }
}

export function assertUnrestricted(): void {
  if (restrictedMode()) throw new RestrictedError();
}

/** True when this-device sign-out must not rotate every other session. */
export function logoutDenied(body: unknown): boolean {
  return restrictedMode() && Boolean((body as { everywhere?: unknown } | null)?.everywhere);
}

type Rule = { method: string; pattern: RegExp };

/** Express routes case-insensitively and treats a single trailing slash as equivalent, so a
 *  deny rule has to see the same path the router matched. Exactly those two equivalences:
 *  no decoding and no interior-slash collapsing, which Express does not do either. */
const normalizedPath = (path: string): string => {
  const trimmed = path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path;
  return trimmed.toLowerCase();
};

const match = (rules: Rule[], method: string, path: string) => {
  const normalized = normalizedPath(path);
  return rules.some((rule) => rule.method === method.toUpperCase() && rule.pattern.test(normalized));
};

/** Paths are Express-stripped of the `/api` mount, matching OPEN_PATHS (`/addons`, not `/api/addons`). */
export const DENIED_GETS: Rule[] = [
  { method: "GET", pattern: /^\/addons\/[^/]+\/export$/ },
  { method: "GET", pattern: /^\/settings\/export$/ },
  { method: "GET", pattern: /^\/backups$/ },
  { method: "GET", pattern: /^\/backups\/files\/[^/]+$/ },
  { method: "GET", pattern: /^\/logs$/ },
  { method: "GET", pattern: /^\/diagnostics$/ },
  { method: "GET", pattern: /^\/admin\/source-profiles$/ },
  { method: "GET", pattern: /^\/security\/sign-ins$/ },
  { method: "GET", pattern: /^\/security\/sign-ins\/summary$/ },
  { method: "GET", pattern: /^\/security\/rules$/ },
  { method: "GET", pattern: /^\/security\/locks$/ },
  // Guests share the accounts of a shared desktop app; where each of them signed in is not theirs to read.
  { method: "GET", pattern: /^\/auth\/devices$/ },
  { method: "GET", pattern: /^\/users\/[^/]+\/devices$/ },
  // Neither is the television another guest is watching.
  { method: "GET", pattern: /^\/live$/ },
  { method: "GET", pattern: /^\/live\/targets$/ },
  { method: "GET", pattern: /^\/live\/clock$/ },
  { method: "GET", pattern: /^\/parties$/ },
  { method: "GET", pattern: /^\/trackers\/trakt\/connect$/ },
  // Both name directories on the host, which the picker exists to disclose on an install
  // whose owner is at the keyboard. `GET /libraries` stays allowed: it carries names,
  // types and counts, and the interface renders nothing else.
  { method: "GET", pattern: /^\/libraries\/browse$/ },
  { method: "GET", pattern: /^\/libraries\/grants$/ },
  // The split plan carries the absolute root and every name directly under it; the split
  // itself creates libraries, which restricted mode refuses anyway.
  { method: "GET", pattern: /^\/libraries\/[^/]+\/split-plan$/ },
  // Admin media-server reads name remote addresses, server and account ids, and the
  // connection inventory; member metadata stays readable under the plain sign-in gate.
  { method: "GET", pattern: /^\/media-servers$/ },
  { method: "GET", pattern: /^\/media-servers\/export$/ },
  { method: "GET", pattern: /^\/media-servers\/libraries$/ },
  { method: "GET", pattern: /^\/media-servers\/plex\/pins\/[^/]+$/ },
  { method: "GET", pattern: /^\/media-servers\/[^/]+\/libraries$/ },
];

/** Authenticated writes that remain legal in restricted mode. Open paths are skipped before this list. */
export const ALLOWED_MUTATIONS: Rule[] = [
  { method: "POST", pattern: /^\/auth\/logout$/ },
  { method: "POST", pattern: /^\/auth\/two-factor\/setup$/ },
  { method: "POST", pattern: /^\/auth\/two-factor\/enable$/ },
  { method: "POST", pattern: /^\/watchlist$/ },
  { method: "POST", pattern: /^\/watchlist\/offline$/ },
  { method: "PATCH", pattern: /^\/views$/ },
  { method: "PATCH", pattern: /^\/search\/preferences$/ },
  { method: "POST", pattern: /^\/search\/history$/ },
  { method: "POST", pattern: /^\/search\/history\/forget$/ },
  { method: "DELETE", pattern: /^\/search\/history$/ },
  { method: "POST", pattern: /^\/search\/everywhere$/ },
  { method: "POST", pattern: /^\/search\/everywhere\/[^/]+\/poll$/ },
  { method: "POST", pattern: /^\/search\/everywhere\/[^/]+\/page$/ },
  { method: "POST", pattern: /^\/search\/everywhere\/[^/]+\/sources\/[^/]+\/retry$/ },
  { method: "DELETE", pattern: /^\/search\/everywhere\/[^/]+$/ },
  { method: "POST", pattern: /^\/search\/catalog$/ },
  { method: "POST", pattern: /^\/search\/catalog\/[^/]+\/poll$/ },
  { method: "POST", pattern: /^\/search\/catalog\/[^/]+\/page$/ },
  { method: "DELETE", pattern: /^\/search\/catalog\/[^/]+$/ },
  { method: "POST", pattern: /^\/progress$/ },
  { method: "POST", pattern: /^\/progress\/batch$/ },
  { method: "POST", pattern: /^\/watched\/batch$/ },
  { method: "POST", pattern: /^\/progress\/offline$/ },
  { method: "POST", pattern: /^\/progress\/forget$/ },
  { method: "DELETE", pattern: /^\/progress\/[^/]+$/ },
  { method: "PATCH", pattern: /^\/remote-libraries\/[^/]+\/items\/[^/]+\/state$/ },
  { method: "POST", pattern: /^\/remote-libraries\/[^/]+\/items\/[^/]+\/playing$/ },
  { method: "POST", pattern: /^\/library\/favorite$/ },
  { method: "POST", pattern: /^\/library\/folder$/ },
  { method: "POST", pattern: /^\/library\/ops$/ },
  { method: "DELETE", pattern: /^\/library\/ops\/[^/]+$/ },
  { method: "POST", pattern: /^\/library\/source$/ },
  { method: "POST", pattern: /^\/library\/rename$/ },
  { method: "POST", pattern: /^\/library\/move$/ },
  { method: "POST", pattern: /^\/library\/match$/ },
  { method: "POST", pattern: /^\/library\/scan$/ },
  { method: "POST", pattern: /^\/library\/scan\/stop$/ },
  { method: "DELETE", pattern: /^\/library\/suggestion$/ },
  { method: "DELETE", pattern: /^\/library\/item$/ },
  { method: "POST", pattern: /^\/downloads$/ },
  { method: "POST", pattern: /^\/downloads\/bulk$/ },
  { method: "POST", pattern: /^\/downloads\/bulk\/prepare$/ },
  { method: "POST", pattern: /^\/downloads\/actions$/ },
  { method: "POST", pattern: /^\/downloads\/reorder$/ },
  { method: "POST", pattern: /^\/downloads\/[^/]+\/(pause|resume|retry|move)$/ },
  { method: "DELETE", pattern: /^\/downloads\/[^/]+$/ },
  { method: "DELETE", pattern: /^\/downloads$/ },
  { method: "POST", pattern: /^\/device-download$/ },
  { method: "POST", pattern: /^\/device-source$/ },
  { method: "DELETE", pattern: /^\/device-transfers$/ },
  { method: "DELETE", pattern: /^\/device-transfers\/[^/]+$/ },
  { method: "POST", pattern: /^\/client-log$/ },
  { method: "POST", pattern: /^\/client-log\/bundle$/ },
  { method: "POST", pattern: /^\/inspect$/ },
  { method: "POST", pattern: /^\/playback$/ },
  { method: "POST", pattern: /^\/playback\/[^/]+\/(ping|seek|escalate|track|understood|sidecar\/seek)$/ },
  { method: "DELETE", pattern: /^\/playback\/[^/]+$/ },
];

export const isDeniedGet = (method: string, path: string) => match(DENIED_GETS, method, path);
export const isAllowedMutation = (method: string, path: string) => match(ALLOWED_MUTATIONS, method, path);

export const restrictedMiddleware = (opts: {
  isOpen: (req: Request) => boolean;
  isInternal: (req: Request) => boolean;
}): RequestHandler =>
  (req, _res, next) => {
    if (!restrictedMode()) return next();
    if (opts.isOpen(req) || opts.isInternal(req)) return next();
    if (isDeniedGet(req.method, req.path)) return next(new RestrictedError());
    if (req.method.toUpperCase() !== "GET" && !isAllowedMutation(req.method, req.path)) {
      return next(new RestrictedError());
    }
    next();
  };
