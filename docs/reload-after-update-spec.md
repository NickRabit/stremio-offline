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
/** Reloads now if an update is pending and the guard allows it; returns whether it did.
 *  `view` is the top-level view to open after the reload, if any. */
export function reloadForUpdate(view?: string): boolean;
/** After start: the view a reload asked for (read once and cleared), and the version just
 *  updated to, for the notice. */
export function takeUpdateResume(): { view?: string; updatedTo?: string };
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
- `reloadForUpdate(view)` writes `view` and the new version to
  `sessionStorage` under `app-update-resume`, then calls
  `window.location.reload()`. Tests replace the reload through an exported
  setter such as `setReloadForTests(fn)`; follow the `reload` prop pattern
  `LazyScreenBoundary` and `view-boundary.tsx` already use.

### Web: where the safe moments are

1. **Top-level navigation.** `openView` in `web/src/App.tsx` (every sidebar and
   menu change of `View` goes through it) calls `reloadForUpdate(target)` first,
   unless the player is open (`playerOpenRef.current`). If it reloads, it returns
   without changing the view. After start, `App` reads `takeUpdateResume()` once
   and, when it names a view the account may open (the same check `openView`
   makes, `childViewAllowed` included), opens it instead of the start page.
   Only the top-level `View` is restored; an open title detail is not.
2. **Back from the background.** On `visibilitychange` to visible, reload if an
   update is pending, the player is closed, no dialog is open
   (`document.querySelector("dialog[open], [role=dialog], [aria-modal=true]")`
   is null) and the focused element is not a text input or textarea with a
   value. The current top-level view is passed along so it comes back.
3. **A chunk that fails to load.** When `lazyScreen`'s import rejects while an
   update is pending, reload at once through `reloadForUpdate` with that
   screen's view, instead of showing *unreachable*. Without a pending update
   keep today's behaviour (`LazyScreenBoundary` with *Retry*). Also listen for
   Vite's `vite:preloadError` event on `window` and handle it the same way.

Never anywhere else: not in the middle of a request, not while the player is
open, not on a timer.

### Notice after the reload

When `takeUpdateResume()` returns `updatedTo`, show the ordinary short notice
(the `setMessage` toast in `App`) with the new i18n key
`app.updated`: "Updated to version {version}." / Czech "Aplikace byla
aktualizována na verzi {version}." Add the key to all ten catalogues in
`web/src/i18n/` (cs, de, en, es, fr, it, pl, ptBR, ru, sk), translated, not
copied from English.

## Files to change

| File | Change |
| --- | --- |
| `server/src/build.ts` | `APP_VERSION_HEADER`, `appVersionHeader()` |
| `server/src/index.ts` | mount `appVersionHeader()` after the request-id middleware |
| `web/vite.config.ts`, `web/vite.desktop.config.ts` | `__APP_VERSION__` define (and for vitest) |
| `web/src/vite-env.d.ts` | declare `__APP_VERSION__` |
| `web/src/app-update.ts` | new module above |
| `web/src/api.ts` | `performRequest` calls `noteServerVersion(response.headers.get("x-app-version"))` for every response, before the `ok` check |
| `web/src/App.tsx` | `openView`, the visibility listener, the resume on start, the notice |
| `web/src/lazy-screen.tsx` | reload on a failed import while an update is pending |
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
- App-level test in a new `web/src/update-reload-app.test.tsx`, built like `view-boundary-app.test.tsx` (jsdom): a fetch mock that
  answers with a newer version, then a sidebar click on Statistics → the reload
  stub is called and `app-update-resume` names `stats`; with the player open,
  the same click does not reload. After a simulated restart with the resume
  entry set, the app opens Statistics and shows the `app.updated` notice.
- `web/src/lazy-screen.test.tsx`: a rejected import with an update pending
  reloads instead of rendering the boundary; without one, the boundary shows
  as today.

## Verification

Locally, without pushing: build and run the image on a spare port, open the app
in a browser, bump the patch version, rebuild and recreate the container, then
click a sidebar item in the still-open tab. It must reload onto that screen and
show the notice. Repeat with a video playing: no reload until the player
closes and the next navigation. Check the iPhone home-screen app the same way.
