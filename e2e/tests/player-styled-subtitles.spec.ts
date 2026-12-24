import { expect, test, type Page } from "@playwright/test";
import { execFile } from "node:child_process";
import { readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const beside = "Titulky vedle filmu";
const inside = "Titulky uvnitř filmu";
const downloads = path.resolve("e2e/.tmp/downloads");
const files = [`${beside}.webm`, `${beside}.cs.ass`, `${inside}.mkv`].map((name) => path.join(downloads, name));
const source = path.resolve("e2e/.tmp/styled-source.ass");

/** A magenta box from 10 % to 30 % of the width and 20 % to 40 % of the height for the first forty
 *  seconds, then the same box on the right half. */
const box = (left: number) => `{\\an7\\pos(${left},72)\\bord0\\shad0\\c&HFF00FF&\\p1}m 0 0 l 128 0 128 72 0 72{\\p0}`;
const ass = `[Script Info]
ScriptType: v4.00+
PlayResX: 640
PlayResY: 360
YCbCr Matrix: None

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,Arial,28,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,0,2,0,0,10,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:00.00,0:00:40.00,Default,,0,0,0,,${box(64)}
Dialogue: 0,0:00:40.00,0:02:00.00,Default,,0,0,0,,${box(384)}
Dialogue: 1,0:00:00.00,0:02:00.00,Default,,0,0,0,,Prostý text
`;

const ffmpeg = (...args: string[]) => promisify(execFile)("ffmpeg", ["-hide_banner", "-loglevel", "error", ...args]);

test.beforeAll(async () => {
  await writeFile(source, ass);
  await ffmpeg("-stream_loop", "59", "-i", path.resolve("e2e/fixtures/media/sample.mp4"), "-c:v", "libvpx-vp9", "-c:a", "libopus", "-y", files[0]);
  // Lower case, as some tools write it: the renderer alone would find no line in it.
  await writeFile(files[1], ass.replaceAll("Dialogue:", "dialogue:"));
  const fonts = (await promisify(execFile)("fc-list", ["-f", "%{file}\n"])).stdout.split("\n").filter((file) => file.endsWith(".ttf"));
  expect(fonts.length).toBeGreaterThan(0);
  await ffmpeg("-i", files[0], "-i", source, "-map", "0", "-map", "1", "-c", "copy",
    "-attach", fonts[0], "-metadata:s:t:0", "mimetype=font/ttf", "-metadata:s:s:0", "language=cze", "-y", files[2]);
});

// The layout baselines are taken against the library this suite leaves behind.
test.afterAll(async () => {
  for (const file of [...files, source]) await rm(file, { force: true });
  expect((await readdir(downloads)).filter((name) => name.startsWith("Titulky"))).toEqual([]);
});

const styled = (page: Page, value: boolean) => page.request.patch("/api/settings", { data: { styledSubtitles: value } });
test.beforeEach(async ({ page }) => { expect((await styled(page, true)).ok()).toBe(true); });
test.afterEach(async ({ page }) => { await styled(page, false); });

async function play(page: Page, name: string) {
  await page.goto("/");
  await page.getByRole("button", { name: "Knihovna", exact: true }).click();
  await page.locator(".browse-item").filter({ hasText: name }).first().locator(".library-open").click();
  await page.locator(".library-title-detail").getByRole("button", { name: "Přehrát", exact: true }).click();
  await expect.poll(() => page.locator("video").evaluate((video: HTMLVideoElement) => video.currentTime), { timeout: 30_000 }).toBeGreaterThan(0.2);
}

const LEFT = [0.1, 0.2, 0.3, 0.4];
const RIGHT = [0.6, 0.2, 0.8, 0.4];
/** Where the magenta box is, as fractions of the whole picture, however it is cropped. Within a
 *  pixel or two of a place it was asked about, it is that place. */
async function boxAt(page: Page) {
  const picture = await page.locator(".player-host").boundingBox();
  const shot = await page.screenshot({ clip: picture! });
  const found = await page.evaluate(async (bytes) => {
    const bitmap = await createImageBitmap(new Blob([Uint8Array.from(atob(bytes), (char) => char.charCodeAt(0))], { type: "image/png" }));
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const drawing = canvas.getContext("2d")!;
    drawing.drawImage(bitmap, 0, 0);
    const { data, width, height } = drawing.getImageData(0, 0, bitmap.width, bitmap.height);
    let [left, top, right, bottom] = [Infinity, Infinity, -1, -1];
    for (let at = 0; at < data.length; at += 4) {
      if (data[at] < 215 || data[at + 1] > 45 || data[at + 2] < 215) continue;
      const x = at / 4 % width, y = Math.floor(at / 4 / width);
      left = Math.min(left, x); right = Math.max(right, x + 1); top = Math.min(top, y); bottom = Math.max(bottom, y + 1);
    }
    if (right < 0) return undefined;
    const video = document.querySelector("video")!;
    const cover = getComputedStyle(video).objectFit === "cover";
    const zoom = Number(getComputedStyle(document.querySelector(".player-overlay")!).getPropertyValue("--picture-zoom") || 1);
    const scale = (cover ? Math.max : Math.min)(width / video.videoWidth, height / video.videoHeight) * zoom;
    const across = (x: number) => (x - width / 2) / (video.videoWidth * scale) + 0.5;
    const down = (y: number) => (y - height / 2) / (video.videoHeight * scale) + 0.5;
    return [across(left), down(top), across(right), down(bottom)];
  }, shot.toString("base64"));
  if (!found) return "none";
  const place = [LEFT, RIGHT].find((edges) => edges.every((edge, at) => Math.abs(edge - found[at]) < 0.015));
  return place ?? found.map((edge) => edge.toFixed(3)).join(" ");
}
const seek = (page: Page, to: number) => page.locator("video").evaluate((video: HTMLVideoElement, time) => { video.currentTime = time; }, to);
const pause = (page: Page) => page.locator("video").evaluate((video: HTMLVideoElement) => video.pause());
const plain = (page: Page) => page.locator(".player-subtitles");

test("a sign from a file beside the film stays at its place in the picture", async ({ page }) => {
  await play(page, beside);
  await expect.poll(() => boxAt(page), { timeout: 15_000 }).toBe(LEFT);
  await expect(plain(page)).toHaveCount(0);

  await pause(page);
  await page.keyboard.press("c");
  await expect.poll(() => boxAt(page)).toBe("none");
  await expect(plain(page)).toHaveCount(0);
  await page.keyboard.press("c");
  await expect.poll(() => boxAt(page)).toBe(LEFT);

  await page.getByRole("button", { name: "Vyplnit obrazovku" }).click();
  await expect(page.locator(".player-overlay")).toHaveClass(/picture-filled/);
  await expect.poll(() => boxAt(page)).toBe(LEFT);
  await page.setViewportSize({ width: 1000, height: 1000 });
  await page.getByRole("button", { name: "Vyplnit obrazovku" }).click();
  await expect.poll(() => boxAt(page)).toBe(LEFT);

  await page.locator(".player-settings-toggle").click();
  await page.getByLabel("Přiblížení", { exact: true }).selectOption("120");
  await page.locator(".player-settings-toggle").click();
  await expect(page.locator(".player-overlay")).toHaveClass(/picture-zoomed/);
  await expect.poll(() => boxAt(page)).toBe(LEFT);

  await seek(page, 41);
  await expect.poll(() => boxAt(page)).toBe(RIGHT);
  await page.mouse.move(400, 400);
  await page.locator(".player-settings-toggle").click();
  for (let step = 0; step < 6; step += 1) await page.locator(".subtitle-delay button").nth(1).click();
  await expect.poll(() => boxAt(page)).toBe(LEFT);
  await page.locator(".subtitle-delay-reset").click();
  await page.locator(".player-settings-toggle").click();
  await expect.poll(() => boxAt(page)).toBe(RIGHT);
  await seek(page, 5);
  await expect.poll(() => boxAt(page)).toBe(LEFT);
});

test("without the setting the same film shows plain text and never loads the renderer", async ({ page }) => {
  await styled(page, false);
  const asked: string[] = [];
  page.on("request", (request) => { if (/ass-renderer|sidecar\.ass|format=ass/.test(request.url())) asked.push(request.url()); });
  await play(page, inside);
  await expect(plain(page)).toContainText("Prostý text", { timeout: 20_000 });
  expect(await boxAt(page)).toBe("none");
  expect(asked).toEqual([]);
});

test("an ASS track inside the film is styled with the fonts it carries, also after a move", async ({ page }) => {
  const fonts: number[] = [];
  const violations: string[] = [];
  page.on("response", (response) => { if (/\/font\/\d+$/.test(response.url())) fonts.push(response.status()); });
  page.on("console", (message) => { if (/content security policy/i.test(message.text())) violations.push(message.text()); });
  await play(page, inside);
  await expect.poll(() => boxAt(page), { timeout: 20_000 }).toBe(LEFT);
  expect(fonts).toEqual([200]);
  expect(violations).toEqual([]);
  const timeline = page.getByRole("slider", { name: "Pozice", exact: true });
  const { width } = (await timeline.boundingBox())!;
  await timeline.click({ position: { x: width * 60 / Number(await timeline.getAttribute("aria-valuemax")), y: 5 }, force: true });
  await expect.poll(() => boxAt(page), { timeout: 20_000 }).toBe(RIGHT);
});

test("plain text stays where the renderer is not allowed to start", async ({ page }) => {
  await page.route(/\/assets\/ass-renderer-/, async (route) => {
    const response = await route.fetch();
    const headers = { ...response.headers(), "content-security-policy": "default-src 'self'; script-src 'self'" };
    await route.fulfill({ response, headers });
  });
  const reports: string[] = [];
  page.on("request", (request) => { if (request.postData()?.includes("gave way to plain text")) reports.push(request.url()); });
  await play(page, beside);
  await expect.poll(() => reports.length, { timeout: 20_000 }).toBe(1);
  await expect(plain(page)).toHaveText("Prostý text");
  await expect(page.locator(".player-styled-subtitles canvas")).toHaveCount(0);
});

for (const [how, cut] of [["does not arrive", false], ["arrives in part", true]] as const) {
  test(`plain text stays where the renderer's own font ${how}`, async ({ page }) => {
    let asked = 0;
    await page.route(/\/assets\/default-[^/]*\.woff2$/, async (route) => {
      asked += 1;
      if (!cut) return route.fulfill({ status: 503 });
      await route.fulfill({ contentType: "font/woff2", body: (await (await route.fetch()).body()).subarray(0, 512) });
    });
    await play(page, beside);
    await expect.poll(() => asked, { timeout: 20_000 }).toBe(1);
    await expect(page.locator(".player-styled-subtitles canvas")).toHaveCount(0);
    await expect(plain(page)).toHaveText("Prostý text");
  });
}
