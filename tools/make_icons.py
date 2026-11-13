#!/usr/bin/env python3
"""static/icon.svg 와 같은 그림의 PNG 아이콘(192, 512)을 표준 라이브러리만으로 만든다."""
import math
import struct
import zlib
from pathlib import Path

OUT = Path(__file__).resolve().parent.parent / "static"
BG, BLUE, PURPLE = (13, 17, 23), (73, 143, 255), (163, 113, 247)


def seg_dist(px, py, ax, ay, bx, by):
    dx, dy = bx - ax, by - ay
    t = max(0.0, min(1.0, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)))
    return math.hypot(px - ax - t * dx, py - ay - t * dy)


def curve(points=24):
    """icon.svg 의 보라색 곡선(3차 베지어)을 선분으로 근사."""
    p0, p1, p2, p3 = (336, 190), (336, 270), (176, 250), (176, 340)
    pts = []
    for i in range(points + 1):
        t = i / points
        u = 1 - t
        pts.append(tuple(u ** 3 * a + 3 * u * u * t * b + 3 * u * t * t * c + t ** 3 * d
                         for a, b, c, d in zip(p0, p1, p2, p3)))
    return list(zip(pts, pts[1:]))


CURVE = curve()
NODES = [((176, 140), BLUE), ((176, 372), BLUE), ((336, 180), PURPLE)]


def blend(base, color, alpha):
    return tuple(round(b + (c - b) * alpha) for b, c in zip(base, color))


def pixel(x, y):
    """512 좌표계의 한 점 색. 거리 기반 안티앨리어싱."""
    col = BG
    cover = lambda d, r: max(0.0, min(1.0, r - d + 0.5))
    col = blend(col, PURPLE, cover(min(seg_dist(x, y, *a, *b) for a, b in CURVE), 15))
    col = blend(col, BLUE, cover(seg_dist(x, y, 176, 150, 176, 362), 15))
    for (cx, cy), color in NODES:
        d = math.hypot(x - cx, y - cy)
        col = blend(col, color, cover(d, 51))
        col = blend(col, BG, cover(d, 25))
    return col


def png(size):
    scale = 512 / size
    rows = []
    for y in range(size):
        row = bytearray([0])
        for x in range(size):
            row.extend(pixel((x + 0.5) * scale, (y + 0.5) * scale))
        rows.append(bytes(row))

    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))

    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", size, size, 8, 2, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(b"".join(rows), 9)) + chunk(b"IEND", b""))


for s in (192, 512):
    (OUT / f"icon-{s}.png").write_bytes(png(s))
    print(f"icon-{s}.png")
