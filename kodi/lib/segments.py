"""When to skip a segment and when to offer the next episode. No Kodi imports."""

import math
import re
from dataclasses import dataclass
from typing import Optional

INTRO, RECAP, OUTRO = "intro", "recap", "outro"
OUTRO_SLACK_SECONDS = 45.0
OPENING_SHARE = 0.2
OPENING_CAP_SECONDS = 20 * 60.0

UP_NEXT_POINTS = {
    "pct97": lambda duration: duration * 97 / 100,
    "pct98": lambda duration: duration * 98 / 100,
    "pct99": lambda duration: duration * 99 / 100,
    "sec30": lambda duration: duration - 30,
    "sec60": lambda duration: duration - 60,
    "sec120": lambda duration: duration - 120,
    "sec180": lambda duration: duration - 180,
}

STILL_WATCHING_VALUES = ("off", "2", "3", "4", "5")
STILL_WATCHING_DEFAULT = "3"
PLAYBACK_DEFAULTS = {"upNextAt": "end", "skipSegmentsAuto": False, "stillWatching": STILL_WATCHING_DEFAULT}


@dataclass(frozen=True)
class IntroQuery:
    imdb: str
    season: Optional[int] = None
    episode: Optional[int] = None


@dataclass(frozen=True)
class ActiveSegment:
    kind: str
    range: dict


def intro_query(progress_key):
    """The title lookup the TV makes for a catalogue progress key, or None."""
    if not isinstance(progress_key, str):
        return None
    match = re.fullmatch(r"movie:(tt\d{5,10})", progress_key)
    if match:
        return IntroQuery(match.group(1))
    match = re.fullmatch(r"series:(tt\d{5,10}):(\d+):(\d+)", progress_key)
    if not match:
        return None
    return IntroQuery(match.group(1), int(match.group(2)), int(match.group(3)))


def _clock(value):
    if isinstance(value, bool):
        return None
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    return number if math.isfinite(number) else None


def _range(value):
    if not isinstance(value, dict):
        return None
    start, end = _clock(value.get("start")), _clock(value.get("end"))
    return {"start": start, "end": end} if start is not None and end is not None else None


def fit_segments(segments, duration):
    """Drop segments timed for another cut of the title; unknown length keeps everything."""
    if not isinstance(segments, dict):
        return segments
    length = _clock(duration)
    if length is None or length <= 0:
        return segments
    opening = min(length * OPENING_SHARE, OPENING_CAP_SECONDS)

    def early(value):
        one = _range(value)
        return one if one and one["start"] <= opening and one["end"] <= length else None

    outro = _range(segments.get("outro"))
    if outro and not (outro["start"] < length and outro["end"] >= length - OUTRO_SLACK_SECONDS):
        outro = None
    made = {INTRO: early(segments.get(INTRO)), RECAP: early(segments.get(RECAP)), OUTRO: outro}
    return {kind: value for kind, value in made.items() if value is not None}


def active_segment(segments, position):
    """The intro, recap or credits covering the film position."""
    at = _clock(position)
    if not isinstance(segments, dict) or at is None:
        return None
    for kind in (INTRO, RECAP, OUTRO):
        one = _range(segments.get(kind))
        if one and one["start"] <= at < one["end"] - 1:
            return ActiveSegment(kind, one)
    return None


def up_next_point(up_next_at, duration, outro=None):
    """When the next episode is offered, or None for an offer at the end."""
    length = _clock(duration)
    if up_next_at in (None, "end") or length is None or length <= 0 or up_next_at not in UP_NEXT_POINTS:
        return None
    point = UP_NEXT_POINTS[up_next_at](length)
    credits = _range(outro)
    if credits and credits["start"] < point:
        point = credits["start"]
    return point if point > 0 else None


class UpNextTrigger:
    """Fires once when playback crosses the up-next point; seeking back re-arms it."""

    def __init__(self):
        self.previous_position = 0.0
        self.shown = False
        self.dismissed = False

    def observe(self, position, point, playing):
        if point is None:
            self.previous_position = position
            return False
        crossed = (bool(playing) and self.previous_position < point <= position
                   and not self.shown and not self.dismissed)
        if crossed:
            self.shown = True
        if position < point:
            self.shown = False
            self.dismissed = False
        self.previous_position = position
        return crossed

    def dismiss(self):
        self.shown = False
        self.dismissed = True

    def reset(self):
        self.previous_position = 0.0
        self.shown = False
        self.dismissed = False


def playback_settings(raw):
    """The three player settings, with the TV's defaults for missing or unknown values."""
    raw = raw if isinstance(raw, dict) else {}
    up_next = raw.get("upNextAt")
    if up_next not in UP_NEXT_POINTS and up_next != "end":
        up_next = "end"
    still = str(raw.get("stillWatching")) if raw.get("stillWatching") is not None else STILL_WATCHING_DEFAULT
    if still not in STILL_WATCHING_VALUES:
        still = STILL_WATCHING_DEFAULT
    return {"upNextAt": up_next, "skipSegmentsAuto": raw.get("skipSegmentsAuto") is True, "stillWatching": still}


def should_ask_still_watching(setting, auto_advances):
    value = setting if setting in STILL_WATCHING_VALUES else STILL_WATCHING_DEFAULT
    return value != "off" and (auto_advances or 0) + 1 >= int(value)


def still_watching_continue(has_next, ended):
    if has_next:
        return "next"
    if ended:
        return "leave"
    return "resume"
