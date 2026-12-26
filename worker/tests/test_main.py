"""main(): Sentry from WORKER_SENTRY_DSN only, one event per archived message, and the start
order that keeps /health at 503 until the model is loaded and warm (D-123, D-169)."""

import os
import signal
import subprocess
import sys
import urllib.error
import urllib.request
from pathlib import Path
from uuid import uuid4

import numpy as np
import pytest
import sentry_sdk
from insightface.model_zoo import model_zoo
from insightface.utils import storage

from app import config, loop, main
from app.images import MAX_EDGE, DecodeError, cv2

SETTINGS = {
    "database_url": "postgresql://user@host:5432/postgres",
    "r2_account_id": "account",
    "r2_access_key_id": "key",
    "r2_secret_access_key": "secret",
    "r2_bucket": "bucket",
}


@pytest.fixture
def inits(monkeypatch):
    calls = []
    monkeypatch.setattr(sentry_sdk, "init", lambda **kwargs: calls.append(kwargs))
    return calls


def test_sentry_stays_off_without_the_workers_dsn(inits, monkeypatch):
    monkeypatch.setenv("SENTRY_DSN", "https://the-api@sentry.example/1")
    main.init_sentry(config.Settings(**SETTINGS))
    assert inits == []


def test_sentry_starts_from_the_workers_dsn_with_nothing_automatic(inits):
    settings = config.Settings(
        **SETTINGS, worker_sentry_dsn="https://worker@sentry.example/2", sentry_environment="local"
    )
    main.init_sentry(settings)
    assert inits == [
        {
            "dsn": "https://worker@sentry.example/2",
            "environment": "local",
            "data_collection": {"user_info": False},
            "default_integrations": False,
            "auto_enabling_integrations": False,
        }
    ]


def test_the_installed_sentry_sdk_accepts_every_option_the_worker_passes():
    # The test above replaces sentry_sdk.init, so it cannot see an option the installed SDK
    # dropped. sentry-sdk 3 removed send_default_pii, and init raised TypeError at startup.
    settings = config.Settings(
        **SETTINGS, worker_sentry_dsn="https://worker@sentry.example/2", sentry_environment="local"
    )
    try:
        main.init_sentry(settings)
        options = sentry_sdk.get_client().options
        assert options["data_collection"]["user_info"] is False
        assert options["default_integrations"] is False
    finally:
        sentry_sdk.get_client().close()
        sentry_sdk.init()


def test_a_setup_hook_that_raises_stops_the_start(monkeypatch, caplog):
    monkeypatch.setattr(config, "load_env_file", lambda: None)
    monkeypatch.setattr(config, "load", lambda: config.Settings(**SETTINGS))
    monkeypatch.setattr(main.signal, "signal", lambda *_args: None)

    class StubHealth:
        port = 0

        def stop(self):
            pass

    monkeypatch.setattr(main, "start_health_server", lambda *_args: StubHealth())
    monkeypatch.setattr(main.model, "load", lambda: None)

    def broken_hook():
        raise RuntimeError("the model file is missing")

    monkeypatch.setattr(main, "run_setup_hooks", broken_hook)

    assert main.main() == 1
    assert any(
        r.levelname == "ERROR" and r.getMessage().startswith("cannot start") for r in caplog.records
    )


@pytest.fixture
def sent(monkeypatch):
    calls = []
    monkeypatch.setattr(
        sentry_sdk, "capture_message", lambda text, level=None: calls.append(("message", text))
    )
    monkeypatch.setattr(
        sentry_sdk, "capture_exception", lambda error: calls.append(("error", error))
    )
    return calls


def report(**overrides):
    loop.report_archive(
        **{
            "kind": "failed",
            "job": "blur_region",
            "msg_id": 7,
            "media_id": uuid4(),
            "read_ct": 3,
            "reason": "failed 3 tries",
        }
        | overrides
    )


def test_an_archive_with_a_known_cause_is_one_message(sent):
    report(error=DecodeError("not an image"))
    assert len(sent) == 1 and sent[0][0] == "message"
    assert "blur_region" in sent[0][1]


def test_an_archive_from_a_bug_carries_its_exception(sent):
    bug = KeyError("width")
    report(error=bug)
    assert sent == [("error", bug)]


# --- Start order: /health 503 while the model loads, then setup hooks, then the loop (D-169) ---


class FakeWorker:
    runs = 0
    startup_sweeps: list = []

    def __init__(self, *args, **kwargs):
        FakeWorker.startup_sweeps.append(kwargs.get("startup_sweep"))

    def run(self):
        FakeWorker.runs += 1


class FakeStore:
    def __init__(self, *args):
        pass

    def close(self):
        pass


