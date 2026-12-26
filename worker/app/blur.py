"""Blurring part of a photo, and the files the worker cuts from the result (D-65, D-171, D-212).

Every file the worker writes for a photo comes through here, so every regeneration blurs at the
same strength (root invariant 6). The strength is set by the area's shorter side: shrink the area
until that side is 4 pixels, scale it back up, then box-blur with a kernel one cell wide, where a
cell is the shorter side divided by 4. Shrinking with area averaging throws the detail away,
which a light Gaussian pass would not (D-65, D-212).

A blur region covers exactly the rectangle drawn, rounded outward to whole pixels. Its fractions
are of the stored image, read as stored with no orientation applied (D-99).

A face is blurred over an ellipse, never its bare box, because a tight detector box leaves hair,
ears and jawline showing (spec §4.11.4.3). The box grows 40% in each dimension about its centre,
the top of the 30 to 40% range because a missed face is the costly failure. The ellipse inscribed
in that grown box is what gets blurred, cut off where it passes the image's edge. Centring it on
the face rather than on the box after clamping keeps a face at the photo's border covered right
up to the edge (Ukasha at S-21's build, 2026-11-25). The strength comes from the part of the grown
box inside the image, by the same rule as a region.
"""

from __future__ import annotations

import math
from collections.abc import Iterable
from typing import Protocol

import numpy as np

from app.images import cv2

# Cells across the blurred area's shorter side (D-171, amended by D-212).
CELLS = 4
JPEG_QUALITY = 90
WEBP_QUALITY = 80
# The thumbnail's long edge (600 px WebP) and viewer display file's long edge (2048 px JPEG,
# D-213, matching packages/shared-types/src/media.ts).
THUMB_EDGE = 600
DISPLAY_EDGE = 2048
# How much a face's box grows in each dimension, about its centre, before the ellipse (arch §5).
FACE_GROWTH = 0.4


class Fractions(Protocol):
    """A rectangle as fractions of the image: a manual_blur_region row or a face's detector box."""

    x: float
    y: float
    width: float
    height: float


class EncodeError(Exception):
    """OpenCV could not encode the output."""


def pixel_rect(rect: Fractions, width: int, height: int) -> tuple[int, int, int, int]:
    """The rectangle in pixels as (x0, y0, x1, y1), end exclusive, rounded outward and clamped.

    A rectangle thinner than a pixel still covers one, so nothing drawn is ever left out.
    """
    x0 = min(max(0, math.floor(rect.x * width)), width - 1)
    y0 = min(max(0, math.floor(rect.y * height)), height - 1)
    x1 = min(width, max(math.ceil((rect.x + rect.width) * width), x0 + 1))
    y1 = min(height, max(math.ceil((rect.y + rect.height) * height), y0 + 1))
    return x0, y0, x1, y1


def blur_area(image: np.ndarray, x0: int, y0: int, x1: int, y1: int) -> None:
    """Blurs image[y0:y1, x0:x1] in place at D-171's strength."""
    area = image[y0:y1, x0:x1]
    h, w = area.shape[:2]
    short = min(w, h)
    if short < CELLS:
        # The area cannot shrink to 4 pixels, so it becomes one cell: its average colour. The
        # literal rule would leave it unchanged (Ukasha at S-19a's build, 2026-11-20).
        area[:] = np.round(area.reshape(-1, area.shape[2]).mean(axis=0)).astype(image.dtype)
        return
    cell = short / CELLS
    small = cv2.resize(
        area,
        (max(1, round(w / cell)), max(1, round(h / cell))),
        interpolation=cv2.INTER_AREA,
    )
    smeared = cv2.resize(small, (w, h), interpolation=cv2.INTER_LINEAR)
    kernel = max(1, round(cell))
    area[:] = cv2.blur(smeared, (kernel, kernel))


