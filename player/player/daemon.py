import json
import logging
import signal
import sys
import time
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path
from typing import NamedTuple

import requests

from . import __version__, camera_config, tunnel, updater, usb
from .camera import CameraCapture
from .commands import _run_reboot, execute_commands
from .config import load as load_config, PlayerConfig
from .mapping import OVERLAY_ID as MAP_PATTERN_OVERLAY, ProjectionMap, map_supported
from .mpv_client import MpvClient
from .projector import Projector
from .screenshots import ScreenshotScheduler, capture_and_upload
from .status import StatusScreens
from .sync import (
    SyncError, SyncInterrupted, _item_options, build_mpv_items, cleanup_stale_temp,
    load_local_manifest, missing_files, sync_once, wanted_hash,
)


log = logging.getLogger("piplayer")

# Re-hash every media file this often even when nothing changed (SD-card rot).
FULL_VERIFY_INTERVAL_SECONDS = 24 * 3600
# While the player-fault screen is up, try the content again every this many
# cycles (a display plugged in later, a transient vo failure) instead of never.
FAULT_RETRY_CYCLES = 10
# Pushed to every mpv instance we meet (see _apply_playback_options). A list, not one
# decoder: the Pi's V4L2 M2M block does H.264 only, so anything else (HEVC on a Pi 4)
# must still fall through to whatever auto-safe would have picked.
MPV_HWDEC = "v4l2m2m-copy,auto-safe"
# On a Pi 0-3 mpv starts with gpu-hwdec-interop=drmprime-overlay (board.conf, install-player.sh): the
# decoded frame itself goes onto a display plane, so the decoder must hand it over as is (no -copy).
# Only with that interop: zero-copy through GL on a Pi 2 showed a black screen (28 Sep 2026).
MPV_HWDEC_OVERLAY = "v4l2m2m,auto-safe"
# What the manifest's per-device "mpv": {"hwdec": ...} may ask for (set on the website, migration
# 0014): known mpv decoder values only, since it is written straight into mpv.
HWDEC_CHOICES = frozenset({
    "v4l2m2m-copy,auto-safe", "v4l2m2m-copy", "v4l2m2m", "v4l2m2m,auto-safe", "drm", "drm-copy",
    "auto-safe", "auto-copy-safe", "auto", "auto-copy", "no",
})
# Frame pacing stays on mpv's default, timed by the clock. display-resample (timing the video to the
# screen) was tried and measured on a Pi 4 at 60 Hz with a 29.97 fps film: play_rate fell from 0.99
# to 0.41 with frames dropping, i.e. real slow motion. The daemon puts the default back on any mpv
# that still has it from that release.
MPV_VIDEO_SYNC = "audio"
V4L2_DIR = Path("/sys/class/video4linux")


def _setup_logging() -> None:
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
        stream=sys.stdout,
    )


_stop = False
_force_sync_now = False


def _handle_signal(signum, frame):
    global _stop
    log.info("received signal %s, stopping", signum)
    _stop = True


def _stop_requested() -> bool:
    return _stop


def _has_v4l2_decoder(path: Path | None = None) -> bool:
    """True when the kernel exposes the Pi's V4L2 M2M video decoder
    (bcm2835-codec-decode, Pi 0-4). A Pi 5 has no H.264 decoder at all, so
    software decoding is right there and must not be overridden."""
    def name(d: Path) -> str:
        try:  # one unreadable entry (a camera being unbound) must not hide the decoder; nor one whose
            return (d / "name").read_text(errors="replace")   # name is not UTF-8 (a webcam's, cut at 32 bytes)
        except OSError:
            return ""

    try:
        return any("-codec-decode" in name(d) for d in (path or V4L2_DIR).iterdir())
    except OSError:
        return False


def _default_hwdec(mpv: MpvClient) -> str:
    """The decoder for this mpv: zero-copy when it was started with the overlay display path."""
    return MPV_HWDEC_OVERLAY if mpv.get_property("gpu-hwdec-interop") == "drmprime-overlay" else MPV_HWDEC


