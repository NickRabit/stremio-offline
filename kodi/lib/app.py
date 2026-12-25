"""The screens and what happens on them. The only part that knows Kodi."""

import hashlib
import json
import os
import platform
import shutil
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor

import xbmc
import xbmcaddon
import xbmcgui
import xbmcvfs

from . import model, picture
from .api import ApiError, Client, normalize_address
from .playback import Report

ADDON = xbmcaddon.Addon()
FOLDER = xbmcvfs.translatePath(ADDON.getAddonInfo("path"))
PROFILE = xbmcvfs.translatePath(ADDON.getAddonInfo("profile"))
ART = os.path.join(PROFILE, "art")
ART_LIMIT = 200 * 1024 * 1024
START_WAIT = 60
BACK = (10, 92)
MENU = 117
FIRST_LIST = 100
RETRY = 9
ROW_NAMES = {"resume": 32013, "favorites": 32014, "tonight": 32015, "because": 32016, "episodes": 32017, "completed": 32018, "recent": 32019}

monitor = xbmc.Monitor()
facts = {}


def text(number):
    return ADDON.getLocalizedString(number)


def log(words, level=xbmc.LOGINFO):
    """Never a title, an address, a cookie or a token."""
    xbmc.log("[script.stremio.offline] " + words, level)


def say(words):
    xbmcgui.Dialog().ok("Stremio Offline", words)


def explain(error):
    if error.status == 0:
        return text(32005) if error.key in ("not-the-app", "redirect", "https") else text(32002)
    if error.status == 401:
        return text(32031)
    if error.status in (403, 404):
        return text(32032)
    return text(32033) % error.status


def rpc(method, **params):
    answer = json.loads(xbmc.executeJSONRPC(json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params})))
    return answer.get("result") or {}


def audio_settings():
    found = rpc("Settings.GetSettings", level="expert").get("settings", [])
    return {item["id"].split(".", 1)[1]: item.get("value") for item in found if item["id"].startswith("audiooutput.")}


class Artwork:
    """Pictures fetched with the account's cookie and handed to Kodi as local files."""

    def __init__(self, client):
        self.client = client
        self.pool = ThreadPoolExecutor(6)
        self.count = 0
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
            self.pool.submit(self._put, item, kind, address)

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
        self.pool.shutdown(wait=False, cancel_futures=True)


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


