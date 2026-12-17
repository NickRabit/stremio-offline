import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import express from "express";
import { withProxiedArtwork } from "../addon-view.js";
import { addonIdentity, applyAddonManifestRefreshes } from "../addon-identity.js";
import type { RefreshOutcome } from "../addon-refresh.js";
import { messageKeyOf } from "../errors.js";
import { ImageProxy } from "../images.js";
import { homeCatalogSelectionKey } from "../home.js";
import { defaultDownloadSettings } from "../naming.js";
import { roleMiddleware } from "../roles.js";
import { publicAddon, setDnsLookup, setFetchTransport } from "../security.js";
import type { Store } from "../store.js";
import type { AddonOrders, AddonRecord, AddonRole } from "../types.js";
import { emptyUserData, type UserData, type UserRecord } from "../users.js";
import type { StopContentOptions } from "../revocation.js";
import { registerAddonsRoutes, type AddonsDeps } from "./addons.js";

interface Harness {
  base: string;
  demote: (id: string) => void;
  viewed: AddonRecord[];
  stored: () => AddonRecord[];
  data: (id: string) => UserData | undefined;
  setChild(value: boolean): void;
  refreshes: RefreshOutcome[][];
  updates: unknown[];
  stopCalls: StopContentOptions[];
  instanceOrders: () => AddonOrders | undefined;
  /** How many writes are waiting for `releaseWrites`, so a test can interleave two of them. */
  pendingWrites(): number;
  holdWrites(): void;
  releaseWrites(): void;
  close(): Promise<void>;
}

const addon = (key: string, role: AddonRole = "both"): AddonRecord => ({
  key,
  manifestUrl: `https://${key}.example/manifest.json`,
  role,
  enabled: true,
  globalSearch: true,
  addedAt: "2024-01-01T00:00:00.000Z",
  manifest: { id: key, name: `Addon ${key}`, version: "1.0.0" },
  downloadSettings: defaultDownloadSettings(),
});

const ADA = "usr_00000001";
const BOB = "usr_00000002";
const CAROL = "usr_00000003";
const admin = { id: ADA, username: "ada", role: "admin" } as unknown as UserRecord;
const ordinary = { id: BOB, username: "bob", role: "user" } as unknown as UserRecord;
const other = { id: CAROL, username: "carol", role: "user" } as unknown as UserRecord;
/** An addon both ordinary accounts may see; one without `allowedUsers` is the administrator's alone. */
const granted = (key: string): AddonRecord => ({ ...addon(key), allowedUsers: [BOB, CAROL] });
const catalogued = (key: string, options: { role?: AddonRole; search?: boolean; catalogs?: boolean } = {}): AddonRecord => {
  const record = granted(key);
  return {
    ...record,
    role: options.role ?? "both",
    manifest: {
      ...record.manifest,
      ...(options.catalogs === false ? {} : {
        catalogs: [{ type: "movie", id: "top", ...(options.search === false ? {} : { extra: [{ name: "search" }] }) }],
      }),
    },
  };
};

interface MountOptions {
  publicAddonView?: AddonsDeps["publicAddonView"];
}

/** The routes take everything they need from the context, so the app here is a real express
 *  instance over fake collaborators that record what they were asked to do. */