def _apply_playback_options(mpv: MpvClient) -> bool:
    """Give a fresh mpv instance the options that keep a decode-bound file at
    real speed. They go over IPC rather than into deploy/mpv.conf alone because
    the installer keeps an mpv.conf that is already on the Pi, so a config-only
    change never reaches an installed board.

    Returns True when hwdec was changed: mpv only picks a new decoder up on the
    next decoder init, so the caller reloads whatever is playing. A refused
    set_property (an old mpv, a missing decoder) is logged and otherwise
    ignored - the cycle carries on either way.

    Hardware decoding is the whole of the fix. mpv's decoder frame dropping is
    no help here: it only ever runs while an audio track is playing (mpv's
    check_framedrop), and the file that started this has no audio at all.
    """
    if mpv.get_property("video-sync") not in (None, MPV_VIDEO_SYNC):
        log.info("mpv video-sync=%s", "set" if mpv.set_property("video-sync", MPV_VIDEO_SYNC) else "refused")
    default = _default_hwdec(mpv)
    held = mpv.get_property("hwdec")
    if default == MPV_HWDEC_OVERLAY and held not in (None, default):
        # board.conf pins the zero-copy decoder on these boards, so anything else came over IPC: during an
        # upgrade the old daemon (which only knew -copy) talks to the new mpv before it is replaced. A
        # website override is applied again right after this (_apply_hwdec_override).
        ok = mpv.set_property("hwdec", default)
        log.info("mpv hwdec=%s back to %s for the overlay display", "set" if ok else "refused", default)
        return ok
    if (mpv.get_property("hwdec-current") not in (None, "", "no")
            or mpv.get_property("hwdec") == default or not _has_v4l2_decoder()):
        return False
    # hwdec=auto-safe does not pick the V4L2 M2M decoder on a Pi 4 (bcm2711), which
    # leaves 1080p H.264 to the CPU: with no audio track to pace it, a decoder that
    # cannot keep up makes the file play slowly rather than drop frames.
    ok = mpv.set_property("hwdec", default)
    log.info("mpv hwdec=%s (mpv now reports hwdec=%s hwdec-current=%s)",
             "set" if ok else "refused", mpv.get_property("hwdec"), mpv.get_property("hwdec-current"))
    return ok


def _update_ok(pending) -> bool:
    """True unless the update-*.sh run that just finished reported a failure."""
    try:
        return bool(json.loads(pending.param).get("ok", True))
    except (ValueError, AttributeError):
        return True


def _gather_mpv_status(mpv: MpvClient, manifest: dict | None, state=None) -> dict:
    if not mpv.is_alive():
        return {"player_status": "mpv-down"}
    state = state if state is not None else PlayerState()
    pos = mpv.get_property("playlist-pos")
    paused = mpv.get_property("pause")
    idle = mpv.get_property("idle-active")
    current_path = mpv.get_property("path")

    status: dict[str, object] = {}
    if pos is not None and pos >= 0:
        status["current_position"] = pos
    if current_path:
        status["current_filename"] = Path(str(current_path)).name
    elif manifest and manifest.get("playlist") and pos is not None and pos >= 0:
        items = manifest["playlist"].get("items") or []
        if 0 <= pos < len(items):
            status["current_filename"] = items[pos]["filename"]

    if idle:
        status["player_status"] = "idle"
    elif paused:
        status["player_status"] = "paused"
    else:
        status["player_status"] = "playing"
        reading = _reading(mpv, manifest)
        play_rate, drop_rate = _rates(state.last_reading, reading)
        fps = mpv.get_property("estimated-vf-fps")
        if isinstance(fps, (int, float)) and fps > 0:
            # only while a video really decodes (an image reports no fps): what
            # mpv is doing with it, "software" being why a Pi 4 plays an
            # ordinary 1080p H.264 clip in slow motion
            hwdec = mpv.get_property("hwdec-current")
            status["decode_mode"] = str(hwdec) if hwdec and hwdec != "no" else "software"
            # Real speed with an uneven picture still looks wrong: a 30 fps film on a 50 Hz screen
            # shows some frames twice and some three times. These three say whether that is what is
            # happening: what the screen runs at, what the file runs at, and how many frames mpv
            # could not place.
            for key, prop in (("display_fps", "display-fps"), ("video_fps", "container-fps")):
                v = mpv.get_property(prop)
                if isinstance(v, (int, float)) and v > 0:
                    status[key] = round(float(v), 2)
            status["dropped_frames"] = reading.dropped if reading else _dropped(mpv)
            if drop_rate is not None:
                status["drop_rate"] = drop_rate
        if play_rate is not None:
            status["play_rate"] = play_rate
    return status


# mpv never plays faster than real time here (video-sync=audio, and nothing sets speed). The margin is for
# time-pos, which moves a whole frame at a time.
MAX_PLAY_RATE = 1.1


