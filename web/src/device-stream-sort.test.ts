import { beforeEach, describe, expect, it } from "vitest";
import { deviceStreamSort, effectiveStreamSort, rememberDeviceStreamSort } from "./device-stream-sort";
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
