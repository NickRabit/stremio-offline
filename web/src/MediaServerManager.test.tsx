import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MediaServerManager } from "./MediaServerManager";
import { setLocale, t, type Key } from "./i18n";
import { en } from "./i18n/en";
import type { MediaServerKindCapabilities } from "./media-server-kinds";
import type { AdminRemoteLibrary, LibraryView, MediaServerConnection, PlexResource, UserAccount } from "./types";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const connection = (over: Partial<MediaServerConnection> = {}): MediaServerConnection => ({
  id: "mconn_1", provider: "jellyfin", name: "Living room", baseUrl: "https://jelly.example",
  allowLan: false, allowLoopback: false, enabled: true, generation: 1, configured: true, status: "available", ...over,
});
const adminLibrary = (over: Partial<AdminRemoteLibrary> = {}): AdminRemoteLibrary => ({
  id: "rlib_a", connectionId: "mconn_1", remoteId: "lib1", name: "Music videos", type: "mixed",
  enabled: true, order: 0, showOnHome: true, showInContinueWatching: true, allowedUsers: [], ...over,
});
const account: UserAccount = {
  id: "user_1", username: "bob", role: "user", disabled: false, mustChangePassword: false,
  createdAt: "2026-01-01T00:00:00Z", permissions: { downloadToLibrary: false, downloadToDevice: false },
  unlock: "password", hasPin: false, sessionDays: 30, libraries: 0, addons: 0,
};

const localLibrary = (over: Partial<LibraryView> = {}): LibraryView => ({
  id: "lib_a", name: "Films", type: "movie", enabled: true, order: 0, addedAt: "2026-01-01T00:00:00.000Z",
  writeArtwork: false, autoScanMetadata: false, unreachable: false, readOnly: false, writable: true,
  defaultMovie: false, defaultSeries: false, titles: 0, files: 0, bytes: 0, ...over,
});

