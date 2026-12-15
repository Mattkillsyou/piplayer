"""Projection mapping (mapping.py): the warp's math and shader, mpv and warp.json, the calibration patterns,
and the Map session's polls against a fake console and a fake camera looking at mpv's overlay."""
import io
import json
import math
import re
import subprocess
import threading
from pathlib import Path

import pytest
import requests
from PIL import Image, ImageChops, ImageStat

from fakes import FakeMpv, FakeResponse
from player import mapping
from player.mpv_client import MpvClient
from player.status import StatusScreens

QUAD = [[0.1, 0.05], [0.92, 0.12], [0.85, 0.95], [0.05, 0.88]]
TRIANGLE = [[0.4, 0.4], [0.6, 0.4], [0.5, 0.6]]
NOTCHED = [[0.7, 0.2], [0.8, 0.2], [0.8, 0.5], [0.75, 0.3], [0.7, 0.5]]     # concave: a notch from below
FRINGES = [f"px{k}" for k in mapping.PHASE_ORDER] + [f"py{k}" for k in mapping.PHASE_ORDER]


@pytest.fixture
def mpv(monkeypatch):
    fake = FakeMpv()
    fake.props.update({"glsl-shaders": [], "osd-width": 320, "osd-height": 180})
    fake.install(monkeypatch)
    return fake


@pytest.fixture
def client(tmp_path):
    return MpvClient(tmp_path / "mpv.sock")


def at(m, x, y):
    w = m[6] * x + m[7] * y + m[8]
    return (m[0] * x + m[1] * y + m[2]) / w, (m[3] * x + m[4] * y + m[5]) / w


def shaders(mpv):
    """Every glsl-shaders list mpv was given, in order."""
    return [c[2] for c in mpv.commands("set_property") if c[1] == "glsl-shaders"]


# ------------------------------------------------------------------ the warp ---

def test_the_homography_puts_the_picture_on_the_quad_and_its_inverse_takes_it_back():
    h = mapping.homography(mapping.UNIT, QUAD)
    g = mapping.invert(h)
    for (u, v), (x, y) in zip(mapping.UNIT, QUAD):
        assert at(h, u, v) == pytest.approx((x, y), abs=1e-9)
        assert at(g, x, y) == pytest.approx((u, v), abs=1e-9)
    assert mapping.invert(mapping.homography(mapping.UNIT, mapping.UNIT)) == pytest.approx([1, 0, 0, 0, 1, 0, 0, 0, 1])
    assert mapping.homography(mapping.UNIT, [[0, 0], [1, 0], [2, 0], [3, 0]]) is None


def shade(text, x, y):
    """What the shader text draws at output position (x, y): the picture position it samples, or None for
    black. Reads the constants out of the text and runs the shader's own tests on them."""
    rows = [[float(v) for v in r.split(",")] for r in re.findall(r"dot\(vec3\(([^)]*)\), q\)", text)]
    p = [r[0] * x + r[1] * y + r[2] for r in rows]
    if p[2] <= 0 or not (0 <= p[0] / p[2] <= 1 and 0 <= p[1] / p[2] <= 1):
        return None
    for body in re.findall(r"const vec4 p5k_mask\d+\[\d+\] = vec4\[\d+\]\((.*?)\);", text, re.S):
        inside = False
        for edge in re.findall(r"vec4\(([^)]*)\)", body):
            ax, ay, by, slope = (float(v) for v in edge.split(","))
            if (ay > y) != (by > y) and x < ax + slope * (y - ay):
                inside = not inside
        if inside:
            return None
    return p[0] / p[2], p[1] / p[2]


def test_the_shader_samples_through_the_inverse_homography_and_draws_outside_and_masks_black():
    text = mapping.shader_text(mapping.check({"corners": QUAD, "masks": [TRIANGLE, NOTCHED]}))
    assert text.startswith("//!HOOK OUTPUT\n//!BIND HOOKED\n//!DESC projection5000 warp\n")
    assert text.count("return vec4(0.0, 0.0, 0.0, 1.0);") == 2 and "return HOOKED_tex(c);" in text
    # constants only, each a float literal: GLSL ES 3.00 turns no int into a float
    numbers = [n for args in re.findall(r"vec[34]\(([-\d.e+, ]+)\)", text) for n in args.split(",")]
    numbers += re.findall(r"p\.[xy] [<>] ([-\d.e+]+)", text)
    assert len(numbers) > 40 and all("." in n or "e" in n for n in numbers)
    h = mapping.homography(mapping.UNIT, QUAD)
    for u, v in [(0.25, 0.25), (0.75, 0.75), (0.2, 0.8), (0.9, 0.1)]:
        assert shade(text, *at(h, u, v)) == pytest.approx((u, v), abs=1e-6)
    assert shade(text, 0.02, 0.02) is None                 # outside the picture
    assert shade(text, 0.5, 0.47) is None                  # in the triangle
    assert shade(text, 0.75, 0.25) is None                 # in the concave mask
    assert shade(text, 0.75, 0.42) is not None             # in its notch: the picture shows
    assert shade(text, 0.38, 0.47) is not None


