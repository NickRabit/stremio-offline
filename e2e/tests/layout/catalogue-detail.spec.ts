import { expect, test, type Page } from "@playwright/test";
import { chooseCatalog } from "../catalog-picker";

/** The catalogue opened the way a person opens it: the view, then the listing to browse. */
const openCatalogue = async (page: Page, label: RegExp) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Katalog", exact: true }).click();
  await chooseCatalog(page, label, /seri/i.test(label.source) ? "series" : "movie");
};

/** The one way into the full detail: the end of the hero's chip row, and the same control in the
 *  panel's head for the states that fold the whole hero away (a phone, a landscape window).
 *  Exactly one of the two is ever on screen. */
const info = (page: Page) => page.locator(".detail-panel .detail-info:visible");
const heroInfo = (page: Page) => page.locator(".detail-panel .hero .title-chips .detail-info");

/** Scrolling the source list is what folds the hero away on a phone; a pull back would restore
 *  it, so the list is left where the gesture put it. */
const scrollSources = async (page: Page) => {
  const list = page.locator(".detail-panel .stream-list");
  if (!(await list.count())) return;
  await list.evaluate((element) => { element.scrollTop = element.scrollHeight; });
  await page.waitForTimeout(150);
};

test("the way into the full detail ends the hero's chip row and never leaves the panel", async ({ page }) => {
  await openCatalogue(page, /Filmy/);
  await page.getByRole("button", { name: /Zkušební film/ }).click();
  const panel = page.locator(".detail-panel");
  await expect(panel.locator(".hero")).toBeVisible();

  await expect(info(page)).toHaveCount(1);
  const button = heroInfo(page);
  await expect(button).toHaveCount(1);
  // Where the row has room the control ends it; a phone or a tablet has none, and the panel's head
  // carries the same control there, in the corner its own spacer used to hold.
  const narrow = (page.viewportSize()?.width ?? 0) <= 980;
  const headControl = page.locator(".detail-panel .catalog-detail-head .detail-info-head");
  if (narrow) {
    await expect(headControl).toBeVisible();
    await expect(button).toBeHidden();
  } else {
    await expect(button).toBeVisible();
    await expect(headControl).toBeHidden();
  }
  // The chips keep a row of their own across the whole band, and the corner art starts below it:
  // the row the art used to share is the one it narrowed, which wrapped the chips on a phone.
  const geometry = await panel.locator(".hero").evaluate((hero) => {
    const box = (node: Element | null) => node ? node.getBoundingClientRect() : null;
    const row = box(hero.querySelector(".detail-chips"))!;
    const heroBox = box(hero)!;
    const style = getComputedStyle(hero);
    return {
      row: { left: row.left, right: row.right, bottom: row.bottom },
      band: { left: heroBox.left + parseFloat(style.paddingLeft), right: heroBox.right - parseFloat(style.paddingRight) },
      control: box(hero.querySelector(".detail-info")),
      art: box(hero.querySelector(".gallery-open")),
    };
  });
  expect(geometry.row.left).toBeGreaterThanOrEqual(geometry.band.left - 1);
  expect(geometry.row.right).toBeLessThanOrEqual(geometry.band.right + 1);
  expect(geometry.row.right).toBeGreaterThan(geometry.band.right - 2);
  if (geometry.art) expect(geometry.art.top).toBeGreaterThanOrEqual(geometry.row.bottom - 1);
  if (!narrow) {
    expect(geometry.control).not.toBeNull();
    expect(geometry.control!.right).toBeLessThanOrEqual(geometry.row.right + 1);
    expect(geometry.control!.right).toBeGreaterThan(geometry.row.right - 40);
    expect(geometry.control!.height).toBeGreaterThanOrEqual(24);
  }

  await panel.locator(".catalog-description summary").click();
  await expect(panel.locator(".catalog-description details[open] p")).toBeVisible();
  await expect(info(page)).toBeInViewport();

  // Folded away -- the band on a desktop, the whole hero on a phone -- the control stays where it
  // can be reached, which is the one promise the placement has to keep.
  await scrollSources(page);
  await expect(info(page)).toHaveCount(1);
  await expect(info(page)).toBeInViewport();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
});

