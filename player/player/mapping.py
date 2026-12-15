"""Projection mapping: the console's Map page places the picture's four corners on the projector output
and draws mask polygons that must stay black (windows, doorways); mpv draws that warp on everything it
plays with one GLSL user shader.

The warp arrives in the manifest ("map": {"warp": ...}) and, while the Map page is open, from a map
session thread that polls the console about every half second. It is kept in warp.json next to
manifest.json (the cached manifest is only rewritten when the playlist changes, so it cannot be trusted
with it) and given to every mpv instance. vo=gpu reads a shader file once per path for the life of its
video output, so each warp gets a file named after its own text; no warp means no shader at all, which
keeps mpv in its one-pass "dumb mode" (any user shader costs a Pi 4 about three more full-screen passes).
Known limit: vo=gpu also keeps the text of every shader file it has read until mpv restarts, half a KB to
a KB for a usual warp (50 KB at most), so a minute of dragging corners costs mpv about 100 KB of memory
(not measured on a Pi). mpv 0.36 and newer would also keep a compiled copy of each on the SD card for good;
install-player.sh switches that cache off in board.conf (an mpv already running cannot turn it off).

Calibration shows a numbered grid, white, black, Gray-code stripes and phase-shifted fringes with
overlay-add, which mpv draws after the shader: they are always raw projector pixels, whatever warp is on.
The camera's view of each goes to the console, where the browser decodes the stripes and fringes into the
projector pixel each camera pixel sees and builds the camera -> projector mesh the operator drags the
corners on (a calibration from a Pi without the fringes is read from the grid's crossings; a console from before
them refuses their frames, so the console is updated first). The camera is a USB webcam plugged into the Pi
when there is one (plugged in for this, so it wins over the room camera), else the room camera's stream."""
import hashlib
import io
import json
import logging
import math
import threading
import time
from pathlib import Path

import requests
from PIL import Image, ImageChops, ImageDraw

from . import __version__
from .camera import CameraError, find_usb_camera, grab_jpeg, usb_camera_name
from .config import PlayerConfig
from .mpv_client import MpvClient
from .screens import _font
from .sync import _write_json_atomic

log = logging.getLogger("piplayer.mapping")

# What the console may save (cloud/src/map.js validateWarp; checked again here because the numbers end up
# in shader text): coordinates are fractions of the projector output, origin top-left, y down, and may
# reach a little past the frame (a picture can overhang it).
COORD_MIN, COORD_MAX = -1.0, 2.0
MAX_MASKS, MIN_POINTS, MAX_POINTS = 16, 3, 64
MAX_WARP_BYTES = 16 * 1024
UNIT = ((0.0, 0.0), (1.0, 0.0), (1.0, 1.0), (0.0, 1.0))    # the picture's TL, TR, BR, BL

# The calibration patterns (sequence()), in projector pixels: grid lines every MINOR pixels (grey) and every
# MAJOR pixels (white, each crossing labelled "x,y" for people watching the live view; code never reads
# the labels), and Gray-code stripes that number every MINOR-pixel column and row, so the browser knows
# which crossing it is looking at on any lit surface, whichever way up the camera hangs.
MINOR, MAJOR = 40, 200
MINOR_GREY = 150
LABEL_SIZE = 26
# Each side's Gray code also gets its next bit on its own (hx, hy): stripes MINOR pixels wide whose edges
# fall in the middle of every MINOR-pixel cell, so a camera pixel on a cell's edge, which may read the cell
# stripes of either cell, still learns which cell it is in.
# Then PHASE_STEPS fringes a side: a cosine across the columns (then the rows) with a period of MINOR
# pixels, moved on a PHASE_STEPS-th of a period each time. Together they say where in its MINOR-pixel cell
# each camera pixel looks, to a fraction of a projector pixel; eight steps keep the projector's and the
# camera's gamma out of it up to its 6th harmonic. They go up in PHASE_ORDER, so each moves a quarter
# period or more from the one before and the camera clearly sees it change.
PHASE_STEPS = 8
PHASE_ORDER = (0, 4, 2, 6, 1, 5, 3, 7)
# mpv draws overlay-add images in id order, the last on top: the pattern takes the top id, so a NOW PLAYING or
# a notice (StatusScreens, 62) that comes up during a calibration stays under it, out of the camera's view
OVERLAY_ID = 63
FALLBACK_SIZE = (1920, 1080)  # when mpv cannot say its OSD size

