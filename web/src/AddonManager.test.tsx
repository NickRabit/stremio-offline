import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { AddonManager } from "./AddonManager";
import type { Addon, LibraryView } from "./types";
import { setLocale } from "./i18n";
import { homeCatalogSelectionKey } from "../../server/src/home";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

let fetchMock: ReturnType<typeof vi.fn>;
let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  setLocale("en");
  fetchMock = vi.fn((input: RequestInfo | URL) => Promise.resolve(String(input) === "/api/users"
    ? json([])
    : json({ manifestUrl: "https://addon.test/abc123/manifest.json", role: "source" })));
  vi.stubGlobal("fetch", fetchMock);
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const addon = (over: Partial<Addon> = {}): Addon => ({
  key: "a1", role: "source", enabled: true, globalSearch: true, showInContinueWatching: true,
  displayUrl: "https://addon.test/…/manifest.json",
  downloadSettings: { movie: { subfolder: "", layout: "structured" }, series: { subfolder: "", layout: "structured" } },
  manifest: { id: "org.test", name: "Test source", version: "1.0.0", description: "Streams things", resources: ["stream"] },
  ...over,
});
const catalogue = (key: string, name: string, search = true): Addon => addon({
  key,
  role: "catalog",
  manifest: {
    ...addon().manifest,
    id: `org.${key}`,
    name,
    resources: ["catalog"],
    catalogs: [{ id: "top", type: "movie", ...(search ? {} : { extra: [] }) }],
  },
});

const library: LibraryView = {
  id: "lib_1", name: "Films", type: "movie", root: "/downloads/Films", enabled: true, order: 0,
  addedAt: "2026-09-01T00:00:00.000Z", writeArtwork: true, autoScanMetadata: true, unreachable: false, readOnly: false, writable: true,
  defaultMovie: true, defaultSeries: false, titles: 1, files: 1, bytes: 1,
};

const render = async (addons: Addon[], props: Partial<Parameters<typeof AddonManager>[0]> = {}) => {
  await act(async () => {
    root.render(<AddonManager addons={addons} libraries={[library]} onChanged={async () => undefined}
      onNotify={vi.fn()} onError={vi.fn()} {...props}/>);
  });
  await act(async () => { await Promise.resolve(); });
};

const button = (name: string) => [...host.querySelectorAll("button")].find((element) => element.textContent?.includes(name));
const section = (name: string) => [...host.querySelectorAll<HTMLDetailsElement>("details.addon-edit-section")]
  .find((element) => element.querySelector("h3")?.textContent === name);
const openSection = async (name: string) => {
  const summary = section(name)?.querySelector("summary");
  expect(summary, `the "${name}" section is on screen`).toBeTruthy();
  await act(async () => { summary!.click(); });
};
const openEditor = async () => {
  await act(async () => { button("Edit addon")!.click(); });
  await act(async () => { await Promise.resolve(); });
};

it("the card is a summary: no setting is editable without opening the dialog", async () => {
  await render([addon()]);
  const card = host.querySelector(".addon-card")!;
  // The on/off switch is the one list action; everything else lives behind Edit addon.
  expect(card.querySelectorAll("input[type=checkbox]")).toHaveLength(1);
  expect(card.querySelectorAll("select")).toHaveLength(0);
  expect(card.textContent).toContain("1.0.0");
});

it("an addon that is switched off says so instead of looking the same", async () => {
  await render([addon({ enabled: false })]);
  expect(host.querySelector(".addon-card")!.textContent).toContain("off");
});

it("a catalogue kept out of global search says so on the card", async () => {
  await render([addon({ role: "catalog", globalSearch: false, manifest: { ...addon().manifest, resources: ["catalog"], catalogs: [{ id: "top", type: "movie" }] } })]);
  const card = host.querySelector(".addon-card")!;
  expect(card.textContent).toContain("outside search");
  expect(card.textContent).toContain("1 catalog");
});

it("restricted mode renders the summary without the switch or the editor", async () => {
  await render([addon()], { restricted: true });
  expect(host.querySelector(".addon-card input")).toBeNull();
  expect(button("Edit addon")).toBeUndefined();
});

