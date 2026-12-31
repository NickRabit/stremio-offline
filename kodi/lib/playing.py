"""Choosing a source and following one film from its start to its end."""

import threading
import time

import xbmc
import xbmcgui

from . import model
from .api import ApiError
from .overlay import NEXT_EPISODE_COUNTDOWN, STILL_WATCHING_WAIT, Overlay
from .playback import RemotePlay, Report
from .segments import (OUTRO, active_segment, fit_segments, intro_query, playback_settings,
                       should_ask_still_watching, up_next_point, UpNextTrigger)
from .shell import FOLDER, audio_settings, facts, list_item, monitor, text, tv
from .subtitles import Subtitles

START_WAIT = 60
STALL_WAIT = 15
SKIP_WORDS = {"intro": "player_skip_intro", "recap": "player_skip_recap", "outro": "player_skip_outro"}


class Film(xbmc.Player):
    """Knows whether a film came to its own end or was stopped."""

    def __init__(self):
        super().__init__()
        self.ended = self.failed = self.halted = False
        # Somebody paused, so they are watching.
        self.touched = False

    def onPlayBackEnded(self):
        self.ended = True

    def onPlayBackError(self):
        self.failed = True

    def onPlayBackStopped(self):
        self.halted = True

    def onPlayBackPaused(self):
        self.touched = True


class Refused(Exception):
    """The source did not start; the person may choose another one."""


class Left(Exception):
    """The person left while a title was being opened."""


class PlaybackInfo:
    """Settings and segments read after the picture starts."""

    def __init__(self, next_title="", next_source=None):
        self.lock = threading.Lock()
        self.settings = playback_settings({})
        self.segments = None
        self.next_title = next_title
        self.next_source = next_source if isinstance(next_source, str) and next_source else None

    def read(self, client, key):
        try:
            settings = playback_settings(client.settings())
        except ApiError as error:
            if error.status == 401:
                raise
            settings = playback_settings({})
        with self.lock:
            self.settings = settings
        if self.next_source and not self.next_title:
            try:
                following = client.library_next(self.next_source)
            except ApiError as error:
                if error.status == 401:
                    raise
                following = None
            if isinstance(following, dict) and isinstance(following.get("path"), str) and following["path"]:
                title = following.get("title") if isinstance(following.get("title"), str) else ""
                with self.lock:
                    self.next_title = title.strip() or following["path"].rsplit("/", 1)[-1]
        query = intro_query(key)
        if not query:
            return
        try:
            segments = client.intro_segments(query.imdb, query.season, query.episode)
        except ApiError as error:
            if error.status == 401:
                raise
            segments = None
        with self.lock:
            self.segments = segments if isinstance(segments, dict) else None

    def snapshot(self):
        with self.lock:
            segments = dict(self.segments) if isinstance(self.segments, dict) else self.segments
            return dict(self.settings), segments, self.next_title


class _Commands:
    def __init__(self):
        self.lock = threading.Lock()
        self.items = []

    def push(self, kind, value=None):
        with self.lock:
            self.items.append((kind, value))

    def take(self):
        with self.lock:
            return self.items.pop(0) if self.items else None


def stay(session, alive=None):
    if session.closing or monitor.abortRequested() or alive and not alive():
        raise Left()


def _begins(opened):
    """Where in the film the server's answer begins. A copied one starts at the key frame before the
    wanted place."""
    if opened.get("mode") == "direct":
        return 0
    start = opened.get("streamStart")
    return start if isinstance(start, (int, float)) and not isinstance(start, bool) else opened.get("offset") or 0


def _item(card, captions, start):
    item = list_item(card["name"])
    item.setProperty("IsPlayable", "true")
    if captions:
        item.setSubtitles(captions)
    title = " ".join(part for part in (card["name"], card["under"]) if part)
    tag = item.getVideoInfoTag() if hasattr(item, "getVideoInfoTag") else None
    if hasattr(tag, "setTitle"):
        tag.setTitle(title)
    else:  # Kodi 19
        item.setInfo("video", {"title": title})
    if start:
        item.setProperty("StartOffset", str(start))
    return item


def _converted(session, opened, at, offered):
    """The same film converted by the server, with its subtitles, or None when it cannot be."""
    # The failed one has to be gone, or its end would be taken for the end of the new one.
    until = time.time() + 5
    while xbmc.Player().isPlaying() and time.time() < until:
        monitor.waitForAbort(0.1)
    wait = xbmcgui.DialogProgressBG()
    wait.create("Stremio Offline", text(32035))
    try:
        again = session.client.escalate(opened["id"], at)
        if offered:
            offered.again()
        return again, offered.files(_begins(again)) if offered else []
    except ApiError as error:
        if error.status == 401:
            raise
        return None
    finally:
        wait.close()


