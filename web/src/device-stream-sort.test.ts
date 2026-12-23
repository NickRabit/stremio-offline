import { beforeEach, describe, expect, it } from "vitest";
import {
  deviceStreamSort,
  deviceStreamSortAway,
  effectiveStreamOrders,
  effectiveStreamSort,
  rememberDeviceStreamSort,
  rememberDeviceStreamSortAway,
} from "./device-stream-sort";
import type { SourceProfile } from "./types";

const profile = (id: string, template: SourceProfile["template"]): SourceProfile => ({
  id,
  template,
  revision: 1,
  operations: ["play"],
  policy: {} as SourceProfile["policy"],
});

const profiles = [profile("balanced", "rules"), profile("travel", "travel")];

beforeEach(() => localStorage.clear());

describe("device stream sort storage", () => {
  it("round trips a valid value and removes it with null", () => {
    rememberDeviceStreamSort("size-asc");
    expect(deviceStreamSort()).toBe("size-asc");

    rememberDeviceStreamSort(null);
    expect(localStorage.getItem("device-stream-sort")).toBeNull();
    expect(deviceStreamSort()).toBeNull();
  });

  it.each(["rule:", "recommended", "bogus"])("treats %s as malformed", (value) => {
    localStorage.setItem("device-stream-sort", value);
    expect(deviceStreamSort()).toBeNull();
  });

  it("round trips the away order under its own key", () => {
    rememberDeviceStreamSort("size-desc");
    rememberDeviceStreamSortAway("rule:balanced");
    expect(deviceStreamSort()).toBe("size-desc");
    expect(deviceStreamSortAway()).toBe("rule:balanced");

    rememberDeviceStreamSortAway(null);
    expect(localStorage.getItem("device-stream-sort-away")).toBeNull();
    expect(deviceStreamSort()).toBe("size-desc");
  });
});

describe("effective stream sort", () => {
  it("resolves the account order without a device value", () => {
    expect(effectiveStreamSort("rule:travel", null, profiles)).toBe("rule:balanced");
  });

  it("lets a fixed device order beat an account rule", () => {
    expect(effectiveStreamSort("rule:balanced", "size-asc", profiles)).toBe("size-asc");
  });

  it("keeps a device rule that is present in the profiles", () => {
    expect(effectiveStreamSort("size-desc", "rule:balanced", profiles)).toBe("rule:balanced");
  });

  it("falls back to the account when a loaded profile list no longer has the device rule", () => {
    expect(effectiveStreamSort("size-desc", "rule:missing", profiles)).toBe("size-desc");
  });

  it("keeps a device rule until the profile list is loaded", () => {
    expect(effectiveStreamSort("size-desc", "rule:missing", null)).toBe("rule:missing");
    expect(effectiveStreamSort("size-desc", "rule:missing", [])).toBe("rule:missing");
  });
});

describe("effective stream orders", () => {
  const orders = (over: Partial<Parameters<typeof effectiveStreamOrders>[0]> = {}) => effectiveStreamOrders({
    account: "rule:balanced",
    accountAway: undefined,
    device: null,
    deviceAway: null,
    profiles,
    away: true,
    ...over,
  });

  it("keeps the home order away when neither away choice exists", () => {
    expect(orders()).toEqual({ order: "rule:balanced", home: "rule:balanced", awayInForce: false });
  });

  it("applies the account away order only away from home", () => {
    expect(orders({ accountAway: "size-asc" })).toEqual({ order: "size-asc", home: "rule:balanced", awayInForce: true });
    expect(orders({ accountAway: "size-asc", away: false })).toEqual({ order: "rule:balanced", home: "rule:balanced", awayInForce: false });
  });

  it("lets the device away order beat the account away order", () => {
    expect(orders({ accountAway: "size-asc", deviceAway: "size-desc" })).toEqual({
      order: "size-desc",
      home: "rule:balanced",
      awayInForce: true,
    });
  });

  it("keeps a device home order while away when no away choice exists", () => {
    expect(orders({ device: "size-desc" })).toEqual({ order: "size-desc", home: "size-desc", awayInForce: false });
  });

  it("drops a stale device away rule in favour of the account away order", () => {
    expect(orders({ accountAway: "size-asc", deviceAway: "rule:deleted" })).toEqual({
      order: "size-asc",
      home: "rule:balanced",
      awayInForce: true,
    });
  });

  it("does not claim an away override when the away order equals the home order", () => {
    expect(orders({ accountAway: "size-desc", device: "size-desc" })).toEqual({
      order: "size-desc",
      home: "size-desc",
      awayInForce: false,
    });
  });
});