HTTP_TIMEOUT = 3
POLL_SECONDS = 0.4            # until the console says otherwise (poll_ms), kept within POLL_RANGE
POLL_RANGE = (0.1, 5.0)
RETRY_SECONDS = 1.0           # after a failed poll
LIVE_SECONDS = 1.5
SETTLE_SECONDS = 12           # per pattern: how long the camera gets to show it
JOB_JOIN_SECONDS = 18         # one grab (camera.CAPTURE_TIMEOUT_SECONDS) and one upload
STOP_SECONDS = 2              # what a stopping daemon gives the session to wind down
MAX_FAILURES = 10
ERROR_MAX_LEN = 200
NO_CAMERA = "no camera: plug a USB webcam into the Pi, or set up its room camera"

# Two grabs, shrunk (JPEG draft mode decodes at 1/4 size, cheaply) and grey, show different pictures when
# more than CHANGED of their pixels moved CHANGE_LEVEL grey levels or more. On synthetic camera views the
# weakest real step (black content to the grid's thin lines, the projection a quarter of the view) moved
# 9 % of them, and two grabs of one pattern none: sensor noise averages out at this size, and the camera's
# clock overlay is far below CHANGED.
SMALL = (480, 270)
CHANGE_LEVEL = 20
CHANGED = 0.002


# --- the warp -------------------------------------------------------------------------------------------

def check(warp) -> dict | None:
    """`warp` with every number a float when it is one the console could have saved, else ValueError; None
    (no warp) stays None. Its numbers end up in shader text, so nothing else gets through."""
    if warp is None:
        return None
    if not isinstance(warp, dict):
        raise ValueError("warp is not an object")
    if len(json.dumps(warp, separators=(",", ":"))) > MAX_WARP_BYTES:
        raise ValueError(f"warp is over {MAX_WARP_BYTES} bytes")
    corners = _points(warp.get("corners"), 4, 4)
    turns = [(b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0])
             for a, b, c in zip(corners, corners[1:] + corners[:1], corners[2:] + corners[:2])]
    # either way round: corners given in mirror order flip the picture, which is a warp too
    if not (all(t > 0 for t in turns) or all(t < 0 for t in turns)):
        raise ValueError("corners are not a convex quad")
    h = homography(UNIT, corners)
    if h is None or invert(h) is None:
        raise ValueError("the corners give no usable homography")
    masks = warp.get("masks") or []
    if not isinstance(masks, list) or len(masks) > MAX_MASKS:
        raise ValueError(f"masks must be a list of at most {MAX_MASKS}")
    return {"corners": corners, "masks": [_points(m, MIN_POINTS, MAX_POINTS) for m in masks]}


def _points(value, least: int, most: int) -> list[list[float]]:
    if not isinstance(value, list) or not least <= len(value) <= most:
        raise ValueError(f"expected {least} points" if least == most else f"expected {least} to {most} points")
    out = []
    for p in value:
        # NaN fails the comparison and infinity the range; JSON true/false are ints to Python
        if not (isinstance(p, list) and len(p) == 2 and all(
                isinstance(v, (int, float)) and not isinstance(v, bool) and COORD_MIN <= v <= COORD_MAX for v in p)):
            raise ValueError(f"bad point {p!r:.40}")
        out.append([float(p[0]), float(p[1])])
    return out


def homography(src, dst) -> list[float] | None:
    """The projective map taking the 4 points `src` onto `dst`: row-major 3x3 with h33 = 1, None when the
    points are degenerate (three on a line)."""
    rows = []
    for (x, y), (u, v) in zip(src, dst):
        rows.append([x, y, 1.0, 0.0, 0.0, 0.0, -u * x, -u * y, u])
        rows.append([0.0, 0.0, 0.0, x, y, 1.0, -v * x, -v * y, v])
    for c in range(8):                      # Gauss-Jordan with partial pivoting
        p = max(range(c, 8), key=lambda r: abs(rows[r][c]))
        if abs(rows[p][c]) < 1e-12:
            return None
        rows[c], rows[p] = rows[p], rows[c]
        for r in range(8):
            if r != c and rows[r][c]:
                f = rows[r][c] / rows[c][c]
                rows[r] = [a - f * b for a, b in zip(rows[r], rows[c])]
    return [rows[i][8] / rows[i][i] for i in range(8)] + [1.0]