class _Reading(NamedTuple):
    """Where playback stood at one moment. play_rate and drop_rate are measured between two of these."""
    pos: float               # mpv time-pos
    at: float                # time.monotonic()
    length: float | None     # how long this file plays: its duration, or less where the playlist cuts it
    dropped: int             # mpv's drop counters, which start again with every file and every loop


def _dropped(mpv: MpvClient) -> int:
    return int(sum(v for v in (mpv.get_property("frame-drop-count"), mpv.get_property("vo-delayed-frame-count"))
                   if isinstance(v, (int, float))))


def _reading(mpv: MpvClient, manifest: dict | None) -> _Reading | None:
    pos, at = mpv.get_property("time-pos"), time.monotonic()
    if not isinstance(pos, (int, float)):
        return None
    length = mpv.get_property("duration")
    length = float(length) if isinstance(length, (int, float)) else None
    # mpv's duration is the whole file's. The playlist can cut a video short (mpv's per-file length option,
    # which that duration ignores) or show an image for a set time. A file in the playlist twice counts as
    # its shortest.
    name = Path(str(mpv.get_property("path") or "")).name
    for item in ((manifest or {}).get("playlist") or {}).get("items") or []:
        if isinstance(item, dict) and item.get("filename") == name:
            opts = _item_options(item)
            try:
                cut = float(opts.get("length") or opts.get("image-display-duration"))
            except (TypeError, ValueError):
                continue         # not cut: the file plays whole
            length = cut if length is None else min(length, cut)
    return _Reading(pos, at, length, _dropped(mpv))


def _rates(was: _Reading | None, now: _Reading | None) -> tuple[float | None, float | None]:
    """How fast the file is really playing (play_rate, 1.0 being real speed) and the frames dropped per
    minute (drop_rate) between two readings, or neither when the same file may not have played all along.

    play_rate is how far time-pos moved against the clock on the wall. mpv's own frame rate counts decoded
    timestamps, so it reads a healthy 30 fps even while the picture crawls; this is the number that says
    the picture crawls."""
    if was is None or now is None:
        return None, None
    moved, elapsed = now.pos - was.pos, now.at - was.at
    # A file that ended, looped or was skipped moved backwards or jumped. One that ended can also come round
    # ahead of where it was, if the rest of it and the move fit in the time: a 26 s loop read 30 s apart
    # moved 4 s and read as 0.13x. The length is the earlier reading's: that file is the one that would have
    # ended, and the next one can be any length.
    if (elapsed < 1 or moved <= 0 or moved > elapsed * MAX_PLAY_RATE
            or (was.length is not None and was.length + moved <= elapsed * MAX_PLAY_RATE)):
        return None, None
    dropped = now.dropped - was.dropped
    return round(moved / elapsed, 2), (round(dropped * 60 / elapsed, 1) if dropped >= 0 else None)


def _apply_hwdec_override(mpv: MpvClient, state, manifest: dict | None) -> None:
    """The website's per-device decoder choice (manifest "mpv": {"hwdec": ...}), applied when it changes
    and put back to the player's default when it is taken away. mpv only uses a new decoder from the
    next decoder init, so whatever is playing is reloaded once."""
    wanted = ((manifest or {}).get("mpv") or {}).get("hwdec")
    if wanted is not None and wanted not in HWDEC_CHOICES:
        log.warning("ignoring manifest hwdec %r: not a decoder this player sets", wanted)
        wanted = None
    if wanted == state.hwdec_override:
        return
    value = wanted if wanted is not None else _default_hwdec(mpv)
    ok = mpv.set_property("hwdec", value)
    log.info("mpv hwdec=%s from the website (%s); mpv now reports hwdec-current=%s",
             value, "set" if ok else "refused", mpv.get_property("hwdec-current"))
    if ok:
        state.hwdec_override = wanted
        pos = mpv.get_property("playlist-pos")
        if isinstance(pos, int) and pos >= 0:
            mpv.set_property("playlist-pos", pos)


# mpv's built-in "fast" render profile (bilinear scaling, no dithering) on every projector. Measured on
# the Living Room Pi 4, 1080p 29.97 fps on a 60 Hz screen: about 930 frames dropped per minute at mpv's
# default quality with either hardware decoder (the drawing, not the decoding, fell behind), and 0 to 17
# with "fast". The website can turn it off for one device ("mpv": {"profile": "none"}).
MPV_PROFILE = "fast"
PROFILE_CHOICES = frozenset({"fast", "none"})


