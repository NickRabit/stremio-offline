import { expect, test } from "@playwright/test";
import { addonManifest } from "../../../playwright.config";
import { chooseCatalog } from "../catalog-picker";
import { pickAddonStream } from "../catalog-sources";
import { forgetFilm } from "../film-progress";

test.beforeEach(async ({ request }) => { await forgetFilm(request); });

test.afterEach(async ({ request }) => {
  await request.get(new URL("/proxy-control?mode=video", addonManifest).href);
});

test("player keeps its picture stable and its overlay controls reachable", async ({ page, request }, testInfo) => {
  await request.get(new URL("/proxy-control?mode=browser", addonManifest).href);
  await page.goto("/");
  await page.getByRole("button", { name: "Katalog", exact: true }).click();
  await chooseCatalog(page, /Filmy/, "movie");
  await page.getByRole("button", { name: /Zkušební film/ }).click();
  await pickAddonStream(page);
  await page.getByRole("button", { name: "Přehrát", exact: true }).click();
  const overlay = page.locator(".player-overlay");
  const video = overlay.locator("video");
  await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.currentTime), { timeout: 15_000 }).toBeGreaterThan(0);
  await video.evaluate(async (element: HTMLVideoElement) => {
    element.playbackRate = 0.1;
    await element.play();
    const track = element.addTextTrack("subtitles", "Layout", "cs");
    track.addCue(new VTTCue(0, 3600, "First subtitle line\nSecond subtitle line"));
    track.mode = "showing";
  });
  await overlay.dispatchEvent("pointermove", { pointerType: "mouse" });
  await expect(overlay).not.toHaveClass(/controls-hidden/);
  const before = await video.boundingBox();
  const close = await overlay.getByRole("button", { name: "Zavřít přehrávač", exact: true }).boundingBox();
  expect(close!.y).toBeLessThan(50);
  const cues = overlay.locator(".player-subtitles");
  await expect(cues).toBeVisible();
  const bottom = await overlay.locator(".player-bottom").boundingBox();
  // The cues slide up over 180 ms, so their place is read once they have arrived.
  await expect.poll(async () => { const box = (await cues.boundingBox())!; return box.y + box.height; }).toBeLessThan(bottom!.y + 1);
  const raised = await cues.boundingBox();
  await expect(overlay).toHaveClass(/controls-hidden/, { timeout: 8000 });
  expect(await video.boundingBox()).toEqual(before);
  // Right under the picture with room to spare above the controls, they have nothing to make way for.
  if (await overlay.getAttribute("data-subtitles-above-controls") !== null) expect(await cues.boundingBox()).toEqual(raised);
  else await expect.poll(async () => (await cues.boundingBox())!.y).toBeGreaterThan(raised!.y);
  await overlay.dispatchEvent("pointermove", { pointerType: "mouse" });
  await overlay.getByRole("button", { name: "Nastavení přehrávání", exact: true }).click();
  await expect(overlay.locator(".player-settings")).toBeVisible();
  const speedSelect = overlay.getByRole("combobox", { name: "Rychlost", exact: true });
  if (testInfo.project.name === "mobile-landscape-small") {
    const panel = overlay.locator("#player-settings");
    await expect(speedSelect).toBeVisible();
    expect(await panel.evaluate((element) => element.scrollTop)).toBe(0);
    const panelBox = (await panel.boundingBox())!;
    const selectBox = (await speedSelect.boundingBox())!;
    expect(selectBox.x).toBeGreaterThanOrEqual(panelBox.x - 1);
    expect(selectBox.y).toBeGreaterThanOrEqual(panelBox.y - 1);
    expect(selectBox.x + selectBox.width).toBeLessThanOrEqual(panelBox.x + panelBox.width + 1);
    expect(selectBox.y + selectBox.height).toBeLessThanOrEqual(panelBox.y + panelBox.height + 1);
  }
  await page.waitForTimeout(3800);
  await expect(overlay).not.toHaveClass(/controls-hidden/);
  const overflow = await overlay.locator(".player-controls").evaluate((element) => element.scrollWidth > element.clientWidth);
  expect(overflow).toBe(false);
  const settingsButton = await overlay.locator(".player-settings-toggle").boundingBox();
  const fullscreenButton = await overlay.locator(".fullscreen-action").count() ? await overlay.locator(".fullscreen-action").boundingBox() : null;
  if (fullscreenButton) expect(fullscreenButton.x - settingsButton!.x - settingsButton!.width).toBeLessThanOrEqual(8);
  const viewItems = await overlay.locator(".player-view-controls button").all();
  const pictureInPicture = await overlay.locator(".player-view-controls .player-pip-toggle").count() > 0;
  expect((await Promise.all(viewItems.map((button) => button.getAttribute("aria-label")))).slice(0, pictureInPicture ? 5 : 4))
    .toEqual(["Vyplnit obrazovku", "Zdroje", ...(pictureInPicture ? ["Obraz v obraze (P)"] : []), "Sledovat společně", "Nastavení přehrávání"]);
  const viewBoxes = await Promise.all(viewItems.map((button) => button.boundingBox()));
  expect(viewBoxes.map((box) => box!.x)).toEqual(viewBoxes.map((box) => box!.x).sort((a, b) => a - b));
  // The same quiet bar at every size and orientation: its buttons are bare icons until the pointer
  // is over them or their panel is open, and play is filled wherever it sits.
  await page.mouse.move(0, 0);
  const filled = await overlay.locator(".player-controls > button:not([aria-expanded=\"true\"]), .player-view-controls > button:not(.player-fill-toggle):not([aria-expanded=\"true\"])").evaluateAll((buttons) =>
    buttons.filter((button) => getComputedStyle(button).backgroundColor !== "rgba(0, 0, 0, 0)").map((button) => button.className));
  expect(filled).toEqual([]);
  expect(await overlay.locator(".play-toggle").evaluate((button) => getComputedStyle(button).backgroundColor)).toBe("rgb(255, 91, 56)");

  if (testInfo.project.name === "mobile") {
    const controls = overlay.locator(".player-controls");
    const barBoxes = async () => (await Promise.all(
      (await overlay.locator(".player-controls > button, .player-view-controls > button").all()).map((button) => button.boundingBox()),
    )).filter((box): box is NonNullable<typeof box> => box !== null && box.width > 0).sort((a, b) => a.x - b.x);
    // A phone held upright: playback has a centred row under the timeline, play the largest of the three;
    // the bar below is one row spread from edge to edge with even spaces.
    const checkPortrait = async () => {
      const controlsBox = (await controls.boundingBox())!;
      const boxes = await barBoxes();
      expect(new Set(boxes.map((box) => Math.round(box.y + box.height / 2))).size).toBe(1);
      const gaps = boxes.slice(1).map((box, index) => box.x - boxes[index]!.x - boxes[index]!.width);
      expect(Math.max(...gaps) - Math.min(...gaps)).toBeLessThanOrEqual(1);
      expect(Math.abs(boxes[0]!.x - controlsBox.x)).toBeLessThanOrEqual(1);
      expect(Math.abs(controlsBox.x + controlsBox.width - boxes.at(-1)!.x - boxes.at(-1)!.width)).toBeLessThanOrEqual(1);
      expect(await controls.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(false);

      const transport = (await Promise.all((await overlay.locator(".transport-controls button").all()).map((button) => button.boundingBox())))
        .map((box) => box!).sort((a, b) => a.x - b.x);
      expect(transport).toHaveLength(3);
      expect(new Set(transport.map((box) => Math.round(box.y + box.height / 2))).size).toBe(1);
      const middle = (transport[0]!.x + transport.at(-1)!.x + transport.at(-1)!.width) / 2;
      expect(Math.abs(middle - page.viewportSize()!.width / 2)).toBeLessThanOrEqual(1);
      expect(transport[1]!.height).toBeGreaterThanOrEqual(56);
      // A row of its own between the timeline and the icons, so it never sits on the picture.
      const timeline = (await overlay.locator(".timeline").boundingBox())!;
      expect(transport[1]!.y).toBeGreaterThanOrEqual(timeline.y + timeline.height - 1);
      expect(transport[1]!.y + transport[1]!.height).toBeLessThanOrEqual(boxes[0]!.y + 1);
    };

    await checkPortrait();
    const viewport = page.viewportSize()!;
    await page.setViewportSize({ width: 360, height: viewport.height });
    await checkPortrait();
    await page.setViewportSize({ width: 320, height: viewport.height });
    await checkPortrait();
    // The clip is two seconds long and the test keeps it at 0.1x; the speed picker must not let it end.
    await speedSelect.selectOption("1.5");
    await video.evaluate((element: HTMLVideoElement) => { element.playbackRate = 0.1; });
    const speed = overlay.locator(".player-speed");
    const endsAt = overlay.locator(".player-ends-at");
    await expect(speed).toHaveText("1,5×");
    await expect(endsAt).toBeVisible();
    const speedBox = (await speed.boundingBox())!;
    const endsAtBox = (await endsAt.boundingBox())!;
    expect(Math.abs((speedBox.y + speedBox.height / 2) - (endsAtBox.y + endsAtBox.height / 2))).toBeLessThanOrEqual(1);
    for (const box of [speedBox, endsAtBox]) {
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(320);
    }
    await speedSelect.selectOption("1");
    await video.evaluate((element: HTMLVideoElement) => { element.playbackRate = 0.1; });
    await page.setViewportSize(viewport);
  }

  for (const button of await overlay.locator(".player-controls button:visible").all()) {
    const box = await button.boundingBox();
    expect(box!.width).toBeGreaterThanOrEqual(44);
    expect(box!.height).toBeGreaterThanOrEqual(44);
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(page.viewportSize()!.width);
  }
  await overlay.getByRole("button", { name: "Zavřít nastavení přehrávání" }).click();
  await page.screenshot({ path: `test-results/player-${test.info().project.name}.png` });
  if (await overlay.locator(".fullscreen-action").count()) await overlay.locator(".fullscreen-action").click();
  await overlay.dispatchEvent("pointermove", { pointerType: "mouse" });
  const maximized = await video.boundingBox();
  await expect(overlay).toHaveClass(/controls-hidden/, { timeout: 8000 });
  expect(await video.boundingBox()).toEqual(maximized);
  await overlay.dispatchEvent("pointermove", { pointerType: "mouse" });
  await overlay.getByRole("button", { name: "Zavřít přehrávač", exact: true }).click();
  await expect(overlay).toHaveCount(0);
});

