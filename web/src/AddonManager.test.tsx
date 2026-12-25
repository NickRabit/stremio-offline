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
const section = (name: string) => [...host.querySelectorAll<HTMLElement>("section.addon-edit-section")]
  .find((element) => element.querySelector("h3")?.textContent === name);
const openEditor = async () => {
  await act(async () => { button("Edit addon")!.click(); });
  await act(async () => { await Promise.resolve(); });
};
const catalogAddon = (over: Partial<Addon> = {}) => addon({
  role: "both",
  manifest: {
    ...addon().manifest,
    resources: ["catalog", "stream"],
    catalogs: [
      { id: "top", type: "movie", name: "Top" },
      { id: "shows", type: "series", name: "Shows" },
      { id: "new", type: "movie", name: "New" },
    ],
  },
  ...over,
});
const setValue = async (input: HTMLInputElement, value: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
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

it("holds the arrows of the sources too while a move is saved", async () => {
  let saved: (response: Response) => void = () => undefined;
  const second = addon({ key: "a2", manifest: { ...addon().manifest, id: "org.test2", name: "Second source" } });
  await render([addon(), second], { admin: false });
  fetchMock.mockImplementation(() => new Promise<Response>((resolve) => { saved = resolve; }));
  const arrows = () => [...host.querySelectorAll<HTMLButtonElement>(".addon-card .addon-order button")];
  await act(async () => { arrows()[1]!.click(); });
  expect(arrows().every((arrow) => arrow.disabled)).toBe(true);
  await act(async () => { saved(new Response(null, { status: 204 })); });
  await vi.waitFor(() => expect(arrows().some((arrow) => !arrow.disabled)).toBe(true));
});

it("closes the editor over a saved change even when the list cannot be read again", async () => {
  const onNotify = vi.fn();
  const onError = vi.fn();
  await render([addon()], { onNotify, onError, onChanged: async () => { throw new Error("offline"); } });
  await openEditor();
  await setValue(host.querySelector<HTMLInputElement>(".download-rule input")!, "Films");
  await act(async () => { button("Save changes")!.click(); });
  await vi.waitFor(() => expect(onError).toHaveBeenCalled());
  await vi.waitFor(() => expect(host.querySelector('[role="dialog"]')).toBeNull());
  expect(onNotify).toHaveBeenCalledTimes(1);
});

it("reads the address and the accounts again after a failure, and leaves what was read alone", async () => {
  let down = true;
  let addresses = 0;
  fetchMock.mockImplementation((input: RequestInfo | URL) => {
    if (String(input) === "/api/users") return Promise.resolve(down ? json({ error: "offline" }, 502) : json([]));
    addresses += 1;
    return Promise.resolve(json({ manifestUrl: "https://addon.test/abc123/manifest.json", role: "source" }));
  });
  await render([addon()]);
  await openEditor();
  await vi.waitFor(() => expect(button("Try again")).toBeDefined());
  down = false;
  await act(async () => { button("Try again")!.click(); });
  await vi.waitFor(() => expect(host.textContent).toContain("Administrators only"));
  expect(button("Try again")).toBeUndefined();
  expect(host.querySelector(".addon-edit-section")!.closest("form")!.textContent).not.toContain("Loading");
  expect(addresses).toBe(1);
});

it("opens every settings section in one visible column", async () => {
  await render([catalogAddon()]);
  await openEditor();

  expect(host.querySelector("details.addon-edit-section")).toBeNull();
  expect([...host.querySelectorAll("section.addon-edit-section")].map((element) => element.querySelector("h3")?.textContent))
    .toEqual(["Role", "Home rows", "Behaviour", "Access", "Where to store files", "Manifest address"]);
  for (const element of [
    ...host.querySelectorAll(".addon-behaviour-check"),
    ...host.querySelectorAll(".addon-feed-list"),
    ...host.querySelectorAll(".download-rule"),
  ]) {
    expect(element.closest("details")).toBeNull();
  }
  expect(host.querySelectorAll(".addon-edit-card details")).toHaveLength(1);
  expect(host.querySelector(".addon-edit-card details")!.classList.contains("library-admin-danger")).toBe(true);
});

it("puts the Home switch in the Home section and disables only its rows when off", async () => {
  await render([catalogAddon()]);
  await openEditor();
  const home = section("Home rows")!;
  const homeSwitch = home.querySelector<HTMLInputElement>('input[aria-label="Show on Home"]')!;
  expect(homeSwitch).not.toBeNull();
  expect(home.querySelector(".addon-edit-head-actions small")?.textContent).toBe("all (3)");
  expect(section("Behaviour")?.querySelectorAll('input[type="checkbox"]')).toHaveLength(2);

  await act(async () => { homeSwitch.click(); });
  expect(home.querySelector(".addon-edit-head-actions small")?.textContent).toBe("off");
  expect([...home.querySelectorAll<HTMLInputElement>('.addon-feed-list input[type="checkbox"]')]
    .every((input) => input.disabled)).toBe(true);
  expect(home.querySelector(".addon-home-controls")!.classList.contains("disabled")).toBe(true);
  expect(section("Behaviour")?.querySelectorAll('input[type="checkbox"]')).toHaveLength(2);
});

it("leaves a pinned catalogue out of the Home rows", async () => {
  const source = catalogAddon();
  await render([catalogAddon({ manifest: { ...source.manifest, catalogs: [
    { id: "top", type: "movie", name: "Top" },
    { id: "studio", type: "movie", name: "Studio", extra: [{ name: "studio", isRequired: true }] },
  ] } })]);
  await openEditor();
  const home = section("Home rows")!;
  expect(home.querySelector(".addon-edit-head-actions small")?.textContent).toBe("all (1)");
  expect(home.querySelector('input[aria-label="Top (movie)"]')).not.toBeNull();
  expect(home.querySelector('input[aria-label="Studio (movie)"]')).toBeNull();
});

it("saves all Home rows as null, none as an empty list, and a removed row as an explicit list", async () => {
  await render([catalogAddon({ homeCatalogs: [homeCatalogSelectionKey("movie", "top")] })]);

  await openEditor();
  await act(async () => { button("Select all")!.click(); });
  await act(async () => { button("Save changes")!.click(); });
  await vi.waitFor(() => expect(host.querySelector('[role="dialog"]')).toBeNull());
  let patch = fetchMock.mock.calls.filter(([, init]) => init?.method === "PATCH").at(-1)!;
  expect(JSON.parse(String(patch[1].body))).toEqual({ homeCatalogs: null });

  await openEditor();
  await act(async () => { button("Select none")!.click(); });
  expect(section("Home rows")?.querySelector(".addon-edit-head-actions small")?.textContent).toBe("0 of 3");
  await act(async () => { button("Save changes")!.click(); });
  await vi.waitFor(() => expect(host.querySelector('[role="dialog"]')).toBeNull());
  patch = fetchMock.mock.calls.filter(([, init]) => init?.method === "PATCH").at(-1)!;
  expect(JSON.parse(String(patch[1].body))).toEqual({ homeCatalogs: [] });

  await render([catalogAddon()]);
  await openEditor();
  await act(async () => { host.querySelector<HTMLInputElement>('input[aria-label="Top (movie)"]')!.click(); });
  await act(async () => { button("Save changes")!.click(); });
  await vi.waitFor(() => expect(host.querySelector('[role="dialog"]')).toBeNull());
  patch = fetchMock.mock.calls.filter(([, init]) => init?.method === "PATCH").at(-1)!;
  expect(JSON.parse(String(patch[1].body))).toEqual({
    homeCatalogs: [
      homeCatalogSelectionKey("series", "shows"),
      homeCatalogSelectionKey("movie", "new"),
    ],
  });
});

it("searches Home rows and groups them by the manifest's catalogue types", async () => {
  await render([catalogAddon()]);
  await openEditor();
  const home = section("Home rows")!;
  expect([...home.querySelectorAll(".addon-feed-group h4")].map((heading) => heading.textContent)).toEqual(["Movies", "Series"]);
  expect([...home.querySelectorAll(".addon-feed-group:first-child .addon-feed-list .library-check")].map((row) => row.textContent))
    .toEqual(["Top", "New"]);

  const search = home.querySelector<HTMLInputElement>('input[aria-label="Search catalogs"]')!;
  await setValue(search, "new");
  expect([...home.querySelectorAll(".addon-feed-list .library-check")].map((row) => row.textContent)).toEqual(["New"]);
  expect(home.querySelector(".addon-feed-group h4")?.textContent).toBe("Movies");

  await setValue(search, "missing");
  expect(home.textContent).toContain("No catalog matches the search.");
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

  const visibleLabels = [...host.querySelectorAll<HTMLInputElement>(".addon-access-list input")]
    .map((input) => input.getAttribute("aria-label"));
  expect(visibleLabels).toEqual(["Access for kid", "Access for off"]);
  // The kept administrator id has no switch, so only the ticked "off" counts.
  const summary = () => section("Access")?.querySelector(".addon-edit-head-actions small")?.textContent;
  expect(summary()).toBe("0 of 1");
  await act(async () => { host.querySelector<HTMLInputElement>('input[aria-label="Access for kid"]')!.click(); });
  expect(summary()).toBe("1 of 1");
  await act(async () => { button("Save changes")!.click(); });
  await act(async () => { await Promise.resolve(); });

  const patch = fetchMock.mock.calls.find(([, init]) => init?.method === "PATCH")!;
  expect(JSON.parse(String(patch[1].body))).toEqual({
    allowedUsers: ["usr_admin", "usr_disabled", "usr_child"],
  });
});

it("explains dormant access rows, keeps them editable, and applies Everyone or Nobody to every listed account", async () => {
  fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === "/api/users") {
      return Promise.resolve(json([
        { id: "usr_admin", username: "ada", role: "admin", disabled: false },
        { id: "usr_child", username: "kid", role: "user", child: true, catalogue: false, disabled: false },
        { id: "usr_live", username: "live", role: "user", disabled: false },
        { id: "usr_disabled", username: "off", role: "user", disabled: true },
      ]));
    }
    if (init?.method === "PATCH") return Promise.resolve(json(addon()));
    return Promise.resolve(json({ manifestUrl: "https://addon.test/abc123/manifest.json", role: "catalog" }));
  });
  await render([addon({ role: "catalog", manifest: { ...addon().manifest, resources: ["catalog"] } })]);
  await openEditor();
  await vi.waitFor(() => expect(host.querySelector('input[aria-label="Access for kid"]')).not.toBeNull());

  const access = section("Access")!;
  expect(access.textContent).toContain("The catalogue is switched off. Access applies once you switch it on.");
  expect(access.textContent).toContain("The account is disabled. Access stays saved.");
  expect(access.textContent).toContain("Child");
  expect(access.textContent).toContain("User");
  expect(access.querySelector(".addon-edit-head-actions small")?.textContent).toBe("0 of 1");

  await act(async () => { button("Everyone")!.click(); });
  expect([...access.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].every((input) => input.checked)).toBe(true);
  expect(access.querySelector(".addon-edit-head-actions small")?.textContent).toBe("1 of 1");
  await act(async () => { button("Nobody")!.click(); });
  expect([...access.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].some((input) => input.checked)).toBe(false);

  const child = access.querySelector<HTMLInputElement>('input[aria-label="Access for kid"]')!;
  const disabled = access.querySelector<HTMLInputElement>('input[aria-label="Access for off"]')!;
  expect(child.disabled).toBe(false);
  expect(disabled.disabled).toBe(false);
  await act(async () => { child.click(); });
  await act(async () => { disabled.click(); });
  await act(async () => { button("Save changes")!.click(); });
  await act(async () => { await Promise.resolve(); });

  const patch = fetchMock.mock.calls.find(([, init]) => init?.method === "PATCH")!;
  const saved = JSON.parse(String(patch[1].body)) as { allowedUsers: string[] };
  expect([...saved.allowedUsers].sort()).toEqual(["usr_child", "usr_disabled"]);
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
  await render([catalogAddon({ role: "catalog", manifest: { ...catalogAddon().manifest, resources: ["catalog"] } })]);
  await openEditor();
  const box = host.querySelector<HTMLInputElement>('.addon-edit-card input[aria-label="Show on Home"]')!;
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

