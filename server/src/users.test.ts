import assert from "node:assert/strict";
import { test } from "node:test";
import { hashPassword } from "./auth.js";
import {
  assertAdminRemains, bumpPermissions, dormantGrants, emptyUserData, enabledAdmins, envResetApplied, envResetPending, findUser, findUserById, forEachUserData,
  effectiveUnlock, migrateUsers, newUserPermissions, newUserId, normalizeUsername, PASSWORD_MIN, PERSONAL_SETTINGS, PIN_PATTERN,
  publicUser, switchTargets, switcherGroup, twoFactorSetupRequired, USER_ID,
  USERNAME_MIN, usersToBump, type MigratableState, type UserData, type UserRecord,
} from "./users.js";

const user = (over: Partial<UserRecord> = {}): UserRecord => ({
  id: "usr_a1b2c3d4",
  username: "ondra",
  passwordHash: "scrypt$aa$bb",
  secret: "tajemstvi",
  role: "user",
  createdAt: "2026-01-01T00:00:00.000Z",
  permissions: { downloadToLibrary: false, downloadToDevice: true },
  permissionsVersion: 0,
  ...over,
});

const admin = (over: Partial<UserRecord> = {}): UserRecord =>
  user({ id: "usr_00000001", username: "admin", role: "admin", ...over });

test("an id is a fresh usr_ id that never collides with one already in use", () => {
  assert.equal(USERNAME_MIN, 3);
  assert.equal(PASSWORD_MIN, 6);
  const taken = new Set<string>();
  for (let attempt = 0; attempt < 500; attempt += 1) {
    const id = newUserId(taken);
    assert.match(id, USER_ID);
    assert.ok(!taken.has(id), "the loop must retry while the id is taken");
    taken.add(id);
  }
  assert.equal(taken.size, 500);
});

test("two names compare as one whatever their case, their padding or their Unicode form", () => {
  assert.equal(normalizeUsername("  Ondra "), "ondra");
  assert.equal(normalizeUsername("OND\u0158EJ"), "ond\u0159ej");
  assert.equal(normalizeUsername("ondr\u030cej"), "ond\u0159ej", "NFKC folds the decomposed caron");
  assert.equal(normalizeUsername("\uFF2FNDRA"), "ondra");
});

test("a name finds its record whichever spelling was typed", () => {
  const users = [user({ username: "ondra" }), user({ id: "usr_00000002", username: "petr" })];
  assert.equal(findUser(users, "Ondra")?.id, "usr_a1b2c3d4");
  assert.equal(findUser(users, "PETR")?.id, "usr_00000002");
  assert.equal(findUser(users, "nikdo"), undefined);
  assert.equal(findUserById(users, "usr_00000002")?.username, "petr");
  assert.equal(findUserById(users, "usr_deadbeef"), undefined);
});

test("the public shape of an account carries neither the hash, the secret nor the ledger", () => {
  const view = publicUser(user({
    revoked: { "sid-1": 4102444800000 },
    disabled: true,
    mustChangePassword: true,
    lastSeenAt: "2026-02-01T00:00:00.000Z",
    addonInstallationDigest: "a".repeat(64),
    addonInstallationSecretTag: "b".repeat(16),
  }));
  assert.deepEqual(Object.keys(view).sort(), ["catalogue", "child", "createdAt", "disabled", "hasPin", "id", "lastSeenAt", "mustChangePassword", "permissions", "role", "sessionDays", "switcher", "twoFactor", "unlock", "username"]);
  assert.equal("passwordHash" in view, false);
  assert.equal("secret" in view, false);
  assert.equal("revoked" in view, false);
  assert.equal("pinHash" in view, false);
  assert.equal("addonInstallationDigest" in view, false);
  assert.equal("addonInstallationSecretTag" in view, false);
  assert.deepEqual(view, {
    id: "usr_a1b2c3d4",
    username: "ondra",
    role: "user",
    disabled: true,
    mustChangePassword: true,
    createdAt: "2026-01-01T00:00:00.000Z",
    lastSeenAt: "2026-02-01T00:00:00.000Z",
    permissions: { downloadToLibrary: false, downloadToDevice: true },
    child: false,
    catalogue: false,
    switcher: false,
    unlock: "password",
    hasPin: false,
    twoFactor: false,
    sessionDays: 30,
  });
});