def play(session, card, chosen, start=0, alive=None):
    """Plays the source `chosen`, made by `model.source`, of the title `card` from `start` seconds;
    True when it played to its end. `alive()` is false once the page no longer wants it."""
    client, target = session.client, card["target"]
    remote = chosen.get("remote") or {}
    stay(session, alive)
    session.watch_result = None

    wait = xbmcgui.DialogProgressBG()
    wait.create("Stremio Offline", text(32035))
    settings = audio_settings()
    offered = Subtitles(client, target[1], target[2]) if target[0] == "title" else None
    captions = []
    try:
        opened = client.play(chosen["id"], model.capabilities(settings), start)
        if offered:
            captions = offered.files(_begins(opened))
    except ApiError as error:
        if error.status in (0, 401):
            raise
        opened = None
    finally:
        wait.close()
    if not opened:
        stay(session, alive)
        raise Refused()
    # The place comes from a longer version. At the very end this one would only count as seen.
    if start and start >= (opened.get("duration") or float("inf")):
        start = 0
    log = None
    if target[0] == "remote":
        progress, log = {"title": card["name"]}, RemotePlay(target[1], target[2], remote.get("mediaSourceId"), start)
    else:
        progress = {"key": card["progressKey"], "title": card["name"]}
        if card.get("shuffle"):
            progress["shuffle"] = True
        if target[0] == "title":
            progress.update({"type": target[1], "id": target[2]})
        else:
            progress["path"] = target[1]
        if card["series"]:
            progress["series"] = card["series"]
        for name in ("addonKey", "stableKey"):
            if chosen.get(name):
                progress[name] = chosen[name]
        if chosen.get("local") and chosen.get("path"):
            progress["path"] = chosen["path"]
        if remote.get("libraryId") and remote.get("itemId"):
            log = RemotePlay(remote["libraryId"], remote["itemId"], remote.get("mediaSourceId"), start, own=False)
            if remote.get("mediaSourceId"):
                progress["remote"] = {name: remote[name] for name in ("libraryId", "itemId", "mediaSourceId")}
    report = Report(client, opened["id"], progress, start, _begins(opened), log)
    info = PlaybackInfo(card.get("nextName") or "", card.get("nextSource"))
    report.playback_info, report.alive = info, alive
    report.next_title = card.get("nextName") or ""
    report.auto_count = card.get("inRow") or 0
    started = converted = False
    try:
        while True:
            stay(session, alive)
            address = client.url(opened["url"])
            if not address:
                raise ApiError(0, "foreign")
            item = _item(card, captions, start if opened.get("mode") == "direct" else 0)
            player = Film()
            asked = time.time()
            if not converted:
                report.play.open(client, asked, True)
            player.play(address, item)
            started = watch(session, player, address, report, asked, opened, settings) or started
            if converted or session.closing or not (player.failed is True or not started and not report.left):
                break
            # Kodi could not play it; the server may.
            stay(session, alive)
            start = start if report.position is None else report.position
            again = _converted(session, opened, start, offered)
            if not again:
                break
            converted, (opened, captions) = True, again
            report.moved(start, _begins(opened))
    finally:
        session.ending = True
        report.finish()
    if not started and not session.closing:
        if report.left:
            raise Left()
        raise Refused()
    result = getattr(session, "watch_result", None) or {}
    if not result and player.touched:
        result = session.watch_result = {"kind": "touched"}
    return started and (player.ended or result.get("kind") in ("next", "decline"))


def _read_info(session, info, key):
    def job(*args):
        info.read(session.client, key)

    worker = getattr(session, "worker", None)
    if callable(worker):
        worker(job)
        return

    def run():
        try:
            job()
        except ApiError as error:
            if error.status == 401 and callable(getattr(session, "leave", None)):
                session.leave("auth")

    threading.Thread(target=run, daemon=True).start()


