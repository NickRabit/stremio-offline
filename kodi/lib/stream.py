"""What a source says about itself: size, languages and why it breaks a rule. The TV app's rules."""

import re
from functools import lru_cache

FLAGS = {"\U0001F1E8\U0001F1FF": "cs", "\U0001F1F8\U0001F1F0": "sk", "\U0001F1EC\U0001F1E7": "en", "\U0001F1FA\U0001F1F8": "en",
         "\U0001F1E9\U0001F1EA": "de", "\U0001F1F5\U0001F1F1": "pl", "\U0001F1ED\U0001F1FA": "hu", "\U0001F1EB\U0001F1F7": "fr",
         "\U0001F1EA\U0001F1F8": "es", "\U0001F1EE\U0001F1F9": "it", "\U0001F1F7\U0001F1FA": "ru", "\U0001F1FA\U0001F1E6": "uk"}
WORDS = (("cs", r"\b(?:czech|cesky|česky|čeština|cestina|cz|cze|ces)\b"), ("sk", r"\b(?:slovak|slovensky|slovenčina|sk|slk)\b"),
         ("en", r"\b(?:english|eng|en)\b"), ("de", r"\b(?:german|deutsch|ger|deu)\b"), ("pl", r"\b(?:polish|polski|pol)\b"),
         ("hu", r"\b(?:hungarian|magyar|hun)\b"))
CODES = {"cz": "cs", "cs": "cs", "cze": "cs", "ces": "cs", "czech": "cs", "sk": "sk", "slk": "sk", "slovak": "sk", "en": "en", "eng": "en",
         "english": "en", "de": "de", "ger": "de", "deu": "de", "german": "de", "pl": "pl", "pol": "pl", "polish": "pl",
         "hu": "hu", "hun": "hu", "hungarian": "hu"}
NAMES = {"czech": "cs", "slovak": "sk", "english": "en", "german": "de", "polish": "pl", "hungarian": "hu", "french": "fr", "spanish": "es",
         "italian": "it", "russian": "ru", "ukrainian": "uk"}
LABELS = {"cs": "CZ", "uk": "UA", "ja": "JP", "ko": "KR", "zh": "CN", "da": "DK", "sv": "SE", "sr": "RS", "el": "GR", "he": "IL", "hi": "IN"}
SIZE = re.compile(r"(\d+(?:[.,]\d+)?)\s*(TB|GB|MB|KB|T|G)\b(?!\s*(?:/\s*s|ps|it)\b)", re.I)
UNITS = {"tb": 1e12, "t": 1e12, "gb": 1e9, "g": 1e9, "mb": 1e6, "kb": 1e3}
_TOKEN = "|".join(list(FLAGS) + [pattern for _, pattern in WORDS])
_SUBS = r"\b(?:subtitles?|subs?|titulky|tit)\b"
_LIST = r"(?:%s)(?:[ ]*[,/][ ]*(?:%s))*" % (_TOKEN, _TOKEN)
_FIELD = re.compile(_SUBS + r"[ ]*:[ ]*" + _LIST, re.I)
_SPOKEN_NOT = re.compile(r"%s[ ._-]*%s|%s[ ._-]*%s" % (_LIST, _SUBS, _SUBS, _LIST), re.I)
_WORDS = [(code, re.compile(pattern, re.I)) for code, pattern in WORDS]


def _hints(raw):
    return raw.get("behaviorHints") if isinstance(raw.get("behaviorHints"), dict) else {}


def words(raw):
    """Everything the addon wrote about the source."""
    return " ".join(str(one) for one in (raw.get("name"), raw.get("title"), raw.get("description"), _hints(raw).get("filename")) if one)


def bytes_of(raw):
    hinted = _hints(raw).get("videoSize")
    if isinstance(hinted, (int, float)) and not isinstance(hinted, bool) and hinted > 0:
        return hinted
    found = SIZE.findall(words(raw))
    return round(float(found[-1][0].replace(",", ".")) * UNITS[found[-1][1].lower()]) if found else None


