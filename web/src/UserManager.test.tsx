import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { UserManager } from "./UserManager";
import type { AccountRole, Addon, AdminRemoteLibrary, LibraryView, Session, SignInLock, UserAccount } from "./types";
import { localeTag, setLocale } from "./i18n";
import { en } from "./i18n/en";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const admin: Session = { username: "ada", role: "admin" };
const ordinary: Session = { username: "bob", role: "user" };

const account = (over: Partial<UserAccount> = {}): UserAccount => ({
  id: "usr_00000001", username: "ada", role: "admin", disabled: false, mustChangePassword: false,
  createdAt: "2026-01-01T00:00:00.000Z", permissions: { downloadToLibrary: true, downloadToDevice: true },
  unlock: "password", hasPin: false, sessionDays: 30, libraries: 0, addons: 0, roleId: "downloader", libraryRoles: [], ...over,
});
const role = (id: string, rights: Array<keyof AccountRole["rights"]>, over: Partial<AccountRole> = {}): AccountRole => ({
  id, builtIn: true, accounts: [], libraries: [],
  rights: { downloadToLibrary: rights.includes("downloadToLibrary"), downloadToDevice: rights.includes("downloadToDevice"),
    editMetadata: rights.includes("editMetadata"), manageFiles: rights.includes("manageFiles") }, ...over,
});
const builtInRoles = (): AccountRole[] => [
  role("viewer", ["downloadToDevice"]), role("downloader", ["downloadToLibrary", "downloadToDevice"]),
  role("watch-only", []), role("library-downloads", ["downloadToLibrary"]),
  role("library-manager", ["downloadToLibrary", "downloadToDevice", "editMetadata", "manageFiles"]),
];
const library = (over: Partial<LibraryView> = {}): LibraryView => ({
  id: "lib_ab12cd34", name: "Films", type: "movie", root: "/downloads/Films",
  enabled: true, order: 0, addedAt: "2026-09-01T00:00:00.000Z", writeArtwork: true, autoScanMetadata: true,
  unreachable: false, readOnly: false, writable: true, defaultMovie: true, defaultSeries: false,
  titles: 12, files: 27, bytes: 48_500_000_000, visibleTo: [], ...over,
});
const addon = (over: Partial<Addon> = {}): Addon => ({
  key: "alpha", role: "source", enabled: true, globalSearch: false,
  manifest: { id: "org.alpha", name: "Alpha", version: "1.0.0" }, allowedUsers: [], ...over,
});
const remoteLibrary = (over: Partial<AdminRemoteLibrary> = {}): AdminRemoteLibrary => ({
  id: "rlib_a", connectionId: "mconn_1", remoteId: "lib1", name: "Remote clips", type: "movie",
  enabled: true, order: 0, showOnHome: true, showInContinueWatching: true, allowedUsers: [], provider: "jellyfin", ...over,
});

let fetchMock: ReturnType<typeof vi.fn>;
let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  setLocale("en");
  onAccountsChanged.mockClear();
  fetchMock = vi.fn();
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

/** `onWrite` answers a non-GET call: a Response says what the server said, anything else is
 *  answered as a 200, and `undefined` as an empty object. */
const flush = async () => { await act(async () => { await new Promise((done) => setTimeout(done, 0)); }); };
const onAccountsChanged = vi.fn();
const mount = async ({ session, users, libraries = [], remoteLibraries = [], addons = [], roles = builtInRoles(), lists = [], locks = [], failLocks = false, failRemote = false, restricted = false, tvAddonActive = false, onWrite, onAddonsChanged, onSignInHere, onNotify = vi.fn(), onError = vi.fn() }:
  { session: Session; users: UserAccount[]; libraries?: LibraryView[]; remoteLibraries?: AdminRemoteLibrary[]; addons?: Addon[]; roles?: AccountRole[];
    lists?: Array<{ id: string; name: string; own?: boolean }>; locks?: SignInLock[]; failLocks?: boolean; failRemote?: boolean; restricted?: boolean; tvAddonActive?: boolean;
    onWrite?: (url: string, body: Record<string, unknown>) => unknown; onAddonsChanged?: () => void; onSignInHere?: (username: string) => void; onNotify?: (message: string) => void;
    onError?: (error: unknown) => void }) => {
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if ((init?.method ?? "GET") !== "GET") {
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
      const answered = onWrite?.(String(url), body);
      if (answered instanceof Response) return answered;
      return answered === undefined ? json({}) : json(answered);
    }
    if (url === "/api/users") return json(users);
    if (url === "/api/lists") return json({ lists, available: true });
    if (url === "/api/media-servers") return json({ connections: remoteLibraries.map((row) => ({ id: row.connectionId, name: row.connectionId })), keyConfigured: true });
    if (url === "/api/libraries") return json(libraries);
    if (url === "/api/addons") return json(addons);
    if (url === "/api/roles") return json(roles);
    if (url.startsWith("/api/tv-addon/installation")) return json({ active: tvAddonActive });
    if (url === "/api/security/locks") return failLocks ? json({ error: "down", messageKey: "err.signInUnavailable" }, 503) : json({ available: true, locks });
    if (url === "/api/media-servers/libraries") {
      if (failRemote) return json({ error: "The media servers could not be read.", messageKey: "err.mediaServerUnavailable" }, 502);
      return json({ libraries: remoteLibraries });
    }
    return json({});
  });
  await act(async () => { root.render(<UserManager session={session} restricted={restricted} onAccountsChanged={onAccountsChanged} onAddonsChanged={onAddonsChanged} onSignInHere={onSignInHere} onError={onError} onNotify={onNotify}/>); });
  await flush();
};

const clickText = async (text: string) => {
  const button = [...host.querySelectorAll("button")].find((candidate) => candidate.textContent?.trim() === text);
  expect(button, `"${text}" is on screen`).toBeTruthy();
  await act(async () => { button!.click(); await Promise.resolve(); });
};
/** The dialog is a pane at a time now, so a test that reaches for a grant or a download
 *  switch has to open the pane holding it first. */
const openPane = async (name: string) => {
  const tab = [...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
    .find((candidate) => candidate.textContent?.trim().startsWith(name));
  expect(tab, `the "${name}" pane is on screen`).toBeTruthy();
  await act(async () => { tab!.click(); await Promise.resolve(); });
};
const clickLabel = async (label: string) => {
  const button = host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  expect(button, `"${label}" is on screen`).toBeTruthy();
  await act(async () => { button!.click(); await Promise.resolve(); });
};
const clickBox = async (label: string) => {
  const box = host.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`);
  expect(box, `"${label}" is on screen`).toBeTruthy();
  await act(async () => { box!.click(); await Promise.resolve(); });
};
const fill = async (label: string, value: string) => {
  const input = host.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`);
  expect(input, `"${label}" is on screen`).toBeTruthy();
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  await act(async () => { setter.call(input, value); input!.dispatchEvent(new Event("input", { bubbles: true })); });
};

const editAccount = async (username: string) => {
  const row = [...host.querySelectorAll<HTMLElement>(".user-admin-row")]
    .find((candidate) => candidate.querySelector("strong")?.textContent === username);
  expect(row, `the "${username}" row is on screen`).toBeTruthy();
  const edit = [...row!.querySelectorAll<HTMLButtonElement>("button")]
    .find((candidate) => candidate.textContent?.trim() === "Edit");
  expect(edit, `"${username}" has an edit action`).toBeTruthy();
  await act(async () => { edit!.click(); await Promise.resolve(); });
  await flush();
};

