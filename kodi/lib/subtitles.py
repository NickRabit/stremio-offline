"""Subtitles the account's addons offer, handed to Kodi as local files."""

import os
import shutil
import tempfile
import threading
import time

import xbmc

from .api import ApiError
from .shell import PROFILE, log

FOLDER = os.path.join(PROFILE, "subtitles")
PER_LANGUAGE = 3
WAIT = 8


class Subtitles:
    """Fetches in the background while the film is being opened; `files` waits only a little."""

    def __init__(self, client, kind, title_id):
        self.client = client
        self.found = []
        self.until = time.time() + WAIT
        shutil.rmtree(FOLDER, ignore_errors=True)
        self.listing = threading.Thread(target=self._list, args=(kind, title_id), daemon=True)
        self.listing.start()

    def _list(self, kind, title_id):
        try:
            settings = self.client.json("/api/settings")
            wanted = [code(settings.get(name)) for name in ("subtitleLanguage", "secondSubtitleLanguage")]
            offers = [(code(one.get("lang")), one.get("subtitleId")) for one in self.client.subtitles(kind, title_id)]
            for language in dict.fromkeys(one for one in wanted if one):
                self.found += [offer for offer in offers if offer[0] == language and offer[1]][:PER_LANGUAGE]
        except (ApiError, AttributeError, TypeError) as error:
            log("subtitles left out: %s" % type(error).__name__)

    def again(self):
        """The film is being opened once more, so the wait starts over."""
        self.until = time.time() + WAIT

    def files(self, offset):
        """Paths of what arrived in time. `offset` is where a converted film begins."""
        self.listing.join(max(0, self.until - time.time()))
        # A folder of its own, so a late answer never lands among the subtitles of another play.
        os.makedirs(FOLDER, exist_ok=True)
        folder = tempfile.mkdtemp(dir=FOLDER)
        found = list(self.found)
        paths = [None] * len(found)

        def fetch(at, language, subtitle_id):
            try:
                data = self.client.subtitle(subtitle_id, language, offset)
                path = os.path.join(folder, "%d.%s.vtt" % (at + 1, language))
                with open(path, "wb") as file:
                    file.write(data)
                paths[at] = path
            except (ApiError, OSError):
                pass

        workers = [threading.Thread(target=fetch, args=(at,) + offer, daemon=True) for at, offer in enumerate(found)]
        for worker in workers:
            worker.start()
        for worker in workers:
            worker.join(max(0.5, self.until - time.time()))
        return [path for path in list(paths) if path]


def code(language):
    """"cze", "ces" and "cs" are one language."""
    language = str(language or "").strip().lower()
    return xbmc.convertLanguage(language, xbmc.ISO_639_1) or language if language.isalpha() else ""
