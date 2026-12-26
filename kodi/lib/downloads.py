"""The account's active and failed downloads, as on the TV."""

import math

import xbmcgui

from . import sections
from .api import ApiError
from .model import size
from .page import Page
from .shell import comma, drawable, list_item, monitor, tv, tv_count

LIST, RETRY = 100, 9
REFRESH = 3
# One lost answer is nothing; after that the rows no longer show what is going on.
STALE = 2
ACTIVE = ("downloading", "checking", "waiting")
STATUS = ("waiting", "checking", "downloading", "paused", "failed")
FAILURES = {"noMatchingSource": "no_matching_source", "sourceHttp": "source_http", "sourceConnectionLost": "source_connection_lost", "sourceStalled": "source_stalled",
            "noSpace": "no_space", "quotaSpent": "quota_spent", "downloadIncomplete": "download_incomplete", "libraryNotWritable": "library_not_writable",
            "chosenLibraryGone": "chosen_library_gone", "debridTimeout": "debrid_timeout", "mediaServerUnavailable": "media_server_unavailable",
            "storageUnresponsive": "storage_unresponsive", "downloadCleanupFailed": "download_cleanup_failed", "debridTokenMissing": "debrid_token_missing",
            "debridWrongEpisode": "debrid_wrong_episode"}


def number(value):
    return value if isinstance(value, (int, float)) and not isinstance(value, bool) else 0


def shown(jobs):
    """The active rows in queue order, then the failed ones, which wait for somebody to act."""
    place = lambda one: (number(one.get("order")), str(one.get("id") or ""))
    return sorted((one for one in jobs if one.get("status") in ACTIVE), key=place) + sorted((one for one in jobs if one.get("status") == "failed"), key=place)


def percent(job):
    """How much is done, or None when nobody knows."""
    if job.get("status") == "waiting":
        done = job.get("debridProgress")
        return max(0, min(100, int(done))) if isinstance(done, (int, float)) else None
    total = number(job.get("total"))
    return max(0, min(100, int(number(job.get("received")) * 100 / total))) if total > 0 else None


def left(job):
    """The time to the end in words, or None."""
    total, speed = number(job.get("total")), number(job.get("speed"))
    if job.get("status") != "downloading" or total <= 0 or speed <= 0:
        return None
    seconds = max(0, math.ceil((total - number(job.get("received"))) / speed))
    if seconds < 60:
        return "%d s" % seconds
    minutes = math.ceil(seconds / 60)
    return "%d min" % minutes if minutes < 60 else "%d h %d min" % divmod(minutes, 60)


def status(job):
    return tv("downloads_status_%s" % (job.get("status") if job.get("status") in STATUS else "queued"))


def detail(job, library):
    if job.get("status") == "failed":
        words = tv("err_%s" % FAILURES[job["errorKey"][4:]] if str(job.get("errorKey"))[4:] in FAILURES else "tv_downloads_failed_other")
        return words % (job.get("errorVars") or {}).get("status", "") if "%s" in words else words
    if job.get("status") == "waiting":
        return tv("downloads_waiting_debrid")
    total = size(job.get("total"), comma())
    if not total:
        return ""
    words = tv("tv_downloads_progress") % (size(job.get("received"), comma()) or "0 kB", total)
    return words + " · " + library if library else words


def numbers(job):
    """The speed and the time left."""
    speed, time = size(job.get("speed"), comma()), left(job)
    return " · ".join(part for part in (speed and speed + "/s", time and tv("tv_downloads_left") % time) if part)