it("shows the accounts to an administrator and nothing at all to an ordinary user", async () => {
  await mount({ session: admin, users: [account()] });
  expect(host.querySelectorAll(".user-admin-row")).toHaveLength(1);
  expect(host.textContent).toContain("ada");

  await mount({ session: ordinary, users: [account()] });
  expect(host.textContent, "an ordinary user is not told that accounts exist").toBe("");
});

it("offers the current administrator their own devices in the user list too", async () => {
  await mount({
    session: admin,
    users: [account({ deviceCount: 2 })],
  });
  const row = host.querySelector<HTMLElement>(".user-admin-row")!;
  const devices = [...row.querySelectorAll<HTMLButtonElement>("button")]
    .find((candidate) => candidate.textContent?.trim() === "Devices (2)");
  expect(devices, "the administrator's own card has a device button").toBeTruthy();
  expect(document.activeElement).not.toBe(devices);

  await act(async () => { devices!.click(); });
  await flush();
  expect(host.querySelector('[role="dialog"]')?.getAttribute("aria-label")).toBe("Signed-in devices");
  await clickLabel("Close");
  expect(document.activeElement).toBe(devices);
});

it("says when an account was last active, not only when it last signed in", async () => {
  const signIn = "2026-12-19T18:15:00.000Z";
  const played = "2026-12-20T12:50:00.000Z";
  const text = (at: string) => `Last seen ${new Date(at).toLocaleString(localeTag(), { dateStyle: "medium", timeStyle: "short" })}`;
  await mount({ session: admin, users: [
    account({ lastSeenAt: signIn, lastActiveAt: played }),
    account({ id: "usr_00000002", username: "bob", role: "user", lastSeenAt: signIn }),
  ] });
  const seen = [...host.querySelectorAll(".user-admin-seen")].map((element) => element.textContent);
  expect(seen).toEqual([text(played), text(signIn)]);
});

it("badges a locked account, unlocks it after confirmation, and leaves an unlocked account bare", async () => {
  const bob = account({ id: "usr_00000002", username: "bob", role: "user" });
  const carol = account({ id: "usr_00000003", username: "carol", role: "user" });
  const until = Date.parse("2027-01-02T03:04:00Z");
  const confirmMock = vi.fn(() => true);
  const onNotify = vi.fn();
  const writes: string[] = [];
  vi.stubGlobal("confirm", confirmMock);
  await mount({
    session: admin,
    users: [bob, carol],
    locks: [{ userId: bob.id, username: bob.username, until }],
    onNotify,
    onWrite: (url) => {
      writes.push(url);
      return new Response(null, { status: 204 });
    },
  });

  const bobRow = [...host.querySelectorAll<HTMLElement>(".user-admin-row")]
    .find((row) => row.textContent?.includes("bob"))!;
  const carolRow = [...host.querySelectorAll<HTMLElement>(".user-admin-row")]
    .find((row) => row.textContent?.includes("carol"))!;
  const badge = bobRow.querySelector(".user-admin-state .library-badge.warn");
  expect(badge?.textContent).toBe("Sign-in locked");
  expect(badge?.getAttribute("title")).toContain("Sign-in is locked until");
  expect(carolRow.textContent).not.toContain("Sign-in locked");
  expect(carolRow.textContent).not.toContain("Unlock sign-in");

  await clickText("Unlock sign-in");
  await flush();
  expect(confirmMock).toHaveBeenCalledWith("Unlock sign-in for bob?");
  expect(writes).toEqual([`/api/security/locks/${bob.id}`]);
  expect(onNotify).toHaveBeenCalledWith("Sign-in unlocked.");
});

