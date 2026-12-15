"""Main-loop state machine: offline start, mpv restart, failed push retry, re-push rules."""
import json
import logging
import time

import pytest
import requests

from fakes import FakeCms, FakeMpv
from player import daemon
from player.daemon import PlayerState, run_cycle
from player.mpv_client import MpvClient
from player.screens import layout
from player.status import StatusScreens


@pytest.fixture
def mpv(monkeypatch):
    fake = FakeMpv()
    fake.install(monkeypatch)
    return fake


@pytest.fixture
def screens(cfg, client, monkeypatch):
    s = StatusScreens(cfg, client, "0.2.0")
    monkeypatch.setattr(s, "throttled", lambda seconds=2.0: True)   # every progress event counts in tests
    return s


def screen_loads(mpv):
    """Basenames of the status screen PNGs loaded so far, in order."""
    return [c["url"].replace("\\", "/").rsplit("/", 1)[-1] for c in mpv.commands("loadfile")
            if c["url"].endswith(".png")]


def screen_texts(screens):
    return [t["text"] for t in layout(screens.current)]


@pytest.fixture
def cms(monkeypatch):
    c = FakeCms()
    c.install(monkeypatch)
    monkeypatch.setattr(daemon, "capture_and_upload", lambda cfg, mpv: True)
    return c


@pytest.fixture
def client(tmp_path):
    return MpvClient(tmp_path / "mpv.sock")


def seed_local(cfg, cms, names):
    """Put a synced manifest + media on disk as if a previous run had synced them."""
    for n in names:
        cms.files[n] = n.encode() * 10
    h = cms.set_playlist(names)
    manifest = json.loads(json.dumps(cms.manifest))
    cfg.manifest_path.write_text(json.dumps(manifest))
    for n in names:
        (cfg.media_dir / n).write_bytes(cms.files[n])
    return manifest


def names(mpv):
    return [p.rsplit("\\", 1)[-1].rsplit("/", 1)[-1] for p in mpv.paths()]


def fresh_state(cfg):
    from player.sync import load_local_manifest
    return PlayerState(last_manifest=load_local_manifest(cfg), backoff=cfg.poll_interval_seconds)


# ------------------------------------------------------ offline start (F010) ---

def test_cached_manifest_is_pushed_while_cms_unreachable(cfg, cms, mpv, client):
    seed_local(cfg, cms, ["a.mp4", "b.mp4"])
    cms.unreachable = True
    state = fresh_state(cfg)
    assert run_cycle(cfg, client, state) is None
    assert names(mpv) == ["a.mp4", "b.mp4"]
    assert state.applied_hash == cms.manifest["playlist"]["hash"]
    assert state.backoff == 10
    # next offline cycles do not re-push
    n = len(mpv.commands("loadfile"))
    run_cycle(cfg, client, state)
    assert len(mpv.commands("loadfile")) == n
    assert state.backoff == 20


def test_no_cache_and_offline_shows_offline_screen(cfg, cms, mpv, client, screens):
    cms.unreachable = True
    state = fresh_state(cfg)
    run_cycle(cfg, client, state, screens=screens)
    assert screen_loads(mpv) == ["offline.png"]
    assert state.last_manifest is None
    assert state.last_failure == "unreachable"
    assert screens.current.kind == "offline" and "No cached content" in screen_texts(screens)
    run_cycle(cfg, client, state, screens=screens)
    assert screen_loads(mpv) == ["offline.png"]      # same screen: not reloaded


def test_first_sync_online_pushes_and_logs_mpv_version(cfg, cms, mpv, client, caplog):
    cms.files["a.mp4"] = b"A" * 10
    cms.set_playlist(["a.mp4"])
    state = fresh_state(cfg)
    with caplog.at_level(logging.INFO, logger="piplayer"):
        manifest = run_cycle(cfg, client, state)
    assert manifest["playlist"]["hash"] == state.applied_hash
    assert names(mpv) == ["a.mp4"]
    assert state.mpv_pid == 1000
    assert any("mpv 0.35.1" in r.getMessage() and "1000" in r.getMessage() for r in caplog.records)


# -------------------------------------------------- mpv restart (F002/F024) ---

def test_mpv_restart_detected_by_pid_and_replayed(cfg, cms, mpv, client):
    seed_local(cfg, cms, ["a.mp4", "b.mp4"])
    state = fresh_state(cfg)
    run_cycle(cfg, client, state)
    assert names(mpv) == ["a.mp4", "b.mp4"]
    n = len(mpv.commands("loadfile"))

    # systemd restarts mpv between two polls: alive on both sides, new pid, empty playlist
    mpv.restart()
    run_cycle(cfg, client, state)
    assert names(mpv) == ["a.mp4", "b.mp4"]
    assert len(mpv.commands("loadfile")) == n + 2
    assert state.mpv_pid == mpv.pid
    assert mpv.commands("loadfile")[n]["flags"] == "replace"


def test_mpv_restart_during_cms_outage_is_replayed(cfg, cms, mpv, client):
    seed_local(cfg, cms, ["a.mp4"])
    state = fresh_state(cfg)
    run_cycle(cfg, client, state)
    cms.unreachable = True
    mpv.restart()
    run_cycle(cfg, client, state)
    assert names(mpv) == ["a.mp4"]
    cms.unreachable = False
    n = len(mpv.commands("loadfile"))
    run_cycle(cfg, client, state)
    assert len(mpv.commands("loadfile")) == n     # nothing to redo once the CMS is back


def test_mpv_down_then_back(cfg, cms, mpv, client):
    seed_local(cfg, cms, ["a.mp4"])
    state = fresh_state(cfg)
    run_cycle(cfg, client, state)
    mpv.alive = False
    run_cycle(cfg, client, state)
    assert state.mpv_pid is None
    assert cms.sync_calls[-1]["player_status"] == "mpv-down"
    mpv.restart()
    run_cycle(cfg, client, state)
    assert names(mpv) == ["a.mp4"]
    assert state.mpv_pid == mpv.pid


def test_empty_mpv_playlist_with_items_is_repushed(cfg, cms, mpv, client):
    seed_local(cfg, cms, ["a.mp4"])
    state = fresh_state(cfg)
    run_cycle(cfg, client, state)
    mpv.playlist = []          # someone cleared mpv's playlist behind our back (same pid)
    mpv.current = None
    run_cycle(cfg, client, state)
    assert names(mpv) == ["a.mp4"]


# ------------------------------------------------- failed push retry (F024) ---

def test_failed_push_is_retried_without_hash_change(cfg, cms, mpv, client):
    seed_local(cfg, cms, ["a.mp4"])
    state = fresh_state(cfg)
    run_cycle(cfg, client, state)
    h1 = state.applied_hash

    cms.files["b.mp4"] = b"B" * 10
    h2 = cms.set_playlist(["a.mp4", "b.mp4"])
    mpv.silent_commands = {"loadfile"}       # transient IPC failure while pushing h2
    run_cycle(cfg, client, state)
    assert (cfg.media_dir / "b.mp4").is_file()
    assert json.loads(cfg.manifest_path.read_text())["playlist"]["hash"] == h2
    assert state.applied_hash == h1          # not marked applied

    mpv.silent_commands = set()
    run_cycle(cfg, client, state)            # same manifest hash: still retried
    assert state.applied_hash == h2
    assert names(mpv) == ["a.mp4", "b.mp4"]
    assert mpv.current["path"].endswith("a.mp4")   # seamless: a.mp4 kept playing


