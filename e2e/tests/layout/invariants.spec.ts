import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { chooseCatalog } from "../catalog-picker";
import { goToView, menuItem, openSettingsSection, reopen } from "../nav";

// Assertions that hold in every viewport, checked without stored baselines. They
// catch the class of bug this project keeps shipping -- content escaping the
// screen sideways, controls too small to hit, the wrong navigation for the size --
// and unlike screenshots they never need refreshing.

const VIEWS = ["Domů", "Katalog", "Knihovna", "Oblíbené", "Pokračovat ve sledování", "Stahování", "Nastavení", "Statistiky"] as const;
// What the compact navigation keeps on screen; the rest sits behind More.
const COMPACT = ["Domů", "Katalog", "Knihovna", "Stahování", "Více"] as const;

const openView = async (page: Page, name: string) => {
  await reopen(page);
  await goToView(page, name);
  // The bottom bar animates in on small screens; a settled frame keeps the
  // measurements below honest.
  await page.waitForTimeout(150);
};

const openSeries = async (page: Page) => {
  await openView(page, "Katalog");
  await chooseCatalog(page, /Seriály/, "series");
  await page.getByRole("button", { name: /Zkušební seriál/ }).click();
  return page.locator(".detail-panel");
};

const smallFields = (page: Page) => page.evaluate(() =>
  [...document.querySelectorAll<HTMLElement>("input, select, textarea")]
    .filter((field) => !["checkbox", "radio", "range", "file", "color", "hidden"].includes((field as HTMLInputElement).type))
    .filter((field) => field.getClientRects().length > 0)
    .filter((field) => parseFloat(getComputedStyle(field).fontSize) < 16)
    .map((field) => `${field.tagName.toLowerCase()}[${field.getAttribute("aria-label") ?? (field as HTMLInputElement).placeholder ?? field.className}] ${getComputedStyle(field).fontSize}`));

const apiFollows = (request: APIRequestContext) =>
  request.get("/api/follows").then((response) => response.json() as Promise<{ follows: Array<{ id: string }> }>)
    .then((body) => body.follows ?? []);

const horizontalOverflow = (page: Page) => page.evaluate(() => {
  const root = document.documentElement;
  // A pane that scrolls sideways on purpose -- the download table, a poster
  // strip -- is allowed to hold content wider than the screen. Only content
  // that escapes the page itself is a defect.
  const insideScroller = (element: HTMLElement) => {
    for (let parent = element.parentElement; parent && parent !== document.body; parent = parent.parentElement) {
      const overflow = getComputedStyle(parent).overflowX;
      if (overflow === "auto" || overflow === "scroll") return true;
    }
    return false;
  };

  const offenders = [...document.querySelectorAll<HTMLElement>("body *")]
    .filter((element) => {
      const box = element.getBoundingClientRect();
      if (!box.width || !box.height) return false;
      if (getComputedStyle(element).position === "fixed") return false;
      if (insideScroller(element)) return false;
      return box.right > root.clientWidth + 1 || box.left < -1;
    })
    .slice(0, 5)
    .map((element) => `${element.tagName.toLowerCase()}.${element.className || "(no class)"}`);
  return { scrollWidth: root.scrollWidth, clientWidth: root.clientWidth, offenders };
});

