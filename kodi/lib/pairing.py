"""Signing the box in with a code on the phone or a name and password."""

import hashlib
import math
import os
import threading
import time

import xbmc
import xbmcgui

from . import picture
from .api import ApiError
from .shell import BACK, PROFILE, log, monitor, text, tv

SIGN_IN = 20


def _seconds(error):
    if error.data.get("seconds") is not None:
        return error.data["seconds"]
    return error.retry_after if error.retry_after is not None else 0


def _refusal(error):
    """The TV's words for a refused sign-in."""
    if error.status == 0:
        return (tv("tv_err_incompatible") if error.key in ("not-the-app", "redirect", "https")
                else tv("tv_err_unreachable"))
    if error.status == 401:
        if error.key == "err.badCode":
            return tv("err_bad_code")
        if error.key == "err.challengeExpired":
            return tv("err_challenge_expired")
        if error.key == "err.secondFactorRequired":
            return tv("tv_err_second_factor")
        if error.key == "err.badCredentials":
            return tv("tv_err_bad_credentials")
        return tv("tv_err_generic")
    if error.status == 429:
        if error.key == "err.signInBanned":
            return tv("err_sign_in_banned") % _seconds(error)
        if error.key == "err.signInBannedPermanent":
            return tv("err_sign_in_banned_permanent")
        return tv("tv_err_too_many") % _seconds(error)
    if error.status == 409 and error.key == "err.tooManyAccounts":
        return text(32182)
    if error.status == 403 and error.key == "err.restricted":
        return tv("err_restricted")
    if error.key == "err.signInUnavailable":
        return tv("err_sign_in_unavailable")
    if error.key == "err.noAccount":
        return tv("tv_err_needs_setup")
    return tv("tv_err_generic")