def test_playlist_change_is_applied_seamlessly_by_daemon(cfg, cms, mpv, client):
    seed_local(cfg, cms, ["a.mp4", "b.mp4"])
    state = fresh_state(cfg)
    run_cycle(cfg, client, state)
    mpv.advance()                             # now playing b.mp4
    cms.files["c.mp4"] = b"C" * 10
    cms.set_playlist(["c.mp4", "b.mp4", "a.mp4"])
    n = len(mpv.requests)
    run_cycle(cfg, client, state)
    flags = [c["flags"] for c in mpv.commands("loadfile")[2:]]
    assert flags == ["append", "append"]
    assert names(mpv) == ["c.mp4", "b.mp4", "a.mp4"]
    assert mpv.current["path"].endswith("b.mp4")
    assert ["playlist-move", 0, 2] in [m["command"] for m in mpv.requests[n:]]


def test_partial_download_pushes_available_items_then_completes(cfg, cms, mpv, client):
    cms.files["a.mp4"] = b"A" * 10
    cms.files["b.mp4"] = b"B" * 10
    h = cms.set_playlist(["a.mp4", "b.mp4"])
    del cms.files["b.mp4"]
    state = fresh_state(cfg)
    run_cycle(cfg, client, state)
    assert names(mpv) == ["a.mp4"]
    assert state.applied_hash == h + "|missing=b.mp4"
    assert state.last_sync_error == "download failed: b.mp4: HTTP 404"
    run_cycle(cfg, client, state)
    assert cms.sync_calls[-1]["sync_error"] == "download failed: b.mp4: HTTP 404"
    cms.files["b.mp4"] = b"B" * 10
    run_cycle(cfg, client, state)
    assert names(mpv) == ["a.mp4", "b.mp4"]
    assert state.applied_hash == h and state.last_sync_error == ""
    run_cycle(cfg, client, state)
    assert cms.sync_calls[-1]["sync_error"] == ""


def test_unassigned_playlist_clears_mpv(cfg, cms, mpv, client):
    seed_local(cfg, cms, ["a.mp4"])
    state = fresh_state(cfg)
    run_cycle(cfg, client, state)
    cms.manifest["playlist"] = None
    run_cycle(cfg, client, state)
    assert mpv.playlist == [] and state.applied_hash == "none"
    assert not (cfg.media_dir / "a.mp4").exists()
    n = len(mpv.requests)
    run_cycle(cfg, client, state)
    assert [m["command"] for m in mpv.requests[n:] if m["command"][0] in ("stop", "playlist-clear")] == []


# ------------------------------------------------------- verify + commands ---

def test_force_sync_triggers_full_verify(cfg, cms, mpv, client, monkeypatch):
    seed_local(cfg, cms, ["a.mp4"])
    state = fresh_state(cfg)
    run_cycle(cfg, client, state)
    calls = []
    orig = daemon.sync_once

    def spy(*a, **k):
        calls.append(k.get("verify_all"))
        return orig(*a, **k)
    monkeypatch.setattr(daemon, "sync_once", spy)
    run_cycle(cfg, client, state)
    state.force_verify = True                  # what main() does after a force-sync command
    run_cycle(cfg, client, state)
    run_cycle(cfg, client, state)
    assert calls == [False, True, False]
    assert state.force_verify is False


def test_periodic_full_verify_every_24h(cfg, cms, mpv, client, monkeypatch):
    seed_local(cfg, cms, ["a.mp4"])
    state = fresh_state(cfg)
    calls = []
    orig = daemon.sync_once

    def spy(*a, **k):
        calls.append(k.get("verify_all"))
        return orig(*a, **k)
    monkeypatch.setattr(daemon, "sync_once", spy)
    run_cycle(cfg, client, state)
    state.last_full_verify = time.monotonic() - daemon.FULL_VERIFY_INTERVAL_SECONDS - 1
    run_cycle(cfg, client, state)
    run_cycle(cfg, client, state)
    assert calls == [False, True, False]


def test_force_sync_command_sets_flag_and_is_reported(cfg, cms, mpv, client, monkeypatch):
    monkeypatch.setattr(daemon, "_force_sync_now", False)
    seed_local(cfg, cms, ["a.mp4"])
    cms.manifest["commands"] = [{"id": 7, "command": "force-sync"}]
    state = fresh_state(cfg)
    run_cycle(cfg, client, state)
    assert daemon._force_sync_now is True
    assert cms.post_calls == [("http://cms.test/api/commands/7/result", {"result": "queued resync"})]


# ------------------------------------------------------ error logging (F071) ---

@pytest.mark.parametrize("status,needle", [(401, "check device_token"), (403, "does not match device_id"),
                                           (404, "HTTP 404"), (500, "HTTP 500")])
def test_http_errors_are_not_reported_as_unreachable(cfg, cms, mpv, client, caplog, status, needle):
    cms.sync_status = status
    state = fresh_state(cfg)
    with caplog.at_level(logging.WARNING, logger="piplayer"):
        run_cycle(cfg, client, state)
    msgs = [r.getMessage() for r in caplog.records]
    assert any(needle in m for m in msgs)
    assert not any("unreachable" in m for m in msgs)
    assert state.backoff == 10


def test_connection_error_is_reported_as_unreachable(cfg, cms, mpv, client, caplog):
    cms.unreachable = True
    state = fresh_state(cfg)
    with caplog.at_level(logging.WARNING, logger="piplayer"):
        run_cycle(cfg, client, state)
    assert any("CMS unreachable" in r.getMessage() for r in caplog.records)


def test_sync_crash_does_not_skip_mpv_reconcile(cfg, cms, mpv, client, monkeypatch):
    seed_local(cfg, cms, ["a.mp4"])

    def boom(*a, **k):
        raise RuntimeError("boom")
    monkeypatch.setattr(daemon, "sync_once", boom)
    state = fresh_state(cfg)
    run_cycle(cfg, client, state)
    assert names(mpv) == ["a.mp4"]
    assert state.backoff == 10


# ------------------------------------------------------------ status screens ---

def test_unassigned_device_shows_pairing_screen_without_clearing_mpv(cfg, cms, mpv, client, screens):
    state = fresh_state(cfg)
    run_cycle(cfg, client, state, screens=screens)
    assert screen_loads(mpv) == ["pairing.png"]
    assert screens.current.kind == "pairing" and screen_texts(screens) == ["DEV-1"]
    assert mpv.commands("stop") == [] and mpv.commands("playlist-clear") == []
    mpv.restart()                                   # new mpv instance starts black: screen is re-shown
    run_cycle(cfg, client, state, screens=screens)
    assert screen_loads(mpv) == ["pairing.png", "pairing.png"]


def test_empty_playlist_shows_waiting_with_next_rule(cfg, cms, mpv, client, screens):
    cms.manifest["playlist"] = {"id": 1, "name": "Day", "source": "device-default", "hash": "sha256:x", "items": []}
    cms.manifest["next_rule"] = {"name": "Night", "playlist": "After hours", "starts_at": "2026-01-06T22:00:00+00:00"}
    state = fresh_state(cfg)
    run_cycle(cfg, client, state, screens=screens)
    assert screens.current.kind == "waiting"
    texts = screen_texts(screens)
    assert "Playlist Day has no items" in texts
    assert "Next: Night \u00b7 After hours at Tue 22:00" in texts
    cms.manifest["playlist"] = None                  # rules exist but none active: still waiting, not pairing
    run_cycle(cfg, client, state, screens=screens)
    assert screens.current.kind == "waiting" and "No schedule rule is active" in screen_texts(screens)