it("embedded mode has no page heading and reveals the add form from its button", async () => {
  await render([], { embedded: true });
  expect(host.querySelector(".addon-manager.embedded")).not.toBeNull();
  expect(host.querySelector(".heading")).toBeNull();
  const add = button("Add addon") as HTMLButtonElement;
  expect(add.getAttribute("aria-expanded")).toBe("false");
  expect(host.querySelector("form.addon-form")).toBeNull();
  await act(async () => { add.click(); });
  expect(add.getAttribute("aria-expanded")).toBe("true");
  expect(host.querySelector<HTMLInputElement>("form.addon-form input")).not.toBeNull();
});

it("embedded mode closes the add form after a successful add", async () => {
  await render([], { embedded: true });
  await act(async () => { button("Add addon")!.click(); });
  const form = host.querySelector<HTMLFormElement>("form.addon-form")!;
  const url = form.querySelector<HTMLInputElement>("input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(url, "https://addon.test/manifest.json");
    url.dispatchEvent(new Event("input", { bubbles: true }));
  });
  fetchMock.mockResolvedValue(json(addon()));
  await act(async () => { form.querySelector<HTMLButtonElement>("button.primary")!.click(); });
  await act(async () => { await Promise.resolve(); });
  expect(host.querySelector("form.addon-form")).toBeNull();
  expect(button("Add addon")?.getAttribute("aria-expanded")).toBe("false");
});

it("an ordinary user reorders their own list and is told the order is theirs alone", async () => {
  const second = addon({ key: "a2", manifest: { ...addon().manifest, id: "org.test2", name: "Second source" } });
  await render([addon(), second], { admin: false });
  expect(host.textContent).toContain("This order is yours alone.");
  expect(button("Edit addon")).toBeUndefined();
  expect(host.querySelector(".addon-card input")).toBeNull();

  fetchMock.mockResolvedValue(new Response(null, { status: 204 }));
  const down = host.querySelectorAll<HTMLButtonElement>(".addon-card .addon-order button")[1]!;
  await act(async () => { down.click(); });
  await act(async () => { await Promise.resolve(); });
  const put = fetchMock.mock.calls.find(([, init]) => init?.method === "PUT")!;
  expect(put[0]).toBe("/api/addons/order");
  expect(JSON.parse(put[1].body as string)).toEqual({ order: ["a2", "a1"] });
});

it("an ordinary user sees resource tabs and can move a catalog in its own order", async () => {
  const source = addon();
  const secondSource = addon({ key: "a2", manifest: { ...addon().manifest, id: "org.test2", name: "Second source" } });
  const first = catalogue("c1", "First catalog");
  const second = catalogue("c2", "Second catalog");
  fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) === "/api/addons/orders") {
      return Promise.resolve(json({
        catalogs: { source: "streams", keys: ["c1", "c2"] },
        search: { source: "streams", keys: ["c1", "c2"] },
      }));
    }
    if (init?.method === "PUT") return Promise.resolve(new Response(null, { status: 204 }));
    return Promise.resolve(json({ manifestUrl: "https://addon.test/abc123/manifest.json", role: "source" }));
  });
  await render([source, secondSource, first, second], { admin: false });

  expect(host.querySelector(".addon-order-tabs")?.textContent).toContain("SourcesCatalogsSearch");
  await act(async () => { button("Catalogs")!.click(); });
  await vi.waitFor(() => expect(host.textContent).toContain("Follows the order of sources until you change it."));

  const down = host.querySelectorAll<HTMLButtonElement>(".addon-card .addon-order button")[1]!;
  await act(async () => { down.click(); });
  await act(async () => { await Promise.resolve(); });
  const customPut = fetchMock.mock.calls.find(([input, init]) =>
    String(input) === "/api/addons/orders/catalogs" && init?.method === "PUT")!;
  expect(JSON.parse(customPut[1].body as string)).toEqual({ order: ["c2", "c1"] });

  await act(async () => { button("Sources")!.click(); });
  const sourceDown = host.querySelectorAll<HTMLButtonElement>(".addon-card .addon-order button")[1]!;
  await act(async () => { sourceDown.click(); });
  await act(async () => { await Promise.resolve(); });
  const streamPut = fetchMock.mock.calls.find(([input, init]) =>
    String(input) === "/api/addons/order" && init?.method === "PUT")!;
  expect(JSON.parse(streamPut[1].body as string)).toEqual({ order: ["a2", "a1", "c1", "c2"] });
});

