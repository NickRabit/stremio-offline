import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { execFile } from "node:child_process";
import { rm } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { reopen } from "./nav";

const file = "Společný film.webm";
const target = path.join(path.resolve("e2e/.tmp/downloads"), file);
const guest = { username: "party-guest", password: "party-guest-password" };

// The fixture clip is two seconds long: looped, there is a film to watch together.
test.beforeAll(async () => {
  await promisify(execFile)("ffmpeg", [
    "-hide_banner", "-loglevel", "error", "-stream_loop", "59", "-i", path.resolve("e2e/fixtures/media/sample.mp4"),
    "-c:v", "libvpx-vp9", "-c:a", "libopus", "-y", target,
  ]);
});
test.afterAll(async () => { await rm(target, { force: true }); });

/** Where the film is on one page, reckoned to one moment of the real clock both pages share. */
const place = (page: Page) => page.evaluate(() => {
  const video = document.querySelector("video")!;
  return { film: video.currentTime, at: performance.timeOrigin + performance.now(), paused: video.paused };
});

const apart = async (one: Page, other: Page) => {
  const [a, b] = await Promise.all([place(one), place(other)]);
  if (a.paused !== b.paused) return Infinity;
  return Math.abs(a.film - b.film - (a.paused ? 0 : (a.at - b.at) / 1000));
};

test("two accounts watch in step although one has a wrong clock and a slow line", async ({ page: host, request, browser }) => {
  let context: BrowserContext | undefined;
  let accountId: string | undefined;
  const opened: Array<{ id: string; visibleTo: string[] }> = [];
  try {
    const created = await request.post("/api/users", { data: { ...guest, role: "user" } });
    expect(created.status()).toBe(201);
    accountId = (await created.json() as { id: string }).id;

    context = await browser.newContext({ storageState: { cookies: [], origins: [] } });
    expect((await context.request.post("/api/auth/login", { data: { ...guest, remember: true } })).ok()).toBe(true);
    // Both pages run on one computer, so its clock would hide a wrong reckoning.
    await context.addInitScript(() => {
      const real = Date.now.bind(Date);
      Date.now = () => real() + 47_000;
    });
    await context.route("**/api/live/clock", async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 150));
      const response = await route.fetch();
      await new Promise((resolve) => setTimeout(resolve, 150));
      await route.fulfill({ response });
    });

    await host.goto("/");
    await host.getByRole("button", { name: "Knihovna", exact: true }).click();
    const tile = host.locator(".browse-item").filter({ hasText: "Společný film" }).first();
    await tile.locator("button").last().click();
    await host.getByRole("button", { name: "Sledovat společně", exact: true }).click();
    await expect(host.locator("video")).toBeVisible();
    await expect(host.locator("video")).toHaveJSProperty("paused", true);
    if (!await host.locator(".party-code").isVisible()) await host.locator(".player-party-toggle").click();
    const code = (await host.locator(".party-code").textContent())!.replace(/\s/g, "");
    await host.keyboard.press("Escape");

    const viewer = await context.newPage();
    await viewer.goto(`/?party=${code}`);
    // The library is not theirs yet, and the refusal does not say what is being watched.
    const invitation = viewer.getByRole("dialog", { name: "Sledovat společně" });
    await expect(invitation).toContainText("Váš účet nemůže otevřít to, co ostatní sledují.");
    await expect(invitation).not.toContainText("Společný film");

    const libraries = await (await request.get("/api/libraries")).json() as Array<{ id: string; visibleTo: string[] }>;
    for (const library of libraries) {
      opened.push(library);
      expect((await request.patch(`/api/libraries/${library.id}`, { data: { visibleTo: [...library.visibleTo, accountId] } })).ok()).toBe(true);
    }
    await reopen(viewer, `/?party=${code}`);
    await expect(viewer.locator(".party-preview")).toContainText("Společný film");
    await viewer.getByRole("button", { name: "Sledovat tady", exact: true }).click();
    await expect(viewer.locator("video")).toBeVisible();

    await host.keyboard.press("Space");
    await expect(viewer.locator("video")).toHaveJSProperty("paused", false);
    await expect.poll(() => apart(host, viewer), { timeout: 20_000 }).toBeLessThan(0.3);

    // The guest moves everybody, and is named for it.
    const before = (await place(host)).film;
    await viewer.keyboard.press("ArrowRight");
    await expect(host.getByText(/party-guest: posun na/)).toBeVisible();
    await expect.poll(async () => (await place(host)).film - before).toBeGreaterThan(8);
    await expect.poll(() => apart(host, viewer), { timeout: 20_000 }).toBeLessThan(0.3);

    await viewer.keyboard.press("Space");
    await expect(host.locator("video")).toHaveJSProperty("paused", true);
    await expect.poll(() => apart(host, viewer)).toBeLessThan(0.3);
  } finally {
    await context?.close();
    for (const { id, visibleTo } of opened) await request.patch(`/api/libraries/${id}`, { data: { visibleTo } });
    if (accountId) await request.delete(`/api/users/${accountId}`);
  }
});