def test_rejected_token_shows_error_screen(cfg, cms, mpv, client, screens):
    cms.sync_status = 401
    state = fresh_state(cfg)
    run_cycle(cfg, client, state, screens=screens)
    assert state.last_failure == "token"
    assert screen_loads(mpv) == ["error.png"]
    assert screens.current.kind == "error" and screens.current.reason == "token"
    assert "The console refused this projector's token" in screen_texts(screens)


def test_content_replaces_status_screen_and_announces_now_playing(cfg, cms, mpv, client, screens):
    cms.unreachable = True
    state = fresh_state(cfg)
    run_cycle(cfg, client, state, screens=screens)
    assert screens.current.kind == "offline"
    cms.unreachable = False
    cms.files["a.mp4"] = b"A" * 10
    cms.files["b.mp4"] = b"B" * 10
    cms.set_playlist(["a.mp4", "b.mp4"])
    run_cycle(cfg, client, state, screens=screens)
    assert "syncing.png" in screen_loads(mpv)            # progress shown while the offline screen was up
    assert names(mpv) == ["a.mp4", "b.mp4"] and mpv.current["path"].endswith("a.mp4")
    assert screens.current is None
    assert [o[0] for o in mpv.overlays] == ["overlay-add"]
    assert mpv.overlays[0][1] == StatusScreens.OVERLAY_ID
    # a playlist change while playing announces again; an unchanged poll does not
    run_cycle(cfg, client, state, screens=screens)
    assert len(mpv.overlays) == 1
    cms.files["c.mp4"] = b"C" * 10
    cms.set_playlist(["a.mp4", "b.mp4", "c.mp4"])
    run_cycle(cfg, client, state, screens=screens)
    assert names(mpv) == ["a.mp4", "b.mp4", "c.mp4"]
    assert [o[0] for o in mpv.overlays] == ["overlay-add", "overlay-add"]


def test_syncing_screen_never_interrupts_playing_content(cfg, cms, mpv, client, screens):
    seed_local(cfg, cms, ["a.mp4"])
    state = fresh_state(cfg)
    run_cycle(cfg, client, state, screens=screens)
    assert names(mpv) == ["a.mp4"] and screens.current is None
    n = len(mpv.commands("loadfile"))
    cms.files["b.mp4"] = b"B" * 10
    cms.set_playlist(["a.mp4", "b.mp4"])
    run_cycle(cfg, client, state, screens=screens)
    assert (cfg.media_dir / "b.mp4").is_file()
    assert names(mpv) == ["a.mp4", "b.mp4"] and mpv.current["path"].endswith("a.mp4")
    assert not any(c["url"].endswith(".png") for c in mpv.commands("loadfile")[n:])
    assert screens.current is None
    assert cms.sync_calls[-1]["player_status"] == "playing"


def test_status_screen_is_reported_as_idle_not_playing(cfg, cms, mpv, client, screens):
    state = fresh_state(cfg)
    run_cycle(cfg, client, state, screens=screens)      # pairing screen up
    run_cycle(cfg, client, state, screens=screens)
    assert cms.sync_calls[-1]["player_status"] == "idle"
    assert "current_filename" not in cms.sync_calls[-1]


def test_enospc_during_download_shows_storage_full(cfg, cms, mpv, client, screens, monkeypatch):
    import errno
    from player import sync as sync_mod
    cms.files["a.mp4"] = b"A" * 10
    cms.set_playlist(["a.mp4"])

    def full(*a, **k):
        raise OSError(errno.ENOSPC, "No space left on device")
    monkeypatch.setattr(sync_mod, "_download_item", full)
    state = fresh_state(cfg)
    run_cycle(cfg, client, state, screens=screens)
    assert state.storage_full is True
    assert screens.current.kind == "error" and screens.current.reason == "storage"
    assert "1 of 1 items missing: no space left on device" in screen_texts(screens)
    assert mpv.commands("stop") == []
    cms.files["b.mp4"] = b"B" * 10                      # a full card fails every item: still STORAGE FULL
    cms.set_playlist(["a.mp4", "b.mp4"])
    run_cycle(cfg, client, state, screens=screens)
    assert state.storage_full is True
    assert screens.current.reason == "storage" and "2 of 2 items missing: no space left on device" in screen_texts(screens)


def test_every_item_failing_shows_error_screen(cfg, cms, mpv, client, screens):
    cms.files["a.mp4"] = b"A" * 10
    cms.set_playlist(["a.mp4"])
    cms.files.clear()                                   # download 404s
    state = fresh_state(cfg)
    run_cycle(cfg, client, state, screens=screens)
    assert screens.current.kind == "error" and screens.current.reason == "other"
    assert "download failed: a.mp4: HTTP 404" in screen_texts(screens)
    cms.files["a.mp4"] = b"A" * 10                      # file appears: content takes over
    run_cycle(cfg, client, state, screens=screens)
    assert names(mpv) == ["a.mp4"] and screens.current is None


def test_mpv_idle_for_four_cycles_shows_player_fault(cfg, cms, mpv, client, screens, caplog):
    seed_local(cfg, cms, ["a.mp4", "b.mp4"])
    state = fresh_state(cfg)
    run_cycle(cfg, client, state, screens=screens)
    n = len(mpv.commands("loadfile"))
    with caplog.at_level(logging.WARNING, logger="piplayer"):
        for _ in range(4):
            mpv.current = None                           # every entry keeps failing to start
            run_cycle(cfg, client, state, screens=screens)
    loads = mpv.commands("loadfile")[n:]
    assert [c["flags"] for c in loads[:2]] == ["replace", "append"]   # the one re-push after two idle cycles
    assert [x for x in screen_loads(mpv) if x != "syncing.png"] == ["error.png"]   # (cycle 1 verified the unindexed files)
    assert screens.current.reason == "player" and "the player could not start any of 2 items" in screen_texts(screens)
    assert sum("player fault screen" in r.getMessage() for r in caplog.records) == 1
    m = len(mpv.commands("loadfile"))
    run_cycle(cfg, client, state, screens=screens)       # stays on the fault screen, no more re-pushes
    assert len(mpv.commands("loadfile")) == m
    # the fault reaches the console as the device's sync error (the console shows a healthy idle device otherwise)
    assert cms.sync_calls[-1]["sync_error"] == "the player could not start any of 2 items"
    assert cms.sync_calls[-1]["player_status"] == "idle"
    cms.files["c.mp4"] = b"C" * 10                       # a playlist change pushes content again
    cms.set_playlist(["c.mp4"])
    run_cycle(cfg, client, state, screens=screens)
    assert names(mpv) == ["c.mp4"] and screens.current is None
    run_cycle(cfg, client, state, screens=screens)       # and the console's error clears on the next sync
    assert cms.sync_calls[-1]["sync_error"] == ""


def test_unassign_then_reassign_same_playlist_resumes_content(cfg, cms, mpv, client, screens):
    seed_local(cfg, cms, ["a.mp4"])
    state = fresh_state(cfg)
    run_cycle(cfg, client, state, screens=screens)
    assert names(mpv) == ["a.mp4"]
    h = cms.manifest["playlist"]["hash"]
    saved = dict(cms.manifest["playlist"])
    cms.manifest["playlist"] = None                     # unassigned: media pruned, pairing screen up
    run_cycle(cfg, client, state, screens=screens)
    assert screens.current.kind == "pairing" and names(mpv) == ["pairing.png"]
    cms.manifest["playlist"] = saved                    # the very same playlist (same hash) comes back
    assert cms.manifest["playlist"]["hash"] == h
    run_cycle(cfg, client, state, screens=screens)
    assert names(mpv) == ["a.mp4"] and screens.current is None
    assert state.applied_hash == h
    assert [o[0] for o in mpv.overlays][-1] == "overlay-add"