it("shows the administrator fallback and a reset for an existing custom order", async () => {
  const first = catalogue("c1", "First catalog");
  const second = catalogue("c2", "Second catalog");
  let source: "instance" | "own" = "instance";
  fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) === "/api/addons/orders") {
      return Promise.resolve(json({
        catalogs: { source, keys: ["c1", "c2"] },
        search: { source: "streams", keys: ["c1", "c2"] },
      }));
    }
    if (init?.method === "PUT") return Promise.resolve(new Response(null, { status: 204 }));
    return Promise.resolve(json([]));
  });
  await render([first, second], { admin: false });
  await act(async () => { button("Catalogs")!.click(); });
  await vi.waitFor(() => expect(host.textContent).toContain("Follows the order the administrator set until you change it."));

  source = "own";
  await act(async () => { button("Sources")!.click(); });
  await act(async () => { button("Catalogs")!.click(); });
  await render([first, second], { admin: false });
  await vi.waitFor(() => expect(host.textContent).toContain("Set separately from the order of sources."));
  await act(async () => { button("Use the default order")!.click(); });
  await act(async () => { await Promise.resolve(); });
  const reset = fetchMock.mock.calls.find(([input, init]) =>
    String(input) === "/api/addons/orders/catalogs" && init?.method === "PUT")!;
  expect(JSON.parse(reset[1].body as string)).toEqual({ order: null });
});

it("does not fetch or show resource tabs in restricted mode or for a child", async () => {
  const records = [catalogue("c1", "First catalog")];
  await render(records, { restricted: true });
  expect(host.querySelector(".addon-order-tabs")).toBeNull();
  expect(fetchMock.mock.calls.some(([input]) => String(input) === "/api/addons/orders")).toBe(false);

  await render(records, { admin: false, child: true });
  expect(host.querySelector(".addon-order-tabs")).toBeNull();
  expect(fetchMock.mock.calls.some(([input]) => String(input) === "/api/addons/orders")).toBe(false);
});

it("falls back to the grouped streams view when no catalog addon remains", async () => {
  const source = addon();
  const first = catalogue("c1", "First catalog");
  fetchMock.mockImplementation((input: RequestInfo | URL) => {
    if (String(input) === "/api/addons/orders") {
      return Promise.resolve(json({
        catalogs: { source: "streams", keys: ["c1"] },
        search: { source: "streams", keys: ["c1"] },
      }));
    }
    return Promise.resolve(json([]));
  });
  await render([source, first], { admin: false });
  await act(async () => { button("Catalogs")!.click(); });
  await vi.waitFor(() => expect(host.textContent).toContain("The order in which addon catalogs are offered and default Home rows are arranged."));

  await render([source], { admin: false });
  expect(host.querySelector(".addon-order-tabs")).toBeNull();
  expect(host.textContent).toContain("Stream sources");
  expect(host.textContent).not.toContain("The order in which addon catalogs are offered and default Home rows are arranged.");
});

it("says it is loading instead of claiming no catalog addon while the orders are on their way", async () => {
  let answer: (response: Response) => void = () => undefined;
  fetchMock.mockImplementation((input: RequestInfo | URL) => String(input) === "/api/addons/orders"
    ? new Promise<Response>((resolve) => { answer = resolve; })
    : Promise.resolve(json([])));
  await render([catalogue("c1", "First catalog"), catalogue("c2", "Second catalog")], { admin: false });
  await act(async () => { button("Catalogs")!.click(); });
  expect(host.textContent).toContain("Loading…");
  expect(host.textContent).not.toContain("No addon here offers catalogs.");
  await act(async () => { answer(json({ catalogs: { source: "streams", keys: ["c1", "c2"] }, search: { source: "streams", keys: [] } })); });
  await vi.waitFor(() => expect(host.textContent).toContain("Second catalog"));
});

it("holds the arrows while a catalog move is saved, so a second click cannot undo the first", async () => {
  let saved: (response: Response) => void = () => undefined;
  let stored = ["c1", "c2", "c3"];
  fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) === "/api/addons/orders") {
      return Promise.resolve(json({ catalogs: { source: "streams", keys: stored }, search: { source: "streams", keys: [] } }));
    }
    if (init?.method === "PUT") {
      stored = (JSON.parse(init.body as string) as { order: string[] }).order;
      return new Promise<Response>((resolve) => { saved = resolve; });
    }
    return Promise.resolve(json([]));
  });
  await render([catalogue("c1", "First"), catalogue("c2", "Second"), catalogue("c3", "Third")], { admin: false });
  await act(async () => { button("Catalogs")!.click(); });
  await vi.waitFor(() => expect(host.textContent).toContain("Third"));
  const arrows = () => [...host.querySelectorAll<HTMLButtonElement>(".addon-card .addon-order button")];
  await act(async () => { arrows()[1]!.click(); });
  expect(arrows().every((arrow) => arrow.disabled)).toBe(true);
  await act(async () => { saved(new Response(null, { status: 204 })); });
  await vi.waitFor(() => expect(arrows().some((arrow) => !arrow.disabled)).toBe(true));
  const titles = [...host.querySelectorAll(".addon-card h3")].map((heading) => heading.textContent);
  expect(titles).toEqual(["Second", "First", "Third"]);
});