test("a notice over a film covers neither the player's buttons nor its head", async ({ page, request }) => {
  await request.get(new URL("/proxy-control?mode=browser", addonManifest).href);
  await page.goto("/");
  await page.getByRole("button", { name: "Katalog", exact: true }).click();
  await chooseCatalog(page, /Filmy/, "movie");
  await page.getByRole("button", { name: /Zkušební film/ }).click();
  await pickAddonStream(page);
  await page.getByRole("button", { name: "Přehrát", exact: true }).click();
  const overlay = page.locator(".player-overlay");
  await expect(overlay.locator(".player-bottom")).toBeVisible();
  // Notices come from work running elsewhere; one put beside the player stands for them all.
  await overlay.evaluate((element) => {
    const toast = document.createElement("div");
    toast.className = "toast";
    toast.textContent = "Metadata byla nalezena pro všechny položky v knihovně.";
    element.parentElement!.append(toast);
  });
  const notice = (await page.locator(".toast").last().boundingBox())!;
  const viewport = page.viewportSize()!;
  expect(notice.x).toBeGreaterThanOrEqual(0);
  expect(notice.x + notice.width).toBeLessThanOrEqual(viewport.width);
  const close = (await overlay.getByRole("button", { name: "Zavřít přehrávač", exact: true }).boundingBox())!;
  expect(notice.y).toBeGreaterThanOrEqual(close.y + close.height);
  const bottom = (await overlay.locator(".player-bottom").boundingBox())!;
  expect(notice.y + notice.height).toBeLessThanOrEqual(bottom.y);
});

