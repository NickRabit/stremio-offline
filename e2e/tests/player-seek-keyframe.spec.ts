import { expect, test, type Page } from "@playwright/test";
import { execFile } from "node:child_process";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const name = "Posun na klicovy snimek";
const downloads = path.resolve("e2e/.tmp/downloads");
const film = path.join(downloads, `${name}.mkv`);
const srt = path.resolve("e2e/.tmp/seek-keyframe.srt");
const DURATION_S = 120;
const BITS = 7;

// The film carries its own second twice: as squares in the picture (one per bit) and as a cue.
// Its only keyframes are ten seconds apart, so a copied picture has to start well before a seek.
// Only H.264 and HEVC are copied and Chromium in the test image plays neither, so WebKit runs this.
test.beforeAll(async () => {
  await mkdir(downloads, { recursive: true });
  const stamp = (value: number) => `00:${String(Math.floor(value / 60)).padStart(2, "0")}:${String(value % 60).padStart(2, "0")},000`;
  await writeFile(srt, Array.from({ length: DURATION_S - 1 }, (_, i) => `${i + 1}\n${stamp(i)} --> ${stamp(i + 1)}\nCas ${i}\n`).join("\n"));
  const squares = Array.from({ length: BITS }, (_, bit) =>
    `drawbox=x=${bit * 40 + 10}:y=40:w=20:h=20:color=white:t=fill:enable='mod(floor(t/${2 ** bit}),2)'`).join(",");
  await promisify(execFile)("ffmpeg", [
    "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", `color=c=black:s=320x100:r=10:d=${DURATION_S}`, "-f", "srt", "-i", srt,
    "-vf", squares, "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-g", "100", "-keyint_min", "100", "-sc_threshold", "0",
    "-c:s", "srt", "-metadata:s:s:0", "language=cze", "-y", film,
  ]);
});
// The layout baselines are taken against the library this suite leaves behind.
test.afterAll(async () => { await Promise.all([film, srt].map((file) => rm(file, { force: true }))); });

/** What the viewer sees at one moment, each in seconds of the film. */
const shown = (page: Page) => page.locator(".player-overlay video").evaluate((element: HTMLVideoElement, bits: number) => {
  const canvas = document.createElement("canvas");
  canvas.width = 320; canvas.height = 100;
  const context = canvas.getContext("2d")!;
  context.drawImage(element, 0, 0, 320, 100);
  let picture = 0;
  for (let bit = 0; bit < bits; bit += 1) if (context.getImageData(bit * 40 + 20, 50, 1, 1).data[0]! > 128) picture += 2 ** bit;
  const cue = /\d+/.exec(document.querySelector(".player-subtitles")?.textContent ?? "")?.[0];
  return {
    picture, cue: cue === undefined ? null : Number(cue),
    clock: Number(document.querySelector('.player-overlay [role="slider"]')!.getAttribute("aria-valuenow")),
    moving: !element.paused && !element.seeking && element.readyState >= 2,
  };
}, BITS);

const agree = async (page: Page, wanted: number) => {
  let now = await shown(page);
  await expect.poll(async () => { now = await shown(page); return now.moving && now.cue !== null && now.picture > 0; }).toBe(true);
  expect(now.picture, `the film goes on from the wanted place: ${JSON.stringify(now)}`).toBeGreaterThanOrEqual(Math.floor(wanted));
  expect(now.picture, JSON.stringify(now)).toBeLessThan(wanted + 10);
  expect(Math.abs(now.clock - now.picture), JSON.stringify(now)).toBeLessThanOrEqual(1);
  expect(Math.abs(now.cue! - now.picture), JSON.stringify(now)).toBeLessThanOrEqual(1);
};

/** Plays the film from `time` and shows its subtitles. */
const play = async (page: Page, time: number, capabilities = {}) => {
  await page.route("**/api/playback", (route) => {
    if (route.request().method() !== "POST") return route.continue();
    const body = route.request().postDataJSON();
    return route.continue({ postData: JSON.stringify({ ...body, time, capabilities: { ...body.capabilities, ...capabilities } }) });
  });
  await page.route("**/api/progress", (route) => route.request().method() === "POST" ? route.fulfill({ status: 204 }) : route.continue());
  await page.goto("/");
  await page.getByRole("button", { name: "Knihovna", exact: true }).click();
  await page.locator(".browse-item").filter({ hasText: name }).first().locator(".library-open").click();
  await page.locator(".library-title-detail").getByRole("button", { name: "Přehrát", exact: true }).click();

  const overlay = page.locator(".player-overlay");
  await expect.poll(async () => (await shown(page)).moving).toBe(true);
  await overlay.dispatchEvent("pointermove");
  await overlay.getByRole("button", { name: "Nastavení přehrávání", exact: true }).click();
  await overlay.getByRole("combobox", { name: "Titulky", exact: true }).selectOption("embedded:0");
  await page.keyboard.press("Escape");
  await agree(page, time);
};

test("in a copied stream the picture, the clock and the subtitles agree after a start and a seek", async ({ page }) => {
  // The film starts far in, so that a seek back leaves what is converted and starts a new stream.
  await play(page, 97.5);

  const slider = page.getByRole("slider", { name: "Pozice", exact: true });
  const box = (await slider.boundingBox())!;
  const answered = page.waitForResponse((response) => /\/api\/playback\/[^/]+\/seek$/.test(response.url()));
  await slider.click({ position: { x: box.width * 47.5 / DURATION_S, y: box.height / 2 }, force: true });
  const descriptor = await (await answered).json();
  expect(descriptor.mode).toBe("remux");
  expect(descriptor.offset - descriptor.streamStart, "the keyframe is well before the wanted place").toBeGreaterThan(5);
  await agree(page, 47.5);
});

test("a converted stream starts at the wanted place when its playlist comes late", async ({ page }) => {
  // By the time the playlist answers, half a minute of the film is converted and named in it.
  await page.route("**/index-0.m3u8", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    await route.continue();
  });
  await play(page, 37.5, { h264: false });
});