it("the dialog fetches the real address, which the list hides", async () => {
  await render([addon()]);
  await openEditor();
  expect(fetchMock.mock.calls[0][0]).toContain("/api/addons/a1/export");
  const url = host.querySelector<HTMLInputElement>(".addon-edit-card input[type=text], .addon-edit-card .manifest-field input")!;
  expect(url.value).toBe("https://addon.test/abc123/manifest.json");
});

it("does not discard changed fields through the backdrop or Escape", async () => {
  await render([addon({ role: "catalog" })]);
  await openEditor();
  await openSection("Behaviour");
  const changed = host.querySelector<HTMLInputElement>(
    '.addon-edit-card input[aria-label="Include in the shared search"]')!;
  await act(async () => { changed.click(); });

  const dialog = host.querySelector<HTMLElement>(".identify-overlay")!;
  await act(async () => { dialog.click(); });
  expect(host.querySelector('[role="dialog"]')).not.toBeNull();
  await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
  expect(host.querySelector('[role="dialog"]')).not.toBeNull();

  await act(async () => { host.querySelector<HTMLButtonElement>('.addon-edit-footer button')!.click(); });
  await openEditor();
  await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
  expect(host.querySelector('[role="dialog"]')).toBeNull();
});

it("folds every non-identity section and summarises its current settings", async () => {
  fetchMock.mockImplementation((input: RequestInfo | URL) => Promise.resolve(String(input) === "/api/users"
    ? json([{ id: "usr_child", username: "kid", role: "user", disabled: false }])
    : json({ manifestUrl: "https://addon.test/abc123/manifest.json", role: "both" })));
  await render([addon({
    role: "both",
    globalSearch: true,
    showInContinueWatching: true,
    showOnHome: true,
    homeCatalogs: [homeCatalogSelectionKey("movie", "top")],
    allowedUsers: ["usr_child"],
    manifest: {
      ...addon().manifest,
      resources: ["catalog", "stream"],
      catalogs: [{ id: "top", type: "movie" }, { id: "new", type: "movie" }],
    },
  })]);
  await openEditor();
  await vi.waitFor(() => expect(host.textContent).toContain("Accounts with access: 1"));

  const identity = host.querySelector(".addon-edit-card .addon-edit-section")!;
  expect(identity.tagName).toBe("SECTION");
  const sections = [...host.querySelectorAll<HTMLDetailsElement>("details.addon-edit-section")];
  expect(sections.map((element) => element.querySelector("h3")?.textContent)).toEqual([
    "Behaviour", "Default Home rows for accounts with access", "Access", "Where to store files", "Actions",
  ]);
  expect(sections.every((element) => !element.open)).toBe(true);
  expect(section("Behaviour")?.querySelector(".addon-edit-summary")?.textContent)
    .toBe("Include in the shared search, Show in Continue watching, Show on Home");
  expect(section("Default Home rows for accounts with access")?.querySelector(".addon-edit-summary")?.textContent)
    .toBe("1 / 2");
  expect(section("Access")?.querySelector(".addon-edit-summary")?.textContent).toBe("Accounts with access: 1");
});

