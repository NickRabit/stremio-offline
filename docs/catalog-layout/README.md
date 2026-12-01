# An optional full-width catalog

Keep **Grid with sources** as the default. Offer **Full-width grid** to viewers who choose a title by its artwork and synopsis before they care which copy plays. Give the results the entire content column between the navigation and the right margin. Selecting a film or series opens the existing title detail directly.

| Viewer task | Grid with sources | Full-width grid |
| --- | --- | --- |
| Read the full detail of a film | Select the poster, then the information button | Select the poster |
| Play the preferred copy of a film | Select the poster, then Play | Select the poster, then Play |
| Compare versions across several films on desktop | Select successive posters while keeping sources visible | Open a title, expand its source chooser, then return to the grid for the next film |
| Choose an episode | Select the series and episode in the catalog panel | Select the series and use the episode picker in its detail |

The visual gain is largest on desktop. On a phone the catalog already gives results their own screen. There the meaningful difference is the destination of a tap. Keeping one account preference across the web client and its desktop shell makes that behavior predictable.

## Screen proposals

**Desktop browsing.** Search, catalog, filters, sorting and tile shape stay above the results. Only the results scroll. The grid uses the available width and the viewer's tile size and shape. Column counts in these studies are illustrative.

![Desktop catalog with a full-width grid of movie posters](desktop-grid.jpg)

**After selecting Tears of Steel.** This is the existing catalog detail. Play uses its selected source. The source summary opens the chooser for another version. The back arrow returns to the originating results. The same title shown in the [current split view](../images/v0.6/catalog.jpg) makes the trade-off easy to compare.

![Existing Tears of Steel detail with Play and source summary](../images/v0.6/detail.jpg)

**Phone browsing.** Keep the folding toolbar, bottom navigation and vertical scroll. Tapping the poster opens the same responsive detail as on desktop. The overflow menu remains a separate action.

<img src="phone-grid.jpg" width="300" alt="Phone catalog with a three-column poster grid">

**Settings → Home → Appearance.** Place a standard select next to the tile controls. Show “Grid with sources (default)” and “Full-width grid”. The study shows the latter after selection. Save immediately through the current account's settings flow.

![Appearance settings with Full-width grid selected](appearance.jpg)

The three layout studies use artwork and app chrome from the repository's [v0.6 screenshots](../images/v0.6/). They illustrate the interaction and proportions. Production controls should use the current catalog components and translations.

## Implementation scope

- **Account preference.** Add `catalogLayout: "split" | "grid"` beside `catalogTileShape` in the server's [user preferences and defaults](../../server/src/store.ts), [user preference keys](../../server/src/users.ts), [settings read/write](../../server/src/routes/settings.ts) and [backup normalization](../../server/src/backup.ts). Missing or unrecognized values resolve to `split`. Preserve the existing permission checks. Mirror the type and initial default on the client and add English and Czech labels in the i18n catalogs. Use the existing [Appearance controls](../../web/src/SettingsPage.tsx). The server's active account supplies the value on login and profile switch. Avoid showing a layout remembered for another viewer during bootstrap.
- **Browse and search inside Catalog.** In [App.tsx](../../web/src/App.tsx), keep the results panel, its scroll container, filters, progress markers, menus and pagination. Widen the results and filter track in grid mode. Leave global Search, Home, Library and native Android TV entry points outside this preference.
- **Open a card.** Resolve the media type as the existing `openMeta` path does. For movies and series in grid mode, pass the card's ID, type, title and available poster directly to `openCatalogueDetail`. Let [CatalogueTitleDetail](../../web/src/CatalogueTitleDetail.tsx) load the full metadata and source rows. Calling `openMeta` first would also start the panel's requests. A result summary can be incomplete, so only pass `initialMeta` when full metadata has actually been read. Preserve search-history activation and child-catalog access rules.
- **Addon-specific media types.** The shared detail accepts movies and series. For other types, open the existing catalog panel as a full-content source view with a visible return action. This keeps those tiles usable and the browse screen full width.
- **Return to results.** Reuse the detail host's catalog scroll anchor and saved offset. Record the activated card's type and ID separately so keyboard focus can return there without moving the viewport. Keep query, catalog, genre, sort and loaded pages. Nested title/person navigation unwinds one level at a time. If the card disappeared, focus the results heading.
- **Series and unavailable sources.** Use the detail's episode picker and source chooser, including loading, retry and empty states. Opening a title should never start playback. Source reads begin for the selected title or episode, never for every visible tile.

## Acceptance checks for implementation

1. A new account, an existing account and an older restored backup all start with the current layout. Change account A to grid, switch to B, switch back and reload on a second web client. Each account sees its own choice.
2. Open the same film from browse and from a filtered catalog search. Confirm one detail opens, with no transient side panel or duplicate panel fetch. Play the preferred source, then explicitly select another source. Repeat with a series and check the exact episode used.
3. Scroll past the first page, open a tile by keyboard, visit a related title and return twice. Verify results, loaded pages, position and focus. Open the card menu separately with pointer and keyboard and confirm it leaves browsing in place.
4. Check portrait and landscape phone sizes, desktop UI scaling, both tile shapes and each tile size. Exercise folded filters, long titles, missing artwork and pagination. Verify a non-movie addon result can open and return.
5. Switch back to the default and verify desktop side-by-side selection and the phone's existing source panel. Exercise a restricted profile and the catalog-disabled child policy through the normal entry points.