def invert(m) -> list[float] | None:
    """The inverse of a row-major 3x3 (adjugate over determinant), None when it is singular. Not rescaled:
    for the inverse of homography(), the third coordinate stays positive across the whole picture, which the
    shader relies on."""
    a, b, c, d, e, f, g, h, i = m
    A, B, C = e * i - f * h, -(d * i - f * g), d * h - e * g
    det = a * A + b * B + c * C
    if abs(det) < 1e-12:
        return None
    adj = [A, -(b * i - c * h), b * f - c * e, B, a * i - c * g, -(a * f - c * d), C, -(a * h - b * g), a * e - b * d]
    return [v / det for v in adj]


def _f(v: float) -> str:
    """A GLSL float literal ("1" is an int, and GLSL ES 3.00 does not turn ints into floats). Every number of
    the shader text comes through here: inf and nan have no literal, and a shader that does not compile shows
    as a blue screen instead of the picture, so they (and anything past a 32-bit float) are refused."""
    if not abs(v) < 3.4e38:
        raise ValueError(f"{v} cannot go in a shader")
    s = f"{v:.9g}"
    return s if "." in s or "e" in s else s + ".0"


def edges(points) -> list[tuple[float, float, float, float]]:
    """A polygon's edges a -> b as the shader's crossing test wants them: (ax, ay, by, dx/dy). An edge that
    climbs less than 1e-9 counts as flat (slope 0): its dx/dy could overflow to inf, and its slope would only
    matter to a pixel row whose centre fell inside so thin a band."""
    return [(ax, ay, by, (bx - ax) / (by - ay) if abs(by - ay) >= 1e-9 else 0.0)
            for (ax, ay), (bx, by) in zip(points, points[1:] + points[:1])]


def shader_text(warp: dict) -> str:
    """The mpv user shader for a checked warp. Each output pixel shows the picture's pixel that the inverse
    homography points at: black outside the picture, and black inside every mask (even-odd rule, so a mask
    may be concave). Everything is a constant: vo=gpu before mpv 0.42 has no shader parameters, and a loop
    must run to a constant bound in GLSL ES 3.00."""
    h = homography(UNIT, warp["corners"])
    g = invert(h) if h else None              # output position -> picture position
    if g is None or not all(math.isfinite(v) for v in g):
        raise ValueError("the corners give no usable homography")
    lines = ["//!HOOK OUTPUT", "//!BIND HOOKED", "//!DESC projection5000 warp", ""]
    tests = []
    for k, points in enumerate(warp["masks"]):
        # ponytail: every pixel in a mask's box tests all its edges; fine for a few windows and doorways,
        # dozens of big masks would want them drawn into a //!TEXTURE once instead
        e, xs, ys = edges(points), [p[0] for p in points], [p[1] for p in points]
        lines += [f"const vec4 p5k_mask{k}[{len(e)}] = vec4[{len(e)}](",
                  ",\n".join("    vec4(" + ", ".join(_f(v) for v in edge) + ")" for edge in e),
                  ");",
                  f"bool p5k_in_mask{k}(vec2 p) {{",
                  f"    if (p.x < {_f(min(xs))} || p.x > {_f(max(xs))} || p.y < {_f(min(ys))} || p.y > {_f(max(ys))})",
                  "        return false;",
                  "    bool inside = false;",
                  f"    for (int i = 0; i < {len(e)}; i++) {{",
                  f"        vec4 e = p5k_mask{k}[i];",
                  "        if ((e.y > p.y) != (e.z > p.y) && p.x < e.x + e.w * (p.y - e.y))",
                  "            inside = !inside;",
                  "    }",
                  "    return inside;",
                  "}",
                  ""]
        tests.append(f"p5k_in_mask{k}(HOOKED_pos)")
    rows = [", ".join(_f(v) for v in g[i:i + 3]) for i in (0, 3, 6)]
    lines += ["vec4 hook() {",
              "    vec3 q = vec3(HOOKED_pos, 1.0);",
              f"    vec3 p = vec3(dot(vec3({rows[0]}), q), dot(vec3({rows[1]}), q), dot(vec3({rows[2]}), q));",
              "    vec2 c = p.xy / p.z;",
              "    if (p.z <= 0.0 || c.x < 0.0 || c.y < 0.0 || c.x > 1.0 || c.y > 1.0)",
              "        return vec4(0.0, 0.0, 0.0, 1.0);"]
    if tests:
        lines += [f"    if ({' || '.join(tests)})", "        return vec4(0.0, 0.0, 0.0, 1.0);"]
    lines += ["    return HOOKED_tex(c);", "}", ""]
    return "\n".join(lines)


