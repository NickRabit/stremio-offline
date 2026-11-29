# Reload the web app after a server update

Raised by the owner on 2026-11-29. Status: specified, not implemented.

## Problem

A browser tab, the iPhone home-screen app or the desktop app's remote window
keeps running the JavaScript it loaded, however long it stays open. After the
server is updated:

- the tab keeps the old interface until someone reloads it by hand;
- the old interface talks to the new server, and nothing checks that the two
  match;
- the hashed chunks of the lazily loaded screens (Settings, Statistics, the
  remote library browser; `lazyScreen` in `web/src/App.tsx`) are gone from the
  new image. Opening one of them for the first time ends in
  `LazyScreenBoundary` (`web/src/lazy-screen.tsx`), which says the server is
  unreachable and offers a manual *Retry* that reloads.

`index.html` is already sent with `Cache-Control: no-store`
(`server/src/index.ts`, the `express.static` options), so a reload always gets
the new build. All that is missing is knowing when to reload.

## Goal

Whenever the server answers with a different version than the bundle that is
running, the web app reloads itself **once, at the next safe moment**, and opens
the screen that was asked for. Playback, an open dialog or half-typed text are
never interrupted.

Out of scope: the Android TV app (native, updated through its own channel), and
the desktop app's own renderer pages (settings window, welcome screen), which
ship inside the desktop app and do not talk to `/api` through `request`.

## Design

### Server: a version on every API answer

- Every `/api` response carries `x-app-version: <build.version>` (`build` from
  `server/src/build.ts`). Set it in the existing first `/api` middleware in
  `server/src/index.ts`, the one that sets `x-request-id`, so it is present on
  errors, the 401 for no session, 429s and the open paths too.
- Export the header name from `server/src/build.ts` as
  `APP_VERSION_HEADER = "x-app-version"` and a tiny middleware
  `appVersionHeader(version = build.version)` there, so it can be tested on its
  own; `index.ts` mounts it right after the request-id middleware.
- No other server change. `/api/status` keeps returning the build as it does.

### Web: the version of the running bundle

- `web/vite.config.ts` defines `__APP_VERSION__` as the `version` from
  `web/package.json` (read with `readFileSync` + `JSON.parse` at config time).
  Every workspace has the same version (`scripts/check-versions.mjs`), so this
  equals the server's `build.version` for the same release.
- `web/vite.desktop.config.ts` defines the same constant, so code shared with
  the desktop renderer compiles.
- Declare `declare const __APP_VERSION__: string;` in `web/src/vite-env.d.ts`,
  and give `vitest` a value through the same `define`.

### Web: a new module `web/src/app-update.ts`

All of the logic lives here, so it can be unit-tested without React:

```ts
/** Called by `performRequest` for every answer, success or error. */
export function noteServerVersion(header: string | null): void;
/** True once a server answered with a version other than __APP_VERSION__. */
export function updatePending(): boolean;
/** Asks the server once (`GET /api/status`, which carries the header) whether it runs another
 *  version; resolves to `updatePending()` afterwards. Never throws: an unreachable server is
 *  "no update known". */
export function checkServerVersion(): Promise<boolean>;
/** Reloads now if an update is pending and the guard allows it; returns whether it did.
 *  `resume` is what to reopen after the reload. Callers decide whether the moment is safe. */
export function reloadForUpdate(resume?: { view: string; account: string }): boolean;
/** After start: the resume entry a reload left (read once and cleared), with the version the
 *  reload expected to land on. */
export function takeUpdateResume(): { view?: string; account?: string; expected?: string };
```

Rules:

- An absent or empty header changes nothing (an older server, a proxy that
  drops headers). A value equal to `__APP_VERSION__` clears nothing either;
  once pending, it stays pending until the reload.
- In development (`import.meta.env.DEV`) it never reloads: the Vite dev server
  and a separately started API server may differ on purpose.
