import type { IncomingMessage, Server } from "node:http";
import type { RequestHandler } from "express";

/** A narrow view of `process.parentPort`, the channel Electron adds to a utility process. */
export interface UtilityParentPort {
  postMessage(message: unknown): void;
  on?(event: "message", listener: (message: unknown) => void): unknown;
}

/** What the helper needs from an express application, so a test can pass a bare listener. */
export interface Listenable {
  listen(port: number, host: string, onListening: (...args: unknown[]) => void): Server;
}

export interface BoundAddress {
  port: number;
  address: string;
}

export interface BoundServer extends BoundAddress {
  server: Server;
}

export interface StartServerOptions {
  app: Listenable;
  port: number;
  host: string;
  /** The utility parent, when the desktop shell started this process. */
  parentPort?: UtilityParentPort | null;
  env?: NodeJS.ProcessEnv;
}

/** Outside the desktop shell the server keeps listening on every interface, port 8080. */
export function resolveListenTarget(env: NodeJS.ProcessEnv = process.env): { port: number; host: string } {
  return { port: Number(env.PORT ?? 8080), host: env.HOST ?? "0.0.0.0" };
}

export function utilityParentPort(): UtilityParentPort | null {
  const parent = (process as unknown as { parentPort?: unknown }).parentPort;
  if (typeof parent !== "object" || parent === null) return null;
  return typeof (parent as { postMessage?: unknown }).postMessage === "function" ? parent as UtilityParentPort : null;
}

/** Tells the desktop shell that a start is still loading, so a slow first start after an
 *  upgrade is waited for and only a child that falls silent is given up on. */
export function reportProgress(parentPort: UtilityParentPort | null = utilityParentPort()): void {
  parentPort?.postMessage({ type: "progress" });
}

const UPLOAD_LIMIT_MS = 60 * 60_000;
const BODY_LIMIT_MS = 5 * 60_000;
const timers = new WeakMap<IncomingMessage, NodeJS.Timeout>();

/** Node's own limit is as long as the longest upload needs, so every other request is held to five
 *  minutes here: anybody can begin one, signed in or not. */
export const bodyTimeLimit = (ms = BODY_LIMIT_MS): RequestHandler => (req, _res, next) => {
  if (req.headers["transfer-encoding"] !== undefined || Number(req.headers["content-length"]) > 0) {
    const timer = setTimeout(() => { if (!req.complete) req.destroy(); }, ms).unref();
    timers.set(req, timer);
    req.once("close", () => clearTimeout(timer));
  }
  next();
};

/** For a route that knows who is asking and expects a big body. */
export const allowLongBody = (req: IncomingMessage): void => clearTimeout(timers.get(req));

/** Tells the desktop shell that the coming end of this process is a restart, not a crash. */
export function announceRestart(parentPort: UtilityParentPort | null = utilityParentPort()): void {
  parentPort?.postMessage({ type: "restarting" });
}

/**
 * Binds the listener and answers with the address the OS handed out. The parent is told only
 * after the bind succeeded, and the actual port is written back to `process.env.PORT` first:
 * internal playback links are built from that variable, so a request for port 0 has to leave
 * it holding the port the socket really took.
 */
export function startServer(options: StartServerOptions): Promise<BoundServer> {
  const env = options.env ?? process.env;
  const parentPort = options.parentPort === undefined ? utilityParentPort() : options.parentPort;
  return new Promise<BoundServer>((resolve, reject) => {
    const fail = (error: NodeJS.ErrnoException) => {
      parentPort?.postMessage({
        type: "error",
        code: typeof error.code === "string" ? error.code : null,
        message: error.message,
      });
      reject(error);
    };
    const server = options.app.listen(options.port, options.host, (...args: unknown[]) => {
      // Express hands this callback to a `listen` failure as well (it registers it once for the
      // error event), so a bind that did not happen can arrive here with an argument. The
      // `error` listener below is the one that reports it, with the code the parent needs.
      if (args.length > 0) return;
      server.removeListener("error", fail);
      const bound = server.address();
      if (bound === null || typeof bound === "string") {
        server.close();
        fail(new Error("The server did not report a bound address."));
        return;
      }
      env.PORT = String(bound.port);
      parentPort?.postMessage({ type: "ready", port: bound.port, address: bound.address });
      resolve({ server, port: bound.port, address: bound.address });
    });
    // Node cuts a request off after five minutes, and an uploaded backup may take longer on a slow line.
    server.requestTimeout = UPLOAD_LIMIT_MS;
    server.once("error", fail);
  });
}