def apply(cfg: PlayerConfig, mpv: MpvClient, warp: dict | None) -> bool:
    """Hand mpv the shader for a checked `warp`, or no shader at all for None (the full frame, at no GPU
    cost): one set_property, so no frame shows half a change. True when mpv took it; then the files of
    earlier warps go (mpv reads a shader file once, when it is set)."""
    folder = cfg.manifest_path.parent / "map"
    path = None
    if warp is not None:
        try:
            text = shader_text(warp)
            path = folder / f"warp-{hashlib.sha256(text.encode()).hexdigest()[:12]}.glsl"
            if not path.is_file():
                folder.mkdir(parents=True, exist_ok=True)
                tmp = path.with_suffix(".tmp")
                tmp.write_text(text)
                tmp.replace(path)
        except (OSError, ValueError) as e:
            log.warning("cannot write the warp shader: %s", e)
            return False
    if not mpv.set_property("glsl-shaders", [str(path)] if path else []):
        log.warning("mpv refused the warp shader %s", path.name if path else "list (none)")
        return False
    for old in folder.glob("warp-*.glsl"):
        if old != path:
            try:
                old.unlink()
            except OSError as e:
                log.warning("cannot remove %s: %s", old, e)
    return True


def warp_path(cfg: PlayerConfig) -> Path:
    return cfg.manifest_path.parent / "warp.json"


def load_warp(cfg: PlayerConfig) -> dict | None:
    """warp.json: the warp this projector had last; None when there is none or it is unusable (logged)."""
    path = warp_path(cfg)
    if not path.is_file():
        return None
    try:
        return check(json.loads(path.read_text()))
    except (OSError, ValueError) as e:
        log.warning("ignoring %s: %s", path, e)
        return None


def map_supported(mpv: MpvClient) -> bool | None:
    """Whether this player can warp what it plays: not a Pi 0-3, whose mpv hands the video to a display plane
    (gpu-hwdec-interop=drmprime-overlay) that no shader reaches. None while mpv does not answer."""
    if not mpv.is_alive():
        return None
    return mpv.get_property("gpu-hwdec-interop") != "drmprime-overlay"


class ProjectionMap:
    """This projector's warp, kept in warp.json and given to every mpv instance, and the Map session thread
    while the console has one open. The main loop and the session thread both push the warp, so a lock makes
    every push the latest value."""

    def __init__(self, cfg: PlayerConfig):
        self.cfg = cfg
        self.value = load_warp(cfg)
        self.session: MapSession | None = None
        self._pid = None              # the mpv instance that has self.value
        self._lock = threading.Lock()

    def set(self, warp) -> bool:
        """Take the console's warp (checked here) and keep it; True when it changed. A bad one is logged and
        the current one stays."""
        try:
            warp = check(warp)
        except ValueError as e:
            log.warning("ignoring a projection map warp: %s", e)
            return False
        with self._lock:
            if warp == self.value:
                return False
            self.value, self._pid = warp, None
            try:
                _write_json_atomic(warp_path(self.cfg), warp)
            except OSError as e:
                log.warning("cannot save %s (the warp is lost at the next restart): %s", warp_path(self.cfg), e)
            return True

    def push(self, mpv: MpvClient) -> None:
        """Give mpv the warp unless this mpv instance has it already. A board that cannot warp gets no shader
        (map_supported): it would bend the status screens but not the video."""
        with self._lock:
            pid = mpv.get_pid()
            if pid is None or pid == self._pid:
                return
            if apply(self.cfg, mpv, self.value if map_supported(mpv) else None):
                self._pid = pid

    def follow(self, mpv: MpvClient, manifest: dict, camera=None) -> None:
        """After each sync: the manifest's warp (no "map" or no "warp" in it: none), unless a Map session is
        running, whose own polls are newer than any manifest; and a session thread when the console has one
        open ("session": true), one at a time."""
        if self.session is not None and self.session.is_alive():
            return
        block = manifest.get("map")
        block = block if isinstance(block, dict) else {}
        if self.set(block.get("warp")):
            log.info("projection map from the console: %s", "warped" if self.value else "full frame")
        self.push(mpv)
        if block.get("session"):
            self.session = MapSession(self.cfg, self, camera)
            self.session.start()

    def stop(self) -> None:
        """The daemon is stopping: end a session and take its pattern down now, whatever the session is
        waiting on (a poll, a grab); mpv keeps running without us, pattern and all."""
        if self.session is not None and self.session.is_alive():
            self.session.stop()
            self.session.mpv.command("overlay-remove", OVERLAY_ID)
            self.session.join(STOP_SECONDS)


