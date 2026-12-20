import type express from "express";
import { requestIsAway } from "../home-network.js";

export interface NetworkDeps {
  store: { settings(): { homeNetworks?: string[] } };
}

export function registerNetworkRoutes(app: express.Application, deps: NetworkDeps): void {
  app.get("/api/network", (req, res) => {
    res.setHeader("cache-control", "private, no-store").json({
      away: requestIsAway(req, deps.store),
    });
  });
}