const mount = async (records: AddonRecord[] = [addon("alpha")], options: MountOptions = {}): Promise<Harness> => {
  // `users` lives in the state, not only behind `store.users()`: a mutator reads the state,
  // and the write-time role check is one of the things that does.
  const state = { addons: records, users: [admin, ordinary, other], userData: { [BOB]: emptyUserData(), [CAROL]: emptyUserData() } as Record<string, UserData>, addonOrders: undefined as AddonOrders | undefined };
  const viewed: AddonRecord[] = [];
  const refreshes: RefreshOutcome[][] = [];
  const stopCalls: StopContentOptions[] = [];
  const updates: unknown[] = [];
  let child = false;
  const userOf = (req: express.Request) =>
    req.header("x-user") === BOB ? (child ? { ...ordinary, child: true } : ordinary) : req.header("x-user") === CAROL ? other : admin;
  // A write can be held, so two requests can both read the state before either mutator runs.
  let held: Array<() => void> = [];
  let holding = false;
  const store = {
    addons: () => state.addons,
    addonOrders: () => state.addonOrders,
    libraries: () => [],
    users: () => state.users,
    userData: (id: string) => state.userData[id] ?? emptyUserData(),
    update: async (mutate: (value: typeof state) => unknown) => {
      if (holding) {
        await new Promise<void>((resolve, reject) => {
          held.push(() => {
            try {
              updates.push(mutate(state));
              resolve();
            } catch (error) {
              reject(error);
            }
          });
        });
        return;
      }
      updates.push(mutate(state));
    },
  } as unknown as Store;
  const deps: AddonsDeps = {
    store,
    needsSetup: () => false,
    currentSession: () => undefined,
    currentUser: userOf,
    currentDevice: () => undefined,
    isSecure: () => false,
    stopOwnedPlayback: async () => undefined,
    stopUserSessions: async () => undefined,
    requireAccess: () => undefined,
    stopContentAccess: async (options) => { stopCalls.push(options); },
    storeRefreshed: async (outcomes) => {
      refreshes.push(outcomes);
      for (const addonKey of applyAddonManifestRefreshes(state.addons, outcomes)) stopCalls.push({ addonKey });
    },
    publicAddonView: options.publicAddonView ?? ((record) => {
      viewed.push(record);
      const view = { ...publicAddon(record), viewed: true };
      return view;
    }),
  };
  const app = express();
  app.use(express.json());
  // The gate index.ts mounts ahead of these routes, so a test of what an ordinary user may
  // reach exercises the same refusal the running server answers with.
  app.use("/api", roleMiddleware({
    isOpen: () => false,
    isInternal: () => false,
    roleOf: (req) => userOf(req).role,
    childOf: (req) => {
      const user = userOf(req);
      return { child: Boolean(user.child), catalogue: Boolean(user.catalogue) };
    },
  }));
  registerAddonsRoutes(app, deps);
  app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const status = typeof (error as { status?: unknown }).status === "number" ? (error as { status: number }).status : 400;
    res.status(status).json({ error: error instanceof Error ? error.message : String(error), messageKey: messageKeyOf(error) });
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  return {
    base: `http://127.0.0.1:${port}`,
    viewed,
    refreshes,
    updates,
    stopCalls,
    instanceOrders: () => state.addonOrders,
    stored: () => state.addons,
    demote: (id: string) => { state.users = state.users.map((user) => user.id === id ? { ...user, role: "user" } as UserRecord : user); },
    data: (id: string) => state.userData[id],
    setChild: (value) => { child = value; },
    pendingWrites: () => held.length,
    holdWrites: () => { holding = true; },
    releaseWrites: () => { const waiting = held; held = []; for (const run of waiting) run(); },
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
};

const api = (base: string, pathname: string, init: { method?: string; body?: unknown; user?: string } = {}) =>
  fetch(`${base}${pathname}`, {
    method: init.method ?? "GET",
    headers: {
      ...(init.body === undefined ? {} : { "content-type": "application/json" }),
      ...(init.user ? { "x-user": init.user } : {}),
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });

const useManifestTransport = (
  t: TestContext,
  manifests: (url: URL) => { id: string; name: string; version: string; resources?: string[] },
) => {
  setDnsLookup((_hostname, options, callback) => {
    if (options.all) callback(null, [{ address: "8.8.8.8", family: 4 }]);
    else callback(null, "8.8.8.8", 4);
  });
  setFetchTransport(async (url) => new Response(JSON.stringify(manifests(url)), {
    status: 200,
    headers: { "content-type": "application/json" },
  }));
  t.after(() => {
    setDnsLookup();
    setFetchTransport();
  });
};

const keysOf = (harness: Harness) => harness.stored().map((record) => record.key);
const failure = async (response: Response) => (await response.json()) as { error: string; messageKey?: string };

test("GET /api/addons passes every record through publicAddonView", async (t) => {
  const harness = await mount([addon("alpha"), addon("beta")]);
  t.after(harness.close);
  const response = await api(harness.base, "/api/addons");
  assert.equal(response.status, 200);
  const body = await response.json() as Array<{ key: string; viewed?: boolean }>;
  assert.deepEqual(body.map((item) => item.key), ["alpha", "beta"]);
  assert.deepEqual(body.map((item) => item.viewed), [true, true]);
  assert.deepEqual(harness.viewed.map((record) => record.key), ["alpha", "beta"]);
});

test("an addon view proxies its manifest background", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "addon-view-artwork-"));
  const proxy = new ImageProxy(directory);
  await proxy.load();
  t.after(async () => {
    await proxy.flush();
    await rm(directory, { recursive: true, force: true });
  });
  const background = "https://art.example/background.jpg";
  const record = addon("art");
  (record.manifest as typeof record.manifest & { background?: string }).background = background;
  const harness = await mount([record], {
    publicAddonView: (item) => withProxiedArtwork(publicAddon(item), proxy),
  });
  t.after(harness.close);

  const response = await api(harness.base, "/api/addons");
  assert.equal(response.status, 200);
  const body = await response.json() as Array<{ manifest: { background?: string } }>;
  assert.match(body[0]!.manifest.background!, /^\/api\/image\//);
});

