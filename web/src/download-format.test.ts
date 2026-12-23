import { afterEach, describe, expect, it } from "vitest";
import { bytes, fmtEta } from "./download-format";
import { loadCatalog, setLocale } from "./i18n";

describe("fmtEta", () => {
  it("never shows sixty of a unit", () => {
    expect(fmtEta(59.5)).toBe("1 min");
    expect(fmtEta(3599)).toBe("1 h 0 min");
    expect(fmtEta(7199)).toBe("2 h 0 min");
    expect(fmtEta(3660)).toBe("1 h 1 min");
  });

  it("does not count below zero when more arrived than was announced", () => {
    expect(fmtEta(-3)).toBe("0 s");
  });
});

describe("bytes", () => {
  it("names terabytes rather than thousands of gigabytes", () => {
    expect(bytes(4e12)).toBe("4.0\u00a0TB");
    expect(bytes(48.5e9)).toBe("48.5\u00a0GB");
  });

  it("uses the exact boundary of each decimal unit", () => {
    expect(bytes(1e6)).toBe("1.0\u00a0MB");
    expect(bytes(1e9)).toBe("1.0\u00a0GB");
    expect(bytes(1e12)).toBe("1.0\u00a0TB");
  });

  it("carries values that would round to a thousand of the lower unit", () => {
    expect(bytes(999_999)).toBe("1.0\u00a0MB");
    expect(bytes(999_999_999)).toBe("1.0\u00a0GB");
    expect(bytes(999_999_999_999)).toBe("1.0\u00a0TB");
  });

  it("keeps ordinary values in each unit", () => {
    expect(bytes(2e3)).toBe("2\u00a0kB");
    expect(bytes(2e6)).toBe("2.0\u00a0MB");
    expect(bytes(2e9)).toBe("2.0\u00a0GB");
    expect(bytes(2e12)).toBe("2.0\u00a0TB");
  });

  describe("in a language with a decimal comma", () => {
    afterEach(() => setLocale("en"));
    it("writes the comma", async () => {
      await loadCatalog("cs");
      setLocale("cs");
      expect(bytes(345.6e6)).toBe("345,6\u00a0MB");
    });
  });
});