class Pairing(xbmcgui.WindowXMLDialog):
    """Shows a phone code while a name and password are another way in."""

    def __init__(self, *args, **kwargs):
        super().__init__()
        self.client = kwargs["client"]
        self.add = bool(kwargs.get("add"))
        self.public = None
        self.done = False
        self.error = None
        self.gone = threading.Event()
        self.worker = None
        self._lock = threading.RLock()
        self._auth = threading.Lock()
        self._closed = False
        self._winner = None
        self._token = None
        self._challenge = None
        self._busy = False
        self._name = ""
        self._code_client = self._stage()
        self._login_client = self._stage()

    def _stage(self):
        staged = getattr(self.client, "staged_sign_in", None)
        return (staged() if callable(staged) else None) or self.client

    def onInit(self):
        if self.worker:
            return
        self.setFocusId(SIGN_IN)
        self.setProperty("title", tv("auth_add_account") if self.add else tv("tv_connect_title"))
        self.setProperty("server", str(getattr(self.client, "base", "") or ""))
        for name in ("error", "status", "hint"):
            self.clearProperty(name)
        self.worker = threading.Thread(target=self._run, daemon=True)
        self.worker.start()

    def _alive(self):
        with self._lock:
            return not self._closed and not self._winner

    def onAction(self, action):
        if action.getId() not in BACK:
            return
        with self._lock:
            if self._winner or self._closed:
                return
            self._closed = True
            self._busy = False
            self._challenge = None
        self.gone.set()
        self.close()

    def onClick(self, control):
        if control != SIGN_IN:
            return
        with self._lock:
            if self._closed or self._winner or self._busy:
                return
            challenge = self._challenge
        if challenge:
            self._ask_code(challenge)
        else:
            self._ask_credentials()

    def _ask_credentials(self):
        name = xbmcgui.Dialog().input(tv("auth_username"), self._name or "")
        if not name or not name.strip():
            return
        with self._lock:
            if self._closed or self._winner:
                return
            self._name = name
        password = xbmcgui.Dialog().input(tv("auth_password"), option=xbmcgui.ALPHANUM_HIDE_INPUT)
        if not password:
            return
        password = str(password)
        with self._lock:
            if self._closed or self._winner or self._busy:
                return
            self._busy = True
            self._challenge = None
        self.clearProperty("error")
        self.clearProperty("hint")
        self.setProperty("status", tv("common_loading"))
        threading.Thread(target=self._login, args=(name, password), daemon=True).start()
        password = None

    def _ask_code(self, challenge):
        # Kodi's keyboard covers the page, so what the page says has to be in its heading.
        wrong = self.getProperty("error")
        code = xbmcgui.Dialog().input("%s \u00b7 %s" % (tv("auth_code_title"), wrong) if wrong else tv("tv_code_or_recovery_hint"))
        if not code or not code.strip():
            with self._lock:
                if self._closed or self._winner:
                    return
                self._challenge = None
                self._busy = False
            self.clearProperty("hint")
            self.clearProperty("error")
            self.clearProperty("status")
            return
        code = str(code)
        with self._lock:
            if self._closed or self._winner or self._busy or self._challenge != challenge:
                return
            self._busy = True
        self.clearProperty("error")
        self.setProperty("status", tv("common_loading"))
        threading.Thread(target=self._login_code, args=(challenge, code), daemon=True).start()
        code = None

    def _login(self, name, password):
        client = self._login_client
        won = False
        try:
            with self._auth:
                if not self._alive():
                    return
                try:
                    answer = client.login(name, password)
                except ApiError as error:
                    password = None
                    challenge = error.challenge
                    if (error.status == 401 and error.key == "err.secondFactorRequired"
                            and isinstance(challenge, str) and challenge.strip()):
                        self._challenge_received(challenge)
                    else:
                        self._login_failed(error)
                    return
                password = None
                won = self._after_login(client, answer)
        except Exception as error:
            password = None
            log("sign-in failed: %s" % type(error).__name__, xbmc.LOGERROR)
            self._crash()
        if won:
            self.close()

    def _login_code(self, challenge, code):
        client = self._login_client
        won = False
        wake = False
        try:
            with self._auth:
                if not self._alive():
                    return
                try:
                    answer = client.login_code(challenge, code)
                except ApiError as error:
                    code = None
                    if error.status == 401 and error.key == "err.badCode":
                        wake = self._code_wrong(challenge)
                    elif error.status == 401 and error.key == "err.challengeExpired":
                        self._challenge_expired(error)
                    else:
                        self._login_failed(error)
                else:
                    code = None
                    won = self._after_login(client, answer)
            if wake:
                self._wake()
        except Exception as error:
            code = None
            log("sign-in code failed: %s" % type(error).__name__, xbmc.LOGERROR)
            self._crash()
        if won:
            self.close()

    def _after_login(self, client, answer):
        if not self._alive():
            self._discard(client)
            return False
        said = answer if isinstance(answer, dict) else {}
        if said.get("mustChangePassword"):
            self._reject_login(client, tv("tv_err_must_change_password"))
            return False
        if said.get("twoFactorSetupRequired"):
            self._reject_login(client, tv("tv_err_two_factor_setup"))
            return False
        try:
            me = client.me()
        except ApiError as error:
            if error.status == 401:
                self._reject_login(client, tv("tv_err_session_expired"))
            else:
                self._discard(client)
                self._login_failed(error)
            return False
        except Exception as error:
            log("sign-in check failed: %s" % type(error).__name__, xbmc.LOGERROR)
            self._discard(client)
            self._login_failed(None)
            return False
        if not self._alive():
            self._discard(client)
            return False
        me = me if isinstance(me, dict) else {}
        if me.get("setup"):
            self._reject_login(client, tv("tv_err_needs_setup"))
            return False
        if me.get("twoFactorSetupRequired"):
            self._reject_login(client, tv("tv_err_two_factor_setup"))
            return False
        if not me.get("username"):
            self._reject_login(client, tv("tv_err_session_expired"))
            return False
        if self._finish("sign-in", client):
            return True
        self._discard(client)
        return False

    def _challenge_received(self, challenge):
        with self._lock:
            if self._closed or self._winner:
                return
            self._busy = False
            self._challenge = challenge
        self.clearProperty("status")
        self.clearProperty("error")
        self.setProperty("hint", tv("tv_code_or_recovery_hint"))
        self._wake()

    def _code_wrong(self, challenge):
        with self._lock:
            if self._closed or self._winner or self._challenge != challenge:
                return False
            self._busy = False
        self.clearProperty("status")
        self.setProperty("error", tv("err_bad_code"))
        return True

    def _challenge_expired(self, error):
        with self._lock:
            if self._closed or self._winner:
                return
            self._busy = False
            self._challenge = None
        self.clearProperty("status")
        self.clearProperty("hint")
        self.setProperty("error", _refusal(error))
        self.setFocusId(SIGN_IN)

    def _reject_login(self, client, words):
        self._discard(client)
        with self._lock:
            if self._closed or self._winner:
                return
            self._busy = False
            self._challenge = None
        self.clearProperty("status")
        self.clearProperty("hint")
        self.setProperty("error", words)
        self.setFocusId(SIGN_IN)

    def _login_failed(self, error):
        with self._lock:
            if self._closed or self._winner:
                return
            self._busy = False
            challenge = self._challenge
        self.clearProperty("status")
        if not challenge:
            self.clearProperty("hint")
        self.setProperty("error", _refusal(error) if isinstance(error, ApiError) else tv("tv_err_generic"))

    def _crash(self):
        with self._lock:
            if self._closed or self._winner:
                return
            self._busy = False
        self.clearProperty("status")
        self.setProperty("error", tv("tv_err_generic"))

    def _discard(self, client):
        if client is self.client:
            return
        logout = getattr(client, "sign_out", None)
        if callable(logout):
            try:
                logout()
            except Exception:
                pass
        forget = getattr(client, "forget_session", None)
        if callable(forget):
            try:
                forget()
            except Exception:
                pass

    def _finish(self, source, client):
        with self._lock:
            if self._closed or self._winner:
                return False
            self._winner = source
            self._busy = False
            self._challenge = None
            token = self._token
            self._token = None
            self.gone.set()
        if client is not self.client:
            adopt = getattr(self.client, "adopt", None)
            if callable(adopt):
                try:
                    adopt(client)
                except OSError:
                    with self._lock:
                        self._winner = None
                        self._token = None
                        self._busy = False
                        self._closed = True
                        self.done = False
                        self.error = ApiError(0, "storage", text(32183))
                    self.gone.set()
                    self._discard(client)
                    self.close()
                    return False
        if source == "sign-in" and token:
            self._cancel_code(token)
        with self._lock:
            self.done = True
            self.error = None
        return True

    def _cancel_code(self, token):
        if not token:
            return
        try:
            self._code_client.pair_cancel(token)
        except Exception:
            pass

    def _show_expires(self, ends):
        if not self._alive():
            return
        remaining = max(0, int(math.ceil(ends - time.time())))
        self.setProperty("expires", tv("pair_expires") % remaining)

    def _wake(self):
        if not self._alive():
            return
        self.setFocusId(SIGN_IN)
        xbmc.sleep(50)
        if self._alive():
            xbmc.executebuiltin("Action(Select)")

    def _run(self):
        try:
            while not self.done and not self.gone.is_set() and not self._closed and not monitor.abortRequested():
                if self._one_code():
                    break
            if self.done and self._winner == "code":
                self.close()
        except ApiError as error:
            with self._lock:
                if self._closed or self._winner:
                    return
                self._token = None
            self.gone.set()
            self.clearProperty("code")
            self.clearProperty("qr")
            self.clearProperty("expires")
            self.clearProperty("status")
            self.clearProperty("hint")
            self.setProperty("error", _refusal(error))
        except Exception as error:
            log("pairing failed: %s" % type(error).__name__, xbmc.LOGERROR)
            with self._lock:
                if self._closed or self._winner:
                    return
                self._closed = True
                self.error = ApiError(0, "not-the-app")
            self.gone.set()
            self.close()

    def _one_code(self):
        started = self._code_client.pair_start()
        if not isinstance(started, dict):
            raise ApiError(0, "not-the-app", "The pairing answer is not from Stremio Offline.")
        code = str(started.get("code") or "")
        token = started.get("pollToken")
        if len(code) != 8 or not token:
            raise ApiError(0, "not-the-app", "The pairing answer is not from Stremio Offline.")
        with self._lock:
            self._token = token
            stop = self._closed or bool(self._winner)
            if stop:
                self._token = None
        if stop:
            self._cancel_code(token)
            return False
        address = "%s/?pair=%s" % ((started.get("publicUrl") or self.client.base).rstrip("/"), code)
        image = picture.qr_png(address)
        path = None
        self.setProperty("code", code[:4] + " " + code[4:])
        if image:
            path = os.path.join(PROFILE, "pair-%s.png" % hashlib.sha256(code.encode()).hexdigest()[:8])
            with open(path, "wb") as file:
                file.write(image)
            self.setProperty("qr", path)
        ends = time.time() + max(0, int(started.get("expiresIn") or 0))
        every = max(0.05, float(started.get("interval") or 0) + 0.5)
        self._show_expires(ends)
        cancelled = False
        try:
            while time.time() < ends:
                if self.gone.wait(every) or monitor.abortRequested():
                    cancelled = True
                    return False
                if not self._alive():
                    return False
                self._show_expires(ends)
                answer = None
                with self._auth:
                    if not self._alive():
                        return False
                    try:
                        answer = self._code_client.pair_poll(token)
                    except ApiError as error:
                        if error.status == 429 or error.status == 0:
                            answer = None
                        elif error.status in (404, 410):
                            return False
                        else:
                            raise
                if not self._alive():
                    return False
                if (answer or {}).get("status") == "approved":
                    return self._finish("code", self._code_client)
            return False
        finally:
            with self._lock:
                mine = self._token == token
                if mine:
                    self._token = None
                cancel = mine and (cancelled or self._closed or bool(self._winner))
            if cancel:
                self._cancel_code(token)
            if image and path and os.path.exists(path):
                os.remove(path)
