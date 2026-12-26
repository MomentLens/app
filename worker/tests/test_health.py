"""Stdlib /health: no auth, no data, no FastAPI/uvicorn, 200 while the loop runs and 503 once it
stopped (D-123, D-213)."""

import json
import socket
import threading
import urllib.error
import urllib.request

import pytest

from app.health import HealthServerError, start_health_server


def get(port, path="/health"):
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(f"http://127.0.0.1:{port}{path}", timeout=5) as response:
            return response.status, json.loads(response.read())
    except urllib.error.HTTPError as error:
        return error.code, json.loads(error.read())


def test_answers_200_while_the_loop_runs_and_503_once_it_stopped():
    running = threading.Event()
    server = start_health_server(running, "127.0.0.1", 0)
    try:
        assert get(server.port) == (503, {"status": "stopped"})
        running.set()
        assert get(server.port) == (200, {"status": "ok"})
        running.clear()
        assert get(server.port) == (503, {"status": "stopped"})
        assert get(server.port, "/other") == (404, {"error": "not_found"})
    finally:
        server.stop()


def test_a_taken_port_stops_startup():
    with socket.socket() as taken:
        taken.bind(("127.0.0.1", 0))
        taken.listen()
        port = taken.getsockname()[1]
        with pytest.raises(HealthServerError):
            start_health_server(threading.Event(), "127.0.0.1", port)