def test_verify_all_while_fault_screen_does_not_strand_syncing_screen(cfg, cms, mpv, client, screens):
    seed_local(cfg, cms, ["a.mp4", "b.mp4"])
    state = fresh_state(cfg)
    run_cycle(cfg, client, state, screens=screens)
    for _ in range(4):
        mpv.current = None
        run_cycle(cfg, client, state, screens=screens)
    assert screens.current.reason == "player"
    state.force_verify = True                           # daily verify_all (or a force-sync) while on the fault screen
    run_cycle(cfg, client, state, screens=screens)
    assert "syncing.png" in screen_loads(mpv)[-2:]      # progress was shown over the fault screen...
    assert screens.current is None and names(mpv) == ["a.mp4", "b.mp4"]   # ...then the content was pushed again
    mpv.current = None                                  # still cannot start: the fault screen returns
    run_cycle(cfg, client, state, screens=screens)
    assert screens.current.reason == "player"
    for _ in range(3):
        run_cycle(cfg, client, state, screens=screens)  # mpv shows the PNG fine: nothing is re-rendered
    assert screens.current.reason == "player" and screen_loads(mpv)[-1] == "error.png"


def test_player_fault_retries_content_slowly(cfg, cms, mpv, client, screens):
    seed_local(cfg, cms, ["a.mp4"])
    state = fresh_state(cfg)
    run_cycle(cfg, client, state, screens=screens)
    for _ in range(4):
        mpv.current = None                              # no display: not even the fault PNG starts
        run_cycle(cfg, client, state, screens=screens)
    assert screens.current.reason == "player" and names(mpv) == ["error.png"]
    n = len(mpv.commands("loadfile"))
    cycles = 0
    while names(mpv) == ["error.png"]:                  # display fixed: mpv now plays whatever it is given
        run_cycle(cfg, client, state, screens=screens)
        cycles += 1
        assert cycles <= daemon.FAULT_RETRY_CYCLES
    assert names(mpv) == ["a.mp4"] and mpv.current["path"].endswith("a.mp4")
    assert screens.current is None
    assert len(mpv.commands("loadfile")) == n + 1       # exactly one retry push
    for _ in range(3):
        run_cycle(cfg, client, state, screens=screens)  # and it stays on content
    assert names(mpv) == ["a.mp4"] and screens.current is None and state.idle_streak == 0


def test_partial_push_failure_does_not_keep_screen_flag(cfg, cms, mpv, client, screens, monkeypatch):
    state = fresh_state(cfg)
    run_cycle(cfg, client, state, screens=screens)      # pairing screen up
    cms.files["a.mp4"] = b"A" * 10
    cms.files["b.mp4"] = b"B" * 10
    cms.set_playlist(["a.mp4", "b.mp4"])
    real_append = MpvClient.load_append
    monkeypatch.setattr(MpvClient, "load_append", lambda self, path, options=None: False)
    run_cycle(cfg, client, state, screens=screens)
    assert names(mpv) == ["a.mp4"]                      # the first item replaced the PNG before the append failed
    assert state.applied_hash is None and screens.current is None
    assert cms.sync_calls[-1]["player_status"] == "idle"
    monkeypatch.setattr(MpvClient, "load_append", real_append)
    run_cycle(cfg, client, state, screens=screens)
    assert names(mpv) == ["a.mp4", "b.mp4"]
    assert cms.sync_calls[-1]["player_status"] == "playing"


def test_syncing_screen_is_not_rendered_while_mpv_is_down(cfg, cms, mpv, client, screens):
    cms.files["a.mp4"] = b"A" * 10
    cms.set_playlist(["a.mp4"])
    mpv.alive = False
    state = fresh_state(cfg)
    run_cycle(cfg, client, state, screens=screens)
    assert (cfg.media_dir / "a.mp4").is_file()
    assert screens.current is None and not (screens.dir / "syncing.png").exists()
    assert mpv.commands("loadfile") == []
    mpv.restart()
    run_cycle(cfg, client, state, screens=screens)
    assert names(mpv) == ["a.mp4"]


# ------------------------------------------------------------- room camera ---

def test_camera_error_is_sent_only_when_a_camera_is_configured(cfg, cms, mpv, client):
    from player.camera import CameraCapture
    import dataclasses
    state = fresh_state(cfg)
    run_cycle(cfg, client, state)
    assert "camera_error" not in cms.sync_calls[-1]

    cam_cfg = dataclasses.replace(cfg, camera_source="rtsp", camera_rtsp_url="rtsp://cam/1")
    cam = CameraCapture(cam_cfg)                 # not started: only the status plumbing is exercised
    run_cycle(cam_cfg, client, state, camera=cam)
    assert cms.sync_calls[-1]["camera_error"] == ""     # an empty value clears the console's last error
    cam.error = "ffmpeg timed out after 15s"
    run_cycle(cam_cfg, client, state, camera=cam)
    assert cms.sync_calls[-1]["camera_error"] == "ffmpeg timed out after 15s"


def test_manifest_camera_interval_updates_the_capture_cadence(cfg, cms, mpv, client):
    from player.camera import CameraCapture
    cam = CameraCapture(cfg)
    assert cam.interval == 10
    cms.manifest["camera_interval_seconds"] = 3          # below the floor
    run_cycle(cfg, client, fresh_state(cfg), camera=cam)
    assert cam.interval == 5
    cms.manifest["camera_interval_seconds"] = "bogus"    # a bad field is logged, not fatal
    assert run_cycle(cfg, client, fresh_state(cfg), camera=cam) is not None
    assert cam.interval == 5


# ---------------------------------------------------------- remote updates ---

def test_update_status_is_sent_once_then_marked_reported(cfg, cms, mpv, client):
    from player import updater
    state = fresh_state(cfg)
    run_cycle(cfg, client, state)
    assert "update_status" not in cms.sync_calls[-1]

    updater.status_path(cfg).write_text(json.dumps({
        "ref": "v6.0", "started": "2026-09-14T03:05:00Z", "finished": "2026-09-14T03:07:30Z",
        "ok": True, "message": "updated abc -> def", "previous_version": "abc"}))
    run_cycle(cfg, client, state)
    assert json.loads(cms.sync_calls[-1]["update_status"])["ref"] == "v6.0"
    run_cycle(cfg, client, state)
    assert "update_status" not in cms.sync_calls[-1]


def test_update_status_is_kept_until_the_console_takes_it(cfg, cms, mpv, client):
    from player import updater
    updater.status_path(cfg).write_text(json.dumps({"ref": "main", "ok": False, "message": "rolled back"}))
    state = fresh_state(cfg)
    cms.unreachable = True
    run_cycle(cfg, client, state)
    cms.unreachable = False
    run_cycle(cfg, client, state)
    assert json.loads(cms.sync_calls[-1]["update_status"])["message"] == "rolled back"


def test_update_os_reboots_after_reporting(cfg, cms, mpv, client, monkeypatch):
    from player import updater
    reboots = []
    monkeypatch.setattr(daemon, "_run_reboot", lambda: reboots.append(1) or "reboot issued")
    updater.status_path(cfg).write_text(json.dumps({
        "ref": "os", "ok": True, "message": "3 upgraded; reboot required", "reboot_required": True}))
    state = fresh_state(cfg)
    cms.unreachable = True
    run_cycle(cfg, client, state)
    assert reboots == []                          # not before the console has the status
    cms.unreachable = False
    run_cycle(cfg, client, state)
    assert reboots == [1]
    assert cms.sync_calls[-1]["update_status"]
    run_cycle(cfg, client, state)                 # (the reboot did not happen here) nothing re-sent, no second reboot
    assert reboots == [1] and "update_status" not in cms.sync_calls[-1]


