"""The account's active and failed downloads, in the same order as on the TV."""

from . import sections
from .api import ApiError
from .page import Page
from .shell import explain, monitor, text, tv

LIST = 100
REFRESH = 3
ACTIVE = ("downloading", "checking", "waiting")
STATUS = {"waiting": 32163, "checking": 32164, "downloading": 32165, "paused": 32166, "failed": 32167}


def shown(jobs):
    """The running rows in queue order, then failures that need attention."""
    found = [one for one in jobs if isinstance(one, dict) and one.get("status") in ACTIVE]
    found.sort(key=lambda one: (one.get("order") if isinstance(one.get("order"), int) else 0, str(one.get("id") or "")))
    failed = [one for one in jobs if isinstance(one, dict) and one.get("status") == "failed"]
    failed.sort(key=lambda one: (one.get("order") if isinstance(one.get("order"), int) else 0, str(one.get("id") or "")))
    return found + failed


def size(value):
    if not isinstance(value, (int, float)) or value <= 0:
        return ""
    return "%.1f GB" % (value / 1e9) if value >= 1e9 else "%d MB" % (value / 1e6)


def percent(job):
    if job.get("status") == "waiting":
        value = job.get("debridProgress")
        return max(0, min(100, int(value))) if isinstance(value, (int, float)) else 0
    total, received = job.get("total"), job.get("received")
    if not isinstance(total, (int, float)) or total <= 0:
        return 0
    return max(0, min(100, int((received if isinstance(received, (int, float)) else 0) * 100 / total)))


def detail(job, library):
    status = text(STATUS.get(job.get("status"), 32162))
    if job.get("status") == "waiting":
        return status
    if job.get("status") == "failed":
        return status + (" · " + library if library else "")
    received, total = size(job.get("received")) or "0 MB", size(job.get("total"))
    if not total:
        return status + (" · " + library if library else "")
    return "%s · %d %% · %s" % (status, percent(job), text(32170) % (received, total)) + (" · " + library if library else "")


class DownloadsPage(sections.Railed, Page):
    HERE = sections.DOWNLOADS

    def start(self):
        self.draw_rail()
        self.setProperty("eyebrow", tv("nav_downloads"))
        self.setProperty("heading", text(32168))
        self.setProperty("state", "loading")
        self.work(self._watch)

    def _watch(self, turn):
        loaded = False
        while self.current(turn):
            try:
                answer = self.client.downloads() or {}
                jobs = answer.get("jobs") if isinstance(answer, dict) and isinstance(answer.get("jobs"), list) else []
                names = {one.get("id"): str(one.get("name") or "") for one in self.client.libraries()
                         if isinstance(one, dict) and one.get("id")}
                rows = shown(jobs)
                self._draw(rows, names, jobs)
                loaded = True
            except ApiError as error:
                if error.status == 401:
                    raise
                if not loaded:
                    self.setProperty("state", "failed")
                    self.setProperty("problem", text(32160))
                    self.setProperty("detail", explain(error))
                    xbmc_focus(self)
            if monitor.waitForAbort(REFRESH):
                return

    def _draw(self, rows, names, all_jobs):
        items = []
        for job in rows:
            library = names.get(job.get("libraryId")) if job.get("libraryId") else None
            item = xbmcgui_list_item(str(job.get("title") or ""), detail(job, library), offscreen=True)
            item.setProperty("status", text(STATUS.get(job.get("status"), 32162)))
            item.setProperty("face", "download")
            fraction = percent(job)
            if fraction:
                item.setProperty("bar", "bar%02d.png" % max(1, round(fraction / 5)))
                item.setProperty("percent", "%d %%" % fraction)
            items.append((item, job))
        control = self.getControl(LIST)
        at = control.getSelectedPosition()
        control.reset()
        control.addItems([one for one, _ in items])
        if items:
            control.selectItem(max(0, min(at, len(items) - 1)))
            for item, job in items:
                self.session.art.put(item, "poster", (job.get("media") or {}).get("poster"))
        counts = {name: sum(1 for one in all_jobs if one.get("status") == status)
                  for name, status in (("queued", "queued"), ("paused", "paused"), ("failed", "failed"))}
        self.setProperty("footer", "%s %d · %s %d · %s %d    %s" % (
            text(32162), counts["queued"], text(32166), counts["paused"], text(32167), counts["failed"], text(32169))
            if all_jobs else "")
        self.setProperty("summary", "%d · %s" % (len([one for one in all_jobs if one.get("status") in ACTIVE]), text(32165))
                         if any(one.get("status") == "downloading" for one in all_jobs) else "")
        self.setProperty("state", "ready" if items else "empty")
        if items:
            xbmc_focus(self)


def xbmc_focus(page):
    """Focuses the list once rows paint, or the rail when there is nothing to focus."""
    try:
        page.setFocusId(LIST if page.getControl(LIST).size() else page.HERE)
    except Exception:
        pass


def xbmcgui_list_item(label="", label2="", offscreen=False):
    import xbmcgui
    return xbmcgui.ListItem(label, label2, offscreen=offscreen)
