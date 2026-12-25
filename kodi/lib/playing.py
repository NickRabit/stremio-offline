"""Choosing a source and following one film from its start to its end."""

import time

import xbmc
import xbmcgui

from . import model
from .api import ApiError
from .playback import RemotePlay, Report
from .shell import audio_settings, facts, monitor, text
from .subtitles import Subtitles

START_WAIT = 60


class Film(xbmc.Player):
    """Knows whether a film came to its own end or was stopped."""

    def __init__(self):
        super().__init__()
        self.ended = False

    def onPlayBackEnded(self):
        self.ended = True


class Refused(Exception):
    """The source did not start; the person may choose another one."""


class Left(Exception):
    """The person left while a title was being opened."""


def stay(session):
    if session.closing or monitor.abortRequested():
        raise Left()


def play(session, card, chosen, start=0):
    """Plays the source `chosen`, made by `model.source`, of the title `card` from `start` seconds;
    True when it played to its end."""
    client, target = session.client, card["target"]
    remote = chosen.get("remote") or {}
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
        raise Refused()
    direct = opened.get("mode") == "direct"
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
    report = Report(client, opened["id"], progress, start, 0 if direct else opened.get("offset") or 0, log)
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
        report.play.open(client, asked, True)
        player.play(address, item)
        started = watch(session, player, address, report, asked, opened, settings)
    finally:
        session.ending = True
        report.finish()
    if not started and not session.closing:
        raise Refused()
    return started and player.ended


def watch(session, player, address, report, asked, opened, settings):
    """Follows the film until it ends. False when it never began."""
    began = None
    told = seen = asked_full = False
    returns = session.returns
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
        # Kodi plays on behind the windows when the person leaves the picture. Here that means stop,
        # also while the film is still on its way to the first frame.
        if ours:
            if xbmc.getCondVisibility("Window.IsActive(fullscreenvideo)"):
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
            if not told and now - began > 5:
                told = True
                note_film(opened, settings)
            full = duration if opened.get("mode") == "direct" else opened.get("duration") or 0
            report.tick(now, position, full, xbmc.getCondVisibility("Player.Paused"))
        elif began is not None:
            # The word that it ended can come a moment after the picture is gone.
            monitor.waitForAbort(0.3)
            return True
        elif now - asked > START_WAIT or (now - asked > 5 and not player.isPlaying() and not xbmc.getCondVisibility("Window.IsActive(busydialog) | Window.IsActive(busydialognocancel)")):
            player.stop()
            return False
        monitor.waitForAbort(0.5 if began else 0.2)
    return began is not None


def note_film(opened, settings):
    label = xbmc.getInfoLabel
    facts["film"] = ", ".join(part for part in (
        opened.get("mode"), label("VideoPlayer.VideoCodec"), label("VideoPlayer.VideoResolution"), label("VideoPlayer.HdrType") or "SDR",
        label("Player.Process(videodecoder)"), "hardware" if xbmc.getCondVisibility("Player.Process(videohwdecoder)") else "software",
        label("Player.Process(videofps)") + " fps", label("VideoPlayer.AudioCodec"), label("VideoPlayer.AudioChannels") + " ch", label("Player.Process(audiodecoder)")) if part)