def _apply_profile_override(mpv: MpvClient, state, manifest: dict | None) -> None:
    """The render profile: MPV_PROFILE unless the website says otherwise for this device. Applied once per
    mpv instance and again when the choice changes; render options take effect on the next frame, so
    nothing is reloaded. "none" undoes "fast" (apply-profile fast restore)."""
    wanted = ((manifest or {}).get("mpv") or {}).get("profile")
    if wanted is not None and wanted not in PROFILE_CHOICES:
        log.warning("ignoring manifest profile %r: not a profile this player applies", wanted)
        wanted = None
    wanted = wanted or MPV_PROFILE
    if wanted == state.profile_override:
        return
    if wanted == "none":
        ok = state.profile_override != "fast" or mpv.command("apply-profile", "fast", "restore") is not None
    else:
        ok = mpv.command("apply-profile", wanted) is not None
    log.info("mpv render profile %s (%s)", wanted, "applied" if ok else "refused")
    if ok:
        state.profile_override = wanted


def _push_playlist(cfg: PlayerConfig, mpv: MpvClient, manifest: dict) -> bool:
    items = build_mpv_items(cfg, manifest)
    if not items:
        log.info("no items to play; clearing mpv playlist")
    return mpv.apply_playlist(items)


def _force_sync():
    global _force_sync_now
    _force_sync_now = True


def _describe_http_error(e: requests.HTTPError) -> str:
    resp = e.response
    status = resp.status_code if resp is not None else None
    url = resp.url if resp is not None else ""
    if status == 401:
        return f"CMS rejected request (HTTP 401 Unauthorized) - check device_token in config: {url}"
    if status == 403:
        return f"CMS rejected request (HTTP 403 Forbidden) - device_token does not match device_id: {url}"
    if status == 404:
        return f"not found on CMS (HTTP 404) - check cms_url/device_id: {url}"
    return f"CMS returned HTTP {status}: {e}"


@dataclass
class PlayerState:
    """Everything the sync loop carries from one cycle to the next."""
    last_manifest: dict | None = None
    applied_hash: str | None = None      # wanted_hash() of the playlist mpv currently holds
    mpv_pid: int | None = None           # pid of the mpv instance we last talked to
    last_sync_error: str = ""
    backoff: int = 30
    force_verify: bool = False
    last_full_verify: float = field(default_factory=time.monotonic)
    last_reading: _Reading | None = None   # playback at the end of the last cycle: play_rate, drop_rate
    hwdec_override: str | None = None                  # the manifest hwdec last applied to this mpv (None: default)
    profile_override: str | None = None                # the manifest render profile last applied (None: mpv's defaults)
    idle_cycles: int = 0                 # consecutive cycles mpv sat idle with entries queued
    idle_streak: int = 0                 # same, but not reset by the idle re-push (player fault detection)
    last_failure: str | None = None      # why the last sync failed: token | unreachable | http | sync (None: it worked)
    failure_text: str = ""
    last_contact: float | None = None    # monotonic time of the last successful sync
    unreachable_since: float | None = None   # monotonic time the website stopped answering (None: it answers)
    storage_full: bool = False           # a download hit ENOSPC during the last sync
    last_auto_update: datetime | None = None   # when this daemon last started a nightly update-player
    camera_config_version: int | None = None   # manifest camera_config_version applied last (None: fetch on start)
    projector: Projector = field(default_factory=Projector)   # power state/error + last auto `want` applied
    projection_map: ProjectionMap | None = None   # the warp (warp.json) and the Map session: main() makes it


def _age_text(since: float | None) -> str:
    if since is None:
        return "never"
    s = int(time.monotonic() - since)
    if s < 60:
        return f"{s} s ago"
    if s < 3600:
        return f"{s // 60} min ago"
    return f"{s // 3600} h ago"


def _device_name(manifest: dict | None) -> str:
    return str(((manifest or {}).get("device") or {}).get("name") or "")


def _failure_screen(state: PlayerState, screens: StatusScreens, manifest: dict | None) -> bool:
    """Screen for a sync that could not fetch the manifest or any media. Returns
    False when the failure kind has no screen of its own."""
    name = _device_name(manifest)
    if state.last_failure == "token":
        screens.show(screens.state("error", device_name=name, reason="token"))
    elif state.last_failure == "unreachable":
        screens.show(screens.state("offline", device_name=name, cached=False, last_contact=_age_text(state.last_contact)))
    elif state.storage_full:
        screens.show(screens.state("error", device_name=name, reason="storage", message=state.last_sync_error))
    elif state.last_failure in ("http", "sync"):
        screens.show(screens.state("error", device_name=name, reason="other", message=state.failure_text))
    else:
        return False
    return True


