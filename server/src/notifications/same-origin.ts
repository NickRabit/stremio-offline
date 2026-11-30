import type express from "express";
import { AppError } from "../errors.js";

export const sameOriginOnly: express.RequestHandler = (req, _res, next) => {
  const fetchSite = req.get("sec-fetch-site");
  if (fetchSite !== undefined && fetchSite !== "same-origin") {
    return next(new AppError("This account may not do that.", "err.notAllowed", 403));
  }
  next();
};