it("saves access without dropping ids the account list does not show", async () => {
  fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === "/api/users") {
      return Promise.resolve(json([
        { id: "usr_admin", username: "ada", role: "admin", disabled: false },
        { id: "usr_child", username: "kid", role: "user", disabled: false },
        { id: "usr_disabled", username: "off", role: "user", disabled: true },
      ]));
    }
    if (init?.method === "PATCH") return Promise.resolve(json(addon()));
    return Promise.resolve(json({ manifestUrl: "https://addon.test/abc123/manifest.json", role: "catalog" }));
  });
  await render([addon({ role: "catalog", allowedUsers: ["usr_admin", "usr_disabled"] })]);
  await openEditor();
  await vi.waitFor(() => expect(host.querySelector('input[aria-label="Access for kid"]')).not.toBeNull());
  await openSection("Access");

  const visibleLabels = [...host.querySelectorAll<HTMLInputElement>(".addon-access-list input")]
    .map((input) => input.getAttribute("aria-label"));
  expect(visibleLabels).toEqual(["Access for kid", "Access for off"]);
  // The kept administrator id has no switch, so only the ticked "off" counts.
  const summary = () => section("Access")?.querySelector(".addon-edit-summary")?.textContent;
  expect(summary()).toBe("Accounts with access: 1");
  await act(async () => { host.querySelector<HTMLInputElement>('input[aria-label="Access for kid"]')!.click(); });
  expect(summary()).toBe("Accounts with access: 2");
  await act(async () => { button("Save changes")!.click(); });
  await act(async () => { await Promise.resolve(); });

  const patch = fetchMock.mock.calls.find(([, init]) => init?.method === "PATCH")!;
  expect(JSON.parse(String(patch[1].body))).toEqual({
    allowedUsers: ["usr_admin", "usr_disabled", "usr_child"],
  });
});

it("shows access in the add-on row and says administrators only when nobody is ticked", async () => {
  await render([addon({ allowedUsers: ["usr_one", "usr_two"] })]);
  expect(host.querySelector(".addon-card")!.textContent).toContain("Accounts with access: 2");

  await render([addon({ key: "a2", allowedUsers: [] })]);
  expect(host.querySelector(".addon-card")!.textContent).toContain("Administrators only");
});

it("saving is refused until something actually changed", async () => {
  await render([addon()]);
  await openEditor();
  const save = button("Save changes") as HTMLButtonElement;
  expect(save.disabled).toBe(true);
  const subfolder = host.querySelector<HTMLInputElement>(".download-rule input")!;
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setter.call(subfolder, "Films");
    subfolder.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect((button("Save changes") as HTMLButtonElement).disabled).toBe(false);
});

it("one save carries every staged change in a single request", async () => {
  await render([addon()]);
  await openEditor();
  const subfolder = host.querySelector<HTMLInputElement>(".download-rule input")!;
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setter.call(subfolder, "Films");
    subfolder.dispatchEvent(new Event("input", { bubbles: true }));
  });
  fetchMock.mockResolvedValue(json(addon()));
  await act(async () => { button("Save changes")!.click(); });
  await act(async () => { await Promise.resolve(); });
  const patches = fetchMock.mock.calls.filter(([, init]) => init?.method === "PATCH");
  expect(patches).toHaveLength(1);
  const body = JSON.parse(patches[0][1].body as string);
  expect(body.downloadSettings.movie.subfolder).toBe("Films");
  // Nothing that did not change is sent along.
  expect(body).not.toHaveProperty("role");
  expect(body).not.toHaveProperty("url");
});

it("can keep an addon's titles off Home from the addon dialog", async () => {
  await render([addon({ role: "catalog", manifest: { ...addon().manifest, resources: ["catalog"] } })]);
  await openEditor();
  const box = [...host.querySelectorAll<HTMLInputElement>(".addon-edit-card input[type=checkbox]")]
    .find((input) => input.closest("label")?.textContent?.includes("Show on Home"))!;
  expect(box.checked, "addons stay on Home unless explicitly excluded").toBe(true);
  await act(async () => { box.click(); await Promise.resolve(); });
  fetchMock.mockResolvedValue(json(addon()));
  await act(async () => { button("Save changes")!.click(); });
  await act(async () => { await Promise.resolve(); });
  const patches = fetchMock.mock.calls.filter(([, init]) => init?.method === "PATCH");
  expect(patches).toHaveLength(1);
  expect(JSON.parse(patches[0][1].body as string)).toEqual({ showOnHome: false });
});

it("a stream-only addon has no catalogue switches to set", async () => {
  await render([addon()]);
  await openEditor();
  expect(host.textContent).not.toContain("Behaviour");
  expect(host.textContent).toContain("Where to store files");
});

it("a catalogue addon has the switches but no storage rules", async () => {
  await render([addon({ role: "catalog", manifest: { ...addon().manifest, resources: ["catalog"] } })]);
  await openEditor();
  expect(host.textContent).toContain("Behaviour");
  expect(host.textContent).not.toContain("Where to store files");
});

