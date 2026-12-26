"""The small player overlay; Kodi's own picture and controls stay underneath it."""

import threading
import time

import xbmc
import xbmcgui

from .shell import tv

LEFT, RIGHT, SELECT, BACK, BACK_ALT = 1, 2, 7, 10, 92
ACTIONS = {
    1: "Left", 2: "Right", 3: "Up", 4: "Down",
    5: "PageUp", 6: "PageDown", 9: "ParentDir", 11: "Info",
    12: "PlayPause", 13: "Stop", 14: "Next", 15: "Previous", 117: "ContextMenu",
}


class Overlay(xbmcgui.WindowXMLDialog):
    """Shows a skip button, the next episode card or the still-watching question."""

    def __init__(self, *args, **kwargs):
        super().__init__()
        self._command = kwargs.get("command")
        self._lock = threading.RLock()
        self._mode = ""
        self._focus = "continue"
        self._shown = False
        self._selected_at = float("-inf")

    def _send(self, kind, value=None):
        callback = self._command
        if callback:
            callback(kind, value)

    def _select(self):
        with self._lock:
            now = time.monotonic()
            if now - self._selected_at < 0.1:
                return
            self._selected_at = now
            mode, focus = self._mode, self._focus
        if mode == "still":
            self._send("still", focus)
        elif mode:
            self._send("select")

    def onClick(self, control):
        if control == 1:
            self._select()

    def onAction(self, action):
        code = action.getId()
        with self._lock:
            mode = self._mode
        if not mode:
            return
        if mode == "still":
            if code in (1, 2):
                with self._lock:
                    self._focus = "stop" if self._focus == "continue" else "continue"
                    self._selected_at = float("-inf")
                    self.setProperty("stillFocus", self._focus)
                return
            if code == SELECT:
                self._select()
            elif code in (BACK, BACK_ALT):
                self._send("back")
            return
        if code == SELECT:
            self._select()
            return
        if code in (BACK, BACK_ALT):
            self._send("back")
            return
        name = ACTIONS.get(code)
        if mode == "skip":
            self.hide()
        self._send("action", name)
        if name:
            xbmc.executebuiltin("Action(%s)" % name)

    def _present(self, mode):
        with self._lock:
            self._mode = mode
            self.setProperty("overlay.mode", mode)
            if not self._shown:
                self.show()
                self._shown = True

    def present_skip(self, label):
        self.setProperty("skip", label)
        self._present("skip")

    def present_next(self, title, seconds):
        self.setProperty("next", title)
        self.update_countdown(seconds)
        self._present("next")

    def update_countdown(self, seconds):
        self.setProperty("countdown", tv("player_up_next_countdown") % seconds if seconds is not None else "")

    def present_still(self, title):
        self.setProperty("still.next", (tv("player_up_next") + " " + title).strip())
        self._focus = "continue"
        self.setProperty("stillFocus", self._focus)
        self._present("still")

    def hide(self):
        with self._lock:
            if not self._shown:
                return
            self._shown = False
            self._mode = ""
            self.setProperty("overlay.mode", "")
            self.close()