@pytest.fixture
def start(monkeypatch):
    """Runs main() with fakes for everything after the model, /health on a free port.

    Returns the recorded signal handlers and the /health server, filled in once main() starts it.
    """
    monkeypatch.setattr(config, "load_env_file", lambda: None)
    monkeypatch.setattr(config, "load", lambda: config.Settings(**SETTINGS))
    handlers = {}
    monkeypatch.setattr(main.signal, "signal", lambda sig, fn: handlers.__setitem__(sig, fn))
    monkeypatch.setattr(main, "PORT", 0)
    servers = []
    real_start = main.start_health_server

    def start_and_keep(*args):
        server = real_start(*args)
        servers.append(server)
        return server

    monkeypatch.setattr(main, "start_health_server", start_and_keep)
    monkeypatch.setattr(main, "Worker", FakeWorker)
    monkeypatch.setattr(main, "Store", FakeStore)
    monkeypatch.setattr(main.Storage, "from_settings", lambda settings: None)
    FakeWorker.runs = 0
    FakeWorker.startup_sweeps = []
    yield handlers, servers
    for server in servers:
        server.stop()


def health_status(server):
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(f"http://127.0.0.1:{server.port}/health", timeout=5) as response:
            return response.status
    except urllib.error.HTTPError as error:
        return error.code


def test_health_answers_503_while_the_model_loads(start, monkeypatch):
    _handlers, servers = start
    seen = []
    monkeypatch.setattr(main.model, "load", lambda: seen.append(health_status(servers[0])))

    assert main.main() == 0
    assert seen == [503]
    assert FakeWorker.runs == 1


def test_the_model_loads_before_the_setup_hooks(start, monkeypatch):
    order = []
    monkeypatch.setattr(main.model, "load", lambda: order.append("model"))
    monkeypatch.setattr(main, "run_setup_hooks", lambda: order.append("hooks"))

    assert main.main() == 0
    assert order == ["model", "hooks"]


def test_sigterm_during_the_load_reads_nothing_from_the_queue(start, monkeypatch):
    handlers, servers = start
    seen = []

    def load_then_stop():
        seen.append(health_status(servers[0]))
        handlers[signal.SIGTERM](signal.SIGTERM, None)

    monkeypatch.setattr(main.model, "load", load_then_stop)

    assert main.main() == 0
    assert FakeWorker.runs == 0
    assert seen == [503]


def test_sigterm_before_the_load_skips_it(start, monkeypatch):
    handlers, _servers = start
    started = main.start_health_server

    def start_then_stop(*args):
        server = started(*args)
        handlers[signal.SIGTERM](signal.SIGTERM, None)
        return server

    def refuse():
        raise AssertionError("the model loaded after SIGTERM")

    monkeypatch.setattr(main, "start_health_server", start_then_stop)
    monkeypatch.setattr(main.model, "load", refuse)

    assert main.main() == 0
    assert FakeWorker.runs == 0


def test_a_missing_model_file_exits_1_without_a_download(start, monkeypatch, tmp_path, caplog):
    _handlers, _servers = start
    monkeypatch.setattr(main.model, "model_dir", lambda: tmp_path / "buffalo_l")

    def refuse(*args, **kwargs):
        raise AssertionError(f"a download was attempted: {args}")

    monkeypatch.setattr(storage, "download_file", refuse)
    monkeypatch.setattr(model_zoo, "download_onnx", refuse)

    assert main.main() == 1
    assert FakeWorker.runs == 0
    errors = [r.getMessage() for r in caplog.records if r.levelname == "ERROR"]
    assert any("cannot start" in e and "det_10g.onnx" in e for e in errors)


def test_a_model_file_that_does_not_open_exits_1(start, monkeypatch, caplog):
    def corrupt():
        raise RuntimeError("[ONNXRuntimeError] : 7 : INVALID_PROTOBUF")

    monkeypatch.setattr(main.model, "load", corrupt)

    assert main.main() == 1
    assert FakeWorker.runs == 0
    assert any(
        r.levelname == "ERROR" and r.getMessage().startswith("cannot start") for r in caplog.records
    )


def test_the_pixel_cap_applies_in_a_worker_started_from_app_main(tmp_path):
    """conftest imports app.images first, which hides the order app.main loads modules in, so a
    fresh interpreter imports app.main alone. insightface loads cv2, and OpenCV reads its pixel cap
    only on that first load: if app.ai comes first, an oversized image decodes in full and fails
    only on the edge check, after the memory is spent."""
    ok, buffer = cv2.imencode(".jpg", np.zeros((MAX_EDGE + 1, MAX_EDGE + 1, 3), np.uint8))
    assert ok
    over = tmp_path / "over.jpg"
    over.write_bytes(buffer.tobytes())
    script = (
        "import sys\n"
        "import app.main\n"
        "from app.images import DecodeError, decode\n"
        "try:\n"
        "    decode(open(sys.argv[1], 'rb').read())\n"
        "except DecodeError as error:\n"
        "    print(error)\n"
    )
    # app.images set the cap in this process's environment; the child must not inherit it.
    env = {k: v for k, v in os.environ.items() if k != "OPENCV_IO_MAX_IMAGE_PIXELS"}
    result = subprocess.run(
        [sys.executable, "-c", script, str(over)],
        cwd=Path(__file__).resolve().parents[1],
        env=env,
        capture_output=True,
        text=True,
        timeout=120,
        check=True,
    )

    assert result.stdout.startswith("OpenCV refused the file"), result.stdout


def test_main_wires_startup_sweep_into_worker(start, monkeypatch):
    monkeypatch.setattr(main.model, "load", lambda: None)
    assert main.main() == 0
    assert len(FakeWorker.startup_sweeps) == 1 and callable(FakeWorker.startup_sweeps[0])