it("hides Home and Behaviour for the source role without losing their draft values", async () => {
  await render([catalogAddon()]);
  await openEditor();
  const globalSearch = host.querySelector<HTMLInputElement>('input[aria-label="Include in the shared search"]')!;
  const continueWatching = host.querySelector<HTMLInputElement>('input[aria-label="Show in Continue watching"]')!;
  const showOnHome = host.querySelector<HTMLInputElement>('input[aria-label="Show on Home"]')!;
  const top = host.querySelector<HTMLInputElement>('input[aria-label="Top (movie)"]')!;
  await act(async () => { globalSearch.click(); });
  await act(async () => { continueWatching.click(); });
  await act(async () => { top.click(); });
  await act(async () => { showOnHome.click(); });

  const source = [...host.querySelectorAll<HTMLButtonElement>(".addon-edit-card .addon-role-switch button")]
    .find((item) => item.textContent === "Sources only")!;
  await act(async () => { source.click(); });
  expect(section("Home rows")).toBeUndefined();
  expect(section("Behaviour")).toBeUndefined();
  expect(host.textContent).toContain("The catalog settings stay saved; this role just does not use them.");
  expect(host.textContent).toContain("Sources to play only. Its catalogs and search are not used.");

  const both = [...host.querySelectorAll<HTMLButtonElement>(".addon-edit-card .addon-role-switch button")]
    .find((item) => item.textContent === "Automatic / both")!;
  await act(async () => { both.click(); });
  expect(section("Home rows")).toBeDefined();
  expect(section("Behaviour")).toBeDefined();
  expect(host.querySelector<HTMLInputElement>('input[aria-label="Include in the shared search"]')!.checked).toBe(false);
  expect(host.querySelector<HTMLInputElement>('input[aria-label="Show in Continue watching"]')!.checked).toBe(false);
  expect(host.querySelector<HTMLInputElement>('input[aria-label="Show on Home"]')!.checked).toBe(false);
  expect(host.querySelector<HTMLInputElement>('input[aria-label="Top (movie)"]')!.checked).toBe(false);
});