test("GET /api/addons answers an ordinary user with the addons granted to them", async (t) => {
  const harness = await mount([addon("alpha"), { ...addon("beta"), allowedUsers: [BOB] }]);
  t.after(harness.close);

  const administrator = await (await api(harness.base, "/api/addons")).json() as Array<{ key: string }>;
  assert.deepEqual(administrator.map((item) => item.key), ["alpha", "beta"], "an administrator sees every addon");

  const user = await (await api(harness.base, "/api/addons", { user: BOB })).json() as Array<{ key: string }>;
  assert.deepEqual(user.map((item) => item.key), ["beta"], "a user sees only what was granted to them");
});

test("GET /api/addons/orders reports where each custom order comes from", async (t) => {
  const harness = await mount([catalogued("alpha"), catalogued("beta")]);
  t.after(harness.close);
  await api(harness.base, "/api/addons/orders/catalogs", { method: "PUT", body: { order: ["beta", "alpha"] } });

  const adminOrders = await (await api(harness.base, "/api/addons/orders")).json() as {
    catalogs: { source: string; keys: string[] };
    search: { source: string; keys: string[] };
  };
  assert.deepEqual(adminOrders.catalogs, { source: "own", keys: ["beta", "alpha"] });

  const bobOrders = await (await api(harness.base, "/api/addons/orders", { user: BOB })).json() as {
    catalogs: { source: string; keys: string[] };
    search: { source: string; keys: string[] };
  };
  assert.deepEqual(bobOrders.catalogs, { source: "instance", keys: ["beta", "alpha"] });
  assert.equal(bobOrders.search.source, "streams");
});

test("GET /api/addons/orders lists only the addons that take part in each resource", async (t) => {
  const harness = await mount([
    catalogued("searchable"),
    catalogued("browse-only", { search: false }),
    catalogued("source", { role: "source" }),
    addon("without-catalogs"),
  ]);
  t.after(harness.close);

  const body = await (await api(harness.base, "/api/addons/orders")).json() as {
    catalogs: { source: string; keys: string[] };
    search: { source: string; keys: string[] };
  };
  assert.deepEqual(body.catalogs, { source: "streams", keys: ["searchable", "browse-only"] });
  assert.deepEqual(body.search, { source: "streams", keys: ["searchable"] });
});

test("an administrator stores the instance catalog order without touching account data", async (t) => {
  const harness = await mount([catalogued("alpha"), catalogued("beta")]);
  t.after(harness.close);
  const bobBefore = structuredClone(harness.data(BOB));

  assert.equal((await api(harness.base, "/api/addons/orders/catalogs", { method: "PUT", body: { order: ["beta", "alpha"] } })).status, 204);
  assert.deepEqual(harness.instanceOrders(), { catalogs: ["beta", "alpha"] });
  assert.deepEqual(harness.data(BOB), bobBefore);
  assert.equal(harness.data(ADA), undefined);

  const bobOrders = await (await api(harness.base, "/api/addons/orders", { user: BOB })).json() as {
    catalogs: { source: string; keys: string[] };
  };
  assert.deepEqual(bobOrders.catalogs, { source: "instance", keys: ["beta", "alpha"] });
});

test("an ordinary account's custom order wins only for that account", async (t) => {
  const harness = await mount([catalogued("alpha"), catalogued("beta"), catalogued("gamma")]);
  t.after(harness.close);
  await api(harness.base, "/api/addons/orders/catalogs", { method: "PUT", body: { order: ["gamma", "alpha", "beta"] } });
  const carolBefore = structuredClone(harness.data(CAROL));

  assert.equal((await api(harness.base, "/api/addons/orders/catalogs", {
    method: "PUT", user: BOB, body: { order: ["beta", "alpha"] },
  })).status, 204);
  assert.deepEqual(harness.data(BOB)?.addonOrders, { catalogs: ["beta", "alpha"] });
  assert.deepEqual(harness.data(CAROL), carolBefore);
  assert.deepEqual(harness.instanceOrders(), { catalogs: ["gamma", "alpha", "beta"] });

  const ordersOf = async (user?: string) => (await (await api(harness.base, "/api/addons/orders", { user })).json()) as {
    catalogs: { source: string; keys: string[] };
  };
  assert.deepEqual((await ordersOf(BOB)).catalogs, { source: "own", keys: ["beta", "alpha", "gamma"] });
  assert.deepEqual((await ordersOf(CAROL)).catalogs, { source: "instance", keys: ["gamma", "alpha", "beta"] });
});

