"""Room camera: grab one JPEG from the RTSP stream with ffmpeg every N seconds
and upload it to the CMS (POST /api/camera/<device_id>, like screenshots.py).
grab_jpeg also reads a USB webcam plugged into the Pi (find_usb_camera), which
the Map session uses for its calibration (mapping.py).

Runs in its own daemon thread so a hung camera never blocks the sync loop;
one capture is in flight at a time. Failures are logged at most once per
LOG_EVERY_SECONDS and surfaced to the console as `error` (sent up as the
camera_error sync param by the daemon)."""
import glob
import io
import logging
import os
import subprocess
import threading
import time

import requests

from . import __version__
from .config import CAMERA_MIN_INTERVAL, PlayerConfig

log = logging.getLogger("piplayer.camera")

CAPTURE_TIMEOUT_SECONDS = 15
MAX_JPEG_BYTES = 2 * 1024 * 1024
ERROR_MAX_LEN = 200
LOG_EVERY_SECONDS = 600

# A USB webcam (UVC) plugged into the Pi: udev names its picture node in /dev/v4l/by-id, the same path
# whichever socket it is in and whichever /dev/videoN it got (index1 is its metadata node). The Pi's own
# codec and ISP nodes are not USB, so they never match.
USB_CAMERA_GLOB = "/dev/v4l/by-id/usb-*-video-index0"
# Asked of the webcam: MJPEG, which carries full size over USB 2 (raw YUYV manages 1080p a few frames a
# second), at this size or the nearest the driver has. One without MJPEG (YUYV only: capture dongles, older
# webcams) is asked again in its own format.
USB_CAMERA_SIZE = "1920x1080"
# A webcam's first frames after it is opened can be badly exposed while its auto exposure settles: the
# frames of the first USB_WARMUP_SECONDS are dropped, so the one kept is exposed for what the camera sees.
# ponytail: one open per grab plus a fixed warm-up (about 1.5 s a frame); keep the device open, or lock
# its exposure with v4l2-ctl during a calibration, if real calibrations come out slow or noisy.
USB_WARMUP_SECONDS = 1.0


class CameraError(Exception):
    pass


def find_usb_camera(pattern: str = USB_CAMERA_GLOB) -> str:
    """The picture node of the USB webcam plugged in (the first by name if there are more), "" for none."""
    found = sorted(glob.glob(pattern))
    return found[0] if found else ""


def usb_camera_name(path: str) -> str:
    """What the webcam calls itself (the kernel's name for its node), else its by-id name; at most 60
    characters, for the console's Map page."""
    try:
        node = os.path.basename(os.path.realpath(path))
        with open(f"/sys/class/video4linux/{node}/name", errors="replace") as f:
            name = f.read().strip()
    except OSError:
        name = ""
    return (name or os.path.basename(path).removeprefix("usb-").removesuffix("-video-index0").replace("_", " "))[:60]


def grab_jpeg(rtsp_url: str, fast: bool = False) -> bytes:
    """One frame from the stream as JPEG bytes (see config.py for the two
    PIPLAYER_CAMERA_* test hooks). `fast` skips ffmpeg's stream probing, as the
    Wyze bridge's own snapshots do: by default ffmpeg reads about 20 frames to
    learn the frame rate and then hands back the first of them, a second old.
    Only for a stream that describes itself up front (the bridge's does).
    A /dev path is a USB webcam (find_usb_camera): read through V4L2 as MJPEG,
    else in the webcam's own format; `fast` does not apply."""
    snapshot_file = os.environ.get("PIPLAYER_CAMERA_SNAPSHOT_FILE")
    if snapshot_file:
        try:
            with open(snapshot_file, "rb") as f:
                data = f.read()
        except OSError as e:
            raise CameraError(f"snapshot file: {e}") from e
    else:
        ffmpeg = os.environ.get("PIPLAYER_CAMERA_FFMPEG") or "ffmpeg"
        head = [ffmpeg, "-nostdin", "-loglevel", "error"]
        if rtsp_url.startswith("/dev/"):
            webcam = ["-video_size", USB_CAMERA_SIZE, "-i", rtsp_url, "-ss", f"{USB_WARMUP_SECONDS:g}"]
            attempts = [["-f", "v4l2", "-input_format", "mjpeg"] + webcam, ["-f", "v4l2"] + webcam]
        else:
            args = ["-analyzeduration", "0", "-probesize", "32"] if fast else []
            if rtsp_url.lower().startswith("rtsp://"):
                args += ["-rtsp_transport", "tcp"]      # ffmpeg rejects the option on non-RTSP inputs
            attempts = [args + ["-i", rtsp_url] + (["-map", "0:v:0"] if fast else [])]
        for args in attempts:                          # the next only after an ffmpeg that ran and failed
            try:
                proc = subprocess.run(head + args + ["-frames:v", "1", "-q:v", "5", "-f", "image2", "-"],
                                      capture_output=True, timeout=CAPTURE_TIMEOUT_SECONDS)
            except subprocess.TimeoutExpired as e:
                raise CameraError(f"ffmpeg timed out after {CAPTURE_TIMEOUT_SECONDS}s (camera unreachable?)") from e
            except OSError as e:
                raise CameraError(f"cannot run {ffmpeg}: {e}") from e
            if proc.returncode == 0:
                break
        if proc.returncode != 0:
            detail = (proc.stderr or b"").decode("utf-8", "replace").strip().splitlines()
            raise CameraError(f"ffmpeg failed (exit {proc.returncode}): {detail[-1] if detail else 'no output'}")
        data = proc.stdout or b""
    if not data.startswith(b"\xff\xd8\xff"):
        raise CameraError("ffmpeg produced no JPEG frame")
    if len(data) > MAX_JPEG_BYTES:
        raise CameraError(f"snapshot too large ({len(data)} bytes, max {MAX_JPEG_BYTES})")
    return data


