"""S-68's spike: one clip in, N+1 blurred HEVC files out, with the time each stage took (D-193).

The same file runs on Modal, on Colab, on the dev server and on a Mac. It measures the work S-73
will do. It does not prove that the blur is right: S-73's tests do that.

    python pipeline.py run < task.json             one clip, the result as JSON on the last line
    python pipeline.py sweep clip.mp4 gpu|cpu      encoder settings against each other
    python pipeline.py coverage every.npz kth.npz  how many faces a Kth-frame run still covers
    python pipeline.py csrt clip.mp4 x1,y1,x2,y2   the CPU's tracker on one box, in fractions

A task is {source, outputs, subjects, device, models, model_dir, every, encoder}. `source` is a
local path or a presigned GET. `outputs` maps a file's name (public.mp4, subject1.mp4, tracks.npz,
and a .webp poster for each .mp4) to a local path or a presigned PUT. The machine holds no
database or R2 credential (D-194), and no link is ever put in the result (invariant 3).
"""

from __future__ import annotations

import json
import math
import os
import queue
import resource
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request
from collections import deque
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from pathlib import Path

import cv2
import numpy as np

FPS = 30
LONG_EDGE = 1920
DETECTION_SCORE = 0.5  # arch §6
# arch §6, Unknown clustering. Provisional and never measured on S-86's models (D-182).
JOIN_THRESHOLD = 0.50
# Tracker settings of this spike, not similarity thresholds.
SAME_FACE_IOU = 0.3
LOST_AFTER = 15
SCENE_CUT = 30.0
FACES_PER_TRACK = 5
# worker/app/blur.py's strength and growth, so the work timed is the work S-73 does.
CELLS = 4
FACE_GROWTH = 0.4
# What each machine does the work with: ONNX Runtime's provider, ffmpeg's decoder, and the encoder.
PROVIDERS = {
    "gpu": "CUDAExecutionProvider",
    "mac": "CoreMLExecutionProvider",
    "cpu": "CPUExecutionProvider",
}
DECODERS = {"gpu": ["-hwaccel", "cuda"], "mac": ["-hwaccel", "videotoolbox"], "cpu": []}
ENCODERS = {
    "gpu": ["-c:v", "hevc_nvenc", "-preset", "p1", "-rc", "vbr", "-cq", "30", "-b:v", "0"],
    "cpu": ["-c:v", "libx265", "-preset", "ultrafast", "-crf", "24", "-x265-params", "log-level=1"],
    "mac": ["-c:v", "hevc_videotoolbox", "-prio_speed", "1", "-b:v", "7M"],
}


# Named, because Colab's Python 3.13 needs the brackets that ruff takes away for 3.14.
NO_GPU = (OSError, ValueError, IndexError, subprocess.CalledProcessError)
GPU_LOCK = threading.Lock()


class WrongDevice(RuntimeError):
    """A GPU was asked for and the CPU did the work, so the time would be wrong."""


# --- The clip: links, probing, decoding -----------------------------------------------------------


def fetch(source: str, path: Path) -> None:
    if not source.startswith("https:"):
        shutil.copyfile(source, path)
        return
    with urllib.request.urlopen(source, timeout=60) as response, path.open("wb") as file:
        shutil.copyfileobj(response, file, 1 << 20)


def store(path: Path, target: str) -> None:
    if not target.startswith("https:"):
        Path(target).parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(path, target)
        return
    types = {".mp4": "video/mp4", ".webp": "image/webp"}
    with path.open("rb") as file:
        headers = {
            "Content-Length": str(path.stat().st_size),
            "Content-Type": types.get(path.suffix, "application/octet-stream"),
        }
        request = urllib.request.Request(target, data=file, method="PUT", headers=headers)
        urllib.request.urlopen(request, timeout=300).close()


def probe(path: Path) -> dict:
    entries = "stream=width,height,color_transfer:stream_side_data=rotation:format=duration"
    command = ["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", entries]
    found = json.loads(subprocess.check_output([*command, "-of", "json", str(path)]))
    stream = found["streams"][0]
    width, height = stream["width"], stream["height"]
    # ffmpeg turns the pixels upright as it decodes, so the sizes below are the upright ones.
    turn = next((s["rotation"] for s in stream.get("side_data_list", []) if "rotation" in s), 0)
    if int(turn) % 180:
        width, height = height, width
    scale = min(1.0, LONG_EDGE / max(width, height))
    return {
        "width": round(width * scale / 2) * 2,
        "height": round(height * scale / 2) * 2,
        "seconds": float(found["format"]["duration"]),
        "hdr": stream.get("color_transfer") in ("arib-std-b67", "smpte2084"),
    }


def decode_command(path: Path, info: dict, device: str) -> list[str]:
    filters = [f"fps={FPS}", f"scale={info['width']}:{info['height']}"]
    if info["hdr"]:
        filters += [
            "zscale=t=linear:npl=100",
            "format=gbrpf32le",
            "tonemap=hable",
            "zscale=p=bt709:t=bt709:m=bt709:r=tv",
        ]
    chain = ",".join([*filters, "format=yuv420p"])
    command = [
        "ffmpeg",
        "-v",
        "error",
        "-nostdin",
        *DECODERS[device],
        "-i",
        str(path),
        "-map",
        "0:v:0",
    ]
    return [*command, "-vf", chain, "-f", "rawvideo", "-"]


