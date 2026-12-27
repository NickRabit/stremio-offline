#!/usr/bin/env python3
"""Finds what the Android TV app says and the Apple TV app does not.

Nearly every function has words of its own, so a text used only on Android is a function that
was not carried over. Each such text has to be named in `left-out.txt` with the reason, which is
also written for people in `docs/tv-clients.md`. Run without arguments; CI does.
"""
import fnmatch
import pathlib
import re
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
ANDROID = ROOT / "android-tv/app/src/main/java"
APPLE = [ROOT / "apple-tv/App", ROOT / "apple-tv/Core/Sources"]
LEFT_OUT = ROOT / "apple-tv/left-out.txt"


def android_texts():
    found = {}
    for file in sorted(ANDROID.rglob("*.kt")):
        for key in re.findall(r"\bR\.(?:string|plurals)\.(\w+)", file.read_text("utf-8")):
            found.setdefault(key, file.name)
    return found


def apple_words():
    """The names the app writes in full, the shapes of those it puts together, and every word it could fill in."""
    code = "\n".join(file.read_text("utf-8") for folder in APPLE for file in folder.rglob("*.swift") if "Generated" not in file.parts)
    # A text inside another one that is put together is not seen as a string of its own.
    whole, shapes = set(re.findall(r'\btexts\("(\w+)"', code)), set()
    for text in re.findall(r'"([^"\n]*)"', code):
        pieces = re.split(r"\\\([^)]*\)", text)
        if len(pieces) == 1 and re.fullmatch(r"\w+_", text):
            pieces.append("")
        if not all(re.fullmatch(r"\w*", piece) for piece in pieces):
            continue
        if len(pieces) == 1:
            whole.add(text)
        elif "_" in "".join(pieces):
            shapes.add(re.compile(r"(\w+?)".join(pieces)))
    return whole, shapes, set(re.findall(r"[A-Za-z][A-Za-z0-9]*(?:_[a-z0-9]+)*", code))


def said(key, whole, shapes, words):
    return key in whole or any(match and all(part in words for part in match.groups()) for match in (shape.fullmatch(key) for shape in shapes))


def left_out():
    rules = {}
    for number, line in enumerate(LEFT_OUT.read_text("utf-8").splitlines(), 1):
        if not line.strip() or line.startswith("#"):
            continue
        pattern, _, reason = line.partition(" ")
        if not reason.strip():
            sys.exit(f"{LEFT_OUT.name}:{number}: {pattern} has no reason")
        rules[pattern] = reason.strip()
    return rules


def main():
    texts, rules = android_texts(), left_out()
    whole, shapes, words = apple_words()
    missing = [key for key in texts if not said(key, whole, shapes, words)]
    unexplained = [key for key in missing if not any(fnmatch.fnmatchcase(key, rule) for rule in rules)]
    stale = [rule for rule in rules if not any(fnmatch.fnmatchcase(key, rule) for key in missing)]
    for key in unexplained:
        print(f"only on Android TV: {key} ({texts[key]})")
    for rule in stale:
        print(f"left-out.txt names what is no longer missing: {rule}")
    if unexplained or stale:
        print("Carry the function over, or name the text in apple-tv/left-out.txt and docs/tv-clients.md.")
        return 1
    print(f"{len(texts)} texts of Android TV, {len(missing)} left out on purpose.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
