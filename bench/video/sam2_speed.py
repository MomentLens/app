"""S-68: how fast SAM 2.1 follows one box through a 60 s clip on a GPU (D-193, for S-74).

    S68_GPU=A10 modal deploy bench/video/sam2_speed.py
    python bench/video/sam2_speed.py < request.json     {"source": link, "box": [x1, y1, x2, y2]}

The box is in fractions of the first frame. SAM 2 loads every frame at 1024 x 1024 before it
starts, about 21 GiB for 1,800 frames, so the frames stay in main memory and not on the GPU.
CSRT, the CPU's tracker, is `pipeline.py csrt`.
"""

from __future__ import annotations

import json
import os
import resource
import subprocess
import sys
import time
from pathlib import Path

import modal

GPU = os.environ.get("S68_GPU", "L4")
APP = f"momentlens-s68-sam2-{GPU.lower()}"
SAM2 = "git+https://github.com/facebookresearch/sam2@2b90b9f5ceec907a1c18123530e92e794ad901a4"
WEIGHTS = "https://dl.fbaipublicfiles.com/segment_anything_2/092824/sam2.1_hiera_{}.pt"
CONFIGS = {"tiny": "sam2.1_hiera_t", "small": "sam2.1_hiera_s"}

app = modal.App(APP)
image = (
    modal.Image.debian_slim(python_version="3.12")
    .apt_install("ffmpeg", "git", "curl")
    .uv_pip_install("torch", "torchvision")
    .env({"SAM2_BUILD_CUDA": "0", "NVIDIA_DRIVER_CAPABILITIES": "all"})
    .uv_pip_install(SAM2, extra_options="--no-build-isolation-package sam-2")
    .run_commands(*[f"curl -fsS -o /{n}.pt {WEIGHTS.format(n)}" for n in CONFIGS])
)
# 1,800 frames of 3 x 1024 x 1024 floats, and room for the model and the frames' states.
MEMORY = 34 * 1024


@app.function(image=image, gpu=GPU, cpu=4, memory=MEMORY, timeout=900, scaledown_window=2)
def follow(source: str, box: list[float], size: str) -> dict:
    import numpy as np
    import torch
    from sam2.build_sam import build_sam2_video_predictor

    clip, folder = Path("/tmp/clip.mp4"), Path("/tmp/frames")
    folder.mkdir()
    subprocess.run(["curl", "-fsS", "-o", str(clip), source], check=True)
    begun = time.monotonic()
    frames = ["-vf", "fps=30,scale=w=1920:h=1920:force_original_aspect_ratio=decrease"]
    command = ["ffmpeg", "-v", "error", "-i", str(clip), *frames, "-q:v", "2"]
    subprocess.run([*command, str(folder / "%05d.jpg")], check=True)
    cut = time.monotonic()
    config = f"configs/sam2.1/{CONFIGS[size]}.yaml"
    predictor = build_sam2_video_predictor(config, f"/{size}.pt", device="cuda")
    with torch.inference_mode(), torch.autocast("cuda", dtype=torch.bfloat16):
        state = predictor.init_state(str(folder), offload_video_to_cpu=True)
        loaded = time.monotonic()
        shape = np.array([state["video_width"], state["video_height"]] * 2)
        predictor.add_new_points_or_box(state, 0, 1, box=np.array(box) * shape)
        count = kept = 0
        for _, _, masks in predictor.propagate_in_video(state):
            count += 1
            kept += bool((masks[0] > 0).any())
        torch.cuda.synchronize()
    done = time.monotonic()
    return {
        "model": f"sam2.1_{size}",
        "gpu": torch.cuda.get_device_name(0),
        "torch": str(torch.__version__),
        "frames": count,
        "frames_with_mask": kept,
        "stages": {
            "frames_s": round(cut - begun, 2),
            "load_s": round(loaded - cut, 2),
            "track_s": round(done - loaded, 2),
            "total_s": round(done - begun, 2),
        },
        "fps": round(count / (done - loaded), 1),
        "gpu_memory_mb": round(torch.cuda.max_memory_allocated() / 2**20),
        "peak_rss_mb": round(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024),
    }


if __name__ == "__main__":
    request = json.load(sys.stdin)
    remote = modal.Function.from_name(APP, "follow")
    sizes = list(CONFIGS)
    calls = [remote.spawn(request["source"], request["box"], size) for size in sizes]
    print(json.dumps([call.get() for call in calls]))
