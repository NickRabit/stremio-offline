import { expect, test, type Page } from "@playwright/test";
import { chooseCatalog } from "./catalog-picker";

/** The catalogue opened the way a person opens it: the view, then the listing to browse. */
const openCatalogue = async (page: Page, label: RegExp) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Katalog", exact: true }).click();
  await chooseCatalog(page, label, /seri/i.test(label.source) ? "series" : "movie");
};

/** The one way into the full detail, whichever of its two homes is on screen. */
const info = (page: Page) => page.locator(".detail-panel .detail-info:visible");

test("a show played from the full detail carries its own episode and plays the next one", async ({ page }) => {
  await openCatalogue(page, /Seriály/);
  await page.getByRole("button", { name: /Zkušební seriál/ }).click();
  await page.locator(".detail-panel").getByRole("button", { name: /První díl/ }).click();
  await expect(page.locator(".detail-panel .stream-list button").first()).toBeVisible();
  // The addon's own row: a library copy plays as a file, with the library's next file rather than
  // the show's next episode.
  await page.locator(".detail-panel .stream-list").getByRole("button", { name: /E2E 1080p/ }).click();
  await info(page).click();
  const main = page.locator("main.view-title-detail");
  await expect(main).toBeVisible();

  await main.getByRole("button", { name: "Přehrát", exact: true }).click();
  const player = page.locator(".player-overlay");
  await expect(player).toBeVisible();
  // The episode on screen travels with the title, and the next one comes from the detail's own
  // show, never from whatever the browse panel happens to have selected behind it.
  await expect(player.locator(".player-head strong")).toHaveText("Zkušební seriál · S1 · E1 · První díl");
  await expect(player.locator(".next-episode")).toHaveAttribute("title", /Druhý díl/);

  await player.locator(".next-episode").click();
  await expect(player.locator(".player-head strong")).toHaveText("Zkušební seriál · S1 · E2 · Druhý díl");
  await player.getByRole("button", { name: "Zavřít přehrávač", exact: true }).click();
  await expect(player).toHaveCount(0);
  await expect(main.locator(".episode-card")).toContainText("01×02");
  await expect(main.locator(".episode-card")).toContainText("Druhý díl");
});

test("the player's save arrow opens the destination dialog above the playing episode", async ({ page }) => {
  await openCatalogue(page, /Seriály/);
  await page.getByRole("button", { name: /Zkušební seriál/ }).click();
  await page.locator(".detail-panel").getByRole("button", { name: /První díl/ }).click();
  // The addon's own row: a library copy plays as a file, which has no library save at all.
  await page.locator(".detail-panel .stream-list").getByRole("button", { name: /E2E 1080p/ }).click();
  await info(page).click();
  const main = page.locator("main.view-title-detail");
  await main.getByRole("button", { name: "Přehrát", exact: true }).click();
  const player = page.locator(".player-overlay");
  await expect(player.locator(".player-head strong")).toHaveText("Zkušební seriál · S1 · E1 · První díl");
  // The sample is a few seconds long: slowed down and held, it stays on screen with its controls.
  await player.locator("video").evaluate((video: HTMLVideoElement) => {
    video.defaultPlaybackRate = 0.1;
    video.playbackRate = 0.1;
    video.pause();
  });
  await player.dispatchEvent("pointermove");
  if (!await player.locator("#player-settings").isVisible()) await player.locator(".player-settings-toggle").dispatchEvent("click");
  await expect(player.locator("#player-settings")).toBeVisible();

  await player.locator("#player-settings").screenshot({ path: test.info().outputPath("player-save-split.png") });
  const posts: string[] = [];
  page.on("request", (request) => { if (request.method() === "POST" && new URL(request.url()).pathname === "/api/downloads") posts.push(request.url()); });
  await player.locator(".player-save-split").getByRole("button", { name: "Uložit jinam…" }).click();
  const dialog = page.locator('[role="dialog"][aria-labelledby="bulk-dialog-title"]');
  await expect(dialog).toBeVisible();
  // The dialog is what a click in its middle reaches, not the player drawn behind it.
  const topmost = await dialog.locator(".bulk-card").evaluate((card) => {
    const box = card.getBoundingClientRect();
    return card.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2));
  });
  expect(topmost).toBe(true);
  await page.screenshot({ path: test.info().outputPath("player-save-dialog.png") });

  // Keys typed in the dialog belong to it: Escape closes the dialog and leaves the player open.
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(player).toBeVisible();
  expect(posts).toEqual([]);
});