test("resetting or filtering a custom order to empty removes the whole optional object", async (t) => {
  const harness = await mount([catalogued("alpha"), catalogued("beta")]);
  t.after(harness.close);

  await api(harness.base, "/api/addons/orders/catalogs", { method: "PUT", user: BOB, body: { order: ["beta", "alpha"] } });
  await api(harness.base, "/api/addons/orders/catalogs", { method: "PUT", user: BOB, body: { order: null } });
  assert.equal(harness.data(BOB)?.addonOrders, undefined);

  await api(harness.base, "/api/addons/orders/search", { method: "PUT", user: BOB, body: { order: ["alpha"] } });
  await api(harness.base, "/api/addons/orders/search", { method: "PUT", user: BOB, body: { order: ["missing"] } });
  assert.equal(harness.data(BOB)?.addonOrders, undefined);

  await api(harness.base, "/api/addons/orders/catalogs", { method: "PUT", body: { order: ["alpha"] } });
  await api(harness.base, "/api/addons/orders/catalogs", { method: "PUT", body: { order: null } });
  assert.equal(harness.instanceOrders(), undefined);
});

test("writes that change nothing return false and do not touch the state", async (t) => {
  const harness = await mount([catalogued("alpha"), catalogued("beta")]);
  t.after(harness.close);

  await api(harness.base, "/api/addons/orders/catalogs", { method: "PUT", user: BOB, body: { order: ["alpha"] } });
  harness.updates.length = 0;
  await api(harness.base, "/api/addons/orders/catalogs", { method: "PUT", user: BOB, body: { order: ["alpha"] } });
  assert.deepEqual(harness.updates, [false]);

  harness.updates.length = 0;
  await api(harness.base, "/api/addons/orders/search", { method: "PUT", user: BOB, body: { order: null } });
  assert.deepEqual(harness.updates, [false]);

  await api(harness.base, "/api/addons/order", { method: "PUT", user: BOB, body: { order: ["alpha"] } });
  harness.updates.length = 0;
  await api(harness.base, "/api/addons/order", { method: "PUT", user: BOB, body: { order: ["alpha"] } });
  assert.deepEqual(harness.updates, [false]);
});

test("custom order routes refuse malformed input, unknown resources and children", async (t) => {
  const harness = await mount([catalogued("alpha")]);
  t.after(harness.close);

  const unknown = await api(harness.base, "/api/addons/orders/streams", { method: "PUT", body: { order: ["alpha"] } });
  assert.equal(unknown.status, 400);
  assert.equal((await failure(unknown)).messageKey, "err.invalidRequest");

  const malformed = await api(harness.base, "/api/addons/orders/catalogs", { method: "PUT", body: { order: "alpha" } });
  assert.equal(malformed.status, 400);
  assert.equal((await failure(malformed)).messageKey, "err.invalidRequest");

  harness.setChild(true);
  assert.equal((await api(harness.base, "/api/addons/orders", { user: BOB })).status, 403);
  assert.equal((await api(harness.base, "/api/addons/orders/catalogs", {
    method: "PUT", user: BOB, body: { order: ["alpha"] },
  })).status, 403);
});

test("GET /api/addons keeps streams in their own order after a catalog order is set", async (t) => {
  const harness = await mount([catalogued("alpha"), catalogued("beta")]);
  t.after(harness.close);
  await api(harness.base, "/api/addons/orders/catalogs", { method: "PUT", body: { order: ["beta", "alpha"] } });

  const streams = await (await api(harness.base, "/api/addons")).json() as Array<{ key: string }>;
  assert.deepEqual(streams.map((addon) => addon.key), ["alpha", "beta"]);
});

test("PATCH /api/addons/:key sets allowedUsers and collapses duplicates", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const response = await api(harness.base, "/api/addons/alpha", { method: "PATCH", body: { allowedUsers: [BOB, BOB] } });
  assert.equal(response.status, 200);
  assert.deepEqual(harness.stored()[0]!.allowedUsers, [BOB]);
  assert.deepEqual((await response.json() as { allowedUsers: string[] }).allowedUsers, [BOB], "the dashboard is told the grants");
});

