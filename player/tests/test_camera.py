"""Room camera: ffmpeg capture in a background thread, upload shape, error surfacing."""
import dataclasses
import subprocess
import threading
import time

import pytest

from fakes import FakeCms, FakeMpv
from player import camera as camera_mod
from player import daemon
from player.camera import CameraCapture, CameraError, grab_jpeg
from player.daemon import PlayerState, run_cycle
from player.mpv_client import MpvClient

JPEG = b"\xff\xd8\xff\xe0" + b"\x00" * 64 + b"\xff\xd9"


@pytest.fixture
def cam_cfg(cfg):
    return dataclasses.replace(cfg, camera_source="rtsp", camera_rtsp_url="rtsp://cam.test/live",
                               camera_snapshot_interval_seconds=5)


@pytest.fixture
def cms(monkeypatch):
    c = FakeCms()
    c.install(monkeypatch)
    monkeypatch.setattr(daemon, "capture_and_upload", lambda cfg, mpv: True)
    return c


@pytest.fixture
def mpv(monkeypatch):
    fake = FakeMpv()
    fake.install(monkeypatch)
    return fake


@pytest.fixture
def ffmpeg(monkeypatch):
    """Fake subprocess.run: records (cmd, timeout), returns `result` or raises `raises`."""
    state = {"result": subprocess.CompletedProcess([], 0, stdout=JPEG, stderr=b""), "raises": None, "calls": []}

    def run(cmd, capture_output=False, timeout=None):
        state["calls"].append((list(cmd), timeout))
        if state["raises"]:
            raise state["raises"]
        return state["result"]

    monkeypatch.setattr(camera_mod.subprocess, "run", run)
    monkeypatch.delenv("PIPLAYER_CAMERA_SNAPSHOT_FILE", raising=False)
    monkeypatch.delenv("PIPLAYER_CAMERA_FFMPEG", raising=False)
    return state


def test_grab_runs_ffmpeg_with_tcp_and_timeout(ffmpeg):
    assert grab_jpeg("rtsp://cam.test/live") == JPEG
    cmd, timeout = ffmpeg["calls"][0]
    assert cmd[0] == "ffmpeg" and timeout == 15
    assert cmd[-1] == "-" and "rtsp://cam.test/live" in cmd
    assert cmd[cmd.index("-rtsp_transport") + 1] == "tcp"
    assert cmd[cmd.index("-frames:v") + 1] == "1" and cmd[cmd.index("-f") + 1] == "image2"


def test_non_rtsp_input_skips_the_transport_option(ffmpeg):
    grab_jpeg("http://cam.test/mjpeg")
    assert "-rtsp_transport" not in ffmpeg["calls"][0][0]


def test_a_usb_webcam_is_read_through_v4l2_as_mjpeg_and_its_warm_up_dropped(ffmpeg):
    webcam = "/dev/v4l/by-id/usb-Razer_Inc_Razer_Kiyo_V2_X-video-index0"
    assert grab_jpeg(webcam, fast=True) == JPEG
    cmd = ffmpeg["calls"][0][0]
    assert cmd[cmd.index("-f") + 1] == "v4l2" and cmd[cmd.index("-input_format") + 1] == "mjpeg"
    assert cmd[cmd.index("-video_size") + 1] == "1920x1080" and cmd[cmd.index("-i") + 1] == webcam
    assert cmd.index("-i") < cmd.index("-ss") and cmd[cmd.index("-ss") + 1] == "1"   # dropped after opening
    assert "-rtsp_transport" not in cmd and "-probesize" not in cmd and "-map" not in cmd
    assert cmd[cmd.index("-frames:v") + 1] == "1" and cmd[-1] == "-"