test("the next episode's sources are read again when the episode ran longer than they last", async ({ page }) => {
  // The server forgets a listed source after 30 minutes, about one episode. A list read when the
  // episode started is no longer playable when it ends, so the player has to ask again before it
  // starts the next one.
  await page.clock.install();
  const events: string[] = [];
  page.on("request", (request) => {
    const url = decodeURIComponent(request.url());
    if (url.includes("/api/streams/") && url.includes(":1:2")) events.push("sources");
    if (request.method() === "POST" && new URL(url).pathname === "/api/playback") events.push("playback");
  });
  await openCatalogue(page, /Seriály/);
  await page.getByRole("button", { name: /Zkušební seriál/ }).click();
  await page.locator(".detail-panel").getByRole("button", { name: /První díl/ }).click();
  await page.locator(".detail-panel .stream-list").getByRole("button", { name: /E2E 1080p/ }).click();
  await info(page).click();
  const main = page.locator("main.view-title-detail");
  await main.getByRole("button", { name: "Přehrát", exact: true }).click();
  const player = page.locator(".player-overlay");
  await expect(player.locator(".next-episode")).toHaveAttribute("title", /Druhý díl/);
  await expect.poll(() => events.includes("sources")).toBe(true);

  await page.clock.fastForward("31:00");
  const clicked = events.length;
  await player.locator(".next-episode").click();
  await expect(player.locator(".player-head strong")).toHaveText("Zkušební seriál · S1 · E2 · Druhý díl");
  await expect.poll(() => events.slice(clicked).includes("playback")).toBe(true);
  const afterClick = events.slice(clicked);
  const beforeStart = events.slice(0, clicked + afterClick.indexOf("playback"));
  const lastRead = beforeStart.lastIndexOf("sources");
  // Read after the half hour went by: during the jump or on the click, never only at the start.
  expect(lastRead).toBeGreaterThanOrEqual(events.indexOf("sources") + 1);
});

test("the full detail settles in one step while its extras and sources are still on their way", async ({ page }) => {
  const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));
  await page.route("**/api/meta/movie/*/extras*", async (route) => {
    await wait(900);
    await route.fulfill({ json: {
      source: "tmdb", originalTitle: "Test Film Original", originalLanguage: "en", ageRating: "15",
      ratings: { imdb: "7.1", tmdb: 6.9, tmdbVotes: 1200 },
      people: [
        { name: "Ada Director", role: "director" },
        ...Array.from({ length: 8 }, (_, index) => ({ name: `Actor ${index}`, role: "cast", character: `Role ${index}` })),
      ],
      videos: Array.from({ length: 3 }, (_, index) => ({ key: `video-${index}`, name: `Trailer ${index}`, kind: "trailer", thumbnail: "" })),
      related: Array.from({ length: 8 }, (_, index) => ({ type: "movie", id: `tt-related-${index}`, name: `Related ${index}`, year: "2020" })),
    } });
  });
  await page.route("**/api/streams/**", async (route) => { await wait(1800); await route.fallback(); });
  await openCatalogue(page, /Filmy/);
  await page.getByRole("button", { name: /Zkušební film/ }).click();
  await expect(info(page)).toBeVisible();
  await page.evaluate(() => {
    const store = window as unknown as { __shift: number };
    store.__shift = 0;
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries() as Array<PerformanceEntry & { value: number; hadRecentInput: boolean }>) {
        if (!entry.hadRecentInput) store.__shift += entry.value;
      }
    }).observe({ type: "layout-shift" });
  });
  await info(page).click();
  const main = page.locator("main.view-title-detail");
  await expect(main.locator(".detail-tech")).toBeVisible({ timeout: 10_000 });
  await expect(main.locator(".title-extras .person").first()).toBeVisible();
  await page.waitForTimeout(400);
  const shift = await page.evaluate(() => (window as unknown as { __shift: number }).__shift);
  // Skeletons stand where the content lands, so the page barely moves while it fills in.
  expect(shift).toBeLessThan(0.03);
});