test("a film opens the full detail over the catalogue and comes back to it", async ({ page }) => {
  await openCatalogue(page, /Filmy/);
  await page.getByRole("button", { name: /Zkušební film/ }).click();
  const panel = page.locator(".detail-panel");
  // A row the viewer picks on purpose, not the one that happened to be first: the detail has to
  // open on exactly this version, and to say so before any button is pressed.
  await panel.locator(".stream-list").getByRole("button", { name: /E2E 720p/ }).click();
  // The row the catalogue picked is the row the shared detail has to open on.
  const selected = panel.locator(".stream-list button.selected");
  await expect(selected).toHaveCount(1);
  const pickedRow = (await selected.locator("strong").textContent())!.trim();

  await info(page).click();
  const main = page.locator("main.view-title-detail");
  await expect(main).toBeVisible();
  const detail = main.locator(".library-title-detail");
  await expect(detail).toBeVisible();
  await expect(detail.getByRole("heading").first()).toBeVisible();
  await expect(detail.locator(".library-detail-actions").getByRole("button", { name: "Přehrát", exact: true })).toBeVisible();
  // The row the buttons act on is named above them, so Play, To library and To device visibly act
  // on the version the catalogue had chosen.
  await expect(detail.locator(".detail-tech")).toContainText(pickedRow);
  await expect(detail.locator(".detail-tech")).toContainText("900.0 MB");

  // The way back is outside the scroller, so it is reachable from wherever the reader has got to.
  const back = main.locator(".browse-head .library-back");
  await expect(back).toBeInViewport();
  const pane = (await main.locator(".browse-panel").boundingBox())!;
  expect(pane.height).toBeGreaterThan(200);
  expect(pane.width).toBeGreaterThan(200);
  const scroll = main.locator(".browse-scroll");
  expect(await scroll.evaluate((element) => element.clientHeight)).toBeGreaterThan(120);
  if (await scroll.evaluate((element) => element.scrollHeight > element.clientHeight + 1)) {
    await scroll.evaluate((element) => { element.scrollTop = element.scrollHeight; });
    await expect(back).toBeInViewport();
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);

  // The row the catalogue selected travelled with the title.
  await detail.locator(".library-detail-play .split-button-toggle").click();
  const chosen = page.locator(".library-source-card .remote-streams button[aria-pressed=true]");
  await expect(chosen).toHaveCount(1);
  await expect(chosen.locator("strong")).toHaveText(pickedRow);
  await page.keyboard.press("Escape");
  await expect(page.locator(".library-source-card")).toHaveCount(0);

  await back.click();
  await expect(main).toHaveCount(0);
  await expect(page.locator(".poster-grid .poster-card.selected")).toHaveCount(1);
});

