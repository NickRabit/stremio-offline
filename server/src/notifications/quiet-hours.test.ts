import assert from "node:assert/strict";
import { test } from "node:test";
import { quietUntil } from "./quiet-hours.js";

const at = (iso: string) => Date.parse(iso);

test("a quiet window is inclusive at from and exclusive at to", () => {
  const quiet = { from: "22:00", to: "07:00" };
  assert.equal(quietUntil(at("2026-01-05T21:59:59.999Z"), quiet, "UTC"), undefined);
  assert.equal(
    quietUntil(at("2026-01-05T22:00:00.000Z"), quiet, "UTC"),
    at("2026-01-06T07:00:00.000Z"),
  );
  assert.equal(
    quietUntil(at("2026-01-06T06:59:59.999Z"), quiet, "UTC"),
    at("2026-01-06T07:00:00.000Z"),
  );
  assert.equal(quietUntil(at("2026-01-06T07:00:00.000Z"), quiet, "UTC"), undefined);
});

test("a quiet window may wrap midnight and round down to the minute", () => {
  const quiet = { from: "22:00", to: "07:00" };
  assert.equal(
    quietUntil(at("2026-01-05T23:30:45.678Z"), quiet, "UTC"),
    at("2026-01-06T07:00:00.000Z"),
  );
  assert.equal(
    quietUntil(at("2026-01-06T00:15:00.000Z"), quiet, "UTC"),
    at("2026-01-06T07:00:00.000Z"),
  );
});

test("an ordinary window ends the same day", () => {
  assert.equal(
    quietUntil(at("2026-01-05T09:30:00.000Z"), { from: "09:00", to: "10:00" }, "UTC"),
    at("2026-01-05T10:00:00.000Z"),
  );
  assert.equal(
    quietUntil(at("2026-01-05T10:00:00.000Z"), { from: "09:00", to: "10:00" }, "UTC"),
    undefined,
  );
});

test("quiet hours use the requested time zone", () => {
  assert.equal(
    quietUntil(at("2026-01-15T09:30:00.000Z"), { from: "10:00", to: "11:00" }, "Europe/Prague"),
    at("2026-01-15T10:00:00.000Z"),
  );
  assert.equal(
    quietUntil(at("2026-01-15T11:30:00.000Z"), { from: "10:00", to: "11:00" }, "Europe/Prague"),
    undefined,
  );
});