test("large raised subtitles stay above the controls on phones", async ({ page, request }, testInfo) => {
  test.skip(!["mobile", "mobile-landscape", "mobile-landscape-small"].includes(testInfo.project.name), "phone subtitle layout");
  const saved = await request.patch("/api/settings", {
    data: { subtitleStyle: { size: 200, color: "white", textOpacity: 100, background: "none", backgroundOpacity: 75, edge: "shadow", position: 20 } },
  });
  expect(saved.ok()).toBe(true);
  try {
    await request.get(new URL("/proxy-control?mode=browser", addonManifest).href);
    await page.goto("/");
    await page.getByRole("button", { name: "Katalog", exact: true }).click();
    await chooseCatalog(page, /Filmy/, "movie");
    await page.getByRole("button", { name: /Zkušební film/ }).click();
    await pickAddonStream(page);
    await page.getByRole("button", { name: "Přehrát", exact: true }).click();
    const overlay = page.locator(".player-overlay");
    const video = overlay.locator("video");
    await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.currentTime), { timeout: 15_000 }).toBeGreaterThan(0);
    await video.evaluate(async (element: HTMLVideoElement) => {
      element.playbackRate = 0.1;
      await element.play();
      const track = element.addTextTrack("subtitles", "Layout", "cs");
      track.addCue(new VTTCue(0, 3600, "First subtitle line\nSecond subtitle line"));
      track.mode = "showing";
    });
    await overlay.dispatchEvent("pointermove", { pointerType: "mouse" });
    await expect(overlay).not.toHaveClass(/controls-hidden/);
    const cues = overlay.locator(".player-subtitles");
    await expect(cues).toBeVisible();

    const check = async () => {
      await overlay.dispatchEvent("pointermove", { pointerType: "mouse" });
      await expect(overlay).not.toHaveClass(/controls-hidden/);
      const viewport = page.viewportSize()!;
      const cueBox = (await cues.boundingBox())!;
      const bottomBox = (await overlay.locator(".player-bottom").boundingBox())!;
      expect(cueBox.x).toBeGreaterThanOrEqual(0);
      expect(cueBox.y).toBeGreaterThanOrEqual(0);
      expect(cueBox.x + cueBox.width).toBeLessThanOrEqual(viewport.width);
      expect(cueBox.y + cueBox.height).toBeLessThanOrEqual(viewport.height);
      expect(cueBox.y + cueBox.height).toBeLessThanOrEqual(bottomBox.y + 1);
    };

    await check();
    if (testInfo.project.name === "mobile") {
      const viewport = page.viewportSize()!;
      await page.setViewportSize({ width: 320, height: viewport.height });
      await check();
    }
  } finally {
    await request.patch("/api/settings", { data: { subtitleStyle: null } });
  }
});