test("the full detail draws the title's own chips, watch star and follow", async ({ page }) => {
  await page.route(/\/api\/meta\/series\/tt-e2e-series\/extras/, async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    await route.fulfill({ response, json: {
      ...body,
      ratings: { imdb: "8.2", tmdb: 7.4, rottenTomatoes: 57, metacritic: 59, letterboxd: 4 },
    } });
  });
  await page.route(/\/api\/links\/series\/tt-e2e-series(?:\?|$)/, (route) => route.fulfill({
    json: { links: [{ site: "csfd", url: "https://www.csfd.cz/film/1/" }] },
  }));
  await openCatalogue(page, /Seriály/);
  await page.getByRole("button", { name: /Zkušební seriál/ }).click();
  await page.locator(".detail-panel").getByRole("button", { name: /První díl/ }).click();
  await expect(page.locator(".detail-panel .stream-list button").first()).toBeVisible();

  await info(page).click();
  const main = page.locator("main.view-title-detail");
  await expect(main).toBeVisible();
  await expect(main.locator(".detail-ratings .detail-rate")).toHaveCount(6);
  const chips = main.locator(".library-detail-chips");
  await expect(chips).toBeVisible();
  // What the panel offered to add the title to the list with travels into the full detail: the star
  // writes the same watchlist entry (among the labelled actions), and the show can be followed from
  // either place.
  await expect(main.locator(".detail-secondary").getByRole("button", { name: "Přidat do mého seznamu" })).toBeVisible();
  const follow = chips.getByRole("button", { name: /Sledovat/ });
  await expect(follow).toBeVisible();
  await follow.click();
  const dialog = page.locator(".identify-overlay");
  await expect(dialog).toBeVisible();
  await dialog.locator(".dialog-foot").getByRole("button", { name: "Zrušit" }).click();
  await expect(dialog).toHaveCount(0);

  // The chip row runs across the whole detail. A portrait poster follows it on the left of the
  // title: the column on wide screens, or the heading poster on narrower ones. Playback (the
  // actions and the source box) runs the full width below both.
  const geometry = await main.locator(".library-title-detail").evaluate((surface) => {
    const box = (node: Element) => {
      const { left, right, top, bottom, width, height } = node.getBoundingClientRect();
      return { left, right, top, bottom, width, height };
    };
    const detailTop = surface.querySelector(".detail-top")!;
    const grid = box(detailTop.querySelector(".detail-top-grid")!);
    const row = box(surface.querySelector(".detail-top > .detail-chips")!);
    const tech = box(detailTop.querySelector(":scope > .detail-tech")!);
    const actions = box(detailTop.querySelector(":scope > .library-detail-actions")!);
    const episodes = box(surface.querySelector(".catalogue-episodes .episode-list")!);
    const title = box(surface.querySelector("h2")!);
    const posters = [...surface.querySelectorAll(".detail-poster, .detail-heading-poster")]
      .map((node) => ({ className: node.className, box: box(node) }))
      .filter(({ box }) => box.width > 0 && box.height > 0);
    const headingNode = surface.querySelector(".detail-heading")!;
    const heading = box(headingNode);
    const ratingsNode = headingNode.querySelector(":scope > .detail-ratings")!;
    const ratings = box(ratingsNode);
    const ratingPills = [...ratingsNode.querySelectorAll(".detail-rate")].map(box);
    const gallery = surface.querySelector(".gallery-open");
    return {
      rowBottom: row.bottom,
      rowLeft: row.left,
      rowRight: row.right,
      gridBottom: grid.bottom,
      tech,
      actions,
      episodes,
      title: { left: title.left, right: title.right, top: title.top },
      posters,
      heading,
      ratings: { ...ratings, clientWidth: ratingsNode.clientWidth, scrollWidth: ratingsNode.scrollWidth },
      ratingPills,
      pageOverflow: document.documentElement.scrollWidth > innerWidth + 1,
      galleryVisible: gallery ? box(gallery).width > 0 : false,
    };
  });
  expect(geometry.posters).toHaveLength(1);
  const poster = geometry.posters[0]!;
  const expectedGap = poster.className.includes("detail-poster") ? 20 : 14;
  expect(poster.box.top - geometry.rowBottom).toBeGreaterThanOrEqual(expectedGap - 2);
  expect(poster.box.top - geometry.rowBottom).toBeLessThanOrEqual(expectedGap + 2);
  expect(poster.box.right).toBeLessThan(geometry.title.left);
  expect(Math.abs(poster.box.top - geometry.title.top)).toBeLessThanOrEqual(5);
  expect(Math.abs(poster.box.left - geometry.rowLeft)).toBeLessThanOrEqual(2);
  expect(geometry.actions.top).toBeGreaterThanOrEqual(geometry.gridBottom - 1);
  expect(Math.abs(geometry.actions.left - geometry.rowLeft)).toBeLessThanOrEqual(2);
  expect(geometry.tech.top).toBeGreaterThanOrEqual(geometry.actions.bottom - 1);
  expect(geometry.galleryVisible).toBe(false);
  expect(geometry.tech.top).toBeGreaterThanOrEqual(geometry.gridBottom - 1);
  expect(Math.abs(geometry.tech.left - geometry.episodes.left)).toBeLessThanOrEqual(2);
  expect(Math.abs(geometry.tech.right - geometry.episodes.right)).toBeLessThanOrEqual(2);
  expect(geometry.pageOverflow).toBe(false);

  if ((page.viewportSize()?.width ?? 0) <= 700) {
    expect(geometry.ratingPills).toHaveLength(6);
    expect(geometry.ratings.top).toBeGreaterThanOrEqual(poster.box.bottom - 1);
    expect(Math.abs(geometry.ratings.left - geometry.heading.left)).toBeLessThanOrEqual(2);
    expect(Math.abs(geometry.ratings.right - geometry.heading.right)).toBeLessThanOrEqual(2);
    expect(geometry.ratings.scrollWidth).toBeLessThanOrEqual(geometry.ratings.clientWidth + 1);
    expect(Math.max(...geometry.ratingPills.map((pill) => pill.top)) - Math.min(...geometry.ratingPills.map((pill) => pill.top))).toBeLessThanOrEqual(1);
    for (const pill of geometry.ratingPills) {
      expect(pill.left).toBeGreaterThanOrEqual(geometry.ratings.left - 1);
      expect(pill.right).toBeLessThanOrEqual(geometry.ratings.right + 1);
    }
  }
});

