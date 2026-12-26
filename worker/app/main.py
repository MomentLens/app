"""MomentLens AI worker.

A pgmq consumer, not a web server (Handbook §6). The queue loop runs on the main thread
(app/loop.py). The only HTTP surface is /health, served by stdlib `app/health.py` on a side
thread, so a human or deploy check on the box can tell whether the loop is running (hb §13.3.3,
D-213).

When the loop dies the process exits, and systemd's Restart=always brings it back. SIGTERM, which
`systemctl stop` and a deploy send, lets the job in progress finish first (D-123).
"""

from __future__ import annotations

import logging
import signal
import sys
import threading
from types import FrameType

import sentry_sdk

# First of the app imports: app.images sets OpenCV's pixel cap before cv2 loads, and app.ai loads
# cv2 through insightface. OpenCV reads the cap only on that first load.
import app.images  # noqa: F401
from app import config
from app.ai import model
from app.db import Store
from app.health import HealthServerError, start_health_server
from app.jobs import REGISTRY, retention, run_setup_hooks
from app.loop import Worker
from app.storage import Storage

# nginx proxies the API and nothing else, so the worker stays on loopback.
HOST = "127.0.0.1"
PORT = 8000

log = logging.getLogger("momentlens.worker")


def init_sentry(settings: config.Settings) -> None:
    """Sentry for archived messages and nothing else (D-123), off without WORKER_SENTRY_DSN."""
    if not settings.worker_sentry_dsn:
        log.info("Sentry is off, because WORKER_SENTRY_DSN is unset")
        return
    sentry_sdk.init(
        dsn=settings.worker_sentry_dsn,
        environment=settings.sentry_environment,
        # sentry-sdk 3 replaced send_default_pii with data_collection.
        data_collection={"user_info": False},
        # No automatic capture of logs, uncaught errors or threads. app/loop.py reports each
        # archive itself.
        default_integrations=False,
        auto_enabling_integrations=False,
    )


def main() -> int:
    """Entry point for `python -m app.main`, which is what systemd runs. Returns the exit code."""
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")

    try:
        config.load_env_file()
        settings = config.load()
    except config.ConfigError as error:
        log.error("cannot start: %s", error)
        return 1
    init_sentry(settings)

    stop = threading.Event()

    def request_stop(signum: int, _frame: FrameType | None) -> None:
        log.info("%s received, stopping after the job in progress", signal.Signals(signum).name)
        stop.set()

    signal.signal(signal.SIGTERM, request_stop)
    signal.signal(signal.SIGINT, request_stop)

    loop_running = threading.Event()
    try:
        health_server = start_health_server(loop_running, HOST, PORT)
    except HealthServerError as error:
        log.error("cannot start: %s", error)
        return 1

    # A SIGTERM that came while /health started skips the load, which takes seconds on the VM.
    if stop.is_set():
        log.info("worker stopped before its loop started")
        health_server.stop()
        return 0
    # /health answers 503 through the load, so deploy.sh's 200 means the model is warm (D-169).
    try:
        model.load()
    except model.ModelMissingError as error:
        log.error("cannot start: %s", error)
        health_server.stop()
        return 1
    except Exception:
        log.exception("cannot start: the InsightFace model did not load")
        health_server.stop()
        return 1

    try:
        run_setup_hooks()
    except Exception:
        log.exception("cannot start: a job's setup hook failed")
        health_server.stop()
        return 1
    # The signal handler can only set `stop` while the load holds the main thread, so a SIGTERM
    # sent during it is honoured here, before the loop reads anything.
    if stop.is_set():
        log.info("worker stopped before its loop started")
        health_server.stop()
        return 0
    store = Store(settings.database_url)
    storage = Storage.from_settings(settings)
    worker = Worker(
        store,
        storage,
        REGISTRY,
        stop,
        startup_sweep=lambda: retention.run_startup_sweep(store, storage),
    )

    code = 0
    loop_running.set()
    log.info("worker started, /health on http://%s:%s, jobs: %s", HOST, PORT, " ".join(REGISTRY))
    try:
        worker.run()
    except Exception:
        log.exception("the queue loop died, exiting so systemd restarts the worker")
        code = 1
    finally:
        loop_running.clear()
        health_server.stop()
        app.images.close_decoder()
        store.close()
        sentry_sdk.flush(timeout=5)
    log.info("worker stopped")
    return code


if __name__ == "__main__":
    sys.exit(main())