def test_commands_get_the_manifest_release_ref(cfg, cms, mpv, client, monkeypatch):
    from player import commands as commands_mod
    seen = []
    monkeypatch.setattr(commands_mod.updater, "run_command", lambda action, update: seen.append((action, update)) or "started")
    cms.manifest["update"] = {"release": "v6.0", "auto": "off", "window": "03:00-05:00"}
    cms.manifest["commands"] = [{"id": 30, "command": "update-player"}]
    run_cycle(cfg, client, fresh_state(cfg))
    assert seen == [("update-player", {"release": "v6.0", "auto": "off", "window": "03:00-05:00"})]


def test_nightly_auto_update_is_driven_by_the_manifest(cfg, cms, mpv, client, monkeypatch):
    from player import updater
    ran = []
    monkeypatch.setattr(updater, "run_update_player", lambda ref, then_os=False: ran.append(ref) or "started")
    monkeypatch.setattr(updater, "datetime", _FrozenDatetime)
    cms.manifest["update"] = {"release": "v6.0", "auto": "nightly", "window": "03:00-05:00"}
    state = fresh_state(cfg)
    _FrozenDatetime.frozen = _FrozenDatetime(2026, 9, 14, 12, 0)
    run_cycle(cfg, client, state)
    assert ran == []
    _FrozenDatetime.frozen = _FrozenDatetime(2026, 9, 15, 3, 30)
    run_cycle(cfg, client, state)
    run_cycle(cfg, client, state)
    assert ran == ["v6.0"]


class _FrozenDatetime(daemon.datetime):
    frozen = None

    @classmethod
    def now(cls, tz=None):
        return cls.frozen.astimezone(tz) if tz else cls.frozen


# ----------------------------------------------- decode options (slow motion) ---

def v4l2_decoder(monkeypatch, tmp_path, name="bcm2835-codec-decode"):
    """Point the decoder probe at a fake /sys/class/video4linux entry."""
    d = tmp_path / "v4l2" / "video10"
    d.mkdir(parents=True)
    (d / "name").write_text(f"{name}\n")
    monkeypatch.setattr(daemon, "V4L2_DIR", tmp_path / "v4l2")


def sets(mpv, name):
    """Values the daemon wrote to property `name`, in order."""
    return [c[2] for c in mpv.commands("set_property") if c[1] == name]


def software_decoding(mpv):
    """mpv as an already-installed Pi 4 runs it: hwdec=auto-safe, which picks no decoder."""
    mpv.props.update({"hwdec": "auto-safe", "hwdec-current": "no"})


def test_playback_options_are_set_once_per_mpv_instance(cfg, cms, mpv, client, monkeypatch, tmp_path, caplog):
    v4l2_decoder(monkeypatch, tmp_path)
    seed_local(cfg, cms, ["a.mp4"])
    state = fresh_state(cfg)
    with caplog.at_level(logging.INFO, logger="piplayer"):
        run_cycle(cfg, client, state)
    assert sets(mpv, "hwdec") == [daemon.MPV_HWDEC] == ["v4l2m2m-copy,auto-safe"]  # H.264 here, the rest as before
    # a Pi still on display-resample from 0.2.0+ce76b84 is put back on the default: measured 0.41x there
    assert sets(mpv, "video-sync") == [daemon.MPV_VIDEO_SYNC] == ["audio"]
    assert any("mpv hwdec=set" in r.getMessage() for r in caplog.records)
    assert any("mpv video-sync=set" in r.getMessage() for r in caplog.records)

    # same instance: the options are not pushed again, even though mpv "forgot" them
    software_decoding(mpv)
    run_cycle(cfg, client, state)
    run_cycle(cfg, client, state)
    assert sets(mpv, "hwdec") == [daemon.MPV_HWDEC] and sets(mpv, "video-sync") == [daemon.MPV_VIDEO_SYNC]

    # a restarted mpv is a fresh instance and gets them again
    mpv.restart()
    run_cycle(cfg, client, state)
    assert sets(mpv, "hwdec") == [daemon.MPV_HWDEC] * 2
    # video-sync survived the restart in this fake, and a value mpv already holds is left alone
    assert sets(mpv, "video-sync") == [daemon.MPV_VIDEO_SYNC]
    mpv.props["video-sync"] = "display-resample"   # an mpv.conf from that release would bring it back
    mpv.restart()
    run_cycle(cfg, client, state)
    assert sets(mpv, "video-sync") == [daemon.MPV_VIDEO_SYNC] * 2


def test_refused_playback_option_is_logged_and_does_not_break_the_cycle(cfg, cms, mpv, client, monkeypatch,
                                                                        tmp_path, caplog):
    v4l2_decoder(monkeypatch, tmp_path)
    seed_local(cfg, cms, ["a.mp4"])
    mpv.fail_commands.add("set_property")      # an mpv too old to know these options
    state = fresh_state(cfg)
    with caplog.at_level(logging.INFO, logger="piplayer"):
        run_cycle(cfg, client, state)
    assert any("mpv hwdec=refused" in r.getMessage() for r in caplog.records)
    assert names(mpv) == ["a.mp4"] and state.applied_hash == cms.manifest["playlist"]["hash"]


@pytest.mark.parametrize("name", [None, "rp1-cfe-csi2_ch0"])
def test_hwdec_is_not_forced_on_a_board_without_a_decoder(cfg, cms, mpv, client, monkeypatch, tmp_path, name):
    """No /sys entry at all, or a Pi 5's (no H.264 decoder): software is right."""
    if name is None:
        monkeypatch.setattr(daemon, "V4L2_DIR", tmp_path / "no-such-dir")
    else:
        v4l2_decoder(monkeypatch, tmp_path, name)
    seed_local(cfg, cms, ["a.mp4"])
    run_cycle(cfg, client, fresh_state(cfg))
    assert sets(mpv, "hwdec") == []


def test_a_webcam_whose_name_is_not_utf8_does_not_hide_the_decoder(monkeypatch, tmp_path):
    """uvcvideo cuts a webcam's USB name at 32 bytes, maybe inside a character."""
    cam = tmp_path / "v4l2" / "video0"
    cam.mkdir(parents=True)
    (cam / "name").write_bytes("Ёлка камера".encode()[:7] + b"\n")   # cut inside "а"
    monkeypatch.setattr(daemon, "V4L2_DIR", tmp_path / "v4l2")
    assert daemon._has_v4l2_decoder() is False       # read, not raised: whatever the listing's order
    (tmp_path / "v4l2" / "video10").mkdir()
    (tmp_path / "v4l2" / "video10" / "name").write_text("bcm2835-codec-decode\n")
    assert daemon._has_v4l2_decoder() is True


def test_current_file_is_reloaded_once_after_hwdec_changes(cfg, cms, mpv, client, monkeypatch, tmp_path):
    v4l2_decoder(monkeypatch, tmp_path)
    seed_local(cfg, cms, ["a.mp4", "b.mp4"])
    run_cycle(cfg, client, fresh_state(cfg))
    assert sets(mpv, "playlist-pos") == []      # a fresh mpv plays nothing: nothing to reload

    # the daemon restarts under an mpv that has been decoding in software all along
    software_decoding(mpv)
    mpv.advance()
    state = fresh_state(cfg)
    run_cycle(cfg, client, state)
    assert sets(mpv, "playlist-pos") == [1] and names(mpv) == ["a.mp4", "b.mp4"]
    run_cycle(cfg, client, state)
    assert sets(mpv, "playlist-pos") == [1]     # exactly once, not every cycle