class DownloadsPage(sections.Railed, Page):
    SKIN = "stremio-downloads.xml"
    HERE = sections.DOWNLOADS

    def __init__(self, *args, **about):
        super().__init__(*args, **about)
        self.rows = []
        self.names = {}
        self.entering = True

    def start(self):
        self.fresh()
        self.draw_rail()
        self.setProperty("heading", tv("nav_downloads"))
        self.setProperty("state", "loading")
        self.setFocusId(self.HERE)
        self.work(self._names)
        self.work(self._watch)

    def _names(self, turn):
        """The libraries' names are only a detail of a row, so the queue never waits for them."""
        try:
            found = self.client.libraries()
        except ApiError as error:
            if error.status == 401:
                raise
            return
        if self.current(turn):
            self.names = {one.get("id"): str(one.get("name") or "") for one in found or [] if isinstance(one, dict)}

    def _watch(self, turn):
        misses, loaded = 0, False
        while self.current(turn):
            try:
                answer = self.client.downloads()
                if not self.current(turn):
                    return
                jobs = answer.get("jobs") if isinstance(answer, dict) and isinstance(answer.get("jobs"), list) else []
                self._draw([one for one in jobs if isinstance(one, dict)])
                misses, loaded = 0, True
                self.setProperty("stale", "")
            except ApiError as error:
                if error.status == 401:
                    raise
                misses += 1
                if loaded and misses >= STALE:
                    self.setProperty("stale", tv("tv_downloads_load_error"))
                elif not loaded and misses == 1:
                    self.failed(tv("tv_downloads_load_error"))
            if monitor.waitForAbort(REFRESH):
                return

    def _draw(self, jobs):
        rows, before = shown(jobs), [one.get("id") for one in self.rows]
        count = {name: sum(1 for one in jobs if one.get("status") == name) for name in ("queued", "paused", "failed")}
        running = sum(1 for one in rows if one.get("status") in ACTIVE)
        speed = size(sum(number(one.get("speed")) for one in rows if one.get("status") == "downloading"), comma())
        self.setProperty("running", tv_count("tv_downloads_running", running) if running else "")
        self.setProperty("speed", "↓ %s/s" % speed if speed else "")
        self.setProperty("queued", tv_count("tv_downloads_in_queue", count["queued"]) if count["queued"] else "")
        self.setProperty("footer", "    ".join("%s  [B][COLOR %s]%d[/COLOR][/B]" % (tv("downloads_status_" + name), color, count[name]) for name, color in (
            ("queued", "FFF1F4F8"), ("paused", "FFF1F4F8"), ("failed", "FFF06A76" if count["failed"] else "FFF1F4F8"))) if jobs else "")
        control = self.getControl(LIST)
        if [one.get("id") for one in rows] == before and rows:
            self.rows = rows
            for at, job in enumerate(rows):
                self._write(control.getListItem(at), job)
        else:
            self._fill(control, rows, before)
        self.setProperty("state", "ready" if rows else "empty")
        self._settle(rows)

    def _fill(self, control, rows, before):
        """Other rows than a moment ago: the selection stays on its job wherever that moved."""
        at = control.getSelectedPosition() if self.rows else 0
        held = before[at] if 0 <= at < len(before) else None
        items = [list_item(str(job.get("title") or "")) for job in rows]
        for item, job in zip(items, rows):
            self._write(item, job)
        control.reset()
        control.addItems(items)
        self.rows = rows
        for item, job in zip(items, rows):
            self.session.art.put(item, "poster", (job.get("media") or {}).get("poster"))
        ids = [one.get("id") for one in rows]
        if rows:
            control.selectItem(ids.index(held) if held in ids else 0)

    def _write(self, item, job):
        item.setLabel(drawable(str(job.get("title") or "")))
        item.setLabel2(drawable(detail(job, self.names.get(job.get("libraryId")))))
        done, state = percent(job), job.get("status")
        for name, value in (("status", status(job)), ("tone", state), ("moving", "" if state == "failed" else "1"), ("numbers", numbers(job)),
                            ("percent", "%d %%" % done if done is not None else "—"), ("bar", "bar%02d.png" % max(1, round(done / 5)) if done else "")):
            item.setProperty(name, value)

    def _settle(self, rows):
        """Moves the focus only when it has to: into the first rows, and out of a list that ran empty."""
        focus = self.getFocusId()
        if rows:
            if self.entering and focus in (self.HERE, RETRY):
                monitor.waitForAbort(0.05)
                self.setFocusId(LIST)
            self.entering = False
        elif focus in (LIST, RETRY):
            self.setFocusId(self.HERE)

    def retry(self):
        self.entering = True
        self.setFocusId(self.HERE)
        self.start()

    def content(self):
        if self.rows:
            self.setFocusId(LIST)

    def clicked(self, control):
        if control == RETRY:
            self.retry()
        else:
            self.rail_click(control)

    def acted(self, action):
        self.rail_action(action)
