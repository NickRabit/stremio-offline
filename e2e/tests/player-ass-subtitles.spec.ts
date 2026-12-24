import { expect, test } from "@playwright/test";
import { execFile } from "node:child_process";
import { rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const name = "Stylované titulky";
const downloads = path.resolve("e2e/.tmp/downloads");
const film = path.join(downloads, `${name}.webm`);
const subtitle = path.join(downloads, `${name}.cs.ass`);

const ass = `[Script Info]
ScriptType: v4.00+
PlayResX: 640
PlayResY: 360

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,Arial,28,&H0000FF00,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,0,0,7,0,0,0,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:00.00,0:02:00.00,Default,,0,0,0,,{\\an7\\pos(20,20)\\c&H00FF00&}Nápis, <který> má\\Nsvoje místo
`;

test.beforeAll(async () => {
  await promisify(execFile)("ffmpeg", [
    "-hide_banner", "-loglevel", "error", "-stream_loop", "59", "-i", path.resolve("e2e/fixtures/media/sample.mp4"),
    "-c:v", "libvpx-vp9", "-c:a", "libopus", "-y", film,
  ]);
  await writeFile(subtitle, ass);
});

// The layout baselines are taken against the library this suite leaves behind.
test.afterAll(async () => {
  await rm(film, { force: true });
  await rm(subtitle, { force: true });
});

test("an ASS file beside a library film is read as plain text", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Knihovna", exact: true }).click();
  await page.locator(".browse-item").filter({ hasText: name }).first().locator(".library-open").click();
  await page.locator(".library-title-detail").getByRole("button", { name: "Přehrát", exact: true }).click();
  await expect(page.locator(".player-subtitles")).toHaveText("Nápis, <který> má\nsvoje místo", { timeout: 30_000 });
});