def test_a_webcam_without_mjpeg_is_asked_again_in_its_own_format(ffmpeg, monkeypatch):
    webcam = "/dev/v4l/by-id/usb-Elgato_Cam_Link_4K-video-index0"
    answers = [subprocess.CompletedProcess([], 1, stdout=b"", stderr=b"Cannot find a proper format\nInvalid argument\n"),
               subprocess.CompletedProcess([], 0, stdout=JPEG, stderr=b"")]
    calls = []

    def run(cmd, capture_output=False, timeout=None):
        calls.append(list(cmd))
        return answers[len(calls) - 1]
    monkeypatch.setattr(camera_mod.subprocess, "run", run)
    assert grab_jpeg(webcam) == JPEG
    mjpeg, own = calls
    assert mjpeg[mjpeg.index("-input_format") + 1] == "mjpeg" and "-input_format" not in own
    assert own[own.index("-f") + 1] == "v4l2" and own[own.index("-i") + 1] == webcam and own[own.index("-ss") + 1] == "1"
    # both refused: the second answer is the error; a timeout is not tried again
    answers[1] = subprocess.CompletedProcess([], 1, stdout=b"", stderr=b"Device or resource busy\n")
    calls.clear()
    with pytest.raises(CameraError, match="busy"):
        grab_jpeg(webcam)
    assert len(calls) == 2
    def hung(cmd, capture_output=False, timeout=None):
        calls.append(list(cmd))
        raise subprocess.TimeoutExpired(cmd, timeout)
    monkeypatch.setattr(camera_mod.subprocess, "run", hung)
    calls.clear()
    with pytest.raises(CameraError, match="timed out"):
        grab_jpeg(webcam)
    assert len(calls) == 1


def test_a_webcam_name_that_is_not_utf8_never_fails(monkeypatch):
    import io

    def fake_open(path, mode="r", errors=None, **kw):
        assert path.startswith("/sys/class/video4linux/")
        return io.TextIOWrapper(io.BytesIO(b"Cam\xff\xfe 2\n"), encoding="utf-8", errors=errors)
    monkeypatch.setattr(camera_mod, "open", fake_open, raising=False)
    assert camera_mod.usb_camera_name("/dev/v4l/by-id/usb-X_Cam-video-index0") == "Cam\ufffd\ufffd 2"


def test_the_usb_webcam_is_the_first_by_id_picture_node(tmp_path):
    for name in ("usb-Zeta_Cam-video-index0", "usb-Alpha_Cam-video-index1", "usb-Alpha_Cam-video-index0",
                 "platform-fe801000.csi-video-index0"):
        (tmp_path / name).write_text("")
    pattern = str(tmp_path / "usb-*-video-index0")
    assert camera_mod.find_usb_camera(pattern) == str(tmp_path / "usb-Alpha_Cam-video-index0")
    assert camera_mod.find_usb_camera(str(tmp_path / "none-*")) == ""


def test_a_usb_webcam_without_a_kernel_name_is_named_by_its_link(tmp_path):
    link = tmp_path / "usb-Razer_Inc_Razer_Kiyo_V2_X-video-index0"
    assert camera_mod.usb_camera_name(str(link)) == "Razer Inc Razer Kiyo V2 X"


def test_ffmpeg_binary_env_hook(ffmpeg, monkeypatch):
    monkeypatch.setenv("PIPLAYER_CAMERA_FFMPEG", "/tmp/fake-ffmpeg")
    grab_jpeg("rtsp://x")
    assert ffmpeg["calls"][0][0][0] == "/tmp/fake-ffmpeg"


def test_snapshot_file_env_hook_skips_ffmpeg(ffmpeg, monkeypatch, tmp_path):
    f = tmp_path / "snap.jpg"
    f.write_bytes(JPEG)
    monkeypatch.setenv("PIPLAYER_CAMERA_SNAPSHOT_FILE", str(f))
    assert grab_jpeg("rtsp://x") == JPEG
    assert ffmpeg["calls"] == []


@pytest.mark.parametrize("result, text", [
    (subprocess.CompletedProcess([], 1, stdout=b"", stderr=b"x\nConnection refused\n"), "exit 1"),
    (subprocess.CompletedProcess([], 0, stdout=b"not a jpeg", stderr=b""), "no JPEG"),
    (subprocess.CompletedProcess([], 0, stdout=JPEG + b"\x00" * (2 * 1024 * 1024), stderr=b""), "too large"),
])
def test_grab_failures_raise_clear_errors(ffmpeg, result, text):
    ffmpeg["result"] = result
    with pytest.raises(CameraError, match=text):
        grab_jpeg("rtsp://x")


