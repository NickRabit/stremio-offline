"""Pictures fetched with the account's cookie and handed to Kodi as local files."""

import hashlib
import os
import threading
from concurrent.futures import ThreadPoolExecutor

from . import compat
from .api import ApiError
from .shell import ART

ART_LIMIT = 200 * 1024 * 1024


class Artwork:
    def __init__(self, client):
        self.client = client
        self.pool = ThreadPoolExecutor(6)
        self.count = 0
        self._pending = set()
        self._pending_lock = threading.Lock()
        os.makedirs(ART, exist_ok=True)
        self._trim()

    def _trim(self):
        files = []
        for entry in os.scandir(ART):
            if entry.name.endswith(".part"):
                os.remove(entry.path)
            else:
                files.append((entry.stat().st_mtime, entry.stat().st_size, entry.path))
        total = sum(one[1] for one in files)
        for _, size, path in sorted(files):
            if total <= ART_LIMIT:
                break
            os.remove(path)
            total -= size

    def put(self, item, kind, address):
        # With secure mode off the server names outside addresses; those are left out.
        if address and self.client.url(address):
            future = self.pool.submit(self._put, item, kind, address)
            with self._pending_lock:
                self._pending.add(future)
            future.add_done_callback(self._forget)

    def _forget(self, future):
        with self._pending_lock:
            self._pending.discard(future)

    def _put(self, item, kind, address):
        path = os.path.join(ART, hashlib.sha256((self.client.base + address).encode("utf-8")).hexdigest()[:32])
        try:
            if os.path.exists(path):
                os.utime(path)
            else:
                data = self.client.raw(address)
                part = "%s.%d.part" % (path, threading.get_ident())
                with open(part, "wb") as file:
                    file.write(data)
                os.replace(part, path)
            item.setArt({kind: path})
            self.count += 1
        except (ApiError, OSError):
            pass

    def close(self):
        with self._pending_lock:
            pending = list(self._pending)
        compat.shutdown(self.pool, pending, wait=False)