let root: Root;
let host: HTMLDivElement;
const patches: Array<{ url: string; body: Record<string, unknown> }> = [];
const posts: Array<{ url: string; body: unknown }> = [];
let connections: MediaServerConnection[];
let libraryRows: AdminRemoteLibrary[];
let kindsReply: MediaServerKindCapabilities[] | undefined;
let pinPolls: Array<"pending" | "expired" | { state: "linked"; resources: PlexResource[] }>;
let pinGets: string[];
let changesReply: "all" | "some" | "none" = "all";
let identifies = true;
/** A PATCH the test wants refused, keyed on the row it names. */
let refuseLink = false;
let refusePatch: ((id: string) => Response | undefined) | undefined;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  setLocale("en");
  patches.length = 0;
  posts.length = 0;
  connections = [connection()];
  libraryRows = [adminLibrary()];
  kindsReply = undefined;
  pinPolls = [];
  pinGets = [];
  refusePatch = undefined;
  refuseLink = false;
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) as unknown : undefined;
    if (method === "GET" && url.pathname === "/api/media-servers") {
      return json({ connections, keyConfigured: true, ...(kindsReply ? { kinds: kindsReply } : {}) });
    }
    if (method === "POST" && url.pathname === "/api/media-servers/plex/pins") {
      posts.push({ url: url.pathname, body });
      return json({ handle: "pin_1", expiresAt: "2099-01-01T00:00:00.000Z", authUrl: "https://app.plex.tv/auth/hash" });
    }
    const pin = /^\/api\/media-servers\/plex\/pins\/([^/]+)$/.exec(url.pathname);
    if (pin && method === "GET") {
      pinGets.push(decodeURIComponent(pin[1]!));
      const step = pinPolls[Math.min(pinGets.length - 1, Math.max(pinPolls.length - 1, 0))];
      if (!step || step === "pending") return json({ state: "pending" });
      if (step === "expired") return json({ state: "expired" });
      return json(step);
    }
    if (method === "POST" && url.pathname === "/api/media-servers") {
      posts.push({ url: url.pathname, body });
      return json(connection());
    }
    const reauth = /^\/api\/media-servers\/([^/]+)\/reauthenticate$/.exec(url.pathname);
    if (reauth && method === "POST") {
      posts.push({ url: url.pathname, body });
      return json(connection());
    }
    if (method === "GET" && url.pathname === "/api/media-servers/libraries") return json({ libraries: libraryRows });
    if (method === "GET" && url.pathname === "/api/users") return json([account]);
    const server = /^\/api\/media-servers\/([^/]+)$/.exec(url.pathname);
    if (server && method === "PATCH") {
      patches.push({ url: url.pathname, body: body as Record<string, unknown> });
      connections = connections.map((row) => row.id === server[1] ? { ...row, ...(body as object) } : row);
      return json(connections[0]);
    }
    if (method === "GET" && url.pathname.endsWith("/changes")) return json({ delete: changesReply, identify: identifies, refresh: true });
    const link = /^\/api\/remote-libraries\/([^/]+)\/folder-link$/.exec(url.pathname);
    if (link && method === "PUT") {
      patches.push({ url: url.pathname, body: body as Record<string, unknown> });
      if (refuseLink) return json({ error: "x", messageKey: "err.remoteLinkMismatch" }, 409);
      const { libraryId } = body as { libraryId: string | null };
      libraryRows = libraryRows.map(({ linkedLibraryId: _before, ...row }) => row.id === link[1] && libraryId ? { ...row, linkedLibraryId: libraryId } : row);
      return json(libraryRows[0]);
    }
    const patch = /^\/api\/remote-libraries\/([^/]+)$/.exec(url.pathname);
    if (patch && method === "PATCH") {
      const body = typeof init?.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : {};
      patches.push({ url: url.pathname, body });
      const refusal = refusePatch?.(patch[1]!);
      if (refusal) return refusal;
      libraryRows = libraryRows.map((row) => row.id === patch[1] ? { ...row, ...body } : row);
      return json(libraryRows.find((row) => row.id === patch[1]));
    }
    return json({}, 404);
  }));
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const flush = () => act(async () => { await new Promise((done) => setTimeout(done, 0)); });
const click = async (element: HTMLElement) => { await act(async () => { element.click(); }); await flush(); };
const selectOption = async (select: HTMLSelectElement, value: string) => {
  await act(async () => {
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await flush();
};
/** React tracks a text input's own value, so it has to be set through the native setter. */
const setInput = async (input: HTMLInputElement, value: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await flush();
};
const byText = (selector: string, text: string) =>
  [...document.querySelectorAll<HTMLElement>(selector)].find((node) => node.textContent?.includes(text));
const buttonNamed = (text: string) =>
  [...document.querySelectorAll<HTMLButtonElement>("button")].find((node) => node.textContent?.replace(/\s+/g, " ").trim() === text);

const renderManager = async (localLibraries: LibraryView[] = []) => {
  await act(async () => { root.render(<MediaServerManager onError={vi.fn()} localLibraries={localLibraries}/>); });
  await flush();
};
const render = async (localLibraries: LibraryView[] = []) => {
  await renderManager(localLibraries);
  await click(byText("button", "Edit library")!);
  const dialog = document.querySelector(".library-edit-card");
  expect(dialog, "the remote editor draws the same card as the local one").not.toBeNull();
  return dialog!;
};
const rowNames = () =>
  [...host.querySelectorAll(".media-server-attached .library-admin-title strong")].map((node) => node.textContent);
const orderButton = (name: string, direction: "up" | "down") =>
  host.querySelector<HTMLButtonElement>(`button[aria-label="Move ${name} ${direction}"]`);

/** The shared storage-rule editor draws one `.download-rule` per applicable kind; a typed remote
 *  library shows its one kind, a mixed one Films then Series. */
const ruleBlock = (dialog: Element, index = 0) => dialog.querySelectorAll<HTMLElement>(".download-rule")[index]!;
const ruleLibrary = (dialog: Element, index = 0) => ruleBlock(dialog, index).querySelectorAll<HTMLSelectElement>("select")[0]!;
const ruleSubfolder = (dialog: Element, index = 0) => ruleBlock(dialog, index).querySelector<HTMLInputElement>("input")!;
const ruleLayout = (dialog: Element, index = 0) => ruleBlock(dialog, index).querySelectorAll<HTMLSelectElement>("select")[1]!;
const saveButton = () => byText(".dialog-foot button", "Save changes")!;

describe("RemoteLibraryDialog", () => {
  it("uses the local editor's title, sections and server row", async () => {
    const dialog = await render();
    expect(document.querySelector('[role="dialog"]')?.getAttribute("aria-label")).toBe(en["library.editLibrary"]);
    expect(dialog.querySelector(".library-edit-body")).not.toBeNull();
    expect(dialog.querySelector(".library-edit-folder")?.textContent).toContain(connection().name);
    expect([...dialog.querySelectorAll(".library-picker-section-head h3")].map((heading) => heading.textContent)).toEqual([
      en["library.detailsHeading"],
      en["mediaServer.availabilityHeading"],
      en["mediaServer.grantsHeading"],
      en["library.presentationHeading"],
      en["save.toLibrary"],
      en["mediaServer.linkHeading"],
      en["library.actionsHeading"],
    ]);
  });

  it("links the local library with the same files before anything else, and keeps a refusal in the dialog", async () => {
    connections = [connection({ allowChanges: true })];
    const rows = [localLibrary({ id: "lib_1", name: "My films" }), localLibrary({ id: "lib_2", name: "Read only", readOnly: true })];
    refuseLink = true;
    const dialog = await render(rows);
    expect(host.textContent).toContain(en["mediaServer.moveNone"]);
    const select = [...dialog.querySelectorAll("label")].find((node) => node.textContent?.includes(en["mediaServer.linkLibrary"]))!.querySelector("select")!;
    expect([...select.options].map((option) => option.textContent)).toEqual([en["mediaServer.linkNone"], "My films"]);
    await selectOption(select, "lib_1");
    await click(saveButton());
    expect(patches, "nothing else is saved").toEqual([{ url: "/api/remote-libraries/rlib_a/folder-link", body: { libraryId: "lib_1" } }]);
    expect(dialog.querySelector('[role="alert"]')!.textContent).toBe(en["err.remoteLinkMismatch"]);
    refuseLink = false;
    await click(saveButton());
    expect(patches.map(({ url }) => url)).toEqual(["/api/remote-libraries/rlib_a/folder-link", "/api/remote-libraries/rlib_a/folder-link", "/api/remote-libraries/rlib_a"]);
    expect(document.querySelector(".library-edit-card")).toBeNull();
    expect(host.textContent).toContain(en["mediaServer.moveLinked"]);
  });

  it("compares the files of a linked library again when asked", async () => {
    libraryRows = libraryRows.map((row) => ({ ...row, linkedLibraryId: "lib_1" }));
    const dialog = await render([localLibrary({ id: "lib_1", name: "My films" })]);
    expect((saveButton() as HTMLButtonElement).disabled).toBe(true);
    await click([...dialog.querySelectorAll("label")].find((node) => node.textContent?.includes(en["mediaServer.linkAgain"]))!.querySelector("input")!);
    await click(saveButton());
    expect(patches[0]).toEqual({ url: "/api/remote-libraries/rlib_a/folder-link", body: { libraryId: "lib_1" } });
  });

  it("saves the shared display settings and the browse mode", async () => {
    const dialog = await render();
    await click(byText(".library-check", "Show a mosaic of covers")!);
    const mode = dialog.querySelector<HTMLSelectElement>('select[aria-label="Browse"]')!;
    await act(async () => {
      mode.value = "titles";
      mode.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await click(saveButton());
    expect(patches).toHaveLength(1);
    expect(patches[0]!.url).toBe("/api/remote-libraries/rlib_a");
    expect(patches[0]!.body).toMatchObject({ browseMode: "titles", mosaic: false, showInFavorites: true });
  });

  it("keeps the shared concepts and leaves out the filesystem-only controls", async () => {
    const dialog = await render();
    const controls = [...dialog.querySelectorAll(".library-check")].map((node) => node.textContent ?? "");
    expect(controls.some((text) => text.includes("Show in Favourites"))).toBe(true);
    expect(controls.some((text) => text.includes("Show a mosaic of covers"))).toBe(true);
    expect(dialog.querySelector('select[aria-label="Browse"]')).not.toBeNull();
    const text = dialog.textContent ?? "";
    expect(text).not.toContain("Write artwork next to the media");
    expect(text).not.toContain("Automatically look up metadata");
    expect(text).not.toContain("Default for movies");
  });

  it("has no ordering controls now that the overview owns the arrows", async () => {
    libraryRows = [adminLibrary({ id: "rlib_a", name: "Alpha", order: 0 }), adminLibrary({ id: "rlib_b", name: "Beta", order: 1 })];
    const dialog = await render();
    expect(dialog.querySelector(".library-admin-order")).toBeNull();
    expect(dialog.querySelector('button[aria-label^="Move "]')).toBeNull();
  });

  it("shows one rule section per applicable kind with only the fitting writable libraries", async () => {
    libraryRows = [adminLibrary({ type: "movie" })];
    const dialog = await render([
      localLibrary({ id: "lib_a", name: "Films" }),
      localLibrary({ id: "lib_b", name: "Shows", type: "series" }),
      localLibrary({ id: "lib_c", name: "Box", type: "mixed" }),
      localLibrary({ id: "lib_d", name: "Locked", writable: false, readOnly: true }),
    ]);
    expect(dialog.querySelectorAll(".download-rule")).toHaveLength(1);
    const select = ruleLibrary(dialog);
    expect([...select.options].map((option) => option.textContent)).toEqual(["Default · Films", "Films", "Box"]);
    expect(select.value).toBe("");
    expect(dialog.textContent).toContain("Movies use the default movie library, series the default series library, and other content a general-purpose library.");

  });

  it("draws both kind sections for a mixed library, each defaulting to the mixed library", async () => {
    libraryRows = [adminLibrary({ type: "mixed" })];
    const dialog = await render([
      localLibrary({ id: "lib_a", name: "Films" }),
      localLibrary({ id: "lib_b", name: "Shows", type: "series" }),
      localLibrary({ id: "lib_c", name: "Box", type: "mixed" }),
    ]);
    expect(dialog.querySelectorAll(".download-rule")).toHaveLength(2);
    expect([...ruleLibrary(dialog, 0).options].map((option) => option.textContent)).toEqual(["Default · Box", "Films", "Box"]);
    expect([...ruleLibrary(dialog, 1).options].map((option) => option.textContent)).toEqual(["Default · Box", "Shows", "Box"]);
  });

  it("saves both rule slots and clears the legacy handle in one patch", async () => {
    libraryRows = [adminLibrary({ type: "mixed", downloadLibraryId: "lib_a" })];
    const dialog = await render([
      localLibrary({ id: "lib_a", name: "Films" }),
      localLibrary({ id: "lib_c", name: "Box", type: "mixed" }),
    ]);
    // The legacy handle seeds both slots, so nothing is dirty merely by opening.
    expect(ruleLibrary(dialog, 0).value).toBe("lib_a");
    expect(ruleLibrary(dialog, 1).value).toBe("lib_a");
    expect(saveButton()).toHaveProperty("disabled", true);

    await selectOption(ruleLibrary(dialog, 0), "lib_c");
    expect(saveButton()).toHaveProperty("disabled", false);
    await click(saveButton());
    expect(patches[0]!.body).toMatchObject({
      downloadSettings: { movie: { libraryId: "lib_c", subfolder: "", layout: "structured" }, series: { libraryId: "lib_a", subfolder: "", layout: "structured" } },
      downloadLibraryId: null,
    });
  });

  it("preserves the stored rules through an unrelated edit, without sending a storage patch", async () => {
    libraryRows = [adminLibrary({ type: "movie", downloadLibraryId: "lib_gone" })];
    const dialog = await render([localLibrary({ id: "lib_a", name: "Films" })]);
    await setInput(dialog.querySelector<HTMLInputElement>('input[aria-label="Name"]')!, "Renamed");
    await click(saveButton());
    expect(patches).toHaveLength(1);
    expect(patches[0]!.body.name).toBe("Renamed");
    expect("downloadSettings" in patches[0]!.body).toBe(false);
    expect("downloadLibraryId" in patches[0]!.body).toBe(false);
  });

  it("keeps the choice and exports the rules when the change is refused", async () => {
    libraryRows = [adminLibrary({ type: "movie" })];
    refusePatch = () => json({ error: "The media-server copy destination is malformed." }, 400);
    const dialog = await render([localLibrary({ id: "lib_a", name: "Films" })]);
    await selectOption(ruleLibrary(dialog), "lib_a");
    await click(saveButton());
    expect(document.querySelector(".library-edit-card")).not.toBeNull();
    expect(dialog.textContent).toContain("The media-server copy destination is malformed.");
    expect(ruleLibrary(dialog).value).toBe("lib_a");
  });

  it("keeps an unavailable stored rule visible and selected, including a deleted library", async () => {
    libraryRows = [adminLibrary({ type: "movie", downloadLibraryId: "lib_gone" })];
    const dialog = await render([localLibrary({ id: "lib_a", name: "Films" })]);
    const select = ruleLibrary(dialog);
    expect(select.value).toBe("lib_gone");
    expect([...select.options].find((option) => option.value === "lib_gone")?.textContent)
      .toBe("lib_gone (not available right now)");
    expect(saveButton()).toHaveProperty("disabled", true);
  });

  it("names a stored rule that is still here but no longer writable", async () => {
    libraryRows = [adminLibrary({ type: "movie", downloadLibraryId: "lib_a" })];
    const dialog = await render([localLibrary({ id: "lib_a", name: "Films", writable: false, readOnly: true })]);
    expect([...ruleLibrary(dialog).options].map((option) => option.textContent)).toEqual([
      "Default", "Films (not available right now)",
    ]);
    expect(ruleLibrary(dialog).value).toBe("lib_a");
  });

  it("edits the subfolder and the layout of a rule", async () => {
    libraryRows = [adminLibrary({ type: "movie" })];
    const dialog = await render([localLibrary({ id: "lib_a", name: "Films" })]);
    await setInput(ruleSubfolder(dialog), "Filmy/2024");
    await selectOption(ruleLayout(dialog), "flat");
    await click(saveButton());
    expect(patches[0]!.body).toMatchObject({ downloadSettings: { movie: { subfolder: "Filmy/2024", layout: "flat" } } });
  });
});

it("draws a remote row as one Edit action in the shared footer", async () => {
  await renderManager();
  const row = host.querySelector(".media-server-attached .library-admin-row")!;
  expect(row.closest(".library-manager"), "the remote row sits in the shared list").not.toBeNull();
  const footer = row.querySelector(".library-admin-footer")!;
  expect([...footer.querySelectorAll("button")].map((button) => button.textContent?.trim())).toEqual(["Edit library"]);
});

describe("Remote library ordering", () => {
  it("draws every attached library in one global order, across connections", async () => {
    connections = [connection(), connection({ id: "mconn_2", name: "Attic", provider: "emby" })];
    libraryRows = [
      adminLibrary({ id: "rlib_a", connectionId: "mconn_1", name: "Alpha", order: 0 }),
      adminLibrary({ id: "rlib_b", connectionId: "mconn_2", name: "Beta", order: 1 }),
    ];
    await renderManager();
    expect(rowNames()).toEqual(["Alpha", "Beta"]);
  });

  it("hides the arrows while a single library is attached", async () => {
    await renderManager();
    expect(host.querySelector(".media-server-attached .library-admin-order")).toBeNull();
  });

  it("moves one row across servers and rewrites the whole sequence", async () => {
    connections = [connection(), connection({ id: "mconn_2", name: "Attic", provider: "emby" })];
    libraryRows = [
      adminLibrary({ id: "rlib_a", connectionId: "mconn_1", name: "Alpha", order: 0 }),
      adminLibrary({ id: "rlib_b", connectionId: "mconn_2", name: "Beta", order: 1 }),
    ];
    await renderManager();
    expect(orderButton("Alpha", "up")?.disabled).toBe(true);
    expect(orderButton("Beta", "down")?.disabled).toBe(true);

    await click(orderButton("Alpha", "down")!);
    expect(patches).toEqual([
      { url: "/api/remote-libraries/rlib_b", body: { order: 0 } },
      { url: "/api/remote-libraries/rlib_a", body: { order: 1 } },
    ]);
    expect(rowNames()).toEqual(["Beta", "Alpha"]);
  });

  it("normalises duplicate and gapped orders when it moves a row", async () => {
    libraryRows = [
      adminLibrary({ id: "rlib_a", name: "Alpha", order: 5 }),
      adminLibrary({ id: "rlib_b", name: "Beta", order: 5 }),
      adminLibrary({ id: "rlib_c", name: "Gamma", order: 9 }),
    ];
    await renderManager();
    expect(rowNames()).toEqual(["Alpha", "Beta", "Gamma"]);
    await click(orderButton("Alpha", "down")!);
    expect(patches).toEqual([
      { url: "/api/remote-libraries/rlib_b", body: { order: 0 } },
      { url: "/api/remote-libraries/rlib_a", body: { order: 1 } },
      { url: "/api/remote-libraries/rlib_c", body: { order: 2 } },
    ]);
    expect(rowNames()).toEqual(["Beta", "Alpha", "Gamma"]);
  });

  it("reports a refused reorder through the toast and keeps the persisted order", async () => {
    const onError = vi.fn();
    connections = [connection(), connection({ id: "mconn_2", name: "Attic", provider: "emby" })];
    libraryRows = [
      adminLibrary({ id: "rlib_a", connectionId: "mconn_1", name: "Alpha", order: 0 }),
      adminLibrary({ id: "rlib_b", connectionId: "mconn_2", name: "Beta", order: 1 }),
    ];
    refusePatch = () => json({ error: "refused", messageKey: "err.mediaServerBusy" }, 409);
    await act(async () => { root.render(<MediaServerManager onError={onError}/>); });
    await flush();

    await click(orderButton("Alpha", "down")!);
    expect(onError).toHaveBeenCalledTimes(1);
    expect((onError.mock.calls[0][0] as { status: number }).status).toBe(409);
    expect(patches, "the first refusal stops the run").toHaveLength(1);
    expect(document.querySelector(".library-edit-card"), "the failure is not hidden in a dialog").toBeNull();
    expect(rowNames(), "the list is re-read and shows the order the server kept").toEqual(["Alpha", "Beta"]);
  });
});

it("does not call a saved change failed when only the list cannot be read again", async () => {
  const original = fetch;
  let reads = 0;
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input), "http://localhost").pathname;
    if (path === "/api/media-servers/libraries" && ++reads === 2) return json({ error: "Inventory unavailable" }, 503);
    if (path === "/api/media-servers/mconn_1" && init?.method === "PATCH") return json(connection({ name: "Attic" }));
    return original(input, init);
  }));
  await renderManager();
  await click(buttonNamed("Rename")!);
  const input = document.querySelector<HTMLInputElement>('[role="dialog"] input')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Attic");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await click(buttonNamed("Save")!);
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(host.querySelector('.remote-error[role="alert"]')?.textContent).toContain("Inventory unavailable");
});