test("the full detail shows the saved position it holds and can start over", async ({ page, request }) => {
  const key = "series:tt-e2e-series:1:1";
  const saved = { key, position: 300, duration: 1800, title: "Zkušební seriál" };
  await request.post("/api/progress", { data: saved });
  try {
    await openCatalogue(page, /Seriály/);
    await page.getByRole("button", { name: /Zkušební seriál/ }).click();
    await page.locator(".detail-panel").getByRole("button", { name: /První díl/ }).click();
    await expect(page.locator(".detail-panel .stream-list button").first()).toBeVisible();
    await info(page).click();
    const row = page.locator("main.view-title-detail .library-detail-progress");
    await expect(row).toBeVisible();
    await expect(row).toContainText("5:00");
    // The pair stands together: the position the store holds, and the way to say the episode is
    // seen -- which is that position going away.
    const watched = page.locator("main.view-title-detail").getByRole("button", { name: "Označit jako zhlédnuté" });
    await expect(watched).toBeVisible();

    // Marking it seen clears it, and the row goes with it: there is nothing left to resume.
    await watched.click();
    await expect(row).toHaveCount(0);
    const list = await (await request.get("/api/progress")).json() as Array<{ key: string }>;
    expect(list.some((entry) => entry.key === key)).toBe(false);
  } finally {
    // The mark goes too, so the next layout finds the episode unwatched again.
    await request.delete(`/api/progress/${encodeURIComponent(key)}?unwatched=1`);
  }
});

test("the menu is a way out of the full detail as well as the breadcrumb", async ({ page }) => {
  await openCatalogue(page, /Filmy/);
  await page.getByRole("button", { name: /Zkušební film/ }).click();
  const main = page.locator("main.view-title-detail");
  const menu = (name: string) => page.locator(".sidebar").getByRole("button", { name, exact: true });

  await info(page).click();
  await expect(main).toBeVisible();
  // The entry naming the section the detail was drawn over only puts that section back, with the
  // title it was opened on still selected: asking for what is already there does not reset it.
  await menu("Katalog").click();
  await expect(main).toHaveCount(0);
  await expect(page.locator(".poster-grid .poster-card.selected")).toHaveCount(1);
  await expect(page.locator(".detail-panel .stream-list button").first()).toBeVisible();

  // Another section is a real journey, and the detail is not left standing over it.
  await info(page).click();
  await expect(main).toBeVisible();
  await menu("Knihovna").click();
  await expect(main).toHaveCount(0);
  await expect(page.locator("main")).toHaveClass(/view-library/);
});

test("the section under the full detail keeps the position it was left at", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Domů", exact: true }).click();
  const card = page.locator('.home-card[data-kind="discovery"]').first();
  await expect(card).toBeVisible({ timeout: 20_000 });
  const room = await page.evaluate(() => document.documentElement.scrollHeight - innerHeight);
  test.skip(room < 60, "this viewport has nothing to scroll on Home");
  const wanted = Math.min(150, room);
  await page.evaluate((top) => window.scrollTo(0, top), wanted);
  await page.waitForTimeout(300);
  // Where a slow row still settles, the offset the browser accepts is the one under test.
  const before = await page.evaluate(() => Math.round(window.scrollY));
  expect(before).toBeGreaterThan(0);

  await card.click();
  await expect(page.locator("main.view-title-detail")).toBeVisible();
  await page.locator("main.view-title-detail .library-back").click();
  await expect(page.locator("main.view-title-detail")).toHaveCount(0);
  // The detail is drawn over that section, so the section is read again on the way back: the
  // position is given back once its rows are there, not merely asked for once. Rows that settle
  // as they come back can move the page a few pixels -- what must not happen is the top of it.
  await expect.poll(async () => Math.abs((await page.evaluate(() => window.scrollY)) - before)).toBeLessThan(40);
});

