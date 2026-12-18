"""Extract silent, time-ordered video frames and contact sheets for the reviewing agent."""

from __future__ import annotations

import os
import re
import struct
import subprocess
import shutil
from pathlib import Path
from dataclasses import dataclass
from typing import Mapping

from .errors import Blocked, need
from .jsutil import js_round, num


VIDEOS = {".mp4", ".m4v", ".mov", ".webm", ".mpg", ".mpeg", ".avi", ".wmv", ".flv", ".3gp", ".mkv", ".ts"}
IMAGES = {".png", ".jpg", ".jpeg", ".webp", ".heic", ".heif"}
MB = 1024 * 1024
FPS = 4
FRAMES_PER_SHEET = 8

_NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)


def _ext(name: str) -> str:
    """path.extname, lower-cased: '.mp4', or '' for a name without one (or a dotfile)."""
    base = re.split(r"[\\/]", name.rstrip("\\/"))[-1]
    dot = base.rfind(".")
    return base[dot:].lower() if dot > 0 else ""


def refusal(name: str) -> str | None:
    """Why a file is not material that can be reviewed, or None when it is."""
    ext = _ext(name)
    if ext in VIDEOS or ext in IMAGES:
        return None
    if ext == ".gif":
        return "GIF is not supported: convert it to a video (MP4) or an image and send it again"
    return "Not a video or an image: not reviewed"


def kind_of(name: str) -> str | None:
    ext = _ext(name)
    return "video" if ext in VIDEOS else "image" if ext in IMAGES else None


# ---- what is in an MP4 / MOV

@dataclass
class Probe:
    duration: float | None = None
    width: int | None = None
    height: int | None = None


@dataclass
class _Box:
    type: str
    start: int
    end: int
    body: int


def _box_at(buffer: bytes, at: int, limit: int) -> _Box | None:
    if at + 8 > limit:
        return None
    size = struct.unpack_from(">I", buffer, at)[0]
    kind = buffer[at + 4:at + 8].decode("latin-1")
    body = at + 8
    if size == 1:
        if at + 16 > limit:
            return None
        size = struct.unpack_from(">Q", buffer, at + 8)[0]
        body = at + 16
    elif size == 0:
        size = limit - at
    if size < body - at or at + size > limit:
        return None
    return _Box(kind, at, at + size, body)


def _children(buffer: bytes, box: _Box) -> list[_Box]:
    found: list[_Box] = []
    at = box.body
    while True:
        child = _box_at(buffer, at, box.end)
        if not child:
            return found
        found.append(child)
        at = child.end


def _child(buffer: bytes, box: _Box | None, kind: str) -> _Box | None:
    if not box:
        return None
    return next((c for c in _children(buffer, box) if c.type == kind), None)


def probe(file: str) -> Probe:
    """Duration and picture size (as shown, rotation applied) from the movie header; nothing when the file is not an MP4/MOV or is damaged."""
    try:
        with open(file, "rb") as handle:
            size = os.fstat(handle.fileno()).st_size
            moov: bytes | None = None
            at = 0
            while at + 8 <= size:
                handle.seek(at)
                head = handle.read(16)
                if len(head) < 8:
                    break
                length = struct.unpack_from(">I", head, 0)[0]
                kind = head[4:8].decode("latin-1")
                if length == 1 and len(head) >= 16:
                    length = struct.unpack_from(">Q", head, 8)[0]
                elif length == 0:
                    length = size - at
                if length < 8:
                    break
                if kind == "moov":
                    if length > 64 * MB:
                        break
                    handle.seek(at)
                    moov = handle.read(length).ljust(length, b"\0")
                    break
                at += length
        return _movie(moov) if moov else Probe()
    except Exception:  # noqa: BLE001 - a damaged file says nothing
        return Probe()