it("clears a failed reorder reload after the next successful move", async () => {
  libraryRows = [adminLibrary({ id: "rlib_a", name: "Alpha", order: 0 }), adminLibrary({ id: "rlib_b", name: "Beta", order: 1 })];
  const original = fetch;
  let reads = 0;
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (new URL(String(input), "http://localhost").pathname === "/api/media-servers/libraries" && ++reads === 2) {
      return json({ error: "Inventory unavailable" }, 503);
    }
    return original(input, init);
  }));
  await renderManager();
  await click(orderButton("Alpha", "down")!);
  expect(host.querySelector('.remote-error[role="alert"]')).not.toBeNull();
  await click(orderButton("Alpha", "down")!);
  expect(host.querySelector('.remote-error[role="alert"]')).toBeNull();
});

const serverKind = (over: Partial<MediaServerKindCapabilities> & Pick<MediaServerKindCapabilities, "kind">): MediaServerKindCapabilities => ({
  offered: true, upstreamSignOut: true, browseModes: ["folders", "titles"], sorts: ["name", "added", "size"], ...over,
});
const plexResources: PlexResource[] = [
  { index: 0, name: "Shared box", productVersion: "1.32.0", eligible: false, reason: "shared", connections: [{ index: 0, local: true, host: "10.0.0.2", port: 32400 }] },
  { index: 2, name: "Mine", productVersion: "1.40.1", eligible: true, connections: [
    { index: 3, local: false, host: "203.0.113.8", port: 443 },
    { index: 4, local: true, host: "192.168.1.20", port: 32400 },
  ] },
  { index: 5, name: "Kid", productVersion: "1.40.1", eligible: false, reason: "restricted", connections: [{ index: 1, local: false, host: "10.1.1.1", port: 32400 }] },
];
const press = async (element: HTMLElement) => {
  await act(async () => { element.click(); });
  if (vi.isFakeTimers()) await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  else await flush();
};

