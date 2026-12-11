import type express from "express";
import { AppError } from "./errors.js";

/** The routes a media element reads as the film itself, byte by byte. */
const MEDIA_BYTES = /^\/(?:api\/)?media\/|^\/tv-addon\/media\//;

export const isMediaBytesPath = (path: string): boolean => MEDIA_BYTES.test(path);

const statusOf = (error: unknown): number | undefined => {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === "number" && status >= 400 && status <= 599 ? status : undefined;
};

/** The status a failed media read answers with: the error's own, or 502 for a source that failed. */
export const mediaFailureStatus = (error: unknown): number => statusOf(error) ?? 502;

/** A media element counts the body of an error as bytes of the film: Safari asks for its next
 *  range exactly as many bytes further on, and Chrome reports a format error. A failed read
 *  therefore answers with its status alone, and one that already sent part of the film is cut
 *  rather than followed by anything. Returns false for a route that is not a media read. */
export function answerMediaFailure(error: unknown, req: express.Request, res: express.Response): boolean {
  if (!isMediaBytesPath(req.path)) return false;
  if (res.headersSent) {
    res.destroy();
    return true;
  }
  for (const name of ["content-type", "content-length", "content-range", "content-encoding", "content-disposition"]) res.removeHeader(name);
  const retryAfter = (error as { retryAfterMs?: unknown } | null)?.retryAfterMs;
  if (typeof retryAfter === "number" && retryAfter > 0) res.setHeader("retry-after", String(Math.max(1, Math.round(retryAfter / 1000))));
  res.status(mediaFailureStatus(error)).setHeader("content-length", "0");
  res.end();
  return true;
}

const REFUSALS = new Set(["ECONNREFUSED", "ECONNRESET", "EPIPE", "EAI_AGAIN", "UND_ERR_SOCKET", "UND_ERR_CLOSED"]);

/** The system or client code a failed request names, looked up along its causes: `fetch failed`
 *  says nothing by itself. */
export function failureCode(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current && typeof current === "object"; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string" && code) return code;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

/** The code of a connection the host refused or dropped before it answered, as opposed to a
 *  host that stays silent, an abort, or a refusal of our own. */
export function refusalCode(error: unknown): string | undefined {
  if (error instanceof AppError || (error instanceof Error && error.name === "AbortError")) return undefined;
  const code = failureCode(error);
  return code && REFUSALS.has(code) ? code : undefined;
}
