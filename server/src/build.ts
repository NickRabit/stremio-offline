import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { NextFunction, Request, Response } from "express";

/** Which image is this? Without it a log tells us nothing about the code that wrote it,
 * so the values are baked in at build time and reported wherever they help:
 * the startup line, /api/status and the settings page. */
export interface BuildInfo { version: string; builtAt?: string; commit?: string }

/** What `build.version` holds when the package file cannot be read. */
export const UNKNOWN_VERSION = "0.0.0";

const version = () => {
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    return JSON.parse(readFileSync(path.join(here, "..", "package.json"), "utf8")).version as string;
  } catch { return UNKNOWN_VERSION; }
};

// Empty for a plain "docker build" without --build-arg; the fields are then simply omitted.
const clean = (value?: string) => value && value.trim() ? value.trim() : undefined;

export const build: BuildInfo = {
  version: version(),
  builtAt: clean(process.env.BUILD_TIME),
  commit: clean(process.env.GIT_COMMIT),
};

export const APP_VERSION_HEADER = "x-app-version";

export function appVersionHeader(version: string = build.version): (req: Request, res: Response, next: NextFunction) => void {
  // A server that cannot tell its own version says nothing: an open tab would otherwise read
  // every answer as an update and reload on its next navigation.
  return (_req, res, next) => {
    if (version && version !== UNKNOWN_VERSION) res.setHeader(APP_VERSION_HEADER, version);
    next();
  };
}

/** Short form for the log line and the interface: 2026-09-03 12:40 · a1b2c3d */
export const describeBuild = () => [build.version, build.builtAt, build.commit].filter(Boolean).join(" · ");