# --- calibration patterns and camera frames ------------------------------------------------------------------

def _cells(n: int) -> int:
    return -(-n // MINOR)


def sequence(w: int, h: int) -> list[str]:
    """The calibration patterns for a w x h output, in the order they go up: the numbered grid; white and
    black, which give every camera pixel its own threshold; then the Gray-code stripes, gx0 (the finest) up
    to as many bits as number every MINOR-pixel column and the half-cell bit hx, then the rows' (6 + 1
    and 5 + 1 for 1920 x 1080); then the fringes, px<step> across the columns and py<step> down the rows,
    each side in PHASE_ORDER."""
    return (["grid", "white", "black"] + [f"gx{b}" for b in range((_cells(w) - 1).bit_length())] + ["hx"]
            + [f"gy{b}" for b in range((_cells(h) - 1).bit_length())] + ["hy"]
            + [f"px{k}" for k in PHASE_ORDER] + [f"py{k}" for k in PHASE_ORDER])


def render_pattern(kind: str, w: int, h: int) -> Image.Image:
    """Calibration pattern `kind` (see sequence()) as a grey image at the output's own size. The grid is drawn
    exactly as for the first, manual mapping of the Living Room (23 Nov 2026), which the browser's crossing
    finder was built on: PIL draws a 2 px line at x over pixels x and x+1, a 4 px one over x-1 to x+2."""
    if kind[:2] in ("px", "py"):
        step, across = int(kind[2:]), kind[1] == "x"
        n = w if across else h
        # at each pixel's middle (i + 0.5), so phase 0 falls on every cell's first edge, where the browser
        # counts from
        line = bytes(round(127.5 + 127.5 * math.cos(2 * math.pi * ((i + 0.5) / MINOR - step / PHASE_STEPS)))
                     for i in range(n))
        return Image.frombytes("L", (n, 1) if across else (1, n), line).resize((w, h), Image.NEAREST)
    img = Image.new("L", (w, h), 255 if kind == "white" else 0)
    draw = ImageDraw.Draw(img)
    if kind == "grid":
        for x in range(0, w, MINOR):
            if x % MAJOR:
                draw.line([(x, 0), (x, h)], fill=MINOR_GREY, width=2)
        for y in range(0, h, MINOR):
            if y % MAJOR:
                draw.line([(0, y), (w, y)], fill=MINOR_GREY, width=2)
        # every MAJOR pixels, and the frame's last column and row
        xs, ys = list(range(0, w, MAJOR)) + [w - 2], list(range(0, h, MAJOR)) + [h - 2]
        for x in xs:
            draw.line([(x, 0), (x, h)], fill=255, width=4)
        for y in ys:
            draw.line([(0, y), (w, y)], fill=255, width=4)
        font = _font("mono-semibold", LABEL_SIZE)
        for y in ys:
            for x in xs:
                label = f"{x},{y}" if (x, y) != (w - 2, h - 2) else f"{w},{h}"
                # below and right of the crossing, moved back inside the frame at its right and bottom edges
                tx = x + 8 if x < w - 100 else x - 8 - int(font.getlength(label))
                ty = y + 8 if y < h - 60 else y - 40
                box = draw.textbbox((tx, ty), label, font=font)
                draw.rectangle((box[0] - 4, box[1] - 3, box[2] + 4, box[3] + 3), fill=0)
                draw.text((tx, ty), label, font=font, fill=255)
    elif kind in ("hx", "hy"):
        across, half = kind[1] == "x", MINOR // 2
        for k in range(-(-(w if across else h) // half)):
            if (k ^ (k >> 1)) & 1:                # bit 0 of the Gray code of half cell k
                lo, hi = k * half, k * half + half - 1
                draw.rectangle((lo, 0, hi, h - 1) if across else (0, lo, w - 1, hi), fill=255)
    elif kind[:2] in ("gx", "gy"):
        bit, across = int(kind[2:]), kind[1] == "x"
        for c in range(_cells(w if across else h)):
            if (c ^ (c >> 1)) >> bit & 1:        # bit `bit` of the Gray code of cell c
                lo, hi = c * MINOR, c * MINOR + MINOR - 1
                draw.rectangle((lo, 0, hi, h - 1) if across else (0, lo, w - 1, hi), fill=255)
    return img


def _small(jpeg: bytes) -> Image.Image:
    """A camera frame shrunk and grey, for comparing grabs."""
    img = Image.open(io.BytesIO(jpeg))
    img.draft("L", SMALL)
    return img.convert("L").resize(SMALL)


def _changed(a: Image.Image, b: Image.Image) -> bool:
    """Whether two small frames show different pictures (see CHANGED)."""
    return sum(ImageChops.difference(a, b).histogram()[CHANGE_LEVEL:]) > CHANGED * a.width * a.height


def _headers(cfg: PlayerConfig) -> dict:
    return {"Authorization": f"Bearer {cfg.device_token}", "User-Agent": f"piplayer/{__version__}"}


def _poll_seconds(ms) -> float:
    if isinstance(ms, bool) or not isinstance(ms, (int, float)) or not math.isfinite(ms):
        return POLL_SECONDS
    return min(max(ms / 1000, POLL_RANGE[0]), POLL_RANGE[1])


class MapSession(threading.Thread):
    """The console's Map page is open for this projector (manifest "map": {"session": true}). Polls
    GET /api/map/<device_id> every poll_ms (0.4 s while a warp was saved in the last 30 s, so a dragged
    corner reaches the wall in about half a second, else 3 s), and takes the warp from every answer; runs
    the calibration sequence when calibrate_seq moves on; sends a live camera frame at most every
    LIVE_SECONDS, one a poll, while the page asks for one. Camera work runs as a job in a helper
    thread, one at a time, so a slow grab never holds a warp up.

    Ends when the console says the session is over, on stop(), or after MAX_FAILURES failed polls in a row,
    and the pattern always goes with it. It never raises: a broken session must not take the player down."""

    def __init__(self, cfg: PlayerConfig, projection_map: ProjectionMap, camera=None):
        super().__init__(name="map", daemon=True)
        self.cfg, self.map, self.camera = cfg, projection_map, camera
        self.mpv = MpvClient(cfg.mpv_socket)   # its own client, like the main loop's
        self.http = requests.Session()         # keep-alive: a poll every poll_ms
        self.state = "ready"                   # sent with every poll for the Map page
        self.errors = {"calibration": "", "live": ""}
        self.size = FALLBACK_SIZE
        self.why = "stopped"
        self._pattern = cfg.manifest_path.parent / "map" / "pattern.bgra"
        self._rev = 0
        self._failures = 0
        self._wanted = 0                       # the console's calibrate_seq
        self._calibrated = 0                   # calibrate_seq of the last calibration started or found done
        self._live_seq = 0
        self._next_live = 0.0
        self._job: threading.Thread | None = None
        # not _stop: Thread has a method of that name on Bookworm's Python 3.11, and is_alive() / join() call it
        self._stopping = threading.Event()

    def stop(self) -> None:
        self._stopping.set()

    def run(self) -> None:
        log.info("map session started")
        try:
            self.size = self._output_size()
            while not self._stopping.is_set():
                wait = self.step()
                if wait is None:
                    break
                self._stopping.wait(wait)
        except Exception:
            log.exception("map session failed")
            self.why = "failed"
        finally:
            self._stopping.set()
            # the pattern goes now, whatever the camera is doing; a calibration job also takes it down
            # itself on its way out, should it have put it back up meanwhile
            self.mpv.command("overlay-remove", OVERLAY_ID)
            if self._job is not None:
                self._job.join(JOB_JOIN_SECONDS)
            log.info("map session ended: %s", self.why)

    def step(self) -> float | None:
        """One poll and what it asks for: how long to wait before the next one, None once the session is over."""
        try:
            answer = self._poll()
        except (requests.RequestException, ValueError) as e:
            self._failures += 1
            log.warning("map poll failed (%d in a row): %s", self._failures, e)
            if self._failures >= MAX_FAILURES:
                self.why = f"{self._failures} polls failed in a row"
                return None
            return RETRY_SECONDS
        self._failures = 0
        if "warp" in answer:
            self.map.set(answer["warp"])
        self.map.push(self.mpv)
        if not answer.get("active"):
            self.why = "closed on the console"
            return None
        if isinstance(answer.get("rev"), int):
            self._rev = answer["rev"]
        if isinstance(answer.get("calibrate_seq"), int):
            self._wanted = answer["calibrate_seq"]
        self._next_job(answer)
        return _poll_seconds(answer.get("poll_ms"))

    def _poll(self) -> dict:
        w, h = self.size
        usb = find_usb_camera()
        r = self.http.get(
            f"{self.cfg.cms_url}/api/map/{self.cfg.device_id}", headers=_headers(self.cfg),
            params={"rev": self._rev, "state": self.state, "error": self.errors["calibration"] or self.errors["live"],
                    "w": w, "h": h, "seq_kinds": ",".join(sequence(w, h)),
                    "camera": f"USB webcam ({usb_camera_name(usb)})" if usb else ""},
            timeout=HTTP_TIMEOUT, verify=self.cfg.verify_tls,
        )
        r.raise_for_status()
        answer = r.json()
        if not isinstance(answer, dict):
            raise ValueError("the map answer is not an object")
        return answer

    def _next_job(self, answer: dict) -> None:
        """Start the next camera job unless one is running: a calibration when calibrate_seq moved on, else a
        live frame when one is due. A calibration whose frames are all in already ("calibrated") was run by
        an earlier session thread (one ends after ten failed polls, a restarted daemon starts a new one) and is
        not shown again over the picture the operator is lining up; one that was cut short runs again."""
        if self._job is not None and self._job.is_alive():
            return
        if self._wanted > 0 and self._wanted != self._calibrated:
            self._calibrated = self._wanted
            if not answer.get("calibrated"):
                self._start(self._calibrate, self._wanted)
                return
        if answer.get("live") and time.monotonic() >= self._next_live:
            self._next_live = time.monotonic() + LIVE_SECONDS
            self._start(self._send_live)

    def _start(self, job, *args) -> None:
        def guarded():
            try:
                job(*args)
            except Exception:
                log.exception("map camera job failed")
        self._job = threading.Thread(target=guarded, name="map-camera", daemon=True)
        self._job.start()

    def _camera_url(self) -> str:
        """A USB webcam plugged into the Pi, else the room camera's stream, else "" (no camera)."""
        return find_usb_camera() or (self.camera.rtsp_url if self.camera is not None else "") or ""

    def _grab(self, url: str) -> bytes:
        # the Wyze bridge's stream describes itself up front: no probing, a fresher frame sooner
        return grab_jpeg(url, fast=getattr(self.camera, "source", "") == "wyze")

    def _output_size(self) -> tuple[int, int]:
        """mpv's OSD size: the projector's own pixels, which overlays are drawn in 1:1."""
        w, h = self.mpv.get_property("osd-width"), self.mpv.get_property("osd-height")
        if isinstance(w, int) and isinstance(h, int) and w > 0 and h > 0:
            return w, h
        return FALLBACK_SIZE

    def _upload(self, kind: str, seq: int, data: bytes) -> None:
        r = requests.post(
            f"{self.cfg.cms_url}/api/map/{self.cfg.device_id}/frame?kind={kind}&seq={seq}",
            headers=_headers(self.cfg),
            files={"file": (f"{kind}.jpg", io.BytesIO(data), "image/jpeg")},
            timeout=HTTP_TIMEOUT, verify=self.cfg.verify_tls,
        )
        if r.status_code != 200:
            raise CameraError(f"frame upload failed: HTTP {r.status_code}")

    def _send_live(self) -> None:
        url = self._camera_url()
        if not url:
            self.errors["live"] = NO_CAMERA
            return
        if self.errors["calibration"] == NO_CAMERA:     # a camera came (a webcam plugged in): no longer true,
            self.errors["calibration"] = ""            # and a grab that fails says why below
        try:
            frame = self._grab(url)
            self._live_seq += 1
            self._upload("live", self._live_seq, frame)
        except (CameraError, requests.RequestException) as e:
            self.errors["live"] = f"live frame: {e}"[:ERROR_MAX_LEN]
            return
        self.errors["live"] = ""

    def _cancelled(self, seq: int) -> bool:
        """A calibration is given up when the session stops or the console asks for another one."""
        return self._stopping.is_set() or self._wanted != seq

    def _show(self, kind: str) -> None:
        """Put pattern `kind` up over everything mpv draws: opaque and at the output's own size, so it lands
        on the projector's pixels 1:1 whatever warp is on (mpv draws overlays after the shader)."""
        w, h = self.size
        self._pattern.parent.mkdir(parents=True, exist_ok=True)
        tmp = self._pattern.with_suffix(".tmp")
        # an opaque grey image is its own premultiplied BGRA: the grey three times, then 255
        tmp.write_bytes(render_pattern(kind, w, h).convert("RGBA").tobytes())
        tmp.replace(self._pattern)
        reply = self.mpv.command("overlay-add", OVERLAY_ID, 0, 0, str(self._pattern), 0, "bgra", w, h, w * 4)
        if reply is None or reply.get("error") != "success":
            raise RuntimeError(f"mpv did not show the {kind} pattern")

    def _calibrate(self, seq: int) -> None:
        """Every pattern of the calibration sequence in turn, each with the camera's view of it sent as frame
        <pattern> of `seq`."""
        self.errors["calibration"] = ""                # the last one's error is not this one's
        url = self._camera_url()
        if not url:
            self.errors["calibration"] = NO_CAMERA
            return
        self.size = self._output_size()
        kinds = sequence(*self.size)
        unclear = []
        try:
            frame = self._grab(url)            # the picture without a pattern: what the first one must change
            for n, kind in enumerate(kinds, 1):
                if self._cancelled(seq):
                    return
                self.state = f"calibrating {n}/{len(kinds)}"
                self._show(kind)
                frame, settled = self._settle(url, frame, seq)
                if frame is None:
                    return
                self._upload(kind, seq, frame)
                if not settled:
                    unclear.append(kind)
            self.errors["calibration"] = (f"the camera did not clearly see {', '.join(unclear)}"[:ERROR_MAX_LEN]
                                          if unclear else "")
        except (CameraError, requests.RequestException, OSError, RuntimeError) as e:
            self.errors["calibration"] = f"calibration: {e}"[:ERROR_MAX_LEN]
        finally:
            self.mpv.command("overlay-remove", OVERLAY_ID)
            self.state = "ready"

    def _settle(self, url: str, before: bytes, seq: int) -> tuple[bytes | None, bool]:
        """Grab until two frames in a row agree and both clearly differ from `before` (the last pattern's
        frame): the new pattern is up and the camera, and its exposure, have caught up. (frame, True); after
        SETTLE_SECONDS the last frame and False (the browser can still try it); (None, False) once the
        calibration is given up."""
        ref, last = _small(before), None
        deadline = time.monotonic() + SETTLE_SECONDS
        while not self._cancelled(seq):
            frame = self._grab(url)
            small = _small(frame)
            if last is not None and _changed(ref, last) and _changed(ref, small) and not _changed(last, small):
                return frame, True
            last = small
            if time.monotonic() >= deadline:
                return frame, False
        return None, False
