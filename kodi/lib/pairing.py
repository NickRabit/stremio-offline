"""Signing the box in with a code confirmed on the phone."""

import hashlib
import os
import threading
import time

import xbmc
import xbmcgui

from . import picture
from .api import ApiError
from .shell import BACK, PROFILE, log, monitor


class Pairing(xbmcgui.WindowXMLDialog):
    """Shows a code until the phone confirms it."""

    def __init__(self, *args, **kwargs):
        super().__init__()
        self.client = kwargs["client"]
        self.public = None
        self.done = False
        self.error = None
        self.gone = threading.Event()
        self.worker = None

    def onInit(self):
        if not self.worker:
            self.worker = threading.Thread(target=self._run, daemon=True)
            self.worker.start()

    def _run(self):
        try:
            while not self.gone.is_set() and not self._one_code():
                pass
        except ApiError as error:
            self.error = error
        except Exception as error:
            log("pairing failed: %s" % type(error).__name__, xbmc.LOGERROR)
            self.error = ApiError(0, "not-the-app")
        self.close()

    def _one_code(self):
        started = self.client.pair_start()
        code, token = started["code"], started["pollToken"]
        address = "%s/?pair=%s" % ((started.get("publicUrl") or self.client.base).rstrip("/"), code)
        image = picture.qr_png(address)
        self.setProperty("code", code[:4] + " " + code[4:])
        if image:
            path = os.path.join(PROFILE, "pair-%s.png" % hashlib.sha256(code.encode()).hexdigest()[:8])
            with open(path, "wb") as file:
                file.write(image)
            self.setProperty("qr", path)
        ends = time.time() + started["expiresIn"]
        every = started["interval"] + 0.5
        try:
            while time.time() < ends:
                if self.gone.wait(every) or monitor.abortRequested():
                    self.gone.set()
                    try:
                        self.client.pair_cancel(token)
                    except ApiError:
                        pass
                    return False
                try:
                    if (self.client.pair_poll(token) or {}).get("status") == "approved":
                        self.done = True
                        return True
                except ApiError as error:
                    if error.status == 429 or error.status == 0:
                        continue
                    if error.status in (404, 410):
                        return False
                    raise
            return False
        finally:
            if image and os.path.exists(path):
                os.remove(path)

    def onAction(self, action):
        if action.getId() in BACK:
            self.gone.set()
            self.close()