test("PATCH /api/addons/:key refuses an account that does not exist", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const response = await api(harness.base, "/api/addons/alpha", { method: "PATCH", body: { allowedUsers: ["usr_ffffffff"] } });
  assert.equal(response.status, 400);
  const body = await failure(response);
  assert.equal(body.messageKey, "err.unknownUser");
  assert.equal(body.error, "That account does not exist.");
  assert.equal(harness.stored()[0]!.allowedUsers, undefined, "a refused id leaves the addon as it was");
});

test("PATCH /api/addons/:key keeps a dormant grant the request cannot name", async (t) => {
  const harness = await mount([{ ...addon("alpha"), allowedUsers: [ADA, BOB] }]);
  t.after(harness.close);
  // ADA holds that grant from before the promotion. The dashboard hides the grant pane for an
  // administrator, so the list it sends names the ordinary accounts only, and taking the
  // request literally would throw away the one thing a demotion has to give back.
  const cleared = await api(harness.base, "/api/addons/alpha", { method: "PATCH", body: { allowedUsers: [] } });
  assert.equal(cleared.status, 200);
  assert.deepEqual(harness.stored()[0]!.allowedUsers, [ADA]);

  const echoed = await api(harness.base, "/api/addons/alpha", { method: "PATCH", body: { allowedUsers: [ADA, BOB] } });
  assert.equal(echoed.status, 200, "sending the dormant id back is not a grant being made");
  assert.deepEqual(harness.stored()[0]!.allowedUsers, [ADA, BOB]);
});

test("PATCH /api/addons/:key refuses an administrator's id", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const response = await api(harness.base, "/api/addons/alpha", { method: "PATCH", body: { allowedUsers: [ADA] } });
  assert.equal(response.status, 400);
  assert.equal((await failure(response)).messageKey, "err.adminAlwaysUsesAddons");
  assert.equal(harness.stored()[0]!.allowedUsers, undefined);
});

test("a PATCH that names only globalSearch leaves the role a queued PATCH set", async (t) => {
  const harness = await mount([addon("alpha")]);
  t.after(harness.close);
  harness.holdWrites();

  // Both requests read the record before either write runs. The second names only
  // globalSearch, so the role the first set has to survive it.
  const role = api(harness.base, "/api/addons/alpha", { method: "PATCH", body: { role: "source" } });
  while (harness.pendingWrites() < 1) await new Promise((resolve) => setImmediate(resolve));
  const search = api(harness.base, "/api/addons/alpha", { method: "PATCH", body: { globalSearch: false } });
  while (harness.pendingWrites() < 2) await new Promise((resolve) => setImmediate(resolve));
  harness.releaseWrites();

  const [first, second] = await Promise.all([role, search]);
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.equal(harness.stored()[0]!.role, "source", "a field the second request never named was written over");
  assert.equal(harness.stored()[0]!.globalSearch, false);
});

test("PATCH /api/addons/:key persists the Home switch, takes only a boolean and reads an absent one as on", async (t) => {
  const harness = await mount([addon("alpha")]);
  t.after(harness.close);
  assert.equal(harness.stored()[0]!.showOnHome, undefined, "a record written before the switch reads as on");

  const off = await api(harness.base, "/api/addons/alpha", { method: "PATCH", body: { showOnHome: false } });
  assert.equal(off.status, 200);
  assert.equal(harness.stored()[0]!.showOnHome, false);
  assert.equal((await off.json() as { showOnHome?: boolean }).showOnHome, false, "the public view carries the field");

  const untouched = await api(harness.base, "/api/addons/alpha", { method: "PATCH", body: { showOnHome: "off" } });
  assert.equal(untouched.status, 200);
  assert.equal(harness.stored()[0]!.showOnHome, false, "a value that is not a boolean is not taken");

  const renamed = await api(harness.base, "/api/addons/alpha", { method: "PATCH", body: { globalSearch: false } });
  assert.equal(renamed.status, 200);
  assert.equal(harness.stored()[0]!.showOnHome, false, "a patch that does not mention the switch leaves it alone");

  const on = await api(harness.base, "/api/addons/alpha", { method: "PATCH", body: { showOnHome: true } });
  assert.equal(on.status, 200);
  assert.equal(harness.stored()[0]!.showOnHome, true);
});

