"""Stdlib /health HTTP server for the MomentLens worker (D-123, D-213).

The worker is a pgmq consumer, not a web server. Serving /health over Python's stdlib
`http.server.ThreadingHTTPServer` drops FastAPI and uvicorn from the worker's dependency tree
while keeping the exact same contract: 200 `{"status": "ok"}` while the queue loop runs and
503 `{"status": "stopped"}` before it starts (while the model loads) and after it stops.
"""

from __future__ import annotations

import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


class HealthServerError(Exception):
    """/health could not start, most often because its port is taken."""


class HealthServer:
    """Running stdlib /health server on a daemon thread."""

    def __init__(self, httpd: ThreadingHTTPServer, thread: threading.Thread) -> None:
        self._httpd = httpd
        self._thread = thread

    @property
    def port(self) -> int:
        return int(self._httpd.server_address[1])

    def stop(self) -> None:
        self._httpd.shutdown()
        self._httpd.server_close()
        self._thread.join(timeout=2)


class _ThreadingHTTPServer(ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True


def _make_handler(loop_running: threading.Event) -> type[BaseHTTPRequestHandler]:
    class Handler(BaseHTTPRequestHandler):
        # Hide Python's version string on the loopback health endpoint.
        server_version = "momentlens-worker"
        sys_version = ""

        def do_GET(self) -> None:
            path = self.path.split("?", 1)[0]
            if path != "/health":
                self._send_json(404, {"error": "not_found"})
                return
            if loop_running.is_set():
                self._send_json(200, {"status": "ok"})
            else:
                self._send_json(503, {"status": "stopped"})

        def _send_json(self, status: int, payload: dict[str, str]) -> None:
            body = json.dumps(payload).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, format: str, *args: object) -> None:  # noqa: A002
            return

    return Handler


def start_health_server(loop_running: threading.Event, host: str, port: int) -> HealthServer:
    """Binds and serves /health on a daemon thread, returning once listening."""
    try:
        httpd = _ThreadingHTTPServer((host, port), _make_handler(loop_running))
    except OSError as error:
        raise HealthServerError(f"/health could not listen on {host}:{port}: {error}") from None

    thread = threading.Thread(target=httpd.serve_forever, name="health", daemon=True)
    thread.start()
    return HealthServer(httpd, thread)
