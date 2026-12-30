import { describe, expect, it } from "vitest";
import type { View } from "./App";
import { viewAllowed } from "./view-allowed";

const context = {
  role: "admin" as const,
  child: false,
  childCatalogue: false,
  restricted: false,
};

describe("viewAllowed", () => {
  it("allows ordinary views", () => {
    for (const view of ["catalog", "library", "search", "resume", "favorites", "following", "downloads", "settings"] as View[]) {
      expect(viewAllowed(view, context)).toBe(true);
    }
  });

  it("allows Statistics only for administrators", () => {
    expect(viewAllowed("stats", context)).toBe(true);
    expect(viewAllowed("stats", { ...context, role: "user" })).toBe(false);
    expect(viewAllowed("stats", { ...context, role: undefined })).toBe(false);
  });

  it("requires a known unrestricted mode for Home", () => {
    expect(viewAllowed("home", context)).toBe(true);
    expect(viewAllowed("home", { ...context, restricted: true })).toBe(false);
    expect(viewAllowed("home", { ...context, restricted: undefined })).toBe(false);
  });

  it("applies the child policy before the administrator check", () => {
    expect(viewAllowed("home", { ...context, child: true })).toBe(true);
    expect(viewAllowed("library", { ...context, child: true })).toBe(true);
    expect(viewAllowed("catalog", { ...context, child: true })).toBe(false);
    expect(viewAllowed("catalog", { ...context, child: true, childCatalogue: true })).toBe(true);
    expect(viewAllowed("stats", { ...context, child: true })).toBe(false);
  });

  it("lets the pocket open its three pages for an adult account, but never for a child", () => {
    const pocket = { ...context, child: true, pocket: true, accountChild: false };
    for (const view of ["resume", "favorites", "lists"] as View[]) {
      expect(viewAllowed(view, pocket)).toBe(true);
      expect(viewAllowed(view, { ...pocket, accountChild: true })).toBe(false);
    }
    expect(viewAllowed("following", pocket)).toBe(false);
  });
});
