"""Choosing a source and following one film from its start to its end."""

import time

import xbmc
import xbmcgui

from . import model
from .api import ApiError
from .playback import RemotePlay, Report
from .shell import audio_settings, facts, monitor, say, text
from .subtitles import Subtitles

START_WAIT = 60


class Film(xbmc.Player):
    """Knows whether a film came to its own end or was stopped."""

    def __init__(self):
        super().__init__()
        self.ended = False

    def onPlayBackEnded(self):
        self.ended = True


class Left(Exception):
    """The person left while a title was being opened."""


def stay(session):
    if session.closing or monitor.abortRequested():
        raise Left()


def choose_source(session, target):
    """The person's pick from the plain picker, or None."""
    client = session.client
    wait = xbmcgui.DialogProgressBG()
    wait.create("Stremio Offline", text(32034))
    try:
        found = model.arrange(client.sources(target[1], target[2]), client.source_order())
    finally:
        wait.close()
    stay(session)
    if not found:
        say(text(32026))
        return None
    lines = [xbmcgui.ListItem(one["label"], one["detail"], offscreen=True) for one in found]
    at = xbmcgui.Dialog().select(text(32027), lines, useDetails=True)
    return found[at] if at >= 0 else None


def play(session, card, chosen=None, start=None):
    """Plays `card["target"]`; True when it played to its end. `chosen` is a source as `model.source` makes it, `start` a position
    in seconds; without them the person is asked."""
    client, target = session.client, card["target"]
    if target[0] == "remote":
        return _play_remote(session, card, chosen, start)
    if chosen:
        pass
    elif target[0] == "file":
        raw = client.library_source(target[1])
        chosen = {"id": raw["sourceId"], "stableKey": raw.get("stableKey"), "addonKey": None}
    else:
        chosen = choose_source(session, target)
        if not chosen:
            return
    known = client.progress(card["progressKey"]) or {}
    stay(session)
    position, duration = known.get("position") or card["position"], known.get("duration") or card["duration"]
    if start is not None:
        pass
    elif model.resumable(position, duration):
        at = xbmcgui.Dialog().contextmenu([text(32028) % model.seconds(position), text(32029)])
        if at < 0:
            return
        start = position if at == 0 else 0
    else:
        start = 0
    stay(session)

    wait = xbmcgui.DialogProgressBG()
    wait.create("Stremio Offline", text(32035))
    settings = audio_settings()
    offered = Subtitles(client, target[1], target[2]) if target[0] == "title" else None
    captions = []
    try:
        opened = client.play(chosen["id"], model.capabilities(settings), start)
        if offered:
            captions = offered.files(0 if opened.get("mode") == "direct" else opened.get("offset") or 0)
    except ApiError as error:
        if error.status in (0, 401):
            raise
        opened = None
    finally:
        wait.close()
    if not opened:
        stay(session)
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
        stay(session)
        address = client.url(opened["url"])
        if not address:
            raise ApiError(0, "foreign")
        item = xbmcgui.ListItem(card["name"], offscreen=True)
        item.setProperty("IsPlayable", "true")
        if captions:
            item.setSubtitles(captions)
        tag = item.getVideoInfoTag()
        tag.setTitle(" ".join(part for part in (card["name"], card["under"]) if part))
        if direct and start:
            item.setProperty("StartOffset", str(start))
        player = Film()
        asked = time.time()
        player.play(address, item)
        started = watch(session, player, address, report, asked, opened, settings)
    finally:
        session.ending = True
        report.finish()
    if not started and not session.closing:
        say(text(32030))
    return started and player.ended


def _media_source(chosen):
    remote = chosen.get("remoteItem") if isinstance(chosen, dict) else None
    if isinstance(remote, dict) and remote.get("mediaSourceId"):
        return remote.get("mediaSourceId")
    return chosen.get("mediaSourceId") if isinstance(chosen, dict) else None


def _play_remote(session, card, chosen, start):
    """Plays one item of a media server. The page has chosen the source; nothing is asked again."""
    client, target = session.client, card["target"]
    if not chosen:
        return
    library, item_id = target[1], target[2]
    known = client.remote_state(library, item_id) or {}
    if not isinstance(known, dict):
        known = {}
    stay(session)
    position = 0 if known.get("watched") else known.get("position")
    duration = known.get("duration")
    if position is None:
        position = card["position"]
    if duration is None:
        duration = card["duration"]
    if start is not None:
        pass
    elif model.resumable(position, duration):
        at = xbmcgui.Dialog().contextmenu([text(32028) % model.seconds(position), text(32029)])
        if at < 0:
            return
        start = position if at == 0 else 0
    else:
        start = 0
    stay(session)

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
        stay(session)
        return say(text(32030))
    direct = opened.get("mode") == "direct"
    report = Report(
        client, opened["id"], {"title": card["name"]}, start, 0 if direct else opened.get("offset") or 0,
        play=RemotePlay(library, item_id, _media_source(chosen), start))
    started = False
    try:
        stay(session)
        address = client.url(opened["url"])
        if not address:
            raise ApiError(0, "foreign")
        item = xbmcgui.ListItem(card["name"], offscreen=True)
        item.setProperty("IsPlayable", "true")
        tag = item.getVideoInfoTag()
        tag.setTitle(" ".join(part for part in (card["name"], card["under"]) if part))
        if direct and start:
            item.setProperty("StartOffset", str(start))
        player = Film()
        asked = time.time()
        report.play.open(client, asked, True)
        player.play(address, item)
        started = watch(session, player, address, report, asked, opened, settings)
    finally:
        session.ending = True
        report.finish()
    if not started and not session.closing:
        say(text(32030))
    return started and player.ended


def watch(session, player, address, report, asked, opened, settings):
    """Follows the film until it ends. False when it never began."""
    began = None
    told = seen = False
    away = 0
    while not monitor.abortRequested():
        if session.closing and began is None:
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
                session.film = address
                facts["start of the film"] = "%d ms" % ((now - asked) * 1000)
            if not told and now - began > 5:
                told = True
                note_film(opened, settings)
            full = duration if opened.get("mode") == "direct" else opened.get("duration") or 0
            report.tick(now, position, full, xbmc.getCondVisibility("Player.Paused"))
            # Kodi plays on behind the windows when the person leaves the picture. Here that means stop.
            if xbmc.getCondVisibility("Window.IsActive(fullscreenvideo)"):
                seen, away = True, 0
            elif seen and not xbmc.getCondVisibility("System.ScreenSaverActive | System.DPMSActive"):
                away += 1
                if away > 1:
                    player.stop()
        elif began is not None:
            # The word that it ended can come a moment after the picture is gone.
            monitor.waitForAbort(0.3)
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