it("the only enabled administrator cannot lose the role, be switched off or be deleted", async () => {
  await mount({ session: admin, users: [account()] });
  await clickText("Edit");

  expect(host.querySelector<HTMLSelectElement>('select[aria-label="Role"]')?.disabled).toBe(true);
  expect(host.querySelector<HTMLInputElement>('input[aria-label="Enabled"]')?.disabled).toBe(true);
  const remove = [...host.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Delete account");
  expect(remove?.disabled).toBe(true);
  expect(host.textContent).toContain("This is the only enabled administrator");
});

it("another enabled administrator unlocks the role, the switch and the delete button", async () => {
  await mount({ session: admin, users: [account({ id: "usr_00000002", username: "bob" }), account()] });
  await clickText("Edit");

  expect(host.querySelector<HTMLSelectElement>('select[aria-label="Role"]')?.disabled).toBe(false);
  expect(host.querySelector<HTMLInputElement>('input[aria-label="Enabled"]')?.disabled).toBe(false);
  const remove = [...host.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Delete account");
  expect(remove?.disabled).toBe(false);
});

it("an administrator's row says they see everything instead of counting libraries", async () => {
  await mount({ session: admin, users: [account(), account({ id: "usr_00000002", username: "bob", role: "user", libraries: 2, addons: 3 })] });

  const rows = host.querySelectorAll(".user-admin-row");
  expect(rows[0].textContent).toContain("Sees every library and addon by role.");
  expect(rows[0].textContent, "a count of grants would read as though the role gave none").not.toContain("0 libraries");
  expect(rows[1].textContent).toContain("2 libraries · 3 addons");
});

it("shows and patches each account's remote quality", async () => {
  const bob = account({ id: "usr_00000002", username: "bob", role: "user", remoteQuality: "none" });
  const patched: Array<{ url: string; body: Record<string, unknown> }> = [];
  await mount({
    session: admin,
    users: [account(), bob],
    onWrite: (url, body) => {
      patched.push({ url, body });
      const next = { ...bob };
      if (body.remoteQuality === null) delete next.remoteQuality;
      else next.remoteQuality = body.remoteQuality as UserAccount["remoteQuality"];
      return next;
    },
  });
  await editAccount("bob");
  const select = host.querySelector<HTMLSelectElement>(`select[aria-label="${en["settings.remoteQuality"]}"]`)!;
  expect(select.value).toBe("none");
  expect([...select.options].map((option) => option.textContent)).toEqual([
    en["settings.remoteQualityInherit"],
    en["settings.remoteQualityNone"],
    "1080p", "720p", "480p",
  ]);

  await act(async () => {
    select.value = "480";
    select.dispatchEvent(new Event("change", { bubbles: true }));
    await Promise.resolve();
  });
  await flush();
  expect(patched).toEqual([{ url: "/api/users/usr_00000002", body: { remoteQuality: 480 } }]);
  expect(select.value).toBe("480");

  await act(async () => {
    select.value = "inherit";
    select.dispatchEvent(new Event("change", { bubbles: true }));
    await Promise.resolve();
  });
  await flush();
  expect(patched[1]).toEqual({ url: "/api/users/usr_00000002", body: { remoteQuality: null } });
  expect(select.value).toBe("inherit");
});

it.each([
  ["automatic subtitle timing", "subtitleAutoSync", "settings.subtitleAutoSync"],
  ["styled subtitles", "styledSubtitles", "settings.styledSubtitles"],
] as const)("shows and patches %s for an account", async (_name, setting, label) => {
  const bob = account({ id: "usr_00000002", username: "bob", role: "user" });
  const patched: Array<{ url: string; body: Record<string, unknown> }> = [];
  await mount({
    session: admin,
    users: [account(), bob],
    onWrite: (url, body) => {
      patched.push({ url, body });
      return { ...bob, [setting]: body[setting] };
    },
  });
  await editAccount("bob");
  const toggle = host.querySelector<HTMLInputElement>(`input[aria-label="${en[label]}"]`)!;
  expect(toggle.checked).toBe(false);
  expect(host.textContent).toContain(en[`${label}Hint`]);

  await clickBox(en[label]);
  expect(patched).toEqual([{ url: "/api/users/usr_00000002", body: { [setting]: true } }]);
  expect(toggle.checked).toBe(true);
});

it("a demoted account gets its grant panes back with the ticks it had", async () => {
  const bob = account({ id: "usr_00000002", username: "bob", role: "admin" });
  await mount({
    session: admin, users: [bob, account()],
    libraries: [library({ visibleTo: ["usr_00000002"] })],
    addons: [addon({ allowedUsers: ["usr_00000002"] })],
    onWrite: () => account({ id: "usr_00000002", username: "bob", role: "user", libraries: 1, addons: 1 }),
  });
  await clickText("Edit");
  expect(host.textContent, "an administrator has no grant panes").toContain("Sees every library and addon by role.");

  const role = host.querySelector<HTMLSelectElement>('select[aria-label="Role"]')!;
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!;
  await act(async () => { setter.call(role, "viewer"); role.dispatchEvent(new Event("change", { bubbles: true })); });

  // The grants were never swept, so the panes come back reading what they read before the
  // promotion: the administrator has nothing to rebuild by hand.
  await openPane("Libraries");
  expect(host.querySelector<HTMLInputElement>('input[aria-label="Films is visible to this account"]')?.checked).toBe(true);
  await openPane("Addons");
  expect(host.querySelector<HTMLInputElement>('input[aria-label="Alpha is available to this account"]')?.checked).toBe(true);
});

it("names the dialog after what it does: adding a new account or editing one", async () => {
  await mount({ session: admin, users: [account()] });
  const add = [...host.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.trim() === "Add account");
  expect(add, "the add action is on screen").toBeTruthy();
  await act(async () => { add!.click(); await Promise.resolve(); });
  await flush();
  expect(host.querySelector('[role="dialog"]')?.getAttribute("aria-label")).toBe("Add account");
  await clickLabel("Close");
  await editAccount(account().username);
  expect(host.querySelector('[role="dialog"]')?.getAttribute("aria-label")).toBe("Edit account");
});

it("shows a managed child's TV link only for an enabled child account", async () => {
  const child = account({ id: "usr_child", username: "kid", role: "user", child: true, disabled: false });
  const adult = account({ id: "usr_adult", username: "adult", role: "user", child: false, disabled: false });
  const disabledChild = account({ id: "usr_off", username: "off", role: "user", child: true, disabled: true });
  await mount({ session: admin, users: [child, adult, disabledChild, account()] });

  await editAccount("kid");
  expect(host.querySelector(".user-edit-section.tv-addon-child")).not.toBeNull();
  expect(host.textContent).toContain("TV add-on link");
  await clickLabel("Close");

  await editAccount("adult");
  expect(host.querySelector(".user-edit-section.tv-addon-child")).toBeNull();
  await clickLabel("Close");

  await editAccount("off");
  expect(host.querySelector(".user-edit-section.tv-addon-child")).toBeNull();
});

it("keeps the user editor open when Escape closes the child's reveal dialog", async () => {
  const child = account({ id: "usr_child", username: "kid", role: "user", child: true, disabled: false });
  await mount({ session: admin, users: [child, account()], tvAddonActive: true });
  await editAccount("kid");
  await vi.waitFor(() => expect(host.textContent).toContain("Link active for kid"));
  await clickText("Show link");
  expect(host.querySelectorAll('[role="dialog"]')).toHaveLength(2);

  await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
  expect(host.querySelector(".user-edit-card")).not.toBeNull();
  expect(host.querySelectorAll('[role="dialog"]')).toHaveLength(1);
});

it("a library tick writes the whole grant list back to the library", async () => {
  const patched: Array<{ url: string; body: Record<string, unknown> }> = [];
  await mount({
    session: admin, users: [account({ id: "usr_00000002", username: "bob", role: "user" }), account()],
    libraries: [library({ visibleTo: ["usr_00000009"] })],
    onWrite: (url, body) => {
      patched.push({ url, body });
      return library({ visibleTo: body.visibleTo as string[] });
    },
  });
  await clickText("Edit");
  await openPane("Libraries");

  expect(host.querySelector<HTMLInputElement>('input[aria-label="Films is visible to this account"]')?.checked).toBe(false);
  await clickBox("Films is visible to this account");
  expect(patched).toEqual([{ url: "/api/libraries/lib_ab12cd34", body: { visibleTo: ["usr_00000009", "usr_00000002"] } }]);

  await clickBox("Films is visible to this account");
  expect(patched[1]).toEqual({ url: "/api/libraries/lib_ab12cd34", body: { visibleTo: ["usr_00000009"] } });
});

it("a disabled addon is still granted, and the tick writes the whole list back", async () => {
  const patched: Array<{ url: string; body: Record<string, unknown> }> = [];
  const rows = [addon({ enabled: false, allowedUsers: [] })];
  await mount({
    session: admin, users: [account({ id: "usr_00000002", username: "bob", role: "user", addons: 0 })],
    addons: rows,
    onWrite: (url, body) => { patched.push({ url, body }); return addon({ allowedUsers: body.allowedUsers as string[] }); },
  });
  await clickText("Edit");
  await openPane("Addons");

  expect(host.textContent, "a switched-off addon still says so").toContain("off");
  await clickBox("Alpha is available to this account");
  expect(patched).toEqual([{ url: "/api/addons/alpha", body: { allowedUsers: ["usr_00000002"] } }]);
});

/** A tick writes to the resource the dialog is not about, so a refusal must not leave the
 *  checkbox looking saved. */
it("a refused grant leaves the checkbox as it was and reports why", async () => {
  const onError = vi.fn();
  await mount({
    session: admin, users: [account({ id: "usr_00000002", username: "bob", role: "user" }), account()],
    libraries: [library({ visibleTo: [] })],
    onError,
    onWrite: () => json({ error: "An administrator already sees every library.", messageKey: "err.adminAlwaysSees" }, 409),
  });
  await clickText("Edit");
  await openPane("Libraries");
  await clickBox("Films is visible to this account");

  expect(onError).toHaveBeenCalledTimes(1);
  expect((onError.mock.calls[0][0] as { status: number }).status).toBe(409);
  expect(host.querySelector<HTMLInputElement>('input[aria-label="Films is visible to this account"]')?.checked).toBe(false);
});

it("takes a deleted account off the list even when the list cannot be read again", async () => {
  vi.stubGlobal("confirm", () => true);
  const onNotify = vi.fn();
  const onError = vi.fn();
  await mount({
    session: admin,
    users: [account({ id: "usr_00000002", username: "bob", role: "user" }), account()],
    onNotify, onError,
  });
  const answering = fetchMock.getMockImplementation() as (url: string, init?: RequestInit) => Promise<Response>;
  let deleted = false;
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if (init?.method === "DELETE") { deleted = true; return new Response(null, { status: 204 }); }
    return deleted ? json({ error: "offline" }, 502) : answering(url, init);
  });
  await clickText("Edit");
  await clickText("Delete account");
  await flush();
  expect(onNotify).toHaveBeenCalledTimes(1);
  expect(onError).toHaveBeenCalled();
  expect(host.textContent).not.toContain("bob");
});

