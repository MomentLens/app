"""The worker's one image decode (D-123, D-213).

A decode is capped at 4096x4096 pixels (root invariant 9), accepts JPEG bytes only (FF D8 FF
magic bytes and at most 32 SOS scans), and runs inside a dedicated child subprocess with a 15 s
timeout so one hostile or pathological JPEG cannot block or OOM the main worker process (D-213).

OpenCV reads OPENCV_IO_MAX_IMAGE_PIXELS once, when the library loads, so this module sets it
before importing cv2. Import cv2 only through here.

Pixels are read as stored, with no EXIF orientation applied (D-99). OpenCV rotates by the tag
unless told not to.
"""

from __future__ import annotations

import atexit
import contextlib
import os
import struct
import subprocess
import sys
import threading
from pathlib import Path
from typing import BinaryIO

MAX_EDGE = 4096
JPEG_MAGIC = b"\xff\xd8\xff"
MAX_JPEG_SCANS = 32
DECODE_TIMEOUT_S = 15.0

os.environ["OPENCV_IO_MAX_IMAGE_PIXELS"] = str(MAX_EDGE * MAX_EDGE)

import cv2  # noqa: E402
import numpy as np  # noqa: E402

DECODE_FLAGS = cv2.IMREAD_COLOR | cv2.IMREAD_IGNORE_ORIENTATION

_WORKER_ROOT = Path(__file__).resolve().parents[1]
_DECODER_CMD = [sys.executable, "-m", "app.images"]

_HEADER_LEN = struct.Struct(">I")
_SHAPE = struct.Struct(">III")

# Standalone JPEG markers that carry no 2-byte length field.
_STANDALONE_MARKERS = frozenset({0x00, 0x01, 0xD0, 0xD1, 0xD2, 0xD3, 0xD4, 0xD5, 0xD6, 0xD7, 0xD8})


class DecodeError(Exception):
    """The bytes are not a valid JPEG OpenCV can decode within the cap."""

    kind = "invalid_image"


class DecodeTimeoutError(DecodeError):
    """Decoding exceeded DECODE_TIMEOUT_S and the decode subprocess was killed (D-213)."""

    kind = "decode_timeout"


def count_jpeg_scans(data: bytes) -> int:
    """Counts Start-of-Scan (FF DA) segments in a JPEG stream without false-matching APP/COM
    metadata or byte-stuffed entropy data."""
    n = len(data)
    if n < 3 or not data.startswith(JPEG_MAGIC):
        raise DecodeError("expected JPEG magic bytes (FF D8 FF)")
    pos = 2
    scans = 0
    while pos < n:
        if data[pos] != 0xFF:
            pos += 1
            continue
        while pos < n and data[pos] == 0xFF:
            pos += 1
        if pos >= n:
            break
        marker = data[pos]
        pos += 1
        if marker == 0xD9:  # EOI
            break
        if marker in _STANDALONE_MARKERS:
            continue
        if pos + 2 > n:
            break
        seg_len = (data[pos] << 8) | data[pos + 1]
        if seg_len < 2:
            raise DecodeError("malformed JPEG segment length")
        pos += seg_len
        if marker == 0xDA:  # SOS
            scans += 1
            if scans > MAX_JPEG_SCANS:
                return scans
            # Scan through entropy-coded data until the next unstuffed marker (not FF 00 or RSTn).
            while pos < n:
                idx = data.find(b"\xff", pos)
                if idx == -1 or idx + 1 >= n:
                    return scans
                nxt = data[idx + 1]
                if nxt == 0x00 or nxt == 0xFF or (0xD0 <= nxt <= 0xD7):
                    pos = idx + 2
                    continue
                pos = idx
                break
    return scans


def _decode_in_process(data: bytes) -> np.ndarray:
    """Decodes validated JPEG bytes with OpenCV inside the calling process."""
    try:
        image = cv2.imdecode(np.frombuffer(data, dtype=np.uint8), DECODE_FLAGS)
    except cv2.error as error:
        # OpenCV's assertion for an image over OPENCV_IO_MAX_IMAGE_PIXELS lands here.
        raise DecodeError(f"OpenCV refused the file: {_last_line(error)}") from None
    if image is None:
        raise DecodeError(f"OpenCV could not decode {len(data)} bytes as a JPEG")
    height, width = image.shape[:2]
    if max(width, height) > MAX_EDGE:
        raise DecodeError(f"{width}x{height} is over {MAX_EDGE}px on its longest edge")
    return image


def _read_exact(stream: BinaryIO, count: int) -> bytes:
    chunks: list[bytes] = []
    remaining = count
    while remaining > 0:
        chunk = stream.read(remaining)
        if not chunk:
            raise EOFError("unexpected EOF from decode subprocess")
        chunks.append(chunk)
        remaining -= len(chunk)
    return b"".join(chunks)


