"""One signed-in visit: the client, the open windows and the film that plays over them."""

import threading

import xbmc

from .api import ApiError
from .playing import Left, play
from .shell import FOLDER, explain, log, say, text


class Session:
    def __init__(self, client, art):
        self.client = client
        self.art = art
        self.busy = threading.Lock()
        self.film = None
        self.closing = False
        self.result = "close"
        self._windows = []

    def show(self, kind, xml, **about):
        """Opens a window and returns once the person has left it. Only from a window callback
        or the main thread, never from a worker."""
        window = kind(xml, FOLDER, "Default", "1080i", session=self, **about)
        self._windows.append(window)
        try:
            window.doModal()
        finally:
            self._windows.remove(window)
        if self.closing and self._windows:
            self._windows[-1].close()

    def leave(self, result):
        """Closes everything; `result` says why: close, signout or auth."""
        self.result = result
        self.closing = True
        for window in reversed(list(self._windows)):
            window.close()

    def play(self, wanted, chosen=None, start=None, after=None):
        """Plays in the background, one film at a time. `after` runs in the worker once it ends."""
        if self.busy.acquire(False):
            threading.Thread(target=self._play, args=(wanted, chosen, start, after), daemon=True).start()

    def _play(self, wanted, chosen, start, after):
        try:
            play(self, wanted, chosen, start)
            if after and not self.closing:
                after()
        except Left:
            pass
        except ApiError as error:
            if error.status == 401:
                self.leave("auth")
            elif not self.closing:
                say(explain(error))
        except Exception as error:  # A fault here must not leave the page dead.
            log("playing failed: %s line %s" % (type(error).__name__, error.__traceback__.tb_lineno), xbmc.LOGERROR)
            if not self.closing:
                say(text(32033) % type(error).__name__)
        finally:
            self.film = None
            self.busy.release()