def test_grab_timeout(ffmpeg):
    ffmpeg["raises"] = subprocess.TimeoutExpired(["ffmpeg"], 15)
    with pytest.raises(CameraError, match="timed out"):
        grab_jpeg("rtsp://x")


def test_capture_uploads_like_screenshots(cam_cfg, cms, ffmpeg):
    cam = CameraCapture(cam_cfg)
    assert cam.capture_once() is True
    assert cam.error == ""
    url, headers, files = cms.upload_calls[0]
    assert url == "http://cms.test/api/camera/dev-1"
    assert headers["Authorization"] == "Bearer tok" and headers["User-Agent"].startswith("piplayer/")
    assert files == {"file": ("dev-1.jpg", JPEG, "image/jpeg")}


def test_capture_failure_sets_error_and_logs_once_per_10_min(cam_cfg, cms, ffmpeg, caplog, monkeypatch):
    ffmpeg["result"] = subprocess.CompletedProcess([], 1, stdout=b"", stderr=b"Connection refused")
    now = [10.0]  # seconds after boot: the first failure must still be logged
    monkeypatch.setattr(camera_mod.time, "monotonic", lambda: now[0])
    cam = CameraCapture(cam_cfg)
    with caplog.at_level("WARNING", logger="piplayer.camera"):
        for _ in range(3):
            assert cam.capture_once() is False
        now[0] += 601
        cam.capture_once()
    assert "Connection refused" in cam.error and len(cam.error) <= 200
    assert cms.upload_calls == []
    assert sum("camera snapshot failed" in r.message for r in caplog.records) == 2
    # recovery clears the error
    ffmpeg["result"] = subprocess.CompletedProcess([], 0, stdout=JPEG, stderr=b"")
    assert cam.capture_once() is True and cam.error == ""


def test_upload_http_error_is_surfaced(cam_cfg, cms, ffmpeg):
    cms.post_status = 500
    cam = CameraCapture(cam_cfg)
    assert cam.capture_once() is False
    assert "HTTP 500" in cam.error


def test_upload_unreachable_is_surfaced(cam_cfg, cms, ffmpeg):
    cms.unreachable = True
    cam = CameraCapture(cam_cfg)
    assert cam.capture_once() is False
    assert "cannot connect" in cam.error


def test_update_interval_floor(cam_cfg):
    cam = CameraCapture(cam_cfg)
    cam.update_interval(2)
    assert cam.interval == 5
    cam.update_interval(30)
    assert cam.interval == 30


def test_thread_loops_and_stops(cam_cfg, cms, ffmpeg):
    cam = CameraCapture(cam_cfg)
    cam.interval = 0.01
    cam.start()
    deadline = time.monotonic() + 5
    while len(cms.upload_calls) < 3 and time.monotonic() < deadline:
        time.sleep(0.01)
    cam.stop()
    cam.join(timeout=5)
    assert not cam.is_alive() and len(cms.upload_calls) >= 3


def test_hung_ffmpeg_never_blocks_the_sync_loop(cam_cfg, cms, mpv, monkeypatch, tmp_path):
    release = threading.Event()
    started = threading.Event()

    def hang(cmd, capture_output=False, timeout=None):
        started.set()
        release.wait(10)
        return subprocess.CompletedProcess([], 0, stdout=JPEG, stderr=b"")

    monkeypatch.setattr(camera_mod.subprocess, "run", hang)
    monkeypatch.delenv("PIPLAYER_CAMERA_SNAPSHOT_FILE", raising=False)
    cam = CameraCapture(cam_cfg)
    cam.error = "camera unreachable"
    cam.start()
    assert started.wait(5)
    cms.manifest["camera_interval_seconds"] = 20
    client = MpvClient(tmp_path / "mpv.sock")
    state = PlayerState(backoff=5)
    t0 = time.monotonic()
    assert run_cycle(cam_cfg, client, state, camera=cam) is not None
    assert time.monotonic() - t0 < 2
    assert cms.sync_calls[-1]["camera_error"] == "camera unreachable"
    assert cam.interval == 20            # manifest cadence applied while the capture was still running
    release.set()
    cam.stop()
    cam.join(timeout=5)