test("a series opens the full detail on the episode the catalogue had and lets another be chosen", async ({ page }) => {
  await openCatalogue(page, /Seriály/);
  await page.getByRole("button", { name: /Zkušební seriál/ }).click();
  const panel = page.locator(".detail-panel");
  await expect(panel.getByRole("heading", { name: "Epizody" })).toBeVisible();
  await panel.getByRole("button", { name: /První díl/ }).click();
  const sourceRows = panel.locator(".stream-list button");
  await expect(sourceRows).toHaveCount(3);
  await expect(panel.locator(".stream-list button.selected strong")).toHaveText("E2E 1080p");
  // The episode's own row travels the same way: the detail opens on the version the panel picked.
  const pickedRow = (await panel.locator(".stream-list button.selected strong").textContent())!.trim();

  // The way in is on screen beside the episodes and the sources: in the hero's chip row, or in
  // the head while the band is folded away.
  await expect(info(page)).toHaveCount(1);
  await expect(info(page)).toBeInViewport();
  // Short screens drop the chips and the description to spend the height on the sources; where
  // they are there, opening the copy must not take the way in away.
  const summary = panel.locator(".catalog-description summary");
  if (await summary.isVisible()) {
    await summary.click();
    await expect(info(page)).toBeInViewport();
  }

  await info(page).click();
  const main = page.locator("main.view-title-detail");
  await expect(main).toBeVisible();
  const episodes = main.locator(".catalogue-episodes");
  await expect(main.locator(".episode-card")).toContainText("První díl");
  await expect(main.locator(".detail-tech")).toContainText(pickedRow);
  await expect(main.locator(".library-detail-actions").getByRole("button", { name: "Přehrát", exact: true })).toBeVisible();
  const back = main.locator(".browse-head .library-back");
  await expect(back).toBeInViewport();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);

  // Another episode is picked inside the detail, which asks for that episode's own sources.
  const episodeRows = episodes.locator(".episode-list button");
  await expect(episodeRows).toHaveCount(2);
  await episodeRows.nth(1).click();
  await expect(main.locator(".episode-card")).not.toContainText("První díl");
  await expect(main.locator(".library-detail-actions").getByRole("button", { name: "Přehrát", exact: true })).toBeVisible();

  // The labelled season menu reaches the other season's own episodes.
  await episodes.getByRole("combobox", { name: "Série" }).selectOption("2");
  await expect(episodeRows).toHaveCount(1);
  await expect(episodeRows.first()).toContainText("Nová série");

  await back.click();
  await expect(main).toHaveCount(0);
  await expect(page.locator(".poster-grid .poster-card.selected")).toHaveCount(1);
});

test("a series nobody has started opens on its first episode with its source already chosen in addon order", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("device-stream-sort", "addon"));
  await openCatalogue(page, /Seriály/);
  await page.getByRole("button", { name: /Zkušební seriál/ }).click();
  await expect(page.locator(".detail-panel").getByRole("heading", { name: "Epizody" })).toBeVisible();
  const streams: string[] = [];
  page.on("request", (request) => { if (new URL(request.url()).pathname.startsWith("/api/streams/")) streams.push(request.url()); });
  await info(page).click();
  const main = page.locator("main.view-title-detail");
  await expect(main).toBeVisible();

  await expect(main.locator(".episode-card")).toContainText("01×01");
  await expect(main.locator(".episode-card")).toContainText("První díl");
  await expect(main.locator(".catalogue-episodes .episode-list button.selected")).toContainText("První díl");
  await expect(main.locator(".library-title-detail .hero")).not.toContainText(/S\d+ E\d+/);
  // Addon order keeps the downloaded copy ahead of external sources.
  await expect(main.locator(".detail-tech")).toContainText("Zkušební seriál S01E01.mkv");
  expect(streams.length).toBeGreaterThan(0);
  expect(streams.every((url) => new URL(url).pathname.includes(encodeURIComponent("tt-e2e-series:1:1")))).toBe(true);

  await main.locator(".library-detail-actions").getByRole("button", { name: "Přehrát", exact: true }).click();
  const player = page.locator(".player-overlay");
  await expect(player).toBeVisible();
  await expect(player.locator(".player-head strong")).toHaveText("Zkušební seriál · S1 · E1 · První díl");
});

