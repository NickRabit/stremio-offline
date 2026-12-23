import { describe, expect, it } from "vitest";
import { supportsTvUpdateRequest, TV_REPORT_STALE_MS, tvReportFreshness } from "./tv-update";

describe("TV update helpers", () => {
  it("accepts remote update requests from 0.7.288 and newer", () => {
    expect(supportsTvUpdateRequest("0.7.287")).toBe(false);
    expect(supportsTvUpdateRequest("0.7.288")).toBe(true);
    expect(supportsTvUpdateRequest("0.8.0")).toBe(true);
  });

  it("marks reports older than 24 hours as stale", () => {
    const report = { check: "ok" as const, installed: "0.7.292", target: null, reportedAt: 1_000 };
    expect(tvReportFreshness(report, "0.7.292", report.reportedAt + TV_REPORT_STALE_MS)).toEqual({
      age: false, version: false, stale: false,
    });
    expect(tvReportFreshness(report, "0.7.292", report.reportedAt + TV_REPORT_STALE_MS + 1)).toEqual({
      age: true, version: false, stale: true,
    });
  });

  it("marks a successful check stale when the server target has changed since it ran", () => {
    const at = Date.now();
    expect(tvReportFreshness({
      check: "ok", installed: "0.7.290", target: "0.7.291", reportedAt: at,
    }, "0.7.292", at).version).toBe(true);
    expect(tvReportFreshness({
      check: "ok", installed: "0.7.291", target: null, reportedAt: at,
    }, "0.7.292", at).version).toBe(true);
    expect(tvReportFreshness({
      check: "ok", installed: "0.7.290", target: "0.7.292", reportedAt: at,
    }, "0.7.292", at).version).toBe(false);
    expect(tvReportFreshness({
      check: "unavailable", installed: "0.7.291", target: null, reportedAt: at,
    }, "0.7.292", at).version).toBe(false);
  });
});
