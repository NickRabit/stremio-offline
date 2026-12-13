import { beforeEach, expect, it } from "vitest";
import { deviceName, rememberDeviceName } from "./device-name";

beforeEach(() => localStorage.clear());

it("round trips a trimmed name and removes it when empty", () => {
  rememberDeviceName("  Living room TV  ");
  expect(deviceName()).toBe("Living room TV");

  rememberDeviceName("   ");
  expect(localStorage.getItem("device-name")).toBeNull();
  expect(deviceName()).toBeNull();
});

it("cuts to 40 code points without splitting an emoji", () => {
  rememberDeviceName(`${"a".repeat(39)}😀b`);
  expect(localStorage.getItem("device-name")).toBe(`${"a".repeat(39)}😀`);
});