for (const { name, position, shown, source, addonOrder } of [
  { name: "a half-watched episode under the default rule", position: 300, shown: "Druhý díl", source: "E2E 1080p" },
  { name: "a half-watched episode in addon order", addonOrder: true, position: 300, shown: "Druhý díl", source: "Zkušební seriál S01E02.mkv" },
  { name: "the episode after a finished one", position: 1790, shown: "Nová série", source: "E2E 1080p" },
]) {
  test(`a started series opens on ${name} with its source already chosen`, async ({ page, request }) => {
    if (addonOrder) await page.addInitScript(() => localStorage.setItem("device-stream-sort", "addon"));
    const watchedKey = "series:tt-e2e-series:1:2";
    await request.post("/api/progress", { data: { key: watchedKey, position, duration: 1800, title: "Zkušební seriál" } });
    try {
      await openCatalogue(page, /Seriály/);
      await page.getByRole("button", { name: /Zkušební seriál/ }).click();
      await expect(page.locator(".detail-panel").getByRole("heading", { name: "Epizody" })).toBeVisible();
      await info(page).click();
      const main = page.locator("main.view-title-detail");
      await expect(main.locator(".episode-card")).toContainText(shown);
      await expect(main.locator(".catalogue-episodes .episode-list button.selected")).toContainText(shown);
      await expect(main.locator(".detail-tech")).toContainText(source);
    } finally {
      await request.delete(`/api/progress/${encodeURIComponent(watchedKey)}`);
    }
  });
}

test("the detail's backdrop keeps its size while the content below it grows", async ({ page }) => {
  await openCatalogue(page, /Seriály/);
  await page.getByRole("button", { name: /Zkušební seriál/ }).click();
  await expect(page.locator(".detail-panel").getByRole("heading", { name: "Epizody" })).toBeVisible();
  await info(page).click();
  const detail = page.locator("main.view-title-detail .library-title-detail");
  await expect(detail.locator(".episode-card")).toBeVisible();
  const band = detail.locator(".detail-backdrop");
  const before = await band.boundingBox();
  // Episodes, sources and extras load in below the hero; the picture must not rescale with them.
  await detail.evaluate((surface) => { const filler = document.createElement("div"); filler.style.height = "2400px"; surface.append(filler); });
  const after = await band.boundingBox();
  expect(before).not.toBeNull();
  expect(after!.height).toBe(before!.height);
  expect(after!.width).toBe(before!.width);
});

test("detail carousels keep their first item under the strip's start", async ({ page }) => {
  await page.route(/\/api\/meta\/series\/tt-e2e-series\/extras/, (route) => route.fulfill({
    json: {
      people: Array.from({ length: 8 }, (_, index) => ({ name: `Person ${index + 1}`, role: "cast", character: `Role ${index + 1}` })),
      related: Array.from({ length: 8 }, (_, index) => ({ type: "movie", id: `related-${index + 1}`, name: `Related ${index + 1}` })),
      videos: [],
      source: "addon",
    },
  }));
  await openCatalogue(page, /Seriály/);
  await page.getByRole("button", { name: /Zkušební seriál/ }).click();
  await page.locator(".detail-panel").getByRole("button", { name: /První díl/ }).click();
  await page.locator(".detail-panel .stream-list button").first().waitFor();
  await info(page).click();

  const strips = page.locator("main.view-title-detail .extras-strip");
  await expect(strips.first()).toBeVisible();
  await strips.evaluateAll((nodes) => {
    for (const node of nodes) (node.firstElementChild as HTMLElement | null)?.focus();
  });
  await expect.poll(() => strips.evaluateAll((nodes) => nodes.map((node) => node.scrollLeft))).toEqual(
    Array(await strips.count()).fill(0),
  );
});

