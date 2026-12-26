"""The small player overlay; Kodi's own picture and controls stay underneath it."""

import threading
import time

import xbmc
import xbmcgui

from .shell import FOLDER, drawable, tv

NEXT_EPISODE_COUNTDOWN = 5
STILL_WATCHING_WAIT = 10 * 60
PLAY_KEYS = (12, 79, 229)

LEFT, RIGHT, SELECT, BACK, BACK_ALT = 1, 2, 7, 10, 92
# What these keys do in the picture; over it they arrive as steps between controls. The keys that
# belong to the player, such as pause, reach it without us.
ACTIONS = {
    1: "StepBack", 2: "StepForward", 3: "ChapterOrBigStepForward", 4: "ChapterOrBigStepBack",
    11: "Info", 117: "OSD",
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
            elif code in PLAY_KEYS:
                self._send("play")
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
        self.setProperty("next", drawable(title))
        self.update_countdown(seconds)
        self._present("next")

    def update_countdown(self, seconds):
        self.setProperty("countdown", tv("player_up_next_countdown") % seconds if seconds is not None else "")

    def present_still(self, title):
        self.setProperty("still.next", drawable(tv("player_up_next") + " " + title).strip())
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


def ask_next(title, still, alive):
    """The same card, or question, over a page once an episode has ended. "chosen", "timer" or
    None for no; `alive` says whether the page still waits. Call from a worker."""
    answers = []

    def said():
        answer = next((one for one in answers if one != "action"), None)
        return answer and ("chosen" if answer in ("select", "continue", "play") else "no")

    dialog = Overlay("stremio-overlay.xml", FOLDER, "Default", "1080i",
                     command=lambda kind, value=None: answers.append(value if kind == "still" else kind))
    seconds = STILL_WATCHING_WAIT if still else NEXT_EPISODE_COUNTDOWN
    if still:
        dialog.present_still(title)
    else:
        dialog.present_next(title, seconds)
    try:
        for step in range(seconds * 10):
            if not alive():
                return None
            if said():
                break
            if not still and step % 10 == 0:
                dialog.update_countdown(seconds - step // 10)
            xbmc.sleep(100)
        answer = said() or ("no" if still else "timer")
        return None if answer == "no" else answer
    finally:
        dialog.hide()