def test_a_nearly_flat_mask_edge_and_any_non_number_stay_out_of_the_shader():
    """An edge climbing 1e-310 would have a slope of inf, which GLSL cannot read (vo=gpu then shows its blue error
    frame instead of the picture): it counts as flat. And every number of the text is checked on its way in."""
    text = mapping.shader_text(mapping.check({"corners": QUAD, "masks": [[[0.1, 0.0], [0.5, 1e-310], [0.3, 0.5]]]}))
    numbers = [n for args in re.findall(r"vec[34]\(([-\d.e+, ]+)\)", text) for n in args.split(",")]
    assert "inf" not in text and "nan" not in text and all(math.isfinite(float(n)) for n in numbers)
    assert shade(text, 0.3, 0.2) is None and shade(text, 0.3, 0.6) is not None      # the mask still masks
    for bad in (float("inf"), float("-inf"), float("nan"), 1e39):
        with pytest.raises(ValueError):
            mapping._f(bad)


@pytest.mark.parametrize("warp", [
    {"corners": QUAD[:3]},
    {"corners": QUAD[:3] + [[0.05, float("nan")]]},
    {"corners": QUAD[:3] + [[0.05, 2.5]]},                    # more than one output off the frame
    {"corners": QUAD[:3] + [[True, 0.88]]},                   # JSON true is an int to Python
    {"corners": [QUAD[0], QUAD[2], QUAD[1], QUAD[3]]},        # edges crossing
    {"corners": [[0, 0], [0.5, 0.5], [1, 1], [0, 1]]},        # three corners on a line
    {"corners": QUAD, "masks": [[[0, 0], [1, 1]]]},
    {"corners": QUAD, "masks": [TRIANGLE] * 17},
    {"corners": QUAD, "masks": [[[0.5, 0.5]] * 65]},
    {"corners": QUAD, "masks": [TRIANGLE], "note": "x" * 17000},
    [QUAD],
])
def test_a_warp_the_console_could_not_have_saved_is_refused(warp):
    with pytest.raises(ValueError):
        mapping.check(warp)


def test_a_good_warp_comes_back_as_floats_either_way_round():
    assert mapping.check(None) is None
    assert mapping.check({"corners": [[0, 0], [1, 0], [1, 1], [0, 1]]}) == {
        "corners": [[0.0, 0.0], [1.0, 0.0], [1.0, 1.0], [0.0, 1.0]], "masks": []}
    mirrored = [QUAD[1], QUAD[0], QUAD[3], QUAD[2]]             # rear projection
    assert mapping.check({"corners": mirrored, "masks": [NOTCHED]})["masks"] == [NOTCHED]


def test_each_warp_gets_its_own_shader_file_and_no_warp_no_shader(cfg, mpv, client):
    folder = cfg.manifest_path.parent / "map"
    one, two = mapping.check({"corners": QUAD}), mapping.check({"corners": QUAD, "masks": [TRIANGLE]})
    assert mapping.apply(cfg, client, one)
    [first] = mpv.props["glsl-shaders"]
    assert Path(first).parent == folder and Path(first).read_text() == mapping.shader_text(one)
    assert mapping.apply(cfg, client, two)                   # a new name: vo=gpu reads a path only once
    [second] = mpv.props["glsl-shaders"]
    assert second != first and not Path(first).exists()
    assert mapping.apply(cfg, client, None)
    assert mpv.props["glsl-shaders"] == [] and list(folder.glob("warp-*.glsl")) == []
    mpv.fail_commands.add("set_property")
    assert not mapping.apply(cfg, client, one)               # refused: the caller tries again