- **Loop guard:** before reloading, write `{ version: <server version>, at }` to
  `sessionStorage` under `app-update-reload`. If that entry already names the
  same server version and is less than 5 minutes old, do not reload again (the
  new page is still the old build: a cache or proxy in between). Log it once
  through `report` from `web/src/diagnostics.ts` as WARN *Update reload skipped: still on the old
  build*, with both versions.
- `sessionStorage` may throw (private mode): then skip the guard write and do
  not reload at all. A loop is worse than a stale tab.
- `reloadForUpdate(resume)` writes `{ view, account, expected: <server version> }`
  to `sessionStorage` under `app-update-resume`, then calls
  `window.location.reload()`. Tests replace the reload through an exported
  setter such as `setReloadForTests(fn)`; follow the `reload` prop pattern
  `LazyScreenBoundary` and `view-boundary.tsx` already use.

### Web: where the safe moments are

A reload is safe only when it is the direct answer to something the person just
did that leaves the current screen anyway. Switching the top-level view already
unmounts the screen being left, so whatever was typed there is lost today
without a reload too; a reload at that moment loses nothing more. Every other
moment can hit typed text, a dialog or a playing video, so there are exactly
two triggers:

1. **Top-level navigation.** `openView` in `web/src/App.tsx` (every sidebar and
   menu change of `View` goes through it) calls `reloadForUpdate({ view: target,
   account: session.username })` first, unless the player is open
   (`playerOpenRef.current`). If it reloads, it returns without changing the
   view. With the player open nothing happens; the update stays pending for
   the next navigation after the player closes.
2. **A chunk that fails on a navigation.** When `openView` is waiting for a lazy
   screen (`lazyTarget.preload()`, and the render of `SettingsPage`,
   `StatsPanel`, `RemoteLibraryBrowser` through `LazyScreenBoundary`) and the
   import rejects:
   - with an update already pending, reload through `reloadForUpdate` with that
     view (the player cannot be open here: rule 1 has already returned);
   - with none pending, call `checkServerVersion()` first. The first click
     after an idle tab may reach the missing chunk before any API answer has
     carried the new header, so this check is what turns that click into a
     reload instead of the manual *Retry*. If it finds another version, reload
     with that view; otherwise show `LazyScreenBoundary` as today.

   `lazyScreen`'s `preload` therefore needs a way to report the failure to the
   caller that waits for it (today it swallows it): add a
   `load: () => Promise<void>` that rejects, keep `preload` for the idle
   prefetch, and make `openView` use `load`. `LazyScreenBoundary`'s *Retry*
   runs the same check-then-reload path.

Not triggers, on purpose:

- **The idle prefetch** (the `requestIdleCallback` effect in `App` that
  preloads the three screens, and the start-page Library preload) never
  reloads, even with an update pending: it runs while the person may be
  watching or typing. A failed prefetch only calls `checkServerVersion()` so
  the next navigation knows.
- **`vite:preloadError`** on `window` is handled the same way as a failed
  prefetch: `event.preventDefault()` (so Vite does not throw), then
  `checkServerVersion()`, no reload. The navigation path above owns reloads.
- **Coming back from the background.** Dropped: a field the person typed into
  and then left keeps its text without focus, and no generic check can tell a
  dirty controlled React input from a clean one. A tab left open simply
  reloads on its next navigation.
- Never in the middle of a request, never while the player is open, never on a
  timer.

### Resuming after the reload

After start, once the session is known (`/api/auth/me` has answered), `App`
reads `takeUpdateResume()` once. It opens the stored view instead of the start
page only when all of these hold:

- `account` equals the signed-in `session.username` (another account signing in
  on that tab after an expired session gets its own start page);
- the view passes the same gates the navigation shows: `childViewAllowed` for a
  child, and `session.role === "admin"` for `stats` (the sidebar offers it only
  to administrators, line `...(session!.role === "admin" ? [{ key: "stats"`,
  while the render of `view === "stats"` does not check the role). Put that
  gate in one helper, `viewAllowed(target, session, childCatalogue)`, used by
  `openView` and the resume alike, so the two cannot drift.

Only the top-level `View` is restored; an open title detail is not.

### Notice after the reload