test("the public shape states the flags a fresh account does not carry", () => {
  const view = publicUser(admin());
  assert.equal(view.disabled, false);
  assert.equal(view.mustChangePassword, false);
  assert.equal(view.switcher, false);
  assert.equal(view.child, false);
  assert.equal(view.catalogue, false);
  assert.equal(view.unlock, "password");
  assert.equal(view.hasPin, false);
  assert.equal("lastSeenAt" in view, false, "an account that was never seen has no such row");
  assert.deepEqual(Object.keys(view).sort(), ["catalogue", "child", "createdAt", "disabled", "hasPin", "id", "mustChangePassword", "permissions", "role", "sessionDays", "switcher", "twoFactor", "unlock", "username"]);
  assert.equal(view.sessionDays, 30);
  assert.notEqual(view.permissions, admin().permissions, "the rights are copied, not handed out live");
});

test("PINs are four to eight ASCII digits", () => {
  for (const pin of ["1234", "12345678"]) assert.equal(PIN_PATTERN.test(pin), true, pin);
  for (const pin of ["123", "123456789", "123a", "１２３４", " 1234"]) assert.equal(PIN_PATTERN.test(pin), false, pin);
});

test("effective unlock defaults to password and repairs impossible stored combinations", () => {
  const base = { role: "user" as const, pinHash: "scrypt$aa$bb" };
  assert.equal(effectiveUnlock(base), "password");
  assert.equal(effectiveUnlock({ ...base, unlock: "none" }), "none");
  assert.equal(effectiveUnlock({ ...base, unlock: "pin" }), "pin");
  assert.equal(effectiveUnlock({ ...base, unlock: "password" }), "password");
  assert.equal(effectiveUnlock({ ...base, unlock: "pin", pinHash: undefined }), "password");
  assert.equal(effectiveUnlock({ ...base, role: "admin", unlock: "none" }), "password");
  assert.equal(effectiveUnlock({
    ...base,
    unlock: "none",
    twoFactor: {
      enabledAt: "2026-01-01T00:00:00.000Z",
      apps: [{
        id: "tfa_00000001",
        name: "",
        secret: "secret",
        addedAt: "2026-01-01T00:00:00.000Z",
        lastStep: 1,
      }],
      recovery: [],
    },
  }), "password");
});

test("the setup requirement applies only to unenrolled administrators", () => {
  const settings = { requireAdminTwoFactor: true };
  assert.equal(twoFactorSetupRequired({ role: "admin" }, settings), true);
  assert.equal(twoFactorSetupRequired({ role: "user" }, settings), false);
  assert.equal(twoFactorSetupRequired({ role: "admin", child: true }, settings), false);
  assert.equal(twoFactorSetupRequired({
    role: "admin",
    twoFactor: {
      enabledAt: "2026-01-01T00:00:00.000Z",
      apps: [{
        id: "tfa_00000001",
        name: "",
        secret: "secret",
        addedAt: "2026-01-01T00:00:00.000Z",
        lastStep: 1,
      }],
      recovery: [],
    },
  }, settings), false);
  assert.equal(twoFactorSetupRequired({ role: "admin" }, {}), false);
});

test("the switcher group is closed, ordered and excludes accounts that cannot be entered", () => {
  const caller = user({ switcher: true });
  const other = user({ id: "usr_00000002", username: "petr", switcher: true, unlock: "none" });
  const guest = user({ id: "usr_00000003", username: "host", switcher: false });
  const disabled = user({ id: "usr_00000004", username: "off", switcher: true, disabled: true });
  const changing = user({ id: "usr_00000005", username: "change", switcher: true, mustChangePassword: true });

  assert.deepEqual(switcherGroup([caller, other, guest, disabled, changing], caller.id).map((entry) => entry.id), [caller.id, other.id]);
  assert.deepEqual(switcherGroup([{ ...caller, switcher: false }, other], caller.id), []);
  assert.deepEqual(switcherGroup([{ ...caller, disabled: true }, other], caller.id), []);
  assert.deepEqual(switcherGroup([{ ...caller, mustChangePassword: true }, other], caller.id), []);
});

