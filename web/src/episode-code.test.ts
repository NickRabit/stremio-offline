import { describe, expect, it } from "vitest";
import { episodeCode, episodeLine } from "./episode-code";

describe("episode code", () => {
  it("names the episode the way the TV player does", () => {
    expect(episodeCode(1, 2)).toBe("S1 · E2");
    expect(episodeLine(1, 2, "Red Hair and Silver Tape")).toBe("S1 · E2 · Red Hair and Silver Tape");
    expect(episodeLine(0, 1)).toBe("S0 · E1");
  });
});