def guess(said):
    return list(dict.fromkeys([code for flag, code in FLAGS.items() if flag in said] + [code for code, pattern in _WORDS if pattern.search(said)]))


@lru_cache(maxsize=1024)
def _heard(said):
    """The languages in what an addon wrote, and whether it also named subtitles. Kept, for the
    panel lists the same sources several times and a small box reads slowly."""
    spoken = _SPOKEN_NOT.sub(" ", _FIELD.sub(" ", said))
    return tuple(guess(spoken)), spoken != said


def title_language(value):
    """The language of a title, from the English name its catalogue sends."""
    return next((NAMES[part.strip().lower()] for part in re.split("[,/]", value) if part.strip().lower() in NAMES), None) if isinstance(value, str) else None


def languages(raw, title=None):
    """What is spoken. `title` stands in only for a source whose addon admitted it found no language."""
    listed = raw.get("audioLanguages")
    if isinstance(listed, list) and listed:
        return list(dict.fromkeys(str(one) for one in listed if one))
    said, group = words(raw), _hints(raw).get("bingeGroup")
    group = group if isinstance(group, str) else ""
    heard, subtitled = _heard(said)
    found = list(heard) + [CODES[token.lower()] for token in re.split(r"[|,/\s]+", group) if token.lower() in CODES]
    if found or subtitled or not title or "" not in group.split("|") or "|" not in group:
        return list(dict.fromkeys(found))
    return [title]


def language_label(code):
    return LABELS.get(code) or str(code).upper()


def name(raw):
    """One line: the source's name, else the first line it wrote about itself. A file we have goes by its file name."""
    if raw.get("kind") == "library" and _hints(raw).get("filename"):
        return str(_hints(raw)["filename"])
    own = " ".join(str(raw.get("name") or "").split())
    return own or next((str(raw[key]).split("\n")[0] for key in ("title", "description") if raw.get(key)), "")


SERVERS = {"jellyfin": "Jellyfin", "emby": "Emby", "plex": "Plex"}
REASONS = {"language": "language", "resolutionLow": "resolution_low", "resolutionHigh": "resolution_high", "cinema": "cinema",
           "subtitles": "subtitles", "sample": "sample", "size": "size", "provider": "provider", "torrent": "torrent", "codec": "codec", "hdr": "hdr"}


def where(raw, tv):
    """The addon, our library, or the media server and its library."""
    if raw.get("remoteItem"):
        kind = str(raw.get("provider") or "")
        server = SERVERS.get(kind.lower(), tv("media_server_provider_unknown")) if kind.strip() else ""
        return " · ".join(part for part in (server, str(raw.get("libraryName") or "")) if part.strip())
    return str((raw.get("libraryName") if raw.get("kind") == "library" else raw.get("addonName")) or "")


def video(raw, tv):
    facts = raw.get("videoFacts") if isinstance(raw.get("videoFacts"), dict) else {}
    out = [tv("rules_resolution_value") % facts["heightPixels"]] if facts.get("heightPixels") else []
    if facts.get("codec") in ("h264", "hevc", "av1"):
        out.append(tv("sources_codec_" + facts["codec"]))
    if facts.get("range") in ("hdr", "dolbyVision"):
        out.append(tv("sources_range_hdr" if facts["range"] == "hdr" else "sources_range_dolby_vision"))
    return out


def breaks(raw, rule, tv):
    """Why the source breaks `rule`, or ""."""
    verdict = (raw.get("rules") or {}).get(rule) if rule and isinstance(raw.get("rules"), dict) else None
    if not isinstance(verdict, dict) or verdict.get("status") != "breaks":
        return ""
    known = [tv("sources_rule_reason_" + REASONS[one]) for one in verdict.get("reasons") or [] if one in REASONS]
    return tv("sources_rule_breaks") % ", ".join(known) if known else ""