it("the delete confirmation names all three outcomes", async () => {
  const confirmMock = vi.fn((_message?: string) => false);
  vi.stubGlobal("confirm", confirmMock);
  const deleted: string[] = [];
  await mount({
    session: admin,
    users: [account({ id: "usr_00000002", username: "bob", role: "user" }), account()],
    onWrite: (url) => { deleted.push(url); return {}; },
  });
  await clickText("Edit");
  await clickText("Delete account");

  expect(confirmMock).toHaveBeenCalledTimes(1);
  const said = String(confirmMock.mock.calls[0][0]);
  expect(said).toContain("watch history");
  expect(said).toContain("unfinished downloads are cancelled");
  expect(said).toContain("stay in the library");
  expect(deleted, "a cancelled confirmation deletes nothing").toEqual([]);

  confirmMock.mockReturnValue(true);
  await clickText("Delete account");
  expect(deleted).toEqual(["/api/users/usr_00000002"]);
});

const choose = async (label: string, value: string) => {
  const select = host.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`)!;
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!;
  await act(async () => { setter.call(select, value); select.dispatchEvent(new Event("change", { bubbles: true })); });
  await flush();
};
const options = (label: string) => [...host.querySelectorAll<HTMLOptionElement>(`select[aria-label="${label}"] option`)].map((option) => option.textContent);

it("offers the roles, the old ones only to an account that holds one, and says what the role allows", async () => {
  const custom = role("role_0000000a", ["downloadToDevice", "editMetadata"], { name: "Librarian" });
  delete custom.builtIn;
  await mount({ session: admin, roles: [...builtInRoles(), custom], users: [
    account({ id: "usr_00000002", username: "bob", role: "user", roleId: "viewer" }),
    account({ id: "usr_00000003", username: "carl", role: "user", roleId: "watch-only" }), account(),
  ] });
  await editAccount("bob");
  expect(options("Role")).toEqual(["Viewer", "Downloader", "Library manager", "Librarian", "Administrator"]);
  const dialog = () => host.querySelector('[role="dialog"]')!;
  expect(dialog().textContent).toContain("Save to this device");
  expect(dialog().textContent).not.toContain("Download to the library");
  await clickLabel("Close");
  await editAccount("carl");
  expect(options("Role")).toEqual(["Viewer", "Downloader", "Watching only", "Library manager", "Librarian", "Administrator"]);
  expect(dialog().textContent).toContain("Only plays what it can see");
});

it("a picked role is sent by its id, and the administrator switch goes with it", async () => {
  const sent: Array<Record<string, unknown>> = [];
  let bob = account({ id: "usr_00000002", username: "bob", role: "user", roleId: "viewer" });
  await mount({ session: admin, users: [bob, account()], onWrite: (_url, body) => { sent.push(body); bob = { ...bob, ...body }; return bob; } });
  await editAccount("bob");
  await choose("Role", "library-manager");
  await choose("Role", "admin");
  await choose("Role", "downloader");
  expect(sent).toEqual([{ role: "user", roleId: "library-manager" }, { role: "admin" }, { role: "user", roleId: "downloader" }]);
});

it("a library the account sees can give it another role, and unticking the library drops it", async () => {
  const sent: Array<{ url: string; body: Record<string, unknown> }> = [];
  await mount({ session: admin, users: [account({ id: "usr_00000002", username: "bob", role: "user", roleId: "viewer" }), account()],
    libraries: [library({ visibleTo: ["usr_00000002"] }), library({ id: "lib_00000002", name: "Shows" })],
    onWrite: (url, body) => { sent.push({ url, body }); return url.includes("/roles/") ? { libraryId: "lib_ab12cd34", userId: "usr_00000002", roleId: body.roleId } : library({ visibleTo: [] }); } });
  await editAccount("bob");
  await openPane("Libraries");
  expect(options("Role in Films")).toEqual(["Same as the account", "Viewer", "Library manager"]);
  expect(options("Role in Shows"), "nothing to decide about a library the account does not see").toEqual([]);
  await choose("Role in Films", "library-manager");
  expect(sent.at(-1)).toEqual({ url: "/api/libraries/lib_ab12cd34/roles/usr_00000002", body: { roleId: "library-manager" } });
  expect(host.querySelector<HTMLSelectElement>('select[aria-label="Role in Films"]')!.value).toBe("library-manager");
  await choose("Role in Films", "");
  expect(sent.at(-1)!.body).toEqual({ roleId: null });
  await clickBox("Films is visible to this account");
  await flush();
  expect(host.querySelector('select[aria-label="Role in Films"]')).toBeNull();
});

it("a library of a media server can give another role too", async () => {
  const sent: Array<{ url: string; body: Record<string, unknown> }> = [];
  await mount({ session: admin, users: [account({ id: "usr_00000002", username: "bob", role: "user", roleId: "viewer" }), account()],
    remoteLibraries: [remoteLibrary({ allowedUsers: ["usr_00000002"] }), remoteLibrary({ id: "rlib_b", name: "Hidden", allowedUsers: [] })],
    onWrite: (url, body) => { sent.push({ url, body }); return url.includes("/roles/") ? { libraryId: "rlib_a", userId: "usr_00000002", roleId: body.roleId } : remoteLibrary({ allowedUsers: [] }); } });
  await editAccount("bob");
  await openPane("Libraries");
  expect(options("Role in Remote clips")).toEqual(["Same as the account", "Viewer", "Library manager"]);
  expect(options("Role in Hidden")).toEqual([]);
  await choose("Role in Remote clips", "library-manager");
  expect(sent.at(-1)).toEqual({ url: "/api/remote-libraries/rlib_a/roles/usr_00000002", body: { roleId: "library-manager" } });
  expect(host.querySelector<HTMLSelectElement>('select[aria-label="Role in Remote clips"]')!.value).toBe("library-manager");
  await act(async () => host.querySelector<HTMLInputElement>('input[aria-label^="Remote clips"]')!.click());
  await flush();
  expect(host.querySelector('select[aria-label="Role in Remote clips"]')).toBeNull();
});

it("says which roles come back before it turns a child account off", async () => {
  const confirm = vi.fn(() => false);
  vi.stubGlobal("confirm", confirm);
  const sent: Array<Record<string, unknown>> = [];
  const kid = account({ id: "usr_00000009", username: "kid", role: "user", child: true, roleId: "downloader", libraryRoles: [{ libraryId: "lib_ab12cd34", roleId: "library-manager" }] });
  await mount({ session: admin, users: [kid, account()], libraries: [library({ visibleTo: ["usr_00000009"] })],
    onWrite: (_url, body) => { sent.push(body); return { ...kid, ...body }; } });
  await editAccount("kid");
  await clickBox("Child account");
  await flush();
  expect(confirm).toHaveBeenCalledWith("Turn off the child account for kid? It gets back what its role allows: Downloader · Films: Library manager.");
  expect(sent).toEqual([]);
  confirm.mockReturnValue(true);
  await clickBox("Child account");
  await flush();
  expect(sent).toEqual([{ child: false }]);
});

it("lists the roles with who holds them, and adds, changes and deletes one of one's own", async () => {
  vi.stubGlobal("confirm", vi.fn(() => true));
  const custom = role("role_0000000a", ["editMetadata"], { name: "Librarian", libraries: [{ id: "lib_ab12cd34", name: "Films", userId: "usr_00000002", username: "bob" }] });
  delete custom.builtIn;
  const roles = [...builtInRoles(), custom];
  roles[0]!.accounts.push({ id: "usr_00000003", username: "carl" });
  const sent: Array<{ url: string; body: Record<string, unknown> }> = [];
  await mount({ session: admin, users: [account()], roles, onWrite: (url, body) => { sent.push({ url, body }); return {}; } });
  const rows = [...host.querySelectorAll(".role-row")].map((row) => row.textContent);
  expect([...host.querySelectorAll(".role-row strong")].map((name) => name.textContent)).toEqual(["Viewer", "Downloader", "Library manager", "Librarian"]);
  expect(rows[0]).toContain("Used by: carl");
  expect(rows[1]).toContain("Not used by any account");
  expect(rows[3]).toContain("Used by: bob (in Films)");
  expect(host.querySelector('button[aria-label="Edit the role “Viewer”"]')).toBeNull();

  await clickText("Add role");
  const name = host.querySelector<HTMLInputElement>('[role="dialog"] input:not([type="checkbox"])')!;
  await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name, "Cleaner"); name.dispatchEvent(new Event("input", { bubbles: true })); });
  await clickBox("Manage files");
  await clickText("Save");
  await flush();
  expect(sent.at(-1)).toEqual({ url: "/api/roles", body: { name: "Cleaner", rights: { downloadToLibrary: false, downloadToDevice: true, editMetadata: false, manageFiles: true } } });
  expect(host.querySelector('[role="dialog"]')).toBeNull();

  await clickLabel("Edit the role “Librarian”");
  expect(host.querySelector('[role="dialog"]')!.textContent).toContain("The change applies at once to everybody who holds this role.");
  await clickBox("Edit titles");
  await clickText("Save");
  await flush();
  expect(sent.at(-1)).toMatchObject({ url: "/api/roles/role_0000000a", body: { name: "Librarian", rights: { editMetadata: false } } });
  await clickLabel("Delete the role “Librarian”");
  await flush();
  expect(sent.at(-1)!.url).toBe("/api/roles/role_0000000a");
});

it("keeps the role dialog open with the reason when the server refuses it", async () => {
  await mount({ session: admin, users: [account()], onWrite: () => json({ error: "Another role already has that name.", messageKey: "err.roleNameTaken" }, 409) });
  await clickText("Add role");
  const name = host.querySelector<HTMLInputElement>('[role="dialog"] input:not([type="checkbox"])')!;
  await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name, "Librarian"); name.dispatchEvent(new Event("input", { bubbles: true })); });
  await clickText("Save");
  await flush();
  expect(host.querySelector('[role="dialog"] [role="alert"]')!.textContent).toBe("Another role already has that name.");
});

it("the account dialog keeps a new account's name editable and an existing one read-only", async () => {
  await mount({ session: admin, users: [account()] });
  await clickText("Add account");
  expect(host.querySelector<HTMLInputElement>('input[aria-label="Username"]')?.readOnly).toBe(false);
  await clickLabel("Close");

  await clickText("Edit");
  expect(host.querySelector<HTMLInputElement>('input[aria-label="Username"]')?.readOnly).toBe(true);
});

it("does not show profile switching while creating an account", async () => {
  await mount({ session: admin, users: [account()] });
  await clickText("Add account");
  expect(host.textContent).not.toContain("Profile switching");
});

it("has no switcher-group switch or badge and keeps the unlock choice enabled", async () => {
  const row = account({ id: "usr_00000002", username: "bob", role: "user", unlock: "none" });
  await mount({ session: admin, users: [row] });
  expect(host.textContent).not.toContain("Include in profile switching");
  expect(host.querySelector(".profile-marker")).toBeNull();
  await clickText("Edit");
  expect(host.textContent).not.toContain("Include in profile switching");
  expect(host.querySelector<HTMLSelectElement>('select[aria-label="Switching to this profile requires"]')?.disabled).toBe(false);
});

it("writes the unlock choice without a switcher-group mark", async () => {
  const writes: Array<Record<string, unknown>> = [];
  const row = account({ id: "usr_00000002", username: "bob", role: "user", unlock: "none", hasPin: true });
  await mount({
    session: admin,
    users: [row, account()],
    onWrite: (_url, body) => {
      writes.push(body);
      return account({ ...row, ...body });
    },
  });
  await clickText("Edit");
  await choose("Switching to this profile requires", "pin");
  expect(writes).toContainEqual({ unlock: "pin" });
  expect(onAccountsChanged).toHaveBeenCalled();
  expect(host.querySelector(".user-admin-row .profile-marker")).toBeNull();
});

it("offers Sign in on this device only for another enabled account and calls the handler", async () => {
  const onSignInHere = vi.fn();
  await mount({
    session: admin,
    users: [account(), account({ id: "usr_00000002", username: "bob", role: "user" }), account({ id: "usr_00000003", username: "off", role: "user", disabled: true })],
    onSignInHere,
  });
  await editAccount("ada");
  expect([...host.querySelectorAll("button")].some((button) => button.textContent?.trim() === "Sign in on this device")).toBe(false);
  await clickLabel("Close");
  await editAccount("off");
  expect([...host.querySelectorAll("button")].some((button) => button.textContent?.trim() === "Sign in on this device")).toBe(false);
  await clickLabel("Close");
  await editAccount("bob");
  await clickText("Sign in on this device");
  expect(onSignInHere).toHaveBeenCalledWith("bob");
});

it("shows the account's sign-in lifetime and can set it to no limit", async () => {
  const writes: Array<Record<string, unknown>> = [];
  const row = account({ id: "usr_00000002", username: "bob", role: "user", sessionDays: 7 });
  await mount({
    session: admin,
    users: [row, account()],
    onWrite: (_url, body) => {
      writes.push(body);
      return account({ ...row, ...body });
    },
  });
  await clickText("Edit");

  const select = host.querySelector<HTMLSelectElement>('select[aria-label="Sign-in lasts"]');
  expect(select?.value).toBe("7");
  expect([...select!.options].map((option) => option.textContent)).toEqual([
    "1 day", "7 days", "30 days", "90 days", "1 year", "No limit",
  ]);
  await choose("Sign-in lasts", "0");
  expect(writes).toContainEqual({ sessionDays: 0 });
});

it("marks an ordinary account as a child and only then offers catalogue browsing", async () => {
  const writes: Array<Record<string, unknown>> = [];
  let row = account({ id: "usr_00000002", username: "bob", role: "user" });
  await mount({
    session: admin,
    users: [row, account()],
    onWrite: (_url, body) => {
      writes.push(body);
      row = account({ ...row, ...body });
      return row;
    },
  });
  await clickText("Edit");
  expect(host.textContent).not.toContain("Catalogue browsing");
  await clickBox("Child account");
  expect(writes).toContainEqual({ child: true });
  expect(host.querySelector(".user-admin-row")?.textContent).toContain("Child");
  await clickBox("Catalogue browsing");
  expect(writes).toContainEqual({ catalogue: true });
});

it("does not offer a child account to an administrator", async () => {
  await mount({ session: admin, users: [account()] });
  await clickText("Edit");
  expect(host.textContent).not.toContain("Child account");
});

it("sets and clears the Home list of a child account", async () => {
  const writes: Array<Record<string, unknown>> = [];
  let row = account({
    id: "usr_00000002", username: "bob", role: "user", child: true,
    homeList: "lst_old", homeListName: "Old list",
  });
  await mount({
    session: admin,
    users: [row, account()],
    lists: [{ id: "lst_new", name: "New list", own: true }],
    onWrite: (_url, body) => {
      writes.push(body);
      row = { ...row, ...body } as UserAccount;
      if (body.homeList === null) {
        delete row.homeList;
        delete row.homeListName;
      } else if (body.homeList === "lst_new") row.homeListName = "New list";
      return row;
    },
  });
  await clickText("Edit");
  const select = host.querySelector<HTMLSelectElement>('select[aria-label="Home list"]')!;
  expect(select.value).toBe("lst_old");
  expect(select.selectedOptions[0]!.textContent).toBe("Old list");
  await choose("Home list", "lst_new");
  expect(writes).toContainEqual({ homeList: "lst_new" });
  await flush();
  await choose("Home list", "");
  expect(writes).toContainEqual({ homeList: null });
});

it("shows the always-PIN and no-PIN lines instead of a select for an administrator", async () => {
  await mount({ session: admin, users: [account()] });
  await clickText("Edit");
  expect(host.querySelector('select[aria-label="Switching to this profile requires"]')).toBeNull();
  expect(host.textContent).toContain("This account always opens with its PIN.");
  expect(host.textContent).toContain("Until a PIN is set, switching to this account asks for its password.");
  expect(host.textContent).not.toContain("and the code from the authenticator app");
});

it("offers Nothing and PIN to an ordinary account without a PIN and explains the fallback", async () => {
  const row = account({ id: "usr_00000002", username: "bob", role: "user", unlock: "password", hasPin: false });
  await mount({ session: admin, users: [row] });
  await clickText("Edit");
  const select = host.querySelector<HTMLSelectElement>('select[aria-label="Switching to this profile requires"]')!;
  expect([...select.options].map((option) => option.textContent)).toEqual(["Nothing", "PIN"]);
  expect([...select.options].find((option) => option.textContent === "PIN")?.disabled).toBe(false);
  expect(select.value).toBe("pin");
  expect(host.textContent).toContain("Until a PIN is set, switching to this account asks for its password.");
});

it("maps Nothing to the select value for an ordinary account", async () => {
  const row = account({ id: "usr_00000002", username: "bob", role: "user", unlock: "none", hasPin: true });
  await mount({ session: admin, users: [row] });
  await clickText("Edit");
  expect(host.querySelector<HTMLSelectElement>('select[aria-label="Switching to this profile requires"]')?.value).toBe("none");
  expect(host.textContent).not.toContain("Until a PIN is set");
});

it("shows the two-factor no-PIN line instead of a select", async () => {
  const row = account({
    id: "usr_00000002", username: "bob", role: "user", twoFactor: true, unlock: "password", hasPin: false,
  });
  await mount({ session: admin, users: [row] });
  await clickText("Edit");
  expect(host.querySelector('select[aria-label="Switching to this profile requires"]')).toBeNull();
  expect(host.textContent).toContain("This account always opens with its PIN.");
  expect(host.textContent).toContain("Until a PIN is set, switching to this account asks for its password and the code from the authenticator app.");
});

it("sets and removes a profile PIN through the administrator route", async () => {
  const writes: Array<{ url: string; body: Record<string, unknown> }> = [];
  const row = account({ id: "usr_00000002", username: "bob", role: "user", hasPin: false });
  await mount({
    session: admin, users: [row, account()],
    onWrite: (url, body) => {
      writes.push({ url, body });
      return account({ ...row, hasPin: body.pin !== null, unlock: body.pin === null ? "password" : "pin" });
    },
  });
  await clickText("Edit");
  await clickText("Set PIN");
  await fill("New PIN (4 to 8 digits)", "2468");
  await clickText("Confirm");

  expect(writes).toContainEqual({ url: "/api/users/usr_00000002/pin", body: { pin: "2468" } });
  expect(host.textContent).toContain("PIN is set");
  await clickText("Remove");
  expect(writes).toContainEqual({ url: "/api/users/usr_00000002/pin", body: { pin: null } });
});

it("refuses a malformed PIN before sending it", async () => {
  const writes: string[] = [];
  await mount({
    session: admin,
    users: [account({ id: "usr_00000002", username: "bob", role: "user" })],
    onWrite: (url) => { writes.push(url); return {}; },
  });
  await clickText("Edit");
  await clickText("Set PIN");
  await fill("New PIN (4 to 8 digits)", "12x4");
  await clickText("Confirm");

  expect(host.textContent).toContain("A PIN is 4 to 8 digits.");
  expect(writes).toEqual([]);
});

it("creates an account with the role the dialog was set to", async () => {
  const posted: Array<Record<string, unknown>> = [];
  await mount({
    session: admin, users: [account()],
    onWrite: (url, body) => { posted.push({ url, ...body }); return account({ id: "usr_00000005", username: String(body.username) }); },
  });
  await clickText("Add account");
  await fill("Username", "carol");
  await fill("Password", "hunter2");
  await clickText("Create account");

  expect(posted).toEqual([{
    url: "/api/users", username: "carol", password: "hunter2", role: "user", roleId: "viewer",
  }]);
});

it("an ordinary user makes no administrator read at all", async () => {
  await mount({ session: ordinary, users: [account()], remoteLibraries: [remoteLibrary()] });
  expect(fetchMock, "not even the grant lists, which the server would refuse").not.toHaveBeenCalled();
});

it("a failed grant-list read is reported and keeps account creation disabled", async () => {
  const onError = vi.fn();
  await mount({ session: admin, users: [account()], failRemote: true, onError });

  expect(onError).toHaveBeenCalledTimes(1);
  expect(host.querySelectorAll(".user-admin-row")).toHaveLength(1);
  const add = [...host.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Add account");
  expect(add?.disabled, "a create dialog without the remote list would grant blind").toBe(true);
  expect(host.textContent, "a failed read is not shown as an empty remote list").not.toContain("Remote libraries");
});

it("a restricted instance lists the accounts without reading the refused remote inventory", async () => {
  const onError = vi.fn();
  await mount({ session: admin, users: [account()], restricted: true, onError });

  expect(host.querySelectorAll(".user-admin-row")).toHaveLength(1);
  expect(onError).not.toHaveBeenCalled();
  const requests = fetchMock.mock.calls.map((call) => String(call[0]));
  expect(requests).not.toContain("/api/media-servers/libraries");
  expect(requests).not.toContain("/api/security/locks");
});

it("shows local and remote libraries in one Libraries pane, counted together", async () => {
  await mount({
    session: admin,
    users: [account({ id: "usr_00000002", username: "bob", role: "user", libraries: 1, addons: 0, remoteLibraries: 2 }), account()],
    libraries: [library({ name: "Films" })],
    remoteLibraries: [
      remoteLibrary({ id: "rlib_a", name: "Remote clips", provider: "jellyfin" }),
      remoteLibrary({ id: "rlib_b", name: "Other shelf", provider: "emby", enabled: false }),
    ],
  });
  const row = [...host.querySelectorAll(".user-admin-row")].find((node) => node.textContent?.includes("bob"))!;
  expect(row.querySelector(".library-admin-counts")?.textContent).toContain("3 libraries · 0 addons");

  await clickText("Edit");
  expect(host.querySelector("#user-tab-libraries")?.textContent, "the tab counts local and remote").toContain("3");
  await openPane("Libraries");
  expect(host.textContent).toContain("Local libraries");
  expect(host.textContent).toContain("Remote libraries");
  const labels = [...host.querySelectorAll<HTMLInputElement>(".user-grant-list input[type=checkbox]")].map((box) => box.getAttribute("aria-label"));
  expect(labels).toEqual([
    "Films is visible to this account",
    "Remote clips (Jellyfin) is visible to this account",
    "Other shelf (Emby) is visible to this account",
  ]);
  expect(host.textContent, "each remote row carries its provider and type").toContain("Jellyfin");
  expect(host.textContent).toContain("Emby");
  expect(host.textContent).toContain("Turned off");
});

it("tells two libraries apart when they share a name on different providers", async () => {
  await mount({
    session: admin,
    users: [account({ id: "usr_00000002", username: "bob", role: "user" }), account()],
    libraries: [library({ name: "Films" })],
    remoteLibraries: [remoteLibrary({ id: "rlib_a", name: "Films", provider: "jellyfin" })],
  });
  await clickText("Edit");
  await openPane("Libraries");
  expect(host.querySelector('input[aria-label="Films is visible to this account"]')).not.toBeNull();
  expect(host.querySelector('input[aria-label="Films (Jellyfin) is visible to this account"]')).not.toBeNull();
});

it("a remote tick writes the whole grant list back, keeping every other account", async () => {
  const patched: Array<{ url: string; body: Record<string, unknown> }> = [];
  await mount({
    session: admin,
    users: [account({ id: "usr_00000002", username: "bob", role: "user" }), account()],
    remoteLibraries: [remoteLibrary({ id: "rlib_a", name: "Remote clips", allowedUsers: ["usr_00000009"] })],
    onWrite: (url, body) => {
      patched.push({ url, body });
      return remoteLibrary({ id: "rlib_a", name: "Remote clips", allowedUsers: body.allowedUsers as string[] });
    },
  });
  await clickText("Edit");
  await openPane("Libraries");

  expect(host.querySelector<HTMLInputElement>('input[aria-label="Remote clips (Jellyfin) is visible to this account"]')?.checked).toBe(false);
  await clickBox("Remote clips (Jellyfin) is visible to this account");
  expect(patched).toEqual([{ url: "/api/remote-libraries/rlib_a", body: { allowedUsers: ["usr_00000009", "usr_00000002"] } }]);
  expect(host.querySelector(".user-admin-row .library-admin-counts")?.textContent).toContain("1 libraries");

  await clickBox("Remote clips (Jellyfin) is visible to this account");
  expect(patched[1]).toEqual({ url: "/api/remote-libraries/rlib_a", body: { allowedUsers: ["usr_00000009"] } });
  expect(host.querySelector(".user-admin-row .library-admin-counts")?.textContent).toContain("0 libraries");
});

it("a refused remote grant leaves the checkbox at the value the server kept", async () => {
  const onError = vi.fn();
  await mount({
    session: admin,
    users: [account({ id: "usr_00000002", username: "bob", role: "user" }), account()],
    remoteLibraries: [remoteLibrary({ id: "rlib_a", name: "Remote clips", allowedUsers: [] })],
    onError,
    onWrite: () => json({ error: "An administrator already sees every library.", messageKey: "err.adminAlwaysSees" }, 409),
  });
  await clickText("Edit");
  await openPane("Libraries");
  await clickBox("Remote clips (Jellyfin) is visible to this account");

  expect(onError).toHaveBeenCalledTimes(1);
  expect(host.querySelector<HTMLInputElement>('input[aria-label="Remote clips (Jellyfin) is visible to this account"]')?.checked).toBe(false);
});

/** A new account starts with everything switched on ticked and everything switched off clear,
 *  for the remote list exactly as for the local one, and both can be overridden by hand. */
it("a new account ticks the enabled remote libraries and can override that", async () => {
  const patched: Array<{ url: string; body: Record<string, unknown> }> = [];
  const users = [account()];
  await mount({
    session: admin, users,
    remoteLibraries: [
      remoteLibrary({ id: "rlib_on", name: "Movie shelf" }),
      remoteLibrary({ id: "rlib_off", name: "Off shelf", enabled: false }),
    ],
    onWrite: (url, body) => {
      if (url === "/api/users") { const made = account({ id: "usr_00000005", username: String(body.username), role: "user" }); users.push(made); return made; }
      patched.push({ url, body });
      return remoteLibrary({ id: url.split("/").pop()!, allowedUsers: body.allowedUsers as string[] });
    },
  });
  await clickText("Add account");
  await fill("Username", "carol");
  await fill("Password", "hunter2");
  await openPane("Libraries");

  expect(host.querySelector<HTMLInputElement>('input[aria-label="Movie shelf (Jellyfin) is visible to this account"]')?.checked).toBe(true);
  expect(host.querySelector<HTMLInputElement>('input[aria-label="Off shelf (Jellyfin) is visible to this account"]')?.checked).toBe(false);
  await clickBox("Movie shelf (Jellyfin) is visible to this account");
  await clickBox("Off shelf (Jellyfin) is visible to this account");
  // The create button lives on the account pane; the overrides are held by the dialog, so
  // stepping back to it keeps them.
  await openPane("Account");
  await clickText("Create account");

  expect(patched).toEqual([{ url: "/api/remote-libraries/rlib_off", body: { allowedUsers: ["usr_00000005"] } }]);
});

it("badges an account that has two-factor sign-in and turns it off after confirmation", async () => {
  const bob = account({ id: "usr_00000002", username: "bob", role: "user", twoFactor: true });
  const confirmMock = vi.fn(() => true);
  vi.stubGlobal("confirm", confirmMock);
  const writes: string[] = [];
  await mount({
    session: admin, users: [bob],
    onWrite: (url) => { writes.push(url); return { ...bob, twoFactor: false }; },
  });
  expect(host.textContent).toContain("2FA");
  await clickText("Edit");
  await clickText("Turn off two-factor sign-in");
  await flush();

  expect(confirmMock).toHaveBeenCalledWith("Turn off two-factor sign-in for bob? Their devices are signed out.");
  expect(writes).toContain("/api/users/usr_00000002/two-factor");
});

it("marks a Trakt link that needs a new sign-in and disconnects it after confirmation", async () => {
  const bob = account({
    id: "usr_00000002", username: "bob", role: "user",
    trackers: [{ provider: "trakt", serviceUserName: "bob_on_trakt", state: "needs-sign-in" }],
  });
  const confirmMock = vi.fn(() => false);
  vi.stubGlobal("confirm", confirmMock);
  const writes: string[] = [];
  const onNotify = vi.fn();
  await mount({
    session: admin,
    users: [bob],
    onNotify,
    onWrite: (url) => {
      writes.push(url);
      return new Response(null, { status: 204 });
    },
  });

  const badge = [...host.querySelectorAll<HTMLElement>(".user-admin-state .library-badge")]
    .find((candidate) => candidate.textContent === "Trakt")!;
  expect(badge.classList.contains("warn")).toBe(true);
  expect(badge.title).toBe("Trakt no longer accepts this connection. Connect again; nothing waiting is lost.");

  await clickText("Edit");
  const disconnect = [...host.querySelectorAll<HTMLButtonElement>("button")]
    .find((button) => button.textContent?.trim() === "Disconnect Trakt")!;
  expect(disconnect.classList.contains("danger")).toBe(true);
  await clickText("Disconnect Trakt");
  expect(writes).toEqual([]);

  confirmMock.mockReturnValue(true);
  await clickText("Disconnect Trakt");
  await flush();
  expect(confirmMock).toHaveBeenCalledWith("Disconnect Trakt from bob?");
  expect(writes).toEqual(["/api/users/usr_00000002/trackers/trakt"]);
  expect(onNotify).toHaveBeenCalledWith("Trakt disconnected from bob.");
});


it("creates an administrator without any grant writes", async () => {
  const patched: Array<{ url: string; body: Record<string, unknown> }> = [];
  const users = [account()];
  await mount({
    session: admin, users,
    remoteLibraries: [remoteLibrary({ id: "rlib_a", name: "Remote clips" })],
    onWrite: (url, body) => {
      if (url === "/api/users") { const made = account({ id: "usr_00000005", username: String(body.username), role: "admin" }); users.push(made); return made; }
      patched.push({ url, body });
      return {};
    },
  });
  await clickText("Add account");
  await fill("Username", "root");
  await fill("Password", "hunter2");
  await choose("Role", "admin");
  await clickText("Create account");

  expect(patched, "the role already reaches everything, so nothing is written").toEqual([]);
});

it("a grant that fails after creation opens the account instead of creating it twice", async () => {
  const said: string[] = [];
  const onError = vi.fn(() => { said.push("error"); });
  const posts: string[] = [];
  const users = [account()];
  const libraries = [library({ id: "lib_ab12cd34", name: "Films", visibleTo: [] })];
  const remoteLibraries = [remoteLibrary({ id: "rlib_a", name: "Remote clips", allowedUsers: [] })];
  await mount({
    session: admin, users, libraries, remoteLibraries, onError, onNotify: (message: string) => { said.push(message); },
    onWrite: (url, body) => {
      if (url === "/api/users") {
        posts.push(url);
        const made = account({ id: "usr_00000005", username: String(body.username), role: "user", libraries: 0, addons: 0, remoteLibraries: 1 });
        users.push(made);
        return made;
      }
      if (url === "/api/libraries/lib_ab12cd34") return json({ error: "An administrator already sees every library.", messageKey: "err.adminAlwaysSees" }, 409);
      if (url === "/api/remote-libraries/rlib_a") {
        remoteLibraries[0] = remoteLibrary({ id: "rlib_a", name: "Remote clips", allowedUsers: body.allowedUsers as string[] });
        return remoteLibraries[0];
      }
      return {};
    },
  });
  await clickText("Add account");
  await fill("Username", "carol");
  await fill("Password", "hunter2");
  await clickText("Create account");

  expect(posts, "the account is made once, whatever the grants do").toEqual(["/api/users"]);
  expect(onError).toHaveBeenCalledTimes(1);
  expect(said, "the last thing said wins, so the refusal comes last").toEqual(["Account created.", "error"]);
  expect([...host.querySelectorAll("button")].some((button) => button.textContent?.trim() === "Create account"),
    "the dialog edits the account that exists, so it cannot be created again").toBe(false);
  expect(host.querySelector(".identify-head h2")?.textContent).toBe("carol");
  await openPane("Libraries");
  expect(host.querySelector<HTMLInputElement>('input[aria-label="Remote clips (Jellyfin) is visible to this account"]')?.checked,
    "the grant that landed is shown").toBe(true);
  expect(host.querySelector<HTMLInputElement>('input[aria-label="Films is visible to this account"]')?.checked,
    "the grant that was refused stays where the server left it").toBe(false);
});

it("distinguishes equal names on two servers of the same provider", async () => {
  await mount({ session: admin, users: [account({ id: "bob", username: "bob", role: "user" })], remoteLibraries: [
    remoteLibrary({ id: "rlib_a", name: "Films", connectionId: "Living room" }),
    remoteLibrary({ id: "rlib_b", name: "Films", connectionId: "Attic" }),
  ] });
  await clickText("Edit"); await openPane("Libraries");
  expect(host.querySelector('input[aria-label="Films (Jellyfin · Living room) is visible to this account"]')).not.toBeNull();
  expect(host.querySelector('input[aria-label="Films (Jellyfin · Attic) is visible to this account"]')).not.toBeNull();
});

it("retains accounts but disables grant writes when a grant inventory cannot load", async () => {
  await mount({ session: admin, users: [account({ id: "bob", username: "bob", role: "user" })], libraries: [library()], failRemote: true });
  await clickText("Edit"); await openPane("Libraries");
  expect(host.querySelector('input[aria-label="Films is visible to this account"]')).toHaveProperty("disabled", true);
  expect(host.querySelector('.user-edit-card button')).not.toBeNull();
});

it("returns focus after a click that does not natively focus the opening button", async () => {
  await mount({ session: admin, users: [account({ id: "bob", username: "bob", role: "user" })] });
  const trigger = [...host.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Edit")!;
  expect(document.activeElement).not.toBe(trigger);
  await clickText("Edit");
  await clickLabel("Close");
  expect(document.activeElement).toBe(trigger);
});

it("still lets an administrator add accounts when the sign-in locks cannot be read", async () => {
  const onError = vi.fn();
  await mount({ session: admin, users: [account({ id: "usr_00000002", username: "bob", role: "user" })], failLocks: true, onError });
  const add = [...host.querySelectorAll<HTMLButtonElement>("button")].find((node) => node.textContent?.trim() === "Add account");
  expect(add?.disabled).toBe(false);
  expect(onError).toHaveBeenCalledTimes(1);
});

it("an addon grant changed here tells the shared addon list to catch up", async () => {
  // The Add-ons editor submits the whole grant list from the shared copy, so a stale copy would
  // quietly hand back access revoked here.
  const bob = account({ id: "usr_00000002", username: "bob", role: "user" });
  const onAddonsChanged = vi.fn();
  await mount({
    session: admin, users: [account(), bob],
    addons: [addon({ allowedUsers: ["usr_00000002"] })],
    onWrite: (url) => url.startsWith("/api/addons/") ? addon({ allowedUsers: [] }) : undefined,
    onAddonsChanged,
  });
  await editAccount("bob");
  await openPane("Addons");
  await clickBox("Alpha is available to this account");
  await flush();
  expect(onAddonsChanged).toHaveBeenCalledTimes(1);
});