test("PATCH /api/addons/:key stores an explicit Home row list and null restores all rows", async (t) => {
  const record = addon("alpha");
  record.homeCatalogs = [
    homeCatalogSelectionKey("movie", "top"),
    homeCatalogSelectionKey("series", "shows"),
  ];
  record.manifest.catalogs = [
    { id: "top", type: "movie" },
    { id: "shows", type: "series" },
  ];
  const harness = await mount([record]);
  t.after(harness.close);

  const listed = await api(harness.base, "/api/addons/alpha", {
    method: "PATCH",
    body: { homeCatalogs: [
      homeCatalogSelectionKey("movie", "top"),
      homeCatalogSelectionKey("movie", "missing"),
      homeCatalogSelectionKey("movie", "top"),
    ] },
  });
  assert.equal(listed.status, 200);
  assert.deepEqual(harness.stored()[0]!.homeCatalogs, [homeCatalogSelectionKey("movie", "top")]);

  const all = await api(harness.base, "/api/addons/alpha", { method: "PATCH", body: { homeCatalogs: null } });
  assert.equal(all.status, 200);
  assert.equal("homeCatalogs" in harness.stored()[0]!, false);
});

test("PUT /api/addons/order filters the list against the visibility the write lands on", async (t) => {
  const harness = await mount([granted("alpha"), granted("beta")]);
  t.after(harness.close);
  harness.holdWrites();

  const writing = api(harness.base, "/api/addons/order", { method: "PUT", user: BOB, body: { order: ["alpha", "beta"] } });
  while (harness.pendingWrites() < 1) await new Promise((resolve) => setImmediate(resolve));
  // Bob loses beta while the order waits, so a key read before the write must not reach it.
  harness.stored()[1]!.allowedUsers = [];
  harness.releaseWrites();

  assert.equal((await writing).status, 204);
  assert.deepEqual(harness.data(BOB)?.addonOrder, ["alpha"], "a key the caller lost while the write waited was written anyway");
});

test("DELETE /api/addons/:key removes only the named key", async (t) => {
  const harness = await mount([addon("alpha"), addon("beta"), addon("gamma")]);
  t.after(harness.close);
  const response = await api(harness.base, "/api/addons/beta", { method: "DELETE" });
  assert.equal(response.status, 204);
  assert.deepEqual(keysOf(harness), ["alpha", "gamma"]);
});

test("GET /api/addons/:key/export refuses an unknown key", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const response = await api(harness.base, "/api/addons/nobody/export");
  assert.equal(response.status, 400);
  assert.equal(await response.json().then((body) => (body as { messageKey?: string }).messageKey), "err.addonNotFound");
});

test("GET /api/addons/:key/export hands out the token-bearing address of a known key", async (t) => {
  const record = addon("alpha");
  record.manifestUrl = "https://alpha.example/manifest.json?token=secret";
  const harness = await mount([record]);
  t.after(harness.close);
  const response = await api(harness.base, "/api/addons/alpha/export");
  assert.equal(response.status, 200);
  const body = await response.json() as { manifestUrl?: string; manifest?: { id?: string } };
  assert.equal(body.manifestUrl, "https://alpha.example/manifest.json?token=secret");
  assert.equal(body.manifest?.id, "alpha");
});

test("POST /api/addons/:key/move moves by one in each direction", async (t) => {
  const harness = await mount([addon("alpha"), addon("beta"), addon("gamma")]);
  t.after(harness.close);
  assert.equal((await api(harness.base, "/api/addons/beta/move", { method: "POST", body: { direction: -1 } })).status, 204);
  assert.deepEqual(keysOf(harness), ["beta", "alpha", "gamma"]);
  assert.equal((await api(harness.base, "/api/addons/beta/move", { method: "POST", body: { direction: 1 } })).status, 204);
  assert.deepEqual(keysOf(harness), ["alpha", "beta", "gamma"]);
});

test("POST /api/addons/:key/move is a no-op at either end of the list", async (t) => {
  const harness = await mount([addon("alpha"), addon("beta"), addon("gamma")]);
  t.after(harness.close);
  assert.equal((await api(harness.base, "/api/addons/alpha/move", { method: "POST", body: { direction: -1 } })).status, 204);
  assert.deepEqual(keysOf(harness), ["alpha", "beta", "gamma"]);
  assert.equal((await api(harness.base, "/api/addons/gamma/move", { method: "POST", body: { direction: 1 } })).status, 204);
  assert.deepEqual(keysOf(harness), ["alpha", "beta", "gamma"]);
});