def watch(session, player, address, report, asked, opened, settings, info=None, next_title="", auto_count=0):
    """Follows the film until it ends. False when it never began."""
    began = None
    last_position, advanced = None, asked
    check_sound = bool(opened.get("audioTracks"))
    told = seen = asked_full = False
    returns = session.returns
    away = 0
    info = info or getattr(report, "playback_info", None) or PlaybackInfo()
    next_title = next_title or getattr(report, "next_title", "")
    auto_count = auto_count or getattr(report, "auto_count", 0)
    commands = _Commands()
    dialog = Overlay("stremio-overlay.xml", FOLDER, "Default", "1080i", command=commands.push)
    trigger = UpNextTrigger()
    auto_skipped = set()
    suppressed = None
    previous_position = 0.0
    skip_shown = next_card = still_prompt = None
    paused_for_prompt = False
    point_known = False
    offset = getattr(report, "offset", 0) or 0
    before, alive = None, getattr(report, "alive", None)
    direct = opened.get("mode") == "direct"

    def result(kind, automatic=False):
        session.watch_result = {"kind": kind, "automatic": automatic and not getattr(player, "touched", False)}

    def pause_for_prompt():
        nonlocal paused_for_prompt
        if not paused_for_prompt:
            xbmc.executebuiltin("Action(PlayPause)")
            paused_for_prompt = True

    def resume_after_prompt():
        nonlocal paused_for_prompt
        if paused_for_prompt:
            xbmc.executebuiltin("Action(PlayPause)")
            paused_for_prompt = False

    def seek(film_position):
        target = max(0.0, film_position - offset)
        player.seekTime(target)
        return target

    try:
        while not monitor.abortRequested():
            if session.closing:
                player.stop()
                return began is not None
            if began is None and alive and not alive():
                report.left = True
                player.stop()
                return False
            try:
                ours = player.isPlayingVideo() and player.getPlayingFile() == address
                position, duration = (player.getTime(), player.getTotalTime()) if ours else (0, 0)
            except RuntimeError:
                ours = False
            now = time.time()
            # Kodi plays on behind the windows when the person leaves the picture. Here that means stop,
            # also while the film is still on its way to the first frame.
            if ours:
                on_screen = xbmc.getCondVisibility(
                    "Window.IsActive(fullscreenvideo) | Window.IsVisible(fullscreenvideo)")
                if on_screen:
                    seen, away = True, 0
                elif (seen or session.returns != returns) and not xbmc.getCondVisibility("System.ScreenSaverActive | System.DPMSActive"):
                    away += 1
                    if away > 1:
                        player.stop()
                        if began is None:
                            return True
                elif not asked_full and not seen and began is not None and now - began > 2:
                    asked_full = True
                    xbmc.executebuiltin("ActivateWindow(fullscreenvideo)")
            # A film still being converted has no length yet.
            if ours and (duration > 0 or position > 0):
                if began is None:
                    began = now
                    session.film = address
                    facts["start of the film"] = "%d ms" % ((now - asked) * 1000)
                    key = (getattr(report, "progress", None) or {}).get("key")
                    if intro_query(key) or next_title or info.next_source:
                        _read_info(session, info, key)
                if not told and now - began > 5:
                    told = True
                    note_film(opened, settings)
                full = duration if opened.get("mode") == "direct" else opened.get("duration") or 0
                paused = bool(xbmc.getCondVisibility("Player.Paused"))
                if paused or last_position != position:
                    last_position, advanced = position, now
                elif now - advanced >= STALL_WAIT:
                    player.failed = True
                    player.stop()
                    return False
                if check_sound and not paused and now - began >= 5:
                    check_sound = False
                    try:
                        missing = not player.getAvailableAudioStreams() and not xbmc.getInfoLabel("VideoPlayer.AudioCodec")
                    except (AttributeError, RuntimeError):
                        missing = False
                    if missing:
                        player.failed = True
                        player.stop()
                        return False
                report.tick(now, position, full, paused)
                playing = not paused
                film_position = position + offset
                player_settings, raw_segments, resolved_next = info.snapshot()
                next_title = resolved_next or next_title
                segments = fit_segments(raw_segments, full) or {}
                active = active_segment(segments, film_position)
                if active and not direct and not (active.kind == OUTRO and next_title):
                    # Kodi cannot seek in a film the server converts.
                    active = None
                point = up_next_point(player_settings["upNextAt"], full, segments.get(OUTRO)) if next_title else None
                if point is not None and not point_known:
                    trigger.reset()
                    point_known = True

                command = commands.take()
                while command:
                    kind, value = command
                    if kind == "still" and still_prompt:
                        dialog.hide()
                        still_prompt = None
                        if value == "stop":
                            result("decline")
                            player.stop()
                            return True
                        resume_after_prompt()
                        result("next", False)
                        player.stop()
                        return True
                    if kind == "back":
                        if still_prompt:
                            dialog.hide()
                            still_prompt = None
                            resume_after_prompt()
                            trigger.dismiss()
                            player.touched = True
                        elif next_card:
                            dialog.hide()
                            next_card = None
                            trigger.dismiss()
                            player.touched = True
                        elif active:
                            dialog.hide()
                            skip_shown = None
                            suppressed = (active.kind, active.range["start"], active.range["end"])
                    elif kind == "select":
                        if next_card:
                            dialog.hide()
                            result("next", False)
                            player.stop()
                            return True
                        if active:
                            dialog.hide()
                            skip_shown = None
                            suppressed = (active.kind, active.range["start"], active.range["end"])
                            if active.kind == OUTRO and next_title:
                                result("next", False)
                                player.stop()
                                return True
                            own_target = seek(active.range["end"])
                            report.tick(now, own_target, full, paused)
                    elif kind == "action" and active:
                        dialog.hide()
                        skip_shown = None
                        suppressed = (active.kind, active.range["start"], active.range["end"])
                    command = commands.take()

                if still_prompt and paused:
                    still_prompt["paused"] = True
                elif still_prompt and still_prompt.get("paused"):
                    # The play key answered the question.
                    dialog.hide()
                    still_prompt, paused_for_prompt = None, False
                    trigger.dismiss()
                    player.touched = True

                if still_prompt:
                    if now - still_prompt["at"] >= STILL_WATCHING_WAIT:
                        dialog.hide()
                        still_prompt = None
                        result("decline")
                        player.stop()
                        return True
                    previous_position = film_position
                    monitor.waitForAbort(0.25)
                    continue

                if active is None:
                    suppressed = None
                jumped = False
                if (player_settings["skipSegmentsAuto"] and playing and active and active.kind != OUTRO
                        and active.kind not in auto_skipped
                        and previous_position is not None and previous_position < active.range["start"] + 1):
                    auto_skipped.add(active.kind)
                    own_target = seek(active.range["end"])
                    report.tick(now, own_target, full, paused)
                    jumped = True

                crossed = trigger.observe(film_position, point, playing)
                if next_card and film_position < point:
                    dialog.hide()
                    next_card = None
                    skip_shown = None
                if crossed and not next_card and not jumped:
                    skip_shown = None
                    if should_ask_still_watching(player_settings["stillWatching"], 0 if getattr(player, "touched", False) else auto_count):
                        pause_for_prompt()
                        still_prompt = {"at": now}
                        dialog.present_still(next_title)
                    else:
                        seconds = NEXT_EPISODE_COUNTDOWN
                        next_card = {"at": now, "seconds": seconds}
                        dialog.present_next(next_title, seconds)

                if next_card and paused and before is not None:
                    next_card["at"] += now - before
                before = now
                if next_card:
                    seconds = max(0, NEXT_EPISODE_COUNTDOWN - int(now - next_card["at"]))
                    if seconds != next_card["seconds"]:
                        next_card["seconds"] = seconds
                        dialog.update_countdown(seconds)
                    if seconds <= 0:
                        dialog.hide()
                        result("next", True)
                        player.stop()
                        return True
                elif not jumped and active and suppressed != (
                        active.kind, active.range["start"], active.range["end"]):
                    key = (active.kind, active.range["start"], active.range["end"])
                    if skip_shown != key:
                        dialog.present_skip(tv(SKIP_WORDS[active.kind]))
                        skip_shown = key
                else:
                    if skip_shown:
                        dialog.hide()
                        skip_shown = None
                previous_position = film_position
            elif began is not None:
                # The word that it ended can come a moment after the picture is gone.
                if next_card and getattr(player, "ended", False):
                    result("next", True)
                monitor.waitForAbort(0.3)
                return True
            elif xbmc.getCondVisibility("Window.IsActive(okdialog)"):
                # Kodi reports a source it cannot open as a plain stop, and says so only in this dialog.
                xbmc.executebuiltin("Dialog.Close(okdialog,true)")
                player.failed = True
                return False
            elif now - asked > (STALL_WAIT if direct else START_WAIT) or (now - asked > 5 and not player.isPlaying() and not xbmc.getCondVisibility("Window.IsActive(busydialog) | Window.IsActive(busydialognocancel)")):
                # Stopped before the first picture means nobody wants it, not that it is broken.
                report.left = getattr(player, "halted", False)
                player.stop()
                return False
            monitor.waitForAbort(0.25 if began else 0.2)
        return began is not None
    finally:
        dialog.hide()


def note_film(opened, settings):
    label = xbmc.getInfoLabel
    facts["film"] = ", ".join(part for part in (
        opened.get("mode"), label("VideoPlayer.VideoCodec"), label("VideoPlayer.VideoResolution"), label("VideoPlayer.HdrType") or "SDR",
        label("Player.Process(videodecoder)"), "hardware" if xbmc.getCondVisibility("Player.Process(videohwdecoder)") else "software",
        label("Player.Process(videofps)") + " fps", label("VideoPlayer.AudioCodec"), label("VideoPlayer.AudioChannels") + " ch", label("Player.Process(audiodecoder)")) if part)