test("rotating in a title detail preserves the catalogue row and the next page can be retried", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "mobile", "starts in phone portrait");
  let pageAttempts = 0;
  await page.route("**/api/catalog?**", async (route) => {
    const skip = new URL(route.request().url()).searchParams.get("skip");
    if (skip && ++pageAttempts === 1) {
      await route.fulfill({ status: 400, json: { error: "Outbound request timed out" } });
      return;
    }
    const start = Number(skip);
    await route.fulfill({ json: Array.from({ length: start === 0 ? 80 : start === 80 ? 1 : 0 }, (_, i) => ({
      type: "movie", id: `tt-rotate-${start + i}`, name: `Film ${start + i}`,
    })) });
  });
  await page.route("**/api/meta/movie/tt-rotate-*", (route) => route.fulfill({
    json: { id: "tt-rotate-35", type: "movie", name: "Film 35" },
  }));
  await openCatalogue(page, /Filmy/);
  const grid = page.locator(".poster-grid");
  const card = grid.locator('[data-catalog-key="movie:tt-rotate-35"]');
  await card.evaluate((node) => node.scrollIntoView({ block: "center" }));
  await card.click();
  await info(page).click();
  const back = page.locator("main.view-title-detail .browse-head .library-back");
  await expect(back).toBeVisible();
  await page.setViewportSize({ width: 844, height: 390 });
  await back.click();
  await page.locator(".mobile-detail-head").getByRole("button", { name: "Výsledky" }).click();
  await expect(card).toBeInViewport();
  // Back holds the card in place for up to 1.5 s, until the viewer's own wheel, touch or key, so
  // a scroll set from script can be undone and its event ignored. Keep scrolling, as a viewer
  // would, until the end of the list asks for the next page.
  await expect.poll(async () => {
    await grid.evaluate((node) => { node.scrollTop = node.scrollHeight; });
    return pageAttempts;
  }).toBe(1);
  const more = grid.getByRole("button", { name: "Zkusit znovu" });
  await expect(more).toBeVisible();
  await more.click();
  await expect(grid.locator('[data-catalog-key="movie:tt-rotate-80"]')).toBeVisible();
});

test("the full detail's season downloads stay solid under the pointer while the panel keeps its look", async ({ page }) => {
  await openCatalogue(page, /Seriály/);
  await page.getByRole("button", { name: /Zkušební seriál/ }).click();
  const panel = page.locator(".detail-panel");
  await expect(panel.getByRole("heading", { name: "Epizody" })).toBeVisible();
  const backgroundAlpha = (locator: ReturnType<Page["locator"]>) => locator.evaluate((element) => {
    const match = getComputedStyle(element).backgroundColor.match(/rgba?\(([^)]+)\)/);
    const parts = match ? match[1]!.split(",").map((part) => Number(part.trim())) : [];
    return parts.length === 4 ? parts[3]! : 1;
  });

  // The side panel is the catalogue's own and keeps its translucent orange hover.
  const panelBulk = panel.locator(".episode-head").getByRole("button", { name: /Celý seriál/ });
  if (await panelBulk.isVisible()) {
    await panelBulk.hover();
    await expect.poll(() => panelBulk.evaluate((element) => getComputedStyle(element).backgroundColor)).toBe("rgba(255, 91, 56, 0.15)");
  }

  await panel.getByRole("button", { name: /První díl/ }).click();
  await info(page).click();
  const main = page.locator("main.view-title-detail");
  const episodes = main.locator(".catalogue-episodes");
  const bulk = episodes.locator(".episode-bulk");
  await expect(bulk).toHaveCount(2);
  // Over the hero's backdrop a translucent hover reads as the button vanishing; the pointer may
  // only light the edge, the way it does an episode row.
  for (const button of await bulk.all()) {
    const resting = await backgroundAlpha(button);
    await button.hover();
    await expect.poll(() => button.evaluate((element) => getComputedStyle(element).borderColor)).toBe("rgb(255, 91, 56)");
    expect(await backgroundAlpha(button)).toBeGreaterThanOrEqual(resting);
  }
});