test.describe("layout invariants", () => {
  test("fields are large enough that a phone does not zoom into them", async ({ page }) => {
    await page.goto("/");
    test.skip(!(await page.evaluate(() => matchMedia("(pointer:coarse)").matches)), "only touch devices zoom into small fields");

    for (const view of VIEWS) {
      await openView(page, view);
      expect(await smallFields(page), `${view} fields`).toEqual([]);
    }

    await openView(page, "Knihovna");
    const fixtureLibrary = page.getByRole("button", { name: /^downloads\b.*Otevřít složku/ });
    if (await fixtureLibrary.count()) await fixtureLibrary.click();
    await expect(page.getByRole("textbox", { name: "Filtrovat knihovnu" })).toBeVisible();
    expect(await smallFields(page), "Library").toEqual([]);

    await openView(page, "Stahování");
    await page.getByRole("button", { name: /^Další filtry/ }).click();
    await expect(page.getByLabel("Hledat název nebo cestu")).toBeVisible();
    expect(await smallFields(page), "Downloads filters").toEqual([]);

    await openView(page, "Nastavení");
    const settingsTabs = page.locator('.settings-index [role="tablist"] [role="tab"]');
    const tabNames = await settingsTabs.evaluateAll((tabs) => tabs.map((tab) =>
      tab.querySelector("span > span")?.textContent?.trim() ?? ""));
    for (const name of tabNames) {
      await openSettingsSection(page, name);
      expect(await smallFields(page), `Settings ${name}`).toEqual([]);
    }

    await openSettingsSection(page, "Knihovny");
    const libraryManager = page.locator(".library-manager-section");
    await libraryManager.getByRole("button", { name: "Upravit knihovnu", exact: true }).first().click();
    const libraryEdit = page.getByRole("dialog", { name: "Upravit knihovnu" });
    await expect(libraryEdit.getByLabel("Název", { exact: true })).toBeVisible();
    await expect(libraryEdit.getByLabel("Typ", { exact: true })).toBeVisible();
    expect(await smallFields(page), "Library edit dialog").toEqual([]);
    await libraryEdit.getByRole("button", { name: "Zrušit", exact: true }).click();
    await expect(libraryEdit).toHaveCount(0);

    await libraryManager.getByRole("button", { name: "Přidat knihovnu", exact: true }).click();
    const libraryPicker = page.getByRole("dialog", { name: "Vyberte složku" });
    await expect(libraryPicker.getByLabel("Název", { exact: true })).toBeVisible();
    await expect(libraryPicker.getByLabel("Typ", { exact: true })).toBeVisible();
    await expect(libraryPicker.getByLabel("Filtrovat složky", { exact: true })).toBeVisible();
    await libraryPicker.getByText("Moje složka tu není", { exact: true }).click();
    await expect(libraryPicker.getByLabel("Povolit tuto složku", { exact: true })).toBeVisible();
    expect(await smallFields(page), "Library picker").toEqual([]);
    await libraryPicker.getByRole("button", { name: "Zrušit", exact: true }).click();
    await expect(libraryPicker).toHaveCount(0);

    await page.getByRole("button", { name: "Připojit server", exact: true }).click();
    const server = page.getByRole("dialog", { name: "Připojit server" });
    await expect(server).toBeVisible();
    expect(await smallFields(page), "Connect media server form").toEqual([]);
    await server.getByRole("button", { name: "Zavřít", exact: true }).click();
    await expect(server).toHaveCount(0);

    await openView(page, "Katalog");
    await page.getByRole("button", { name: "Hledat", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Hledat všude" })).toBeVisible();
    expect(await smallFields(page), "global search").toEqual([]);
  });

  for (const view of VIEWS) {
    test(`${view} does not scroll sideways`, async ({ page }) => {
      await openView(page, view);
      const { scrollWidth, clientWidth, offenders } = await horizontalOverflow(page);
      expect(offenders, `elements past the right edge in ${view}`).toEqual([]);
      expect(scrollWidth, `${view} overflows horizontally`).toBeLessThanOrEqual(clientWidth + 1);
    });
  }

  // A media server names its carousels after the server and the library, so a real Home
  // arrangement holds labels far longer than the fixture addon's. One row of each kind --
  // arranged and offered -- carries such a label.
  test("a Settings section opens at its heading however far the last one was scrolled", async ({ page }) => {
    await openView(page, "Nastavení");
    const heading = page.locator(".settings-section-header");
    for (const name of ["Uživatelé", "Přehrávání a titulky", "Doplňky"]) {
      await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
      await openSettingsSection(page, name);
      await expect.poll(async () => {
        const [top, bar] = await Promise.all([heading.boundingBox(), page.locator(".topbar").boundingBox()]);
        return Boolean(top && bar && top.y >= bar.y + bar.height - 1);
      }, { message: `${name} opens under the top bar` }).toBe(true);
    }
  });

  test("the Home row settings fit the screen", async ({ page }) => {
    const label = "Jellyfin obývák · Nedávno přidané filmy a seriály ze sdílené knihovny";
    await page.route("**/api/home/layout", async (route) => {
      const response = await route.fetch();
      const body = await response.json();
      const row = (id: string, added: boolean) => ({ id: `catalog:e2e-long:movie:${id}`, kind: "feed", label, shown: true, position: body.rows.length, added });
      return route.fulfill({ response, json: { ...body, rows: [...body.rows, row("arranged", true), row("offered", false)] } });
    });
    await openView(page, "Nastavení");
    await openSettingsSection(page, "Domovská obrazovka");
    const list = page.locator(".home-layout-list");
    await expect(list.getByText(label)).toBeVisible();
    await page.locator(".home-layout-add summary").click();
    await expect(page.locator(".home-layout-add").getByText(label)).toBeVisible();

    const { scrollWidth, clientWidth, offenders } = await horizontalOverflow(page);
    expect(offenders, "elements past the right edge of the Home settings").toEqual([]);
    expect(scrollWidth, "the Home settings overflow horizontally").toBeLessThanOrEqual(clientWidth + 1);
    // Every control of a row stays inside its own row, not merely inside the page.
    const escaped = await list.locator(".home-layout-row").evaluateAll((rows) => rows.flatMap((row) => {
      const box = row.getBoundingClientRect();
      return [...row.querySelectorAll<HTMLElement>("button, .switch")]
        .filter((control) => { const own = control.getBoundingClientRect(); return own.left < box.left - 1 || own.right > box.right + 1; })
        .map((control) => control.getAttribute("aria-label") ?? control.className);
    }));
    expect(escaped, "row controls outside their row").toEqual([]);
  });

  test("the pair-device dialog keeps its form and primary action inside the viewport", async ({ page, request }, testInfo) => {
    const started = await request.post("/api/auth/pair/start", { data: { deviceLabel: "Viewport TV" } });
    expect(started.status()).toBe(201);
    const { code } = await started.json() as { code: string };

    await openView(page, "Nastavení");
    await openSettingsSection(page, "Účet");
    await page.getByRole("button", { name: "Spárovat zařízení", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Spárovat zařízení" });
    await dialog.getByLabel("Kód na zařízení").fill(code);
    await expect(dialog.getByRole("button", { name: "Pokračovat", exact: true })).toBeInViewport();

    const viewport = page.viewportSize()!;
    const card = (await dialog.locator(".identify-card").boundingBox())!;
    expect(card.x, `${testInfo.project.name}: the pairing card starts offscreen`).toBeGreaterThanOrEqual(-1);
    expect(card.y, `${testInfo.project.name}: the pairing card starts above the viewport`).toBeGreaterThanOrEqual(-1);
    expect(card.x + card.width, `${testInfo.project.name}: the pairing card ends offscreen`).toBeLessThanOrEqual(viewport.width + 1);
    expect(card.y + card.height, `${testInfo.project.name}: the pairing card ends below the viewport`).toBeLessThanOrEqual(viewport.height + 1);
    const overflow = await horizontalOverflow(page);
    expect(overflow.offenders, `${testInfo.project.name}: the pairing dialog overflows horizontally`).toEqual([]);
    expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.clientWidth + 1);
    await dialog.getByRole("button", { name: "Zrušit", exact: true }).click();
    await expect(dialog).toHaveCount(0);
  });

  test("the add-on editor keeps its switches beside their labels and a long library path inside", async ({ page }) => {
    await page.route("**/api/libraries", async (route) => {
      const response = await route.fetch();
      const libraries = await response.json() as Array<Record<string, unknown>>;
      await route.fulfill({ response, json: libraries.map((library) => ({ ...library, root: `/volume1/media/${"a-long-folder-name/".repeat(5)}films` })) });
    });
    await openView(page, "Nastavení");
    await openSettingsSection(page, "Doplňky");
    // Only an add-on with sources has the download rules.
    await page.locator(".addon-card", { hasText: "E2E doplněk" }).getByRole("button", { name: "Upravit doplněk" }).click();
    const dialog = page.getByRole("dialog", { name: "Upravit doplněk" });
    const check = dialog.locator(".addon-behaviour-check").first();
    const knob = (await check.locator(".switch").boundingBox())!;
    const label = (await check.locator(".addon-behaviour-copy").boundingBox())!;
    expect(label.x, "the label stands beside its switch").toBeGreaterThanOrEqual(knob.x + knob.width);
    const rule = (await dialog.locator(".download-rule").first().boundingBox())!;
    const folder = (await dialog.locator(".folder-field input").first().boundingBox())!;
    expect(folder.width, "the subfolder can be read while it is typed").toBeGreaterThan(60);
    expect(folder.x + folder.width, "the subfolder ends inside its card").toBeLessThanOrEqual(rule.x + rule.width);
    await dialog.getByRole("button", { name: "Zavřít" }).click();
    await page.unrouteAll({ behavior: "wait" });
  });

  test("the menu keeps long labels whole in other languages", async ({ page }) => {
    for (const language of ["de", "ru", "fr"]) {
      for (const [path, field] of [["**/api/auth/me", "language"], ["**/api/settings", "uiLanguage"]] as const) {
        await page.route(path, async (route) => {
          const response = await route.fetch();
          await route.fulfill({ response, json: { ...await response.json(), [field]: language } });
        });
      }
      await reopen(page);
      await expect(page.locator("html")).toHaveAttribute("lang", new RegExp(`^${language}`));
      await expect(page.locator("aside.sidebar nav button").first()).toBeVisible();
      const cut = await page.locator("aside.sidebar nav button > span").evaluateAll((labels) => labels
        .filter((label) => label.getClientRects().length > 0 && getComputedStyle(label).whiteSpace !== "nowrap")
        .filter((label) => label.scrollWidth > label.clientWidth + 1 || label.scrollHeight > label.clientHeight + 2)
        .map((label) => label.textContent));
      expect(cut, `labels cut in ${language}`).toEqual([]);
      await page.unrouteAll({ behavior: "wait" });
    }
  });

  test("navigation follows the 700px breakpoint", async ({ page }, testInfo) => {
    await openView(page, "Katalog");
    const width = page.viewportSize()!.width;
    const sidebar = page.locator("aside.sidebar");
    await expect(sidebar).toBeVisible();

    const box = (await sidebar.boundingBox())!;
    const viewport = page.viewportSize()!;
    if (width <= 700) {
      // Below the breakpoint the sidebar becomes a bar pinned to the bottom.
      expect(box.y + box.height, `${testInfo.project.name}: bottom bar is not at the bottom`)
        .toBeGreaterThan(viewport.height - box.height - 1);
      expect(box.width).toBeGreaterThan(viewport.width * 0.9);
    } else {
      expect(box.height, `${testInfo.project.name}: sidebar is not full height`)
        .toBeGreaterThan(viewport.height * 0.5);
      expect(box.width).toBeLessThan(viewport.width * 0.35);
    }
  });

  test("navigation stays reachable without scrolling", async ({ page }) => {
    await openView(page, "Katalog");
    const viewport = page.viewportSize()!;
    const compact = await page.locator("aside.sidebar nav").getByRole("button", { name: "Více", exact: true }).isVisible();
    for (const view of compact ? COMPACT : VIEWS) {
      const box = (await page.locator("aside.sidebar nav").getByRole("button", { name: view, exact: true }).boundingBox())!;
      expect(box, `${view} has no box`).toBeTruthy();
      expect(box.x, `${view} sits off the left edge`).toBeGreaterThanOrEqual(-1);
      expect(box.x + box.width, `${view} sits off the right edge`).toBeLessThanOrEqual(viewport.width + 1);
      expect(box.y + box.height, `${view} sits below the fold`).toBeLessThanOrEqual(viewport.height + 1);
    }
  });

  test("compact navigation shows exactly five slots and More holds the rest", async ({ page }) => {
    await openView(page, "Katalog");
    const more = page.locator("aside.sidebar nav").getByRole("button", { name: "Více", exact: true });
    if (!(await more.isVisible())) {
      // Every destination is on screen: Following and Lists are the ones VIEWS does not list.
      await expect(page.locator("aside.sidebar nav button:visible")).toHaveCount(VIEWS.length + 2);
      return;
    }
    await expect(page.locator("aside.sidebar nav button:visible")).toHaveCount(COMPACT.length);
    await more.click();
    await expect(more).toHaveAttribute("aria-expanded", "true");
    for (const name of ["Oblíbené", "Seznamy", "Pokračovat ve sledování", "Sledované", "Nastavení", "Statistiky"]) {
      await expect(menuItem(page, name), `${name} is in More`).toBeVisible();
    }
    await expect(menuItem(page, "Odhlásit")).toHaveCount(0);
    await expect(page.getByRole("menuitem", { name: "Doplňky", exact: true })).toHaveCount(0);
    const menu = (await page.getByRole("menu").boundingBox())!;
    const viewport = page.viewportSize()!;
    expect(menu.x).toBeGreaterThanOrEqual(-1);
    expect(menu.x + menu.width).toBeLessThanOrEqual(viewport.width + 1);
    expect(menu.y).toBeGreaterThanOrEqual(-1);
    expect(menu.y + menu.height).toBeLessThanOrEqual(viewport.height + 1);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toHaveCount(0);
    await expect(more).toBeFocused();

    await page.locator(".account-trigger").click();
    await expect(menuItem(page, "Odhlásit")).toBeVisible();
  });

  test("touch targets meet the minimum size", async ({ page }, testInfo) => {
    test.skip(!testInfo.project.use.hasTouch, "only applies to touch devices");
    await openView(page, "Katalog");

    // WCAG 2.2 AA (2.5.8) asks for 24px. Anything roomier is a design choice and
    // is deliberately not enforced here.
    const tooSmall = await page.evaluate(() => {
      const minimum = 24;
      return [...document.querySelectorAll<HTMLElement>("nav button, .searchbar button, .filterbar select")]
        .map((element) => ({ element, box: element.getBoundingClientRect() }))
        .filter(({ box }) => box.width > 0 && box.height > 0 && (box.width < minimum || box.height < minimum))
        .map(({ element, box }) => `${element.textContent?.trim().slice(0, 20) || element.tagName}: ${Math.round(box.width)}x${Math.round(box.height)}`);
    });

    expect(tooSmall, "controls below the 24px minimum on a touch screen").toEqual([]);
  });

  // Where a miss runs the neighbouring action (the other priority arrow) or a tiny strip is the
  // only way in (a shelf heading, the finished-downloads disclosure), touch layouts give 44px.
  test("controls a miss would turn into another action get 44px on touch layouts", async ({ page }) => {
    test.skip(!(await page.evaluate(() => matchMedia("(max-width:700px),(pointer:coarse)").matches)), "only narrow or touch layouts");
    await page.route("**/api/addons", async (route) => {
      const response = await route.fetch();
      const [first, ...rest] = await response.json();
      return route.fulfill({ response, json: [first, { ...first, key: "e2e-second", manifest: { ...first.manifest, id: "e2e.second", name: "Second" } }, ...rest] });
    });
    // Two paused copies of the finished job give the queue its order arrows.
    await page.route("**/api/downloads", async (route) => {
      if (route.request().method() !== "GET") return route.continue();
      const response = await route.fetch();
      const snapshot = await response.json();
      const [job] = snapshot.jobs;
      const paused = [0, 1].map((order) => ({ ...job, id: `e2e-paused-${order}`, title: `Paused ${order}`, status: "paused", order, completedAt: undefined }));
      return route.fulfill({ response, json: { ...snapshot, jobs: [...paused, ...snapshot.jobs] } });
    });
    await page.goto("/");
    const minimum = 44;
    const measure = (selector: string) => page.evaluate(([css, size]) =>
      [...document.querySelectorAll<HTMLElement>(css)]
        .map((element) => ({ element, box: element.getBoundingClientRect() }))
        .filter(({ box }) => box.width > 0 && box.height > 0)
        .map(({ element, box }) => ({ label: element.getAttribute("aria-label") || element.textContent?.trim().slice(0, 20) || element.tagName, box: { x: box.x, y: box.y, width: box.width, height: box.height }, small: box.width < size || box.height < size })),
    [selector, minimum] as const);

    await openView(page, "Nastavení");
    await openSettingsSection(page, "Doplňky");
    await expect(page.locator(".addon-order button").first()).toBeVisible();
    const arrows = await measure(".addon-card .addon-order button");
    expect(arrows.length, "two addons show their priority arrows").toBeGreaterThanOrEqual(2);
    expect(arrows.filter((arrow) => arrow.small), "addon priority arrows").toEqual([]);
    const [up, down] = arrows;
    expect(up!.box.x + up!.box.width, "the two arrows overlap").toBeLessThanOrEqual(down!.box.x + 0.5);

    await goToView(page, "Stahování");
    const toggle = page.locator(".dl-sec-toggle").first();
    await expect(toggle).toBeVisible();
    expect((await measure(".dl-sec-toggle")).filter((entry) => entry.small), "finished downloads disclosure").toEqual([]);
    await page.locator("#dl-paused .dl-menu-btn").first().click();
    await expect(page.getByRole("menuitem", { name: "Na začátek fronty", exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
    expect((await measure(".dl-menu-btn")).filter((entry) => entry.small), "download row menu buttons").toEqual([]);

    await goToView(page, "Domů");
    const shelf = page.locator(".home-row .resume-show-all").first();
    if (await shelf.isVisible().catch(() => false)) {
      expect((await measure(".home-row .resume-show-all")).filter((entry) => entry.small), "Home shelf Show all").toEqual([]);
    }
  });

  // Both dialogs keep their removal buttons behind a disclosure whose buttons do not
  // wrap, so a container narrower than they are pushes them straight off the card.
  // It guards the width, not the clipping that a scrolling dialog body can also cause:
  // that one depends on how tall the dialog's content happens to be.
  for (const dialog of [
    { section: "Knihovny", open: "Upravit knihovnu", card: ".library-edit-card" },
    { section: "Doplňky", open: "Upravit doplněk", card: ".addon-edit-card" },
  ] as const) {
    test(`removal options stay inside the ${dialog.open} dialog`, async ({ page }) => {
      if (dialog.open === "Upravit doplněk") {
        await page.route("**/api/addons", async (route) => {
          const response = await route.fetch();
          const addons = await response.json();
          const [first, ...rest] = addons;
          return route.fulfill({ response, json: [
            { ...first, essential: false, manifest: { ...first.manifest, id: "e2e.removable" } },
            ...rest,
          ] });
        });
      }
      await openView(page, "Nastavení");
      await openSettingsSection(page, dialog.section);
      await page.getByRole("button", { name: dialog.open }).first().click();
      const card = page.locator(dialog.card);
      await expect(card).toBeVisible();

      const disclosure = card.locator(".library-admin-danger");
      // The summary is styled `display:inline-flex`, which costs it the implicit button
      // role, so it is reached as the element it is rather than by role.
      await disclosure.locator("summary").click();
      const options = disclosure.locator("> div");
      await expect(options).toBeVisible();
      await options.scrollIntoViewIfNeeded();

      const [inner, outer] = await Promise.all([options.boundingBox(), card.boundingBox()]);
      expect(inner!.x, "the options hang off the left of the dialog").toBeGreaterThanOrEqual(outer!.x - 1);
      expect(inner!.x + inner!.width, "the options hang off the right of the dialog").toBeLessThanOrEqual(outer!.x + outer!.width + 1);
      expect(inner!.y + inner!.height, "the options hang below the dialog").toBeLessThanOrEqual(outer!.y + outer!.height + 1);
    });
  }

  test("the poster grid fits whole columns", async ({ page }) => {
    await openView(page, "Katalog");
    const grid = page.locator(".poster-grid");
    await expect(grid).toBeVisible();

    const { gridWidth, widest } = await grid.evaluate((element) => ({
      gridWidth: element.getBoundingClientRect().width,
      widest: Math.max(0, ...[...element.children].map((child) => child.getBoundingClientRect().right - element.getBoundingClientRect().left)),
    }));
    expect(widest, "a poster hangs past the edge of its grid").toBeLessThanOrEqual(gridWidth + 1);
  });

  // The Users dialog holds four blocks -- the account, the libraries it may see, the addons it
  // may use and what it may download -- one pane at a time. The grants are stubbed: what is
  // checked here is how a long list behaves, and its length is the point rather than which
  // library somebody was given.
  test("the users dialog fits the screen and scrolls in one place only", async ({ page }, testInfo) => {
    const grantee = {
      id: "user-1", username: "příjemce", role: "user", disabled: false, mustChangePassword: false,
      createdAt: "2026-01-01T00:00:00.000Z", permissions: { downloadToLibrary: false, downloadToDevice: true },
      roleId: "viewer", libraryRoles: [], libraries: 0, addons: 0,
    };
    const libraries = Array.from({ length: 16 }, (_, index) => ({
      id: `lib_${(index + 1).toString(16).padStart(8, "0")}`, name: `Knihovna ${index + 1}`, type: "mixed",
      root: `/library/${index + 1}`, enabled: true, order: index, addedAt: "2026-01-01T00:00:00.000Z",
      writeArtwork: false, unreachable: false, readOnly: false, defaultMovie: false, defaultSeries: false,
      titles: 0, files: 0, bytes: 0, visibleTo: index % 2 ? [] : ["user-1"],
    }));
    // Enough that the list must overflow even on the roomiest viewport: the point of the
    // check is what a list too long for its pane does, and sixteen now fit on a desktop.
    const addons = Array.from({ length: 60 }, (_, index) => ({
      key: `addon-${index}`, role: "both", enabled: true, globalSearch: false,
      manifest: { id: `e2e.addon.${index}`, name: `Doplněk ${index + 1}`, version: "1.0.0" },
    }));
    await page.route("**/api/users", (route) => route.fulfill({ json: [grantee] }));
    await page.route("**/api/libraries", (route) => route.fulfill({ json: libraries }));
    await page.route("**/api/addons", (route) => route.fulfill({ json: addons }));

    await openView(page, "Nastavení");
    // The page tablist is the one outside the dialog that is opened below; the dialog has a
    // tab of the same name once it is up.
    await openSettingsSection(page, "Uživatelé");
    const edit = page.locator(".user-manager-section").getByRole("button", { name: "Upravit", exact: true });
    await expect(edit).toBeVisible();
    await edit.click();
    const dialog = page.getByRole("dialog", { name: "Upravit účet" });
    await expect(dialog).toBeVisible();

    const card = dialog.locator(".identify-card");
    const viewport = page.viewportSize()!;
    const body = dialog.locator(".dialog-body");

    for (const pane of ["Účet", "Knihovny", "Doplňky"]) {
      await dialog.getByRole("tab", { name: new RegExp(`^${pane}`) }).click();
      const box = (await card.boundingBox())!;
      expect(box.y, `${testInfo.project.name}: the ${pane} pane starts above the screen`).toBeGreaterThanOrEqual(-1);
      expect(box.y + box.height, `${testInfo.project.name}: the ${pane} pane reaches past the fold`)
        .toBeLessThanOrEqual(viewport.height + 1);

      const { scrollWidth, clientWidth, offenders } = await horizontalOverflow(page);
      expect(offenders, `elements past the right edge on the ${pane} pane`).toEqual([]);
      expect(scrollWidth, `the ${pane} pane overflows horizontally`).toBeLessThanOrEqual(clientWidth + 1);

      // One scroller, never two. A pane holding a grant list gives the scrolling to the list,
      // so the body around it must not scroll as well -- that pairing is what used to give the
      // same gesture two meanings. A plain form has no list, and a phone held sideways is
      // shorter than the account form is tall, so there the body is the one scroller and
      // scrolling it is correct.
      const hidden = await body.evaluate((element) => element.scrollHeight - element.clientHeight);
      if (await dialog.locator(".user-grant-list").count()) {
        expect(hidden, `${testInfo.project.name}: the ${pane} pane scrolls the whole dialog as well as its list`)
          .toBeLessThanOrEqual(1);
      }
    }

    // A list longer than the room it has scrolls where the eye already is, and moves nothing else.
    await dialog.getByRole("tab", { name: /^Doplňky/ }).click();
    const list = dialog.locator(".user-grant-list");
    await expect(list).toHaveCount(1);
    const before = (await card.boundingBox())!;
    const measured = await list.evaluate((element) => {
      element.scrollTop = element.scrollHeight;
      return { scrolled: element.scrollTop, hidden: element.scrollHeight - element.clientHeight, overflow: getComputedStyle(element).overflowY };
    });
    expect(measured.hidden, "the addons fit, so this checked nothing").toBeGreaterThan(0);
    expect(measured.scrolled, "the list does not scroll inside itself").toBeGreaterThan(0);
    expect(measured.overflow).toBe("auto");
    expect(Math.abs((await card.boundingBox())!.y - before.y), "scrolling the list moved the dialog").toBeLessThan(1);

    // The file's touch rule, applied to this dialog: a tick is painted over by the label a
    // finger actually hits, so the label is the box that has to be big enough.
    if (testInfo.project.use.hasTouch) {
      const tooSmall = await dialog.evaluate((element) => {
        const minimum = 24;
        return [...element.querySelectorAll<HTMLElement>("button, input, select")]
          .map((control) => control.closest<HTMLElement>("label") ?? control)
          .map((target) => ({ target, box: target.getBoundingClientRect() }))
          .filter(({ box }) => box.width > 0 && box.height > 0 && (box.width < minimum || box.height < minimum))
          .map(({ target, box }) => `${target.tagName} "${target.textContent?.trim().slice(0, 20)}": ${Math.round(box.width)}x${Math.round(box.height)}`);
      });
      expect(tooSmall, "controls below the 24px minimum in the users dialog").toEqual([]);
    }
  });

  // Both follow dialogs and the Library row they feed: a follow is the newest surface, and
  // its setup dialog is the tallest thing the catalogue can open on a phone held sideways.
  test("the follow dialogs and the Library row stay inside the viewport", async ({ page, request }, testInfo) => {
    try {
      const detail = await openSeries(page);
      await detail.getByRole("button", { name: "Sledovat" }).click();
      const start = page.getByRole("dialog", { name: "Sledovat seriál" });
      await start.getByRole("radio", { name: /Automaticky stahovat nové díly/ }).check();
      const wizard = await horizontalOverflow(page);
      expect(wizard.offenders, "elements past the right edge of the follow wizard").toEqual([]);
      expect(wizard.scrollWidth, "the follow wizard overflows horizontally").toBeLessThanOrEqual(wizard.clientWidth + 1);
      await expect(start.getByRole("button", { name: "Sledovat a stahovat" })).toBeInViewport();
      await start.getByRole("radio", { name: /Jen upozorňovat na nové díly/ }).check();
      await start.getByRole("button", { name: "Sledovat", exact: true }).click();
      const chip = detail.getByRole("button", { name: "Sledujete" });
      await expect(chip).toBeVisible();
      await chip.click();

      const dialog = page.getByRole("dialog", { name: "Sledování seriálu" });
      await expect(dialog).toBeVisible();
      const dialogPrimary = dialog.locator("footer.dialog-foot .primary");
      await expect(dialogPrimary, `${testInfo.project.name}: the follow dialog footer is off screen`).toBeInViewport();
      await dialogPrimary.click({ trial: true });
      const dialogOverflow = await horizontalOverflow(page);
      expect(dialogOverflow.offenders, "elements past the right edge in the follow dialog").toEqual([]);
      expect(dialogOverflow.scrollWidth, "the follow dialog overflows horizontally").toBeLessThanOrEqual(dialogOverflow.clientWidth + 1);

      await dialog.getByRole("button", { name: "Automaticky stahovat nové díly…" }).click();
      const setup = page.getByRole("dialog", { name: "Automatické stahování nových dílů" });
      await expect(setup).toBeVisible();
      const setupPrimary = setup.locator("footer.dialog-foot .primary");
      await expect(setupPrimary).toBeEnabled();
      await expect(setupPrimary, `${testInfo.project.name}: the setup dialog footer is off screen`).toBeInViewport();
      await setupPrimary.click({ trial: true });
      const setupOverflow = await horizontalOverflow(page);
      expect(setupOverflow.offenders, "elements past the right edge in the setup dialog").toEqual([]);
      expect(setupOverflow.scrollWidth, "the setup dialog overflows horizontally").toBeLessThanOrEqual(setupOverflow.clientWidth + 1);

      await setup.locator("footer.dialog-foot").getByRole("button", { name: "Zrušit" }).click();
      await expect(setup).toHaveCount(0);
      await dialogPrimary.click();
      await expect(dialog).toHaveCount(0);

      await openView(page, "Sledované");
      await expect(page.locator(".following-grid")).toContainText("Zkušební seriál");
      const plannerOverflow = await horizontalOverflow(page);
      expect(plannerOverflow.offenders, "elements past the right edge on the planner").toEqual([]);
      expect(plannerOverflow.scrollWidth, "the planner overflows horizontally").toBeLessThanOrEqual(plannerOverflow.clientWidth + 1);
    } finally {
      for (const follow of await apiFollows(request).catch(() => [])) await request.delete(`/api/follows/${follow.id}`);
    }
  });
});

// A refused form is explained by a notice, which used to stay behind the dialog: on a phone the
// button then looked dead.
test("a notice about a refused form shows over the dialog and clear of its buttons", async ({ page }) => {
  await openView(page, "Nastavení");
  await openSettingsSection(page, "Uživatelé");
  await page.getByRole("button", { name: "Přidat účet", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Přidat účet" });
  await dialog.getByLabel("Uživatelské jméno").fill("e2e-admin");
  await dialog.locator('input[type="password"]').fill("another-password");
  await dialog.getByRole("button", { name: "Založit účet", exact: true }).click();
  const notice = page.locator(".toast.error");
  await expect(notice).toContainText("už existuje");
  const box = (await notice.boundingBox())!;
  const onTop = await page.evaluate(([x, y]) => Boolean(document.elementFromPoint(x, y)?.closest(".toast")),
    [box.x + box.width / 2, box.y + box.height / 2] as const);
  expect(onTop, "the notice is behind something").toBe(true);
  for (const button of [dialog.getByRole("button", { name: "Založit účet", exact: true }), dialog.getByRole("button", { name: "Zavřít", exact: true })]) {
    const other = (await button.boundingBox())!;
    const apart = box.y >= other.y + other.height || box.y + box.height <= other.y
      || box.x >= other.x + other.width || box.x + box.width <= other.x;
    expect(apart, "the notice covers a button of the dialog").toBe(true);
  }
});
