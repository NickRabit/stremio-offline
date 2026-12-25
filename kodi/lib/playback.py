"""One play from its first second to its last report. No Kodi imports."""

from .api import ApiError

PING_EVERY = 30
SAVE_EVERY = 10
# Kodi starts at the beginning and seeks a moment later; that beginning is not a position.
SETTLE = 20


class Report:
    """Decides what to tell the server while a film plays, and tells it."""

    def __init__(self, client, playback_id, progress, start=0, offset=0):
        self.client = client
        self.id = playback_id
        self.progress = progress
        self.start = start
        self.offset = offset
        self.position = None
        self.duration = 0
        self.began = None
        self.pinged = 0
        self.saved_at = 0
        self.saved = None
        self.paused = False
        self.lost = False

    def _call(self, ask, *args):
        try:
            ask(*args)
            return True
        except ApiError as error:
            if error.status in (401, 403, 404):
                self.lost = True
            return False

    def tick(self, now, position, duration, paused):
        position += self.offset
        if self.began is None:
            self.began = self.pinged = self.saved_at = now
        if now - self.pinged >= PING_EVERY or paused != self.paused:
            self.pinged = now
            self._call(self.client.ping, self.id, paused)
        settled = self.position is not None or position >= self.start - 15 or now - self.began > SETTLE
        jumped = self.position is not None and abs(position - self.position) > 5
        stopped = paused and not self.paused
        self.paused = paused
        if not settled:
            return
        self.position, self.duration = position, duration
        if jumped or stopped or now - self.saved_at >= SAVE_EVERY:
            self.saved_at = now
            self._save(False)

    def _save(self, final):
        if self.position is None or not self.duration or not self.progress:
            return
        # A paused film has nothing new to say.
        if not final and self.saved == int(self.position):
            return
        body = dict(self.progress, position=round(self.position, 1), duration=round(self.duration, 1))
        if final:
            body["final"] = True
        if self._call(self.client.save_progress, body):
            self.saved = int(self.position)

    def finish(self):
        try:
            self._save(True)
        finally:
            self._call(self.client.stop, self.id)
