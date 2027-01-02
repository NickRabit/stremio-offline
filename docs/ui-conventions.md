# Interface conventions

How dialogs and form controls are built, so a new one looks and behaves like the
rest. The rules come from the reference dialog, Settings -> Libraries -> Add
library. The styles live in `web/src/style.css`.

## Dialogs

Every dialog is the same shell:

```tsx
<div className="identify-overlay" role="dialog" aria-modal="true" aria-label={...}
     onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}>
  <div className="panel identify-card dialog-split your-card">
    <div className="identify-head"><h2>...</h2><button className="icon-button" aria-label={t("common.close")}><X/></button></div>
    <div className="dialog-body">...</div>
    <footer className="dialog-foot">...</footer>
  </div>
</div>
```

- **Head:** title on the left, an X on the right. Never leave the head out: on a
  phone the X is the only way out, because there is no backdrop to tap.
- **Body:** `dialog-body` is the only thing that scrolls. Do not let the card
  scroll, or the head and footer leave the screen. A card-specific class only
  sets the width (`min(640px, 100%)` and the like).
- **Footer:** `dialog-foot`. An explanation line goes first, as a non-button
  child (`<p className="identify-hint">`, or `login-error` for a failure); it
  takes the whole row. Then the buttons, on the right: the secondary first
  (**Cancel**), the primary last. Plain text on the primary, no icon.
  Do not give a footer its own layout; `dialog-foot` already does this.
- **A dialog that only shows something** (suggestions) has a single **Close**
  button. The library list dialog has no footer on purpose (see its test): the
  X is enough.
- Do not add a bottom sheet. On a phone (`max-width: 700px`) and on a phone held
  sideways (`max-height: 500px` landscape) every dialog fills the screen from the
  top; the shell does that for any `identify-card`, no per-card rule is needed.
- Full-screen things that are not dialogs (gallery, trailer, player) follow the
  same safe-area rule below.
- Row and overflow menus on the Downloads page are portalled to `document.body`.
  They follow their trigger when the page scrolls and close only once the
  trigger leaves the viewport, so a browser scrolling an item into view does
  not shut the menu under the finger.

## Going back

The device's own Back (Android's button, the browser's arrow, a swipe from the edge)
takes one step at a time and leaves the application only from Home; a build without
Home is left from the catalogue. `useSystemBack` does it with what the page already
has: an open menu, the topmost dialog or the player gets Escape, otherwise the last
visible control marked `data-back` is pressed, otherwise the section goes Home.

So a new back control needs the `data-back` attribute, a new dialog needs
`aria-modal="true"`, a new menu `role="menu"`, and the last two have to close on Escape
wherever the focus is inside them.

Every level has a history entry of its own: the section, each folder, title, row and
person opened over it, a dialog, a menu. Safari shows a picture of the entry a swipe leads
to and holds it until the page is at least half as large as the one in the picture, or for
three seconds; with one entry for all levels that picture was Home. The levels are counted
from the page, so a back control that has several steps ahead says how many
(`data-back={stack.length}`), and a page kept mounted under another one carries
`data-covered`. A wrong count is put right by itself, but costs the right picture.

Entries are added by a tap only. Browsers skip those a page adds by itself, and
Playwright's `goBack` does not, so it cannot show that mistake.
A tap on the bars of the iPhone and iPad app counts as well: it reaches the page as the
`stremio-offline-open` event.

The device's Forward shows again what Back or the page's own control closed: the section,
the folder or title in it, and every detail, person or row over it, scrolled as it was left.
Windows, menus and the player stay closed. A part of the page that holds a level in its own
state gives it to `usePagePlace` (`page-places.ts`) together with its `data-back`; its key
must change with the level and with nothing else, or the levels ahead are forgotten too soon.

A trackpad's sideways swipe is Back as well, but Chrome and Safari take it so only when no
scroller under the pointer keeps it. A panel that scrolls down therefore uses
`overscroll-behavior-y`, never the shorthand; only a strip that itself scrolls sideways
may keep the sideways direction.

## Safe areas

The app can be added to the home screen. It then draws under the status bar
(`viewport-fit=cover`, translucent status bar), so anything pinned to the top
edge starts at `env(safe-area-inset-top, 0px)`: the top bar, the sidebar, the
page padding, the head of a full-screen dialog. The bottom edge already uses
`safe-area-inset-bottom`. In a browser the insets are zero, so the rule costs
nothing there, and it must not be tested away on a desktop: check it on a real
device in standalone mode.

## Interface scale

Root CSS `zoom` multiplies viewport units and any measured pixel value written
back into CSS. Write viewport units as
`calc(Nvh / var(--ui-scale, 1))` (likewise for `vw`, `dvh` and the other
viewport units). Rects, client coordinates and window scroll are viewport
pixels, while element offsets, element scroll values and CSS are CSS pixels;
use `toCssPx()` when crossing that boundary, and multiply by `uiScale()` when
moving in the other direction.

Media queries see the window, not the space left after the zoom. The zoom only
applies to a window of at least 1024x640, and it never shrinks the layout below
that, so a width threshold up to 1024 px or a height threshold up to 640 px
still answers correctly. A larger threshold does not: add the condition to
`viewportConditions()` in `web/src/ui-scale.ts` and write the rules as
`:where(:root[data-viewport~="name"]) .selector`, which keeps the specificity a
media rule would have had.

## Form controls

- **Select:** styled globally. The arrow is drawn by the stylesheet and set in
  from the edge; do not restyle `select` per screen, and do not set a `background`
  or `padding` shorthand on one (the global rule is `!important` for that reason,
  but a shorthand is still a smell).
- **Input, select, button:** the sizes, borders, hover and focus states are
  global. A screen only changes what it must (a compact filter bar), not the look.
- **Checkbox, radio:** the accent colour is set globally.
- **Primary action:** one `primary` button per footer or toolbar.

## Toolbars that fold

The catalogue and library toolbars fold away when the listing is scrolled, and on
a phone the top bar goes with them (`catalog-compact` / `library-compact`). A
deliberate pull towards the start restores them before the list reaches its top;
small changes of direction do not. A new listing that wants the same needs the
`.fold` wrapper and `compactOnScroll`; copy the catalogue rather than inventing a
second mechanism. The detail panel's hero folds the same way (`hero-compact`).

## Checking a change

Look at it in the viewport matrix in [testing.md](testing.md), in particular a
phone upright, a phone sideways and a tablet upright. Landscape on a small screen
is where this interface usually breaks.
