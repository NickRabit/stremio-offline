import assert from "node:assert/strict";
import { test } from "node:test";
import type { DownloadRules } from "../download-rules.js";
import { defaultDownloadSettings } from "../naming.js";
import { RULE_PRESETS, SOURCE_PROFILE_IDS } from "../source-profiles.js";
import type { AddonRecord } from "../types.js";
import type { Store, StoredSourceProfile } from "../store.js";
import type { UserRecord } from "../users.js";
import { defaultDeviceSourceProfileReference } from "./source-profile-selection.js";

const balancedRules = (): DownloadRules => structuredClone(
  RULE_PRESETS.find((preset) => preset.id === SOURCE_PROFILE_IDS.balanced)!.rules,
);

const account = (
  over: Partial<UserRecord> = {},
): UserRecord => ({
  id: "usr_00000001",
  username: "ada",
  passwordHash: "",
  secret: "secret",
  role: "user",
  createdAt: "2026-01-01T00:00:00.000Z",
  permissions: { downloadToLibrary: false, downloadToDevice: true },
  permissionsVersion: 0,
  ...over,
});

const streamAddon: AddonRecord = {
  key: "streams",
  manifestUrl: "https://streams.example/manifest.json",
  role: "source",
  enabled: true,
  globalSearch: true,
  allowedUsers: ["usr_00000001"],
  addedAt: "2026-01-01T00:00:00.000Z",
  manifest: { id: "streams", name: "Streams", version: "1.0.0", resources: [{ name: "stream" }] },
  downloadSettings: defaultDownloadSettings(),
};

const rulesProfile = (
  id: string,
  revision = 1,
  parameters = balancedRules(),
): StoredSourceProfile => ({
  id,
  revision,
  template: "rules",
  ...(id === SOURCE_PROFILE_IDS.balanced ? { nameKey: "rules.preset.balanced" } : { name: `Rules ${id}` }),
  parameters,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
});

const selection = (options: {
  profiles: StoredSourceProfile[];
  preferred?: string;
  user?: UserRecord;
  addons?: AddonRecord[];
}): ReturnType<typeof defaultDeviceSourceProfileReference> => {
  const store = {
    addons: () => options.addons ?? [streamAddon],
    libraries: () => [],
    remoteLibraries: () => [],
    mediaConnections: () => [],
    prefs: () => ({
      audioLanguage: "en",
      subtitleLanguage: "en",
      ...(options.preferred === undefined ? {} : { downloadSourceProfile: options.preferred }),
    }),
    sourceProfiles: () => options.profiles,
    userData: () => ({ addonOrder: [] }),
  } as unknown as Store;
  return defaultDeviceSourceProfileReference(
    { store },
    options.user ?? account(),
    "movie",
  );
};

test("a default device source uses the preferred usable rules at their current revision", () => {
  const preferred = "00000000-0000-4000-8000-000000000101";
  assert.deepEqual(selection({
    profiles: [rulesProfile(preferred, 7), rulesProfile(SOURCE_PROFILE_IDS.balanced, 4)],
    preferred,
  }), { profileId: preferred, revision: 7 });
});

test("a default device source falls back to the balanced preset, then the first rules profile", () => {
  const unavailable = "00000000-0000-4000-8000-000000000102";
  const first = "00000000-0000-4000-8000-000000000103";
  const second = "00000000-0000-4000-8000-000000000104";
  const unavailableRules: DownloadRules = {
    ...balancedRules(),
    addons: { scope: { selected: ["missing"] }, order: "viewer" },
  };

  assert.deepEqual(selection({
    profiles: [
      rulesProfile(unavailable, 2, unavailableRules),
      rulesProfile(SOURCE_PROFILE_IDS.balanced, 6),
    ],
    preferred: unavailable,
  }), { profileId: SOURCE_PROFILE_IDS.balanced, revision: 6 });

  assert.deepEqual(selection({
    profiles: [rulesProfile(first, 3), rulesProfile(second, 5)],
  }), { profileId: first, revision: 3 });
});

test("a default device source needs a rules profile that the account may use for a device", () => {
  const legacy = {
    ...rulesProfile("00000000-0000-4000-8000-000000000105", 9),
    template: "recommended" as const,
    nameKey: "sourceProfile.recommended",
    parameters: undefined,
  };
  assert.deepEqual(selection({
    profiles: [legacy, rulesProfile(SOURCE_PROFILE_IDS.balanced, 2)],
    preferred: legacy.id,
  }), { profileId: SOURCE_PROFILE_IDS.balanced, revision: 2 });

  assert.equal(selection({
    profiles: [rulesProfile(SOURCE_PROFILE_IDS.balanced)],
    user: account({ permissions: { downloadToLibrary: false, downloadToDevice: false } }),
  }), undefined);
  assert.equal(selection({ profiles: [], preferred: "missing" }), undefined);
});
