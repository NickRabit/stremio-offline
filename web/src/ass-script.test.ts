import { expect, it } from "vitest";
import { needsSystemFonts, wholeWoff2 } from "./ass-script";

const track = (line: string, more = "") => `[Script Info]\n; 日本語\n${more}[Events]\nComment: 0,0:00:01.00,0:00:02.00,字\nDialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,${line}\n`;

it.each([
  ["Žluťoučký kůň"], ["Привет, світе"], ["Γειά σου"], ["שלום"], ["♪ … — 100 % 😀"],
])("the bundled font draws %s", (line) => expect(needsSystemFonts(track(line))).toBe(false));

it.each([["こんにちは"], ["你好"], ["مرحبا"], ["สวัสดี"], ["안녕"]])("%s is left to the system's fonts", (line) => {
  expect(needsSystemFonts(track(line))).toBe(true);
});

it("judges what is read, not the names of fonts and styles around it", () => {
  expect(needsSystemFonts("[Events]\nDialogue: 0,0:00:01.00,0:00:02.00,看板,田中,0,0,0,,{\\fnメイリオ}Shop, open\n")).toBe(false);
});

it("reads the text where the file says it is", () => {
  expect(needsSystemFonts("[Events]\r\nFormat: Start, End, Text\r\n  dialogue: 0:00:01.00,0:00:02.00,こんにちは\r\n")).toBe(true);
  expect(needsSystemFonts("[Events]\nFormat: Start, End, Name, Text\nDialogue: 0:00:01.00,0:00:02.00,田中,Hi\n")).toBe(false);
  expect(needsSystemFonts("[V4+ Styles]\nFormat: Name, Fontname\nStyle: 看板,メイリオ\n[Events]\nDialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,字\n")).toBe(true);
});

it("a track with fonts packed into it draws whatever they hold", () => {
  expect(needsSystemFonts(track("こんにちは", "[Fonts]\nfontname: a.ttf\n"))).toBe(false);
});

it("takes a WOFF2 font only when all of it has arrived", () => {
  const font = new Uint8Array(600);
  font.set(new TextEncoder().encode("wOF2"));
  new DataView(font.buffer).setUint32(8, 600);
  expect(wholeWoff2(font)).toBe(true);
  expect(wholeWoff2(font.slice(0, 512))).toBe(false);
  expect(wholeWoff2(new TextEncoder().encode("<!doctype html>"))).toBe(false);
  expect(wholeWoff2(font.slice(0, 4))).toBe(false);
  expect(wholeWoff2(new Uint8Array())).toBe(false);
});
