# Downloads page redesign prototype

Static, clickable mock of the web Downloads (queue) page. Open `index.html`
through any static server (scripts do not run from `file://` in every
browser). The bar on top switches desktop / mobile, administrator / ordinary
account, and a normal queue / a queue with a selection / an empty queue.
`?device=mobile&role=user&scenario=select` preselects the same.

## Decisions

Reviewed with GPT 6.2 Astra in a clean context on 2026-12-07, then the prototype itself in a second round the same day.

- One-line rows (about 54 px on desktop, two short lines on mobile), no posters.
  Fixed columns: checkbox, title + subline (episode, library, source or pause
  reason, account for an administrator), status, progress, speed/ETA, menu.
- Sections: Needs attention (failed, permission-paused) → Downloading →
  Queued (including Real-Debrid) → Paused → Completed (collapsed). Empty
  sections are hidden. Device transfers stay a separate section outside
  selection.
- Selection works on stable job ids and survives paging and polling. The
  section checkbox selects the visible page, then offers "select all N
  matching". The bar shows eligible counts ("Pause 4 of 6") and sends only
  those. Mobile enters selection through **Select**.
- Reorder: administrators only, "Move to top / bottom" for one job or a
  selection (keeping their relative order), later "Move before…". No drag and
  drop and no series grouping; a series filter + "select all matching"
  covers a season.
- Search is always visible; exact status, series, date, account and page size
  live under **More filters**, shown as removable chips when set.
- Removal confirms with separate counts: unfinished jobs lose their partial
  data, completed rows leave only the history.
- A global queue hold is deferred; the download window and speed limit already
  cover scheduling.
- Second round: "all queued" is an account-scoped id snapshot minus unticked
  exceptions; every count (section actions, bar, overflow sheet, remove
  dialog) comes from the actual target jobs and their eligibility; the remove
  dialog keeps its own target ids, uses Czech plurals and mentions skipped
  episodes only for affected follow jobs. A storage halt and a closed window
  are queue-wide banners with their own scenarios; schedule-paused and
  window-waiting rows offer "Stáhnout hned"; a library pause recovers by
  itself and says so. Device transfers have their own section with a stop
  button and no checkbox. "Aktivní" groups transfers and source checks;
  "Čeká na Real-Debrid" keeps the app's wording; the speed cap is a quiet chip.
  The sidebar becomes an icon rail on narrower screens, the selection bar sits
  in the content pane, and narrow rows keep the episode code and the recovery
  button. Rows name the job in every control label, focus survives re-render,
  touch targets are 44 px on phones, dialogs close with Escape and return focus.
  "Move before…" is left out of the first release.

## Server work it needs

- `POST /api/downloads/actions` `{action, ids, requestId}` for pause, resume,
  retry and remove; per-id `applied | skipped | failed` results, ownership and
  state checked at execution, missing and foreign ids both `notFound`, added
  to `USER_ALLOWED`.
- Admin-only `POST /api/downloads/reorder` for atomic top/bottom block moves.
