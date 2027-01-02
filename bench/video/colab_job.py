"""S-68's Colab side: what one Colab VM runs. bench/video.mjs writes JOB and PIPELINE above this
text and hands the whole file to `colab run` or `colab exec`, because a job is one file.

A fresh Colab VM has neither the packages nor the models, so installing them is part of its cold
start, as it would be in production. `READY` stays in the kernel, so a later `colab exec` in the
same session finds the models loaded and is a warm run.
"""

# ruff: noqa: F821 - JOB and PIPELINE are written above this text
import json
import subprocess
import sys
import time
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

if "READY" not in globals():
    READY = {}


def prepare(job: dict) -> dict:
    """Packages, models and the pipeline, once per VM. Returns the seconds each took."""
    begun = time.monotonic()
    folder = Path("/content/s68")
    folder.mkdir(exist_ok=True)
    (folder / "pipeline.py").write_text(PIPELINE)

    def fetch(item: tuple[str, str]) -> float:
        urllib.request.urlretrieve(item[1], folder / item[0])
        return time.monotonic() - begun

    # uv fetches packages side by side where pip takes them in turn, and the models come meanwhile.
    with ThreadPoolExecutor(4) as pool:
        models = [pool.submit(fetch, item) for item in job["models"].items()]
        install = ["uv", "pip", "install", "--system", "-q"]
        subprocess.run([*install, *job["packages"]], check=True, stdout=subprocess.DEVNULL)
        subprocess.run(
            [*install, "--no-deps", *job["packages_alone"]], check=True, stdout=subprocess.DEVNULL
        )
        installed = time.monotonic() - begun
        fetched = max(m.result() for m in models)
    sys.path.insert(0, str(folder))
    import pipeline

    READY.update(pipeline=pipeline, folder=folder, loaded={})
    return {"install_s": round(installed, 2), "models_fetch_s": round(fetched, 2)}


def work(job: dict) -> list[dict]:
    setup = {} if READY else prepare(job)
    pipeline = READY["pipeline"]
    results = []
    for task in job["tasks"]:
        name, first = task["models"], bool(setup) and not results
        begun = time.monotonic()
        if name not in READY["loaded"]:
            READY["loaded"][name] = pipeline.load_models(name, str(READY["folder"]), "gpu")
        loaded = time.monotonic() - begun
        result = pipeline.process(task, READY["loaded"][name])
        results.append({**result, **setup, "first": first, "load_s": round(loaded, 2)})
        # One line per clip as it ends: bench/video.mjs times each from its own clock.
        print("S68", json.dumps(results[-1]), flush=True)
        setup = {}
    return results


work(JOB)
