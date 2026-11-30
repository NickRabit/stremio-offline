import assert from "node:assert/strict";
import test from "node:test";
import type { LibraryRecord } from "../libraries.js";
import type { AddonRecord } from "../types.js";
import { eventAllowed, type AccessDeps } from "./access.js";
import { defaultPrefs, type NotificationKind, type NotificationPrefs, type NotificationRecipient } from "./types.js";

const USER = "usr_user";
const ADMIN = "usr_admin";
const CHILD = "usr_child";

const addon = (over: Partial<AddonRecord> = {}): AddonRecord => ({
  key: "addon-1",
  manifestUrl: "https://addon.example/manifest.json",
  role: "catalog",
  enabled: true,
  globalSearch: true,
  addedAt: "2026-01-01T00:00:00.000Z",
  manifest: { id: "addon-1", name: "Addon", version: "1.0.0" },
  downloadSettings: {
    movie: { subfolder: "", layout: "structured" },
    series: { subfolder: "", layout: "structured" },
  },
  ...over,
});

const library = (over: Partial<LibraryRecord> = {}): LibraryRecord => ({
  id: "lib_11111111",
  name: "Library",
  type: "mixed",
  root: "/media/library",
  enabled: true,
  order: 0,
  addedAt: "2026-01-01T00:00:00.000Z",
  writeArtwork: true,
  ...over,
});

const enabledPrefs = (admin: boolean): NotificationPrefs => {
  const prefs = defaultPrefs(admin);
  for (const kind of Object.keys(prefs.events) as NotificationKind[]) prefs.events[kind] = true;
  return prefs;
};

function deps(over: {
  users?: NotificationRecipient[];
  prefs?: NotificationPrefs;
  addonList?: AddonRecord[];
  libraryList?: LibraryRecord[];
  prefsFor?: AccessDeps["prefsFor"];
  addons?: AccessDeps["addons"];
  libraries?: AccessDeps["libraries"];
} = {}): AccessDeps {
  const users = over.users ?? [
    { id: USER, role: "user" },
    { id: ADMIN, role: "admin" },
    { id: CHILD, role: "user", child: true },
  ];
  const prefs = over.prefs ?? enabledPrefs(false);
  const addonList = over.addonList ?? [];
  const libraryList = over.libraryList ?? [];
  return {
    users: over.users ? () => over.users! : () => users,
    prefsFor: over.prefsFor ?? ((id) => id === ADMIN ? enabledPrefs(true) : prefs),
    addons: over.addons ?? (() => addonList),
    libraries: over.libraries ?? (() => libraryList),
  };
}

test("the owner must be an enabled adult and administrator kinds require an administrator", () => {
  const users: NotificationRecipient[] = [
    { id: USER, role: "user" },
    { id: CHILD, role: "user", child: true },
    { id: "usr_disabled", role: "user", disabled: true },
    { id: ADMIN, role: "admin" },
  ];
  const access = deps({ users, prefs: enabledPrefs(false) });
  assert.equal(eventAllowed("usr_missing", "episode.released", {}, access), false);
  assert.equal(eventAllowed(CHILD, "episode.released", {}, access), false);
  assert.equal(eventAllowed("usr_disabled", "episode.released", {}, access), false);
  assert.equal(eventAllowed(USER, "queue.halted", {}, access), false);
  assert.equal(eventAllowed(ADMIN, "queue.halted", {}, access), true);
});

test("the recipient preference must still be enabled", () => {
  const prefs = enabledPrefs(false);
  prefs.events["download.failed"] = false;
  assert.equal(eventAllowed(USER, "download.failed", { title: "No" }, deps({ prefs })), false);
});

test("follows require an existing enabled and allowed add-on", () => {
  const granted = addon({ allowedUsers: [USER] });
  assert.equal(eventAllowed(USER, "episode.released", { addonKey: granted.key, name: "Show" },
    deps({ addonList: [granted] })), true);
  assert.equal(eventAllowed(USER, "episode.released", { addonKey: granted.key, name: "Show" },
    deps({ addonList: [{ ...granted, enabled: false }] })), false);
  assert.equal(eventAllowed(USER, "episode.released", { addonKey: "removed", name: "Show" },
    deps({ addonList: [granted] })), false);
  assert.equal(eventAllowed(USER, "episode.released", { name: "Show" }, deps()), true);
  assert.equal(eventAllowed(ADMIN, "episode.released", { addonKey: granted.key, name: "Show" },
    deps({ addonList: [granted] })), true);
});

test("episode downloads use the follow's add-on key", () => {
  const granted = addon({ allowedUsers: [USER], key: "follow-addon" });
  assert.equal(eventAllowed(USER, "episode.downloaded", {
    title: "Episode",
    addonKey: "ignored",
    follow: { addonKey: granted.key },
  }, deps({ addonList: [granted] })), true);
  assert.equal(eventAllowed(USER, "episode.downloaded", {
    title: "Episode",
    addonKey: granted.key,
    follow: { addonKey: "removed" },
  }, deps({ addonList: [granted] })), false);
});

test("downloads require a library the owner can still see", () => {
  const visible = library({ visibleTo: [USER] });
  assert.equal(eventAllowed(USER, "download.completed", { libraryId: visible.id, title: "Movie" },
    deps({ libraryList: [visible] })), true);
  assert.equal(eventAllowed(USER, "download.completed", { libraryId: "lib_22222222", title: "Movie" },
    deps({ libraryList: [visible] })), false);
  assert.equal(eventAllowed(USER, "download.completed", { title: "Movie" }, deps()), true);
});

test("an all-accounts administrator can see another account's library", () => {
  const prefs = enabledPrefs(true);
  prefs.allAccounts = true;
  const anotherAccountsLibrary = library({ visibleTo: [USER] });
  assert.equal(eventAllowed(ADMIN, "download.completed", {
    libraryId: anotherAccountsLibrary.id,
    title: "Movie",
  }, deps({ prefsFor: () => prefs, libraryList: [anotherAccountsLibrary] })), true);
});