class _DecoderSubprocess:
    """Persistent child process that runs OpenCV JPEG decoding isolated from the main worker."""

    def __init__(self, cmd: list[str]) -> None:
        env = os.environ.copy()
        env["OPENCV_IO_MAX_IMAGE_PIXELS"] = str(MAX_EDGE * MAX_EDGE)
        self._proc = subprocess.Popen(
            cmd,
            cwd=str(_WORKER_ROOT),
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            env=env,
        )

    def alive(self) -> bool:
        return self._proc.poll() is None

    def close(self) -> None:
        for stream in (self._proc.stdin, self._proc.stdout):
            if stream is not None:
                with contextlib.suppress(OSError):
                    stream.close()
        if self._proc.poll() is None:
            self._proc.kill()
        with contextlib.suppress(subprocess.TimeoutExpired):
            self._proc.wait(timeout=2)

    def decode(self, data: bytes, timeout_s: float) -> np.ndarray:
        assert self._proc.stdin is not None and self._proc.stdout is not None
        stdin, stdout = self._proc.stdin, self._proc.stdout
        result: list[np.ndarray] = []
        failure: list[BaseException] = []

        def exchange() -> None:
            try:
                stdin.write(_HEADER_LEN.pack(len(data)))
                stdin.write(data)
                stdin.flush()
                status = _read_exact(stdout, 1)[0]
                if status == 0:
                    height, width, channels = _SHAPE.unpack(_read_exact(stdout, _SHAPE.size))
                    raw = _read_exact(stdout, height * width * channels)
                    arr = np.frombuffer(raw, dtype=np.uint8).reshape((height, width, channels))
                    result.append(arr.copy())
                else:
                    (msg_len,) = _HEADER_LEN.unpack(_read_exact(stdout, _HEADER_LEN.size))
                    msg = _read_exact(stdout, msg_len).decode("utf-8", errors="replace")
                    failure.append(DecodeError(msg))
            except BaseException as error:
                failure.append(error)

        thread = threading.Thread(target=exchange, name="jpeg-decode", daemon=True)
        thread.start()
        thread.join(timeout=timeout_s)
        if thread.is_alive():
            self.close()
            raise DecodeTimeoutError(f"JPEG decode timed out after {timeout_s:g}s")
        if failure:
            err = failure[0]
            if isinstance(err, DecodeError):
                raise err
            self.close()
            raise DecodeError(f"JPEG decode subprocess failed: {err}") from None
        return result[0]


_decoder_lock = threading.Lock()
_decoder: _DecoderSubprocess | None = None


def close_decoder() -> None:
    """Stops the dedicated decode subprocess if running."""
    global _decoder
    with _decoder_lock:
        if _decoder is not None:
            _decoder.close()
            _decoder = None


atexit.register(close_decoder)


def decode(data: bytes, *, timeout_s: float = DECODE_TIMEOUT_S) -> np.ndarray:
    """Validates JPEG magic bytes and SOS scan count, then decodes in the dedicated subprocess
    with a timeout (D-123, D-213)."""
    if not data.startswith(JPEG_MAGIC):
        raise DecodeError("expected JPEG magic bytes (FF D8 FF)")
    scans = count_jpeg_scans(data)
    if scans > MAX_JPEG_SCANS:
        raise DecodeError(f"JPEG has over {MAX_JPEG_SCANS} scans")

    global _decoder
    with _decoder_lock:
        if _decoder is None or not _decoder.alive():
            _decoder = _DecoderSubprocess(_DECODER_CMD)
        try:
            return _decoder.decode(data, timeout_s)
        except DecodeTimeoutError:
            _decoder = None
            raise
        except DecodeError:
            if _decoder is not None and not _decoder.alive():
                _decoder = None
            raise


def dimensions(data: bytes) -> tuple[int, int]:
    """Width and height as stored."""
    height, width = decode(data).shape[:2]
    return width, height


def _last_line(error: BaseException) -> str:
    lines = [line for line in str(error).strip().splitlines() if line.strip()]
    return lines[-1].strip() if lines else type(error).__name__


def _serve_decoder() -> None:
    """Subprocess entry point: serves length-prefixed JPEG decode requests on stdin/stdout."""
    stdin = sys.stdin.buffer
    stdout = sys.stdout.buffer
    while True:
        header = stdin.read(_HEADER_LEN.size)
        if not header:
            return
        if len(header) < _HEADER_LEN.size:
            return
        (length,) = _HEADER_LEN.unpack(header)
        try:
            data = _read_exact(stdin, length)
        except EOFError:
            return
        try:
            image = _decode_in_process(data)
        except DecodeError as error:
            msg = str(error).encode("utf-8")
            stdout.write(b"\x01")
            stdout.write(_HEADER_LEN.pack(len(msg)))
            stdout.write(msg)
            stdout.flush()
        else:
            contiguous = np.ascontiguousarray(image)
            height, width, channels = contiguous.shape
            stdout.write(b"\x00")
            stdout.write(_SHAPE.pack(height, width, channels))
            stdout.write(memoryview(contiguous))
            stdout.flush()


if __name__ == "__main__":
    _serve_decoder()
