import type express from "express";
import { RepeatFilter } from "./access-log.js";
import { clientAddress, clientAddressKey, clientAddressLabel } from "./client-address.js";
import { log } from "./logger.js";

const READS = new Set(["GET", "HEAD", "OPTIONS"]);

/** Refuses a change that a browser says another site's page asked for. The session cookie does not
 *  tell them apart: to a browser, another port of the same name is the same site. `none` is the
 *  person or an extension, and a client that is not a browser sends no such header. */
export const refuseForeignChanges = (refused = new RepeatFilter()): express.RequestHandler => (req, res, next) => {
  const site = req.get("sec-fetch-site");
  if (READS.has(req.method) || site === undefined || site === "same-origin" || site === "none") return next();
  const client = clientAddress(req);
  const repeat = refused.record(clientAddressKey(client));
  if (repeat) log("WARN", "Refused a change asked for by another site's page", {
    req: req.id, method: req.method, path: req.path, from: clientAddressLabel(client), site,
    ...(repeat.suppressed ? { alsoRefused: repeat.suppressed } : {}),
  });
  res.status(403).json({ error: "This account may not do that.", messageKey: "err.notAllowed" });
};