test("POST /api/addons/:key/move stays administrator-only", async (t) => {
  const harness = await mount([addon("alpha"), addon("beta")]);
  t.after(harness.close);
  const response = await api(harness.base, "/api/addons/alpha/move", { method: "POST", user: BOB, body: { direction: 1 } });
  assert.equal(response.status, 403);
  assert.equal((await failure(response)).messageKey, "err.notAllowed");
  assert.deepEqual(keysOf(harness), ["alpha", "beta"], "a refused move leaves the global order alone");
  assert.equal((await api(harness.base, "/api/addons/alpha/move", { method: "POST", body: { direction: 1 } })).status, 204);
  assert.deepEqual(keysOf(harness), ["beta", "alpha"], "the administrator still reorders the instance");
});

test("PUT /api/addons/order writes the caller's own order and nobody else's", async (t) => {
  const harness = await mount([granted("alpha"), granted("beta")]);
  t.after(harness.close);
  const response = await api(harness.base, "/api/addons/order", { method: "PUT", user: BOB, body: { order: ["beta", "alpha"] } });
  assert.equal(response.status, 204);
  assert.deepEqual(harness.data(BOB)?.addonOrder, ["beta", "alpha"]);
  assert.equal(harness.data(CAROL)?.addonOrder, undefined, "another account keeps its own list");
  assert.deepEqual(keysOf(harness), ["alpha", "beta"], "the global order is untouched");
});

test("PUT /api/addons/order drops a key the caller may not see and collapses duplicates", async (t) => {
  const harness = await mount([granted("beta"), addon("alpha")]);
  t.after(harness.close);
  const response = await api(harness.base, "/api/addons/order", { method: "PUT", user: BOB, body: { order: ["alpha", "beta", "beta"] } });
  assert.equal(response.status, 204);
  assert.deepEqual(harness.data(BOB)?.addonOrder, ["beta"], "an invisible key never reaches the record, and one copy of the rest is kept");
});

test("each account reads GET /api/addons in its own order, the administrator in the global one", async (t) => {
  const harness = await mount([granted("alpha"), granted("beta"), granted("gamma")]);
  t.after(harness.close);
  await api(harness.base, "/api/addons/order", { method: "PUT", user: BOB, body: { order: ["gamma", "alpha", "beta"] } });
  await api(harness.base, "/api/addons/order", { method: "PUT", user: CAROL, body: { order: ["beta", "gamma", "alpha"] } });

  const keys = async (user?: string) => ((await (await api(harness.base, "/api/addons", { user })).json()) as Array<{ key: string }>).map((item) => item.key);
  assert.deepEqual(await keys(BOB), ["gamma", "alpha", "beta"]);
  assert.deepEqual(await keys(CAROL), ["beta", "gamma", "alpha"]);
  assert.deepEqual(await keys(), ["alpha", "beta", "gamma"], "the administrator reads the instance's order");
});

test("an administrator with a stored order still reads the global one", async (t) => {
  // Somebody promoted from user keeps whatever overlay they had. Applying it would put them
  // in front of a list that is not the global one while the note says it applies to
  // everybody -- and the arrows they then press edit the global order, so reordering from
  // that view would scramble it.
  const harness = await mount([granted("alpha"), granted("beta"), granted("gamma")]);
  t.after(harness.close);
  await api(harness.base, "/api/addons/order", { method: "PUT", body: { order: ["gamma", "beta", "alpha"] } });

  const keys = ((await (await api(harness.base, "/api/addons")).json()) as Array<{ key: string }>).map((item) => item.key);

  assert.deepEqual(keys, ["alpha", "beta", "gamma"], "the overlay is stored but not applied");
});

test("an addon edit in flight does not survive the administrator losing the role", async (t) => {
  const harness = await mount();
  t.after(harness.close);

  // The gate answers once, at the start of the request. Everything that fetches a manifest
  // or probes a folder before it writes can have that answer go stale inside the request.
  harness.demote(ADA);
  const response = await api(harness.base, "/api/addons/alpha", { method: "PATCH", body: { enabled: false } });

  assert.equal(response.status, 403);
  assert.equal((await failure(response)).messageKey, "err.notAllowed");
  assert.equal(harness.stored()[0]?.enabled, true, "the write landed on a role the account no longer had");
});

