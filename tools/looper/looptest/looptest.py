r"""Loop test kit: does a clip loop without a visible hitch?

Every frame of a test clip carries its own number as a row of black and white blocks. The harness
(main.js + page.html, run by an Electron binary) plays the clip N times in a 1280x720 window at the
top left of the screen; this script grabs the block row off the screen while it plays (60 times a
second where the machine can), reads the numbers back, and says from the time of every grab how
long each frame stayed up and whether the picture kept step with its frame numbers.

    python looptest.py selfcheck    the reader and analyser on made-up captures, and a clip round trip (no screen)
    python looptest.py clips        make the four test clips
    python looptest.py grabcheck    grab the idle screen for a minute and say what the grab delivers: do this first on a new machine
    python looptest.py run          every clip x loop and dual x both Electrons for 100 loops, and a table at the end
    python looptest.py run --clip clip_30_sound --method hitch --electron C:\path\electron.exe --loops 5    one run

hitch and lateswap are controls, both the dual method spoiled: hitch does everything at the loop point
150 ms late, lateswap only the swap. Both must FAIL: run them first on a new machine too.

What is judged. The second around every loop point (half a second either side) and, the same way,
every other second of the run (the baseline). A second is out of step when

  - a frame in it is HELD: its own captures prove it stayed up more than 33 ms longer than it
    should, and the best estimate from the captures either side of it says 42 ms or more. At a
    steady 60 captures a second that is exactly a run 3 or more captures over;
  - or the half second after its middle comes 42 ms or more later (time lost) or earlier (time
    jumped, frames left out) than the frame numbers say it should after the half second before;
  - or a frame number goes backwards.

Verdicts. PASS: no black or unreadable capture during playback, no loop point out of step, and the
grab fine enough at every loop point to be sure of seeing a frame up 100 ms too long. FAIL: a loop
point shows black, or is out of step or unreadable, or a capture elsewhere is black or unreadable.
BASELINE DIRTY: the run proves nothing, because the grab was too slow to be sure, or because loop
points are out of step but so is the rest of the run. When seconds away from the loop points are
out of step and the loop points can still be judged, the verdict says both: "FAIL, BASELINE DIRTY"
when the loop points stand out from the rest (seconds against seconds, a rank test at 1 chance in
100), "PASS, BASELINE DIRTY" when every loop point is clean and well seen. INVALID: it did not
play loops - 1 loop points, or the harness broke. Nothing else may use the screen or the CPUs
while a run plays, and nothing else on the desktop should be moving.

The block row is the top 120 rows of the 1920x1080 frame, sixteen 120 px blocks (80 px on screen):

    white black  b10 b9 b8 b7 b6 b5 b4 b3 b2 b1 b0  parity  black white

b10..b0 is the frame number, white for 1; parity is white when an odd number of the bits are. The
four markers make a black frame, a white frame and a frame that is not the clip unreadable as a
number. Below the row a white bar crosses the frame once per loop, so the loop point shows to the
eye as well, on a noisy grey ground that makes the stream cost what a real upload costs to decode.

Standard library only.
"""
import argparse
import bisect
import collections
import ctypes
import itertools
import json
import random
import statistics
import subprocess
import tempfile
import threading
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
WORK = Path(r"C:\looper-work\looptest")
ELECTRONS = [r"C:\looper-electron\v26.6.10\electron.exe", r"C:\looper-electron\v45.6.1\electron.exe"]
METHODS = ("loop", "dual", "hitch", "lateswap")

W, H = 1920, 1080            # the clip
SW, SH = 1280, 720           # the window it plays in
COLS, BITS = 16, 11          # blocks in the row, and how many of them are the frame number
BLOCK = W // COLS            # 120 px in the clip
CELL = SW // COLS            # 80 px on screen
BAND = BLOCK                 # the row is as tall as a block is wide
STRIP_Y, STRIP_H = 32, 16    # the grab: 16 screen rows through the middle of the 80 px row
GRAB_FPS = 60                # what ddagrab is asked for (--grab-fps)
OUTPUT = 0                   # which output of the graphics card ddagrab copies (--output): the display the window opens on
BLACK, UNREADABLE = -1, -2   # what a capture is when it is not a frame number
DARK, BRIGHT = 64, 160       # a block is black below DARK, white above BRIGHT, neither in between
QUIET = 20                   # percent of the CPUs busy above which a run waits before it starts

# The judging, in ms. STEP is one capture at the 60 a second the plan asks of the grab.
STEP = 1000 / 60
PROVEN = 2 * STEP - 1        # HELD: the frame's own captures span this much more than its time (33 ms, less 1 for the stamps),
LIKELY = 2.5 * STEP          # and the best estimate of its time on screen is this much over. Also how far a second may be out of step.
SURE = 100                   # PASS: at every loop point the grab must be sure of seeing a frame up this much too long
NEAR = 0.5                   # seconds either side of a loop point that are the loop point
ODDS = 2.33                  # how far the loop points must stand out from a dirty baseline to be blamed: 1 chance in 100 (a normal deviate)


def blocks(n):
    """The sixteen blocks of frame n, 1 for white."""
    bits = [(n >> (BITS - 1 - i)) & 1 for i in range(BITS)]
    return [1, 0] + bits + [sum(bits) & 1, 0, 1]