class Home(xbmcgui.WindowXML):
    def __init__(self, *args, **kwargs):
        super().__init__()
        self.client = kwargs["client"]
        self.art = Artwork(self.client)
        self.result = "close"
        self.shown = []
        self.items = []
        self.round = 0
        self.busy = threading.Lock()
        self.film = None
        self.closing = False
        self.began = False

    # Filling the page.

    def onInit(self):
        # Kodi calls this again on every return from the film.
        if not self.began:
            self.began = True
            self.load()

    def load(self):
        self.round += 1
        for index in range(len(self.shown)):
            self.getControl(FIRST_LIST + index).reset()
            self.clearProperty("row%d" % index)
        self.shown, self.items = [], []
        self.setProperty("state", "loading")
        threading.Thread(target=self._load, args=(self.round,), daemon=True).start()

    def _load(self, turn):
        began = time.time()
        try:
            first = self.client.home()
            names = {row: text(number) for row, number in ROW_NAMES.items()}
            order = [entry["id"] for entry in first.get("order") or [] if entry["id"] != "confirm"]
            ready = {row["id"]: row for row in model.rows(first, names)}
            have = first.get("rows") or {}
            facts["first answer"] = "%d ms" % ((time.time() - began) * 1000)

            def later(row):
                try:
                    return model.rows(self.client.home([row]), names)
                except ApiError as error:
                    if error.status == 401:
                        raise
                    return []

            with ThreadPoolExecutor(3) as pool:
                waiting = {row: pool.submit(later, row) for row in order if row not in have}
                for row in order:
                    found = [ready[row]] if row in ready else [one for one in waiting[row].result() if one["id"] == row] if row in waiting else []
                    if turn != self.round or self.closing:
                        for one in waiting.values():
                            one.cancel()
                        return
                    if found and len(self.shown) < model.MAX_ROWS:
                        self._append(found[0])
            facts["all rows"] = "%d rows, %d ms" % (len(self.shown), (time.time() - began) * 1000)
            if not self.shown:
                self._fail(text(32011))
        except ApiError as error:
            if turn != self.round or self.closing:
                return
            if error.status == 401:
                self.leave("auth")
            elif not self.shown:
                self._fail("%s. %s" % (text(32012), explain(error)))
        except Exception as error:
            log("Home failed: %s line %s" % (type(error).__name__, error.__traceback__.tb_lineno), xbmc.LOGERROR)
            if turn == self.round and not self.closing and not self.shown:
                self._fail(text(32012))

    def _fail(self, words):
        self.setProperty("problem", words)
        self.setProperty("state", "failed")
        xbmc.sleep(50)
        self.setFocusId(RETRY)

    def _append(self, row):
        index = len(self.shown)
        self.shown.append(row)
        self.items.append([])
        self.setProperty("row%d.wide" % index, "1" if row["wide"] else "")
        self.setProperty("row%d" % index, row["title"] or " ")
        self._fill(index, row)
        if index == 0:
            self.setProperty("state", "ready")
            xbmc.sleep(50)
            self.setFocusId(FIRST_LIST)

    def _fill(self, index, row):
        items = []
        for card in row["cards"]:
            item = xbmcgui.ListItem(card["name"], card["under"], offscreen=True)
            item.setProperty("row", row["title"])
            if card["percent"]:
                item.setProperty("bar", "bar%02d.png" % max(1, round(card["percent"] / 5)))
            items.append(item)
        control = self.getControl(FIRST_LIST + index)
        control.reset()
        control.addItems(items)
        self.items[index] = items
        for item, card in zip(items, row["cards"]):
            self.art.put(item, "card", card["wide"] if row["wide"] else card["poster"])

    def _refresh_resume(self):
        index = next((at for at, row in enumerate(self.shown) if row["id"] == "resume"), None)
        if index is None:
            return
        try:
            fresh = model.rows(self.client.home(["resume"]), {"resume": text(32013)})
        except ApiError:
            return
        row = next((one for one in fresh if one["id"] == "resume"), None)
        if row and not self.closing and index < len(self.shown) and self.shown[index]["id"] == "resume":
            self.shown[index] = row
            self._fill(index, row)

    # The remote.

    def onAction(self, action):
        if action.getId() in BACK or action.getId() == MENU:
            self.menu()

    def menu(self):
        playing = self.film is not None and xbmc.Player().isPlayingVideo()
        choices = [("film", 32024)] if playing else []
        choices += [("close", 32020), ("refresh", 32021), ("facts", 32022), ("signout", 32023)]
        at = xbmcgui.Dialog().select("Stremio Offline", [text(number) for _, number in choices])
        chosen = choices[at][0] if at >= 0 else None
        if chosen == "film":
            xbmc.executebuiltin("ActivateWindow(fullscreenvideo)")
        elif chosen in ("close", "signout"):
            self.leave(chosen)
        elif chosen == "refresh":
            self.load()
        elif chosen == "facts":
            xbmcgui.Dialog().textviewer(text(32022), diagnostics(self.art.count))

    def leave(self, result):
        self.result = result
        self.closing = True
        self.close()

    def onClick(self, control):
        if control == RETRY:
            return self.load()
        index = control - FIRST_LIST
        if not 0 <= index < len(self.shown):
            return
        at = self.getControl(control).getSelectedPosition()
        if not 0 <= at < len(self.shown[index]["cards"]):
            return
        card = self.shown[index]["cards"][at]
        if not card["target"]:
            return say(text(32025))
        if self.busy.acquire(False):
            threading.Thread(target=self._open, args=(card,), daemon=True).start()

    # Playing.

    def _open(self, card):
        try:
            play(self, card)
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


