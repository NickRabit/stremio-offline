import { describe, expect, it } from "vitest";
import { shouldAskStillWatching, STILL_WATCHING_DEFAULT } from "./still-watching";
import type { StillWatching } from "./types";

describe("shouldAskStillWatching", () => {
  it("uses three automatic hand-overs when no setting is present", () => {
    expect(STILL_WATCHING_DEFAULT).toBe("3");
    expect(shouldAskStillWatching(undefined, 0)).toBe(false);
    expect(shouldAskStillWatching(undefined, 1)).toBe(false);
    expect(shouldAskStillWatching(undefined, 2)).toBe(true);
  });

  it.each<[StillWatching, number, boolean]>([
    ["off", 0, false],
    ["off", 100, false],
    ["2", 0, false],
    ["2", 1, true],
    ["3", 1, false],
    ["3", 2, true],
    ["5", 3, false],
    ["5", 4, true],
  ])("asks for setting %s after %i prior automatic hand-overs: %s", (setting, autoAdvances, expected) => {
    expect(shouldAskStillWatching(setting, autoAdvances)).toBe(expected);
  });
});
