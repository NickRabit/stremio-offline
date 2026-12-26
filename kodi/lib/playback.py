"""One play from its first second to its last report. No Kodi imports."""

import secrets

from .api import ApiError

PING_EVERY = 30
SAVE_EVERY = 10
# Kodi starts at the beginning and seeks a moment later; that beginning is not a position until
# the film has really played on from it.
SETTLE = 20
SETTLED_BY = 10
# How often a media server is told. Paused, every other tick of the playing interval.
PLAYING_EVERY = 10
PAUSED_EVERY = 20


class PlayLog:
    """Where a catalogue film or a file saves its position. The media server is not told."""

    def save(self, client, body):
        client.save_progress(body)

    def note(self, client, now, position, paused, settled):
        return None

    def open(self, client, now, paused):
        return None

    def end(self, client, position, paused):
        return None


class RemotePlay:
    """Tells a Jellyfin, Emby or Plex server about the play of its item. The position is saved under
    the title, or on the item's own state when no title is known (`own`)."""

    def __init__(self, library, item, media, resume, own=True):
        self.library, self.item, self.media, self.own = library, item, media, own
        self.resume = resume or 0
        self.play_id = secrets.token_hex(16)
        self.started = self.stopped = False
        self.sent_at = None
        self.at = self.resume
        self.was_paused = True

    def save(self, client, body):
        if not self.own:
            client.save_progress(body)
            return
        patch = {"position": body["position"], "duration": body["duration"], "mediaSourceId": self.media}
        if body.get("final") is True:
            patch["final"] = True
        client.save_remote_state(self.library, self.item, patch)

    def open(self, client, now, paused):
        """The film is about to start. One report, even when the picture never arrives."""
        self._start(client, now, self.resume, paused)

    def note(self, client, now, position, paused, settled):
        if not self.started:
            self._start(client, now, position if settled else self.resume, paused)
            return
        if not settled:
            return
        every = PAUSED_EVERY if paused else PLAYING_EVERY
        if paused != self.was_paused or self.sent_at is None or now - self.sent_at >= every:
            self._mark(client, "progress", now, position, paused)

    def end(self, client, position, paused):
        if not self.started or self.stopped:
            return
        self.stopped = True
        if position is None:
            position, paused = self.at, self.was_paused
        self._send(client, "stop", position, paused)

    def _start(self, client, now, position, paused):
        if self.started:
            return
        self.started = True
        self._mark(client, "start", now, position, paused)

    def _mark(self, client, event, now, position, paused):
        self.sent_at, self.at, self.was_paused = now, position, paused
        self._send(client, event, position, paused)

    def _send(self, client, event, position, paused):
        try:
            client.remote_playing(self.library, self.item, {
                "mediaSourceId": self.media, "position": max(0, int(round(position or 0))),
                "paused": bool(paused), "event": event, "playId": self.play_id,
            })
        except Exception:
            return


class Report:
    """Decides what to tell the server while a film plays, and tells it."""

    def __init__(self, client, playback_id, progress, start=0, offset=0, play=None):
        self.client = client
        self.id = playback_id
        self.progress = progress
        self.start = start
        self.offset = offset
        self.play = play or PlayLog()
        self.position = None
        self.duration = 0
        self.began = None
        self.pinged = 0
        self.saved_at = 0
        self.saved = None
        self.paused = False
        self.low = None
        # The sign-in is gone, or only the server's session of this play is.
        self.out = self.lost = False
        # The person stopped it before the first picture.
        self.left = False
        # Whether the page still wants it, asked until that picture.
        self.alive = None

    def moved(self, start, offset):
        """The server sends the film anew, from another place."""
        self.start, self.offset, self.began, self.low = start, offset, None, None

    def _call(self, ask, *args):
        if self.out:
            return False
        try:
            ask(*args)
            return True
        except ApiError as error:
            if error.status == 401:
                self.out = True
            elif error.status in (403, 404) and ask == self.client.ping:
                self.lost = True
            return False

    def tick(self, now, position, duration, paused):
        position += self.offset
        if self.began is None:
            self.began = self.pinged = self.saved_at = now
        self.low = position if self.low is None else min(self.low, position)
        if not self.lost and (now - self.pinged >= PING_EVERY or paused != self.paused):
            self.pinged = now
            self._call(self.client.ping, self.id, paused)
        settled = (self.position is not None or position >= self.start - 15
                   or now - self.began > SETTLE and position - self.low >= SETTLED_BY)
        jumped = self.position is not None and abs(position - self.position) > 5
        stopped = paused and not self.paused
        self.paused = paused
        if not settled:
            self._note(now, position, paused, False)
            return
        self.position, self.duration = position, duration
        if jumped or stopped or now - self.saved_at >= SAVE_EVERY:
            self.saved_at = now
            self._save(False)
        self._note(now, position, paused, True)

    def _note(self, now, position, paused, settled):
        if not self.out:
            self.play.note(self.client, now, position, paused, settled)

    def _save(self, final):
        if self.position is None or not self.duration or not self.progress:
            return
        # A paused film has nothing new to say.
        if not final and self.saved == int(self.position):
            return
        body = dict(self.progress, position=round(self.position, 1), duration=round(self.duration, 1))
        if final:
            body["final"] = True
        if self._call(self.play.save, self.client, body):
            self.saved = int(self.position)

    def finish(self):
        try:
            self._save(True)
        finally:
            try:
                if not self.out:
                    self.play.end(self.client, self.position, self.paused)
            finally:
                self._call(self.client.stop, self.id)