def read_strip(buf, frames):
    """The frame number in one 1280x16 grey grab of the row, or BLACK, or UNREADABLE.

    Each block is the mean of its middle 40 columns, so the blur of scaling at its edges and a
    grab torn part way down the strip (a mix of two frames, so some block comes out grey) can not
    pass for a number."""
    means = []
    for c in range(COLS):
        x = c * CELL + CELL // 4
        means.append(sum(sum(buf[r * SW + x:r * SW + x + CELL // 2]) for r in range(STRIP_H)) / (STRIP_H * CELL // 2))
    if max(means) < DARK:
        return BLACK
    if any(DARK <= m <= BRIGHT for m in means):
        return UNREADABLE
    seen = [int(m > BRIGHT) for m in means]
    n = int("".join(map(str, seen[2:2 + BITS])), 2)
    return n if seen == blocks(n) and n < frames else UNREADABLE


# ---- clips ---------------------------------------------------------------------------------

LO, HI, GREY, BAR = 16, 235, 110, 60   # video-range luma of black, white and the ground; the bar's width
DRIFT = 60                             # rows a second the ground moves up
GRAIN = {30: 8, 60: 10}                # strength of the noise ffmpeg lays over every frame: what brings libx264's
                                       # defaults to an upload's bitrate (11.5 Mbit/s at 30 fps, 13.8 at 60)
# h264_nvenc when ffmpeg can actually open it (a machine with an NVIDIA card), else libx264. Each
# at its own defaults, B-frames and all, because real uploads look like that; NVENC's default
# bitrate is far below an upload's, so it is given one between the two libx264 arrives at by
# itself. NVENC has never run: to play the very streams proved here, copy the clips folder.
ENCODERS = (["h264_nvenc", "-b:v", "12M"], ["libx264"])


def ground(seconds, rng):
    """The ground the bar crosses: random 8x10 px cells, one drift period tall and repeated, so a
    piece of it as tall as the frame can start on any row of the period."""
    period = b"".join(b"".join(bytes([rng.randrange(GREY - 50, GREY + 51)]) * 8 for _ in range(W // 8)) * 10
                      for _ in range(DRIFT * seconds // 10))
    return period * ((H - BAND) // (DRIFT * seconds) + 2)


def draw(n, fps, frames, ground):
    """Frame n as yuv420p bytes: the block row, and under it the bar on the drifting ground.

    Both movements come round exactly at the loop: the bar starts at n/frames of the width and
    wraps past the right edge, and the ground has drifted one whole period. So frame 0 follows
    the last frame as smoothly as any frame follows the one before, and a hitch shows to the eye."""
    row = b"".join(bytes([HI if on else LO]) * BLOCK for on in blocks(n))
    rows = H - BAND
    top = n * DRIFT // fps * W
    body = bytearray(ground[top:top + rows * W])
    x0 = n * W / frames
    for p in range(int(x0), int(x0) + BAR + 1):   # edges antialiased: the step per frame is not whole pixels
        cover = min(p + 1, x0 + BAR) - max(p, x0)
        body[p % W::W] = bytes([round(GREY + (HI - GREY) * cover)]) * rows
    return row * BAND + bytes(body) + b"\x80" * (W * H // 2)


_encoder = None


def encoder():
    global _encoder
    if _encoder is None:
        test = ["ffmpeg", "-v", "quiet", "-f", "lavfi", "-i", f"color=black:s={W}x{H}:r=30", "-frames:v", "5"]
        _encoder = next(e for e in ENCODERS if e[0] == "libx264" or subprocess.run(test + ["-c:v", *e, "-f", "null", "-"]).returncode == 0)
    return _encoder


def make_clip(path, fps, sound, seconds=10):
    """Write one test clip and prove it: decoded again, it must read 0, 1, 2, ... N-1."""
    frames = fps * seconds
    cmd = ["ffmpeg", "-y", "-v", "error", "-f", "rawvideo", "-pix_fmt", "yuv420p", "-s", f"{W}x{H}", "-r", str(fps), "-i", "-"]
    if sound:
        # 440 Hz runs a whole number of cycles in a whole number of seconds, so a seamless loop
        # sounds like one unbroken tone and any gap or overlap clicks.
        cmd += ["-f", "lavfi", "-i", f"sine=frequency=440:sample_rate=48000:duration={seconds}", "-c:a", "aac", "-ac", "2"]
    # The grain changes every frame, like a camera's: without it almost nothing is left to decode
    # after the first frame, and a clip that costs nothing to decode loops more easily than a real one.
    cmd += ["-vf", f"noise=alls={GRAIN[fps]}:allf=t", "-c:v", *encoder(), "-pix_fmt", "yuv420p", "-color_range", "tv",
            "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-movflags", "+faststart", str(path)]
    tile = ground(seconds, random.Random(0))
    ff = subprocess.Popen(cmd, stdin=subprocess.PIPE)
    for n in range(frames):
        ff.stdin.write(draw(n, fps, frames, tile))
    ff.stdin.close()
    if ff.wait():
        raise SystemExit(f"ffmpeg could not write {path}")
    roundtrip(path)


def probe(path):
    """(fps, frames) of a clip."""
    out = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=r_frame_rate,nb_frames",
                          "-of", "default=nw=1:nk=1", str(path)], capture_output=True, text=True, check=True).stdout.split()
    num, den = out[0].split("/")
    return round(int(num) / int(den)), int(out[1])


def roundtrip(path):
    """Decode a clip, scale it as the window does, and read the row with the screen reader."""
    fps, frames = probe(path)
    raw = subprocess.run(["ffmpeg", "-v", "error", "-i", str(path), "-vf", f"scale={SW}:{SH},crop={SW}:{STRIP_H}:0:{STRIP_Y},format=gray",
                          "-f", "rawvideo", "-"], capture_output=True, check=True).stdout
    size = SW * STRIP_H
    got = [read_strip(raw[i:i + size], frames) for i in range(0, len(raw), size)]
    if got != list(range(frames)):
        bad = next((i for i, g in enumerate(got) if g != i), len(got))
        raise SystemExit(f"{path}: round trip failed at frame {bad}: read {got[bad:bad + 5]} ({len(got)} frames decoded, {frames} expected)")
    return fps, frames


def clip_paths(folder):
    return [folder / f"clip_{fps}{'_sound' if sound else ''}.mp4" for fps in (30, 60) for sound in (False, True)]


def make_clips(folder, seconds=10):
    folder.mkdir(parents=True, exist_ok=True)
    for path in clip_paths(folder):
        fps, sound = int(path.stem.split("_")[1]), path.stem.endswith("sound")
        make_clip(path, fps, sound, seconds)
        print(f"{path}  {fps} fps, {fps * seconds} frames, {'sound' if sound else 'silent'}, {encoder()[0]}, "
              f"{path.stat().st_size * 8 / seconds / 1e6:.1f} Mbit/s, round trip ok")


# ---- analysis ------------------------------------------------------------------------------

def name(v):
    return {BLACK: "BLACK", UNREADABLE: "UNREADABLE"}.get(v, v)


def unseen(at, due):
    """For each capture, the most (ms) a frame first caught by it could have stayed up too long
    without being HELD: its captures span less than due + PROVEN, and it can have come up any
    time after the capture before the first of them and gone any time before the one after the
    last. 50 at a steady 60 captures a second; what a slower or uneven grab could have missed."""
    out, j, last = [], 0, len(at) - 1
    for i in range(len(at)):
        j = max(i, j)
        while j < last and (at[j + 1] - at[i]) * 1000 < due + PROVEN:
            j += 1
        out.append((at[min(j + 1, last)] - at[max(i - 1, 0)]) * 1000 - due)
    return out


def stands_out(loop, rest):
    """Like with like: are the seconds at the loop points further out of step than the seconds
    elsewhere by more than luck allows? A one-sided rank-sum test on how far out of step each
    second is, so neither one freak stall elsewhere nor a machine that stalls all the time can
    pass for the loop, and a hitch at a few loop points still shows."""
    n, m = len(loop), len(rest)
    if not n or not m:
        return False
    u = sum((x > y) + (x == y) / 2 for x in loop for y in rest)
    ties = sum(c ** 3 - c for c in collections.Counter(loop + rest).values())
    var = n * m / 12 * (n + m + 1 - ties / ((n + m) * (n + m - 1)))
    return var > 0 and (u - n * m / 2 - 0.5) / var ** 0.5 >= ODDS


def analyse(caps, fps, frames, loops):
    """The verdict and the loop point measurements from the captures: (seconds, value) pairs, the
    value a frame number, BLACK or UNREADABLE.

    Captures collapse into runs of the same value, and everything is worked out from the times
    of the captures, not from a count of them, so it holds however the grab was paced. A frame
    came up between the capture before its run and the first of its run (taken as half way), and
    went between its last capture and the next. What its own captures span is proven; a grab that
    drops captures can not make a frame look HELD, it can only fail to see one, and how long a
    hold it could have missed is worked out too (see unseen)."""
    due = 1000 / fps
    shown = [i for i, c in enumerate(caps) if c[1] >= 0]
    if len(shown) < 3:
        return {"verdict": "INVALID", "reason": "no playback was seen: fewer than three captures show a frame number", "captures": len(caps)}
    caps = caps[shown[0]:shown[-1] + 1]   # playback: from the first capture showing a frame to the last
    at = [c[0] for c in caps]
    between = [(b - a) * 1000 for a, b in zip(at, at[1:])]
    blind = unseen(at, due)

    runs, pos = [], None
    for i, (_, v) in enumerate(caps):
        if runs and runs[-1]["v"] == v:
            runs[-1]["b"] = i
        else:
            runs.append({"v": v, "a": i, "b": i})
    for k, r in enumerate(runs):
        a, b = r["a"], r["b"]
        before = at[a] - at[a - 1] if a else 0
        after = at[b + 1] - at[b] if b + 1 < len(at) else 0
        r.update(k=k, n=b - a + 1, start=at[a] - before / 2, proven=(at[b] - at[a]) * 1000 - due,
                 ms=(at[b] - at[a] + (before + after) / 2) * 1000, held=False, back=False)
        if r["v"] >= 0:
            # Where the frame is in the whole run: its number, carried on past every loop point.
            # The nearest such place to the frame before, so a fall of more than half the clip
            # is the next play-through and a small one is the picture going backwards.
            was = pos
            pos = r["v"] if pos is None else pos + (r["v"] - pos + frames // 2) % frames - frames // 2
            r.update(pos=pos, off=r["start"] * 1000 - pos * due, back=was is not None and pos < was)
    valid = [r for r in runs if r["v"] >= 0]
    if len(valid) < 3:
        return {"verdict": "INVALID", "reason": "no playback was seen: the frame number never changed", "captures": len(caps)}
    # The first run (the clip sitting on its first frame before it starts) and the last (its
    # last frame until the window closes) are not playback.
    playing = valid[1:-1]
    for r in playing:
        r["held"] = r["proven"] >= PROVEN and r["ms"] - due >= LIKELY
    starts = [r["start"] for r in playing]
    top, turns = valid[0]["pos"] // frames, []
    for i, r in enumerate(valid):
        r["i"] = i
        if r["pos"] // frames > top:   # the first frame seen of a new play-through: a loop point
            top = r["pos"] // frames
            turns.append(r)

    def window(c, half=NEAR):
        """What was seen in the `half` seconds either side of time c."""
        lo, mid, hi = (bisect.bisect_left(starts, x) for x in (c - half, c, c + half))
        i, j = bisect.bisect_left(at, c - half), bisect.bisect_left(at, c + half)
        w = {"t": round(c - at[0], 2), "lo": lo, "hi": hi,
             "held": [[r["v"], r["n"], round(r["ms"] - due, 1)] for r in playing[lo:hi] if r["held"]],
             "back": sum(r["back"] for r in playing[lo:hi]),
             "black": sum(v == BLACK for _, v in caps[i:j]), "unreadable": sum(v == UNREADABLE for _, v in caps[i:j]),
             "unseen_ms": round(max(blind[i:j], default=0), 1), "grab_gap_ms": round(max(between[max(i - 1, 0):j], default=0), 1)}
        # Time across the middle against the frame numbers: how far the frames of the second
        # half came up from where their numbers put them, less the same for the first half.
        # The middle one of each, so a few frames late or early on a side do not move it.
        sides = [[r["off"] for r in playing[x:y]] for x, y in ((lo, mid), (mid, hi))]
        w["shift_ms"] = round(statistics.median(sides[1]) - statistics.median(sides[0]), 1) if min(map(len, sides)) >= 3 else None
        shift = abs(w["shift_ms"] or 0)
        w["out_ms"] = max([h[2] for h in w["held"]] + [shift if shift >= LIKELY else 0])
        return w

    def wrong(w):
        return bool(w["out_ms"] or w["back"] or w["black"] or w["unreadable"])

    def score(w):   # how far out of step, for setting one second against another
        return w["out_ms"] or LIKELY * wrong(w)

    def tell(ws):
        held = [h[2] for w in ws for h in w["held"]]
        shifts = [w["shift_ms"] for w in ws if abs(w["shift_ms"] or 0) >= LIKELY]
        parts = [f"{len(held)} frames HELD (worst {max(held):+.0f} ms)"] if held else []
        parts += [f"time lost (+) or jumped (-) at {len(shifts)} (worst {max(shifts, key=abs):+.0f} ms)"] if shifts else []
        return ", ".join(parts + [f"{n} {what}" for what, n in (("frames out of order", sum(w["back"] for w in ws)),
                                                               ("BLACK captures", sum(w["black"] for w in ws)),
                                                               ("UNREADABLE captures", sum(w["unreadable"] for w in ws))) if n])

    points = [window(r["start"]) for r in turns]
    # The baseline: the stretches between loop points, cut into seconds like the loop points'
    # own. The first half second of the first play-through is the clip getting going: neither.
    edges = [playing[0]["start"] + NEAR] + [x for r in turns for x in (r["start"] - NEAR, r["start"] + NEAR)] + [valid[-1]["start"]]
    rest = []
    for a, b in zip(edges[::2], edges[1::2]):
        n = int((b - a) / (2 * NEAR) + 0.5)
        rest += [window(a + (b - a) * (2 * i + 1) / (2 * n), (b - a) / (2 * n)) for i in range(n)]

    for w, b in zip(points, turns):
        # The loop point is between run a, the last frame shown before it, and run b.
        a = valid[b["i"] - 1]
        seen = playing[w["lo"]:w["hi"]]
        got = {r["pos"] for r in seen} | {a["pos"], b["pos"]}
        # The gap: from the end of the last frame before the loop point that kept a normal
        # length to the start of the first one after it that did. Excess is the gap less the
        # time the frames between those two should have taken.
        p = next((r for r in reversed(seen) if r["k"] <= a["k"] and abs(r["ms"] - due) <= STEP), a)
        q = next((r for r in seen if r["k"] >= b["k"] and abs(r["ms"] - due) <= STEP), b)
        gap = (q["start"] - runs[p["k"] + 1]["start"]) * 1000
        w.update(last_frame=a["v"], last_run=a["n"], last_ms=round(a["ms"], 1), first_frame=b["v"], first_run=b["n"], first_ms=round(b["ms"], 1),
                 skipped_end=list(range(a["v"] + 1, frames)), skipped_start=list(range(b["v"])),
                 missing=[x % frames for x in range(min(got), max(got)) if x not in got],
                 gap_ms=round(gap, 1), excess_ms=round(gap - (q["pos"] - p["pos"] - 1) * due, 1),
                 # What showed, in how many captures, ms from the first of them to the last (proven), ms on screen (estimated).
                 runs=[[name(r["v"]), r["n"], round(r["proven"] + due, 1), round(r["ms"], 1)] for r in runs[max(a["k"] - 7, 0):b["k"] + 8]])

    base = [r for w in rest for r in playing[w["lo"]:w["hi"]]]
    held = [r for r in base if r["held"]]
    counts = collections.Counter(r["n"] for r in base)
    at_loop = [w for w in points if wrong(w)]
    dirty = [w for w in rest if w["out_ms"] or w["back"]]   # the machine out of step by itself
    slow = [w["unseen_ms"] for w in points if w["unseen_ms"] > SURE]
    baseline = {
        "frames": len(base), "held": len(held), "worst_over_ms": round(max((r["ms"] - due for r in held), default=0), 1),
        # When (seconds into playback), which frame, how many ms too long: a cause that comes round shows as a pattern.
        "held_at": [[round(r["start"] - at[0], 2), r["v"], round(r["ms"] - due, 1)] for r in held],
        # Frames HELD in half the play-throughs or more: that is the clip or the player at that frame, not chance.
        "recurring": sorted(v for v, n in collections.Counter(r["v"] for r in held).items() if n >= max(2, loops / 2)),
        "out_of_order": sum(w["back"] for w in rest), "seconds": len(rest), "out_of_step": len(dirty),
        "worst_out_ms": max((w["out_ms"] for w in rest), default=0),
        "shifts_ms": [[w["t"], w["shift_ms"]] for w in rest if abs(w["shift_ms"] or 0) >= LIKELY],
        "captures_per_frame": {str(n): counts[n] for n in sorted(counts)},
    }
    gaps = collections.Counter(round(g) for g in between)
    for w in points + rest:
        del w["lo"], w["hi"]
    result = {
        "captures": len(caps), "grabs_per_s": round(len(between) / (at[-1] - at[0]), 1),
        "worst_grab_gap_ms": round(max(between), 1), "grab_gaps_ms": {str(g): gaps[g] for g in sorted(gaps)},
        "held_proven_ms": round(PROVEN, 1), "held_likely_ms": round(LIKELY, 1), "sure_ms": SURE,
        "loop_points": len(points), "loops": loops,
        "black": sum(v == BLACK for _, v in caps), "unreadable": sum(v == UNREADABLE for _, v in caps),
        "held_at_loop": sum(len(w["held"]) for w in points),
        "worst_held_ms": max((h[2] for w in points for h in w["held"]), default=0),
        "worst_shift_ms": max((w["shift_ms"] or 0 for w in points), key=abs, default=0),
        "out_of_order_at_loop": sum(w["back"] for w in points),
        "worst_excess_ms": max((w["excess_ms"] for w in points), key=abs, default=0),
        "most_skipped": max((len(w["skipped_end"]) + len(w["skipped_start"]) for w in points), default=0),
        "most_missing": max((len(w["missing"]) for w in points), default=0),
        "unseen_ms": max((w["unseen_ms"] for w in points), default=0),
        "baseline": baseline, "points": points,
    }
    elsewhere = (f"elsewhere {len(dirty)} of {len(rest)} seconds: {tell(dirty)}"
                 + f", frames {baseline['recurring']} in half the play-throughs or more" * bool(baseline["recurring"]))
    if len(points) != loops - 1:
        result.update(verdict="INVALID", reason=f"{len(points)} loop points seen, {loops - 1} expected")
    elif any(w["black"] for w in points):
        # No busy machine turns the screen black: that is the loop, whatever the baseline.
        result.update(verdict="FAIL" + ", BASELINE DIRTY" * bool(dirty), reason=f"{sum(w['black'] for w in points)} BLACK captures at a loop point")
    elif at_loop:
        here = f"at {len(at_loop)} of {len(points)} loop points: {tell(at_loop)}"
        if not dirty:
            result.update(verdict="FAIL", reason=here)
        elif stands_out([score(w) for w in points], [score(w) for w in rest]):
            result.update(verdict="FAIL, BASELINE DIRTY", reason=f"{here}; {elsewhere}; the loop points stand out from that")
        else:
            # The machine goes out of step by itself as much, so this proves nothing about the loop.
            result.update(verdict="BASELINE DIRTY", reason=f"{here}; but {elsewhere}, and the loop points do not stand out from that")
    elif result["black"] or result["unreadable"]:
        why = f"{result['black']} BLACK and {result['unreadable']} UNREADABLE captures away from the loop points"
        result.update(verdict="BASELINE DIRTY" if dirty else "FAIL", reason=why + f"; {elsewhere}" * bool(dirty))
    elif slow:
        # Nothing wrong was seen, but not everything was seen.
        result.update(verdict="BASELINE DIRTY", reason=f"nothing wrong seen at the loop points, but the grab was too slow at {len(slow)} of {len(points)} "
                      f"of them to be sure: a frame up to {max(slow):.0f} ms too long could have gone unseen (a PASS needs under {SURE})")
    elif dirty:
        result.update(verdict="PASS, BASELINE DIRTY", reason=f"the loop points are clean and well seen; {elsewhere}")
    else:
        result.update(verdict="PASS", reason="")
    return result


def spread(values):
    """'-4..+152' for the smallest and largest of some numbers."""
    return f"{min(values):+.0f}..{max(values):+.0f}" if values else "none"


def page_told(points):
    """What the page's own frame log says of the loop points, as the summary line and the table print it."""
    cut = [p["swap"]["cutMs"] for p in points if p.get("swap")]
    return {"excess": spread([p["excessMs"] for p in points]), "last": spread([p["lastMs"] for p in points]),
            "near": f"{max(p['nearMs'] for p in points):+.0f}", "cut": f"{max(cut):.0f}" if cut else ""}


def summary(r):
    """One line for one run."""
    line = f"{r['verdict']:<20} {r.get('method', ''):<8} {r.get('clip', ''):<13} Electron {r.get('electron', '?'):<8}"
    if "points" in r:
        b = r["baseline"]
        line += (f" loop points {r['loop_points']}/{r['loops'] - 1}: held {r['held_at_loop']} (worst {r['worst_held_ms']:+.0f} ms),"
                 f" shift {spread([p['shift_ms'] for p in r['points'] if p['shift_ms'] is not None])} ms, black {r['black']},"
                 f" unreadable {r['unreadable']}, most missing {r['most_missing']}; elsewhere held {b['held']} of {b['frames']}"
                 f" (worst {b['worst_over_ms']:+.0f} ms), {b['out_of_step']} of {b['seconds']} seconds out of step;"
                 f" {r.get('grabber', 'grab')} {r['grabs_per_s']}/s, could miss a hold under {r['unseen_ms']:.0f} ms")
    if r.get("page", {}).get("points"):
        p = page_told(r["page"]["points"])
        line += (f"; page: excess {p['excess']} ms, last frame {p['last']} ms over, worst step nearby {p['near']} ms"
                 + f", sound cut up to {p['cut']} ms" * bool(p["cut"]))
    if r.get("cpu_before", 0) >= QUIET:
        line += f"; CPUs {r['cpu_before']:.0f}% busy before the run"
    return line + (f"  [{r['reason']}]" if r.get("reason") else "")


# ---- one run -------------------------------------------------------------------------------

def cpu_times():
    """(idle, total) processor time so far, all CPUs (GetSystemTimes; its kernel time includes idle)."""
    idle, kernel, user = ctypes.c_ulonglong(), ctypes.c_ulonglong(), ctypes.c_ulonglong()
    ctypes.windll.kernel32.GetSystemTimes(ctypes.byref(idle), ctypes.byref(kernel), ctypes.byref(user))
    return idle.value, kernel.value + user.value


def busy(since):
    """Percent of all CPUs busy since an earlier cpu_times()."""
    idle, total = cpu_times()
    return round(100 * (1 - (idle - since[0]) / max(1, total - since[1])), 1)


_grabber = None


def grabber():
    """('ddagrab' or 'gdigrab', ffmpeg input arguments) for the strip of the row at the top left of the screen.

    ddagrab needs a graphics card; a machine without one falls back to gdigrab. gdigrab is asked
    for more frames than it can give, because under the desktop compositor each grab waits for a
    composed frame anyway: it then grabs as often as the compositor lets it, which is 60 a second
    on an idle desktop and can be far fewer while a video plays on a machine with no graphics card."""
    global _grabber
    if _grabber is None:
        dda = (f"ddagrab=output_idx={OUTPUT}:framerate={GRAB_FPS}:draw_mouse=0:video_size={SW}x{STRIP_H}:offset_x=0:offset_y={STRIP_Y},"
               "hwdownload,format=bgra")
        if subprocess.run(["ffmpeg", "-v", "quiet", "-f", "lavfi", "-i", dda, "-frames:v", "1", "-f", "null", "-"]).returncode == 0:
            _grabber = ("ddagrab", ["-f", "lavfi", "-i", dda])
        else:
            print(f"ddagrab will not open output {OUTPUT} here: grabbing with gdigrab", flush=True)
            _grabber = ("gdigrab", ["-f", "gdigrab", "-framerate", "240", "-draw_mouse", "0", "-offset_x", "0", "-offset_y", str(STRIP_Y),
                                    "-video_size", f"{SW}x{STRIP_H}", "-i", "desktop"])
    return _grabber


def start_grab(also=()):
    """Start grabbing the strip. Returns the grabber's name and the ffmpeg whose stdout gives one
    1280x16 grey frame per grab, each as it is made (no frames added or dropped to even them
    out), so the time one arrives is the time it was taken. `also` is a second output for ffmpeg.

    The grab and this script go ahead of the player for the little CPU they need: a grab that
    has to wait its turn is stamped late, and late stamps make frames look held."""
    kind, source = grabber()
    kernel = ctypes.windll.kernel32
    kernel.GetCurrentProcess.restype = ctypes.c_void_p
    kernel.SetPriorityClass(ctypes.c_void_p(kernel.GetCurrentProcess()), subprocess.HIGH_PRIORITY_CLASS)
    cmd = ["ffmpeg", "-v", "error", *source, "-fps_mode", "passthrough", *also, "-vf", "format=gray", "-f", "rawvideo", "-flush_packets", "1", "-"]
    return kind, subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, creationflags=subprocess.HIGH_PRIORITY_CLASS)


def stop_grab(grab):
    try:
        grab.communicate(b"q", timeout=5)   # q lets ffmpeg close a recording properly
    except (OSError, ValueError, subprocess.TimeoutExpired):
        pass
    if grab.poll() is None:
        grab.kill()


def grabcheck(seconds):
    """Grab the strip of the screen as it stands for `seconds` and say what the grab delivers:
    how often, how evenly, and so how long a hold it could miss. The gap between two grabs is
    what the verdicts stand on, and ffmpeg's pacing is not the same on every machine."""
    kind, grab = start_grab()
    size, at = SW * STRIP_H, []
    try:
        while not at or at[-1] - at[0] < seconds:
            buf = grab.stdout.read(size)
            if len(buf) < size:
                break
            at.append(time.perf_counter())
            read_strip(buf, 0)   # the work a run does on every grab
    finally:
        stop_grab(grab)
    if len(at) < 3:
        raise SystemExit(f"{kind} gave {len(at)} captures")
    gaps = collections.Counter(round((b - a) * 1000) for a, b in zip(at, at[1:]))
    print(f"{kind}: {len(at)} captures in {at[-1] - at[0]:.1f} s, {(len(at) - 1) / (at[-1] - at[0]):.1f} a second")
    print("ms between two captures (ms: how often): " + ", ".join(f"{g}: {gaps[g]}" for g in sorted(gaps)))
    for fps in (30, 60):
        worst = collections.defaultdict(float)   # per second of the grab, the longest hold it could have missed
        for t, ms in zip(at, unseen(at, 1000 / fps)):
            second = min(int(t - at[0]), seconds - 1)   # the capture that ends the grab belongs to its last second
            worst[second] = max(worst[second], ms)
        print(f"{fps} fps clip: a frame up to {max(worst.values()):.0f} ms too long could go unseen; "
              f"sure of seeing one {SURE} ms too long, as a PASS needs, in {sum(v <= SURE for v in worst.values())} of {len(worst)} seconds")
    print("(a steady 60 a second could miss one up to 50 ms too long. This is the screen as it stood: while a clip plays the grab can be slower,"
          " and every run's summary line says what it could have missed.)")


def electron_version(exe):
    v = Path(exe).with_name("version")
    return v.read_text().strip() if v.exists() else Path(exe).parent.name


def run(clip, method, electron, loops, out, keep=False, harness_args=()):
    """Play `clip` `loops` times by `method` in `electron`, grab the row while it plays, analyse.
    Writes <out>/<clip>_<method>_e<version>.json and returns the result."""
    clip, out = Path(clip), Path(out)
    out.mkdir(parents=True, exist_ok=True)
    fps, frames = probe(clip)
    stem = str(out / f"{clip.stem}_{method}_e{electron_version(electron)}")
    page_json = Path(stem + ".page.json")
    page_json.unlink(missing_ok=True)
    result = {"clip": clip.stem, "method": method, "electron": electron_version(electron), "fps": fps, "frames": frames}

    # Nothing else should be working the CPU: wait up to a minute for it to settle, and note
    # what it was when the run started.
    for _ in range(30):
        before = cpu_times()
        time.sleep(2)
        result["cpu_before"] = busy(before)
        if result["cpu_before"] < QUIET:
            break

    # With --keep, also a small lossless recording of the strip, to look at what was grabbed, and
    # the captures themselves, so a run can be judged again without playing it again.
    result["grabber"], grab = start_grab(["-c:v", "libx264", "-preset", "ultrafast", "-qp", "0", "-y", stem + ".strip.mkv",
                                          "-fps_mode", "passthrough"] if keep else ())
    harness_cmd = [str(electron), str(HERE / "main.js"), f"--clip={clip}", f"--method={method}", f"--loops={loops}",
                   f"--fps={fps}", f"--frames={frames}", f"--out={page_json}", *harness_args]
    harness, caps, size, tail = None, [], SW * STRIP_H, None
    log = open(stem + ".harness.log", "w")

    def kill():
        if harness and harness.poll() is None:   # Electron is several processes: take the tree
            subprocess.run(["taskkill", "/PID", str(harness.pid), "/T", "/F"], capture_output=True)
        if grab.poll() is None:
            grab.kill()

    # A hung Electron or ffmpeg must not hang an unattended matrix: past the limit both are killed,
    # which ends the read below.
    limit = loops * frames / fps + 60
    watchdog = threading.Timer(limit, kill)
    watchdog.start()
    during = cpu_times()
    try:
        while tail is None or len(caps) < tail:
            buf = grab.stdout.read(size)
            if len(buf) < size:
                break
            caps.append((time.perf_counter(), read_strip(buf, frames)))
            if harness is None:   # the first grab is in: the screen is being watched, so play
                harness = subprocess.Popen(harness_cmd, stdout=log, stderr=subprocess.STDOUT)
            elif tail is None and harness.poll() is not None:
                tail = len(caps) + 10   # the window is gone: a few more grabs, then stop
    finally:
        timed_out = not watchdog.is_alive()
        watchdog.cancel()
        result["cpu_during"] = busy(during)
        stop_grab(grab)
        kill()
        log.close()

    if keep:
        Path(stem + ".caps.json").write_text(json.dumps(caps))
    result.update(analyse(caps, fps, frames, loops))
    if page_json.exists():
        result["page"] = json.loads(page_json.read_text())
        result["electron"] = result["page"].get("electron", result["electron"])
    if timed_out or not page_json.exists() or result.get("page", {}).get("error"):
        result.update(verdict="INVALID", reason="timed out after %d s" % limit if timed_out else
                      "the harness gave no result (see %s)" % Path(stem + ".harness.log").name if not page_json.exists() else
                      "page error: %s" % result["page"]["error"])
    Path(stem + ".json").write_text(json.dumps(result, indent=1))
    print(summary(result), flush=True)
    return result


def run_all(clips, methods, electrons, loops, out, keep=False, harness_args=()):
    """Every clip x method x Electron, one after the other (they share the screen), and a table."""
    results = []
    for electron in electrons:
        for method in methods:
            for clip in clips:
                try:
                    results.append(run(clip, method, electron, loops, out, keep, harness_args))
                except Exception as e:   # one broken run must not stop an unattended matrix
                    results.append({"clip": Path(clip).stem, "method": method, "electron": electron_version(electron),
                                    "verdict": "INVALID", "reason": f"{type(e).__name__}: {e}"})
                    print(summary(results[-1]), flush=True)
    heads = ("clip", "method", "Electron", "verdict", "loop points", "held at loop (worst ms)", "shift ms", "black", "unreadable", "most missing",
             "held elsewhere (worst ms)", "seconds out of step elsewhere", "grabs/s", "could miss a hold under ms", "page excess ms",
             "page last frame ms over", "page worst step nearby ms", "page sound cut ms", "reason")
    rows = ["| " + " | ".join(heads) + " |", "|---" * len(heads) + "|"]
    for r in results:
        b, page = r.get("baseline"), r.get("page", {}).get("points")
        told = page_told(page) if page else {}
        rows.append("| " + " | ".join(str(x) for x in (r["clip"], r["method"], r["electron"], r["verdict"]) + ((
            f"{r['loop_points']}/{loops - 1}", f"{r['held_at_loop']} ({r['worst_held_ms']:+.0f})",
            spread([p["shift_ms"] for p in r["points"] if p["shift_ms"] is not None]), r["black"], r["unreadable"], r["most_missing"],
            f"{b['held']} of {b['frames']} ({b['worst_over_ms']:+.0f})", f"{b['out_of_step']} of {b['seconds']}",
            f"{r.get('grabber', '')} {r['grabs_per_s']}", f"{r['unseen_ms']:.0f}") if b else ("",) * 10) + (
            told.get("excess", ""), told.get("last", ""), told.get("near", ""), told.get("cut", ""), r.get("reason", ""))) + " |")
    table = "\n".join(rows)
    (Path(out) / time.strftime("matrix-%Y%m%d-%H%M%S.md")).write_text(f"# Loop test, {loops} loops, {time.strftime('%Y-%m-%d %H:%M')}\n\n{table}\n")
    print("\n" + table)


# ---- self-check ----------------------------------------------------------------------------

def selfcheck(clips_folder):
    """The reader and the analyser on made-up captures, then the clip round trip. No screen."""
    def strip(pattern):
        return b"".join(bytes([255 * on]) * CELL for on in pattern) * STRIP_H

    assert read_strip(strip(blocks(0)), 300) == 0
    assert read_strip(strip(blocks(299)), 300) == 299
    assert read_strip(strip(blocks(1234)), 2048) == 1234
    assert read_strip(strip(blocks(300)), 300) == UNREADABLE          # a number the clip does not have
    assert read_strip(bytes(SW * STRIP_H), 300) == BLACK
    assert read_strip(b"\xff" * (SW * STRIP_H), 300) == UNREADABLE    # a white frame fails the black markers
    assert read_strip(b"\x80" * (SW * STRIP_H), 300) == UNREADABLE
    flipped = blocks(77)
    flipped[5] ^= 1
    assert read_strip(strip(flipped), 300) == UNREADABLE              # one wrong block fails the parity
    torn = strip(blocks(7))[:SW * 8] + strip(blocks(8))[:SW * 8]      # half the rows from each of two frames
    assert read_strip(torn, 300) == UNREADABLE

    def steady(rate=60, phase=0.5):
        return ((i + phase) / rate for i in itertools.count())

    def ticks(phase=0.2):
        """ffmpeg's 60 a second as Windows paces it: each grab on the first 1/64 s timer tick at
        or after its time, so they come 15.6 ms apart and four times a second 31 ms."""
        return ((-(-i * 64 // 60) + phase) / 64 for i in itertools.count())

    def play(fps, frames, change=lambda loop, n: None, loops=3, at=None):
        """Made-up captures of a made-up screen, at the times `at` gives (a steady 60 a second
        unless given). `change(loop, frame)` gives the seconds one frame stays up instead of
        1/fps (0: never shown), or a list of (what shows, seconds), or None."""
        shows = [(BLACK, 20 / 60), (0, 9 / 60)]                 # the window opens black, then sits on frame 0
        for loop in range(loops):
            for n in range(frames):
                c = change(loop, n)
                shows += [(n, 1 / fps)] if c is None else c if isinstance(c, list) else [(n, c)]
        shows += [(frames - 1, 12 / 60), (UNREADABLE, 0.5)]     # the last frame stays up, then the desktop shows
        caps, k, end = [], 0, shows[0][1]
        for t in at or steady():
            while end <= t and k + 1 < len(shows):
                k += 1
                end += shows[k][1]
            if end <= t:
                return caps
            caps.append((t, shows[k][0]))

    def only(where, seconds):
        return lambda loop, n: seconds if (loop, n) in where else None

    def verdict(*a, **k):
        fps, frames = a[:2]
        return analyse(play(*a, **k), fps, frames, k.get("loops", 3))["verdict"]

    f = 1 / 30
    clean = analyse(play(30, 300), 30, 300, 3)
    assert clean["verdict"] == "PASS" and clean["loop_points"] == 2 and clean["baseline"]["held"] == 0, clean
    assert clean["points"][0]["gap_ms"] == 0 and clean["points"][0]["missing"] == [] and clean["grabs_per_s"] == 60, clean
    assert clean["unseen_ms"] == 50 and clean["points"][0]["shift_ms"] == 0 and clean["baseline"]["seconds"] == 27, clean
    hold = analyse(play(30, 300, only({(0, 299)}, 8 / 60)), 30, 300, 3)                # six captures too long
    assert hold["verdict"] == "FAIL" and hold["points"][0]["held"] == [[299, 8, 100.0]] and hold["points"][0]["excess_ms"] == 100, hold
    assert hold["points"][0]["shift_ms"] == 100 and hold["points"][1]["held"] == [], hold
    black = analyse(play(30, 300, only({(1, 299)}, [(299, f), (BLACK, 1 / 60)])), 30, 300, 3)
    assert black["verdict"] == "FAIL" and black["points"][1]["black"] == 1, black
    middle = analyse(play(30, 300, only({(1, 150)}, 8 / 60)), 30, 300, 3)              # the machine's own stall, loop points clean
    assert middle["verdict"] == "PASS, BASELINE DIRTY" and middle["baseline"]["held"] == 1 and middle["baseline"]["held_at"][0][1:] == [150, 100.0], middle
    again = analyse(play(30, 300, lambda loop, n: 8 / 60 if n == 150 else None), 30, 300, 3)   # the same frame every time: the clip or the player
    assert middle["baseline"]["recurring"] == [] and again["baseline"]["recurring"] == [150] and "frames [150]" in again["reason"], again
    assert verdict(30, 300, only({(0, 1)}, 5 / 30)) == "PASS"                          # the clip getting going is not the baseline
    assert verdict(30, 300, loops=4) == "PASS" and analyse(play(30, 300), 30, 300, 4)["verdict"] == "INVALID"   # four loops asked, three played
    assert analyse([(i / 60, BLACK) for i in range(50)], 30, 300, 3)["verdict"] == "INVALID"
    back = analyse(play(30, 300, only({(1, 200)}, [(200, f), (197, f)])), 30, 300, 3)
    assert back["verdict"] == "PASS, BASELINE DIRTY" and back["baseline"]["out_of_order"] == 1, back

    # The loop point as a whole. A player makes a late frame's time up by leaving frames out, so
    # the frame is HELD and nothing is lost; a swap that comes late or early loses or jumps
    # time with no frame HELD, and that fails just the same.
    made_up = analyse(play(30, 300, lambda loop, n: 4 * f if (loop, n) == (0, 299) else 0 if (loop, n) in {(1, 0), (1, 1), (1, 2)} else None), 30, 300, 3)
    assert made_up["verdict"] == "FAIL" and made_up["points"][0]["held"] == [[299, 8, 100.0]] and made_up["points"][0]["shift_ms"] == 0, made_up
    assert made_up["points"][0]["skipped_start"] == [0, 1, 2] == made_up["points"][0]["missing"], made_up
    jump = analyse(play(30, 300, lambda loop, n: 0 if loop and 1 <= n <= 4 else None), 30, 300, 3)   # frame 0 shown, then 1 to 4 left out
    assert jump["verdict"] == "FAIL" and jump["points"][0]["missing"] == [1, 2, 3, 4] and jump["points"][0]["shift_ms"] == -133.3, jump
    assert jump["held_at_loop"] == 0 and jump["points"][0]["skipped_start"] == [], jump
    assert verdict(30, 300, lambda loop, n: 0 if (n >= 297 and loop < 2) or (n <= 2 and loop) else None) == "FAIL"   # three left out either side
    assert verdict(30, 300, lambda loop, n: 2 * f if (n == 299 and loop < 2) or (n == 0 and loop) else None) == "FAIL"   # two frames 33 ms long each: 67 lost
    assert verdict(30, 300, only({(0, 299), (1, 299)}, 2 * f)) == "PASS"                # one frame 33 ms too long is not more than 33
    flicker = analyse(play(30, 300, only({(0, 299)}, [(299, f), (0, f), (299, f)])), 30, 300, 3)
    assert flicker["verdict"] == "FAIL" and flicker["loop_points"] == 2 and flicker["points"][0]["back"] == 1, flicker
    flash = analyse(play(30, 300, lambda loop, n: [(0, f), (BLACK, 2 / 60)] if loop and n == 0 else 8 / 60 if (loop, n) == (1, 150) else None), 30, 300, 3)
    assert flash["verdict"] == "FAIL, BASELINE DIRTY" and "BLACK" in flash["reason"], flash   # black is the loop's doing on any machine

    # The grab's pacing. One frame's time too long (33 ms) at every loop point must never fail and
    # two (67 ms) always must, at 30 and 60 fps, however the captures fall: steady at 60, 90, 144
    # and 240 a second and on ffmpeg's timer ticks, each at five places in the gap between two.
    for fps in (30, 60):
        for pace in (lambda p: steady(60, p), lambda p: steady(90, p), lambda p: steady(144, p), lambda p: steady(240, p), ticks):
            for phase in (0.03, 0.27, 0.52, 0.76, 0.97):
                for over, want in ((1 / 30, "PASS"), (2 / 30, "FAIL")):
                    got = analyse(play(fps, fps * 10, lambda loop, n: 1 / fps + over if n == fps * 10 - 1 and loop < 5 else None, 6, pace(phase)), fps, fps * 10, 6)
                    assert got["verdict"] == want and sum(bool(w["out_ms"]) for w in got["points"]) == 5 * (want == "FAIL"), (fps, phase, over, got)
    # A grab that only manages 20 a second: no frame may look held for that, a real hold must
    # still fail, and without one the run is not a pass, because a shorter hold could hide.
    slow = analyse(play(30, 300)[::3], 30, 300, 3)
    assert slow["verdict"] == "BASELINE DIRTY" and slow["baseline"]["held"] == 0 and "too slow" in slow["reason"] and slow["unseen_ms"] == 116.7, slow
    slow_hold = analyse(play(30, 300, only({(0, 299)}, 14 / 60))[::3], 30, 300, 3)
    assert slow_hold["verdict"] == "FAIL" and slow_hold["points"][0]["held"][0][0] == 299, slow_hold
    # 60 fps from a clock that is not the display's: a frame seen twice or not at all is normal,
    # a frame up for four captures' time is not.
    assert verdict(60, 600, at=steady(59.9)) == "PASS"
    fast = analyse(play(60, 600, only({(1, 0)}, 4 / 60), at=steady(59.9)), 60, 600, 3)
    assert fast["verdict"] == "FAIL" and fast["points"][0]["held"][0][:2] == [0, 4], fast

    # A dirty baseline: like with like, the seconds at the loop points against all the others.
    def stalls(every, hitch=lambda loop: 0):
        """A machine that holds a frame 100 ms too long every `every` frames by itself, and a loop
        that holds its last frame `hitch(loop)` seconds too long."""
        return lambda loop, n: f + hitch(loop) if n == 299 and hitch(loop) else f + 0.1 if (loop * 300 + n) % every == every // 3 else None

    assert verdict(30, 300, stalls(54), loops=12) == "BASELINE DIRTY"                                   # stalls land on loop points as on any second
    assert verdict(30, 300, stalls(54, lambda loop: 0.15), loops=12) == "FAIL, BASELINE DIRTY"          # a 150 ms hitch stands out all the same
    assert verdict(30, 300, stalls(54, lambda loop: 0.1), loops=3) == "BASELINE DIRTY"                  # two loop points no worse than the machine: no telling
    # One freak stall elsewhere does not hide a hitch, at every loop point or at 5 of 11.
    assert verdict(30, 300, stalls(1000, lambda loop: 0.15), loops=4) == "FAIL, BASELINE DIRTY"
    assert verdict(30, 300, stalls(3001, lambda loop: 0.15 * (loop % 2)), loops=12) == "FAIL, BASELINE DIRTY"
    print("reader and analyser: ok")

    with tempfile.TemporaryDirectory() as tmp:
        make_clip(Path(tmp) / "check.mp4", 30, True, seconds=1)
    print(f"clip round trip, a fresh 1 second clip ({encoder()[0]}): ok")
    for path in clip_paths(clips_folder):
        if path.exists():
            print(f"clip round trip, {path.name}: %d fps, %d frames, ok" % roundtrip(path))


def main():
    global GRAB_FPS, OUTPUT
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("command", choices=("selfcheck", "clips", "grabcheck", "run"))
    ap.add_argument("--clips", type=Path, default=WORK / "clips", help="folder of the test clips (default %(default)s)")
    ap.add_argument("--out", type=Path, default=WORK / "results", help="folder for the results (default %(default)s)")
    ap.add_argument("--electron", action="append", help="an Electron binary; repeat for more (default: both in C:\\looper-electron)")
    ap.add_argument("--clip", action="append", help="a clip in --clips by name, or a path; repeat for more (default: all four)")
    ap.add_argument("--method", action="append", choices=METHODS, help="repeat for more (default: loop and dual; hitch and lateswap are the controls)")
    ap.add_argument("--loops", type=int, default=100, help="play-throughs per run (default %(default)s)")
    ap.add_argument("--seconds", type=int, help="clips: length of the clips to make (default 10); grabcheck: how long to grab (default 60)")
    ap.add_argument("--trigger", choices=("rvfc", "ended", "timeupdate"), help="dual: what starts the swap (default rvfc)")
    ap.add_argument("--lead", type=float, help="dual with rvfc: ms of head start for the waiting video (default: measured as it plays)")
    ap.add_argument("--keep", action="store_true", help="also keep a lossless recording of the grabbed strip, and every capture's time and reading")
    ap.add_argument("--output", type=int, default=OUTPUT, help="ddagrab: which output of the graphics card the window is on (default %(default)s)")
    ap.add_argument("--grab-fps", type=int, default=GRAB_FPS, help="ddagrab: grabs a second to ask for (default %(default)s)")
    args = ap.parse_args()
    GRAB_FPS, OUTPUT = args.grab_fps, args.output
    if args.command == "selfcheck":
        return selfcheck(args.clips)
    if args.command == "grabcheck":
        return grabcheck(args.seconds or 60)
    if args.command == "clips" or not all(p.exists() for p in clip_paths(args.clips)):
        make_clips(args.clips, args.seconds or 10)
    if args.command == "run":
        clips = [Path(c) if Path(c).exists() else args.clips / f"{c}.mp4" for c in args.clip or []] or clip_paths(args.clips)
        extra = [f"--{k}={v}" for k, v in (("trigger", args.trigger), ("lead", args.lead)) if v is not None]
        run_all(clips, args.method or ["loop", "dual"], args.electron or ELECTRONS, args.loops, args.out, args.keep, extra)


if __name__ == "__main__":
    main()
