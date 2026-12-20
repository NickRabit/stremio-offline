import assert from "node:assert/strict";
import { test } from "node:test";
import { SOURCE_PROFILE_IDS } from "./source-profiles.js";
import type { StoredSourceProfile } from "./store.js";
import { fallbackRulesProfileId, normalizeStreamSort, normalizeStreamSortAway } from "./stream-sort.js";

const profile = (
  id: string,
  template: StoredSourceProfile["template"] = "rules",
): StoredSourceProfile => ({
  id,
  revision: 1,
  template,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
});

test("the fallback prefers Balanced when it is still a rules profile", () => {
  const profiles = [profile("first"), profile(SOURCE_PROFILE_IDS.balanced), profile("second")];
  assert.equal(fallbackRulesProfileId(profiles), SOURCE_PROFILE_IDS.balanced);
  assert.equal(normalizeStreamSort("recommended", profiles), `rule:${SOURCE_PROFILE_IDS.balanced}`);
});

test("the fallback uses the first rules profile when Balanced is missing", () => {
  const profiles = [profile("travel", "travel"), profile("first"), profile("second")];
  assert.equal(fallbackRulesProfileId(profiles), "first");
  assert.equal(normalizeStreamSort("recommended", profiles), "rule:first");
});

test("the fallback is size-desc when no rules profiles exist", () => {
  const profiles = [profile("travel", "travel")];
  assert.equal(fallbackRulesProfileId(profiles), undefined);
  assert.equal(normalizeStreamSort("recommended", profiles), "size-desc");
});

test("an away order keeps fixed values and existing rules without falling back", () => {
  const profiles = [profile("existing"), profile(SOURCE_PROFILE_IDS.balanced)];

  assert.equal(normalizeStreamSortAway("size-asc", profiles), "size-asc");
  assert.equal(normalizeStreamSortAway("rule:existing", profiles), "rule:existing");

  for (const value of ["recommended", "rule:missing", "", 42, undefined]) {
    const normalized = normalizeStreamSortAway(value, profiles);
    assert.equal(normalized, undefined, JSON.stringify(value));
    assert.notEqual(normalized, `rule:${SOURCE_PROFILE_IDS.balanced}`);
  }
});