def test_status_reports_the_decode_mode_and_how_fast_it_is_really_playing(cfg, cms, mpv, client, monkeypatch):
    """decode_mode is what mpv uses; play_rate is how far time-pos moved against the clock, which is the
    number that says "slow motion" (mpv's own frame rate counts decoded timestamps and reads fine)."""
    seed_local(cfg, cms, ["a.mp4"])
    state = fresh_state(cfg)
    clock = [1000.0]
    monkeypatch.setattr(daemon.time, "monotonic", lambda: clock[0])
    mpv.props["time-pos"] = 10.0
    run_cycle(cfg, client, state)               # the first cycle loads the playlist: nothing plays yet
    run_cycle(cfg, client, state)
    assert cms.sync_calls[-1]["decode_mode"] == "software"      # the projector is struggling
    assert "play_rate" not in cms.sync_calls[-1]                # one reading is no rate

    clock[0] += 10.0
    mpv.props["time-pos"] = 15.0                # 5 s of film in 10 s of clock: half speed
    run_cycle(cfg, client, state)
    assert cms.sync_calls[-1]["play_rate"] == "0.5"

    clock[0] += 10.0
    mpv.props.update({"hwdec-current": "v4l2m2m-copy", "time-pos": 25.0})
    run_cycle(cfg, client, state)
    assert cms.sync_calls[-1]["decode_mode"] == "v4l2m2m-copy" and cms.sync_calls[-1]["play_rate"] == "1.0"

    clock[0] += 10.0
    mpv.props["time-pos"] = 2.0                 # the file looped: no answer rather than a wrong one
    run_cycle(cfg, client, state)
    assert "play_rate" not in cms.sync_calls[-1]

    # the pacing numbers ride along: what the screen runs at, what the file runs at, what was lost
    clock[0] += 10.0
    mpv.props.update({"time-pos": 35.0, "display-fps": 50.0, "container-fps": 29.97,
                      "frame-drop-count": 4, "vo-delayed-frame-count": 11})
    run_cycle(cfg, client, state)
    assert cms.sync_calls[-1]["display_fps"] == "50.0" and cms.sync_calls[-1]["video_fps"] == "29.97"
    assert cms.sync_calls[-1]["dropped_frames"] == "15"

    del mpv.props["estimated-vf-fps"]           # an image, or an mpv without the property
    clock[0] += 10.0
    mpv.props["time-pos"] = 45.0
    run_cycle(cfg, client, state)
    assert "decode_mode" not in cms.sync_calls[-1] and cms.sync_calls[-1]["play_rate"] == "1.0"

    # A file shorter than the gap between two readings can come round ahead of where it was: Living Room's
    # 26 s loop at real speed, read 30 s apart, moved 4 s and read as 0.13x. Such a file gets no rate.
    clock[0] += 30.0
    mpv.props.update({"duration": 26.0, "time-pos": 10.0})
    run_cycle(cfg, client, state)
    clock[0] += 30.0
    mpv.props["time-pos"] = 14.0                # once round the loop and 4 s on
    run_cycle(cfg, client, state)
    assert "play_rate" not in cms.sync_calls[-1]
    clock[0] += 30.0
    mpv.props.update({"duration": 600.0, "time-pos": 18.0})    # the 26 s file ended, a long film began 18 s ago
    run_cycle(cfg, client, state)
    assert "play_rate" not in cms.sync_calls[-1]
    clock[0] += 30.0
    mpv.props["time-pos"] = 33.0                # the long film at half speed is still caught
    run_cycle(cfg, client, state)
    assert cms.sync_calls[-1]["play_rate"] == "0.5"

    # A loop just shorter than the gap moves on only a little: 28 s, read 30 s apart, 2 s on, and time-pos
    # steps a frame at a time, so a reading can run a little ahead of the clock (2.1 s here). The same loop
    # crawling at half speed moves 15 s, which it cannot do by coming round, so that is still caught.
    clock[0] += 30.0
    mpv.props.update({"duration": 28.0, "time-pos": 1.0})
    run_cycle(cfg, client, state)
    clock[0] += 30.0
    mpv.props["time-pos"] = 3.1
    run_cycle(cfg, client, state)
    assert "play_rate" not in cms.sync_calls[-1]
    clock[0] += 30.0
    mpv.props["time-pos"] = 18.1
    run_cycle(cfg, client, state)
    assert cms.sync_calls[-1]["play_rate"] == "0.5"


def test_a_video_the_playlist_cuts_short_counts_as_short(cfg, cms, mpv, client, monkeypatch):
    """The website's duration for an item cuts the video short (mpv's per-file length option), while mpv's own
    duration stays the whole file's: a 600 s film cut to 20 s loops like a 20 s clip, also where the playlist
    has the film whole as well."""
    seed_local(cfg, cms, ["a.mp4", "a.mp4"])
    cms.manifest["playlist"]["items"][1]["effective_duration_seconds"] = 20
    state = fresh_state(cfg)
    clock = [1000.0]
    monkeypatch.setattr(daemon.time, "monotonic", lambda: clock[0])
    mpv.props.update({"duration": 600.0, "time-pos": 5.0})
    run_cycle(cfg, client, state)               # the first cycle loads the playlist
    run_cycle(cfg, client, state)
    clock[0] += 30.0
    mpv.props["time-pos"] = 15.0                # once round the 20 s and 10 s on, at real speed
    run_cycle(cfg, client, state)
    assert "play_rate" not in cms.sync_calls[-1]


def test_a_reload_by_the_daemon_is_not_measured_across(cfg, cms, mpv, client, monkeypatch):
    """A new decoder from the website reloads the playing file after this cycle's reading, so the file starts
    again from 0. The next rate is measured from after the reload, not from the reading before it."""
    seed_local(cfg, cms, ["a.mp4"])
    state = fresh_state(cfg)
    clock = [1000.0]
    monkeypatch.setattr(daemon.time, "monotonic", lambda: clock[0])
    real_exec = mpv._exec

    def exec_(cmd):                             # setting playlist-pos starts the file again from 0
        if isinstance(cmd, list) and cmd[:2] == ["set_property", "playlist-pos"]:
            mpv.props["time-pos"] = 0.0
        return real_exec(cmd)

    monkeypatch.setattr(mpv, "_exec", exec_)
    mpv.props.update({"duration": 600.0, "time-pos": 10.0})
    run_cycle(cfg, client, state)
    cms.manifest["mpv"] = {"hwdec": "drm"}
    run_cycle(cfg, client, state)               # reads 10 s in, then reloads: 0 s in
    assert sets(mpv, "playlist-pos")            # the reload did happen
    clock[0] += 30.0
    mpv.props["time-pos"] = 30.0
    run_cycle(cfg, client, state)
    assert cms.sync_calls[-1]["play_rate"] == "1.0"     # not 0.67, from the reading before the reload