test("picture in picture sits in the bar except on a phone held upright", async ({ page, request }, testInfo) => {
  await page.addInitScript(() => {
    Object.defineProperty(document, "pictureInPictureEnabled", { configurable: true, value: true });
    HTMLVideoElement.prototype.requestPictureInPicture = function () {
      return Promise.resolve({} as PictureInPictureWindow);
    };
  });
  await request.get(new URL("/proxy-control?mode=browser", addonManifest).href);
  await page.goto("/");
  await page.getByRole("button", { name: "Katalog", exact: true }).click();
  await chooseCatalog(page, /Filmy/, "movie");
  await page.getByRole("button", { name: /Zkušební film/ }).click();
  await pickAddonStream(page);
  await page.getByRole("button", { name: "Přehrát", exact: true }).click();
  const overlay = page.locator(".player-overlay");
  const video = overlay.locator("video");
  await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.currentTime), { timeout: 15_000 }).toBeGreaterThan(0);
  await overlay.dispatchEvent("pointermove", { pointerType: "mouse" });

  if (testInfo.project.name === "mobile") {
    const checkPortrait = async () => {
      await expect(overlay.locator(".player-view-controls .player-pip-toggle")).toHaveCount(0);
      await expect(overlay.locator(".player-controls > .player-pip-toggle")).toHaveCount(0);
      const controls = overlay.locator(".player-controls");
      const boxes = (await Promise.all(
        (await overlay.locator(".player-controls > button, .player-view-controls > button").all()).map((button) => button.boundingBox()),
      )).filter((box): box is NonNullable<typeof box> => box !== null && box.width > 0).sort((a, b) => a.x - b.x);
      expect(new Set(boxes.map((box) => Math.round(box.y + box.height / 2))).size).toBe(1);
      const gaps = boxes.slice(1).map((box, index) => box.x - boxes[index]!.x - boxes[index]!.width);
      expect(Math.max(...gaps) - Math.min(...gaps)).toBeLessThanOrEqual(1);
      expect(await controls.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(false);
    };
    await checkPortrait();
    const viewport = page.viewportSize()!;
    await page.setViewportSize({ width: 360, height: viewport.height });
    await checkPortrait();
    await page.setViewportSize({ width: 320, height: viewport.height });
    await checkPortrait();
    await overlay.dispatchEvent("pointermove", { pointerType: "mouse" });
    await overlay.getByRole("button", { name: "Nastavení přehrávání", exact: true }).click();
    await expect(overlay.locator(".player-settings .player-pip-row")).toBeVisible();
    await overlay.getByRole("button", { name: "Zavřít nastavení přehrávání" }).click();
    await page.setViewportSize(viewport);
  }

  if (testInfo.project.name === "mobile-landscape" || testInfo.project.name === "mobile-landscape-small") {
    await overlay.dispatchEvent("pointermove", { pointerType: "mouse" });
    const pip = overlay.locator(".player-pip-toggle");
    await expect(pip).toBeVisible();
    const box = (await pip.boundingBox())!;
    expect(box.width).toBeGreaterThanOrEqual(44);
    expect(box.height).toBeGreaterThanOrEqual(44);
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(page.viewportSize()!.width);
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.y + box.height).toBeLessThanOrEqual(page.viewportSize()!.height);
    expect(await overlay.locator(".player-controls").evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(false);
  }

  await overlay.dispatchEvent("pointermove", { pointerType: "mouse" });
  await overlay.getByRole("button", { name: "Zavřít přehrávač", exact: true }).click();
});