describe("Plex sign-in", () => {
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it("lists only offered kinds, in registry order", async () => {
    kindsReply = [
      serverKind({ kind: "plex", offered: false, upstreamSignOut: false, browseModes: ["titles"], sorts: ["name", "added"] }),
      serverKind({ kind: "emby" }),
      serverKind({ kind: "jellyfin" }),
    ];
    await renderManager();
    await click(buttonNamed("Connect server")!);
    const select = document.querySelector<HTMLSelectElement>('select[aria-label="Provider"]')!;
    expect([...select.options].map((option) => option.value)).toEqual(["jellyfin", "emby"]);
  });

  it("signs in with Plex and connects the chosen server and address", async () => {
    kindsReply = [
      serverKind({ kind: "plex", upstreamSignOut: false, browseModes: ["titles"], sorts: ["name", "added"] }),
      serverKind({ kind: "emby" }),
      serverKind({ kind: "jellyfin" }),
    ];
    pinPolls = ["pending", { state: "linked", resources: plexResources }];
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    await renderManager();
    await click(buttonNamed("Connect server")!);
    const select = document.querySelector<HTMLSelectElement>('select[aria-label="Provider"]')!;
    expect([...select.options].map((option) => option.value)).toEqual(["jellyfin", "emby", "plex"]);
    await selectOption(select, "plex");
    expect(document.querySelector('[aria-label="Server address"]')).toBeNull();
    expect(document.querySelector('[aria-label="Username"]')).toBeNull();
    expect(document.querySelector('[aria-label="Password"]')).toBeNull();
    expect(document.body.textContent).toContain(en["mediaServer.allowLan"]);
    expect(document.body.textContent).toContain(en["mediaServer.allowLoopback"]);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await press(buttonNamed("Sign in with Plex")!);
    expect(posts.filter((post) => post.url.endsWith("/pins"))).toEqual([{ url: "/api/media-servers/plex/pins", body: { purpose: "create" } }]);
    expect(open).toHaveBeenCalledWith("https://app.plex.tv/auth/hash", "_blank", "noopener,noreferrer");
    expect(document.querySelector('a[href="https://app.plex.tv/auth/hash"]')?.textContent).toBe(en["mediaServer.plexOpenLink"]);
    expect(document.body.textContent).toContain(en["mediaServer.plexWaiting"]);
    expect(pinGets).toEqual(["pin_1"]);
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(pinGets).toEqual(["pin_1", "pin_1"]);
    const shared = document.querySelector<HTMLInputElement>('input[name="plex-server"][value="0"]')!;
    const mine = document.querySelector<HTMLInputElement>('input[name="plex-server"][value="2"]')!;
    const kid = document.querySelector<HTMLInputElement>('input[name="plex-server"][value="5"]')!;
    expect(shared.disabled).toBe(true);
    expect(shared.closest("label")?.textContent).toContain(en["mediaServer.plexShared"]);
    expect(kid.disabled).toBe(true);
    expect(kid.closest("label")?.textContent).toContain(en["mediaServer.plexRestricted"]);
    expect(mine.checked).toBe(true);
    expect(mine.disabled).toBe(false);
    const local = document.querySelector<HTMLInputElement>('input[name="plex-address"][value="4"]')!;
    expect(local.checked).toBe(true);
    expect(local.closest("label")?.textContent).toContain(`${en["mediaServer.plexLocal"]} 192.168.1.20:32400`);
    expect(document.querySelector<HTMLInputElement>('[aria-label="Display name"]')!.value).toBe("Mine");
    await press(buttonNamed("Connect")!);
    expect(posts.find((post) => post.url === "/api/media-servers")?.body).toEqual({
      provider: "plex", pin: "pin_1", resource: 2, connection: 4, allowLan: false, allowLoopback: false, name: "Mine",
    });
    // Nothing of the new server shows anywhere yet, so the choice of its libraries comes next.
    expect(document.querySelector('[role="dialog"]')?.getAttribute("aria-label")).toBe(en["mediaServer.discoverTitle"]);
  });

  it("waits on through a moment without the server", async () => {
    kindsReply = [serverKind({ kind: "plex", upstreamSignOut: false, browseModes: ["titles"], sorts: ["name", "added"] })];
    pinPolls = ["pending", { state: "linked", resources: plexResources }];
    vi.spyOn(window, "open").mockReturnValue(null);
    await renderManager();
    const original = fetch;
    let down = true;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (down && String(input).includes("/plex/pins/")) return json({ error: "Bad gateway" }, 502);
      return original(input, init);
    }));
    await click(buttonNamed("Connect server")!);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await press(buttonNamed("Sign in with Plex")!);
    expect(document.body.textContent).toContain(en["mediaServer.plexWaiting"]);
    down = false;
    await act(async () => { await vi.advanceTimersByTimeAsync(4000); });
    expect(document.querySelector('input[name="plex-server"][value="2"]')).not.toBeNull();
  });

  it("asks for a new code when the sign-in expires", async () => {
    kindsReply = [serverKind({ kind: "plex", upstreamSignOut: false, browseModes: ["titles"], sorts: ["name", "added"] })];
    pinPolls = ["expired"];
    vi.spyOn(window, "open").mockReturnValue(null);
    await renderManager();
    await click(buttonNamed("Connect server")!);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await press(buttonNamed("Sign in with Plex")!);
    expect(buttonNamed(en["mediaServer.plexRestart"])).toBeTruthy();
    expect(document.body.textContent).toContain(t("err.plexSignInExpired" as Key));
  });

  it("stops polling when the dialog closes", async () => {
    kindsReply = [serverKind({ kind: "plex", upstreamSignOut: false, browseModes: ["titles"], sorts: ["name", "added"] })];
    pinPolls = ["pending"];
    vi.spyOn(window, "open").mockReturnValue(null);
    await renderManager();
    await click(buttonNamed("Connect server")!);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await press(buttonNamed("Sign in with Plex")!);
    expect(pinGets).toEqual(["pin_1"]);
    await press(buttonNamed("Cancel")!);
    const seen = [...pinGets];
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(pinGets).toEqual(seen);
  });

  it("says when no server can be connected", async () => {
    kindsReply = [serverKind({ kind: "plex", upstreamSignOut: false, browseModes: ["titles"], sorts: ["name", "added"] })];
    pinPolls = [{ state: "linked", resources: [plexResources[0]!] }];
    vi.spyOn(window, "open").mockReturnValue(null);
    await renderManager();
    await click(buttonNamed("Connect server")!);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await press(buttonNamed("Sign in with Plex")!);
    expect(document.body.textContent).toContain(t("err.plexNotOwner" as Key));
    expect(buttonNamed("Connect")!.disabled).toBe(true);
  });

  it("reauthenticates a plex connection with the pin and the chosen address", async () => {
    connections = [connection({ provider: "plex", name: "Mine" })];
    pinPolls = ["pending", { state: "linked", resources: [
      plexResources[1]!,
      { index: 9, name: "Other", productVersion: "1.0.0", eligible: true, connections: [{ index: 1, local: true, host: "10.0.0.9", port: 32400 }] },
    ] }];
    vi.spyOn(window, "open").mockReturnValue(null);
    await renderManager();
    await click(buttonNamed("Sign in again")!);
    expect(document.querySelector('[aria-label="Username"]')).toBeNull();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await press(buttonNamed("Sign in with Plex")!);
    expect(posts[0]).toEqual({ url: "/api/media-servers/plex/pins", body: { purpose: "reauthenticate", connectionId: "mconn_1" } });
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(document.querySelector('input[name="plex-server"]')).toBeNull();
    expect(document.body.textContent).not.toContain("Other");
    expect(document.querySelector<HTMLInputElement>('input[name="plex-address"][value="4"]')!.checked).toBe(true);
    await press(buttonNamed("Sign in")!);
    expect(posts.at(-1)).toEqual({ url: "/api/media-servers/mconn_1/reauthenticate", body: { pin: "pin_1", connection: 4 } });
  });

  it("keeps the username and password sign-in for Jellyfin", async () => {
    await renderManager();
    await click(buttonNamed("Sign in again")!);
    const username = document.querySelector<HTMLInputElement>('[aria-label="Username"]')!;
    const password = document.querySelector<HTMLInputElement>('[aria-label="Password"]')!;
    expect(username).not.toBeNull();
    await setInput(username, "ada");
    await setInput(password, "secret");
    await click(buttonNamed("Sign in")!);
    expect(posts.at(-1)).toEqual({ url: "/api/media-servers/mconn_1/reauthenticate", body: { username: "ada", password: "secret" } });
  });

  it("mentions the missing upstream sign-out only for a kind that cannot do it", async () => {
    connections = [connection({ provider: "plex" })];
    await renderManager();
    await click(buttonNamed("Remove connection")!);
    expect(document.body.textContent).not.toContain(en["mediaServer.removeNoSignOut"]);
    await click(buttonNamed("Cancel")!);

    kindsReply = [
      serverKind({ kind: "jellyfin" }),
      serverKind({ kind: "plex", upstreamSignOut: false, browseModes: ["titles"], sorts: ["name", "added"] }),
    ];
    connections = [connection({ provider: "jellyfin" })];
    await click(buttonNamed("Refresh")!);
    await click(buttonNamed("Remove connection")!);
    expect(document.body.textContent).not.toContain(en["mediaServer.removeNoSignOut"]);
    await click(buttonNamed("Cancel")!);

    connections = [connection({ provider: "plex" })];
    await click(buttonNamed("Refresh")!);
    await click(buttonNamed("Remove connection")!);
    expect(document.body.textContent).toContain(en["mediaServer.removeNoSignOut"]);
    expect(document.body.textContent?.indexOf(en["mediaServer.removeConnectionHint"])).toBeLessThan(document.body.textContent!.indexOf(en["mediaServer.removeNoSignOut"]));
  });

  it("disables browse when the kind offers a single mode", async () => {
    kindsReply = [serverKind({ kind: "plex", upstreamSignOut: false, browseModes: ["titles"], sorts: ["name", "added"] })];
    connections = [connection({ provider: "plex" })];
    libraryRows = [adminLibrary({ provider: "plex", browseMode: "folders" })];
    const dialog = await render();
    const mode = dialog.querySelector<HTMLSelectElement>('select[aria-label="Browse"]')!;
    expect([...mode.options].map((option) => option.value)).toEqual(["titles"]);
    expect(mode.value).toBe("titles");
    expect(mode.disabled).toBe(true);
    expect(saveButton()).toHaveProperty("disabled", true);
  });
});

