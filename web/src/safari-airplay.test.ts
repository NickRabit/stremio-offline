// @vitest-environment jsdom
import { afterEach, expect, test } from "vitest";
import { safariAirPlay, Standing, withoutTexts } from "./safari-airplay";

const prototype = HTMLVideoElement.prototype as unknown as Record<string, unknown>;
afterEach(() => { delete prototype.webkitShowPlaybackTargetPicker; });

test("only a browser with AirPlay offers it, and only at an address the television can reach", () => {
  expect(safariAirPlay("192.0.2.10")).toBe(false);
  prototype.webkitShowPlaybackTargetPicker = () => undefined;
  expect(safariAirPlay("192.0.2.10")).toBe(true);
  expect(safariAirPlay("films.example.org")).toBe(true);
  for (const own of ["localhost", "app.localhost", "127.0.0.1", "[::1]"]) expect(safariAirPlay(own), own).toBe(false);
});

test("the list of the picture alone keeps the key of the television", () => {
  expect(withoutTexts("/api/playback/a/1/texts.m3u8?airplay=key")).toBe("/api/playback/a/1/index-0.m3u8?airplay=key");
  expect(withoutTexts("/api/media/a?airplay=key")).toBe("/api/media/a?airplay=key");
});

test("a film that moves never stands", () => {
  const standing = new Standing();
  expect(standing.seconds(10, 0)).toBe(0);
  expect(standing.seconds(10.2, 5000)).toBe(5);
  expect(standing.seconds(12, 6000)).toBe(0);
  standing.forget();
  expect(standing.seconds(12, 60_000)).toBe(0);
});
