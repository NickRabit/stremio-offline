"""One signed-in visit: the client, the open windows and the film that plays over them."""

import threading

import xbmc

from .api import ApiError
from .playing import Left, Refused, play
from .shell import FOLDER, explain, log, say, text


class _Writes:
    """Serialises writes and keeps each one on the account that opened the session."""

    def __init__(self, client):
        self._lock = threading.Lock()
        self._guard = None
        auth_epoch = getattr(client, "auth_epoch", None)
        self._epoch = auth_epoch() if callable(auth_epoch) else None
        self._client = client

    def __enter__(self):
        self._lock.acquire()
        if self._epoch is not None:
            self._guard = self._client.expected_auth(self._epoch)
            try:
                self._guard.__enter__()
            except BaseException:
                self._lock.release()
                raise
        return self

    def __exit__(self, kind, error, trace):
        try:
            if self._guard is not None:
                return self._guard.__exit__(kind, error, trace)
        finally:
            self._guard = None
            self._lock.release()

    def acquire(self, *args, **kwargs):
        return self._lock.acquire(*args, **kwargs)

    def release(self):
        self._lock.release()

    def locked(self):
        return self._lock.locked()


class Session:
    def __init__(self, client, art):
        self.client = client
        self.art = art
        self.busy = threading.Lock()
        self.film = None
        self.ending = False
        self.watch_result = None
        self.worker = None
        # How many times a page came back to the screen; tells `watch` the picture was left.
        self.returns = 0
        self._asked = 0
        self._alive = None
        self.waiting = threading.Lock()
        # Held while a change goes to the server, so a page that reads next sees it.
        self.writes = _Writes(client)
        self.closing = False
        # While another account signs in on this device the server drops the session on the screen.
        self.handing = False
        self.result = "close"
        self._windows = []
        self.account = None
        self.limits = {}
        self.limit(getattr(client, "account", None))

    def limit(self, account):
        self.account = account if isinstance(account, dict) else {}
        child = bool(self.account.get("child"))
        self.limits = {"child": child, "nocatalogue": child and self.account.get("catalogue") is not True}

    def show(self, kind, xml, **about):
        """Opens a window and returns once the person has left it: None, or the section they chose in
        its rail. Only from a window callback or the main thread, never from a worker."""
        window = kind(xml, FOLDER, "Default", "1080i", session=self, **about)
        self._windows.append(window)
        try:
            window.doModal()
        finally:
            self._windows.remove(window)
        if self.closing and self._windows:
            self._windows[-1].close()
        return getattr(window, "going", None)

    def on_top(self, window):
        """True while nothing of ours lies over `window`."""
        return bool(self._windows) and self._windows[-1] is window

    def leave(self, result):
        """Closes everything; `result` says why: close, back, signout, auth, profile or server."""
        if result == "auth" and self.handing:
            return
        self.result = result
        self.closing = True
        for window in reversed(list(self._windows)):
            window.close()

    def play(self, wanted, chosen, start=0, after=None, refused=None, alive=None):
        """Plays in the background, one film at a time; a new one stops the one that plays.
        `after(ended)` runs in the worker once it is over, `refused()` when the source did not start.
        `alive()` says whether the page still wants it, asked until the picture is there."""
        if not self.opening() and self.waiting.acquire(False):
            self._asked += 1
            threading.Thread(target=self._take_over, args=(wanted, chosen, start, after, refused, alive), daemon=True).start()

    def opening(self):
        """True while a film is on its way to the screen; another one has to wait."""
        return self.busy.locked() and not self.film and not self.ending and (self._alive is None or self._alive())

    def _take_over(self, wanted, chosen, start, after, refused, alive):
        own = self._asked
        try:
            if self.film:
                xbmc.Player().stop()
            # A start nobody wants any more still waits for the server's answer.
            free = False
            while not free and not self.closing:
                free = self.busy.acquire(timeout=1)
        finally:
            self.waiting.release()
        if not free:
            return
        self.ending, self._alive = False, alive
        try:
            ended = self._play(wanted, chosen, start, alive)
        except Refused:
            ended = None
            if not self.closing:
                say(text(32030))
                if refused and own == self._asked:
                    refused()
        if after and not self.closing:
            # A film that made way for another one leads to no next episode.
            after(bool(ended) and own == self._asked)

    def _play(self, wanted, chosen, start, alive):
        """Whether the film played to its end, or None when it did not get that far. A source that did not start raises Refused."""
        try:
            return bool(play(self, wanted, chosen, start, alive))
        except Refused:
            raise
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
            self.film = self._alive = None
            self.ending = False
            self.busy.release()