test("fill-screen toggle is presentation-only, reversible and resets when the player closes", async ({ page, request }) => {
  await request.get(new URL("/proxy-control?mode=browser", addonManifest).href);
  await page.goto("/");
  await page.getByRole("button", { name: "Katalog", exact: true }).click();
  await chooseCatalog(page, /Filmy/, "movie");
  await page.getByRole("button", { name: /Zkušební film/ }).click();
  await pickAddonStream(page);
  const play = page.getByRole("button", { name: "Přehrát", exact: true });
  const playbackRequests: string[] = [];
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith("/api/playback") && request.method() !== "GET" && !path.endsWith("/ping")) playbackRequests.push(`${request.method()} ${path}`);
  });
  await play.click();
  const overlay = page.locator(".player-overlay");
  const video = overlay.locator("video");
  await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.currentTime), { timeout: 15_000 }).toBeGreaterThan(0);
  await video.evaluate(async (element: HTMLVideoElement) => { element.loop = true; if (element.ended) await element.play(); });
  await overlay.dispatchEvent("pointermove", { pointerType: "mouse" });

  const fillScreen = overlay.getByRole("button", { name: "Vyplnit obrazovku", exact: true });
  await expect(video).toHaveCSS("object-fit", "contain");
  await expect(fillScreen).toHaveAttribute("aria-pressed", "false");

  // Subtitles sit on their own layer and must not move when the picture zooms, unless they lie right under it.
  await video.evaluate((element: HTMLVideoElement) => {
    const track = element.addTextTrack("subtitles", "Layout", "cs");
    track.addCue(new VTTCue(0, 3600, "First subtitle line\nSecond subtitle line"));
    track.mode = "showing";
  });
  const cues = overlay.locator(".player-subtitles");
  await expect(cues).toBeVisible();
  const cueBox = await cues.boundingBox();

  await video.evaluate((element: HTMLVideoElement) => { element.dataset.fillMarker = "kept"; });
  const requestsBefore = [...playbackRequests];
  const playingBefore = await video.evaluate((element: HTMLVideoElement) => element.currentTime);
  await fillScreen.click();
  await expect(video).toHaveCSS("object-fit", "cover");
  await expect(video).toHaveCSS("object-position", "50% 50%");
  await expect(overlay.locator(".player-host")).toHaveCSS("overflow", "hidden");
  await expect(fillScreen).toHaveAttribute("aria-pressed", "true");
  // The toggle only restyles the picture: the same media element keeps playing.
  expect(await video.evaluate((element: HTMLVideoElement) => element.dataset.fillMarker)).toBe("kept");
  await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.currentTime)).toBeGreaterThan(playingBefore);
  await expect(cues).toBeVisible();
  await overlay.dispatchEvent("pointermove", { pointerType: "mouse" });
  await expect(overlay).not.toHaveClass(/controls-hidden/);
  if (await overlay.getAttribute("data-subtitles-above-controls") === null) expect(await cues.boundingBox()).toEqual(cueBox);

  await fillScreen.click();
  await expect(video).toHaveCSS("object-fit", "contain");
  await expect(fillScreen).toHaveAttribute("aria-pressed", "false");
  expect(playbackRequests).toEqual(requestsBefore);

  await fillScreen.click();
  await expect(fillScreen).toHaveAttribute("aria-pressed", "true");
  await overlay.getByRole("button", { name: "Zavřít přehrávač", exact: true }).click();
  await expect(overlay).toHaveCount(0);
  await play.click();
  await expect(overlay.locator("video")).toHaveCSS("object-fit", "contain");
  await overlay.dispatchEvent("pointermove", { pointerType: "mouse" });
  await expect(overlay.getByRole("button", { name: "Vyplnit obrazovku", exact: true })).toHaveAttribute("aria-pressed", "false");
  await overlay.getByRole("button", { name: "Zavřít přehrávač", exact: true }).click();
});