test("a child's switch targets keep the child itself and only adults behind a secret", () => {
  const child = user({ switcher: true, child: true });
  const sibling = user({ id: "usr_00000002", username: "sibling", switcher: true, child: true, unlock: "password" });
  const openAdult = user({ id: "usr_00000003", username: "open", switcher: true, unlock: "none" });
  const pinAdult = user({ id: "usr_00000004", username: "pin", switcher: true, unlock: "pin", pinHash: "scrypt$aa$bb" });
  const passwordAdult = user({ id: "usr_00000005", username: "password", switcher: true });

  assert.deepEqual(
    switchTargets([child, sibling, openAdult, pinAdult, passwordAdult], child.id).map((entry) => entry.id),
    [child.id, pinAdult.id, passwordAdult.id],
  );
  assert.deepEqual(
    switchTargets([child, sibling, openAdult, pinAdult, passwordAdult], passwordAdult.id).map((entry) => entry.id),
    [child.id, sibling.id, openAdult.id, pinAdult.id, passwordAdult.id],
    "an ordinary caller keeps the group it had",
  );
});

test("the last enabled administrator cannot be demoted, disabled or deleted", () => {
  for (const change of [
    { kind: "demote", id: "usr_00000001" },
    { kind: "disable", id: "usr_00000001" },
    { kind: "delete", id: "usr_00000001" },
  ] as const) {
    assert.throws(
      () => assertAdminRemains([admin(), user()], change),
      (error: Error & { messageKey?: string; status?: number }) =>
        error.messageKey === "err.lastAdmin" && error.status === 409
        && error.message === "The last administrator cannot be removed.",
      `${change.kind} was allowed to leave the instance without an admin`,
    );
  }
});

test("the same changes pass once a second enabled administrator exists", () => {
  const users = [admin(), admin({ id: "usr_00000002", username: "druhy" }), user()];
  for (const change of [
    { kind: "demote", id: "usr_00000001" },
    { kind: "disable", id: "usr_00000001" },
    { kind: "delete", id: "usr_00000001" },
  ] as const) {
    assertAdminRemains(users, change);
  }
});

test("a disabled administrator does not count as a spare one", () => {
  const users = [admin(), admin({ id: "usr_00000002", username: "vypnuty", disabled: true })];
  assert.throws(() => assertAdminRemains(users, { kind: "demote", id: "usr_00000001" }),
    (error: Error & { messageKey?: string }) => error.messageKey === "err.lastAdmin");
});

test("a change that touches nobody, or a plain user, is not the guard's business", () => {
  const users = [admin(), user()];
  assertAdminRemains(users, { kind: "demote", id: "usr_a1b2c3d4" });
  assertAdminRemains(users, { kind: "delete", id: "usr_deadbeef" });
});

test("only administrators who can still sign in count as administrators", () => {
  const users = [admin(), admin({ id: "usr_00000002", username: "vypnuty", disabled: true }), user({ role: "admin" })];
  assert.deepEqual(enabledAdmins(users).map((entry) => entry.id), ["usr_00000001", "usr_a1b2c3d4"]);
});

test("bumping a permissions list names everyone who left it or entered it", () => {
  assert.deepEqual(usersToBump(["usr_1", "usr_2"], ["usr_2", "usr_3"]), ["usr_1", "usr_2", "usr_3"]);
  assert.deepEqual(usersToBump(undefined, ["usr_3"]), ["usr_3"]);
  assert.deepEqual(usersToBump(["usr_1"], undefined), ["usr_1"]);
  assert.deepEqual(usersToBump(undefined, undefined), []);
});

test("a dormant grant is the one an administrator's id holds", () => {
  const users = [admin(), user(), user({ id: "usr_00000003", username: "petr" })];
  assert.deepEqual(dormantGrants(users, ["usr_a1b2c3d4", "usr_00000001", "usr_00000003"]), ["usr_00000001"]);
  assert.deepEqual(dormantGrants(users, undefined), []);
  assert.deepEqual(dormantGrants(users, ["usr_ffffffff"]), [], "an id nobody answers to is not dormant, it is dangling");
});