def _idle_screen(state: PlayerState, screens: StatusScreens, manifest: dict) -> None:
    """Manifest known but nothing playable: say why."""
    playlist = manifest.get("playlist")
    name = _device_name(manifest)
    next_rule = manifest.get("next_rule") or None
    if playlist is None and not next_rule:
        screens.show(screens.state("pairing", device_name=name))
    elif not (playlist or {}).get("items"):
        screens.show(screens.state("waiting", device_name=name, playlist_name=(playlist or {}).get("name"),
                                   next_rule=next_rule))
    elif not _failure_screen(state, screens, manifest):
        screens.show(screens.state("error", device_name=name, reason="other",
                                   message=state.last_sync_error or state.failure_text or "no media could be downloaded"))


OFFLINE_AFTER_SECONDS = 60   # without the website this long: a USB stick plays instead (player/usb.py)


def _offline(state: PlayerState) -> bool:
    return (state.unreachable_since is not None
            and time.monotonic() - state.unreachable_since >= OFFLINE_AFTER_SECONDS)


def _usb_changed(state: PlayerState, sticks: list, was_offline: bool) -> bool:
    """Worth a cycle now rather than after the sleep: a stick went in or out, or the minute without the
    website ran out (once: was_offline is how it stood when the sleep began) while a stick is in. A steady
    state never breaks the sleep: a stick with nothing to play must not turn the loop into a spin."""
    now = usb.mounts()
    return now != sticks or bool(now and not was_offline and _offline(state))