Show the ordinary short notice (the `setMessage` toast in `App`) with the new
i18n key `app.updated` only when `takeUpdateResume().expected` equals
`__APP_VERSION__`, i.e. the reload really landed on the new build. When it does
not (a cache or proxy served the old page), show nothing and `report` WARN
*Update reload landed on the old build* with both versions; the loop guard
then keeps it from reloading again. Text: "Updated to version {version}." /
Czech "Aplikace byla aktualizována na verzi {version}." Add the key to all ten
catalogues in `web/src/i18n/` (cs, de, en, es, fr, it, pl, ptBR, ru, sk),
translated, not copied from English.

## Files to change

| File | Change |
| --- | --- |
| `server/src/build.ts` | `APP_VERSION_HEADER`, `appVersionHeader()` |
| `server/src/index.ts` | mount `appVersionHeader()` after the request-id middleware |
| `web/vite.config.ts`, `web/vite.desktop.config.ts` | `__APP_VERSION__` define (and for vitest) |
| `web/src/vite-env.d.ts` | declare `__APP_VERSION__` |
| `web/src/app-update.ts` | new module above |
| `web/src/api.ts` | `performRequest` calls `noteServerVersion(response.headers.get("x-app-version"))` for every response, before the `ok` check |
| `web/src/App.tsx` | `openView` (reload, `load` instead of `preload`), `viewAllowed`, the idle prefetch reporting failures, the resume after `/api/auth/me`, the notice |
| `web/src/lazy-screen.tsx` | `load()` that rejects; *Retry* through check-then-reload |
| `web/src/i18n/*.ts` | `app.updated` in all ten |
| `docs/install-linux.md`, `install-portainer-unraid.md`, `install-windows.md`, `install-synology.md` | one sentence in each *Updating* section (Synology: where it describes an update) saying open tabs reload themselves at the next screen change |

Where a line number in this document and a named function disagree, the name
wins. Report a contradiction in this specification instead of resolving it.

## Tests

They must fail on today's code first.

- `server/src/build.test.ts` (new): `appVersionHeader` sets the
  header on a 200 and on a 401 answered by a later middleware.
- `web/src/app-update.test.ts`: absent header → nothing pending; different
  version → pending; equal version → not pending; `reloadForUpdate` reloads
  once and writes the resume entry; a second call within 5 minutes for the same
  server version does not reload; a throwing `sessionStorage` → no reload; DEV
  → no reload; `takeUpdateResume` returns the entry once and then nothing.
- `web/src/api.test.ts`: a response with a different `x-app-version` marks an
  update pending, for a 200 and for a 4xx.
- `web/src/app-update.test.ts` also: `checkServerVersion` marks pending from
  the `/api/status` header and resolves false when the fetch fails.
- App-level test in a new `web/src/update-reload-app.test.tsx`, built like
  `view-boundary-app.test.tsx` (jsdom):
  - a fetch mock answering with a newer version, then a sidebar click on
    Statistics → the reload stub is called and `app-update-resume` names
    `stats` and the account;
  - the same with the player open → no reload; after closing the player the
    next click reloads;
  - **no API answer yet with the new header**, the Statistics chunk rejects and
    `/api/status` answers with a newer version → reload, no *Retry* shown;
  - the idle prefetch rejecting with an update pending → no reload;
  - start with a resume entry naming `stats` for an ordinary account → the
    start page opens, not Statistics; for another account's name → the start
    page; for the same administrator → Statistics;
  - start with a resume entry whose `expected` differs from `__APP_VERSION__`
    → no `app.updated` notice; equal → the notice.
- `web/src/lazy-screen.test.tsx`: `load` rejects on a failed import and
  `preload` still swallows it.

## Verification

Locally, without pushing: build and run the image on a spare port, open the app
in a browser, bump the patch version, rebuild and recreate the container, then
click a sidebar item in the still-open tab. It must reload onto that screen and
show the notice. Repeat with a video playing: no reload until the player
closes and the next navigation. Repeat with Settings as the very first click
after the update (no request in between): it must reload, not show *Retry*. Check the iPhone home-screen app the same way.