test("a permission bump touches only the named users and leaves the input array alone", () => {
  const users = [admin(), user(), user({ id: "usr_00000003", username: "petr" })];
  const original = structuredClone(users);
  const bumped = bumpPermissions(users, ["usr_a1b2c3d4"]);
  assert.deepEqual(users, original, "the input array is not the one to change");
  assert.notEqual(bumped, users);
  assert.deepEqual(bumped.map((entry) => entry.permissionsVersion), [0, 1, 0]);
  assert.notEqual(bumped[1], users[1], "the bumped record is a copy");
  assert.equal(bumped[0], users[0], "an untouched record is not copied");
  assert.equal(users[1].permissionsVersion, 0, "the input record keeps its version");
});

test("the recovery ledger decides by comparison, not by hashing again", async () => {
  const id = "usr_a1b2c3d4";
  const password = "noveheslo";
  const hash = await hashPassword(password);
  assert.equal(await envResetPending(undefined, id, password), true, "no ledger, nothing has been applied yet");
  assert.equal(await envResetPending({ userId: "usr_00000002", hash }, id, password), true, "another user's ledger");
  assert.equal(await envResetPending({ userId: id, hash }, id, "jineheslo"), true, "the password changed since");
  assert.equal(await envResetPending(envResetApplied(id, hash), id, password), false, "the same reset is already in");
  assert.deepEqual(envResetApplied(id, hash), { userId: id, hash });
});

test("a new user cannot queue onto the NAS but may save to the device", () => {
  assert.deepEqual(newUserPermissions(), { downloadToLibrary: false, downloadToDevice: true });
  assert.deepEqual(emptyUserData(), { prefs: {}, favorites: [], watchlist: {}, progress: {}, watchedSeries: {}, watchedTitles: {} });
});

const singleAccountState = (): MigratableState => ({
  schemaVersion: 2,
  auth: {
    username: "Ondra",
    passwordHash: "scrypt$0f0f$1e1e",
    secret: "tajemstvi",
    isDefault: false,
    revoked: { sid1: 4102444800000 },
  },
  settings: {
    concurrentDownloads: 4,
    uiLanguage: "cs",
    audioLanguage: "cs",
    trackProgress: false,
    tileSize: "large",
    libraryScanPauseOnDownload: true,
  },
  favorites: ["/media/film.mkv"],
  watchlist: { "tt1": { type: "movie", id: "tt1" } },
  progress: { "tt2": { position: 10, duration: 100, title: "Neco" } },
  watchedSeries: { "tt3": { season: 1, episode: 2 } },
  watchedTitles: { "movie:tt3": { finishedAt: "2026-01-01T00:00:00.000Z" } },
});

test("the one account becomes the administrator and its data moves under the user", () => {
  const state = singleAccountState();
  const migration = migrateUsers(state, () => "2026-01-02T03:04:05.000Z");
  assert.equal(migration.migrated, true);
  assert.match(migration.userId ?? "", USER_ID);
  const id = migration.userId ?? "";
  assert.equal(state.users?.length, 1);
  const record = state.users?.[0];
  assert.equal(record?.id, id);
  assert.equal(record?.username, "Ondra", "the record keeps the spelling the user chose");
  assert.equal(record?.passwordHash, "scrypt$0f0f$1e1e", "the password hash is carried over unchanged");
  assert.equal(record?.secret, "tajemstvi", "the secret is carried over unchanged");
  assert.equal(record?.role, "admin");
  assert.deepEqual(record?.permissions, { downloadToLibrary: true, downloadToDevice: true });
  assert.equal(record?.permissionsVersion, 0);
  assert.equal(record?.createdAt, "2026-01-02T03:04:05.000Z");
  assert.deepEqual(record?.revoked, { sid1: 4102444800000 });
  const data = state.userData?.[id];
  assert.deepEqual(data?.favorites, ["/media/film.mkv"]);
  assert.deepEqual(data?.watchlist, { "tt1": { type: "movie", id: "tt1" } });
  assert.deepEqual(data?.progress, { "tt2": { position: 10, duration: 100, title: "Neco" } });
  assert.deepEqual(data?.watchedSeries, { "tt3": { season: 1, episode: 2 } });
  assert.deepEqual(data?.prefs, { uiLanguage: "cs", audioLanguage: "cs", trackProgress: false, tileSize: "large" });
  assert.deepEqual(state.settings, { concurrentDownloads: 4, libraryScanPauseOnDownload: true });
  assert.equal(state.favorites, undefined);
  assert.equal(state.watchlist, undefined);
  assert.equal(state.progress, undefined);
  assert.equal(state.watchedSeries, undefined);
  assert.equal(state.auth, undefined);
  assert.equal(state.schemaVersion, 3);
});