test("the full detail draws landscape related titles and restores the source title on Back", async ({ page }) => {
  await page.route("**/api/meta/movie/*/extras*", (route) => route.fulfill({ json: {
    source: "addon",
    relatedShape: "landscape",
    related: [
      { type: "series", id: "tt-e2e-series", name: "Zkušební seriál" },
      { type: "movie", id: "tt-e2e-related", name: "Další film" },
    ],
  } }));
  await openCatalogue(page, /Filmy/);
  await page.getByRole("button", { name: /Zkušební film/ }).click();
  await info(page).click();
  const main = page.locator("main.view-title-detail");
  const relatedRow = main.locator(".title-extras .extras-row.related-landscape");
  await expect(relatedRow).toHaveCount(1);
  const art = relatedRow.locator(".related-art").first();
  await expect(art).toBeVisible();
  const box = (await art.boundingBox())!;
  expect(box.width).toBeGreaterThan(box.height);

  await relatedRow.locator(".related").first().click();
  await expect(main.locator(".library-title-detail h2")).toHaveText("Zkušební seriál");
  await main.locator(".browse-head .library-back").click();
  await expect(main.locator(".library-title-detail h2")).toHaveText("Zkušební film");
});

test("an addon row loads near the screen and opens a paged grid layer", async ({ page }) => {
  await page.route("**/api/meta/movie/tt-e2e-movie/extras*", (route) => route.fulfill({ json: {
    source: "addon",
    rows: [{
      kind: "studio",
      name: "Example Studio",
      items: [],
      more: {
        addon: "example-addon",
        type: "movie",
        catalog: "studio",
        extra: { studio: "example" },
      },
    }],
  } }));
  await page.route((url) => url.pathname === "/api/catalog" && url.searchParams.get("extra.studio") === "example",
    (route) => route.fulfill({ json: [
      { type: "movie", id: "tt-e2e-studio-1", name: "Studio First", releaseInfo: "2024", posterShape: "landscape" },
      { type: "movie", id: "tt-e2e-studio-2", name: "Studio Second", releaseInfo: "2025", posterShape: "landscape" },
    ] }));
  await openCatalogue(page, /Filmy/);
  await page.getByRole("button", { name: /Zkušební film/ }).click();
  await info(page).click();
  const main = page.locator("main.view-title-detail");
  const row = main.locator(".title-extras .extras-row.addon-row");
  await row.scrollIntoViewIfNeeded();
  const tiles = row.locator(".related:not(.row-show-all)");
  await expect(tiles).toHaveCount(2);
  await expect(tiles.nth(0)).toContainText("Studio First");
  await expect(tiles.nth(1)).toContainText("Studio Second");

  // Two ways in: the heading button and the card at the end of the strip.
  await expect(row.locator(".related.row-show-all")).toHaveText("Zobrazit vše");
  await row.locator(".extras-row-head").getByRole("button", { name: "Zobrazit vše", exact: true }).click();
  const grid = main.locator(":scope > .addon-row-view");
  await expect(grid).toBeVisible();
  await expect(grid.locator("h3")).toHaveText("Studio: Example Studio");
  await expect(grid.locator(".poster-card")).toHaveCount(2);
  await grid.locator(".poster-card").first().click();
  await expect(main.locator(".library-title-detail h2")).toHaveText("Studio First");
  await main.locator(".browse-head .library-back").click();
  await expect(grid).toBeVisible();
  await expect(grid.locator("h3")).toHaveText("Studio: Example Studio");
  await grid.getByRole("button", { name: "Zpět", exact: true }).click();
  await expect(main.locator(".addon-row-view")).toHaveCount(0);
  await expect(main.locator(".library-title-detail h2")).toHaveText("Zkušební film");

  await row.locator(".related.row-show-all").click();
  await expect(grid).toBeVisible();
  await expect(grid.locator("h3")).toHaveText("Studio: Example Studio");
});