describe("sending marks to a connected server", () => {
  const select = () => host.querySelector<HTMLSelectElement>(".media-server-marks select")!;

  it("is off, offers the accounts that see the server and saves the chosen one", async () => {
    libraryRows = [adminLibrary({ allowedUsers: [account.id] })];
    await renderManager();
    await flush();
    expect(select().value).toBe("");
    expect(host.textContent).not.toContain(t("mediaServer.marksHint"));
    const names = [...select().options].map((option) => option.textContent);
    expect(names[0]).toBe(t("mediaServer.marksNobody"));
    expect(names.length).toBeGreaterThan(1);
    const id = select().options[1]!.value;
    await act(async () => { select().value = id; select().dispatchEvent(new Event("change", { bubbles: true })); });
    expect(patches).toEqual([{ url: "/api/media-servers/mconn_1", body: { marksFrom: id } }]);
    await act(async () => { select().value = ""; select().dispatchEvent(new Event("change", { bubbles: true })); });
    expect(patches[1]).toEqual({ url: "/api/media-servers/mconn_1", body: { marksFrom: null } });
  });

  it("does not offer an account that sees no library of the server", async () => {
    await renderManager();
    await flush();
    expect([...select().options].map((option) => option.textContent)).toEqual([t("mediaServer.marksNobody")]);
  });

  it("says what each kind of server cannot keep", async () => {
    connections = [connection({ provider: "plex", marksFrom: "u1" })];
    await renderManager();
    expect(host.textContent).toContain(t("mediaServer.marksPlex"));
    expect(host.textContent).not.toContain(t("mediaServer.marksEmby"));
  });
});

