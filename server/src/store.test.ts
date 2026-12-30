import { desktopRecoveryDigest, newDesktopRecoveryKey } from "./desktop-recovery.js";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createSettingsBackup } from "./backup.js";
import {
  appendPendingSignIn,
  defaultInstanceSettings,
  defaultPrefs,
  PENDING_SIGN_IN_CAP,
  publicSettings,
  Store,
  type StoredSourceProfile,
} from "./store.js";
import { automaticMetadataEnabled } from "./libraries.js";
import { openAppDatabase } from "./storage/app-database.js";
import type { AddonRecord } from "./types.js";
import { PERSONAL_SETTINGS } from "./users.js";
import { verifyPassword } from "./auth.js";
import { defaultTemplateParameters, rulesForPreset, SOURCE_PROFILE_IDS } from "./source-profiles.js";

const legacyAddon = () => ({
  key: "provider-1", manifestUrl: "https://example.com/manifest.json", role: "source" as const,
  enabled: true, addedAt: "2026-01-01T00:00:00.000Z", manifest: { id: "test", name: "Test", version: "1" },
});

const addon = (downloadSettings: AddonRecord["downloadSettings"]): AddonRecord => ({
  ...legacyAddon(), globalSearch: true, downloadSettings,
});

test("pending sign-ins round-trip, stay capped, and never enter settings backups", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "stremio-store-pending-sign-ins-"));
  try {
    const store = new Store(directory);
    await store.load();
    await store.update((state) => {
      for (let index = 1; index <= PENDING_SIGN_IN_CAP + 1; index += 1) {
        appendPendingSignIn(state, {
          id: `marker-${index}`,
          userId: "usr_00000001",
          at: 1_800_000_000_000 + index,
          ...(index % 2 === 0 ? { source: "203.0.113.8" } : {}),
          device: "Chrome · Windows",
        });
      }
    });
    assert.equal(store.pendingSignIns().length, PENDING_SIGN_IN_CAP);
    assert.equal(store.pendingSignIns()[0]?.id, "marker-2");

    const reopened = new Store(directory);
    await reopened.load();
    assert.deepEqual(reopened.pendingSignIns(), store.pendingSignIns());

    // A file written by anything else with more markers than the cap is trimmed on load too.
    const statePath = path.join(directory, "state.json");
    const onDisk = JSON.parse(await readFile(statePath, "utf8")) as { pendingSignIns: unknown[] };
    onDisk.pendingSignIns = Array.from({ length: PENDING_SIGN_IN_CAP + 6 }, (_value, index) => ({
      id: `disk-${index}`, userId: "usr_00000001", at: 1_800_000_000_000 + index, device: "Chrome · Windows",
    }));
    await writeFile(statePath, JSON.stringify(onDisk));
    const trimmed = new Store(directory);
    await trimmed.load();
    assert.equal(trimmed.pendingSignIns().length, PENDING_SIGN_IN_CAP);
    assert.equal(trimmed.pendingSignIns()[0]?.id, "disk-6");

    const backup = createSettingsBackup({ ...reopened.settings(), ...reopened.prefs(undefined) }, reopened.addons());
    assert.equal("pendingSignIns" in backup, false);
    assert.equal(JSON.stringify(backup).includes("pendingSignIns"), false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("recovery policy cleanup markers commit with the credential, round-trip, and stay out of backups", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "stremio-store-policy-cleanup-"));
  try {
    const writes: string[] = [];
    const store = new Store(directory, directory, {
      writeState: async (file, data) => {
        writes.push(data);
        await writeFile(file, data, { mode: 0o600 });
      },
    });
    await writeFile(path.join(directory, "state.json"), JSON.stringify({
      ...beforeAccounts(),
      settings: { concurrentDownloads: 1 },
    }));
    await store.load();
    const userBefore = store.users()[0]!;
    const writesBeforeReset = writes.length;

    const reset = await store.resetPasswordFromEnv(userBefore.username, "operator-long-password", {
      policyCleanup: true,
    });

    assert.equal(reset.outcome, "reset");
    if (reset.outcome !== "reset") return;
    assert.ok(reset.cleanup);
    assert.equal(writes.length, writesBeforeReset + 1);
    const committed = JSON.parse(writes.at(-1)!) as {
      users: Array<{ passwordHash: string }>;
      pendingPolicyCleanups: unknown[];
    };
    assert.notEqual(committed.users[0]?.passwordHash, userBefore.passwordHash);
    assert.deepEqual(committed.pendingPolicyCleanups, [reset.cleanup]);

    const reopened = new Store(directory);
    await reopened.load();
    assert.deepEqual(reopened.pendingPolicyCleanups(), [reset.cleanup]);
    const backup = createSettingsBackup({ ...reopened.settings(), ...reopened.prefs(undefined) }, reopened.addons());
    assert.equal("pendingPolicyCleanups" in backup, false);
    assert.equal(JSON.stringify(backup).includes("pendingPolicyCleanups"), false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("an old addon state migrates to the default save rules", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "stremio-store-"));
  try {
    await writeFile(path.join(directory, "state.json"), JSON.stringify({ addons: [legacyAddon()], defaultsInstalled: true, settings: {} }));
    const store = new Store(directory); await store.load();
    assert.deepEqual(store.addons()[0].downloadSettings, {
      movie: { subfolder: "", layout: "structured" }, series: { subfolder: "", layout: "structured" },
    });
    // The personal keys have no account to live under yet, so the defaults answer.
    assert.equal(store.prefs(undefined).tileSize, "medium");
    assert.equal(store.prefs(undefined).catalogTileShape, "poster");
    assert.equal(store.prefs(undefined).libraryTileShape, "poster");
    assert.equal(store.prefs(undefined).homeTileShape, "wide");
    assert.equal(store.prefs(undefined).startView, "home");
    assert.equal(store.prefs(undefined).libraryShelf, "resume");
    assert.equal(store.settings().realDebridToken, "");
    assert.equal(store.prefs(undefined).downloadTitleLanguage, "ui");
    assert.equal(store.addons()[0].globalSearch, true);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("the cold state copy stays byte-identical without cloning the whole state", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "stremio-store-cold-"));
  try {
    const store = new Store(directory);
    const internals = store as unknown as { state: Record<string, unknown>; coldJson(): string };
    internals.state.userData = {
      usr_00000002: {
        prefs: { uiLanguage: "cs" },
        favorites: ["lib_00000001/Film.mkv"],
        watchlist: { "movie:tt2": { type: "movie", id: "tt2", name: "Two", addedAt: "2026-01-02T00:00:00.000Z" } },
        progress: { "movie:tt2": { position: 20, duration: 100, title: "Two", updatedAt: "2026-01-02T00:00:00.000Z" } },
        watchedSeries: { "series:tt3": { name: "Three", season: 1, episode: 2, updatedAt: "2026-01-02T00:00:00.000Z" } },
        watchedTitles: { "movie:tt2": { finishedAt: "2026-01-02T00:00:00.000Z" } },
        titleStatus: { "movie:tt2": { status: "planned", updatedAt: "2026-01-02T00:00:00.000Z", ids: ["tt2"] } },
        remoteMedia: { "remote:a": { position: 10 } },
      },
      usr_00000001: {
        prefs: { libraryTileShape: "wide" },
        favorites: [],
        watchlist: {},
        progress: {},
        watchedSeries: {},
        watchedTitles: {},
      },
    };
    internals.state.personalPending = [["usr_00000001", "progress", "movie:tt1", null]];

    const oracleState = structuredClone(internals.state);
    for (const data of Object.values(oracleState.userData as Record<string, Record<string, unknown>>)) {
      for (const domain of ["progress", "watchedSeries", "watchedTitles", "watchlist", "titleStatus", "remoteMedia", "favorites"]) delete data[domain];
    }
    delete oracleState.personalPending;
    assert.equal(internals.coldJson(), JSON.stringify(oracleState, null, 2));

    delete internals.state.userData;
    const withoutUserData = structuredClone(internals.state);
    delete withoutUserData.personalPending;
    assert.equal(internals.coldJson(), JSON.stringify(withoutUserData, null, 2));
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("a library record written before the automatic switch still reads as on after a reload", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "stremio-store-"));
  try {
    await writeFile(path.join(directory, "state.json"), JSON.stringify({
      addons: [], defaultsInstalled: true, settings: {},
      libraries: [{
        id: "lib_ab12cd34", name: "Filmy", type: "movie", root: path.join(directory, "media"),
        enabled: true, order: 0, addedAt: "2026-01-01T00:00:00.000Z", writeArtwork: false,
      }],
    }));
    const store = new Store(directory);
    await store.load();
    assert.equal(store.libraries()[0]!.autoScanMetadata, undefined, "the load does not invent the field");
    assert.equal(automaticMetadataEnabled(store.libraries()[0]!), true, "and an absent switch means on");
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("an addon's own rules survive a save and a reload", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "stremio-store-"));
  try {
    const first = new Store(directory); await first.load();
    await first.update((state) => state.addons.push(addon({
      movie: { subfolder: "Webshare/Filmy", layout: "flat" },
      series: { subfolder: "Webshare/Seriály", layout: "structured" },
    })));
    const second = new Store(directory); await second.load();
    assert.deepEqual(second.addons()[0].downloadSettings, {
      movie: { subfolder: "Webshare/Filmy", layout: "flat" },
      series: { subfolder: "Webshare/Seriály", layout: "structured" },
    });
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("the Real-Debrid token stays on disk and is stripped from the public view", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "stremio-store-"));
  try {
    const first = new Store(directory); await first.load();
    await first.update((state) => { state.settings.realDebridToken = "rd-secret"; });
    const second = new Store(directory); await second.load();
    assert.equal(second.settings().realDebridToken, "rd-secret");
    const published = publicSettings(second.settings());
    assert.equal(published.realDebridConfigured, true);
    assert.equal("realDebridToken" in published, false);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("an install from before the interface was translated keeps Czech, personal keys and all", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "stremio-store-"));
  try {
    await writeFile(path.join(directory, "state.json"), JSON.stringify({
      addons: [], defaultsInstalled: true, settings: { concurrentDownloads: 2, audioLanguage: "cs" },
      auth: { username: "Ondra", passwordHash: "scrypt$aa$bb", secret: "tajemstvi" },
    }));
    const store = new Store(directory); await store.load();
    const [user] = store.users();
    // `migrate` runs before `migrateUsers`, so the Czech default lands on the flat settings
    // and travels into the account with the rest of the personal keys.
    assert.equal(store.prefs(user?.id).uiLanguage, "cs");
    assert.equal(store.prefs(user?.id).audioLanguage, "cs", "the value the state already had wins");
    assert.equal("uiLanguage" in store.settings(), false, "and nothing personal is left on the instance");
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("a fresh install starts in English", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "stremio-store-"));
  try {
    const store = new Store(directory); await store.load();
    assert.equal(store.users().length, 0);
    assert.equal(store.prefs(undefined).uiLanguage, "en");
    assert.equal(store.prefs(undefined).audioLanguage, "en");
    assert.equal(store.prefs(undefined).subtitleLanguage, "en");
    assert.equal(store.prefs(undefined).downloadTitleLanguage, "ui");
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("the download-rule presets seed once and deleted presets stay deleted", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "stremio-store-profiles-"));
  try {
    const file = path.join(directory, "state.json");
    const first = new Store(directory);
    await first.load();
    assert.deepEqual(
      first.sourceProfiles().map((profile) => [profile.id, profile.template, profile.revision]),
      [
        [SOURCE_PROFILE_IDS.balanced, "rules", 1],
        [SOURCE_PROFILE_IDS.best, "rules", 1],
        [SOURCE_PROFILE_IDS.smaller, "rules", 1],
        [SOURCE_PROFILE_IDS.myLanguage, "rules", 1],
        [SOURCE_PROFILE_IDS.uhd, "rules", 1],
        [SOURCE_PROFILE_IDS.maximum, "rules", 1],
      ],
    );
    await assert.rejects(readFile(file, "utf8"));

    await first.update((state) => { state.settings.addonRefreshHours = 7; });
    const persisted = JSON.parse(await readFile(file, "utf8")) as { sourceProfiles?: StoredSourceProfile[] };
    assert.equal(persisted.sourceProfiles?.length, 6);

    const second = new Store(directory);
    await second.load();
    assert.deepEqual(second.sourceProfiles(), first.sourceProfiles());
    const bytes = await readFile(file, "utf8");
    const third = new Store(directory);
    await third.load();
    assert.equal(await readFile(file, "utf8"), bytes);

    await third.update((state) => {
      state.sourceProfiles = state.sourceProfiles?.filter((profile) => profile.id !== SOURCE_PROFILE_IDS.balanced);
      state.deletedSourceProfileIds = [SOURCE_PROFILE_IDS.balanced];
    });
    const fourth = new Store(directory);
    await fourth.load();
    assert.equal(fourth.sourceProfiles().some((profile) => profile.id === SOURCE_PROFILE_IDS.balanced), false);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("only the untouched language preset gains SD support, once", async (t) => {
  for (const [revision, limit, migrate] of [[1, 4, true], [2, 4, false], [1, 6, false]] as const) {
    const directory = await mkdtemp(path.join(os.tmpdir(), "stremio-store-language-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const first = new Store(directory);
    await first.load();
    await first.update((state) => {
      const row = state.sourceProfiles!.find((item) => item.id === SOURCE_PROFILE_IDS.myLanguage)!;
      row.revision = revision;
      const rules = rulesForPreset("myLanguage");
      rules.resolution.min = 720;
      rules.sizeGb.episode.max = limit;
      row.parameters = rules;
    });
    const updated = new Store(directory);
    await updated.load();
    const profile = updated.sourceProfiles().find((item) => item.id === SOURCE_PROFILE_IDS.myLanguage)!;
    assert.equal(profile.revision, migrate ? 2 : revision);
    assert.deepEqual(profile.parameters, migrate ? rulesForPreset("myLanguage")
      : first.sourceProfiles().find((item) => item.id === profile.id)!.parameters);
    const restarted = new Store(directory);
    await restarted.load();
    assert.deepEqual(restarted.sourceProfiles(), updated.sourceProfiles());
  }
});

test("upgrading adds 4K once, keeps edited drafts and respects later deletions", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "stremio-store-4k-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const first = new Store(directory);
  await first.load();
  const old = first.sourceProfiles().slice(0, 4);
  const { nameKey, ...original } = first.sourceProfiles()[5]!;
  const draft = { ...original, id: "7d429129-3be3-4e78-a4fa-3e518b752e33", name: "4K Maximum", revision: 3, parameters: old[1]!.parameters };
  await first.update((state) => { state.sourceProfiles = [...old, draft]; });
  const upgraded = new Store(directory);
  await upgraded.load();
  const rows = upgraded.sourceProfiles();
  assert.deepEqual(rows.slice(0, 4), old);
  assert.equal(rows[4]?.id, SOURCE_PROFILE_IDS.uhd);
  assert.deepEqual(rows.slice(5), [draft]);
  const persisted = JSON.parse(await readFile(path.join(directory, "state.json"), "utf8"));
  assert.deepEqual(persisted.sourceProfiles, rows);
  await upgraded.update((state) => {
    state.sourceProfiles = [...old];
    state.deletedSourceProfileIds!.push(SOURCE_PROFILE_IDS.uhd, draft.id);
  });
  const restarted = new Store(directory);
  await restarted.load();
  assert.deepEqual(restarted.sourceProfiles(), old);
});

test("invalid and duplicate stored source profiles are dropped and missing built-ins are restored", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "stremio-store-profile-repair-"));
  try {
    const duplicate: StoredSourceProfile = {
      id: "7d429129-3be3-4e78-a4fa-3e518b752e33",
      revision: 1,
      template: "travel",
      name: "Duplicate",
      parameters: defaultTemplateParameters("travel"),
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    await writeFile(path.join(directory, "state.json"), JSON.stringify({
      addons: [],
      defaultsInstalled: false,
      settings: {},
      sourceProfiles: [
        duplicate,
        { ...duplicate, name: "Dropped duplicate" },
        {
          ...duplicate,
          id: "be5dc85d-7495-426b-9a99-e12f6ee2cfb3",
          name: "Invalid",
          parameters: { ...defaultTemplateParameters("travel"), unexpected: true },
        },
      ],
    }));

    const store = new Store(directory);
    await store.load();
    assert.deepEqual(
      store.sourceProfiles().map((profile) => profile.name ?? profile.nameKey),
      [
        "Duplicate",
        "rules.preset.balanced",
        "rules.preset.best",
        "rules.preset.smaller",
        "rules.preset.myLanguage",
        "rules.preset.uhd",
        "rules.preset.maximum",
      ],
    );
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("the Stage 3 catalogue migrates once to six rule presets", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "stremio-store-rules-migration-"));
  const variantId = "7d429129-3be3-4e78-a4fa-3e518b752e33";
  const now = "2026-01-01T00:00:00.000Z";
  const user = (id: string, username: string) => ({
    id, username, passwordHash: "scrypt$aa$bb", secret: `secret-${id}`, role: "user",
    createdAt: now, permissions: { downloadToLibrary: true, downloadToDevice: false },
    permissionsVersion: 0,
  });
  try {
    await writeFile(path.join(directory, "state.json"), JSON.stringify({
      addons: [],
      defaultsInstalled: true,
      settings: {},
      users: [user("usr_00000001", "one"), user("usr_00000002", "two")],
      userData: {
        usr_00000001: {
          prefs: { downloadSourceProfile: SOURCE_PROFILE_IDS.travel },
          favorites: [], watchlist: {}, progress: {}, watchedSeries: {}, watchedTitles: {},
        },
        usr_00000002: {
          prefs: { downloadSourceProfile: SOURCE_PROFILE_IDS.providerPriority },
          favorites: [], watchlist: {}, progress: {}, watchedSeries: {}, watchedTitles: {},
        },
      },
      sourceProfiles: [
        {
          id: SOURCE_PROFILE_IDS.recommended,
          revision: 1,
          template: "recommended",
          nameKey: "sourceProfile.recommended",
          createdAt: now,
          updatedAt: now,
        },
        {
          id: SOURCE_PROFILE_IDS.providerPriority,
          revision: 1,
          template: "providerPriority",
          nameKey: "sourceProfile.providerPriority",
          parameters: defaultTemplateParameters("providerPriority"),
          createdAt: now,
          updatedAt: now,
        },
        {
          id: SOURCE_PROFILE_IDS.travel,
          revision: 1,
          template: "travel",
          nameKey: "sourceProfile.travel",
          parameters: defaultTemplateParameters("travel"),
          createdAt: now,
          updatedAt: now,
        },
        {
          id: variantId,
          revision: 3,
          template: "travel",
          name: "Road downloads",
          parameters: defaultTemplateParameters("travel"),
          createdAt: now,
          updatedAt: now,
        },
      ],
    }));

    const first = new Store(directory);
    await first.load();
    assert.deepEqual(
      first.sourceProfiles().map((profile) => profile.id).sort(),
      [
        SOURCE_PROFILE_IDS.balanced,
        SOURCE_PROFILE_IDS.best,
        SOURCE_PROFILE_IDS.smaller,
        SOURCE_PROFILE_IDS.myLanguage,
        SOURCE_PROFILE_IDS.uhd,
        SOURCE_PROFILE_IDS.maximum,
        variantId,
      ].sort(),
    );
    assert.deepEqual(
      first.sourceProfiles().find((profile) => profile.id === variantId),
      {
        id: variantId,
        revision: 4,
        template: "rules",
        name: "Road downloads",
        parameters: {
          addons: { scope: "all", order: "viewer" },
          torrents: false,
          resolution: { min: 480, max: null },
          audio: { mode: "prefer", language: "mine", fallback: null },
          subtitles: "ifAvailable",
          subtitleLanguage: "mine",
          sizeGb: {
            episode: { min: null, max: null },
            movie: { min: null, max: null },
          },
          skipCinema: false,
          videoAvoid: [],
          preference: ["language", "smaller", "addonOrder"],
        },
        createdAt: now,
        updatedAt: first.sourceProfiles().find((profile) => profile.id === variantId)?.updatedAt,
      },
    );
    for (const id of [
      SOURCE_PROFILE_IDS.recommended,
      SOURCE_PROFILE_IDS.providerPriority,
      SOURCE_PROFILE_IDS.travel,
    ]) assert.ok(first.deletedSourceProfileIds().includes(id));
    assert.equal(first.prefs("usr_00000001").downloadSourceProfile, SOURCE_PROFILE_IDS.smaller);
    assert.equal(first.prefs("usr_00000002").downloadSourceProfile, SOURCE_PROFILE_IDS.balanced);

    const bytes = await readFile(path.join(directory, "state.json"), "utf8");
    const second = new Store(directory);
    await second.load();
    assert.equal(await readFile(path.join(directory, "state.json"), "utf8"), bytes);
    assert.equal(second.sourceProfiles().find((profile) => profile.id === variantId)?.revision, 4);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("legacy variants migrate safely and a dropped variant clears every default that names it", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "stremio-store-provider-migration-"));
  const providerVariant = "b14dc73e-c131-45ca-a8d8-a9c70e45a288";
  const brokenVariant = "d957f2bf-93ab-4742-8e81-90963a9c1939";
  const user = "usr_00000001";
  const now = "2026-01-01T00:00:00.000Z";
  try {
    await writeFile(path.join(directory, "state.json"), JSON.stringify({
      addons: [],
      defaultsInstalled: true,
      settings: {},
      users: [{
        id: user,
        username: "owner",
        passwordHash: "scrypt$aa$bb",
        secret: "secret",
        role: "admin",
        createdAt: now,
        permissions: { downloadToLibrary: true, downloadToDevice: true },
        permissionsVersion: 0,
      }],
      userData: {
        [user]: {
          prefs: {
            downloadSourceProfile: brokenVariant,
            followSourceProfile: brokenVariant,
          },
          favorites: [], watchlist: {}, progress: {}, watchedSeries: {}, watchedTitles: {},
        },
      },
      sourceProfiles: [
        {
          id: providerVariant,
          revision: 1,
          template: "providerPriority",
          name: "Provider first",
          parameters: defaultTemplateParameters("providerPriority"),
          createdAt: now,
          updatedAt: now,
        },
        {
          id: brokenVariant,
          revision: 1,
          template: "providerPriority",
          name: "Broken",
          parameters: {
            ...defaultTemplateParameters("providerPriority"),
            subtitleMode: "unsupported",
          },
          createdAt: now,
          updatedAt: now,
        },
      ],
    }));

    const store = new Store(directory);
    await store.load();
    const migrated = store.sourceProfiles().find((profile) => profile.id === providerVariant);
    assert.equal(migrated?.template, "rules");
    assert.equal(migrated?.parameters && "subtitles" in migrated.parameters
      ? migrated.parameters.subtitles
      : undefined, "ifAvailable");
    assert.equal(store.sourceProfiles().some((profile) => profile.id === brokenVariant), false);
    assert.equal(Object.hasOwn(store.prefs(user), "downloadSourceProfile"), false);
    assert.equal(Object.hasOwn(store.prefs(user), "followSourceProfile"), false);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("a stored language survives a reload", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "stremio-store-"));
  try {
    const first = new Store(directory); await first.load();
    await first.update((state) => {
      state.users = [{ id: "usr_00000001", username: "owner", passwordHash: "scrypt$aa$bb", secret: "tajemstvi", role: "admin", createdAt: "2026-01-01T00:00:00.000Z", permissions: { downloadToLibrary: true, downloadToDevice: true }, permissionsVersion: 0 }];
      state.userData = { usr_00000001: { prefs: {}, favorites: [], watchlist: {}, progress: {}, watchedSeries: {}, watchedTitles: {} } };
    });
    await first.update((state) => { state.userData!.usr_00000001!.prefs.uiLanguage = "cs"; });
    const second = new Store(directory); await second.load();
    assert.equal(second.prefs("usr_00000001").uiLanguage, "cs");
    assert.equal(second.prefs("usr_00000001").subtitleLanguage, "en", "the rest comes from the defaults");
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("a change whose write fails is taken back, and the next write lands on its own", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "stremio-store-"));
  try {
    const store = new Store(directory); await store.load();
    // A directory where state.json.tmp belongs: the write cannot happen, so the change is refused.
    await mkdir(path.join(directory, "state.json.tmp"));
    await assert.rejects(store.update((state) => { state.settings.logLevel = "DEBUG"; }));
    assert.equal(store.settings().logLevel, undefined, "the refused change is not left in memory");

    await rm(path.join(directory, "state.json.tmp"), { recursive: true });
    await store.update((state) => { state.settings.addonRefreshHours = 6; });

    const reloaded = new Store(directory); await reloaded.load();
    assert.equal(reloaded.settings().logLevel, undefined, "the change nobody could save never reached the disk");
    assert.equal(reloaded.settings().addonRefreshHours, 6);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("a write queued before a failing one still lands, and the one after it lands without it", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "stremio-store-"));
  // A failing writer, rather than a directory at state.json.tmp: the writes here queue up and
  // only the middle one may fail, which the directory trick cannot tell apart.
  const store = new Store(directory, undefined, {
    writeState: async (file, data) => {
      if (data.includes('"DEBUG"')) throw Object.assign(new Error("no space left"), { code: "ENOSPC" });
      await writeFile(file, data, { mode: 0o600 });
    },
  });
  try {
    await store.load();
    const first = store.update((state) => { state.settings.concurrentDownloads = 3; });
    const second = store.update((state) => { state.settings.logLevel = "DEBUG"; });
    const third = store.update((state) => { state.settings.addonRefreshHours = 6; });
    await first;
    await assert.rejects(second);
    await third;

    assert.equal(store.settings().concurrentDownloads, 3, "the change before the failure is in memory");
    assert.equal(store.settings().logLevel, undefined, "the failed change is not left in memory");
    assert.equal(store.settings().addonRefreshHours, 6, "the change after the failure is there too");

    const reloaded = new Store(directory); await reloaded.load();
    assert.equal(reloaded.settings().concurrentDownloads, 3, "the earlier change reached the disk");
    assert.equal(reloaded.settings().logLevel, undefined, "the failed change never did");
    assert.equal(reloaded.settings().addonRefreshHours, 6, "the later change did");
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("two awaited updates in a row both land", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "stremio-store-"));
  try {
    const store = new Store(directory); await store.load();
    await store.update((state) => { state.settings.concurrentDownloads = 2; });
    await store.update((state) => { state.settings.addonRefreshHours = 6; });

    const reloaded = new Store(directory); await reloaded.load();
    assert.equal(reloaded.settings().concurrentDownloads, 2);
    assert.equal(reloaded.settings().addonRefreshHours, 6);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("the personal settings are the keys PERSONAL_SETTINGS names, both ways round", () => {
  const prefs = defaultPrefs();
  const keys = Object.keys(prefs).sort();
  const listed = [...PERSONAL_SETTINGS].sort();
  // Legacy page-size keys stay personal so saved values can be migrated; none has a default.
  // Optional personal choices stay absent until the person makes them.
  const optional: string[] = ["homeLayout", "downloadSourceProfile", "followSourceProfile", "defaultRulesProfileId", "catalogTileSize", "libraryTileSize", "favoritesTileSize", "resumeTileSize", "followingTileSize", "subtitleStyle", "subtitleStyleHdr", "subtitleAutoSync", "askUnderstood", "styledSubtitles", "remoteQuality", "streamSortAway"];
  assert.deepEqual([...new Set([...keys, ...optional])].sort(), listed);
  const defaults = new Set(keys);
  for (const key of PERSONAL_SETTINGS) {
    if (!defaults.has(key)) {
      assert.ok(optional.includes(key), `${key} is treated as personal but has no default`);
      continue;
    }
    assert.equal(key in defaultInstanceSettings(), false, `${key} belongs to a person, not to the instance`);
  }
});

test("page tile shapes are independent and old shared library shape seeds their defaults", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "stremio-prefs-"));
  try {
  const store = new Store(dir);
  await store.load();
  const user = { id: "usr_00000001", username: "person", role: "admin" as const, passwordHash: "", secret: "secret", createdAt: "", permissions: { downloadToLibrary: true, downloadToDevice: true }, permissionsVersion: 0 };
  await store.update((state) => {
    state.users = [user];
    state.userData = { [user.id]: { prefs: { libraryTileShape: "wide" }, favorites: [], watchlist: {}, progress: {}, watchedSeries: {}, watchedTitles: {} } };
  });
  const migrated = store.prefs(user.id);
  assert.equal(migrated.favoritesTileShape, "wide");
  assert.equal(migrated.resumeTileShape, "wide");
  assert.equal(migrated.followingTileShape, "wide");
  await store.update((state) => { state.userData![user.id]!.prefs.favoritesTileShape = "poster"; });
  assert.equal(store.prefs(user.id).favoritesTileShape, "poster");
  assert.equal(store.prefs(user.id).resumeTileShape, "wide");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

/** A realistic file from the release before this one: one account, the four personal maps
 *  beside it and every setting -- both halves -- in one flat object. */
const beforeAccounts = () => ({
  schemaVersion: 2,
  addons: [],
  defaultsInstalled: true,
  settings: {
    concurrentDownloads: 3, parallelPerProvider: 2, downloadSegments: 4,
    libraryAutoScan: false, libraryScanPauseOnDownload: true, secureMode: false, addonRefreshHours: 6,
    defaultMovieLibrary: "lib_00000001", defaultSeriesLibrary: "",
    realDebridToken: "rd-secret", tmdbApiKey: "tmdb-key",
    uiLanguage: "cs", audioLanguage: "cs", subtitleLanguage: "de", downloadTitleLanguage: "en",
    mergeByName: false, streamSort: "size-desc", trackProgress: false, showResumeRow: false,
    catalogTileSize: "large", libraryTileSize: "compact", catalogTileShape: "wide", libraryTileShape: "poster",
  },
  auth: { username: "Ondra", passwordHash: "scrypt$0f0f$1e1e", secret: "tajemstvi", isDefault: false, revoked: { sid1: 4102444800000 } },
  favorites: ["lib_00000001/Film.mkv"],
  watchlist: { "movie:tt2": { type: "movie", id: "tt2", name: "Watch", poster: "img:watch", addedAt: "2026-01-04T00:00:00.000Z" } },
  progress: {
    "file:lib_00000001/Film.mkv": {
      position: 120, duration: 600, title: "Film", path: "lib_00000001/Film.mkv", poster: "img:poster", addonKey: "cinemeta",
      series: { id: "tt1", name: "Show", season: 1, episode: 2 }, updatedAt: "2026-01-02T00:00:00.000Z",
    },
  },
  watchedSeries: { tt1: { name: "Show", poster: "img:show", addonKey: "cinemeta", season: 1, episode: 4, updatedAt: "2026-01-03T00:00:00.000Z" } },
});

test("a state without addonOrders loads and saves without gaining the field", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "stremio-store-addon-orders-"));
  try {
    const file = path.join(directory, "state.json");
    await writeFile(file, JSON.stringify(beforeAccounts()));
    const store = new Store(directory);
    await store.load();
    assert.equal(store.addonOrders(), undefined);

    await store.update((state) => { state.addonsRefreshedAt = "2026-01-05T00:00:00.000Z"; });
    const saved = JSON.parse(await readFile(file, "utf8")) as {
      addonOrders?: unknown;
      userData: Record<string, { addonOrders?: unknown }>;
    };
    assert.equal("addonOrders" in saved, false);
    assert.equal(Object.values(saved.userData).some((data) => "addonOrders" in data), false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a state from before the accounts shape migrates and the owner finds their data again", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "stremio-store-"));
  try {
    const file = path.join(directory, "state.json");
    await writeFile(file, JSON.stringify(beforeAccounts()));
    const store = new Store(directory); await store.load();
    assert.equal(store.users().length, 1, "the install still has exactly one account, the administrator");
    const user = store.users()[0]!;
    assert.equal(user.username, "Ondra");
    assert.equal(user.role, "admin");
    assert.deepEqual(user.permissions, { downloadToLibrary: true, downloadToDevice: true });
    assert.equal(user.passwordHash, "scrypt$0f0f$1e1e", "the password is carried over untouched");
    assert.equal(user.secret, "tajemstvi", "and so is the secret the sessions are signed with");
    assert.deepEqual(user.revoked, { sid1: 4102444800000 });
    // Read back through the accessors, not off the shape: this is what the interface sees.
    assert.deepEqual(store.userData(user.id).favorites, ["lib_00000001/Film.mkv"]);
    assert.deepEqual(store.userData(user.id).watchlist, beforeAccounts().watchlist);
    assert.deepEqual(store.userData(user.id).progress, beforeAccounts().progress);
    assert.deepEqual(store.userData(user.id).watchedSeries, beforeAccounts().watchedSeries);
    assert.deepEqual(store.userData(user.id).watchedTitles, {});
    assert.equal(store.prefs(user.id).uiLanguage, "cs");
    assert.equal(store.prefs(user.id).audioLanguage, "cs");
    assert.equal(store.prefs(user.id).subtitleLanguage, "de");
    assert.equal(store.prefs(user.id).downloadTitleLanguage, "en");
    assert.equal(store.prefs(user.id).mergeByName, false);
    assert.equal(store.prefs(user.id).streamSort, "size-desc");
    assert.equal(store.prefs(user.id).trackProgress, false);
    assert.equal(store.prefs(user.id).showResumeRow, false);
    assert.equal(store.prefs(user.id).tileSize, "compact");
    assert.equal(store.prefs(user.id).catalogTileShape, "wide");
    assert.equal(store.prefs(user.id).libraryTileShape, "poster");
    assert.equal(store.prefs(user.id).homeTileShape, "wide", "a preference the state predates answers its default");
    assert.equal(store.prefs(user.id).startView, "home", "the start page defaults to Home");
    assert.equal(store.prefs(user.id).libraryShelf, "resume", "the library shelf defaults to Continue");
    // The instance keeps its own half exactly as it was.
    assert.deepEqual(store.settings(), {
      concurrentDownloads: 3, parallelPerProvider: 2, downloadSegments: 4,
      libraryAutoScan: false, libraryScanPauseOnDownload: true, secureMode: false, addonRefreshHours: 6,
      defaultMovieLibrary: "lib_00000001", defaultSeriesLibrary: "",
      realDebridToken: "rd-secret", tmdbApiKey: "tmdb-key",
    });
    // And the file is the new shape, with nothing of the old one left beside it.
    const saved = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
    assert.equal(saved.schemaVersion, 3);
    assert.equal(saved.auth, undefined);
    assert.equal(saved.favorites, undefined);
    assert.equal(saved.progress, undefined);
    assert.equal(saved.watchlist, undefined);
    assert.equal(saved.watchedSeries, undefined);
    assert.equal((saved.users as Array<{ id: string }>)[0]?.id, user.id);
    assert.deepEqual(Object.keys(saved.userData as Record<string, unknown>), [user.id]);
    // Loading what the migration wrote changes nothing more.
    const written = await readFile(file, "utf8");
    const again = new Store(directory); await again.load();
    assert.equal(again.users().length, 1);
    assert.deepEqual(again.prefs(user.id), store.prefs(user.id));
    assert.deepEqual(again.userData(user.id).progress, store.userData(user.id).progress);
    assert.equal("uiLanguage" in again.settings(), false, "a migrated state does not read as a pre-i18n one");
    assert.equal(await readFile(file, "utf8"), written, "a migrated state is left byte for byte as it was");
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("the operator's password reset reports all three outcomes and removes a factor", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "stremio-store-"));
  try {
    const file = path.join(directory, "state.json");
    await writeFile(file, JSON.stringify({
      ...beforeAccounts(),
      settings: { concurrentDownloads: 1 },
    }));
    const first = new Store(directory); await first.load();
    const id = first.users()[0]!.id;
    const hashBefore = first.users()[0]!.passwordHash;
    await first.update((state) => {
      state.users = (state.users ?? []).map((user) => user.id === id ? {
        ...user,
        mustChangePassword: true,
        unlock: "none" as const,
        twoFactor: {
          enabledAt: "2026-01-01T00:00:00.000Z",
          apps: [{
            id: "tfa_00000001",
            name: "",
            secret: "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP",
            addedAt: "2026-01-01T00:00:00.000Z",
            lastStep: 1,
          }],
          recovery: ["a".repeat(64)],
        },
      } : user);
    });

    await assert.rejects(first.resetPasswordFromEnv("Ondra", "Password1234"), /less common/);
    const applied = await first.resetPasswordFromEnv("Ondra", "nove-dlouhe-heslo");
    assert.equal(first.users()[0]!.unlock, "password", "a reset never leaves an account that opens with nothing");
    assert.equal(applied.outcome, "reset");
    if (applied.outcome !== "reset") return;
    assert.equal(applied.user.id, id, "the reset answers the account as it was before the change");
    assert.equal(applied.hadTwoFactor, true);
    const reset = first.users()[0]!;
    assert.ok(await verifyPassword("nove-dlouhe-heslo", reset.passwordHash));
    assert.equal(reset.twoFactor, undefined);
    assert.equal(reset.mustChangePassword, false);
    assert.deepEqual(reset.revoked, {});
    const rotated = reset.secret;
    assert.notEqual(rotated, "tajemstvi", "the secret is rotated, so every session signed before it stops working");
    assert.deepEqual(first.envReset()?.userId, id);
    assert.notEqual(reset.passwordHash, hashBefore);

    const second = new Store(directory); await second.load();
    const repeated = await second.resetPasswordFromEnv("Ondra", "nove-dlouhe-heslo");
    assert.equal(repeated.outcome, "already-applied");
    if (repeated.outcome === "already-applied") assert.equal(repeated.user.id, id);
    assert.equal(second.users()[0]!.passwordHash, first.users()[0]!.passwordHash);
    assert.equal(second.users()[0]!.secret, rotated);

    const third = new Store(directory); await third.load();
    const changed = await third.resetPasswordFromEnv("Ondra", "jine-dlouhe-heslo");
    assert.equal(changed.outcome, "reset");
    if (changed.outcome === "reset") {
      assert.equal(changed.user.id, id);
      assert.equal(changed.hadTwoFactor, false);
    }
    assert.ok(await verifyPassword("jine-dlouhe-heslo", third.users()[0]!.passwordHash));

    const fourth = new Store(directory); await fourth.load();
    assert.deepEqual(await fourth.resetPasswordFromEnv("nikdo", "dalsi-heslo"), { outcome: "unknown-account" });
    assert.deepEqual(await fourth.resetPasswordFromEnv(undefined, "dalsi-heslo"), { outcome: "unknown-account" });
    assert.equal(fourth.users()[0]!.passwordHash, third.users()[0]!.passwordHash);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("a desktop recovery reuses the applied value without changing the ledger", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "stremio-store-"));
  try {
    const file = path.join(directory, "state.json");
    await writeFile(file, JSON.stringify({
      ...beforeAccounts(),
      settings: { concurrentDownloads: 1 },
    }));
    const first = new Store(directory); await first.load();
    const id = first.users()[0]!.id;
    assert.equal((await first.resetPasswordFromEnv("Ondra", "previous-reset-password")).outcome, "reset");
    const ledger = JSON.stringify(first.envReset());

    const recoveryKey = newDesktopRecoveryKey();
    await first.update((state) => {
      state.users = (state.users ?? []).map((user) => user.id === id ? {
        ...user,
        desktopRecoveryKey: { digest: desktopRecoveryDigest(recoveryKey), createdAt: user.createdAt },
        mustChangePassword: true,
        twoFactor: {
          enabledAt: "2026-01-01T00:00:00.000Z",
          apps: [{
            id: "tfa_00000001",
            name: "",
            secret: "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP",
            addedAt: "2026-01-01T00:00:00.000Z",
            lastStep: 1,
          }],
          recovery: ["a".repeat(64)],
        },
      } : user);
    });

    const forced = await first.resetPasswordFromEnv("Ondra", "previous-reset-password", { force: true, recoveryKey });
    assert.equal(forced.outcome, "reset");
    if (forced.outcome !== "reset") return;
    assert.equal(forced.hadTwoFactor, true);
    assert.equal(first.users()[0]!.twoFactor, undefined);
    assert.equal(first.users()[0]!.mustChangePassword, false);
    assert.equal(JSON.stringify(first.envReset()), ledger);

    const second = new Store(directory); await second.load();
    assert.equal((await second.resetPasswordFromEnv("Ondra", "previous-reset-password")).outcome, "already-applied");
    assert.equal(JSON.stringify(second.envReset()), ledger);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("an environment install keeps the history and the language it already had", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "store-env-claim-"));
  // An install configured only with the variables never had an `auth` block, so `migrateUsers`
  // has nothing to migrate and leaves everything at the top level in the shape that predates
  // accounts. Without a claim the account is created beside it and reads none of it: the
  // history comes back empty and the interface reverts to the built-in English.
  await writeFile(path.join(dir, "state.json"), JSON.stringify({
    settings: { uiLanguage: "cs", audioLanguage: "cs", concurrentDownloads: 4 },
    favorites: ["lib_1/Film"],
    watchlist: { "movie:tt1": { type: "movie", id: "tt1" } },
    progress: { "file:lib_1/Film.mkv": { position: 12, duration: 100 } },
    watchedSeries: { "tt2": { name: "Show" } },
    addons: [], libraries: [],
  }), "utf8");

  const store = new Store(dir, path.join(dir, "downloads"));
  await store.load();
  const adopted = (await store.adoptEnvCredentials({ username: "ondra", password: "tajneheslo" }))!;
  assert.ok(adopted);

  const data = store.userData(adopted.id);
  assert.deepEqual(data.favorites, ["lib_1/Film"]);
  assert.deepEqual(Object.keys(data.watchlist), ["movie:tt1"]);
  assert.deepEqual(Object.keys(data.progress), ["file:lib_1/Film.mkv"]);
  assert.deepEqual(Object.keys(data.watchedSeries), ["tt2"]);
  assert.deepEqual(data.watchedTitles, {});
  assert.equal(store.prefs(adopted.id).uiLanguage, "cs");
  assert.equal(store.prefs(adopted.id).audioLanguage, "cs");
  // The personal half leaves the instance half behind, as it does in the other migration.
  assert.equal("uiLanguage" in store.settings(), false);
  assert.equal(store.settings().concurrentDownloads, 4);
});

test("an install running only on the environment credentials gets a real administrator", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "store-env-adopt-"));
  const store = new Store(dir, path.join(dir, "downloads"));
  await store.load();
  assert.deepEqual(store.users(), [], "nothing is stored before the credentials are adopted");

  const adopted = await store.adoptEnvCredentials({ username: "ondra", password: "tajneheslo" });
  assert.ok(adopted, "the credentials become an account");
  assert.equal(adopted.role, "admin");
  assert.ok(await verifyPassword("tajneheslo", adopted.passwordHash));
  assert.equal(store.envReset(), undefined, "adoption tracks no reset: that is a different variable");

  // A second boot must not mint a second administrator.
  const again = new Store(dir, path.join(dir, "downloads"));
  await again.load();
  assert.equal(again.users().length, 1);
  assert.equal(await again.adoptEnvCredentials({ username: "ondra", password: "tajneheslo" }), undefined);
  assert.equal(again.users().length, 1);
  assert.equal(again.users()[0].id, adopted.id, "the account keeps the id rows are filed under");
});

test("flush settles only after every write queued before it is on disk", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "stremio-store-"));
  try {
    const store = new Store(directory);
    await store.load();
    // Not awaited, like a request the shutdown catches in the middle of its save.
    void store.update((state) => { state.addonsRefreshedAt = "first"; });
    void store.update((state) => { state.addonsRefreshedAt = "second"; });
    await store.flush();
    const saved = JSON.parse(await readFile(path.join(directory, "state.json"), "utf8")) as { addonsRefreshedAt?: string };
    assert.equal(saved.addonsRefreshedAt, "second");
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("updateLater changes memory at once and coalesces many calls into one write", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "stremio-store-later-"));
  let writes = 0;
  const store = new Store(directory, undefined, {
    writeState: async (file, data) => {
      writes += 1;
      await writeFile(file, data, { mode: 0o600 });
    },
  });
  try {
    await store.load();
    writes = 0;
    await store.updateLater((state) => { state.settings.logLevel = "DEBUG"; }, 20);
    assert.equal(store.settings().logLevel, "DEBUG", "the change is readable before the write");
    await store.updateLater((state) => { state.settings.addonRefreshHours = 6; }, 20);
    await store.updateLater((state) => { state.settings.concurrentDownloads = 3; }, 20);
    await store.flush();
    assert.equal(writes, 1, "the changes share the first deadline");

    const reloaded = new Store(directory);
    await reloaded.load();
    assert.equal(reloaded.settings().logLevel, "DEBUG");
    assert.equal(reloaded.settings().addonRefreshHours, 6);
    assert.equal(reloaded.settings().concurrentDownloads, 3);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("a failed update cannot roll back a deferred change queued behind it", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "stremio-store-later-"));
  let started!: () => void;
  let release!: () => void;
  const writeStarted = new Promise<void>((resolve) => { started = resolve; });
  const writeHeld = new Promise<void>((resolve) => { release = resolve; });
  let writes = 0;
  const store = new Store(directory, undefined, {
    writeState: async (file, data) => {
      writes += 1;
      if (writes === 1) {
        started();
        await writeHeld;
        throw new Error("update failed");
      }
      await writeFile(file, data, { mode: 0o600 });
    },
  });
  try {
    await store.load();
    const failingUpdate = store.update((state) => { state.settings.logLevel = "WARN"; });
    const rejected = assert.rejects(failingUpdate, /update failed/);
    await writeStarted;

    const deferred = store.updateLater((state) => { state.settings.logLevel = "DEBUG"; }, 60_000);
    release();
    await rejected;
    await deferred;

    assert.equal(store.settings().logLevel, "DEBUG", "the newer deferred change survives the failed update");
    await store.flush();
    const saved = JSON.parse(await readFile(path.join(directory, "state.json"), "utf8")) as { settings: { logLevel?: string } };
    assert.equal(saved.settings.logLevel, "DEBUG", "the deferred write persists the surviving change");
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("an update between deferred calls writes and clears their debt", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "stremio-store-later-"));
  let writes = 0;
  const store = new Store(directory, undefined, {
    writeState: async (file, data) => {
      writes += 1;
      await writeFile(file, data, { mode: 0o600 });
    },
  });
  try {
    await store.load();
    writes = 0;
    await store.updateLater((state) => { state.settings.logLevel = "DEBUG"; }, 20);
    await store.update((state) => { state.settings.addonRefreshHours = 6; });
    assert.equal(writes, 1, "the ordinary update carries the deferred change");
    await store.flush();
    assert.equal(writes, 1, "the cleared debt does not write again");
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("flush writes a pending deferred change", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "stremio-store-later-"));
  try {
    const store = new Store(directory);
    await store.load();
    await store.updateLater((state) => { state.settings.logLevel = "DEBUG"; }, 60_000);
    await store.flush();
    const saved = JSON.parse(await readFile(path.join(directory, "state.json"), "utf8")) as { settings: { logLevel?: string } };
    assert.equal(saved.settings.logLevel, "DEBUG");
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("a failed deferred write keeps memory and is retried", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "stremio-store-later-"));
  let writes = 0;
  let fail = true;
  const store = new Store(directory, undefined, {
    writeState: async (file, data) => {
      writes += 1;
      if (fail) throw new Error("temporarily unavailable");
      await writeFile(file, data, { mode: 0o600 });
    },
  });
  try {
    await store.load();
    writes = 0;
    await store.updateLater((state) => { state.settings.logLevel = "DEBUG"; }, 10);
    while (writes === 0) await new Promise((resolve) => setTimeout(resolve, 2));
    assert.equal(store.settings().logLevel, "DEBUG", "the failed write does not roll memory back");
    fail = false;
    while (writes < 2) await new Promise((resolve) => setTimeout(resolve, 2));
    await store.flush();
    const saved = JSON.parse(await readFile(path.join(directory, "state.json"), "utf8")) as { settings: { logLevel?: string } };
    assert.equal(saved.settings.logLevel, "DEBUG");
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("an update that finds nothing to change writes only a deferred change still owed", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "stremio-store-unchanged-"));
  let writes = 0;
  let fail = false;
  const store = new Store(directory, undefined, {
    writeState: async (file, data) => {
      writes += 1;
      if (fail) throw new Error("disk unavailable");
      await writeFile(file, data, { mode: 0o600 });
    },
  });
  try {
    await store.load();
    writes = 0;
    await store.update(() => false);
    assert.equal(writes, 0, "no debt, no write");

    await store.updateLater((state) => { state.settings.logLevel = "DEBUG"; }, 60_000);
    fail = true;
    await assert.rejects(store.update(() => false), /disk unavailable/);
    assert.equal(store.settings().logLevel, "DEBUG", "the owed change stays in memory");
    fail = false;
    await store.update(() => false);
    const saved = JSON.parse(await readFile(path.join(directory, "state.json"), "utf8")) as { settings: { logLevel?: string } };
    assert.equal(saved.settings.logLevel, "DEBUG");
  } finally { await rm(directory, { recursive: true, force: true }); }
});

