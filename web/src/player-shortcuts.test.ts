import { describe, expect, it } from "vitest";
import { playerShortcut } from "./player-shortcuts";

const press = (key: string, more: Partial<Parameters<typeof playerShortcut>[0]> = {}) =>
  playerShortcut({ key, code: "", shiftKey: false, ctrlKey: false, metaKey: false, altKey: false, isComposing: false, ...more });

describe("playerShortcut", () => {
  it("answers letters with Caps Lock on", () => {
    expect(press("K")).toBe("toggle");
    expect(press("C")).toBe("subtitles");
    expect(press("F")).toBe("fullscreen");
    expect(press("M")).toBe("mute");
  });

  it("reads a Cyrillic or Greek keyboard by the place of the key", () => {
    expect(press("л", { code: "KeyK" })).toBe("toggle");
    expect(press("А", { code: "KeyF", shiftKey: true })).toBe("fullscreen");
    expect(press("б", { code: "Comma" })).toBe("subtitlesEarlier");
    expect(press("Ю", { code: "Period", shiftKey: true })).toBe("faster");
    expect(press("ψ", { code: "KeyC" })).toBe("subtitles");
  });

  it("goes by the letter, not the place, on a Latin keyboard", () => {
    expect(press("a", { code: "KeyF" })).toBeUndefined();
    expect(press("č", { code: "Digit4" })).toBeUndefined();
  });

  it("leaves the browser's own combinations alone", () => {
    expect(press("c", { metaKey: true })).toBeUndefined();
    expect(press("c", { ctrlKey: true })).toBeUndefined();
    expect(press("f", { ctrlKey: true })).toBeUndefined();
    expect(press("k", { ctrlKey: true })).toBeUndefined();
    expect(press("ArrowLeft", { altKey: true })).toBeUndefined();
    expect(press("ArrowLeft", { metaKey: true })).toBeUndefined();
    expect(press(",", { metaKey: true })).toBeUndefined();
    expect(press(",", { ctrlKey: true })).toBeUndefined();
  });

  it("takes < and > typed with AltGr", () => {
    expect(press("<", { ctrlKey: true, altKey: true })).toBe("slower");
    expect(press(">", { altKey: true })).toBe("faster");
  });

  it("knows nothing about other keys", () => {
    expect(press("Escape")).toBeUndefined();
    expect(press("constructor")).toBeUndefined();
  });
});
