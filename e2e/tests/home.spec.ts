import { expect, test } from "@playwright/test";
import { forgetFilm } from "./film-progress";
import { goToView, menuItem } from "./nav";

// Home is built from what the account already holds, so the journeys seed that state through
// the API and read it back through the page. Layout across the viewport matrix is covered by
// the invariants and accessibility specs, which list Home with the other views.

test.beforeEach(async ({ request }) => { await forgetFilm(request); });
test.afterEach(async ({ request }) => { await forgetFilm(request); });

const seedFilm = (request: import("@playwright/test").APIRequestContext) =>
  request.post("/api/progress", { data: { key: "movie:tt-e2e-movie", title: "Zkušební film", position: 30, duration: 600 } });

test("Home shows the title that was left half watched and Forget progress removes it", async ({ page, request }) => {
  expect((await seedFilm(request)).ok()).toBe(true);
  await page.goto("/");
  await goToView(page, "Domů");

  const shelf = page.locator(".home-row", { has: page.getByRole("heading", { name: "Pokračovat ve sledování" }) });
  const card = shelf.locator(".browse-item", { hasText: "Zkušební film" });
  await expect(card).toBeVisible();
  // The shelf's heading already says Continue; the card does not repeat it.
  await expect(card).not.toContainText("Pokračovat");

  await card.getByRole("button", { name: /Akce pro/ }).click();
  await page.getByRole("button", { name: "Zapomenout postup" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Zapomenout postup" }).click();
  await expect(card).toHaveCount(0);
  expect(await (await request.get(`/api/progress/${encodeURIComponent("movie:tt-e2e-movie")}`)).json()).toBeNull();
});

test("a card opens the catalogue title it remembers", async ({ page, request }) => {
  expect((await seedFilm(request)).ok()).toBe(true);
  await page.goto("/");
  await goToView(page, "Domů");
  const shelf = page.locator(".home-row", { has: page.getByRole("heading", { name: "Pokračovat ve sledování" }) });
  await shelf.locator(".browse-item", { hasText: "Zkušební film" }).getByRole("button").first().click();
  // The shared detail the libraries use, over Home: closing it puts Home back.
  await expect(page.locator(".catalogue-title-detail")).toContainText("Zkušební film");
});

test.describe("compact navigation", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("More holds the other destinations, closes on Escape and gives focus back", async ({ page }) => {
    await page.goto("/");
    const nav = page.locator("aside.sidebar nav");
    await expect(nav.locator("button:visible")).toHaveCount(5);
    const more = nav.getByRole("button", { name: "Více", exact: true });
    await more.click();
    await expect(more).toHaveAttribute("aria-expanded", "true");
    await expect(menuItem(page, "Nastavení")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toHaveCount(0);
    await expect(more).toBeFocused();

    await goToView(page, "Nastavení");
    await expect(page.locator("main.view-settings")).toBeVisible();
    await expect(more).toHaveClass(/active/);
  });
});

test.describe("phone Home loading", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("a shelf keeps its height while its cards load", async ({ page }) => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let catalogRequests = 0;
    await page.route("**/api/home**", async (route) => {
      const rows = new URL(route.request().url()).searchParams.get("rows") ?? "";
      if (!rows.includes("catalog:")) return route.continue();
      catalogRequests += 1;
      await held;
      await route.continue();
    });

    await page.goto("/");
    await goToView(page, "Domů");
    const shelf = page.locator(".home-row", { has: page.getByRole("heading", { name: /Filmy/ }) });
    await expect.poll(() => catalogRequests).toBeGreaterThan(0);
    const waiting = await shelf.boundingBox();
    expect(waiting).not.toBeNull();

    release();
    await expect(shelf.locator(".home-card").first()).toBeVisible();
    const loaded = await shelf.boundingBox();
    expect(loaded).not.toBeNull();
    expect(Math.abs(loaded!.height - waiting!.height)).toBeLessThanOrEqual(1);
  });

  test("a reload draws the last Home before the server answers", async ({ page, request }) => {
    expect((await seedFilm(request)).ok()).toBe(true);
    await page.goto("/");
    await goToView(page, "Domů");
    const continueWatching = page.locator(".home-row", { has: page.getByRole("heading", { name: "Pokračovat ve sledování" }) });
    await expect(continueWatching.locator(".browse-item", { hasText: "Zkušební film" })).toBeVisible();
    await expect.poll(() => page.evaluate(() => Object.keys(localStorage).some((key) =>
      key.startsWith("home-cache:") && (localStorage.getItem(key) ?? "").includes("Zkušební film")))).toBe(true);

    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let requests = 0;
    await page.route("**/api/home**", async (route) => {
      requests += 1;
      await held;
      await route.continue();
    });

    try {
      await page.reload();
      await goToView(page, "Domů");
      await expect.poll(() => requests).toBeGreaterThan(0);
      await expect(continueWatching.locator(".browse-item", { hasText: "Zkušební film" })).toBeVisible();
    } finally {
      release();
    }
  });
});

test("a phone never breaks a detail action's label inside a word", async ({ page, request }) => {
  await page.setViewportSize({ width: 360, height: 780 });
  expect((await seedFilm(request)).ok()).toBe(true);
  // A trailer adds the fifth button, the row the owner saw break "Zhlédnuto" on a 375 px phone.
  await page.route("**/api/meta/movie/*/extras*", async (route) => {
    const response = await route.fetch();
    const extras = await response.json() as Record<string, unknown>;
    await route.fulfill({ response, json: { ...extras, videos: [{ kind: "trailer", key: "e2e-trailer", name: "Trailer", language: "cs" }] } });
  });
  await page.goto("/");
  await goToView(page, "Domů");
  const shelf = page.locator(".home-row", { has: page.getByRole("heading", { name: "Pokračovat ve sledování" }) });
  await shelf.locator(".browse-item", { hasText: "Zkušební film" }).getByRole("button").first().click();
  // A title with a saved position carries the fullest row: from the start, watched, device, favourite.
  const actions = page.locator(".catalogue-title-detail .detail-secondary .detail-icon");
  await expect.poll(() => actions.count()).toBeGreaterThanOrEqual(5);
  const broken = await actions.evaluateAll((buttons) => buttons.flatMap((button) => {
    const words: string[] = [];
    const walker = document.createTreeWalker(button, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const text = node.textContent ?? "";
      for (const match of text.matchAll(/\S+/g)) {
        const range = document.createRange();
        range.setStart(node, match.index!);
        range.setEnd(node, match.index! + match[0].length);
        const lines = new Set([...range.getClientRects()].map((rect) => Math.round(rect.top)));
        if (lines.size > 1) words.push(match[0]);
      }
    }
    return words;
  }));
  expect(broken).toEqual([]);
});

test("a slow catalogue list never invites the owner to add a first addon", async ({ page }) => {
  let release!: () => void;
  const held = new Promise<void>((done) => { release = done; });
  await page.route("**/api/catalogs", async (route) => { await held; await route.fallback(); });
  await page.goto("/");
  await expect(page.getByRole("status").filter({ hasText: "Načítám" }).first()).toBeVisible();
  await expect(page.getByText("Přidejte první Stremio doplněk")).toHaveCount(0);
  // Nor does the sidebar claim that no addon is active before it has asked.
  await expect(page.locator(".sidebar-bottom strong")).toHaveText("–");
  release();
  await expect(page.locator(".sidebar-bottom strong")).not.toHaveText("–");
  await expect(page.getByText("Přidejte první Stremio doplněk")).toHaveCount(0);
});