test("a switched-off addon is listed for an administrator and not for anybody else", async (t) => {
  const off = { ...granted("dark"), enabled: false };
  const harness = await mount([granted("alpha"), off]);
  t.after(harness.close);

  const administrator = await (await api(harness.base, "/api/addons")).json() as Array<{ key: string }>;
  assert.deepEqual(administrator.map((item) => item.key), ["alpha", "dark"], "the switch is the administrator's, so they see it");

  // An ordinary account has no switch. Listing it there is an entry that cannot be used,
  // fixed or removed -- it reads as something broken, and the count promises more than the
  // account has.
  const ordinary = await (await api(harness.base, "/api/addons", { user: BOB })).json() as Array<{ key: string }>;
  assert.deepEqual(ordinary.map((item) => item.key), ["alpha"]);
});

test("a PATCH naming an unknown account is refused before any manifest is fetched", async (t) => {
  const harness = await mount([addon("alpha")]);
  let fetched = 0;
  setFetchTransport(async () => { fetched += 1; return new Response("{}", { status: 200 }); });
  t.after(async () => { setFetchTransport(); await harness.close(); });
  const response = await api(harness.base, "/api/addons/alpha", {
    method: "PATCH",
    body: { url: "https://alpha.example/other/manifest.json", allowedUsers: ["usr_00000099"] },
  });
  assert.equal(response.status, 400);
  assert.equal(messageKeyOf(await response.json()), "err.unknownUser");
  assert.equal(fetched, 0, "the manifest is not fetched for a request that is refused anyway");
});

test("single and all refresh sweeps follow effective addon identity changes", async (t) => {
  const harness = await mount([addon("alpha"), addon("beta")]);
  t.after(harness.close);
  useManifestTransport(t, (url) => {
    const key = url.hostname.split(".")[0]!;
    return {
      id: key,
      name: `Addon ${key}`,
      version: url.hostname.startsWith("alpha") ? "2.0.0" : "1.0.0",
      ...(url.hostname.startsWith("alpha") ? { resources: ["stream"] } : {}),
    };
  });

  assert.equal((await api(harness.base, "/api/addons/alpha/refresh", { method: "POST" })).status, 200);
  assert.deepEqual(harness.stopCalls, [{ addonKey: "alpha" }]);
  harness.stopCalls.length = 0;

  assert.equal((await api(harness.base, "/api/addons/refresh", { method: "POST" })).status, 200);
  assert.deepEqual(harness.stopCalls, [], "a second round with unchanged identities pauses nothing");
});

test("refresh identity updates are shared with the automatic refresh path", () => {
  const records = [addon("alpha")];
  const changed = applyAddonManifestRefreshes(records, [{
    key: "alpha",
    changed: true,
    manifest: { ...records[0]!.manifest, version: "2.0.0" },
  }]);

  assert.deepEqual(changed, ["alpha"]);
  assert.equal(records[0]?.manifest.version, "2.0.0");
});

test("a manifest id change updates the effective addon identity", () => {
  const records = [addon("alpha")];
  const previousIdentity = addonIdentity(records[0]!);
  const changed = applyAddonManifestRefreshes(records, [{
    key: "alpha",
    changed: true,
    manifest: { ...records[0]!.manifest, id: "alpha-renamed" },
  }]);

  assert.notEqual(addonIdentity(records[0]!), previousIdentity);
  assert.deepEqual(changed, ["alpha"]);
  assert.equal(records[0]?.manifest.id, "alpha-renamed");
});

test("URL and role reconfiguration sweep only when the stored identity changes", async (t) => {
  const harness = await mount([addon("alpha")]);
  t.after(harness.close);
  useManifestTransport(t, () => ({
    id: "alpha",
    name: "Addon alpha",
    version: "2.0.0",
    resources: ["stream"],
  }));

  const reconfigured = await api(harness.base, "/api/addons/alpha", {
    method: "PATCH",
    body: { url: "https://alpha.example/reconfigured/manifest.json" },
  });
  assert.equal(reconfigured.status, 200);
  assert.deepEqual(harness.stopCalls, [{ addonKey: "alpha" }]);
  harness.stopCalls.length = 0;

  assert.equal((await api(harness.base, "/api/addons/alpha", {
    method: "PATCH",
    body: { globalSearch: false },
  })).status, 200);
  assert.deepEqual(harness.stopCalls, [], "settings outside the identity pause nothing");

  assert.equal((await api(harness.base, "/api/addons/alpha", {
    method: "PATCH",
    body: { role: "catalog" },
  })).status, 200);
  assert.deepEqual(harness.stopCalls, [{ addonKey: "alpha" }]);
});
