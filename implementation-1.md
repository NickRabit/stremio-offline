# TV addon Home implementation

## Changes by file

- `server/src/index.ts`: installation-bound request resolution through `actAsInstallation`, the installation-backed `currentSession` path and claim, and the `homeBuilder` wiring into the TV addon.
- `server/src/revocation.ts`: installation claims now validate the current installation SID and reject accounts that must change their password, without reading a browser token.
- `server/src/routes/home.ts`: added the reusable `HomeBuilder`, shared visible-order/dispatch code, a request-scoped remote-disable flag, child-list behavior for single-row builds, and single-feed cache visitation.
- `server/src/routes/tv-addon.ts`: Home-first manifest ordering, Discover-only rows with required genre filters, required-search `find.` twins, Home catalogue handling, library-title ancestor mapping, signed Home artwork, and the new dependencies.
- `scripts/notify-strings.mjs`, `server/src/notifications/render.ts`, `server/src/notifications/strings.generated.ts`: generated Home/TV interface text and added `uiText`.
- `web/src/i18n/*.ts`: retained the existing `tvAddon.allGenres` additions in all ten catalogues.
- `server/src/routes/tv-addon.test.ts`, `server/src/revocation.test.ts`, `server/src/tv-addon-wiring.test.ts`: added the requested unit, revocation and real-wiring coverage.

## Remote lookups gated by `remote: false`

- `listRemoteState` via `remoteLibraries`: resolves to no libraries without calling the media-server manager.
- `remoteCard` via `matchingItems`: the child-list path returns its local cards before starting remote workers, so neither is called.
- `favoritesRow` via `remotePersonal.cards`: skipped, and no remote proof is pushed.
- `resumeSources` via `remotePersonal.cards`: skipped, with no remote proof and no false `partial` result.

No other media-server lookup was found by the route-level audit. `authorityOf` is still constructed, but it performs no lookup.

## Test harnesses

`rg "registerTvAddonRoutes\\(" server/src --glob '*.test.ts'` found one direct dependency harness:

- `server/src/routes/tv-addon.test.ts`

It now supplies and records the fake `home` and `actAsInstallation` dependencies, plus `libraryKey`.

## Decisions and observations

- Built-in, list and filter Home rows use the manifest catalogue type `movie` as specified; each returned meta keeps its own card type.
- Home catalogue poster URLs use source `aG9tZQ` (base64url of `home`) and are installation-bound by the existing art signature.
- The Home catalogue handler rechecks the installation after building the row and again after the asynchronous title listing used for library-card mapping.
- `revocation.ts` and `addon-installation.ts` form a function-only ESM cycle. The imported `addonInstallationSid` is a function declaration and is only invoked after module initialization; the full server suite exercised the cycle successfully.
- No line offsets were supplied that disagreed with named symbols.
- No version bump, commit, push, Docker run or Android emulator run was performed.

## Verification

- `server`: `npx tsc --noEmit` passed.
- `server`: `npm test` passed with 5,482 tests passed, 8 skipped and 0 failed.
- `e2e`: `npx tsc --noEmit` passed.
- root: `npm run build` passed. Vite repeated the existing warning about chunks larger than 500 kB.
- `node scripts/notify-strings.mjs --check` passed.