test("video clicks dismiss controls and settings; double-click toggles fullscreen", async ({ page, request }) => {
  await request.get(new URL("/proxy-control?mode=browser", addonManifest).href);
  await page.goto("/");
  await page.getByRole("button", { name: "Katalog", exact: true }).click();
  await chooseCatalog(page, /Filmy/, "movie");
  await page.getByRole("button", { name: /Zkušební film/ }).click();
  await pickAddonStream(page);
  await page.getByRole("button", { name: "Přehrát", exact: true }).click();
  const overlay = page.locator(".player-overlay");
  const video = overlay.locator("video");
  await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.currentTime), { timeout: 15_000 }).toBeGreaterThan(0);
  await video.evaluate(async (element: HTMLVideoElement) => { element.playbackRate = 0.1; await element.play(); });
  await overlay.dispatchEvent("pointermove", { pointerType: "mouse" });
  await expect(overlay).not.toHaveClass(/controls-hidden/);
  await video.dispatchEvent("click");
  await expect(overlay).toHaveClass(/controls-hidden/);
  await video.dispatchEvent("click");
  await expect(overlay).not.toHaveClass(/controls-hidden/);
  await overlay.getByRole("button", { name: "Nastavení přehrávání", exact: true }).click();
  await expect(overlay.locator(".player-settings")).toBeVisible();
  await video.dispatchEvent("click");
  await expect(overlay.locator(".player-settings")).toHaveCount(0);
  await expect(overlay).toHaveClass(/controls-hidden/);
  await video.dispatchEvent("click");
  const supportsFullscreen = await overlay.evaluate((element) => Boolean(
    (typeof element.requestFullscreen === "function" && document.fullscreenEnabled)
    || (element as HTMLElement & { webkitRequestFullscreen?: () => void }).webkitRequestFullscreen,
  ));
  const hasFinePointer = await page.evaluate(() => window.matchMedia("(pointer: fine)").matches);
  if (!hasFinePointer) {
    // Without a fine pointer the double click must not reach the fullscreen toggle. It cannot
    // be checked by asserting that nothing is fullscreen, though: a touch phone held sideways
    // is put into fullscreen by the player itself on the first gesture, which Chromium on
    // Android allows and iOS Safari does not, so the two coarse projects start this line in
    // different states. What has to hold in both is that the gesture changes nothing.
    const fullscreenBefore = await page.evaluate(() => document.fullscreenElement !== null);
    await video.dispatchEvent("dblclick");
    await page.waitForTimeout(400);
    expect(await page.evaluate(() => document.fullscreenElement !== null),
      "a double click toggled fullscreen on a touch screen").toBe(fullscreenBefore);
    await expect(overlay.locator(".fullscreen-notice")).toHaveCount(0);
    return;
  }
  if (!supportsFullscreen) {
    await expect(overlay.locator(".fullscreen-action")).toHaveCount(0);
    await expect(video).toBeVisible();
    return;
  }
  await page.evaluate(async () => { if (document.fullscreenElement) await document.exitFullscreen(); });
  await overlay.dispatchEvent("pointermove", { pointerType: "mouse" });
  await video.dblclick();
  await expect.poll(() => page.evaluate(() => document.fullscreenElement?.classList.contains("player-overlay"))).toBe(true);
  await expect(overlay.locator(".fullscreen-action")).toHaveAttribute("aria-label", "Ukončit celou obrazovku");
  await video.dblclick();
  await expect.poll(() => page.evaluate(() => document.fullscreenElement === null)).toBe(true);
  await overlay.locator(".fullscreen-action").click();
  await expect.poll(() => page.evaluate(() => document.fullscreenElement?.classList.contains("player-overlay"))).toBe(true);
  // Entering fullscreen reaches the player through a listener of its own, and the cursor
  // countdown is armed by an effect of that state rather than by the click. Waiting for the
  // button to say the player knows is what keeps the jumps below from being measured from
  // before the countdown existed.
  await expect(overlay.locator(".fullscreen-action")).toHaveAttribute("aria-label", "Ukončit celou obrazovku");
  await page.clock.install();
  // Pause a second *ahead* of the browser's clock rather than "now": the timestamp is read in
  // Node and reaches the browser after a round trip, and on a busy runner that instant is
  // already in the past -- which the clock refuses ("Cannot fast-forward to the past").
  await page.clock.pauseAt(new Date(Date.now() + 1_000));
  // That effect is a task of React's, not of the clock's, and it can land between the two jumps
  // below: a countdown armed after the first one is due a whole idle timeout later, which reads
  // as "the cursor never hides". Every round therefore starts with a pointer move, so the
  // 9999/1 pair measures the countdown that move armed, wherever the effect happened to land.
  await expect(async () => {
    await overlay.dispatchEvent("pointermove", { pointerType: "mouse" });
    await page.clock.fastForward(9_999);
    await expect(overlay).not.toHaveClass(/cursor-hidden/);
    await page.clock.fastForward(1);
    await expect(overlay).toHaveClass(/cursor-hidden/, { timeout: 1_000 });
  }).toPass({ timeout: 15_000 });
  await expect(video).toHaveCSS("cursor", "none");
  await overlay.dispatchEvent("pointermove", { pointerType: "mouse" });
  await expect(overlay).not.toHaveClass(/cursor-hidden/);
  await overlay.locator(".fullscreen-action").click();
  await expect.poll(() => page.evaluate(() => document.fullscreenElement === null)).toBe(true);
  await page.clock.fastForward(10_000);
  await expect(overlay).not.toHaveClass(/cursor-hidden/);
});
