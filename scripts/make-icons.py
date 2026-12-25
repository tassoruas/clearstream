#!/usr/bin/env python3
"""Render ClearStream's PNG icons without any third-party imaging library.

Rounded gradient tile + five waveform bars, supersampled and box-filtered per size.
"""
from __future__ import annotations

import math
import struct
import zlib
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "icons"
SIZES = (16, 32, 48, 128)
SS = 8

STOPS = (
    (0.00, (0x67, 0xF5, 0xCE)),
    (0.52, (0x35, 0xDB, 0xBC)),
    (1.00, (0x3B, 0x82, 0xF6)),
)

BARS_5 = (
    # centre x, height, width  (in 128-unit coordinates)
    (34.0, 28.0, 10.5),
    (49.0, 46.0, 10.5),
    (64.0, 64.0, 10.5),
    (79.0, 44.0, 10.5),
    (94.0, 26.0, 10.5),
)

# At 16–32 px the five-bar glyph collapses into picket-fence aliasing, so the
# small sizes use a bolder three-bar waveform instead.
BARS_3 = (
    (40.0, 34.0, 15.0),
    (64.0, 64.0, 15.0),
    (88.0, 32.0, 15.0),
)


def lerp(a: float, b: float, t: float) -> float:
    return a + (b - a) * t


def gradient(t: float) -> tuple[int, int, int]:
    t = max(0.0, min(1.0, t))
    for i in range(len(STOPS) - 1):
        t0, c0 = STOPS[i]
        t1, c1 = STOPS[i + 1]
        if t <= t1:
            f = (t - t0) / (t1 - t0)
            return tuple(int(round(lerp(c0[k], c1[k], f))) for k in range(3))  # type: ignore[return-value]
    return STOPS[-1][1]


def in_round_rect(x: float, y: float, x0: float, y0: float, x1: float, y1: float, r: float) -> bool:
    if x < x0 or x > x1 or y < y0 or y > y1:
        return False
    cx = min(max(x, x0 + r), x1 - r)
    cy = min(max(y, y0 + r), y1 - r)
    return (x - cx) ** 2 + (y - cy) ** 2 <= r * r


def render(size: int) -> list[list[tuple[int, int, int, int]]]:
    """Render an icon at size*SS, then box-filter down to size."""
    n = size * SS
    scale = 128.0 / n
    tile0, tile1, tile_r = 2.0, 126.0, 28.0
    bars = BARS_3 if size <= 32 else BARS_5
    out: list[list[tuple[int, int, int, int]]] = []
    for oy in range(size):
        row: list[tuple[int, int, int, int]] = []
        for ox in range(size):
            rs = gs = bs = a_sum = 0
            count = 0
            for sy in range(SS):
                y = (oy * SS + sy + 0.5) * scale
                for sx in range(SS):
                    x = (ox * SS + sx + 0.5) * scale
                    count += 1
                    if not in_round_rect(x, y, tile0, tile0, tile1, tile1, tile_r):
                        continue
                    # Diagonal gradient with a soft highlight toward the top-left.
                    t = (x + y - 2 * tile0) / (2 * (tile1 - tile0))
                    r, g, b = gradient(t)
                    hl = max(0.0, 1.0 - math.hypot(x - 38, y - 28) / 95.0) * 0.16
                    r = int(round(lerp(r, 255, hl)))
                    g = int(round(lerp(g, 255, hl)))
                    b = int(round(lerp(b, 255, hl)))
                    # Waveform bars in the popup's brand ink colour.
                    for cx, height, width in bars:
                        if in_round_rect(x, y, cx - width / 2, 64 - height / 2, cx + width / 2, 64 + height / 2, width / 2):
                            r, g, b = 0x06, 0x23, 0x1C
                            break
                    rs += r
                    gs += g
                    bs += b
                    a_sum += 255
            if a_sum == 0:
                row.append((0, 0, 0, 0))
            else:
                covered = a_sum // 255
                row.append((rs // covered, gs // covered, bs // covered, a_sum // count))
        out.append(row)
    return out


def write_png(path: Path, pixels: list[list[tuple[int, int, int, int]]]) -> None:
    height = len(pixels)
    width = len(pixels[0])
    raw = bytearray()
    for row in pixels:
        raw.append(0)
        for r, g, b, a in row:
            raw.extend((r, g, b, a))

    def chunk(tag: bytes, data: bytes) -> bytes:
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)

    png = b"\x89PNG\r\n\x1a\n"
    png += chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0))
    png += chunk(b"IDAT", zlib.compress(bytes(raw), 9))
    png += chunk(b"IEND", b"")
    path.write_bytes(png)


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    for size in SIZES:
        path = OUT / f"icon{size}.png"
        write_png(path, render(size))
        print(f"wrote {path.relative_to(ROOT)} ({size}x{size})")


if __name__ == "__main__":
    main()
