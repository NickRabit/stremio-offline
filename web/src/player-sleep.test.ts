import { describe, expect, it } from "vitest";
import { parseSleep, sleepValue } from "./player-sleep";

describe("the sleep timer's choices", () => {
  it("counts the minutes from now", () => {
    expect(parseSleep("30", 1_000)).toEqual({ minutes: 30, at: 1_801_000 });
  });

  it("is off for anything it does not offer", () => {
    expect(parseSleep("off", 0)).toBeNull();
    expect(parseSleep("7", 0)).toBeNull();
    expect(parseSleep("", 0)).toBeNull();
  });

  it("goes back to the value of the menu", () => {
    for (const value of ["off", "end", "15", "120"]) expect(sleepValue(parseSleep(value, 0))).toBe(value);
  });
});
