"""S-68's Modal side: the image, the two GPU classes, and the driver bench/video.mjs runs.

    S68_GPU=L4 modal deploy bench/video/modal_app.py  build the image, start nothing
    python bench/video/modal_app.py < request.json    send clips and time them
    modal app stop momentlens-s68-l4                  remove it

Only the clip's links go in and only numbers come back (D-194). Nothing is kept in a Modal Volume
(D-228): the models are part of the image. `timeout` ends a clip that hangs, and a container with
nothing to do is gone after SCALEDOWN seconds.
"""

from __future__ import annotations

import json
import os
import re
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import modal

# One app per GPU type, so two types can be measured side by side.
GPU = os.environ.get("S68_GPU", "L4")
# Where the GPU is, such as `ap`, and which Modal entry point its requests go through, such as
# `ap-south`. Empty is Modal's choice, which is any region and Virginia. Modal charges 1.15 times as
# much for a broad region and 1.75 times for a narrow one.
REGION, ROUTE = os.environ.get("S68_REGION"), os.environ.get("S68_ROUTE")
APP = f"momentlens-s68-{GPU.lower()}" + (f"-in-{REGION}" if REGION else "")
APP += f"-via-{ROUTE}" if ROUTE else ""
SCALEDOWN = 30
HERE = Path(__file__).resolve().parent
MODELS = HERE.parent / ".runs" / "video" / "models"

app = modal.App(APP)
image = modal.Image.debian_slim(python_version="3.14").apt_install("ffmpeg")
if modal.is_local():
    worker = (HERE.parents[1] / "worker" / "requirements.txt").read_text().splitlines()
    swapped = ("opencv-python-headless", "onnxruntime=", "psycopg", "boto", "sentry", "pydantic")
    pins = [r.split(" ;")[0] for r in worker if r and r[0] != "#" and "win32" not in r]
    pins = [r for r in pins if not r.startswith(swapped)]
    image = image.uv_pip_install("onnxruntime-gpu[cuda,cudnn]==1.32.0").uv_pip_install(
        "opencv-contrib-python-headless==5.1.0.95", *pins, extra_options="--no-deps"
    )
    for file in sorted(MODELS.glob("*.onnx")):
        image = image.add_local_file(file.resolve(), f"/models/{file.name}", copy=True)
    image = image.env({"NVIDIA_DRIVER_CAPABILITIES": "all"})
    image = image.add_local_file(HERE / "pipeline.py", "/root/pipeline.py")

shape = {
    "image": image,
    "gpu": GPU,
    "cpu": 4,
    "memory": 8192,
    "timeout": 600,
    "scaledown_window": SCALEDOWN,
    **({"region": REGION} if REGION else {}),
    **({"routing_region": ROUTE} if ROUTE else {}),
}


class Work:
    @modal.enter()
    def start(self) -> None:
        begun = time.monotonic()
        import pipeline

        self.pipeline = pipeline
        self.models = {"s86": pipeline.load_models("s86", "/models", "gpu")}
        self.enter_s = time.monotonic() - begun
        self.served = 0

    @modal.method()
    def clip(self, task: dict) -> dict:
        name = task["models"]
        if name not in self.models:
            self.models[name] = self.pipeline.load_models(name, "/models", "gpu")
        result = self.pipeline.process(task, self.models[name])
        self.served += 1
        where = {k: os.environ.get(f"MODAL_{k.upper()}") for k in ("region", "cloud_provider")}
        return {**result, **where, "first": self.served == 1, "enter_s": round(self.enter_s, 2)}

    @modal.method()
    def sweep(self, task: dict) -> list[dict]:
        self.pipeline.fetch(task["source"], Path("/tmp/clip"))
        return self.pipeline.sweep(Path("/tmp/clip"), "gpu")


@app.cls(max_containers=5, **shape)
class Five(Work):
    pass


@app.cls(max_containers=1, **shape)
class One(Work):
    pass


def drive(request: dict) -> list[dict]:
    """Sends every task at once and waits for all. Each time is from the request to its answer,
    which comes after the last file is in R2."""
    worker = modal.Cls.from_name(APP, request.get("cls", "Five"))()
    method = getattr(worker, request.get("method", "clip"))
    # The server's worker keeps its connection to Modal open, so making one is not on the clock.
    worker.hydrate()
    begun = time.monotonic()

    def one(task: dict) -> dict:
        try:
            result = method.remote(task)
        except Exception as error:  # noqa: BLE001 - a clip that fails is a result too
            # Its words go to the terminal without the clip's link, and only its type is recorded.
            print(re.sub(r"https?://\S+", "<link>", str(error))[-1500:], file=sys.stderr)
            return {"failed": type(error).__name__, "request_s": time.monotonic() - begun}
        result = {"rows": result} if isinstance(result, list) else result
        return {**result, "request_s": round(time.monotonic() - begun, 3)}

    with ThreadPoolExecutor(len(request["tasks"])) as pool:
        return list(pool.map(one, request["tasks"]))


if __name__ == "__main__":
    print(json.dumps(drive(json.load(sys.stdin))))
