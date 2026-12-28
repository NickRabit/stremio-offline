"""Small PNG pictures made on the spot: the QR code of the sign-in and flat shapes for the skin."""

import hashlib
import os
import struct
import zlib


def png(width, height, pixel):
    """`pixel(x, y)` gives (red, green, blue, alpha)."""
    lines = b"".join(b"\0" + b"".join(bytes(pixel(x, y)) for x in range(width)) for y in range(height))

    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)

    head = struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", head) + chunk(b"IDAT", zlib.compress(lines, 9)) + chunk(b"IEND", b"")


# Versions 1 to 6, error correction M: check bytes per block, blocks, data bytes per block.
VERSIONS = ((10, 1, 16), (16, 1, 28), (26, 1, 44), (18, 2, 32), (24, 2, 43), (16, 4, 27))
# Error correction M with mask 0.
FORMAT = "101010000010010"


def _tables():
    powers, logs, value = [0] * 512, [0] * 256, 1
    for index in range(255):
        powers[index] = value
        logs[value] = index
        value = value << 1 ^ (0x11D if value & 0x80 else 0)
    for index in range(255, 512):
        powers[index] = powers[index - 255]
    return powers, logs


POWERS, LOGS = _tables()


def _times(a, b):
    return POWERS[LOGS[a] + LOGS[b]] if a and b else 0


def _check(data, count):
    poly = [1]
    for index in range(count):
        poly = [left ^ _times(right, POWERS[index]) for left, right in zip(poly + [0], [0] + poly)]
    rest = list(data) + [0] * count
    for index in range(len(data)):
        lead = rest[index]
        for at, factor in enumerate(poly):
            rest[index + at] ^= _times(factor, lead)
    return rest[len(data):]


def qr(text):
    """The dark squares of a QR code as rows of booleans, or None when the text is too long."""
    data = text.encode("utf-8")
    for version, (check, blocks, each) in enumerate(VERSIONS, 1):
        if len(data) + 2 <= blocks * each:
            break
    else:
        return None
    room = blocks * each
    bits = "0100" + format(len(data), "08b") + "".join(format(byte, "08b") for byte in data)
    bits += "0" * min(4, room * 8 - len(bits))
    bits += "0" * (-len(bits) % 8)
    words = [int(bits[at:at + 8], 2) for at in range(0, len(bits), 8)]
    words += [(0xEC, 0x11)[index % 2] for index in range(room - len(words))]
    parts = [words[at:at + each] for at in range(0, room, each)]
    checks = [_check(part, check) for part in parts]
    stream = [part[at] for at in range(each) for part in parts] + [part[at] for at in range(check) for part in checks]
    bits = "".join(format(word, "08b") for word in stream) + "0" * (0 if version == 1 else 7)

    side = 17 + 4 * version
    grid = [[None] * side for _ in range(side)]

    def ring(row, column, reach, light):
        for down in range(-reach, reach + 1):
            for right in range(-reach, reach + 1):
                if 0 <= row + down < side and 0 <= column + right < side:
                    grid[row + down][column + right] = max(abs(down), abs(right)) not in light

    for row, column in ((3, 3), (3, side - 4), (side - 4, 3)):
        ring(row, column, 4, (2, 4))
    if version > 1:
        ring(side - 7, side - 7, 2, (1,))
    for at in range(8, side - 8):
        grid[6][at] = grid[at][6] = at % 2 == 0
    first = [(8, 0), (8, 1), (8, 2), (8, 3), (8, 4), (8, 5), (8, 7), (8, 8), (7, 8), (5, 8), (4, 8), (3, 8), (2, 8), (1, 8), (0, 8)]
    second = [(side - 1 - at, 8) for at in range(7)] + [(8, side - 8 + at) for at in range(8)]
    for places in (first, second):
        for bit, (row, column) in zip(FORMAT, places):
            grid[row][column] = bit == "1"
    grid[side - 8][8] = True

    at, column, up = 0, side - 1, True
    while column > 0:
        if column == 6:
            column -= 1
        for row in (range(side - 1, -1, -1) if up else range(side)):
            for place in (column, column - 1):
                if grid[row][place] is None:
                    grid[row][place] = (bits[at] == "1") != ((row + place) % 2 == 0)
                    at += 1
        column -= 2
        up = not up
    return grid


def qr_png(text, scale=10):
    grid = qr(text)
    if not grid:
        return None
    side = len(grid) + 8

    def pixel(x, y):
        row, column = y // scale - 4, x // scale - 4
        dark = 0 <= row < len(grid) and 0 <= column < len(grid) and grid[row][column]
        return (0, 0, 0, 255) if dark else (255, 255, 255, 255)

    return png(side * scale, side * scale, pixel)


def qr_file(folder, text):
    """The code as a file for the skin, or "" when the text is too long. Kodi keeps pictures by their name, so each text has its own."""
    path = os.path.join(folder, "scan-%s.png" % hashlib.sha256(text.encode()).hexdigest()[:8])
    if not os.path.exists(path):
        made = qr_png(text)
        if not made:
            return ""
        with open(path, "wb") as file:
            file.write(made)
    return path