def frames(path: Path, info: dict, device: str):
    """Every frame as yuv420p, upright, at a constant 30 a second, read ahead on a thread."""
    width, height = info["width"], info["height"]
    size = width * height * 3 // 2
    process = subprocess.Popen(decode_command(path, info, device), stdout=subprocess.PIPE)
    ahead: queue.Queue = queue.Queue(maxsize=16)
    stop = threading.Event()

    def read() -> None:
        while not stop.is_set():
            buffer = np.empty(size, np.uint8)
            got, view = 0, memoryview(buffer)
            while got < size and (n := process.stdout.readinto(view[got:])):
                got += n
            ahead.put(buffer.reshape(height * 3 // 2, width) if got == size else None)
            if got < size:
                return

    reader = threading.Thread(target=read, daemon=True)
    reader.start()
    try:
        while (frame := ahead.get()) is not None:
            yield frame
        if process.wait() != 0:
            raise RuntimeError("ffmpeg could not decode the clip")
    finally:
        stop.set()
        process.kill()
        process.stdout.close()


# --- Faces ----------------------------------------------------------------------------------------


@dataclass
class Models:
    passes: list
    edges: tuple[int, ...]
    recognizer: object
    name: str
    frames: dict = field(default_factory=dict)  # the GPU's detector for each frame shape
    build: object = None

    def ready(self, height: int, width: int) -> None:
        if not self.passes and (height, width) not in self.frames:
            self.frames[height, width] = self.build((height, width))

    def providers(self) -> dict[str, str]:
        return {
            "detector": [*self.passes, *self.frames.values()][0].session.get_providers()[0],
            "recognizer": self.recognizer.session.get_providers()[0],
        }


def load_models(name: str, folder: str, device: str) -> Models:
    """`buffalo_l` as the worker runs it, or `s86`: SCRFD-500M at 640 and 1600 and EdgeFace."""
    import onnxruntime as ort
    from insightface.model_zoo import model_zoo
    from insightface.model_zoo.arcface_onnx import ArcFaceONNX

    ort.set_default_logger_severity(3)
    if device == "gpu":
        ort.preload_dlls()
        one_at_a_time(ort)
    wanted = PROVIDERS[device]
    options = ort.SessionOptions()
    if name == "buffalo_l":
        finder, edges, file = "det_10g.onnx", (640,), "w600k_r50.onnx"
    elif name == "s86":
        finder, edges, file = "det_500m.onnx", (640, 1600), "edgeface_base.onnx"
    else:
        raise ValueError(f"No models called {name}")
    finder = Path(folder) / finder
    passes, shapes = [], {}

    def build(shape: tuple[int, int]) -> FrameDetector:
        # Trying every cuDNN kernel first adds a second to a cold start and wins nothing here.
        search = {"cudnn_conv_algo_search": "HEURISTIC"}
        return FrameDetector(finder, edges, *shape, ort, options, [(wanted, search)])

    if device == "gpu":
        for shape in ((1080, 1920), (1920, 1080)):
            shapes[shape] = build(shape)
    elif device == "mac":
        # The Neural Engine runs the older NeuralNetwork format 3 to 4 times as fast as MLProgram.
        engine = {"ModelFormat": "NeuralNetwork", "MLComputeUnits": "CPUAndNeuralEngine"}
        for edge in edges:
            one = model_zoo.get_model(str(finder), providers=[(wanted, engine)])
            for shape in ((1080, 1920), (1920, 1080)):
                size = fitted(edge, *shape)[2:]
                one.detect(np.zeros((size[1], size[0], 3), np.uint8), input_size=size, max_num=0)
            passes.append(one)
        wanted = PROVIDERS["cpu"]  # the recognizer sees only a few hundred faces
    else:
        # Four frames at once on one core each: 21 frames a second on the server, and 18 as two
        # frames on two cores each.
        alone = ort.SessionOptions()
        alone.intra_op_num_threads = 1
        for _ in edges:
            passes.append(model_zoo.get_model(str(finder), providers=[wanted], sess_options=alone))
    path = str(Path(folder) / file)
    session = ort.InferenceSession(path, options, providers=[wanted])
    recognizer = ArcFaceONNX(path, session=session)
    recognizer.prepare(0)
    recognizer.get_feat([np.zeros((112, 112, 3), np.uint8)])
    models = Models(passes, edges, recognizer, name, shapes, build)
    # ONNX Runtime drops to the CPU with only a warning when CUDA does not load.
    for part, used in models.providers().items():
        asked = PROVIDERS[device] if part == "detector" else wanted
        if used != asked:
            raise WrongDevice(f"The {part} ran on {used}, not {asked}")
    return models


def one_at_a_time(ort) -> None:
    """Lets one thread at a time run any model on the GPU.

    With two sessions or two input sizes at once, cuDNN 9 stops with CUDNN_BACKEND_API_FAILED
    (seen on Colab's T4, 2027-01-03). The GPU works on one frame at a time anyway, so the threads
    still prepare the next frames side by side. InsightFace makes a session of its own for each
    picture size, so the lock goes on the class and covers those too.
    """
    run = ort.InferenceSession.run
    if getattr(run, "alone", False):
        return

    def alone(*args, **kwargs):
        with GPU_LOCK:
            return run(*args, **kwargs)

    alone.alone = True
    ort.InferenceSession.run = alone


def overlaps(one: np.ndarray, many: np.ndarray) -> np.ndarray:
    """Intersection over union of one box with each of many, all as x1, y1, x2, y2."""
    w = np.clip(np.minimum(one[2], many[:, 2]) - np.maximum(one[0], many[:, 0]), 0, None)
    h = np.clip(np.minimum(one[3], many[:, 3]) - np.maximum(one[1], many[:, 1]), 0, None)
    areas = (many[:, 2] - many[:, 0]) * (many[:, 3] - many[:, 1])
    shared = w * h
    return shared / np.maximum((one[2] - one[0]) * (one[3] - one[1]) + areas - shared, 1e-9)


def fitted(edge: int, height: int, width: int) -> tuple[int, int, int, int]:
    """The picture's size with its long edge at `edge`, then the network's size around it.

    InsightFace pads to a square, and 44% of a 16:9 frame's square is padding the network still
    looks at. Sizes go up in steps of 32, the network's largest stride.
    """
    if width >= height:
        w, h = edge, int(edge * (height / width))
    else:
        w, h = int(edge / (height / width)), edge
    return w, h, -(-w // 32) * 32, -(-h // 32) * 32


def frame_graph(path: Path, edges: tuple[int, ...], height: int, width: int, half=True) -> bytes:
    """The detector at every size in one ONNX graph that takes the yuv420p frame as bytes.

    The GPU then does the resizing and the colours, and 3 MB a frame goes to it in place of 23 MB.
    """
    import onnx
    from onnx import TensorProto, compose, helper, numpy_helper
    from onnxruntime.transformers.float16 import convert_float_to_float16
    from onnxruntime.transformers.onnx_model import OnnxModel

    number = TensorProto.FLOAT16 if half else TensorProto.FLOAT
    net = onnx.load(str(path))
    nodes, constants, pictures = [], [], []

    def add(kind: str, inputs: list[str], output: str, **options) -> None:
        nodes.append(helper.make_node(kind, inputs, [output], **options))

    def constant(name: str, value, kind=np.int64) -> None:
        constants.append(numpy_helper.from_array(np.array(value, kind), name))

    # BT.601 in studio range, as OpenCV turns I420 into RGB.
    colours = np.array([[1, 0, 1.370705], [1, -0.336455, -0.698196], [1, 1.732446, 0]]) * 1.164383
    constant("matrix", colours.reshape(3, 3, 1, 1), np.float32)
    constant("offset", colours @ np.array([-16, -128, -128]), np.float32)
    for name, value in {"low": 0, "high": 255, "mid": 127.5, "scale": 1 / 128}.items():
        constant(name, value, np.float32)
    constant("empty", [], np.float32)
    constant("black", -127.5 / 128, np.float32)
    for name, value in {
        "axis": [0],
        "top": [0],
        "split": [height],
        "end": [height * 3 // 2],
    }.items():
        constant(name, value)
    constant("y_shape", [1, 1, height, width])
    constant("uv_shape", [1, 2, height // 2, width // 2])
    for plane, ends in {"y": ("top", "split"), "uv": ("split", "end")}.items():
        add("Slice", ["frame", *ends, "axis"], f"{plane}_bytes")
        add("Cast", [f"{plane}_bytes"], f"{plane}_flat", to=TensorProto.FLOAT)
        add("Reshape", [f"{plane}_flat", f"{plane}_shape"], plane)
    dot = {"kernel_shape": [1, 1], "pads": [0, 0, 0, 0]}  # CoreML wants the zeros written
    for edge in edges:
        w, h, full_w, full_h = fitted(edge, height, width)
        for plane, channels in {"y": 1, "uv": 2}.items():
            constant(f"{plane}_{edge}_size", [1, channels, h, w])
            how = {"mode": "linear", "coordinate_transformation_mode": "half_pixel"}
            size = ["empty", "empty", f"{plane}_{edge}_size"]
            add("Resize", [plane, *size], f"{plane}_{edge}", **how)
        constant(f"pad_{edge}", [0, 0, 0, 0, 0, 0, full_h - h, full_w - w])
        add("Concat", [f"y_{edge}", f"uv_{edge}"], f"yuv_{edge}", axis=1)
        add("Conv", [f"yuv_{edge}", "matrix", "offset"], f"rgb_{edge}", **dot)
        add("Clip", [f"rgb_{edge}", "low", "high"], f"clipped_{edge}")
        add("Sub", [f"clipped_{edge}", "mid"], f"centred_{edge}")
        add("Mul", [f"centred_{edge}", "scale"], f"scaled_{edge}")
        add("Pad", [f"scaled_{edge}", f"pad_{edge}", "black"], f"full_{edge}")
        add("Cast", [f"full_{edge}"], f"in_{edge}", to=number)
        shape = [1, 3, full_h, full_w]
        pictures.append(helper.make_tensor_value_info(f"in_{edge}", number, shape))
    frame = helper.make_tensor_value_info("frame", TensorProto.UINT8, [height * 3 // 2, width])
    graph = helper.make_graph(nodes, "frame", [frame], pictures, constants)
    opset = [helper.make_opsetid("", net.opset_import[0].version)]
    whole = helper.make_model(graph, opset_imports=opset, ir_version=net.ir_version)
    for edge in edges:
        part = onnx.load(str(path))
        if half:
            turned = OnnxModel(convert_float_to_float16(part))
            turned.topological_sort()
            part = turned.model
        sides = part.graph.input[0].type.tensor_type.shape.dim
        sides[2].dim_value, sides[3].dim_value = fitted(edge, height, width)[:1:-1]
        for output in part.graph.output:
            # The file says how many boxes a 640 square gives, which is wrong for this size.
            for i, side in enumerate(output.type.tensor_type.shape.dim):
                side.ClearField("dim_value")
                side.dim_param = f"{output.name}_{i}"
        part = compose.add_prefix(part, f"{edge}_")
        kept = [o.name for o in whole.graph.output if o.name != f"in_{edge}"]
        whole = compose.merge_models(
            whole,
            part,
            io_map=[(f"in_{edge}", part.graph.input[0].name)],
            outputs=[*kept, *(o.name for o in part.graph.output)],
        )
    return whole.SerializeToString()


def without_repeats(boxes: np.ndarray) -> list[int]:
    """Non-maximum suppression at SCRFD's own 0.4. `boxes` come best first."""
    kept, left = [], np.arange(len(boxes))
    while len(left):
        kept.append(int(left[0]))
        left = left[1:][overlaps(boxes[left[0]], boxes[left[1:]]) <= 0.4]
    return kept


class FrameDetector:
    """SCRFD for one frame shape on the GPU: a yuv420p frame in, boxes and landmarks out."""

    def __init__(self, path, edges, height, width, ort, options, providers) -> None:
        graph = frame_graph(path, edges, height, width)
        self.session = ort.InferenceSession(graph, options, providers=providers)
        self.names = [o.name for o in self.session.get_outputs()]
        self.sizes = []
        for edge in edges:
            _, h, full_w, full_h = fitted(edge, height, width)
            centres = []
            for stride in (8, 16, 32):
                grid = np.meshgrid(np.arange(full_w // stride), np.arange(full_h // stride))
                centres.append(np.repeat(np.stack(grid, -1).reshape(-1, 2) * stride, 2, axis=0))
            self.sizes.append((f"{edge}_", h / height, centres))
        self.find(np.zeros((height * 3 // 2, width), np.uint8))

    def find(self, frame: np.ndarray) -> list[tuple[np.ndarray, np.ndarray]]:
        answers = list(zip(self.names, self.session.run(None, {"frame": frame}), strict=True))
        found = []
        for prefix, scale, centres in self.sizes:
            mine = [value for name, value in answers if name.startswith(prefix)]
            boxes, points = [], []
            for i, stride in enumerate((8, 16, 32)):
                scores = mine[i].reshape(-1)
                at = np.flatnonzero(scores >= DETECTION_SCORE)
                centre = centres[i][at]
                sides = mine[i + 3].reshape(-1, 4)[at] * stride
                low, high = centre - sides[:, :2], centre + sides[:, 2:]
                boxes.append(np.hstack([low / scale, high / scale, scores[at, None]]))
                marks = mine[i + 6].reshape(-1, 5, 2)[at] * stride
                points.append((centre[:, None] + marks) / scale)
            boxes, points = np.vstack(boxes).astype(np.float32), np.vstack(points)
            order = np.argsort(-boxes[:, 4], kind="stable")
            order = order[without_repeats(boxes[order])]
            found.append((boxes[order], points[order].astype(np.float32)))
        return found


def find_faces(models: Models, frame: np.ndarray) -> list[tuple[np.ndarray, np.ndarray]]:
    """(x1, y1, x2, y2, score) in pixels, and the face cut out at 112 px for the recognizer."""
    from insightface.utils import face_align

    height, width = frame.shape[0] * 2 // 3, frame.shape[1]
    image = None
    if models.passes:
        image = cv2.cvtColor(frame, cv2.COLOR_YUV2BGR_I420)
        found = [
            one.detect(image, input_size=fitted(edge, height, width)[2:], max_num=0)
            for one, edge in zip(models.passes, models.edges, strict=True)
        ]
    else:
        found = models.frames[height, width].find(frame)
    boxes, points = found[0]
    for more, more_points in found[1:]:
        # S-86: a later pass adds only a face no earlier pass has.
        keep = [i for i, b in enumerate(more) if not len(boxes) or overlaps(b, boxes).max() < 0.4]
        if keep:
            boxes = np.vstack([boxes, more[keep]])
            points = np.concatenate([points, more_points[keep]])
    if image is None and len(boxes):
        image = cv2.cvtColor(frame, cv2.COLOR_YUV2BGR_I420)
    return [
        (box, face_align.norm_crop(image, landmark=points[i], image_size=112))
        for i, box in enumerate(boxes)
        if box[4] >= DETECTION_SCORE and box[2] - box[0] >= 1 and box[3] - box[1] >= 1
    ]


@dataclass
class Track:
    boxes: dict[int, np.ndarray] = field(default_factory=dict)
    detected: set[int] = field(default_factory=set)
    crops: list[tuple[float, int, np.ndarray]] = field(default_factory=list)
    embedding: np.ndarray | None = None

    @property
    def last(self) -> int:
        return max(self.detected)

    def add(self, index: int, box: np.ndarray, crop: np.ndarray) -> None:
        if self.detected and index - self.last > 1:
            # Between two detections the face moved in a straight line.
            start, before = self.last, self.boxes[self.last]
            for i in range(start + 1, index):
                self.boxes[i] = before + (box - before) * ((i - start) / (index - start))
        self.boxes[index] = box
        self.detected.add(index)
        # The sharpest faces to recognize: the largest, weighted by the detector's score. The index
        # breaks a tie, because two arrays cannot be compared.
        worth = float(box[4] * (box[2] - box[0]) * (box[3] - box[1]))
        self.crops = sorted([*self.crops, (worth, index, crop)], key=lambda c: c[:2])
        self.crops = self.crops[-FACES_PER_TRACK:]


def half(frame: np.ndarray) -> np.ndarray:
    """A half-size BGR picture for CSRT, from the frame's own half-size colour."""
    height, width = frame.shape[0] * 2 // 3, frame.shape[1]
    y = cv2.resize(frame[:height], (width // 2, height // 2), interpolation=cv2.INTER_AREA)
    u, v = frame[height:].reshape(2, height // 2, width // 2)
    return cv2.cvtColor(cv2.merge([y, v, u]), cv2.COLOR_YCrCb2BGR)


def follow_back(track: Track, index: int, recent: list[tuple[int, np.ndarray]]) -> None:
    """From a face's first detection back to the frame it entered at (D-193), with CSRT.

    `recent` holds half-size pictures, made once for every face that needs them. The tracker stops
    where it loses the face, at a scene cut (the frames before it are not in `recent`), or at the
    last frame the detector looked at.
    """
    x1, y1, x2, y2 = track.boxes[index][:4] / 2
    height, width = recent[-1][1].shape[:2]
    x, y = max(0, int(x1)), max(0, int(y1))
    box = (x, y, min(int(x2), width) - x, min(int(y2), height) - y)
    if min(box[2:]) < 4:
        return
    tracker = cv2.TrackerCSRT_create()
    tracker.init(recent[-1][1], box)
    for i, picture in reversed(recent[:-1]):
        found, (x, y, w, h) = tracker.update(picture)
        if not found:
            return
        track.boxes[i] = np.array([x * 2, y * 2, (x + w) * 2, (y + h) * 2, 0.0])


def find_tracks(clip: Path, info: dict, models: Models, device: str, every: int) -> dict:
    """Detects on every `every`th frame and at each scene cut, and links the boxes into tracks."""
    live: list[Track] = []
    done: list[Track] = []
    recent: deque = deque(maxlen=every)
    pending: deque = deque()
    count = looked = cuts = 0
    before = None
    csrt_s = 0.0

    def settle(index: int, cut: bool, faces: list, frame_log: list) -> None:
        nonlocal live, csrt_s
        lost = [t for t in live if cut or index - t.last > max(LOST_AFTER, every)]
        done.extend(lost)
        live = [t for t in live if not any(t is x for x in lost)]
        free = list(live)
        entered: list[Track] = []
        for box, crop in sorted(faces, key=lambda f: -f[0][4]):
            home = None
            if free:
                scores = overlaps(box, np.stack([t.boxes[t.last] for t in free]))
                best = int(np.argmax(scores))
                if scores[best] >= SAME_FACE_IOU:
                    home = free.pop(best)
            if home is None:
                home = Track()
                live.append(home)
                home.add(index, box, crop)
                entered.append(home)
            else:
                home.add(index, box, crop)
        if entered and len(frame_log) > 1:
            # Every new face is followed on its own, so the CPU's cores share them.
            started = time.monotonic()
            pictures = [(i, half(frame)) for i, frame in frame_log]
            list(trackers.map(lambda t: follow_back(t, index, pictures), entered))
            csrt_s += time.monotonic() - started

    # Frames are prepared side by side, and run on the GPU one at a time.
    with (
        ThreadPoolExecutor(os.cpu_count() if device == "cpu" else 6) as pool,
        ThreadPoolExecutor(os.cpu_count()) as trackers,
    ):
        for index, frame in enumerate(frames(clip, info, device)):
            count += 1
            tiny = cv2.resize(
                frame[: info["height"]], (64, 36), interpolation=cv2.INTER_AREA
            ).astype(np.int16)
            cut = before is not None and float(np.abs(tiny - before).mean()) > SCENE_CUT
            before = tiny
            if cut:
                cuts += 1
                recent.clear()
            recent.append((index, frame))
            if index % every == 0 or cut:
                looked += 1
                log = list(recent) if every > 1 else []
                pending.append((index, cut, pool.submit(find_faces, models, frame), log))
            while pending and (len(pending) > 12 or pending[0][2].done()):
                at, was_cut, faces, log = pending.popleft()
                settle(at, was_cut, faces.result(), log)
        for at, was_cut, faces, log in pending:
            settle(at, was_cut, faces.result(), log)
    done.extend(live)
    # Past its last detection a face keeps its box until the detector would have looked again.
    for track in done:
        held = track.boxes[track.last]
        for i in range(track.last + 1, min(count, track.last + every)):
            track.boxes[i] = held
    return {"tracks": done, "frames": count, "looked": looked, "cuts": cuts, "csrt_s": csrt_s}


def embed(models: Models, tracks: list[Track]) -> int:
    crops = [(t, crop) for t in tracks for _, _, crop in t.crops]
    for start in range(0, len(crops), 16):
        part = crops[start : start + 16]
        vectors = np.asarray(models.recognizer.get_feat([c for _, c in part]), np.float32)
        for (track, _), vector in zip(part, vectors.reshape(len(part), -1), strict=True):
            unit = vector / np.linalg.norm(vector)
            track.embedding = unit if track.embedding is None else track.embedding + unit
    for track in tracks:
        track.embedding = track.embedding / np.linalg.norm(track.embedding)
        track.crops = []
    return len(crops)


def join(tracks: list[Track], count: int) -> list[list[Track]]:
    """Tracks of one person split by an occlusion, most frames first (D-193).

    A crowd gives thousands of short tracks, so the people's embeddings and the frames each was
    seen in are kept as two matrices, and a track is compared with everybody in one step.
    """
    people: list[list[Track]] = []
    size = len(tracks[0].embedding) if tracks else 0
    sums = np.zeros((len(tracks), size), np.float32)
    seen = np.zeros((len(tracks), count), bool)
    for track in sorted(tracks, key=lambda t: min(t.boxes)):
        n, when = len(people), np.fromiter(track.detected, int)
        home = n
        if n:
            scores = sums[:n] @ track.embedding / np.linalg.norm(sums[:n], axis=1)
            # Two faces in one frame are two people.
            scores[seen[:n][:, when].any(axis=1)] = -1
            best = int(np.argmax(scores))
            if scores[best] >= JOIN_THRESHOLD:
                home = best
        if home == n:
            people.append([])
        people[home].append(track)
        sums[home] += track.embedding
        seen[home, when] = True
    return sorted(people, key=lambda p: -sum(len(t.boxes) for t in p))


# --- Blur and encode ------------------------------------------------------------------------------


def blur_plane(plane: np.ndarray, cx: float, cy: float, rx: float, ry: float) -> None:
    """worker/app/blur.py's blur_face on one plane of a yuv420p frame."""
    height, width = plane.shape
    x0, y0 = max(0, math.floor(cx - rx)), max(0, math.floor(cy - ry))
    x1, y1 = min(width, math.ceil(cx + rx)), min(height, math.ceil(cy + ry))
    if x1 <= x0 or y1 <= y0:
        return
    area = plane[y0:y1, x0:x1]
    h, w = area.shape
    cell = min(w, h) / CELLS
    if cell < 1:
        smeared = np.full_like(area, round(float(area.mean())))
    else:
        small = cv2.resize(
            area, (max(1, round(w / cell)), max(1, round(h / cell))), interpolation=cv2.INTER_AREA
        )
        smeared = cv2.resize(small, (w, h), interpolation=cv2.INTER_LINEAR)
        smeared = cv2.blur(smeared, (max(1, round(cell)),) * 2)
    ys, xs = np.ogrid[y0:y1, x0:x1]
    inside = ((xs + 0.5 - cx) / rx) ** 2 + ((ys + 0.5 - cy) / ry) ** 2 <= 1
    area[inside] = smeared[inside]


def blur_box(frame: np.ndarray, info: dict, box: np.ndarray) -> None:
    width, height = info["width"], info["height"]
    cx, cy = (box[0] + box[2]) / 2, (box[1] + box[3]) / 2
    rx = (box[2] - box[0]) * (1 + FACE_GROWTH) / 2
    ry = (box[3] - box[1]) * (1 + FACE_GROWTH) / 2
    blur_plane(frame[:height], cx, cy, rx, ry)
    # U then V, each a quarter of the size, packed one after the other under Y.
    colour = frame[height:].reshape(-1)
    half = width * height // 4
    for start in (0, half):
        plane = colour[start : start + half].reshape(height // 2, width // 2)
        blur_plane(plane, cx / 2, cy / 2, rx / 2, ry / 2)


class Version:
    """One output file: its own copy of each frame, its own blur, its own encoder, on its thread."""

    def __init__(self, path: Path, clip: Path, info: dict, encoder: list[str], hide: list[Track]):
        self.path, self.info, self.hide = path, info, hide
        size = f"{info['width']}x{info['height']}"
        raw = ["-f", "rawvideo", "-pix_fmt", "yuv420p", "-s", size, "-r", str(FPS), "-i", "-"]
        # The clip's audio, and none of its metadata: a phone writes the place into the container.
        keep = ["-map", "0:v", "-map", "1:a:0?", "-c:a", "copy", "-map_metadata", "-1"]
        keep += ["-map_chapters", "-1"]
        # Apple's players refuse ffmpeg's default hev1 tag, and the index goes first (D-193).
        shape = ["-pix_fmt", "yuv420p", "-profile:v", "main", "-tag:v", "hvc1"]
        command = ["ffmpeg", "-v", "error", "-y", *raw, "-i", str(clip), *keep, *encoder, *shape]
        self.process = subprocess.Popen(
            [*command, "-movflags", "+faststart", str(path)], stdin=subprocess.PIPE
        )
        self.poster = path.with_suffix(".webp")
        self.frames: queue.Queue = queue.Queue(maxsize=8)
        self.error: BaseException | None = None
        self.thread = threading.Thread(target=self._work, daemon=True)
        self.thread.start()

    def _work(self) -> None:
        while (item := self.frames.get()) is not None:
            if self.error:
                continue  # keep taking frames, so the reader never waits for a dead encoder
            try:
                self._write(*item)
            except BaseException as error:  # noqa: BLE001 - finish() raises it
                self.error = error

    def _write(self, index: int, shared: np.ndarray) -> None:
        boxes = [t.boxes[index] for t in self.hide if index in t.boxes]
        frame = shared.copy() if boxes else shared
        for box in boxes:
            blur_box(frame, self.info, box)
        if index == 0:
            image = cv2.cvtColor(frame, cv2.COLOR_YUV2BGR_I420)
            scale = 600 / max(image.shape[:2])
            image = cv2.resize(image, None, fx=scale, fy=scale, interpolation=cv2.INTER_AREA)
            cv2.imwrite(str(self.poster), image, [cv2.IMWRITE_WEBP_QUALITY, 80])
        self.process.stdin.write(frame.data)

    def finish(self) -> None:
        self.frames.put(None)
        self.thread.join()
        self.process.stdin.close()
        code = self.process.wait()
        if code or self.error:
            raise RuntimeError(f"{self.path.name}: the encoder stopped with code {code}")


def render(clip: Path, info: dict, device: str, encoder: list[str], hide: dict, out: Path) -> None:
    versions = [Version(out / n, clip, info, encoder, tracks) for n, tracks in hide.items()]
    for index, frame in enumerate(frames(clip, info, device)):
        for version in versions:
            version.frames.put((index, frame))
    for version in versions:
        version.finish()


# --- One clip -------------------------------------------------------------------------------------


def save_tracks(path: Path, tracks: list[Track]) -> None:
    rows = [
        (number, i, *box[:4], i in track.detected)
        for number, track in enumerate(tracks)
        for i, box in sorted(track.boxes.items())
    ]
    vectors = np.array([t.embedding for t in tracks], np.float32)
    np.savez_compressed(path, rows=np.array(rows, np.float32).reshape(-1, 7), vectors=vectors)


def gpu_memory_mb() -> int | None:
    try:
        query = ["nvidia-smi", "--query-gpu=memory.used", "--format=csv,noheader,nounits"]
        return int(subprocess.check_output(query, text=True).split()[0])
    except NO_GPU:
        return None


def process(task: dict, models: Models | None = None) -> dict:
    device, every = task["device"], int(task.get("every", 1))
    encoder = task.get("encoder") or ENCODERS[device]
    used = encoder[encoder.index("-c:v") + 1]
    if device != "cpu" and used != ENCODERS[device][1]:
        raise WrongDevice(f"Encoding with {used} on a {device} run")
    stages: dict[str, float] = {}
    begun = last = time.monotonic()

    def lap(name: str) -> None:
        nonlocal last
        now = time.monotonic()
        stages[name] = round(now - last, 3)
        last = now

    with tempfile.TemporaryDirectory() as folder:
        work = Path(folder)
        clip = work / "clip"
        fetch(task["source"], clip)
        lap("download_s")
        if models is None:
            models = load_models(task["models"], task["model_dir"], device)
            lap("models_s")
        info = probe(clip)
        models.ready(info["height"], info["width"])
        found = find_tracks(clip, info, models, device, every)
        lap("analyse_s")
        tracks = found["tracks"]
        embedded = embed(models, tracks)
        lap("embed_s")
        people = join(tracks, found["frames"])
        lap("join_s")
        subjects = int(task["subjects"])
        if len(people) < subjects:
            raise ValueError(f"The clip shows {len(people)} people, and {subjects} were asked for")
        # N+1 files, never 2^N (invariant 11): the public one hides every subject, and each
        # subject's own hides the others.
        hidden = people[:subjects]
        hide = {"public.mp4": [t for p in hidden for t in p]}
        for i in range(subjects):
            hide[f"subject{i + 1}.mp4"] = [t for j, p in enumerate(hidden) if j != i for t in p]
        render(clip, info, device, encoder, hide, work)
        lap("render_s")
        save_tracks(work / "tracks.npz", tracks)
        names = [n for m in hide for n in (m, m.replace(".mp4", ".webp"))] + ["tracks.npz"]
        sizes = {name: (work / name).stat().st_size for name in names}
        with ThreadPoolExecutor(8) as pool:
            memory = pool.submit(gpu_memory_mb) if device == "gpu" else None
            list(pool.map(lambda n: store(work / n, task["outputs"][n]), names))
        lap("upload_s")
        source_bytes = clip.stat().st_size
    stages["total_s"] = round(time.monotonic() - begun, 3)
    peak = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    return {
        "asked": device,
        "encoder": used,
        "encoder_settings": " ".join(encoder),
        "providers": models.providers(),
        "models": models.name,
        "every": every,
        "subjects": subjects,
        "files": subjects + 1,
        "stages": stages,
        "clip": {**info, "bytes": source_bytes, "frames": found["frames"]},
        "frames_detected": found["looked"],
        "scene_cuts": found["cuts"],
        "csrt_s": round(found["csrt_s"], 3),
        "tracks": len(tracks),
        "people": len(people),
        "faces": sum(len(t.detected) for t in tracks),
        "faces_embedded": embedded,
        "bytes": sizes,
        "peak_rss_mb": round(peak / (1 << 20 if sys.platform == "darwin" else 1 << 10)),
        "gpu_memory_mb": memory.result() if memory else None,
        "cpus": os.cpu_count(),
    }


# --- Encoder settings, and what detecting less often misses ---------------------------------------


def sweep(clip: Path, device: str, seconds: int = 10) -> list[dict]:
    """Each setting on the same raw frames: its speed, its size and its SSIM against them."""
    info = probe(clip)
    settings = {
        "gpu": [
            ["-c:v", "hevc_nvenc", "-preset", p, "-rc", "vbr", "-cq", q, "-b:v", "0"]
            for p in ("p1", "p4", "p6")
            for q in ("24", "28", "32")
        ],
        "cpu": [
            ["-c:v", "libx265", "-preset", p, "-crf", q, "-x265-params", "log-level=1"]
            for p in ("ultrafast", "superfast", "veryfast", "fast")
            for q in ("24", "28")
        ],
    }[device]
    rows = []
    with tempfile.TemporaryDirectory() as folder:
        raw, out = Path(folder) / "clip.yuv", Path(folder) / "out.mp4"
        count = 0
        with raw.open("wb") as file:
            for frame in frames(clip, info, device):
                file.write(frame.data)
                count += 1
                if count == seconds * FPS:
                    break
        size = f"{info['width']}x{info['height']}"
        source = ["-f", "rawvideo", "-pix_fmt", "yuv420p", "-s", size, "-r", str(FPS)]
        source += ["-i", str(raw)]
        for setting in settings:
            started = time.monotonic()
            command = ["ffmpeg", "-v", "error", "-y", *source, *setting, "-tag:v", "hvc1"]
            subprocess.run([*command, str(out)], check=True)
            took = time.monotonic() - started
            compare = ["ffmpeg", "-hide_banner", "-i", str(out), *source, "-lavfi", "ssim"]
            log = subprocess.run([*compare, "-f", "null", "-"], capture_output=True, text=True)
            rows.append(
                {
                    "setting": " ".join(setting),
                    "fps": round(count / took, 1),
                    "mbps": round(out.stat().st_size * 8 / (count / FPS) / 1e6, 2),
                    "ssim": float(log.stderr.rsplit("All:", 1)[1].split()[0]),
                }
            )
    return rows


def coverage(every: Path, other: Path) -> dict:
    """Of the faces a run on every frame detected, how many a second run's blur covers.

    Covered means that at least 90% of the face's box lies inside one box of the other run, grown
    as the blur grows it.
    """
    truth = np.load(every)["rows"]
    truth = truth[truth[:, 6] == 1]
    there: dict[int, list] = {}
    for row in np.load(other)["rows"]:
        there.setdefault(int(row[1]), []).append(row[2:6])
    covered = 0
    for row in truth:
        boxes = np.array(there.get(int(row[1]), [])).reshape(-1, 4)
        if not len(boxes):
            continue
        grow = np.stack([boxes[:, 2] - boxes[:, 0], boxes[:, 3] - boxes[:, 1]], 1)
        grow = grow * FACE_GROWTH / 2
        low, high = boxes[:, :2] - grow, boxes[:, 2:] + grow
        inside = np.clip(np.minimum(row[4:6], high) - np.maximum(row[2:4], low), 0, None)
        area = (row[4] - row[2]) * (row[5] - row[3])
        covered += bool((inside[:, 0] * inside[:, 1] / area).max() >= 0.9)
    return {"faces": len(truth), "covered": covered, "share": covered / max(1, len(truth))}


def csrt(clip: Path, box: list[float]) -> dict:
    """OpenCV's CSRT following one box on a half-size picture, as S-74 would on the CPU."""
    info = probe(clip)
    width, height = info["width"] // 2, info["height"] // 2
    x1, y1, x2, y2 = (round(v * s) for v, s in zip(box, [width, height] * 2, strict=True))
    tracker, count, found, spent = cv2.TrackerCSRT_create(), 0, 0, 0.0
    started = time.monotonic()
    for frame in frames(clip, info, "cpu"):
        image = cv2.cvtColor(frame, cv2.COLOR_YUV2BGR_I420)
        image = cv2.resize(image, (width, height), interpolation=cv2.INTER_AREA)
        begun = time.monotonic()
        if count:
            found += bool(tracker.update(image)[0])
        else:
            tracker.init(image, (x1, y1, x2 - x1, y2 - y1))
        spent += time.monotonic() - begun
        count += 1
    return {
        "model": "csrt",
        "frames": count,
        "frames_found": found,
        "fps": round(count / spent, 1),
        "stages": {"track_s": round(spent, 2), "total_s": round(time.monotonic() - started, 2)},
    }


def main() -> None:
    command, *rest = sys.argv[1:]
    if command == "run":
        answer = process(json.load(sys.stdin))
    elif command == "sweep":
        answer = sweep(Path(rest[0]), rest[1])
    elif command == "coverage":
        answer = coverage(Path(rest[0]), Path(rest[1]))
    elif command == "csrt":
        answer = csrt(Path(rest[0]), [float(v) for v in rest[1].split(",")])
    else:
        raise SystemExit(__doc__)
    print(json.dumps(answer))


if __name__ == "__main__":
    main()