def _reconcile_mpv(cfg: PlayerConfig, mpv: MpvClient, state: PlayerState,
                   screens: StatusScreens | None = None) -> None:
    """Make mpv's playlist match the last known manifest. Runs every cycle,
    whether or not the CMS sync succeeded, so a locally cached manifest is
    pushed at startup while offline and after every mpv restart. With
    `screens`, a status screen is shown whenever there is nothing to play."""
    if not mpv.is_alive():
        if state.mpv_pid is not None:
            log.warning("mpv not responding; will push playlist when it is back")
            state.mpv_pid = None
        return

    pid = mpv.get_pid()
    if pid is not None and pid != state.mpv_pid:
        version = mpv.get_version() or "unknown version"
        if state.mpv_pid is None and state.applied_hash is None:
            log.info("connected to %s (pid %s)", version, pid)
        else:
            log.info("mpv restarted: %s (pid %s); re-pushing playlist", version, pid)
        state.mpv_pid = pid
        state.applied_hash = None
        state.hwdec_override = None   # a new mpv starts on its own default; the website's choice is re-applied
        state.profile_override = None
        # once per mpv instance (state.mpv_pid), so playback is not restarted every cycle
        pos = mpv.get_property("playlist-pos") if _apply_playback_options(mpv) else None
        if pos is not None and int(pos) >= 0:
            log.info("reloading the current file so the new decoder is used")
            mpv.set_property("playlist-pos", int(pos))
        if screens is not None:
            screens.clear()       # the new instance starts black; the right screen is re-shown below
    if state.projection_map is not None:
        state.projection_map.push(mpv)     # once per mpv instance, whatever it plays, like the overrides below

    # No internet for a minute and a USB stick in: play the stick (the website's playlist comes back by
    # itself below once the website answers again, or once the stick is pulled out).
    stick = usb.playlist() if _offline(state) else []
    if stick:
        _apply_hwdec_override(mpv, state, state.last_manifest)     # a new mpv gets these whatever it plays
        _apply_profile_override(mpv, state, state.last_manifest)
        wanted = "usb:" + "|".join(str(p) for p, _ in stick)
        if wanted == state.applied_hash and mpv.get_property("idle-active") and mpv.get_property("playlist-count"):
            # every entry failed to start (mpv gives up and idles with them queued): push again next cycle
            state.idle_cycles += 1
            if state.idle_cycles >= 2:
                log.warning("mpv is idle with the USB stick's %d files queued; pushing them again", len(stick))
                state.applied_hash, state.idle_cycles = None, 0
        elif wanted == state.applied_hash:
            state.idle_cycles = 0
        if wanted != state.applied_hash and mpv.apply_playlist(stick):
            log.info("no internet: playing %d files from USB (%s)", len(stick), ", ".join(p.name for p, _ in stick))
            state.applied_hash = wanted
            if screens is not None:
                screens.clear()
                screens.notice("No internet: playing from USB", seconds=10.0)
        return

    manifest = state.last_manifest
    if manifest is None:
        if screens is not None:
            _failure_screen(state, screens, None)   # before the first sync the boot screen stays up
        return
    _apply_hwdec_override(mpv, state, manifest)
    _apply_profile_override(mpv, state, manifest)

    wanted = wanted_hash(cfg, manifest)
    need_push = wanted != state.applied_hash
    items = (manifest.get("playlist") or {}).get("items") or []
    # only items on disk can be pushed: with every file missing, the one
    # clear+stop already done is left alone until a file arrives (wanted_hash
    # changes then) instead of being repeated every poll
    if not need_push and items and len(missing_files(cfg, manifest)) < len(items):
        count = mpv.get_property("playlist-count")
        # the fault screen (if mpv managed to show it) counts as idle so the
        # streak keeps running and the slow retry below fires
        on_fault = screens is not None and screens.current is not None and screens.current.reason == "player"
        if count == 0:
            log.warning("mpv playlist is empty but the manifest has items; re-pushing")
            need_push = True
        elif count and (on_fault or mpv.get_property("idle-active")):
            # mpv gives up on a playlist once every entry failed to start (e.g.
            # no display connected at boot) and sits idle with the entries still
            # queued; loop-playlist does not retry them. Two cycles in a row
            # rules out a transition between files.
            state.idle_cycles += 1
            state.idle_streak += 1
            if screens is not None and state.idle_streak % FAULT_RETRY_CYCLES == 0:
                log.warning("retrying the playlist after the player fault (%s idle cycles)", state.idle_streak)
                need_push = True
            elif screens is not None and state.idle_streak >= 4:
                # the re-push did not help either: stop retrying and say so on screen
                message = f"the player could not start any of {len(items)} items"
                if screens.show(screens.state("error", device_name=_device_name(manifest), reason="player", message=message)):
                    log.warning("%s; showing the player fault screen", message)
            elif state.idle_cycles >= 2:
                log.warning("mpv is idle with %s entries queued (every entry failed to play?); re-pushing", count)
                need_push = True
        else:
            state.idle_cycles = 0
            state.idle_streak = 0

    if need_push:
        state.idle_cycles = 0
        if screens is not None and not build_mpv_items(cfg, manifest):
            # nothing on disk to push: a status screen instead of a black mpv.
            # The screen replaces whatever mpv held, so applied_hash is dropped:
            # this is re-evaluated every cycle and the same playlist coming back
            # later (unassign/reassign, schedule gap) is pushed again
            _idle_screen(state, screens, manifest)
            state.applied_hash = None
            return
        was_screen = screens is not None and screens.showing()
        previous = state.applied_hash
        if _push_playlist(cfg, mpv, manifest):
            state.applied_hash = wanted
            if screens is not None:
                screens.clear()
                if was_screen or (previous is not None and previous != wanted):
                    playlist = manifest.get("playlist") or {}
                    screens.now_playing(str(playlist.get("name") or ""), len(items), playlist.get("source"))
        else:
            log.warning("playlist push failed; will retry next iteration")
            if was_screen and mpv.get_property("path") != str(screens.path()):
                screens.clear()     # the first item did load: content is on screen, not the PNG
    elif not mpv.remove_stale_entry():
        state.applied_hash = None   # mpv's playlist drifted from the manifest: full re-push next cycle


def run_cycle(cfg: PlayerConfig, mpv: MpvClient, state: PlayerState,
              screenshot: ScreenshotScheduler | None = None,
              screens: StatusScreens | None = None,
              camera: CameraCapture | None = None) -> dict | None:
    try:
        return _run_cycle(cfg, mpv, state, screenshot, screens, camera)
    finally:
        # The next play_rate and drop_rate are measured from here: whatever this cycle did to playback
        # (a reload for a new decoder, a new playlist, a new mpv) comes before that, not in the middle.
        state.last_reading = _reading(mpv, state.last_manifest)


