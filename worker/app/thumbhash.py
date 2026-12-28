"""A photo's thumbhash: a base64 code of 17 to 24 bytes that the app draws as a small blurry
picture until the image loads (D-191).

`encode` turns pixels into text and touches neither Postgres nor R2, so a remote machine can run
it too (D-194). Pass the pixels of the version the code describes, blur included. A code made from
the upload shows the shape of a face the file hides (root invariants 6 and 13).

The format is https://github.com/evanw/thumbhash, and this follows rgbaToThumbHash in expo-image's
src/utils/thumbhash/thumbhash.ts, which decodes it, for an opaque picture. The code holds the
average colour and the coarsest cosine waves of three channels: brightness, yellow against blue,
and red against green. Thumbhash reads red first and OpenCV stores blue first, and a mix-up gives
wrong colours with no error.
"""

from __future__ import annotations

import base64
import math

import numpy as np

from app import blur

# The format's own limit. A larger picture takes longer and gives no better code.
MAX_EDGE = 100


def encode(image: np.ndarray) -> str:
    """The thumbhash of an opaque BGR image, as base64. The input is kept."""
    small = blur.resize_long_edge(image, MAX_EDGE)
    height, width = small.shape[:2]
    blue, green, red = np.moveaxis(small.astype(np.float64) / 255, 2, 0)

    longest = max(width, height)
    across = max(1, _round(7 * width / longest))
    down = max(1, _round(7 * height / longest))
    light, light_waves, light_scale = _waves((red + green + blue) / 3, max(3, across), max(3, down))
    yellow, yellow_waves, yellow_scale = _waves((red + green) / 2 - blue, 3, 3)
    reddish, reddish_waves, reddish_scale = _waves(red - green, 3, 3)

    landscape = width > height
    head = (
        _round(63 * light)
        | _round(31.5 + 31.5 * yellow) << 6
        | _round(31.5 + 31.5 * reddish) << 12
        | _round(31 * light_scale) << 18
    )
    # Bit 23 of the head marks transparency, which a photo never has.
    tail = (
        (down if landscape else across)
        | _round(63 * yellow_scale) << 3
        | _round(63 * reddish_scale) << 9
        | landscape << 15
    )
    # Four bits a wave, the first of each pair in the low half of its byte.
    fours = [_round(15 * wave) for wave in light_waves + yellow_waves + reddish_waves]
    if len(fours) % 2:
        fours.append(0)
    pairs = zip(fours[::2], fours[1::2], strict=True)
    code = head.to_bytes(3, "little") + tail.to_bytes(2, "little")
    return base64.b64encode(code + bytes(low | high << 4 for low, high in pairs)).decode("ascii")


def _waves(channel: np.ndarray, across: int, down: int) -> tuple[float, list[float], float]:
    """The channel's average, its coarsest `across` by `down` cosine waves scaled to 0..1, and the
    largest of them, which the scaling divided by. Keeps the triangle of low frequencies."""
    height, width = channel.shape
    columns = np.cos(np.pi / width * np.outer(np.arange(across), np.arange(width) + 0.5))
    rows = np.cos(np.pi / height * np.outer(np.arange(down), np.arange(height) + 0.5))
    found = rows @ channel @ columns.T / (width * height)
    waves = [
        float(found[y, x])
        for y in range(down)
        for x in range(across)
        if (x or y) and x * down < across * (down - y)
    ]
    scale = max(abs(wave) for wave in waves)
    if scale:
        waves = [0.5 + 0.5 / scale * wave for wave in waves]
    return float(found[0, 0]), waves, scale


def _round(value: float) -> int:
    """Half up, as JavaScript rounds. Python's round() takes a half to the even number."""
    return math.floor(value + 0.5)