describe("deleting on a connected server", () => {
  const box = () => [...host.querySelectorAll<HTMLElement>("label")].find((node) => node.textContent?.includes(t("mediaServer.allowChanges")))!.querySelector<HTMLInputElement>("input")!;
  const asked = () => (fetch as unknown as { mock: { calls: unknown[][] } }).mock.calls.filter(([url]) => String(url).endsWith("/changes")).length;

  it("is off until an administrator turns it on, and then says what the account may do", async () => {
    changesReply = "some";
    await renderManager();
    expect(box().checked).toBe(false);
    expect(asked(), "a server that is only read is not asked").toBe(0);
    await click(box());
    expect(patches).toEqual([{ url: "/api/media-servers/mconn_1", body: { allowChanges: true } }]);
    expect(box().checked).toBe(true);
    await flush();
    expect(host.textContent).toContain(t("mediaServer.deleteSome"));
    expect(host.textContent).not.toContain(t("mediaServer.identifyNone"));
  });

  it("says that identifying takes an administrator of the server", async () => {
    identifies = false;
    connections = [connection({ allowChanges: true })];
    await renderManager();
    await flush();
    identifies = true;
    expect(host.textContent).toContain(t("mediaServer.identifyNone"));
  });

  it("tells how to allow it on a Plex server that has it switched off", async () => {
    changesReply = "none";
    connections = [connection({ provider: "plex", allowChanges: true })];
    await renderManager();
    await flush();
    expect(host.textContent).toContain(t("mediaServer.deleteNonePlex"));
  });
});