it("Cinemeta cannot be switched off, demoted to sources, or removed", async () => {
  await render([addon({ role: "both", essential: true, manifest: { ...addon().manifest, resources: ["catalog", "stream"] } })]);
  expect(host.querySelector<HTMLInputElement>(".addon-card input")!.disabled).toBe(true);
  await openEditor();
  expect(section("Actions")?.open).toBe(false);
  await openSection("Actions");
  const roles = [...host.querySelectorAll<HTMLButtonElement>(".addon-edit-card .addon-role-switch button")].map((item) => item.textContent);
  expect(roles).not.toContain("Sources only");
  expect(button("Remove addon")).toBeUndefined();
  // Cinemeta still serves catalogues to the accounts granted it, so its access list stays editable.
  expect(section("Access")).toBeDefined();
  expect(host.querySelector(".addon-card")?.textContent).not.toContain("Administrators only");
});

it("the role switch sets the role of an addon being added", async () => {
  await render([]);
  const form = host.querySelector("form.addon-form")!;
  const catalog = [...form.querySelectorAll<HTMLButtonElement>(".addon-role-switch button")].find((item) => item.textContent === "Catalog only")!;
  await act(async () => { catalog.click(); });
  expect(catalog.getAttribute("aria-pressed")).toBe("true");
  const url = form.querySelector<HTMLInputElement>("input")!;
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setter.call(url, "https://addon.test/manifest.json");
    url.dispatchEvent(new Event("input", { bubbles: true }));
  });
  fetchMock.mockResolvedValue(json(addon()));
  await act(async () => { form.querySelector<HTMLButtonElement>("button.primary")!.click(); });
  await act(async () => { await Promise.resolve(); });
  const post = fetchMock.mock.calls.find(([, init]) => init?.method === "POST")!;
  expect(JSON.parse(post[1].body as string)).toEqual({ url: "https://addon.test/manifest.json", role: "catalog" });
});

it("the role switch sets the role in the edit dialog", async () => {
  await render([addon()]);
  await openEditor();
  const catalog = [...host.querySelectorAll<HTMLButtonElement>(".addon-edit-card .addon-role-switch button")]
    .find((item) => item.textContent === "Catalog only")!;
  await act(async () => { catalog.click(); });
  fetchMock.mockResolvedValue(json(addon()));
  await act(async () => { button("Save changes")!.click(); });
  await act(async () => { await Promise.resolve(); });
  const patches = fetchMock.mock.calls.filter(([, init]) => init?.method === "PATCH");
  expect(patches).toHaveLength(1);
  expect(JSON.parse(patches[0][1].body as string).role).toBe("catalog");
});

it("the filter only appears once the list is long enough to need it", async () => {
  const many = Array.from({ length: 9 }, (_, index) => addon({ key: `a${index}`, manifest: { ...addon().manifest, name: `Source ${index}` } }));
  await render([addon({ key: "solo", manifest: { ...addon().manifest, name: "Solo" } })]);
  expect(host.querySelector(".addon-filter")).toBeNull();
  await render(many);
  expect(host.querySelector(".addon-filter")).not.toBeNull();
});

it("filtering hides the other cards and locks the priority arrows", async () => {
  const many = Array.from({ length: 9 }, (_, index) => addon({ key: `a${index}`, manifest: { ...addon().manifest, name: `Source ${index}` } }));
  await render(many);
  const filter = host.querySelector<HTMLInputElement>(".addon-filter")!;
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setter.call(filter, "Source 7");
    filter.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(host.querySelectorAll(".addon-card")).toHaveLength(1);
  // Moving by one place while eight rows are hidden would land somewhere nobody chose.
  expect([...host.querySelectorAll<HTMLButtonElement>(".addon-order button")].every((element) => element.disabled)).toBe(true);
});

/** The editor scrolled as one block, so the settings took the save button off the bottom of a
 *  short window. One scroll region, with the head and the action outside it. */
it("keeps the head and the save action outside the one scrolling region", async () => {
  await render([addon()]);
  await openEditor();

  const card = host.querySelector(".addon-edit-card")!;
  const body = card.querySelector(".dialog-body")!;
  expect(card.classList.contains("dialog-split")).toBe(true);
  expect(body.querySelector(".identify-head"), "the head is pinned outside the scroller").toBeNull();
  const save = button("Save changes")!;
  expect(save.closest(".dialog-foot"), "the action is pinned outside the scroller").toBeTruthy();
  expect(save.closest(".dialog-body")).toBeNull();
});