test("a migrated state run again is left byte for byte as it was", () => {
  const state = singleAccountState();
  assert.equal(migrateUsers(state, () => "2026-01-02T03:04:05.000Z").migrated, true);
  const snapshot = structuredClone(state);
  assert.deepEqual(migrateUsers(state, () => "2026-01-02T03:04:05.000Z"), { migrated: false });
  assert.deepEqual(state, snapshot);
});

test("a state with neither an account nor users is left alone", () => {
  const state: MigratableState = { schemaVersion: 1, settings: { uiLanguage: "en", concurrentDownloads: 1 } };
  const snapshot = structuredClone(state);
  assert.deepEqual(migrateUsers(state), { migrated: false });
  assert.deepEqual(state, snapshot);
});

test("an absent personal key is absent from the prefs, and absent maps default to their empty shape", () => {
  const state: MigratableState = {
    auth: { username: "ondra", passwordHash: "scrypt$aa$bb", secret: "tajemstvi" },
    settings: { uiLanguage: "en", concurrentDownloads: 2 },
  };
  const migration = migrateUsers(state, () => "2026-01-02T03:04:05.000Z");
  const data = state.userData?.[migration.userId ?? ""];
  assert.deepEqual(data?.prefs, { uiLanguage: "en" });
  assert.deepEqual(Object.keys(data?.prefs ?? {}).sort(), [...PERSONAL_SETTINGS].filter((key) => key === "uiLanguage"));
  assert.deepEqual(data?.favorites, []);
  assert.deepEqual(data?.watchlist, {});
  assert.deepEqual(data?.progress, {});
  assert.deepEqual(data?.watchedSeries, {});
  assert.equal(state.users?.[0].revoked, undefined, "no revoked sessions to carry over");
});

test("the old admin/admin account is not migrated, so setup still reclaims it", () => {
  const state: MigratableState = {
    schemaVersion: 2,
    auth: { username: "admin", passwordHash: "scrypt$aa$bb", secret: "tajemstvi", isDefault: true },
    settings: { uiLanguage: "cs", concurrentDownloads: 1 },
    progress: { "movie:tt1": { position: 12 } },
  };
  const snapshot = structuredClone(state);
  assert.deepEqual(migrateUsers(state), { migrated: false });
  assert.deepEqual(state, snapshot, "a default account is left for the boot-time removal to throw away");
});

test("a shared change reaches every account's rows, not just the first", () => {
  const state = {
    users: [
      user({ id: "usr_00000001", username: "ada" }),
      user({ id: "usr_00000002", username: "bob" }),
      user({ id: "usr_00000003", username: "carol" }),
    ],
    userData: {
      usr_00000001: { ...emptyUserData(), favorites: ["lib_1/Old"] },
      usr_00000002: { ...emptyUserData(), favorites: ["lib_1/Old", "lib_1/Other"] },
      // Carol has nothing stored yet, which must not stop the sweep reaching the rest.
    } as Record<string, UserData>,
  };

  forEachUserData(state, (data) => {
    data.favorites = data.favorites.map((item) => item === "lib_1/Old" ? "lib_1/New" : item);
  });

  // A renamed file is not one person's: each account stores its own rows against the same
  // path, so reaching only the first leaves the others pointing at something that is gone.
  assert.deepEqual(state.userData.usr_00000001.favorites, ["lib_1/New"]);
  assert.deepEqual(state.userData.usr_00000002.favorites, ["lib_1/New", "lib_1/Other"]);
  assert.deepEqual(state.userData.usr_00000003.favorites, []);
});