def test_the_website_can_choose_the_decoder_and_take_the_choice_back(cfg, cms, mpv, client, monkeypatch, tmp_path):
    """manifest "mpv": {"hwdec": ...} (per device, on the website) is applied once when it changes, the
    playing file is reloaded so the decoder is really used, and removing it puts the default back."""
    v4l2_decoder(monkeypatch, tmp_path)
    seed_local(cfg, cms, ["a.mp4"])
    state = fresh_state(cfg)
    run_cycle(cfg, client, state)
    run_cycle(cfg, client, state)
    assert sets(mpv, "hwdec") == [daemon.MPV_HWDEC]          # the default, from the new-mpv path
    reloads = len(sets(mpv, "playlist-pos"))

    cms.manifest["mpv"] = {"hwdec": "drm"}
    run_cycle(cfg, client, state)
    assert sets(mpv, "hwdec")[-1] == "drm" and len(sets(mpv, "playlist-pos")) == reloads + 1
    run_cycle(cfg, client, state)
    run_cycle(cfg, client, state)
    assert sets(mpv, "hwdec").count("drm") == 1                # once, not every cycle

    cms.manifest["mpv"] = {"hwdec": "rm -rf /"}                 # not a decoder: ignored, default back
    run_cycle(cfg, client, state)
    assert sets(mpv, "hwdec")[-1] == daemon.MPV_HWDEC

    cms.manifest["mpv"] = {"hwdec": "v4l2m2m"}
    run_cycle(cfg, client, state)
    assert sets(mpv, "hwdec")[-1] == "v4l2m2m"
    del cms.manifest["mpv"]                                     # taken back on the website
    run_cycle(cfg, client, state)
    assert sets(mpv, "hwdec")[-1] == daemon.MPV_HWDEC

    cms.manifest["mpv"] = {"hwdec": "drm"}                      # an mpv restart gets the choice again
    run_cycle(cfg, client, state)
    mpv.restart()
    run_cycle(cfg, client, state)
    assert sets(mpv, "hwdec")[-1] == "drm"


def test_drops_are_reported_per_minute_while_one_file_plays(cfg, cms, mpv, client, monkeypatch):
    """mpv's drop counters start again with every file and every loop, so the player reports frames dropped
    per minute between two syncs only when the same file played all along (see play_rate)."""
    seed_local(cfg, cms, ["a.mp4"])
    state = fresh_state(cfg)
    clock = [1000.0]
    monkeypatch.setattr(daemon.time, "monotonic", lambda: clock[0])
    mpv.props.update({"duration": 600.0, "time-pos": 10.0, "frame-drop-count": 10, "vo-delayed-frame-count": 0})
    run_cycle(cfg, client, state)
    run_cycle(cfg, client, state)
    assert "drop_rate" not in cms.sync_calls[-1]                # one reading is no rate
    clock[0] += 30.0
    mpv.props.update({"time-pos": 40.0, "frame-drop-count": 40})   # 30 more in half a minute
    run_cycle(cfg, client, state)
    assert cms.sync_calls[-1]["drop_rate"] == "60.0"
    clock[0] += 30.0
    mpv.props.update({"time-pos": 5.0, "frame-drop-count": 5})     # the file looped: its counter started again
    run_cycle(cfg, client, state)
    assert "drop_rate" not in cms.sync_calls[-1]
    clock[0] += 60.0                                            # none dropped: 0 is an answer, not nothing
    mpv.props["time-pos"] = 65.0
    run_cycle(cfg, client, state)
    assert cms.sync_calls[-1]["drop_rate"] == "0.0"
    # a 26 s loop read 30 s apart came round in between: its counter covers only the 14 s since
    clock[0] += 30.0
    mpv.props.update({"duration": 26.0, "time-pos": 10.0, "frame-drop-count": 155})
    run_cycle(cfg, client, state)
    clock[0] += 30.0
    mpv.props.update({"time-pos": 14.0, "frame-drop-count": 217})
    run_cycle(cfg, client, state)
    assert "drop_rate" not in cms.sync_calls[-1]


def test_the_fast_render_profile_is_the_default_and_the_website_can_turn_it_off(cfg, cms, mpv, client):
    """Every mpv gets apply-profile fast once; the website's "none" restores mpv's defaults for that one
    device; anything else is ignored; an mpv restart gets the right one again."""
    seed_local(cfg, cms, ["a.mp4"])
    state = fresh_state(cfg)
    applies = lambda: mpv.commands("apply-profile")
    run_cycle(cfg, client, state)
    run_cycle(cfg, client, state)
    assert applies() == [["apply-profile", "fast"]]                  # by default, once
    cms.manifest["mpv"] = {"profile": "none"}
    run_cycle(cfg, client, state)
    run_cycle(cfg, client, state)
    assert applies() == [["apply-profile", "fast"], ["apply-profile", "fast", "restore"]]
    cms.manifest["mpv"] = {"profile": "gpu-hq; quit"}                # not a choice: the default again
    run_cycle(cfg, client, state)
    assert applies()[-1] == ["apply-profile", "fast"] and len(applies()) == 3
    mpv.restart()
    run_cycle(cfg, client, state)
    assert applies()[-1] == ["apply-profile", "fast"] and len(applies()) == 4



def test_the_overlay_display_path_gets_the_zero_copy_decoder(cfg, cms, mpv, client, monkeypatch, tmp_path):
    """A Pi 0-3 starts mpv with gpu-hwdec-interop=drmprime-overlay (board.conf): the decoder hands frames over
    as they are (v4l2m2m), not copied back for GL. Without that interop the default stays -copy (zero-copy
    through GL was a black screen on a Pi 2)."""
    v4l2_decoder(monkeypatch, tmp_path)
    seed_local(cfg, cms, ["a.mp4"])
    mpv.props["gpu-hwdec-interop"] = "drmprime-overlay"
    state = fresh_state(cfg)
    run_cycle(cfg, client, state)
    assert sets(mpv, "hwdec") == [daemon.MPV_HWDEC_OVERLAY] == ["v4l2m2m,auto-safe"]
    # the website's override comes and goes: back to this board's default, not the -copy one
    cms.manifest["mpv"] = {"hwdec": "v4l2m2m-copy"}
    run_cycle(cfg, client, state)
    cms.manifest.pop("mpv")
    run_cycle(cfg, client, state)
    assert sets(mpv, "hwdec")[-2:] == ["v4l2m2m-copy", daemon.MPV_HWDEC_OVERLAY]



# ------------------------------------------------------ USB stick while offline ---

def usb_stick(monkeypatch, tmp_path, files):
    root = tmp_path / "usb"
    (root / "sda1").mkdir(parents=True)
    for f in files:
        (root / "sda1" / f).write_bytes(b"x")
    monkeypatch.setattr(daemon.usb, "USB_ROOT", root)
    monkeypatch.setattr(daemon.usb.os.path, "ismount", lambda p: str(p) == str(root / "sda1"))
    return root


def test_no_internet_for_a_minute_plays_the_usb_stick_then_the_playlist_again(cfg, cms, mpv, client, monkeypatch,
                                                                             tmp_path, screens):
    """A Pi without Wi-Fi (the owner's Pi 2s) set up once online: when the website stops answering, the
    videos on a USB stick play; once it answers again, the website's playlist is back."""
    seed_local(cfg, cms, ["a.mp4"])
    usb_stick(monkeypatch, tmp_path, ["loop2.mp4", "loop1.mp4", "readme.txt"])
    state = fresh_state(cfg)
    run_cycle(cfg, client, state, screens=screens)
    assert names(mpv) == ["a.mp4"]                              # online: the website's playlist

    cms.unreachable = True
    run_cycle(cfg, client, state, screens=screens)
    assert names(mpv) == ["a.mp4"] and state.unreachable_since is not None   # not a minute yet
    was_offline = daemon._offline(state)
    assert daemon._usb_changed(state, daemon.usb.mounts(), was_offline) is False
    state.unreachable_since -= daemon.OFFLINE_AFTER_SECONDS     # a minute later
    assert daemon._usb_changed(state, daemon.usb.mounts(), was_offline) is True   # the sleep breaks, once
    run_cycle(cfg, client, state, screens=screens)
    assert names(mpv) == ["loop1.mp4", "loop2.mp4"] and state.applied_hash.startswith("usb:")
    # the one-line notice over the stick's video (an mpv overlay, like "Updating the player...")
    assert [c[4].replace("\\", "/").rsplit("/", 1)[-1] for c in mpv.commands("overlay-add")][-1:] == ["notice.bgra"]
    n = len(mpv.commands("loadfile"))
    run_cycle(cfg, client, state, screens=screens)
    assert len(mpv.commands("loadfile")) == n                   # not pushed again every cycle

    cms.unreachable = False
    run_cycle(cfg, client, state, screens=screens)
    assert names(mpv) == ["a.mp4"] and state.unreachable_since is None