const storedAccount = (id: string, over: Record<string, unknown> = {}) => ({
  id, username: id, passwordHash: "scrypt$aa$bb", secret: id, role: "user", createdAt: "2026-01-01T00:00:00.000Z",
  permissions: { downloadToLibrary: false, downloadToDevice: true }, permissionsVersion: 4, ...over,
});
const bothDownloads = { downloadToLibrary: true, downloadToDevice: true };

test("stored accounts get their role on load without a write of its own", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "store-roles-"));
  try {
    const file = path.join(dir, "state.json");
    const first = new Store(dir);
    await first.load();
    await first.update((state) => {
      state.users = [
        storedAccount("usr_00000001", { role: "admin", permissions: bothDownloads }),
        storedAccount("usr_00000002"),
        storedAccount("usr_00000003", { roleId: "library-manager", permissions: bothDownloads }),
      ] as never;
    });
    const before = await readFile(file, "utf8");
    const second = new Store(dir);
    await second.load();
    assert.deepEqual(second.users().map((user) => user.roleId), ["downloader", "viewer", "library-manager"]);
    assert.ok(second.users().every((user) => user.permissionsVersion === 4));
    assert.equal(await readFile(file, "utf8"), before);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

for (const sqlite of [false, true]) test(`a replaced role is on disk before an older server can edit the account back${sqlite ? " (SQLite)" : ""}`, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "store-roles-replaced-"));
  const database = sqlite ? await openAppDatabase({ dataDir: dir }) : undefined;
  try {
    const file = path.join(dir, "state.json");
    const open = async () => {
      const store = new Store(dir);
      if (database) store.attachDatabase(database);
      await store.load();
      return store;
    };
    // What an older server does: it edits the file it finds and keeps the fields it does not know.
    const olderEdit = async (patch: Record<string, unknown>) => {
      const state = JSON.parse(await readFile(file, "utf8")) as { users: Array<Record<string, unknown>> };
      state.users[0] = { ...state.users[0], ...patch };
      await writeFile(file, JSON.stringify(state), "utf8");
    };
    const first = await open();
    await first.update((state) => {
      state.users = [storedAccount("usr_00000001", { roleId: "library-manager", permissions: bothDownloads })] as never;
    });
    // With a database the first save goes on to stamp the watch history in the background, and
    // two stores in one directory would write the same .tmp file.
    while (sqlite && !(await readFile(file, "utf8")).includes("watchHistoryMigratedAt")) await new Promise((done) => setTimeout(done, 5));
    assert.equal((await open()).users()[0]!.roleId, "library-manager");

    await olderEdit({ permissions: { downloadToLibrary: false, downloadToDevice: true } });
    assert.equal((await open()).users()[0]!.roleId, "viewer");
    await olderEdit({ permissions: bothDownloads });
    assert.equal((await open()).users()[0]!.roleId, "downloader");

    await olderEdit({ roleId: "library-manager", role: "admin" });
    assert.equal((await open()).users()[0]!.roleId, "downloader");
    await olderEdit({ role: "user" });
    assert.equal((await open()).users()[0]!.roleId, "downloader");
  } finally {
    await database?.close();
    await rm(dir, { recursive: true, force: true });
  }
});