def test_the_warp_is_kept_in_warp_json_and_given_to_every_new_mpv(cfg, mpv, client):
    pm = mapping.ProjectionMap(cfg)
    assert pm.value is None
    assert pm.set({"corners": QUAD}) and not pm.set({"corners": QUAD})
    assert json.loads(mapping.warp_path(cfg).read_text())["corners"] == QUAD
    pm.push(client)
    pm.push(client)
    assert len(shaders(mpv)) == 1                          # once per mpv instance
    mpv.restart()
    pm.push(client)
    assert len(shaders(mpv)) == 2 and shaders(mpv)[0] == shaders(mpv)[1]
    assert not pm.set({"corners": QUAD[:3]}) and pm.value["corners"] == QUAD    # a bad one changes nothing
    assert mapping.ProjectionMap(cfg).value == pm.value    # a restarted daemon starts from warp.json
    mapping.warp_path(cfg).write_text("{not json")
    assert mapping.ProjectionMap(cfg).value is None


def test_a_pi_that_hands_its_video_to_a_display_plane_gets_no_shader(cfg, mpv, client):
    mpv.props["gpu-hwdec-interop"] = "drmprime-overlay"
    pm = mapping.ProjectionMap(cfg)
    pm.set({"corners": QUAD})
    pm.push(client)
    assert shaders(mpv) == [[]] and mapping.map_supported(client) is False
    mpv.alive = False
    assert mapping.map_supported(client) is None


def test_after_a_sync_the_manifest_warp_counts_unless_a_session_runs(cfg, mpv, client, monkeypatch):
    release = threading.Event()
    monkeypatch.setattr(mapping.MapSession, "run", lambda self: release.wait(10))
    pm = mapping.ProjectionMap(cfg)
    pm.follow(client, {"map": {"warp": {"corners": QUAD}}})
    assert pm.value["corners"] == QUAD and len(shaders(mpv)) == 1 and pm.session is None
    pm.follow(client, {"map": {"warp": {"corners": QUAD}, "session": True}})
    first = pm.session
    pm.follow(client, {"map": {"session": True}})           # its polls are newer than any manifest
    assert pm.session is first and first.is_alive() and pm.value["corners"] == QUAD
    release.set()
    first.join(5)
    pm.follow(client, {})                                    # Reset on the console: no "map" key at all
    assert pm.value is None and shaders(mpv)[-1] == [] and pm.session is first


def test_a_stopping_daemon_takes_the_pattern_down_at_once(cfg, mpv, client, monkeypatch):
    release = threading.Event()
    monkeypatch.setattr(mapping.MapSession, "run", lambda self: release.wait(10))    # stuck in a poll
    monkeypatch.setattr(mapping, "STOP_SECONDS", 0)
    pm = mapping.ProjectionMap(cfg)
    pm.follow(client, {"map": {"session": True}})
    pm.stop()
    assert mpv.overlays == [["overlay-remove", 63]] and pm.session._stopping.is_set()
    release.set()


# ------------------------------------------------------- calibration patterns ---

