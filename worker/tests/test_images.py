"""The one decode: size as stored, no orientation, and the 4096 cap (D-99, D-123)."""

import numpy as np
import pytest
from fakes import jpeg

from app import images
from app.images import MAX_EDGE, DecodeError, cv2


def test_reads_width_and_height_as_stored():
    assert images.dimensions(jpeg(400, 300)) == (400, 300)


def test_an_orientation_tag_is_not_applied():
    tagged = jpeg(400, 300, orientation=6)
    # The fixture is real: OpenCV's default read turns the image a quarter turn.
    rotated = cv2.imdecode(np.frombuffer(tagged, np.uint8), cv2.IMREAD_COLOR)
    assert rotated.shape[:2] == (400, 300)

    assert images.dimensions(tagged) == (400, 300)


@pytest.mark.parametrize("data", [b"", b"not an image", jpeg(400, 300)[:600]])
def test_bytes_that_do_not_decode_fail(data):
    with pytest.raises(DecodeError):
        images.dimensions(data)


def test_an_image_over_the_longest_edge_fails():
    with pytest.raises(DecodeError, match="longest edge"):
        images.dimensions(jpeg(MAX_EDGE + 1, 10))


def test_the_longest_edge_itself_passes():
    # Written out, because the app sends photos up to exactly this edge (root invariant 9).
    assert images.dimensions(jpeg(4096, 10)) == (4096, 10)


def test_the_pixel_cap_is_set_before_opencv_loads():
    over = jpeg(MAX_EDGE + 1, MAX_EDGE + 1)
    # OpenCV itself refuses to allocate it, which only happens if the cap took effect.
    with pytest.raises(cv2.error):
        cv2.imdecode(np.frombuffer(over, np.uint8), images.DECODE_FLAGS)
    with pytest.raises(DecodeError, match="refused"):
        images.dimensions(over)


def _jpeg_with_sos_count(scans: int) -> bytes:
    """Minimal byte stream with JPEG magic bytes and `scans` SOS (FF DA) marker headers."""
    # Each SOS segment has 2-byte length = 2 (no header payload) followed by a dummy byte.
    return b"\xff\xd8\xff\xe0\x00\x02" + (b"\xff\xda\x00\x02\x00" * scans) + b"\xff\xd9"


def test_non_jpeg_bytes_are_rejected_even_when_valid_png_or_webp():
    png_ok, png_buf = cv2.imencode(".png", np.zeros((32, 32, 3), np.uint8))
    webp_ok, webp_buf = cv2.imencode(".webp", np.zeros((32, 32, 3), np.uint8))
    assert png_ok and webp_ok
    for payload in (png_buf.tobytes(), webp_buf.tobytes()):
        with pytest.raises(DecodeError, match="JPEG"):
            images.decode(payload)


def test_jpeg_with_over_32_sos_scans_is_rejected_before_decoding():
    with pytest.raises(DecodeError, match="scans"):
        images.decode(_jpeg_with_sos_count(images.MAX_JPEG_SCANS + 1))


def test_jpeg_sos_limit_allows_up_to_32_scans():
    assert images.count_jpeg_scans(_jpeg_with_sos_count(images.MAX_JPEG_SCANS)) == (
        images.MAX_JPEG_SCANS
    )


def test_decode_timeout_kills_hung_subprocess_and_next_decode_recovers(monkeypatch):
    # A helper subprocess that reads one length-prefixed frame and sleeps instead of replying.
    hang_code = "import sys, time; sys.stdin.buffer.read(4); time.sleep(10)"
    monkeypatch.setattr(images, "_DECODER_CMD", [images.sys.executable, "-c", hang_code])
    images.close_decoder()

    with pytest.raises(images.DecodeTimeoutError, match="timed out"):
        images.decode(jpeg(64, 64), timeout_s=0.2)

    # Restore the real decoder command and verify a fresh subprocess decodes normally.
    monkeypatch.undo()
    assert images.dimensions(jpeg(64, 48)) == (64, 48)