def _run_cycle(cfg: PlayerConfig, mpv: MpvClient, state: PlayerState,
               screenshot: ScreenshotScheduler | None = None,
               screens: StatusScreens | None = None,
               camera: CameraCapture | None = None) -> dict | None:
    """One iteration of the main loop: sync with the CMS (tolerating failure),
    then unconditionally reconcile mpv, then screenshots/commands if the sync
    succeeded. Returns the manifest fetched this cycle (None on failure)."""
    status = _gather_mpv_status(mpv, state.last_manifest, state)
    if screens is not None and screens.showing() and status.get("player_status") == "playing":
        status = {"player_status": "idle"}      # a status screen is not content
    if camera is not None:
        status["camera_error"] = camera.error   # "" clears the console's last error
    status["projector_state"] = state.projector.state
    status["projector_error"] = state.projector.error     # "" clears the console's last error
    supported = map_supported(mpv)
    if supported is not None:                # mpv down: the console keeps the last answer
        status["map_supported"] = int(supported)
    pending_update = updater.pending_status(cfg)     # outcome of the last update-*.sh run, reported once
    if pending_update is not None:
        status["update_status"] = pending_update.param
    manifest = None
    on_progress = None
    if screens is not None:
        def on_progress(info: dict) -> None:
            # syncing progress goes on screen only when nothing is playing, at most every 2 s
            if not screens.throttled():
                return
            count = mpv.get_property("playlist-count")
            if count is None:
                return                  # mpv down: nothing to draw on, do not render for nothing
            if not screens.showing() and count and not mpv.get_property("idle-active"):
                return
            shown = screens.show(screens.state(
                "syncing", device_name=_device_name(state.last_manifest), phase=info["phase"],
                progress_done=info["index"], progress_total=info["total"], current_file=info["filename"],
                bytes_done=info.get("bytes_done"), bytes_total=info.get("bytes_total"),
            ))
            if shown:
                state.applied_hash = None   # the screen replaced mpv's playlist: re-push after the sync
    verify_all = state.force_verify or (
        time.monotonic() - state.last_full_verify >= FULL_VERIFY_INTERVAL_SECONDS
    )
    sync_error = state.last_sync_error
    if screens is not None and screens.current is not None and screens.current.reason == "player":
        # the fault screen goes up on the console too (as the device's sync error); it clears by
        # itself once the screen is gone, since sync_once returns the fresh download-failure text
        sync_error = sync_error or screens.current.message
    try:
        _changed, manifest, state.last_sync_error = sync_once(
            cfg, status=status, sync_error=sync_error,
            verify_all=verify_all, should_stop=_stop_requested, on_progress=on_progress,
        )
        state.backoff = cfg.poll_interval_seconds
        state.last_manifest = manifest
        state.last_failure, state.failure_text = None, ""
        state.last_contact = time.monotonic()
        state.unreachable_since = None
        state.storage_full = "no space left" in state.last_sync_error
        if pending_update is not None:
            # This daemon is the one the update left behind: replace the "Updating..." line it put
            # on screen with how it went, once, over whatever is playing.
            if screens is not None:
                screens.notice("Updated" if _update_ok(pending_update) else "Update failed", seconds=10.0)
            updater.mark_reported(cfg, pending_update)
            if pending_update.reboot:
                log.info("update-os left reboot-required; status reported, rebooting: %s", _run_reboot())
                return manifest
        if verify_all:
            state.last_full_verify = time.monotonic()
            state.force_verify = False
        if state.last_sync_error:
            log.warning("sync incomplete: %s", state.last_sync_error)
    except SyncInterrupted as e:
        log.info("sync interrupted: %s", e)
        return None
    except requests.HTTPError as e:
        state.failure_text = _describe_http_error(e)
        status_code = e.response.status_code if e.response is not None else None
        state.last_failure = "token" if status_code in (401, 403) else "http"
        log.warning("%s (will retry)", state.failure_text)
        state.backoff = min(state.backoff * 2, 300)
    except requests.RequestException as e:
        state.last_failure, state.failure_text = "unreachable", str(e)
        if state.unreachable_since is None:
            state.unreachable_since = time.monotonic()
        log.warning("CMS unreachable: %s (will retry)", e)
        state.backoff = min(state.backoff * 2, 300)
    except SyncError as e:
        state.last_failure, state.failure_text = "sync", str(e)
        log.error("sync error: %s", e)
        state.backoff = min(state.backoff * 2, 300)
    except Exception as e:
        state.last_failure, state.failure_text = "sync", f"{type(e).__name__}: {e}"
        log.exception("unexpected error in sync loop")
        state.backoff = min(state.backoff * 2, 300)

    # mpv state check + push decision run every cycle regardless of the sync outcome
    try:
        _reconcile_mpv(cfg, mpv, state, screens)
    except Exception:
        log.exception("unexpected error while updating mpv")

    if manifest is None or _stop_requested():
        return manifest

    # A bad field in a foreign/old CMS manifest must not crash-loop the daemon
    try:
        # Server may have nudged our screenshot cadence
        if screenshot is not None and manifest.get("screenshot_interval_seconds"):
            screenshot.update_interval(int(manifest["screenshot_interval_seconds"]))
        if camera is not None and manifest.get("camera_interval_seconds"):
            camera.update_interval(int(manifest["camera_interval_seconds"]))
        if camera is not None:
            camera_config.maybe_apply(cfg, manifest, camera, state)
        tunnel.maybe_apply(cfg, manifest)
        if state.projection_map is not None:
            state.projection_map.follow(mpv, manifest, camera)

        # Take + upload screenshot if due
        if screenshot is not None and screenshot.due() and mpv.is_alive():
            screenshot.mark_attempt()
            capture_and_upload(cfg, mpv)

        # Execute any pending commands from the server
        state.projector.set_block(manifest.get("projector"))
        commands = manifest.get("commands") or []
        if commands and not _stop_requested():
            execute_commands(cfg, mpv, commands, _force_sync, update=manifest.get("update"),
                             projector=state.projector, screens=screens)
            if any(isinstance(c, dict) and c.get("command") == "restart-mpv" for c in commands):
                # the new mpv instance starts idle: re-push now rather than
                # leaving the screen black until the next poll
                mpv.wait_for_socket(max_wait_s=10.0, should_stop=_stop_requested)
                _reconcile_mpv(cfg, mpv, state, screens)
        updater.maybe_auto_update(cfg, manifest.get("update"), state)
        state.projector.maybe_apply()
    except Exception:
        log.exception("unexpected error after sync")
    return manifest