def test_offline_without_a_stick_keeps_the_cached_playlist(cfg, cms, mpv, client, monkeypatch, tmp_path):
    seed_local(cfg, cms, ["a.mp4"])
    usb_stick(monkeypatch, tmp_path, ["notes.txt"])            # a stick with no videos on it
    cms.unreachable = True
    state = fresh_state(cfg)
    run_cycle(cfg, client, state)
    state.unreachable_since -= daemon.OFFLINE_AFTER_SECONDS
    run_cycle(cfg, client, state)
    assert names(mpv) == ["a.mp4"] and not state.applied_hash.startswith("usb:")



def test_a_stick_with_nothing_to_play_never_spins_the_loop(cfg, cms, mpv, client, monkeypatch, tmp_path):
    """Offline with a stick whose videos sit in a folder: the cached playlist plays and the main loop still
    sleeps (the minute running out breaks the sleep once, not every second after it)."""
    seed_local(cfg, cms, ["a.mp4"])
    root = usb_stick(monkeypatch, tmp_path, ["notes.txt"])
    (root / "sda1" / "Videos").mkdir()
    (root / "sda1" / "Videos" / "clip.mp4").write_bytes(b"x")
    cms.unreachable = True
    state = fresh_state(cfg)
    run_cycle(cfg, client, state)
    state.unreachable_since -= daemon.OFFLINE_AFTER_SECONDS
    run_cycle(cfg, client, state)
    assert names(mpv) == ["a.mp4"]
    sticks = daemon.usb.mounts()
    assert daemon._usb_changed(state, sticks, daemon._offline(state)) is False


def test_pulling_the_stick_out_wakes_the_loop_and_the_playlist_comes_back(cfg, cms, mpv, client, monkeypatch,
                                                                         tmp_path):
    seed_local(cfg, cms, ["a.mp4"])
    usb_stick(monkeypatch, tmp_path, ["loop.mp4"])
    cms.unreachable = True
    state = fresh_state(cfg)
    run_cycle(cfg, client, state)
    state.unreachable_since -= daemon.OFFLINE_AFTER_SECONDS
    run_cycle(cfg, client, state)
    assert names(mpv) == ["loop.mp4"]
    sticks = daemon.usb.mounts()
    monkeypatch.setattr(daemon.usb.os.path, "ismount", lambda p: False)     # pulled out
    assert daemon._usb_changed(state, sticks, True) is True
    run_cycle(cfg, client, state)
    assert names(mpv) == ["a.mp4"]


def test_a_restarted_mpv_under_a_playing_stick_gets_the_render_profile_again(cfg, cms, mpv, client, monkeypatch,
                                                                            tmp_path):
    seed_local(cfg, cms, ["a.mp4"])
    usb_stick(monkeypatch, tmp_path, ["loop.mp4"])
    cms.unreachable = True
    state = fresh_state(cfg)
    run_cycle(cfg, client, state)
    state.unreachable_since -= daemon.OFFLINE_AFTER_SECONDS
    run_cycle(cfg, client, state)
    before = len([c for c in mpv.commands("apply-profile")])
    mpv.restart()
    run_cycle(cfg, client, state)
    assert len([c for c in mpv.commands("apply-profile")]) == before + 1 and names(mpv) == ["loop.mp4"]


def test_an_overlay_mpv_left_on_the_copy_decoder_by_the_old_daemon_is_put_back(cfg, cms, mpv, client, monkeypatch,
                                                                              tmp_path):
    """Upgrade race: install-player restarts mpv (overlay, zero-copy) while the old daemon still runs and sets
    -copy on it; the new daemon puts the zero-copy decoder back when it meets that mpv."""
    v4l2_decoder(monkeypatch, tmp_path)
    seed_local(cfg, cms, ["a.mp4"])
    mpv.props.update({"gpu-hwdec-interop": "drmprime-overlay", "hwdec": "v4l2m2m-copy,auto-safe",
                      "hwdec-current": "v4l2m2m-copy"})
    state = fresh_state(cfg)
    run_cycle(cfg, client, state)
    assert sets(mpv, "hwdec")[:1] == [daemon.MPV_HWDEC_OVERLAY]


# ---------------------------------------------------------- projection map ---

MAP_QUAD = [[0.1, 0.05], [0.92, 0.12], [0.85, 0.95], [0.05, 0.88]]


def glsl_shaders(mpv):
    return [c[2] for c in mpv.commands("set_property") if c[1] == "glsl-shaders"]


def test_the_console_warp_reaches_every_mpv_and_goes_with_a_reset(cfg, cms, mpv, client):
    """The manifest's "map": {"warp": ...} becomes one shader for each mpv instance; no "map" key (Reset on
    the console) is no shader at all. map_supported goes up with every sync while mpv answers."""
    from player.mapping import ProjectionMap
    seed_local(cfg, cms, ["a.mp4"])
    state = fresh_state(cfg)
    state.projection_map = ProjectionMap(cfg)
    run_cycle(cfg, client, state)
    assert glsl_shaders(mpv) == [[]] and cms.sync_calls[-1]["map_supported"] == "1"
    cms.manifest["map"] = {"warp": {"corners": MAP_QUAD, "masks": []}}
    run_cycle(cfg, client, state)
    run_cycle(cfg, client, state)
    [path] = glsl_shaders(mpv)[-1]
    assert len(glsl_shaders(mpv)) == 2 and path.endswith(".glsl")           # applied once, the cycle it came
    mpv.restart()
    run_cycle(cfg, client, state)
    assert glsl_shaders(mpv)[-1] == [path] and len(glsl_shaders(mpv)) == 3   # a new mpv gets it again
    cms.manifest.pop("map")
    run_cycle(cfg, client, state)
    assert glsl_shaders(mpv)[-1] == []
    mpv.props["gpu-hwdec-interop"] = "drmprime-overlay"                     # a Pi 0-3
    run_cycle(cfg, client, state)
    assert cms.sync_calls[-1]["map_supported"] == "0"
    mpv.alive = False
    run_cycle(cfg, client, state)
    assert "map_supported" not in cms.sync_calls[-1]                         # unknown: the console keeps "0"


def test_an_offline_start_puts_the_saved_warp_back_not_the_cached_manifest_one(cfg, cms, mpv, client):
    """manifest.json is only rewritten when the playlist changes, so its "map" can be old: warp.json counts."""
    from pathlib import Path
    from player.mapping import ProjectionMap, check, shader_text
    cms.manifest["map"] = {"warp": {"corners": [[0, 0], [1, 0], [1, 1], [0, 1]]}}
    seed_local(cfg, cms, ["a.mp4"])
    ProjectionMap(cfg).set({"corners": MAP_QUAD})                            # the last run's warp
    cms.unreachable = True
    state = fresh_state(cfg)
    state.projection_map = ProjectionMap(cfg)
    run_cycle(cfg, client, state)
    [[path]] = glsl_shaders(mpv)
    assert Path(path).read_text() == shader_text(check({"corners": MAP_QUAD}))
    assert names(mpv) == ["a.mp4"]