it("a sources-only addon without catalogs does not talk about catalog settings", async () => {
  await render([addon({ role: "source", manifest: { ...addon().manifest, catalogs: [], resources: ["stream"] } })]);
  await openEditor();
  expect(host.textContent).toContain("Sources to play only. Its catalogs and search are not used.");
  expect(host.textContent).not.toContain("The catalog settings stay saved; this role just does not use them.");
});

it("shows the masked address until Change reveals and saves the full URL", async () => {
  await render([addon()]);
  await openEditor();
  await vi.waitFor(() => {
    expect((button("Change") as HTMLButtonElement).disabled).toBe(false);
  });
  let address = host.querySelector<HTMLInputElement>('input[aria-label="Manifest URL"]')!;
  expect(address.value).toBe("https://addon.test/…/manifest.json");
  expect(address.readOnly).toBe(true);
  expect(host.textContent).toContain("Contains a token; treat it like a password.");

  await act(async () => { button("Change")!.click(); });
  address = host.querySelector<HTMLInputElement>('input[aria-label="Manifest URL"]')!;
  expect(address.value).toBe("https://addon.test/abc123/manifest.json");
  expect(address.readOnly).toBe(false);
  expect(document.activeElement).toBe(address);
  expect(host.textContent).toContain("Paste the new address after reconfiguring the addon. Its order, switches and storage rules stay.");

  await setValue(address, "https://addon.test/new-token/manifest.json");
  await act(async () => { button("Save changes")!.click(); });
  await act(async () => { await Promise.resolve(); });
  const patch = fetchMock.mock.calls.find(([, init]) => init?.method === "PATCH")!;
  expect(JSON.parse(String(patch[1].body))).toEqual({ url: "https://addon.test/new-token/manifest.json" });
});