def upload(cfg: PlayerConfig, data: bytes) -> None:
    r = requests.post(
        f"{cfg.cms_url}/api/camera/{cfg.device_id}",
        headers={
            "Authorization": f"Bearer {cfg.device_token}",
            "User-Agent": f"piplayer/{__version__}",
        },
        files={"file": (f"{cfg.device_id}.jpg", io.BytesIO(data), "image/jpeg")},
        timeout=15,
        verify=cfg.verify_tls,
    )
    if r.status_code != 200:
        raise CameraError(f"upload failed: HTTP {r.status_code} {r.text[:80]}")


class CameraCapture(threading.Thread):
    """Background capture + upload loop. `error` is "" while the last cycle
    worked, else a short text for the console. `source`/`rtsp_url` start from
    config.toml and can be re-pointed at runtime by camera_config (the console's
    zero-config answer); with no URL the loop idles."""

    def __init__(self, cfg: PlayerConfig):
        super().__init__(name="camera", daemon=True)
        self.cfg = cfg
        self.source = cfg.camera_source
        self.rtsp_url = cfg.camera_rtsp_url
        self.interval = cfg.camera_snapshot_interval_seconds
        self.error = ""
        self._stop = threading.Event()
        self._last_log = -LOG_EVERY_SECONDS  # so the first failure is always logged

    def update_interval(self, seconds: int) -> None:
        new = max(CAMERA_MIN_INTERVAL, int(seconds))
        if new != self.interval:
            log.info("camera interval updated: %ds -> %ds", self.interval, new)
            self.interval = new

    def set_source(self, source: str, rtsp_url: str) -> None:
        if (source, rtsp_url) == (self.source, self.rtsp_url):
            return
        log.info("camera source updated: %s %s -> %s %s", self.source, self.rtsp_url, source, rtsp_url)
        self.source, self.rtsp_url = source, rtsp_url
        self.error = ""

    def stop(self) -> None:
        self._stop.set()

    def capture_once(self) -> bool:
        if not self.rtsp_url:
            return False
        try:
            upload(self.cfg, grab_jpeg(self.rtsp_url))
        except (CameraError, requests.RequestException) as e:
            self._fail(f"{e}")
            return False
        except Exception as e:
            self._fail(f"{type(e).__name__}: {e}")
            return False
        if self.error:
            log.info("camera snapshot ok again")
        self.error = ""
        return True

    def _fail(self, text: str) -> None:
        self.error = text[:ERROR_MAX_LEN]
        now = time.monotonic()
        if now - self._last_log >= LOG_EVERY_SECONDS:
            self._last_log = now
            log.warning("camera snapshot failed: %s", self.error)

    def run(self) -> None:
        log.info("camera capture started: %s every %ds", self.rtsp_url or "(no camera yet)", self.interval)
        while not self._stop.is_set():
            self.capture_once()
            self._stop.wait(self.interval)