def main() -> int:
    global _force_sync_now
    _setup_logging()
    signal.signal(signal.SIGTERM, _handle_signal)
    signal.signal(signal.SIGINT, _handle_signal)

    cfg = load_config()
    log.info("piplayer v%s starting", __version__)
    log.info("device_id=%s cms=%s poll=%ds", cfg.device_id, cfg.cms_url, cfg.poll_interval_seconds)

    mpv = MpvClient(cfg.mpv_socket)
    log.info("waiting for mpv socket at %s", cfg.mpv_socket)
    mpv_ready = mpv.wait_for_socket(max_wait_s=60.0, should_stop=_stop_requested)
    if _stop:
        log.info("piplayer stopped")
        return 0
    if not mpv_ready:
        log.warning("mpv socket did not appear in 60s; will keep retrying")

    screenshot = ScreenshotScheduler(interval_seconds=60)
    screens = StatusScreens(cfg, mpv, __version__)
    # always started: idles until config.toml or the console (camera_config) names a stream
    camera = CameraCapture(cfg)
    camera.start()
    cleanup_stale_temp(cfg)

    state = PlayerState(
        last_manifest=load_local_manifest(cfg),
        backoff=cfg.poll_interval_seconds,
    )
    state.projection_map = ProjectionMap(cfg)
    # mpv outlives this daemon: a calibration pattern that a daemon killed mid-calibration left up goes now
    mpv.command("overlay-remove", MAP_PATTERN_OVERLAY)
    state.projection_map.push(mpv)           # warp.json: on the wall before the first sync, offline too
    if state.last_manifest:
        log.info("loaded cached manifest from %s", cfg.manifest_path)
    elif mpv_ready:
        screens.show(screens.state("boot"))

    while not _stop:
        run_cycle(cfg, mpv, state, screenshot, screens, camera)

        # Sleep, but break early if a force-sync command was queued or a USB stick matters now
        sticks, was_offline = usb.mounts(), _offline(state)
        for _ in range(state.backoff):
            if _stop or _force_sync_now or _usb_changed(state, sticks, was_offline):
                break
            time.sleep(1)
            screens.tick()
        if _force_sync_now:
            log.info("force-sync requested; running a full integrity check now")
            _force_sync_now = False
            state.force_verify = True

    camera.stop()
    state.projection_map.stop()
    log.info("piplayer stopped")
    return 0


if __name__ == "__main__":
    sys.exit(main())