test("an addon related row opens its paged grid and returns with Back", async ({ page }) => {
  await page.route("**/api/meta/movie/tt-e2e-movie/extras*", (route) => route.fulfill({ json: {
    source: "addon",
    related: [
      { type: "movie", id: "tt-e2e-related-1", name: "Example Related First" },
      { type: "movie", id: "tt-e2e-related-2", name: "Example Related Second" },
    ],
    relatedMore: {
      addon: "example-addon",
      type: "movie",
      catalog: "example-related",
      extra: { related: "example-title" },
    },
  } }));
  await page.route((url) => url.pathname === "/api/catalog" && url.searchParams.get("extra.related") === "example-title",
    (route) => route.fulfill({ json: [
      { type: "movie", id: "tt-e2e-related-more-1", name: "Related More First", releaseInfo: "2024" },
      { type: "movie", id: "tt-e2e-related-more-2", name: "Related More Second", releaseInfo: "2025" },
    ] }));
  await openCatalogue(page, /Filmy/);
  await page.getByRole("button", { name: /Zkušební film/ }).click();
  await info(page).click();
  const main = page.locator("main.view-title-detail");
  const row = main.locator(".title-extras .extras-row:has(.extras-row-head)");
  await row.scrollIntoViewIfNeeded();
  await expect(row.locator("h3")).toHaveText("Podobné tituly");
  await expect(row.locator(".related.row-show-all")).toHaveText("Zobrazit vše");

  await row.locator(".extras-row-head").getByRole("button", { name: "Zobrazit vše", exact: true }).click();
  const grid = main.locator(":scope > .addon-row-view");
  await expect(grid).toBeVisible();
  await expect(grid.locator("h3")).toHaveText("Podobné tituly");
  const cards = grid.locator(".poster-card");
  await expect(cards).toHaveCount(2);
  await expect(cards.nth(0)).toContainText("Related More First");
  await expect(cards.nth(1)).toContainText("Related More Second");

  await grid.getByRole("button", { name: "Zpět", exact: true }).click();
  await expect(grid).toHaveCount(0);
  await expect(main.locator(".library-title-detail h2")).toHaveText("Zkušební film");
});

test("the full detail shows every film series part and opens a part's detail", async ({ page }) => {
  await page.route("**/api/meta/movie/*/film-series*", (route) => route.fulfill({ json: {
    series: {
      tmdbId: 100,
      name: "Test Series",
      parts: [
        {
          tmdbId: 101, id: "tt-e2e-series-current", name: "Current Film", year: "2024",
          released: true, current: true, available: [], availabilityUnknown: true, watched: false,
        },
        {
          tmdbId: 102, id: "tt-e2e-series-local", name: "Local Film", year: "2025",
          released: true, current: false, available: ["local"], watched: false,
        },
        {
          tmdbId: 103, id: "tt-e2e-series-upcoming", name: "Upcoming Film", year: "2027",
          released: false, current: false, available: [], watched: false,
        },
      ],
    },
  } }));
  await openCatalogue(page, /Filmy/);
  await page.getByRole("button", { name: /Zkušební film/ }).click();
  await info(page).click();
  const main = page.locator("main.view-title-detail");
  const tiles = main.locator(".film-series .film-series-part");
  await expect(tiles).toHaveCount(3);
  await expect(tiles.nth(0).locator(".state.unknown")).toHaveText(/.+/);
  await expect(tiles.nth(1).locator(".state.available")).toHaveText(/.+/);
  await expect(tiles.nth(2).locator(".state")).not.toHaveClass(/\b(?:available|unknown|watched)\b/);
  await expect(tiles.nth(2).locator(".state")).toHaveText(/.+/);
  await tiles.nth(1).click();
  await expect(main.locator(".library-title-detail h2")).toHaveText("Local Film");
});

