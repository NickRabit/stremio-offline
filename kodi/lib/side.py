"""The panel from the right: lists of choices, one over another. Back goes one list back."""

import threading

import xbmc
import xbmcgui

from .side_rows import LINE_LETTERS, NOTE_LINE, ROOM, ROWS, SCAN, TITLE_LETTERS, note_lines, title_words
from .shell import list_item, tv

LIST, HOLD = 90, 89


def option(label, do=None, under="", on=False, keep=False, off=False, art=""):
    """One row. OK closes the panel and calls `do`; with `keep` the panel stays. `off` cannot be chosen."""
    return {"label": str(label), "do": do, "under": str(under or ""), "on": bool(on), "keep": keep, "off": off,
            "art": str(art or "")}


class Menu:
    def __init__(self, title, options, note, left):
        self.title, self.options, self.note, self.left = title, options, note, left
        self.at = None
        self.focus = None
        self.scan = None


class Side:
    """Mixed into every page. Its lists are filled from callbacks and from workers alike."""

    def __init__(self, *args, **about):
        super().__init__(*args, **about)
        self._menus = []
        self._side_from = None
        self._side_lock = threading.RLock()

    def open_side(self, title, options=None, note="", left=None):
        """Shows a list over what is there; without `options` it waits for `fill_side`. `left` is
        called when Back leaves the list. Returns the menu."""
        with self._side_lock:
            if not self._menus:
                self._side_from = self.getFocusId()
            else:
                self._menus[-1].at = self._side_at()
            menu = Menu(title, options, note, left)
            self._menus.append(menu)
        self._draw_side(menu)
        return menu

    def fill_side(self, menu, options, note=None, title=None, scan=None):
        """New choices for `menu`; the chosen row stays where it was. `scan` is a code to type in with its picture: `lead`, `picture`,
        `code`, `link` and `after`."""
        with self._side_lock:
            if menu not in self._menus:
                return False
            if menu is self._menus[-1] and menu.options:
                menu.at = self._side_at()
                menu.focus = menu.options[menu.at]["label"] if 0 <= menu.at < len(menu.options) else None
            menu.options = options
            menu.note = menu.note if note is None else note
            menu.title = title or menu.title
            menu.scan = scan
            top = menu is self._menus[-1]
        if top:
            self._draw_side(menu)
        return True

    def back_side(self):
        with self._side_lock:
            menu = self._menus.pop() if self._menus else None
            under = self._menus[-1] if self._menus else None
        if menu and menu.left:
            menu.left()
        if under:
            self._draw_side(under)
        elif menu:
            self._hide_side()

    def close_side(self):
        with self._side_lock:
            shown, self._menus = bool(self._menus), []
        if shown:
            self._hide_side()

    def side_open(self, menu=None):
        return menu in self._menus if menu else bool(self._menus)

    def _hide_side(self):
        for name in ("side", "side.ready", "side.busy", "side.note", "side.picture", "side.scan"):
            self.clearProperty(name)
        back, self._side_from = self._side_from, None
        if back:
            self.setFocusId(back)

    def _side_at(self):
        return self.getControl(LIST).getSelectedPosition()

    def _draw_side(self, menu):
        with self._side_lock:
            if not self._menus or self._menus[-1] is not menu:
                return
            options = menu.options or []
            self.setProperty("side.title", title_words(menu.title))
            self.setProperty("side.long", "1" if len(menu.title) > TITLE_LETTERS else "")
            self.setProperty("side.note", menu.note or "")
            lines = 0 if menu.scan else note_lines(menu.note)
            for name in ("lead", "picture", "code", "link", "after"):
                self.setProperty("scan." + name, (menu.scan or {}).get(name) or "")
            self.setProperty("side.scan", "1" if menu.scan else "")
            self.setProperty("side.lines", str(lines))
            tall = max((1 + (len(one["under"]) > LINE_LETTERS) if one["under"] else 0 for one in options), default=0)
            self.setProperty("side.tall", str(tall))
            self.setProperty("side.picture", "1" if any(one.get("art") for one in options) else "")
            self.setProperty("side.busy", "1" if menu.options is None else "")
            self.setProperty("side.ready", "1" if options else "")
            self.setProperty("side", "1")
            items = []
            for one in options:
                item = list_item(one["label"], one["under"])
                for name in ("on", "off"):
                    if one[name]:
                        item.setProperty(name, "1")
                if one.get("art"):
                    item.setArt({"icon": one["art"]})
                items.append(item)
            control = self.getControl(LIST)
            control.setHeight((ROOM - (SCAN if menu.scan else lines * NOTE_LINE)) // ROWS[tall] * ROWS[tall])
            control.reset()
            control.addItems(items)
            if items:
                focus, menu.focus = menu.focus, None
                at = menu.at if menu.at is not None and menu.at >= 0 else next((at for at, one in enumerate(options) if one["on"]), 0)
                if focus is not None:
                    at = next((at for at, one in enumerate(options) if one["label"] == focus), at)
                control.selectItem(min(at, len(items) - 1))
        xbmc.sleep(50)
        if self.side_open(menu):
            self.setFocusId(LIST if options else HOLD)

    def side_click(self, control):
        """True when `control` belongs to the panel."""
        if control not in (LIST, HOLD):
            return False
        with self._side_lock:
            menu = self._menus[-1] if self._menus else None
            at = self._side_at()
            one = menu.options[at] if menu and menu.options and 0 <= at < len(menu.options) else None
        if one and one["do"] and not one["off"]:
            if not one["keep"]:
                self.close_side()
            one["do"]()
        return True

    def side_action(self, action):
        return False

    def ask(self, title, words, yes, do):
        """A question before something that cannot be taken back; Cancel is offered first."""
        self.open_side(title, [option(tv("common_cancel"), self.back_side, keep=True), option(yes, do)], note=words)