it("asks before Escape or Cancel discards changes and closes without asking when clean", async () => {
  const confirmMock = vi.fn()
    .mockReturnValueOnce(false)
    .mockReturnValueOnce(true)
    .mockReturnValueOnce(false)
    .mockReturnValueOnce(true);
  vi.stubGlobal("confirm", confirmMock);
  await render([catalogAddon()]);
  await openEditor();
  const behaviour = () => host.querySelector<HTMLInputElement>('input[aria-label="Include in the shared search"]')!;

  await act(async () => { behaviour().click(); });
  await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  expect(host.querySelector('[role="dialog"]')).not.toBeNull();
  expect(confirmMock).toHaveBeenLastCalledWith("Discard unsaved changes?");
  await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  expect(host.querySelector('[role="dialog"]')).toBeNull();

  await openEditor();
  await act(async () => { behaviour().click(); });
  await act(async () => { host.querySelectorAll<HTMLButtonElement>(".addon-edit-footer-actions button")[0]!.click(); });
  expect(host.querySelector('[role="dialog"]')).not.toBeNull();
  await act(async () => { host.querySelectorAll<HTMLButtonElement>(".addon-edit-footer-actions button")[0]!.click(); });
  expect(host.querySelector('[role="dialog"]')).toBeNull();
  expect(confirmMock).toHaveBeenCalledTimes(4);

  confirmMock.mockClear();
  await openEditor();
  await act(async () => { host.querySelectorAll<HTMLButtonElement>(".addon-edit-footer-actions button")[0]!.click(); });
  expect(host.querySelector('[role="dialog"]')).toBeNull();
  expect(confirmMock).not.toHaveBeenCalled();

  await openEditor();
  await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  expect(host.querySelector('[role="dialog"]')).toBeNull();
  expect(confirmMock).not.toHaveBeenCalled();
});

it("Cinemeta cannot be switched off, demoted to sources, or removed", async () => {
  await render([addon({ role: "both", essential: true, manifest: { ...addon().manifest, resources: ["catalog", "stream"] } })]);
  expect(host.querySelector<HTMLInputElement>(".addon-card input")!.disabled).toBe(true);
  await openEditor();
  expect(host.querySelector("details.addon-edit-section")).toBeNull();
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
