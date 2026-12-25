import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { LibraryManager, LibraryManagerDialog } from "./LibraryManager";
import type { GrantBrowse, LibraryGrant, LibraryView, SplitPlan } from "./types";
import { t, setLocale } from "./i18n";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

let fetchMock: ReturnType<typeof vi.fn>;
let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  setLocale("en");
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  localStorage.removeItem("library-split-dismissed");
  vi.unstubAllGlobals();
});

const library = (over: Partial<LibraryView> = {}): LibraryView => ({
  id: "lib_ab12cd34", name: "Films", type: "movie", root: "/downloads/Films",
  enabled: true, order: 0, addedAt: "2026-09-01T00:00:00.000Z", writeArtwork: true, autoScanMetadata: true,
  unreachable: false, readOnly: false, writable: true, defaultMovie: true, defaultSeries: false,
  titles: 12, files: 27, bytes: 48_500_000_000, ...over,
});

const render = async (...rows: LibraryView[]) => {
  fetchMock.mockResolvedValue(json(rows));
  await act(async () => {
    root.render(<LibraryManager restricted onError={vi.fn()} onNotify={vi.fn()}/>);
  });
  await act(async () => { await Promise.resolve(); });
};

it("reports the size on disk, not the number of files", async () => {
  await render(library());
  // 27 files through the byte formatter rounds to "0 kB", which is what the row used to show.
  expect(host.textContent).toContain("48.5\u00a0GB");
  expect(host.textContent).not.toContain("0\u00a0kB");
});

it("a library that holds nothing yet shows no size rather than a zero", async () => {
  await render(library({ titles: 0, files: 0, bytes: 0 }));
  expect(host.textContent).toContain("0 titles");
  expect(host.textContent).toContain("—");
});

const granted: LibraryGrant = { path: "/downloads", source: "env", grantedAt: "2026-09-01T00:00:00.000Z", writable: true };
const browseAt = (path: string): GrantBrowse => path
  ? { path, parent: null, entries: [
      { name: "Films", path: `${path}/Films`, writable: true, source: "env" },
      { name: "Series", path: `${path}/Series`, writable: true, source: "env" },
    ] }
  : { path: "", parent: null, entries: [{ name: "downloads", path: "/downloads", writable: true, source: "env" }] };

/** The picker adds a library over a folder that is not on disk yet by naming it here and
 *  letting the create request make it, inside the grant the browsed folder sits in. */
const clickIn = async (scope: ParentNode, text: string) => {
  const button = [...scope.querySelectorAll("button")].find((candidate) => candidate.textContent?.trim() === text);
  expect(button, `"${text}" is on screen`).toBeTruthy();
  await act(async () => { button!.click(); await Promise.resolve(); });
};