def test_the_gray_code_numbers_every_40_px_column_and_row_of_a_1080p_output():
    kinds = mapping.sequence(1920, 1080)
    assert kinds == (["grid", "white", "black"] + [f"gx{b}" for b in range(6)] + ["hx"] + [f"gy{b}" for b in range(5)]
                     + ["hy"] + FRINGES)
    patterns = {k: mapping.render_pattern(k, 1920, 1080) for k in kinds if k[0] != "p"}

    def cell(axis, n, bits):
        xy = (n, 7) if axis == "x" else (7, n)
        code = sum((patterns[f"g{axis}{b}"].getpixel(xy) == 255) << b for b in range(bits))
        index = 0
        while code:
            index ^= code
            code >>= 1
        return index

    assert [cell("x", x, 6) for x in range(1920)] == [x // 40 for x in range(1920)]
    assert [cell("y", y, 5) for y in range(1080)] == [y // 40 for y in range(1080)]

    # hx / hy with the cell stripes number the 20 px half cells (map-grid.js decodePhase), so
    # (half + 1) // 2 changes only in the middle of a cell
    def half(axis, n, bits):
        xy = (n, 7) if axis == "x" else (7, n)
        code = (sum((patterns[f"g{axis}{b}"].getpixel(xy) == 255) << b for b in range(bits)) << 1
                | (patterns[f"h{axis}"].getpixel(xy) == 255))
        index = 0
        while code:
            index ^= code
            code >>= 1
        return index

    assert [half("x", x, 6) for x in range(1920)] == [x // 20 for x in range(1920)]
    assert [half("y", y, 5) for y in range(1080)] == [y // 20 for y in range(1080)]
    assert [(half("x", x, 6) + 1) // 2 for x in range(1920)] == [(x + 20) // 40 for x in range(1920)]
    assert patterns["white"].getextrema() == (255, 255) and patterns["black"].getextrema() == (0, 0)


def test_the_fringes_say_where_in_its_40_px_cell_each_pixel_is():
    """Each pixel's place in its cell, read back from the eight fringes the way the browser reads them
    (map-grid.js decodePhase), is the pixel's middle to well under a tenth of a pixel (the 8-bit grey
    levels' rounding), across the columns and down the rows; and every fringe moves a quarter period or
    more from the one before it."""
    w, h, n = 1920, 1080, mapping.PHASE_STEPS
    for axis, size in (("x", w), ("y", h)):
        fringes = {k: mapping.render_pattern(f"p{axis}{k}", w, h) for k in range(n)}
        assert all(f.size == (w, h) for f in fringes.values())
        for at in range(size):
            xy = (at, 500) if axis == "x" else (700, at)
            v = [fringes[k].getpixel(xy) for k in range(n)]
            s = sum(v[k] * math.sin(2 * math.pi * k / n) for k in range(n))
            c = sum(v[k] * math.cos(2 * math.pi * k / n) for k in range(n))
            place = (math.atan2(s, c) / (2 * math.pi)) % 1 * mapping.MINOR
            want = (at + 0.5) % mapping.MINOR
            assert min(abs(place - want), mapping.MINOR - abs(place - want)) < 0.05, (axis, at)
        assert fringes[0].getpixel((0, 0)) == round(127.5 + 127.5 * math.cos(math.pi / 40))
        # one value along each line: the columns' fringes do not change down a column, the rows' across a row
        line = fringes[3].crop((5, 0, 6, h) if axis == "x" else (0, 5, w, 6))
        assert line.getextrema()[0] == line.getextrema()[1]
    order = list(mapping.PHASE_ORDER)
    assert sorted(order) == list(range(n))
    assert all(min((a - b) % n, (b - a) % n) >= n // 4 for a, b in zip(order, order[1:]))


def test_the_grid_has_grey_minor_lines_white_major_lines_and_labelled_crossings():
    grid = mapping.render_pattern("grid", 1920, 1080)
    row = [grid.getpixel((x, 130)) for x in range(1920)]     # clear of horizontal lines and labels
    assert row[38:44] == [0, 0, 150, 150, 0, 0]               # minor: x and x+1
    assert row[197:205] == [0, 0, 255, 255, 255, 255, 0, 0]   # major: x-1 to x+2
    assert row[1915:] == [0, 0, 255, 255, 255]                # the last column, W-2
    assert grid.getpixel((240, 150)) == 150 and grid.getpixel((240, 215)) == 0     # under the "200,200" box
    assert grid.crop((208, 217, 320, 239)).getextrema() == (0, 255)               # its white text


# --------------------------------------------------------------- map session ---

class Console:
    """GET /api/map answers `answer`; frame uploads are kept as (kind, seq, jpeg)."""

    def __init__(self, monkeypatch):
        self.answer = {"active": True, "rev": 1, "warp": None, "calibrate_seq": 0, "live": False, "poll_ms": 400}
        self.polls, self.frames = [], []
        self.down = False
        monkeypatch.setattr(mapping.requests, "post", self.post)

    def get(self, url, headers=None, params=None, timeout=None, verify=True):
        assert url == "http://cms.test/api/map/dev-1" and headers["Authorization"] == "Bearer tok" and timeout == 3
        self.polls.append(dict(params))
        if self.down:
            raise requests.ConnectionError("no route to host")
        return FakeResponse(200, json_body=json.loads(json.dumps(self.answer)), url=url)

    def post(self, url, headers=None, files=None, timeout=None, verify=True):
        path, query = url.split("?")
        assert path == "http://cms.test/api/map/dev-1/frame" and headers["Authorization"] == "Bearer tok"
        q = dict(kv.split("=") for kv in query.split("&"))
        self.frames.append((q["kind"], int(q["seq"]), files["file"][1].read()))
        return FakeResponse(200, json_body={"ok": True}, url=url)


class Camera:
    """The Wyze looking at the wall: each grab is a JPEG of what mpv's overlay shows (the content, mid grey,
    while no pattern is up), `lag` grabs late since the stream runs behind, and dim for the first two grabs
    of a new picture while the exposure catches up."""

    def __init__(self, mpv, monkeypatch, lag=1):
        self.source, self.rtsp_url = "wyze", "rtsp://127.0.0.1:8554/living-room"
        self.mpv, self.lag, self.seen = mpv, lag, []
        self.shown, self.age = None, 0
        self.on_grab = lambda n: None
        monkeypatch.setattr(mapping, "grab_jpeg", self.grab)

    def wall(self):
        last = self.mpv.overlays[-1] if self.mpv.overlays else ["overlay-remove"]
        if last[0] != "overlay-add":
            return Image.new("L", (320, 180), 90)
        path, w, h = last[4], last[7], last[8]
        return Image.frombytes("RGBA", (w, h), Path(path).read_bytes()).convert("L")

    def grab(self, url, fast=False):
        assert url == self.rtsp_url and fast
        self.seen.append(self.wall())
        self.on_grab(len(self.seen))
        shown = self.seen[max(0, len(self.seen) - 1 - self.lag)]
        same = self.shown is not None and shown.tobytes() == self.shown.tobytes()
        self.shown, self.age = shown, self.age + 1 if same else 0
        buf = io.BytesIO()
        shown.point(lambda v: v * (0.5, 0.75, 1)[min(self.age, 2)]).save(buf, "JPEG", quality=90)
        return buf.getvalue()


def test_a_fast_grab_skips_ffmpegs_probing_like_the_wyze_bridge(monkeypatch):
    from player import camera as camera_mod
    calls, jpeg = [], b"\xff\xd8\xff\xe0" + b"\x00" * 64 + b"\xff\xd9"
    monkeypatch.setattr(camera_mod.subprocess, "run",
                        lambda cmd, **kw: calls.append(cmd) or subprocess.CompletedProcess(cmd, 0, jpeg, b""))
    monkeypatch.delenv("PIPLAYER_CAMERA_SNAPSHOT_FILE", raising=False)
    monkeypatch.delenv("PIPLAYER_CAMERA_FFMPEG", raising=False)
    assert camera_mod.grab_jpeg("rtsp://127.0.0.1:8554/living-room", fast=True) == jpeg
    camera_mod.grab_jpeg("rtsp://127.0.0.1:8554/living-room")
    fast, normal = calls
    assert fast[fast.index("-analyzeduration") + 1] == "0" and fast[fast.index("-probesize") + 1] == "32"
    assert fast.index("-probesize") < fast.index("-i") < fast.index("-map") and fast[fast.index("-map") + 1] == "0:v:0"
    assert "-probesize" not in normal and "-map" not in normal


def session(cfg, mpv, monkeypatch, camera=True, lag=1):
    monkeypatch.setattr(mapping, "find_usb_camera", lambda: "")      # no webcam in this Pi's USB sockets
    console = Console(monkeypatch)
    cam = Camera(mpv, monkeypatch, lag) if camera else None
    s = mapping.MapSession(cfg, mapping.ProjectionMap(cfg), cam)
    s.http = console
    return s, console, cam


@pytest.mark.parametrize("lag", [0, 2])
def test_a_calibration_shows_each_pattern_and_sends_the_camera_view_of_it(cfg, mpv, monkeypatch, lag):
    monkeypatch.setattr(mapping, "SETTLE_SECONDS", 2)       # a pattern that never settles fails fast
    s, console, cam = session(cfg, mpv, monkeypatch, lag=lag)
    states = []
    cam.on_grab = lambda n: states.append(s.state)
    console.answer["calibrate_seq"] = 1
    assert s.step() == 0.4
    s._job.join(30)
    kinds = mapping.sequence(320, 180)
    assert kinds == ["grid", "white", "black", "gx0", "gx1", "gx2", "hx", "gy0", "gy1", "gy2", "hy"] + FRINGES
    assert [(kind, seq) for kind, seq, _ in console.frames] == [(kind, 1) for kind in kinds]
    assert s.errors["calibration"] == ""
    # each frame is its own pattern at full exposure: never the one before it, never a dim one
    for kind, _, jpeg in console.frames:
        got = Image.open(io.BytesIO(jpeg)).convert("L")
        assert ImageStat.Stat(ImageChops.difference(got, mapping.render_pattern(kind, 320, 180))).mean[0] < 4, kind
    adds = [c for c in mpv.overlays if c[0] == "overlay-add"]
    assert len(adds) == len(kinds) and all(c[1:4] == [63, 0, 0] and c[5:] == [0, "bgra", 320, 180, 1280] for c in adds)
    assert mapping.OVERLAY_ID > StatusScreens.OVERLAY_ID      # mpv draws by id: a NOW PLAYING stays under it
    assert set(Path(adds[-1][4]).read_bytes()[3::4]) == {255}                     # opaque
    assert mpv.overlays[-1] == ["overlay-remove", 63]
    assert states[1] == "calibrating 1/27" and states[-1] == "calibrating 27/27"
    s.step()
    assert console.polls[-1] == {"rev": 1, "state": "ready", "error": "", "w": 320, "h": 180,
                                 "seq_kinds": ",".join(kinds), "camera": ""}


def test_a_new_calibration_request_or_a_stop_abandons_the_running_one(cfg, mpv, monkeypatch):
    s, console, cam = session(cfg, mpv, monkeypatch)
    console.answer["calibrate_seq"] = 1
    white = "calibrating 2/27"
    cam.on_grab = lambda n: s.state == white and setattr(s, "_wanted", 2)     # a poll meanwhile: Calibrate again
    s.step()
    s._job.join(30)
    assert [(kind, seq) for kind, seq, _ in console.frames] == [("grid", 1)]
    assert mpv.overlays[-1] == ["overlay-remove", 63]
    cam.on_grab = lambda n: s.state == white and s.stop()
    console.answer["calibrate_seq"] = 2
    s.step()
    s._job.join(30)
    assert [(kind, seq) for kind, seq, _ in console.frames] == [("grid", 1), ("grid", 2)]
    assert mpv.overlays[-1] == ["overlay-remove", 63]


def test_a_new_session_thread_does_not_show_a_finished_calibration_again(cfg, mpv, monkeypatch):
    """Ten failed polls (a Wi-Fi drop) end a session thread and a restarted daemon starts a new one while the
    console's session stays open: a calibration whose frames are all in ("calibrated") does not put the patterns
    over the picture again; one that was cut short runs again."""
    monkeypatch.setattr(mapping, "SETTLE_SECONDS", 2)
    s, console, _ = session(cfg, mpv, monkeypatch)
    console.answer.update(calibrate_seq=1, calibrated=True, live=True)
    s.step()
    s._job.join(5)
    assert [kind for kind, _, _ in console.frames] == ["live"] and mpv.overlays == []
    s, console, _ = session(cfg, mpv, monkeypatch)
    console.answer.update(calibrate_seq=1, calibrated=False, live=True)
    s.step()
    s._job.join(30)
    assert [(kind, seq) for kind, seq, _ in console.frames] == [(kind, 1) for kind in mapping.sequence(320, 180)]


def test_live_frames_go_up_while_the_page_wants_them(cfg, mpv, monkeypatch):
    s, console, _ = session(cfg, mpv, monkeypatch)
    console.answer["live"] = True
    s.step()
    s._job.join(5)
    s.step()                                     # the next one is not due yet
    assert [(kind, seq) for kind, seq, _ in console.frames] == [("live", 1)]
    s._next_live = 0
    s.step()
    s._job.join(5)
    assert [(kind, seq) for kind, seq, _ in console.frames] == [("live", 1), ("live", 2)]


def test_a_usb_webcam_plugged_into_the_pi_wins_over_the_room_camera_and_the_page_is_told(cfg, mpv, monkeypatch):
    webcam = "/dev/v4l/by-id/usb-Razer_Inc_Razer_Kiyo_V2_X-video-index0"
    s, console, cam = session(cfg, mpv, monkeypatch)
    monkeypatch.setattr(mapping, "find_usb_camera", lambda: webcam)
    monkeypatch.setattr(mapping, "usb_camera_name", lambda path: "Razer Kiyo V2 X" if path == webcam else "?")
    grabs = []
    monkeypatch.setattr(mapping, "grab_jpeg", lambda url, fast=False: grabs.append(url) or cam.grab(cam.rtsp_url, True))
    console.answer["live"] = True
    s.step()
    s._job.join(5)
    assert grabs == [webcam] and [kind for kind, _, _ in console.frames] == ["live"]
    assert console.polls[-1]["camera"] == "USB webcam (Razer Kiyo V2 X)" and console.polls[-1]["error"] == ""


def test_a_webcam_plugged_in_after_no_camera_clears_the_no_camera_error(cfg, mpv, monkeypatch):
    s, console, _ = session(cfg, mpv, monkeypatch, camera=False)
    console.answer.update(calibrate_seq=1, live=True)
    for _ in range(2):
        s.step()
        s._job.join(5)
    s.step()
    assert console.polls[-1]["error"] == mapping.NO_CAMERA
    jpeg = b"\xff\xd8\xff\xe0" + b"\x00" * 64 + b"\xff\xd9"
    monkeypatch.setattr(mapping, "find_usb_camera", lambda: "/dev/v4l/by-id/usb-Razer_Kiyo-video-index0")
    monkeypatch.setattr(mapping, "usb_camera_name", lambda path: "Razer Kiyo V2 X")
    monkeypatch.setattr(mapping, "grab_jpeg", lambda url, fast=False: jpeg)
    s._next_live = 0
    s.step()
    s._job.join(5)
    s.step()
    assert console.polls[-1]["error"] == "" and [kind for kind, _, _ in console.frames] == ["live"]


def test_a_webcam_that_cannot_be_read_shows_why_not_no_camera(cfg, mpv, monkeypatch):
    s, console, _ = session(cfg, mpv, monkeypatch, camera=False)
    console.answer.update(calibrate_seq=1, live=True)
    for _ in range(2):
        s.step()
        s._job.join(5)
    s.step()
    assert console.polls[-1]["error"] == mapping.NO_CAMERA

    def busy(url, fast=False):
        raise mapping.CameraError("ffmpeg failed (exit 1): Device or resource busy")
    monkeypatch.setattr(mapping, "find_usb_camera", lambda: "/dev/v4l/by-id/usb-Razer_Kiyo-video-index0")
    monkeypatch.setattr(mapping, "usb_camera_name", lambda path: "Razer Kiyo V2 X")
    monkeypatch.setattr(mapping, "grab_jpeg", busy)
    s._next_live = 0
    s.step()
    s._job.join(5)
    s.step()
    assert "Device or resource busy" in console.polls[-1]["error"] and console.frames == []


def test_a_calibration_does_not_report_the_last_ones_error_while_it_runs(cfg, mpv, monkeypatch):
    monkeypatch.setattr(mapping, "SETTLE_SECONDS", 2)
    s, console, cam = session(cfg, mpv, monkeypatch)
    s.errors["calibration"] = "the camera did not clearly see gx0"
    seen = []
    cam.on_grab = lambda n: seen.append(s.errors["calibration"])
    console.answer["calibrate_seq"] = 1
    s.step()
    s._job.join(30)
    assert seen and set(seen) == {""} and s.errors["calibration"] == ""


def test_without_a_camera_the_page_is_told_so(cfg, mpv, monkeypatch):
    s, console, _ = session(cfg, mpv, monkeypatch, camera=False)
    console.answer.update(calibrate_seq=1, live=True)
    s.step()
    s._job.join(5)
    s.step()
    s._job.join(5)
    s.step()
    assert console.polls[-1]["error"] == mapping.NO_CAMERA and console.frames == [] and mpv.overlays == []


def test_the_session_ends_when_the_console_closes_it_and_keeps_its_last_warp(cfg, mpv, monkeypatch):
    s, console, _ = session(cfg, mpv, monkeypatch)
    console.answer = {"active": False, "warp": {"corners": QUAD, "masks": [TRIANGLE]}}
    s.run()
    assert s.why == "closed on the console" and s.map.value["masks"] == [TRIANGLE]
    assert len(shaders(mpv)) == 1 and mpv.overlays == [["overlay-remove", 63]]


def test_ten_failed_polls_in_a_row_end_the_session(cfg, mpv, monkeypatch):
    s, console, _ = session(cfg, mpv, monkeypatch)
    monkeypatch.setattr(mapping, "RETRY_SECONDS", 0)
    console.down = True
    s.run()
    assert len(console.polls) == mapping.MAX_FAILURES and s.why == "10 polls failed in a row"
    assert mpv.overlays == [["overlay-remove", 63]]
