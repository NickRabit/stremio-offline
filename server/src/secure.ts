import type { Request, RequestHandler } from "express";

/**
 * Secure mode keeps every third-party byte on the server side: the browser talks
 * only to this instance, so a poster URL never reaches the network the user sits
 * on. It is a setting rather than an environment variable, because it is the kind
 * of thing somebody wants to try both ways without recreating the container.
 */
let current: () => boolean = () => true;

export const configureSecureMode = (read: () => boolean) => { current = read; };
export const secureMode = (): boolean => current();

const POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  // Vite inlines the critical style block, and the player sets sizes from script.
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self'",
  "connect-src 'self'",
  "media-src 'self' blob:",
  "worker-src 'self' blob:",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "object-src 'none'",
];

/** Off, the page keeps loading remote artwork the way it always did. */
const imgSrc = () => (secureMode() ? "img-src 'self' data: blob:" : "img-src 'self' data: blob: https: http:");
const frameSrc = () => secureMode() ? undefined : "frame-src 'self' https://www.youtube-nocookie.com";

export const contentSecurityPolicy = (): string => [...POLICY, imgSrc(), frameSrc()].filter((value): value is string => Boolean(value)).join("; ");

/** The native apps show the films and pictures they keep in themselves, from an address only they answer. */
const APP = /\bStremioOffline(Phone|Pad|Mac)\//;
/** The Mac app around the page of the server it runs itself. It opens films, but keeps none of this server. */
const MAC_SERVER = /\bStremioOfflineMacServer\//;

/** What the page may load, as asked for by this client. The app hands it films it keeps, and at an address of the device those it opens itself. */
export const pagePolicy = (req: Request): string => {
  const policy = contentSecurityPolicy(), agent = req.get("user-agent") ?? "";
  const keeps = APP.test(agent);
  if (!keeps && !MAC_SERVER.test(agent)) return policy;
  const opens = policy.replace(/media-src [^;]*/, "$& http://127.0.0.1:*");
  return keeps ? opens.replace(/(^|; )(media-src|img-src) /g, "$1$2 pocket: ") : opens;
};

/** The one script that may compile WebAssembly: the worker that draws ASS subtitles. A worker
 *  follows the policy of its own response, so the page itself never gets the permission. */
const SUBTITLE_RENDERER = /^\/assets\/ass-renderer-[\w-]+\.js$/;

export const subtitleRendererPolicy = (): RequestHandler => (req, res, next) => {
  if (SUBTITLE_RENDERER.test(req.path)) {
    res.setHeader("content-security-policy", contentSecurityPolicy().replace("script-src 'self'", "script-src 'self' 'wasm-unsafe-eval'"));
  }
  next();
};

/**
 * The policy is the enforcement half of secure mode: rewriting addresses stops the
 * known leaks, this stops the ones nobody thought of.
 */
export const securityHeaders = (): RequestHandler => (req, res, next) => {
  res.setHeader("content-security-policy", pagePolicy(req));
  res.setHeader("referrer-policy", "no-referrer");
  res.setHeader("x-content-type-options", "nosniff");
  next();
};