const fillIn = async (scope: ParentNode, label: string, value: string) => {
  const input = scope.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`);
  expect(input, `${label} is on screen`).toBeTruthy();
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  await act(async () => { setter.call(input, value); input!.dispatchEvent(new Event("input", { bubbles: true })); });
};

/** Opens the picker and walks into the granted folder, which is where a library is added. */
const openPicker = async (posted: Record<string, unknown>[], enter = true, scans: Record<string, unknown>[] = []) => {
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url === "/api/libraries" && init?.method === "POST") {
      posted.push(JSON.parse(String(init.body)));
      return json(library(), 201);
    }
    if (url === "/api/library/scan" && init?.method === "POST") {
      scans.push(JSON.parse(String(init.body)));
      return json({ status: "running" });
    }
    if (url === "/api/libraries") return json([]);
    if (url === "/api/libraries/grants") return json([granted]);
    if (String(url).startsWith("/api/libraries/browse")) {
      return json(browseAt(new URLSearchParams(String(url).split("?")[1]).get("path") ?? ""));
    }
    if (url === "/api/libraries/preview") return json({ root: "/downloads", type: "mixed", titles: 2, identified: 0, files: 3, truncated: false });
    return json({});
  });
  await act(async () => { root.render(<LibraryManager onError={vi.fn()} onNotify={vi.fn()}/>); });
  await act(async () => { await Promise.resolve(); });
  await clickIn(host, "Add library");
  if (enter) await clickIn(picker(), "downloads");
};

const clickLabelled = async (scope: ParentNode, label: string) => {
  const button = scope.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  expect(button, `"${label}" is on screen`).toBeTruthy();
  await act(async () => { button!.click(); await Promise.resolve(); });
};

const openEditor = async () => clickIn(host, "Edit library");

const picker = () => host.querySelector(".library-picker-card") as HTMLElement;

it("the picker can name a folder that does not exist yet, and the create request makes it", async () => {
  const posted: Record<string, unknown>[] = [];
  await openPicker(posted);

  await fillIn(picker(), "New folder", "Films");
  await clickIn(picker(), "New folder");

  expect(host.textContent).toContain("/downloads/Films");
  expect(host.textContent).toContain("This folder does not exist yet.");
  expect(host.querySelector<HTMLInputElement>('input[aria-label="Name"]')?.value, "the library takes the folder's name").toBe("Films");

  await clickIn(picker(), "Add library");
  expect(posted).toEqual([{ name: "Films", type: "mixed", root: "/downloads/Films", autoScanMetadata: true, create: true }]);
});

it("a folder that is already there is used as it is", async () => {
  const posted: Record<string, unknown>[] = [];
  await openPicker(posted);

  await clickIn(picker(), "Use this folder");
  await fillIn(picker(), "Name", "Downloads");
  await clickIn(picker(), "Add library");

  expect(posted, "nothing is created when the folder exists").toEqual([{ name: "Downloads", type: "mixed", root: "/downloads", autoScanMetadata: true }]);
});

it("shows library details before the folder browser and keeps manual grants secondary", async () => {
  await openPicker([]);

  const sections = picker().querySelectorAll(".library-picker-section");
  expect(sections[0].textContent).toContain("Library details");
  expect(sections[1].textContent).toContain("Folder");
  expect(picker().querySelector<HTMLInputElement>('input[aria-label="Filter folders"]')?.readOnly).toBe(true);
  expect(picker().querySelector<HTMLDetailsElement>(".library-picker-advanced")?.open).toBe(false);
});

it("filters the folders in the current location", async () => {
  await openPicker([]);

  await act(async () => { picker().querySelector<HTMLInputElement>('input[aria-label="Filter folders"]')?.focus(); });
  await fillIn(picker(), "Filter folders", "seri");

  expect([...picker().querySelectorAll(".move-list button")].some((button) => button.textContent?.includes("Series"))).toBe(true);
  expect([...picker().querySelectorAll(".move-list button")].some((button) => button.textContent?.includes("Films"))).toBe(false);
});

it("a granted root is selectable from the list, without opening it first", async () => {
  const posted: Record<string, unknown>[] = [];
  await openPicker(posted, false);

  expect(picker().textContent, "nothing is preselected at the top level").toContain("Nothing selected yet.");
  await clickLabelled(picker(), "Select downloads");
  await fillIn(picker(), "Name", "Downloads");
  await clickIn(picker(), "Add library");

  expect(posted).toEqual([{ name: "Downloads", type: "mixed", root: "/downloads", autoScanMetadata: true }]);
});

it("adds a library that reads NFO files from its first scan", async () => {
  const posted: Record<string, unknown>[] = [];
  await openPicker(posted);
  await clickIn(picker(), "Use this folder");
  await fillIn(picker(), "Name", "Downloads");
  const box = [...picker().querySelectorAll<HTMLInputElement>("input[type=checkbox]")]
    .find((input) => input.closest("label")?.textContent?.includes("Read NFO files"))!;
  expect(box.checked).toBe(false);
  await act(async () => { box.click(); await Promise.resolve(); });
  await clickIn(picker(), "Add library");
  expect(posted).toEqual([{ name: "Downloads", type: "mixed", root: "/downloads", autoScanMetadata: true, readNfo: true }]);
});

it("closes over a library that was made even when its scan could not start", async () => {
  const posted: Record<string, unknown>[] = [];
  await openPicker(posted);
  const answering = fetchMock.getMockImplementation() as (url: string, init?: RequestInit) => Promise<Response>;
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => String(url).includes("scan") && init?.method === "POST"
    ? json({ error: "A scan is already running." }, 409) : answering(url, init));
  await clickIn(picker(), "Use this folder");
  await fillIn(picker(), "Name", "Downloads");
  await clickIn(picker(), "Add library");
  await vi.waitFor(() => expect(picker()).toBeNull());
  expect(posted).toHaveLength(1);
});

it("tells a stored change apart from a list that could not be read again", async () => {
  const onError = vi.fn();
  const onNotify = vi.fn();
  let stored = false;
  fetchMock.mockImplementation(async (_url: string, init?: RequestInit) => {
    if (init?.method === "DELETE") { stored = true; return new Response(null, { status: 204 }); }
    return stored ? json({ error: "offline" }, 502) : json([library(), library({ id: "lib_second", name: "Second" })]);
  });
  vi.stubGlobal("confirm", () => true);
  await act(async () => { root.render(<LibraryManager onError={onError} onNotify={onNotify}/>); });
  await vi.waitFor(() => expect(host.querySelector('button[aria-label="Edit library"], .library-admin-row button')).not.toBeNull());
  await openEditor();
  const remove = [...document.querySelectorAll("button")].find((entry) => entry.classList.contains("danger"))!;
  await act(async () => { remove.click(); });
  await vi.waitFor(() => expect(onError).toHaveBeenCalled());
  expect(onNotify).toHaveBeenCalledTimes(1);
  await vi.waitFor(() => expect(document.querySelector(".library-edit-card")).toBeNull());
  expect(host.querySelectorAll(".library-admin-row")).toHaveLength(1);
  expect(host.querySelector(".settings-load"), "a list that may be old offers another read").not.toBeNull();
});

it("does not call a list old because a read from before the change failed late", async () => {
  let fail: () => void = () => undefined;
  const rows = [library(), library({ id: "lib_second", name: "Second" })];
  let hanging = false;
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if (init?.method === "DELETE") { hanging = false; return new Response(null, { status: 204 }); }
    if (url === "/api/libraries" && hanging) return new Promise((done) => { fail = () => done(json({ error: "offline" }, 502)); });
    return json(rows);
  });
  vi.stubGlobal("confirm", () => true);
  await act(async () => { root.render(<LibraryManager onError={vi.fn()} onNotify={vi.fn()}/>); });
  await vi.waitFor(() => expect(host.querySelector(".library-admin-row")).not.toBeNull());
  await openEditor();
  hanging = true;
  await clickIn(host, "Refresh");
  await act(async () => { document.querySelector<HTMLButtonElement>(".library-edit-card button.danger")!.click(); });
  await vi.waitFor(() => expect(document.querySelector(".library-edit-card")).toBeNull());
  await act(async () => { fail(); await new Promise((done) => setTimeout(done, 20)); });
  expect(host.querySelector(".settings-load")).toBeNull();
});

it("keeps automatic lookup separate from the immediate metadata scan", async () => {
  const posted: Record<string, unknown>[] = [];
  const scans: Record<string, unknown>[] = [];
  await openPicker(posted, true, scans);
  await clickIn(picker(), "Use this folder");
  await fillIn(picker(), "Name", "Downloads");

  const automatic = picker().querySelector<HTMLInputElement>(".library-auto-scan-setting input")!;
  await act(async () => { automatic.click(); await Promise.resolve(); });
  expect(automatic.checked).toBe(false);
  expect(picker().querySelector<HTMLInputElement>(".library-picker-selection > .library-scan-now input")?.checked).toBe(true);

  await clickIn(picker(), "Add library");
  expect(posted[0]).toMatchObject({ autoScanMetadata: false });
  expect(scans).toEqual([{ libraryId: "lib_ab12cd34" }]);
});

/** Re-rooting used to hide the create control, so a library could only be moved into a
 *  folder somebody had made outside the app. */
it("re-rooting can name a folder that does not exist yet", async () => {
  const patched: Record<string, unknown>[] = [];
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if (String(url).startsWith("/api/libraries/lib_ab12cd34") && init?.method === "PATCH") {
      patched.push(JSON.parse(String(init.body)));
      return json(library({ root: "/downloads/Archive" }));
    }
    if (url === "/api/libraries") return json([library()]);
    if (url === "/api/libraries/grants") return json([granted]);
    if (String(url).startsWith("/api/libraries/browse")) {
      return json(browseAt(new URLSearchParams(String(url).split("?")[1]).get("path") ?? ""));
    }
    if (url === "/api/libraries/preview") return json({ root: "/downloads", type: "movie", titles: 2, identified: 0, files: 3, truncated: false });
    return json({});
  });
  await act(async () => { root.render(<LibraryManager onError={vi.fn()} onNotify={vi.fn()}/>); });
  await act(async () => { await Promise.resolve(); });

  await openEditor();
  await clickIn(host, "Change folder");
  await clickIn(picker(), "downloads");
  await fillIn(picker(), "New folder", "Archive");
  await clickIn(picker(), "New folder");
  await clickIn(picker(), "Point at this folder");

  expect(patched).toEqual([{ root: "/downloads/Archive", create: true }]);
});

it("the libraries can be reordered, and the order is written as a sequence", async () => {
  const patched: { id: string; body: Record<string, unknown> }[] = [];
  const rows = [library({ id: "lib_11111111", name: "Films", order: 3 }), library({ id: "lib_22222222", name: "Series", order: 7 })];
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if (init?.method === "PATCH") {
      patched.push({ id: String(url).split("/").pop()!, body: JSON.parse(String(init.body)) });
      return json(rows[0]);
    }
    return json(rows);
  });
  await act(async () => { root.render(<LibraryManager onError={vi.fn()} onNotify={vi.fn()}/>); });
  await act(async () => { await Promise.resolve(); });

  await clickLabelled(host, "Move Series up");

  expect(patched).toEqual([
    { id: "lib_22222222", body: { order: 0 } },
    { id: "lib_11111111", body: { order: 1 } },
  ]);
});

it("the picker scrolls in one place, and its footer cannot change height", async () => {
  await openPicker([], false);

  const card = picker();
  const body = card.querySelector(".dialog-body")!;
  expect(card.classList.contains("dialog-split")).toBe(true);
  expect(body.querySelector(".move-list"), "the folder list scrolls with the rest of the body").toBeTruthy();

  // This reverses an earlier decision. The selection block used to sit in the footer, so
  // that the chosen folder stayed beside the button confirming it -- right in intent, but
  // it carried the estimate, the scan switch and the re-root radios with it, all of which
  // come and go. Measured at 667x375 the footer had grown to 313px of a 375px dialog, the
  // body was 14px, and the confirm button was off the bottom of the screen; picking a
  // folder shifted the list under the cursor by 49px. So the varying parts moved into the
  // body and the footer keeps one line that never wraps.
  expect(body.querySelector(".library-picker-selection"), "the parts that change height are in the body").toBeTruthy();
  const footer = card.querySelector(".library-picker-footer")!;
  expect(footer.querySelector(".library-picker-selection"), "and no longer in the footer").toBeNull();
  expect(footer.querySelector(".library-picker-status"), "the footer still says what will be confirmed").toBeTruthy();
  expect(footer.querySelector("button.primary")).toBeTruthy();
});

it("the picker says why the confirm is disabled instead of only greying it out", async () => {
  await openPicker([], false);

  const footer = picker().querySelector(".library-picker-footer")!;
  const status = footer.querySelector(".library-picker-status")!;
  expect(footer.querySelector<HTMLButtonElement>("button.primary")!.disabled).toBe(true);
  expect(status.classList.contains("blocked")).toBe(true);
  expect(status.textContent).toBeTruthy();
});

it("the mosaic of covers can be turned off in the library dialog", async () => {
  const patched: Record<string, unknown>[] = [];
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if (init?.method === "PATCH") { patched.push(JSON.parse(String(init.body))); return json(library({ mosaic: false })); }
    return json([library()]);
  });
  await act(async () => { root.render(<LibraryManager onError={vi.fn()} onNotify={vi.fn()}/>); });
  await act(async () => { await Promise.resolve(); });

  expect(host.querySelectorAll(".library-admin-controls")).toHaveLength(0);
  await openEditor();
  const box = [...host.querySelectorAll<HTMLInputElement>("input[type=checkbox]")]
    .find((input) => input.closest("label")?.textContent?.includes("Show a mosaic of covers"))!;
  expect(box, "the switch is in the library dialog").toBeTruthy();
  expect(box.checked, "a library that never said otherwise keeps its mosaic").toBe(true);
  await act(async () => { box.click(); await Promise.resolve(); });
  await clickIn(host, "Save changes");

  expect(patched).toEqual([{ mosaic: false }]);
});

it("a re-root that moved the content but could not switch says where the content is", async () => {
  fetchMock.mockResolvedValue(json([library({ rerootStranded: "/downloads/New films" })]));
  await act(async () => { root.render(<LibraryManager onError={vi.fn()} onNotify={vi.fn()}/>); });
  await act(async () => { await Promise.resolve(); });
  await openEditor();
  const warning = host.querySelector(".library-edit-warning");
  expect(warning?.getAttribute("role")).toBe("alert");
  expect(warning?.textContent).toContain("/downloads/New films");
  expect(warning?.textContent).toContain("Change folder");
});

it("a library with nothing stranded shows no re-root warning", async () => {
  fetchMock.mockResolvedValue(json([library()]));
  await act(async () => { root.render(<LibraryManager onError={vi.fn()} onNotify={vi.fn()}/>); });
  await act(async () => { await Promise.resolve(); });
  await openEditor();
  expect(host.querySelector(".library-edit-warning")).toBeNull();
});

it("saves the per-library automatic metadata setting", async () => {
  const patched: Record<string, unknown>[] = [];
  fetchMock.mockImplementation(async (_url: string, init?: RequestInit) => {
    if (init?.method === "PATCH") { patched.push(JSON.parse(String(init.body))); return json(library({ autoScanMetadata: false })); }
    return json([library()]);
  });
  await act(async () => { root.render(<LibraryManager onError={vi.fn()} onNotify={vi.fn()}/>); });
  await act(async () => { await Promise.resolve(); });

  await openEditor();
  const box = [...host.querySelectorAll<HTMLInputElement>("input[type=checkbox]")]
    .find((input) => input.closest("label")?.textContent?.includes("Automatically look up metadata"))!;
  expect(box.checked, "legacy and new libraries default to automatic lookup").toBe(true);
  await act(async () => { box.click(); await Promise.resolve(); });
  await clickIn(host, "Save changes");

  expect(patched).toEqual([{ autoScanMetadata: false }]);
});

it("reads NFO files only once the library is told to", async () => {
  const patched: Record<string, unknown>[] = [];
  let readNfo: boolean | undefined;
  fetchMock.mockImplementation(async (_url: string, init?: RequestInit) => {
    if (init?.method === "PATCH") { const body = JSON.parse(String(init.body)); patched.push(body); readNfo = body.readNfo; return json(library({ readNfo })); }
    return json([library(readNfo === undefined ? {} : { readNfo })]);
  });
  await act(async () => { root.render(<LibraryManager onError={vi.fn()} onNotify={vi.fn()}/>); });
  await act(async () => { await Promise.resolve(); });
  const box = () => [...host.querySelectorAll<HTMLInputElement>("input[type=checkbox]")]
    .find((input) => input.closest("label")?.textContent?.includes("Read NFO files"))!;

  await openEditor();
  expect(box().checked, "a library that never had the setting does not read them").toBe(false);
  const scan = () => host.querySelector<HTMLButtonElement>(".library-admin-scan")!.disabled;
  expect(scan()).toBe(false);
  await act(async () => { box().click(); await Promise.resolve(); });
  expect(scan(), "a scan now would still go by the saved setting").toBe(true);
  await clickIn(host, "Save changes");
  await openEditor();
  expect(box().checked).toBe(true);
  expect(scan()).toBe(false);
  await act(async () => { box().click(); await Promise.resolve(); });
  await clickIn(host, "Save changes");

  expect(patched).toEqual([{ readNfo: true }, { readNfo: false }]);
});

it("writes NFO files only where it is turned on, and never offers it for a read-only library", async () => {
  const patched: Record<string, unknown>[] = [];
  let readOnly = false;
  fetchMock.mockImplementation(async (_url: string, init?: RequestInit) => {
    if (init?.method === "PATCH") { patched.push(JSON.parse(String(init.body))); readOnly = true; return json(library({ writeNfo: true })); }
    return json([library(readOnly ? { writeNfo: true, readOnly } : {})]);
  });
  await act(async () => { root.render(<LibraryManager onError={vi.fn()} onNotify={vi.fn()}/>); });
  await act(async () => { await Promise.resolve(); });
  const box = () => [...host.querySelectorAll<HTMLInputElement>("input[type=checkbox]")]
    .find((input) => input.closest("label")?.textContent?.includes("Write NFO files"))!;

  await openEditor();
  expect(box().checked).toBe(false);
  expect(box().disabled).toBe(false);
  await act(async () => { box().click(); await Promise.resolve(); });
  await clickIn(host, "Save changes");
  expect(patched).toEqual([{ writeNfo: true }]);
  await openEditor();
  expect(box().checked).toBe(true);
  expect(box().disabled).toBe(true);
});

it("can keep a library out of Continue watching from the library dialog", async () => {
  const patched: Record<string, unknown>[] = [];
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if (init?.method === "PATCH") { patched.push(JSON.parse(String(init.body))); return json(library({ showInContinueWatching: false })); }
    return json([library()]);
  });
  await act(async () => { root.render(<LibraryManager onError={vi.fn()} onNotify={vi.fn()}/>); });
  await act(async () => { await Promise.resolve(); });

  await openEditor();
  const box = [...host.querySelectorAll<HTMLInputElement>("input[type=checkbox]")]
    .find((input) => input.closest("label")?.textContent?.includes("Show in Continue watching"))!;
  expect(box.checked, "libraries remain visible unless explicitly excluded").toBe(true);
  await act(async () => { box.click(); await Promise.resolve(); });
  await clickIn(host, "Save changes");

  expect(patched).toEqual([{ showInContinueWatching: false }]);
});

it("can keep a library off Home from the library dialog", async () => {
  const patched: Record<string, unknown>[] = [];
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if (init?.method === "PATCH") { patched.push(JSON.parse(String(init.body))); return json(library({ showOnHome: false })); }
    return json([library()]);
  });
  await act(async () => { root.render(<LibraryManager onError={vi.fn()} onNotify={vi.fn()}/>); });
  await act(async () => { await Promise.resolve(); });

  await openEditor();
  const box = [...host.querySelectorAll<HTMLInputElement>("input[type=checkbox]")]
    .find((input) => input.closest("label")?.textContent?.includes("Show on Home"))!;
  expect(box.checked, "libraries stay on Home unless explicitly excluded").toBe(true);
  await act(async () => { box.click(); await Promise.resolve(); });
  await clickIn(host, "Save changes");

  expect(patched).toEqual([{ showOnHome: false }]);
});

it("can keep a library's stars out of Favourites from the library dialog", async () => {
  const patched: Record<string, unknown>[] = [];
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if (init?.method === "PATCH") { patched.push(JSON.parse(String(init.body))); return json(library({ showInFavorites: false })); }
    return json([library()]);
  });
  await act(async () => { root.render(<LibraryManager onError={vi.fn()} onNotify={vi.fn()}/>); });
  await act(async () => { await Promise.resolve(); });

  await openEditor();
  const box = [...host.querySelectorAll<HTMLInputElement>("input[type=checkbox]")]
    .find((input) => input.closest("label")?.textContent?.includes("Show in Favourites"))!;
  expect(box.checked, "libraries stay in Favourites unless explicitly excluded").toBe(true);
  await act(async () => { box.click(); await Promise.resolve(); });
  await clickIn(host, "Save changes");

  expect(patched).toEqual([{ showInFavorites: false }]);
});

it("saves a renamed library and its settings in one request", async () => {
  const patched: Record<string, unknown>[] = [];
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if (init?.method === "PATCH") { patched.push(JSON.parse(String(init.body))); return json(library({ name: "Cinema", enabled: false, mosaic: false })); }
    return json([library()]);
  });
  await act(async () => { root.render(<LibraryManager onError={vi.fn()} onNotify={vi.fn()}/>); });
  await act(async () => { await Promise.resolve(); });

  await openEditor();
  await fillIn(host, "Name", "Cinema");
  const boxes = [...host.querySelectorAll<HTMLInputElement>("input[type=checkbox]")];
  await act(async () => { boxes.find((input) => input.closest("label")?.textContent?.includes("Enabled"))!.click(); });
  await act(async () => { boxes.find((input) => input.closest("label")?.textContent?.includes("Show a mosaic of covers"))!.click(); });
  await clickIn(host, "Save changes");

  expect(patched).toEqual([{ name: "Cinema", enabled: false, mosaic: false }]);
});

/** Re-rooting used to rewrite the record and move nothing, with nothing on screen saying so.
 *  The two intentions are now one choice, and the moving one is a queued job. */
it("re-rooting can take the content along, and says which it is doing", async () => {
  const calls: Array<{ url: string; body: unknown }> = [];
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if (init?.method === "POST" && String(url).endsWith("/reroot")) {
      calls.push({ url: String(url), body: JSON.parse(String(init.body)) });
      return json({ id: "job-1" }, 202);
    }
    if (init?.method === "PATCH") { calls.push({ url: String(url), body: JSON.parse(String(init.body)) }); return json(library()); }
    if (url === "/api/libraries") return json([library()]);
    if (url === "/api/libraries/grants") return json([granted]);
    if (String(url).startsWith("/api/libraries/browse")) {
      return json(browseAt(new URLSearchParams(String(url).split("?")[1]).get("path") ?? ""));
    }
    if (url === "/api/libraries/preview") return json({ root: "/downloads", type: "movie", titles: 2, identified: 0, files: 3, truncated: false });
    return json({});
  });
  await act(async () => { root.render(<LibraryManager onError={vi.fn()} onNotify={vi.fn()}/>); });
  await act(async () => { await Promise.resolve(); });

  await openEditor();
  await clickIn(host, "Change folder");
  await clickIn(picker(), "downloads");
  await clickIn(picker(), "Use this folder");
  expect(picker().textContent, "pointing is what it does unless asked otherwise").toContain("Point at this folder");

  const move = [...picker().querySelectorAll<HTMLInputElement>("input[type=radio]")][1];
  await act(async () => { move.click(); await Promise.resolve(); });
  expect(picker().textContent, "the button says which of the two it will do").toContain("Move the content here");

  await clickIn(picker(), "Move the content here");
  expect(calls).toEqual([{ url: "/api/libraries/lib_ab12cd34/reroot", body: { root: "/downloads", moveContent: true } }]);
});

/** The card used to scroll while the settings inside it scrolled too, so the save button and
 *  the close control fell off the bottom of a short window. One scroll region, with the head
 *  and the action outside it. */
it("the library dialog keeps the head and the save action outside the one scroller", async () => {
  fetchMock.mockResolvedValue(json([library()]));
  await act(async () => { root.render(<LibraryManager onError={vi.fn()} onNotify={vi.fn()}/>); });
  await act(async () => { await Promise.resolve(); });

  await openEditor();
  const card = host.querySelector(".library-edit-card")!;
  const body = card.querySelector(".dialog-body")!;
  expect(card.classList.contains("dialog-split")).toBe(true);
  expect(body.querySelector(".identify-head"), "the head is pinned outside the scroller").toBeNull();
  const save = [...host.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Save changes")!;
  expect(save.closest(".dialog-foot"), "the action is pinned outside the scroller").toBeTruthy();
  expect(save.closest(".dialog-body")).toBeNull();
});

/** Nothing here commits, so the list is the whole body: the head is the only thing the card
 *  pins, and Escape is not the only way out of a phone-sized window. */
it("the manager dialog scrolls its list, not the card", async () => {
  fetchMock.mockResolvedValue(json([library(), library({ id: "lib_22222222", name: "Series", order: 1 })]));
  await act(async () => {
    root.render(<LibraryManagerDialog onClose={vi.fn()} onError={vi.fn()} onNotify={vi.fn()}/>);
  });
  await act(async () => { await Promise.resolve(); });

  const card = host.querySelector(".library-manager-card")!;
  const body = card.querySelector(".dialog-body")!;
  expect(card.classList.contains("dialog-split")).toBe(true);
  expect(body.querySelectorAll(".library-admin-row")).toHaveLength(2);
  expect(body.querySelector(".library-manager-actions")).toBeTruthy();
  expect(card.querySelector(".identify-head")?.closest(".dialog-body")).toBeNull();
  expect(card.querySelector(".dialog-foot")).toBeNull();
});

it("in a browser there is no system folder dialog to offer", async () => {
  await openPicker([], false);
  expect(picker().textContent).not.toContain("Choose a folder on this computer");
});

it("in the desktop app a folder chosen in the system dialog is granted and becomes the library", async () => {
  vi.stubGlobal("stremioDesktop", { version: 1, pickFolder: async () => "/Users/me/Movies" });
  const posted: Record<string, unknown>[] = [];
  await openPicker(posted, false);

  await clickIn(picker(), "Choose a folder on this computer…");
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });

  const grants = fetchMock.mock.calls.filter(([url, init]) => url === "/api/libraries/grants" && (init as RequestInit | undefined)?.method === "POST");
  expect(grants.map(([, init]) => JSON.parse(String((init as RequestInit).body)))).toEqual([{ path: "/Users/me/Movies" }]);
  expect(host.textContent).toContain("/Users/me/Movies");

  await fillIn(picker(), "Name", "Movies");
  await clickIn(picker(), "Add library");
  expect(posted).toEqual([{ name: "Movies", type: "mixed", root: "/Users/me/Movies", autoScanMetadata: true }]);
});

it("cancelling the system dialog grants nothing", async () => {
  vi.stubGlobal("stremioDesktop", { version: 1, pickFolder: async () => null });
  await openPicker([], false);
  await clickIn(picker(), "Choose a folder on this computer…");
  expect(fetchMock.mock.calls.some(([url, init]) => url === "/api/libraries/grants" && (init as RequestInit | undefined)?.method === "POST")).toBe(false);
});

/** The row the Settings panel and the library tools dialog both draw: one Edit action in the
 *  footer, and an editor that wears the same card as the remote one. */
it("draws a local row as one Edit action in the shared footer", async () => {
  fetchMock.mockResolvedValue(json([library()]));
  await act(async () => { root.render(<LibraryManager onError={vi.fn()} onNotify={vi.fn()}/>); });
  await act(async () => { await Promise.resolve(); });

  const row = host.querySelector(".library-manager > .library-admin-row")!;
  const footer = row.querySelector(".library-admin-footer")!;
  expect([...footer.querySelectorAll("button")].map((button) => button.textContent?.trim())).toEqual(["Edit library"]);

  await openEditor();
  expect(host.querySelector(".library-edit-card")).not.toBeNull();
});

const mixed = (over: Partial<LibraryView> = {}) => library({
  id: "lib_mix", name: "Downloads", type: "mixed", root: "/downloads",
  defaultMovie: false, defaultSeries: false, ...over,
});

const splitPlan = (over: Partial<SplitPlan> = {}): SplitPlan => ({
  library: { id: "lib_mix", name: "Downloads", root: "/downloads", type: "mixed" },
  counts: { movies: 4, series: 3, unknown: 0 },
  children: [],
  folders: [],
  items: [],
  taken: [],
  ...over,
});

const footerButtons = (name: string) => {
  const row = [...host.querySelectorAll(".library-admin-row")].find((article) =>
    article.querySelector(".library-admin-title strong")?.textContent === name);
  return [...(row?.querySelectorAll(".library-admin-footer button") ?? [])].map((button) => button.textContent?.trim());
};

const renderManager = async (rows: LibraryView[], plan: SplitPlan | null = splitPlan(), restricted = false) => {
  act(() => root.unmount());
  root = createRoot(host);
  fetchMock.mockImplementation(async (url: string) => {
    if (String(url).includes("/split-plan")) return json(plan ?? {});
    return json(rows);
  });
  fetchMock.mockClear();
  await act(async () => { root.render(<LibraryManager restricted={restricted} onError={vi.fn()} onNotify={vi.fn()}/>); });
  await act(async () => { await Promise.resolve(); });
  await act(async () => { await Promise.resolve(); });
};

it("shows Split on a mixed writable library and hides it otherwise", async () => {
  await renderManager([
    mixed({ id: "lib_ok", name: "Mix" }),
    library({ id: "lib_movie", name: "Films" }),
    mixed({ id: "lib_off", name: "Off", enabled: false }),
    mixed({ id: "lib_ro", name: "RO", readOnly: true }),
  ]);
  expect(footerButtons("Mix")).toEqual(["Edit library", t("split.action")]);
  expect(footerButtons("Films")).toEqual(["Edit library"]);
  expect(footerButtons("Off")).toEqual(["Edit library"]);
  expect(footerButtons("RO")).toEqual(["Edit library"]);

  await renderManager([mixed()], splitPlan(), true);
  expect(host.querySelector(".library-admin-footer")).toBeNull();
  expect(host.textContent).not.toContain(t("split.action"));
});

it("shows the split offer when the plan has films and series, and hides it otherwise", async () => {
  await renderManager([mixed()], splitPlan({ counts: { movies: 4, series: 3, unknown: 0 } }));
  expect(host.textContent).toContain(t("split.offerTitle"));
  expect(host.querySelector(".library-split-offer")?.textContent).toContain("Downloads");

  await renderManager([mixed()], splitPlan({ counts: { movies: 4, series: 0, unknown: 0 } }));
  expect(host.textContent).not.toContain(t("split.offerTitle"));

  await renderManager([
    mixed({ id: "lib_mix", name: "Downloads", root: "/downloads" }),
    library({ id: "lib_in", name: "Films", root: "/downloads/Films" }),
  ]);
  expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/split-plan"))).toBe(false);
  expect(host.textContent).not.toContain(t("split.offerTitle"));
});

it("remembers dismissing the split offer in localStorage and after a re-render", async () => {
  await renderManager([mixed()]);
  expect(host.textContent).toContain(t("split.offerTitle"));
  await clickIn(host, t("split.dismiss"));
  expect(host.textContent).not.toContain(t("split.offerTitle"));
  expect(JSON.parse(localStorage.getItem("library-split-dismissed")!)).toEqual(["lib_mix"]);

  await renderManager([mixed()]);
  expect(host.textContent).not.toContain(t("split.offerTitle"));
  expect(JSON.parse(localStorage.getItem("library-split-dismissed")!)).toEqual(["lib_mix"]);
});

it("still renders when localStorage throws on getItem and setItem", async () => {
  const getItem = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("denied"); });
  const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("denied"); });
  try {
    await renderManager([mixed()]);
    expect(host.querySelector(".library-manager")).toBeTruthy();
    expect(host.textContent).toContain("Downloads");
  } finally {
    getItem.mockRestore();
    setItem.mockRestore();
  }
});

it("moves on to the next mixed library when the first holds one kind or was dismissed", async () => {
  act(() => root.unmount());
  root = createRoot(host);
  const rows = [mixed({ id: "lib_first", name: "Archive", root: "/archive" }), mixed({ id: "lib_second", name: "Downloads", root: "/downloads" })];
  fetchMock.mockImplementation(async (url: string) => {
    if (String(url).includes("lib_first/split-plan")) return json(splitPlan({ counts: { movies: 5, series: 0, unknown: 0 } }));
    if (String(url).includes("lib_second/split-plan")) return json(splitPlan({ counts: { movies: 2, series: 2, unknown: 0 } }));
    return json(rows);
  });
  await act(async () => { root.render(<LibraryManager onError={vi.fn()} onNotify={vi.fn()}/>); });
  for (let i = 0; i < 6; i++) await act(async () => { await Promise.resolve(); });
  expect(host.querySelector(".library-split-offer")?.textContent).toContain("Downloads");

  localStorage.setItem("library-split-dismissed", JSON.stringify(["lib_first"]));
  act(() => root.unmount());
  root = createRoot(host);
  fetchMock.mockImplementation(async (url: string) => {
    if (String(url).includes("/split-plan")) return json(splitPlan({ counts: { movies: 2, series: 2, unknown: 0 } }));
    return json(rows);
  });
  fetchMock.mockClear();
  await act(async () => { root.render(<LibraryManager onError={vi.fn()} onNotify={vi.fn()}/>); });
  for (let i = 0; i < 6; i++) await act(async () => { await Promise.resolve(); });
  expect(host.querySelector(".library-split-offer")?.textContent).toContain("Downloads");
  expect(fetchMock.mock.calls.some(([url]) => String(url).includes("lib_first/split-plan"))).toBe(false);
  localStorage.removeItem("library-split-dismissed");
});

it("a read-only library cannot be switched on as a download default, but a stale default can be cleared", async () => {
  const defaults = () => [...host.querySelectorAll<HTMLInputElement>("input[type=checkbox]")]
    .filter((input) => /Default for (movies|series)/.test(input.closest("label")?.textContent ?? ""));

  const show = async (row: LibraryView) => {
    fetchMock.mockResolvedValue(json([row]));
    await act(async () => { root.render(<LibraryManager onError={vi.fn()} onNotify={vi.fn()}/>); });
    await act(async () => { await Promise.resolve(); });
    await openEditor();
  };
  await show(library({ type: "mixed", readOnly: true, defaultMovie: false, defaultSeries: false }));
  expect(defaults().map((input) => input.disabled)).toEqual([true, true]);
  expect(host.textContent).toContain("Downloads are never saved to a read-only library, so it cannot be a default.");
  act(() => root.unmount());
  root = createRoot(host);

  await show(library({ type: "mixed", readOnly: true, defaultMovie: true, defaultSeries: false }));
  expect(defaults().map((input) => input.disabled)).toEqual([false, true]);
});

it("Escape closes the folder picker alone, and only then the dialog under it", async () => {
  await openPicker([], false);
  const onClose = vi.fn();
  await act(async () => { root.render(<LibraryManagerDialog onClose={onClose} onError={vi.fn()} onNotify={vi.fn()}/>); });
  await act(async () => { await Promise.resolve(); });
  await clickIn(host, "Add library");
  const escape = () => act(async () => { document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });

  await escape();
  expect(picker()).toBeNull();
  expect(onClose).not.toHaveBeenCalled();

  await escape();
  expect(onClose).toHaveBeenCalledTimes(1);
});