class Left(Exception):
    """Home was closed while a title was being opened."""


def stay(home):
    if home.closing or monitor.abortRequested():
        raise Left()


def choose_source(home, target):
    client = home.client
    wait = xbmcgui.DialogProgressBG()
    wait.create("Stremio Offline", text(32034))
    try:
        found = [one for one in map(model.source, client.sources(target[1], target[2])) if one]
    finally:
        wait.close()
    stay(home)
    if not found:
        say(text(32026))
        return None
    lines = [xbmcgui.ListItem(one["label"], one["detail"], offscreen=True) for one in found]
    at = xbmcgui.Dialog().select(text(32027), lines, useDetails=True)
    return found[at] if at >= 0 else None


def play(home, card):
    client, target = home.client, card["target"]
    if target[0] == "file":
        raw = client.library_source(target[1])
        chosen = {"id": raw["sourceId"], "stableKey": raw.get("stableKey"), "addonKey": None}
    else:
        chosen = choose_source(home, target)
        if not chosen:
            return
    start = 0
    known = client.progress(card["progressKey"]) or {}
    stay(home)
    position, duration = known.get("position") or card["position"], known.get("duration") or card["duration"]
    if position > 30 and duration and position / duration < 0.94:
        at = xbmcgui.Dialog().contextmenu([text(32028) % model.seconds(position), text(32029)])
        if at < 0:
            return
        start = position if at == 0 else 0
    stay(home)

    wait = xbmcgui.DialogProgressBG()
    wait.create("Stremio Offline", text(32035))
    settings = audio_settings()
    try:
        opened = client.play(chosen["id"], model.capabilities(settings), start)
    except ApiError as error:
        if error.status in (0, 401):
            raise
        opened = None
    finally:
        wait.close()
    if not opened:
        stay(home)
        return say(text(32030))
    direct = opened.get("mode") == "direct"
    progress = {"key": card["progressKey"], "title": card["name"]}
    if target[0] == "title":
        progress.update({"type": target[1], "id": target[2]})
    else:
        progress["path"] = target[1]
    if card["series"]:
        progress["series"] = card["series"]
    for name in ("addonKey", "stableKey"):
        if chosen.get(name):
            progress[name] = chosen[name]
    report = Report(client, opened["id"], progress, start, 0 if direct else opened.get("offset") or 0)
    started = False
    try:
        stay(home)
        address = client.url(opened["url"])
        if not address:
            raise ApiError(0, "foreign")
        item = xbmcgui.ListItem(card["name"], offscreen=True)
        item.setProperty("IsPlayable", "true")
        tag = item.getVideoInfoTag()
        tag.setTitle(" ".join(part for part in (card["name"], card["under"]) if part))
        if direct and start:
            item.setProperty("StartOffset", str(start))
        player = xbmc.Player()
        asked = time.time()
        player.play(address, item)
        started = watch(home, player, address, report, asked, opened, settings)
    finally:
        report.finish()
    if home.closing:
        return
    if not started:
        say(text(32030))
    home._refresh_resume()


def watch(home, player, address, report, asked, opened, settings):
    """Follows the film until it ends. False when it never began."""
    began = None
    told = False
    while not monitor.abortRequested():
        if home.closing and began is None:
            player.stop()
            return True
        try:
            ours = player.isPlayingVideo() and player.getPlayingFile() == address
            position, duration = (player.getTime(), player.getTotalTime()) if ours else (0, 0)
        except RuntimeError:
            ours = False
        now = time.time()
        # A film still being converted has no length yet.
        if ours and (duration > 0 or position > 0):
            if began is None:
                began = now
                home.film = address
                facts["start of the film"] = "%d ms" % ((now - asked) * 1000)
            if not told and now - began > 5:
                told = True
                note_film(opened, settings)
            full = duration if opened.get("mode") == "direct" else opened.get("duration") or 0
            report.tick(now, position, full, xbmc.getCondVisibility("Player.Paused"))
        elif began is not None:
            return True
        elif now - asked > START_WAIT or (now - asked > 5 and not player.isPlaying() and not xbmc.getCondVisibility("Window.IsActive(busydialog) | Window.IsActive(busydialognocancel)")):
            player.stop()
            return False
        monitor.waitForAbort(0.5)
    return began is not None