def _movie(buffer: bytes) -> Probe:
    moov = _box_at(buffer, 0, len(buffer))
    if not moov:
        return Probe()
    out = Probe()
    mvhd = _child(buffer, moov, "mvhd")
    if mvhd and mvhd.body + 32 <= mvhd.end:
        v1 = buffer[mvhd.body] == 1
        scale = struct.unpack_from(">I", buffer, mvhd.body + (20 if v1 else 12))[0]
        length = struct.unpack_from(">Q", buffer, mvhd.body + 24)[0] if v1 else struct.unpack_from(">I", buffer, mvhd.body + 16)[0]
        if scale > 0 and length > 0:
            out.duration = num(js_round((length / scale) * 100) / 100)
    for trak in (c for c in _children(buffer, moov) if c.type == "trak"):
        hdlr = _child(buffer, _child(buffer, trak, "mdia"), "hdlr")
        if not hdlr or hdlr.body + 12 > hdlr.end or buffer[hdlr.body + 8:hdlr.body + 12].decode("latin-1") != "vide":
            continue
        tkhd = _child(buffer, trak, "tkhd")
        if not tkhd:
            continue
        base = tkhd.body + (36 if buffer[tkhd.body] == 1 else 24)
        if base + 60 > tkhd.end:
            continue
        a, b = struct.unpack_from(">ii", buffer, base + 16)
        width = js_round(struct.unpack_from(">I", buffer, base + 52)[0] / 65536)
        height = js_round(struct.unpack_from(">I", buffer, base + 56)[0] / 65536)
        if not width or not height:
            continue
        # A phone video is stored on its side with a 90° or 270° rotation in the matrix (a = 0, b = ±1).
        turned = a == 0 and b != 0
        out.width = height if turned else width
        out.height = width if turned else height
        break
    return out


def orientation(p: Probe) -> str | None:
    if not p.width or not p.height:
        return None
    return "landscape" if p.width > p.height else "portrait" if p.width < p.height else "square"


# ---- ffmpeg

def find_ffmpeg(env: Mapping[str, str] | None = None) -> str | None:
    """ffmpeg if this computer has it (FFMPEG, else ffmpeg on the PATH), or None."""
    env = os.environ if env is None else env
    candidate = (env.get("FFMPEG") or "").strip() or "ffmpeg"
    try:
        done = subprocess.run([candidate, "-hide_banner", "-version"], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                              stderr=subprocess.DEVNULL, timeout=30, creationflags=_NO_WINDOW)
    except (OSError, subprocess.SubprocessError):
        return None
    return candidate if done.returncode == 0 else None


def extract_frames(file: str, directory: str, ffmpeg: str | None) -> dict:
    """Frame 0 is the opening picture. A partly filled last sheet still covers the last sample."""
    need(os.stat(file).st_size, "The file is empty")
    need(ffmpeg, "Video review requires ffmpeg on PATH or set FFMPEG to its executable")
    info = probe(file)
    layout = "4x2" if orientation(info) == "portrait" else "2x4"
    width, height = (448, 800) if layout == "4x2" else (800, 448)
    # Round input timestamps up to the next sample, so at each tick we see the picture already on screen.
    filters = (f"[0:V:0]setpts=PTS-STARTPTS,fps={FPS}:round=up,split[frame][thumb];"
               f"[thumb]scale={width}:{height}:force_original_aspect_ratio=decrease:force_divisible_by=2,"
               f"tile={layout}:padding=2[sheet]")
    args = [ffmpeg, "-hide_banner", "-loglevel", "error", "-nostdin", "-xerror", "-an", "-sn", "-dn", "-i", os.path.abspath(file),
            "-filter_complex", filters]
    for label, quality in (("frame", "2"), ("sheet", "3")):
        args.extend(["-map", f"[{label}]", "-an", "-q:v", quality, "-fps_mode", "passthrough", "-start_number", "0", f"{label}-%06d.jpg"])
    target = Path(directory)
    target.mkdir(parents=True)
    try:
        done = subprocess.run(args, cwd=target, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
                              timeout=600, creationflags=_NO_WINDOW)
        need(done.returncode == 0, "ffmpeg could not extract the video frames. Check the video or export it as MP4")
        counts = {}
        for label in ("frame", "sheet"):
            count = sum(1 for f in target.glob(f"{label}-*.jpg") if f.stat().st_size)
            need(count > 0, f"ffmpeg produced no {label}s")
            counts[label] = count
        need(counts["sheet"] == (counts["frame"] + FRAMES_PER_SHEET - 1) // FRAMES_PER_SHEET, "Incomplete frame sheets")
        return {"fps": FPS, "directory": str(target), "frame_count": counts["frame"], "sheet_count": counts["sheet"],
                "layout": layout, "frames_per_sheet": FRAMES_PER_SHEET, "duration": info.duration, "orientation": orientation(info)}
    except Exception as error:
        shutil.rmtree(target, ignore_errors=True)
        if isinstance(error, subprocess.TimeoutExpired):
            raise Blocked("ffmpeg timed out") from None
        raise