test("missing films of a series are queued only after the list is confirmed", async ({ page }) => {
  let queued: number[] = [];
  const film = (tmdbId: number, name: string, more: Record<string, unknown> = {}) => ({
    tmdbId, id: `tt-e2e-series-${tmdbId}`, name, year: "2020", released: true, current: false, available: [], watched: false, ...more,
  });
  await page.route("**/api/meta/movie/*/film-series*", (route) => route.fulfill({ json: { series: {
    tmdbId: 100, name: "Test Series",
    parts: [
      film(101, "Current Film", { current: true, available: ["local"] }),
      ...[film(102, "Second Film"), film(103, "Third Film")]
        .map((part) => ({ ...part, ...(queued.includes(part.tmdbId) ? { download: "queued" } : { downloadable: true }) })),
      film(104, "Unchecked Film", { availabilityUnknown: true }),
      film(105, "Upcoming Film", { released: false }),
    ],
  } } }));
  const sent: Array<Record<string, unknown>> = [];
  await page.route("**/api/downloads/film-series", (route) => {
    const body = route.request().postDataJSON() as { parts: number[] };
    sent.push(body);
    queued = body.parts;
    return route.fulfill({ status: 201, json: { added: body.parts.length, skipped: 0, results: [] } });
  });
  await openCatalogue(page, /Filmy/);
  await page.getByRole("button", { name: /Zkušební film/ }).click();
  await info(page).click();
  const row = page.locator("main.view-title-detail .film-series");
  await row.locator(".film-series-get").click();

  const dialog = page.getByRole("dialog", { name: "Stáhnout chybějící filmy" });
  await expect(dialog.getByRole("checkbox")).toHaveCount(2);
  await expect(dialog.locator(".film-series-others li")).toHaveCount(2);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  expect(sent).toEqual([]);

  await row.locator(".film-series-get").click();
  await dialog.getByRole("checkbox", { name: /Third Film/ }).uncheck();
  await dialog.locator(".dialog-foot .primary").click();
  await expect(dialog).toHaveCount(0);
  expect(sent).toHaveLength(1);
  expect(sent[0]!.parts).toEqual([102]);
  await expect(row.locator(".film-series-part").nth(1).locator(".state")).toHaveText("Ve frontě stahování");
  await expect(row.locator(".film-series-get")).toHaveText(/1/);
});

test("the browse panel's corner counts every picture its gallery opens with", async ({ page }) => {
  await page.route("**/api/meta/**", async (route) => {
    if (new URL(route.request().url()).searchParams.get("gallery") !== "1") return route.fallback();
    const response = await route.fetch();
    const meta = await response.json() as Record<string, unknown>;
    return route.fulfill({ response, json: { ...meta, images: [
      { url: "/e2e-still-1.svg", kind: "still", shape: "wide" },
      { url: "/e2e-still-2.svg", kind: "still", shape: "wide" },
    ] } });
  });
  await openCatalogue(page, /Filmy/);
  await page.getByRole("button", { name: /Zkušební film/ }).click();
  const corner = page.locator(".detail-panel .gallery-open:visible");
  await corner.click();
  const gallery = page.getByRole("dialog", { name: "Galerie obrázků" });
  await expect(gallery.locator('.gallery-thumbnails img[src="/e2e-still-2.svg"]')).toHaveCount(1);
  const shown = await gallery.locator(".gallery-thumbnails button").count();
  await page.keyboard.press("Escape");
  await expect(gallery).toHaveCount(0);
  await expect(corner).toContainText(`${shown} náhled`);
});