def note_film(opened, settings):
    label = xbmc.getInfoLabel
    facts["film"] = ", ".join(part for part in (
        opened.get("mode"), label("VideoPlayer.VideoCodec"), label("VideoPlayer.VideoResolution"), label("VideoPlayer.HdrType") or "SDR",
        label("Player.Process(videodecoder)"), "hardware" if xbmc.getCondVisibility("Player.Process(videohwdecoder)") else "software",
        label("Player.Process(videofps)") + " fps", label("VideoPlayer.AudioCodec"), label("VideoPlayer.AudioChannels") + " ch", label("Player.Process(audiodecoder)")) if part)


def memory():
    try:
        with open("/proc/self/status", encoding="utf-8") as file:
            return next("%d MB" % (int(line.split()[1]) // 1024) for line in file if line.startswith("VmRSS"))
    except (OSError, StopIteration):
        return "?"


def diagnostics(pictures):
    settings = audio_settings()
    lines = [
        ("add-on", ADDON.getAddonInfo("version")), ("Kodi", xbmc.getInfoLabel("System.BuildVersion")),
        ("Python", sys.version.split()[0]), ("system", "%s %s" % (platform.system(), platform.machine())),
        ("screen", xbmc.getInfoLabel("System.ScreenResolution")), ("frames per second", xbmc.getInfoLabel("System.FPS")),
        ("memory", memory()), ("pictures", pictures),
        ("passthrough", ", ".join(model.capabilities(settings)["audioPassthrough"]) or "off"),
    ]
    return "\n".join("%s: %s" % line for line in lines + sorted(facts.items()))


def connect():
    """A client that reaches the server, or None when the person gave up."""
    address = normalize_address(ADDON.getSetting("server"))
    while not monitor.abortRequested():
        if not address:
            typed = xbmcgui.Dialog().input(text(32001), ADDON.getSetting("server"))
            if not typed:
                return None
            address = normalize_address(typed)
            if not address:
                say(text(32005))
                continue
        client = Client(address, os.path.join(PROFILE, "session.json"), "Kodi (%s)" % (xbmc.getInfoLabel("System.FriendlyName") or "TV"))
        try:
            client.status()
            ADDON.setSetting("server", address)
            return client
        except ApiError as error:
            secure = client.secure_base() if error.key == "https" else None
            if secure:
                address = secure
                continue
            again = xbmcgui.Dialog().yesnocustom("Stremio Offline", explain(error), text(32020), text(32004), text(32003))
            if again in (-1, 2):
                return None
            if again == 0:
                ADDON.setSetting("server", address)
                address = None
    return None


def sign_in(client):
    """True once an account is signed in."""
    try:
        if (client.me() or {}).get("setup"):
            say(text(32006))
            return False
        return True
    except ApiError as error:
        if error.status != 401:
            say(explain(error))
            return False
    client.forget()
    window = Pairing("stremio-pair.xml", FOLDER, "Default", "1080i", client=client)
    window.doModal()
    if window.error:
        say(explain(window.error))
    return window.done


def main():
    os.makedirs(PROFILE, exist_ok=True)
    client = connect()
    while client and not monitor.abortRequested() and sign_in(client):
        home = Home("stremio-home.xml", FOLDER, "Default", "1080i", client=client)
        home.doModal()
        home.closing = True
        if home.film:
            player = xbmc.Player()
            if player.isPlayingVideo():
                player.stop()
        # The last position is still on its way to the server.
        if home.busy.acquire(timeout=15):
            home.busy.release()
        home.art.close()
        if home.result == "close":
            return
        if home.result == "signout":
            try:
                client.sign_out()
            except ApiError:
                pass
            client.forget()
            shutil.rmtree(ART, ignore_errors=True)
            return