def blur_face(image: np.ndarray, face: Fractions) -> None:
    """Blurs one face in place: the ellipse inscribed in its box grown by FACE_GROWTH."""
    height, width = image.shape[:2]
    cx = (face.x + face.width / 2) * width
    cy = (face.y + face.height / 2) * height
    rx = face.width * (1 + FACE_GROWTH) / 2 * width
    ry = face.height * (1 + FACE_GROWTH) / 2 * height
    # The grown box in whole pixels, clamped, never empty.
    x0 = min(max(0, math.floor(cx - rx)), width - 1)
    y0 = min(max(0, math.floor(cy - ry)), height - 1)
    x1 = min(width, max(math.ceil(cx + rx), x0 + 1))
    y1 = min(height, max(math.ceil(cy + ry), y0 + 1))

    blurred = image[y0:y1, x0:x1].copy()
    blur_area(blurred, 0, 0, x1 - x0, y1 - y0)
    # A pixel is inside when its centre is. A hard edge: no feathering for a face to show through.
    ys, xs = np.ogrid[y0:y1, x0:x1]
    inside = ((xs + 0.5 - cx) / rx) ** 2 + ((ys + 0.5 - cy) / ry) ** 2 <= 1
    # A face under a pixel across still covers the pixel holding its centre, as a region does.
    inside[min(max(int(cy), y0), y1 - 1) - y0, min(max(int(cx), x0), x1 - 1) - x0] = True
    image[y0:y1, x0:x1][inside] = blurred[inside]


def apply(
    image: np.ndarray, faces: Iterable[Fractions], regions: Iterable[Fractions]
) -> np.ndarray:
    """A copy of the image with every face blurred, then every region on top, each in the order
    given. The input is kept. Every file the worker writes comes from here (root invariant 6)."""
    out = image.copy()
    height, width = out.shape[:2]
    for face in faces:
        blur_face(out, face)
    for region in regions:
        blur_area(out, *pixel_rect(region, width, height))
    return out


def apply_regions(image: np.ndarray, regions: Iterable[Fractions]) -> np.ndarray:
    """A copy of the image with every region blurred and no face."""
    return apply(image, (), regions)


def encode_full(image: np.ndarray) -> bytes:
    """The public file: JPEG at quality 90, at the stored size."""
    return _encode(".jpg", image, [cv2.IMWRITE_JPEG_QUALITY, JPEG_QUALITY])


def _resize_long_edge(image: np.ndarray, max_edge: int) -> np.ndarray:
    """Shrinks `image` so its longest edge is `max_edge`, never enlarging."""
    height, width = image.shape[:2]
    scale = max_edge / max(width, height)
    if scale < 1:
        # Halve while at least twice the target is left, then resize the rest of the way. An exact
        # half is a fast path in OpenCV: a 12 MP photo took 7 ms instead of 62.
        while max(image.shape[:2]) >= max_edge * 4:
            half = (max(1, image.shape[1] // 2), max(1, image.shape[0] // 2))
            image = cv2.resize(image, half, interpolation=cv2.INTER_AREA)
        image = cv2.resize(
            image,
            (max(1, round(width * scale)), max(1, round(height * scale))),
            interpolation=cv2.INTER_AREA,
        )
    return image


def display(image: np.ndarray) -> bytes:
    """The 2048 px viewer display file: JPEG at quality 90, 2048 pixels on the long edge, never
    enlarged (D-213). Pass the blurred image."""
    return _encode(
        ".jpg",
        _resize_long_edge(image, DISPLAY_EDGE),
        [cv2.IMWRITE_JPEG_QUALITY, JPEG_QUALITY],
    )


def thumbnail(image: np.ndarray) -> bytes:
    """The public thumbnail: WebP at quality 80, 600 pixels on the long edge, never enlarged
    (D-213).

    Pass the blurred image. A thumbnail is cut from the blurred output and never blurred
    separately at its own size (arch §5).
    """
    return _encode(
        ".webp",
        _resize_long_edge(image, THUMB_EDGE),
        [cv2.IMWRITE_WEBP_QUALITY, WEBP_QUALITY],
    )


def _encode(ext: str, image: np.ndarray, params: list[int]) -> bytes:
    ok, buffer = cv2.imencode(ext, image, params)
    if not ok:
        raise EncodeError(f"OpenCV could not encode {image.shape[1]}x{image.shape[0]} as {ext}")
    return buffer.tobytes()
