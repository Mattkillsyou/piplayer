r"""Loop test kit: does a playlist loop, and pass from one item to the next, without a visible hitch?

Every frame of a test clip carries its own number as a row of black and white blocks, and a test
picture carries one number of its own. This script grabs the block row off the screen while they
play (60 times a second where the machine can), reads the numbers back, and says from the time of
every grab how long each frame stayed up and whether the picture kept step with its frame numbers,
at every join: where a clip starts again and where one item of a playlist follows another.

    python looptest.py selfcheck     the reader and analyser on made-up captures, the grab's stamps on made-up frames, a clip round trip (no screen)
    python looptest.py clips         make the four test clips, and two more clips and a picture for a playlist
    python looptest.py grabcheck     grab the idle screen for a minute and say what the grab delivers: do this first on a new machine
    python looptest.py console       put the playlist on a console, and give it to the test computer once it has registered
    python looptest.py run           every clip x loop and dual x both Electrons for 100 loops, and a table at the end
    python looptest.py run --clip clip_30_sound --method hitch --electron C:\path\electron.exe --loops 5    one run
    python looptest.py run --method app --electron C:\path\electron.exe --loops 30    the real app, three clips and a picture
    python looptest.py judge C:\path\run.caps.json    judge a kept run (run --keep) again without playing it

What plays. loop, dual, hitch and lateswap are the reference page (main.js + page.html, run by an
Electron binary): one clip N times, in a 1280x720 window at the top left of the primary display or,
with --full, over the whole of it. hitch and lateswap are controls, both the dual method spoiled:
hitch does everything at the loop point 150 ms late, lateswap only the swap. Both must FAIL: run
them first on a new machine too. app is the real desktop app (..\main.js as it is, started by app.js
here under the Electron given), full screen, playing what a console sends: the clips given, in the
order given, as one playlist that `run` puts on the console itself (see `console`). It is measured
from well inside a clip to a second and a half after its last join, and plays on when the grab
stops, so what it shows up to then is judged too, black or a frame frozen to the end included.

What is judged. The second around every join (half a second either side) and, the same way, every
other second of the run (the baseline). A second is out of step when

  - a frame in it is HELD: its own captures prove it stayed up 34 ms or more longer than it
    should (two refreshes, 33 ms, are allowed, and 1 ms more for a display a little under 60 Hz),
    and the best estimate from the captures either side of it says 42 ms or more. At a steady 60
    captures a second that is exactly a run 4 or more captures over: a grab whose captures are as
    far apart as the refreshes can not tell two refreshes too many from three, so a frame is HELD
    only when two can not account for its captures. A picture is one frame that should stay up for
    its seconds;
  - or the half second after its middle comes 42 ms or more later (time lost) or earlier (time
    jumped, frames left out) than the frame numbers say it should after the half second before,
    and 34 ms or more of that is proven: the earliest either half can have come up against the
    latest the other can;
  - or, where one frame gives way to the next, the picture is 50 ms or more off the timeline of
    the half second before (a stutter the player makes up again inside the half second): behind
    by as long as the frame going stayed up past its time, ahead by as long as the frame coming
    came up early. 34 ms or more of it must be proven: the moment of the change nearest the
    timeline that the captures allow, against the latest (or earliest) that half second allows;
  - or, at a join, a frame number goes backwards.

A frame that is HELD belongs to every second it was on screen in, however long before it came up
(to a join's first: the other seconds do not count it again), and a join across which the time can
not be worked out is not clean.

Verdicts. PASS: no black or unreadable capture during playback, no join out of step, and the grab
fine enough at every join to be sure of seeing a frame up 100 ms too long. FAIL: a join shows
black, or is out of step or unreadable, or a capture elsewhere is black or unreadable, or a frame
number goes backwards anywhere (a busy machine holds frames or leaves them out, it never brings an
earlier one back: a stretch played again, or an item played twice or left out of a round). BASELINE
DIRTY: the run proves nothing, because the grab was too slow to be sure, or because joins are out
of step but so is the rest of the run. When seconds away from the joins are out of step and the
joins can still be judged, the verdict says both: "FAIL, BASELINE DIRTY" when the joins stand out
from the rest (the exact chance of so many of the seconds out of step falling at the joins by
luck is under 1 in 100), "PASS, BASELINE DIRTY" when every join is clean and well seen. INVALID:
it did not play the joins it should have, the harness broke, or the grab's stamps turned out late.
Nothing else may use the screen or the CPUs while a run plays, and nothing else on the desktop
should be moving. A PASS counts from 30 times round.

The stamps. Each capture is stamped with the grabber's own time for that grab, which ffmpeg prints
as the frame goes by: when the frame reaches this script does not matter. ddagrab copies the
desktop as it stands at that moment. gdigrab takes time over a grab, so its picture was taken
somewhere between the grab's start and the next one's, and a frame is only proven up from the end
of the first grab that shows it to the start of the last. Every run checks its own stamps against
the frame numbers, and the self-check sends made-up frames through the grab's own ffmpeg to prove
that each comes out with its own time before the next goes in.

The block row is the top 120 rows of the 1920x1080 frame, sixteen 120 px blocks:

    white black  b10 b9 b8 b7 b6 b5 b4 b3 b2 b1 b0  parity  black white

b10..b0 is the frame number, white for 1; parity is white when an odd number of the bits are. The
four markers make a black frame, a white frame and a frame that is not the clip unreadable as a
number. A grab taken while the screen changed from one frame to the next holds rows of each: it is
TORN, and left out as if it had not been taken. Below the row a white bar crosses the frame once
per loop, so the loop point shows to the eye as well, on a noisy grey ground that makes the stream
cost what a real upload costs to decode.

Standard library only; ffmpeg and ffprobe on the PATH.
"""
import argparse
import bisect
import collections
import ctypes
import hashlib
import html
import io
import itertools
import json
import math
import os
import queue
import random
import re
import statistics
import subprocess
import sys
import tempfile
import threading
import time
import types
import urllib.error
import urllib.parse
import urllib.request
import uuid
from pathlib import Path

HERE = Path(__file__).resolve().parent
WORK = Path(r"C:\looper-work\looptest")
ELECTRONS = [r"C:\looper-electron\v26.6.10\electron.exe", r"C:\looper-electron\v45.6.1\electron.exe"]
METHODS = ("loop", "dual", "hitch", "lateswap", "app")
CONSOLE = "http://127.0.0.1:8788"   # a local console: the dev script of cloud/package.json on the kit's own port
ACCOUNT = ("admin", "test1234")     # the throwaway account cloud/scripts/dev-seed.mjs makes on a local console

W, H = 1920, 1080            # the clip
SW, SH = 1280, 720           # the window the reference page plays in, and the width the reader wants
COLS, BITS = 16, 11          # blocks in the row, and how many of them are the frame number
BLOCK = W // COLS            # 120 px in the clip
CELL = SW // COLS            # 80 px for the reader
BAND = BLOCK                 # the row is as tall as a block is wide
STRIP_Y, STRIP_H = 32, 16    # the grab: 16 reader rows through the middle of the 80 px row
GRAB_FPS = 60                # what ddagrab is asked for (--grab-fps)
OUTPUT = None                # (adapter, output) for ddagrab when --output says so: else found by where the display is
BLACK, UNREADABLE, TORN = -1, -2, -3   # what a capture is when it is not a frame number (TORN: see read_strip)
DARK, BRIGHT = 64, 160       # a block is black below DARK, white above BRIGHT, neither in between
QUIET = 20                   # percent of the CPUs busy above which a run waits before it starts

# The judging, in ms. STEP is one capture at the 60 a second the plan asks of the grab.
STEP = 1000 / 60
PROVEN = 2 * STEP + 1        # HELD: the frame's own captures span this much more than its time (the 33 ms allowed, and 1 to spare),
LIKELY = 2.5 * STEP          # and the best estimate of its time on screen is this much over. Also how far a second may be out of step.
BEHIND = 3 * STEP            # a change of frame this far off the timeline of the half second before is out of step too (50 ms)
SURE = 100                   # PASS: at every join the grab must be sure of seeing a frame up this much too long
NEAR = 0.5                   # seconds either side of a join that are the join
ODDS = 100                   # how far the joins must stand out from a dirty baseline to be blamed: 1 chance in 100, worked out exactly
LATE = 1                     # stamps are late when the captures fit the frame numbers this much better, in ms a step, with an earlier stamp
ENOUGH = 30                  # times round from which a PASS counts


def blocks(n):
    """The sixteen blocks of frame n, 1 for white."""
    bits = [(n >> (BITS - 1 - i)) & 1 for i in range(BITS)]
    return [1, 0] + bits + [sum(bits) & 1, 0, 1]


def read_blocks(means, numbers):
    """The frame number sixteen block means show, or UNREADABLE."""
    if any(DARK <= m <= BRIGHT for m in means):
        return UNREADABLE
    seen = [int(m > BRIGHT) for m in means]
    n = int("".join(map(str, seen[2:2 + BITS])), 2)
    return n if seen == blocks(n) and n in numbers else UNREADABLE


def read_strip(buf, numbers):
    """The frame number in one 1280x16 grey grab of the row, or BLACK, UNREADABLE or TORN. `numbers`
    holds the numbers the playlist has, in its order (Order.index, or a range): any other reads
    UNREADABLE.

    Each block is the mean of its middle 40 columns, so the blur of scaling at its edges can not
    pass for a number. A grab taken while the screen changed (gdigrab's, now and then) holds the
    rows of one frame over those of the next, and a block where the two differ comes out grey or
    wrong: TORN when every row reads one of two frames that follow each other in the playlist, or
    a mix of them (each block they share as it is), so it can be left out like a grab never taken.
    Any other mix of rows stays UNREADABLE."""
    rows = [[sum(buf[r * SW + x:r * SW + x + CELL // 2]) / (CELL // 2) for x in range(CELL // 4, SW, CELL)] for r in range(STRIP_H)]
    means = [sum(column) / STRIP_H for column in zip(*rows)]
    if max(means) < DARK:
        return BLACK
    n = read_blocks(means, numbers)
    got = [read_blocks(row, numbers) for row in rows] if n == UNREADABLE else []
    two = sorted(set(got) - {UNREADABLE})
    if len(two) != 2:
        return n
    place = numbers if isinstance(numbers, dict) else {v: i for i, v in enumerate(numbers)}
    if (place[two[1]] - place[two[0]]) % len(place) not in (1, len(place) - 1):
        return n
    shared = [(c, x) for c, (x, y) in enumerate(zip(*map(blocks, two))) if x == y]
    mixed = all(v in two or all(row[c] > BRIGHT if x else row[c] < DARK for c, x in shared) for v, row in zip(got, rows))
    return TORN if mixed else n


# ---- clips ---------------------------------------------------------------------------------

LO, HI, GREY, BAR = 16, 235, 110, 60   # video-range luma of black, white and the ground; the bar's width
DRIFT = 60                             # rows a second the ground moves up
GRAIN = {30: 8, 60: 10}                # strength of the noise ffmpeg lays over every frame: what brings libx264's
                                       # defaults to an upload's bitrate (11.5 Mbit/s at 30 fps, 13.8 at 60)
# h264_nvenc when ffmpeg can actually open it (a machine with an NVIDIA card), else libx264. Each
# at its own defaults, because real uploads look like that; NVENC's default bitrate is far below an
# upload's, so it is given one between the two libx264 arrives at by itself. To play the very
# streams measured on another machine, copy the clips folder.
ENCODERS = (["h264_nvenc", "-b:v", "12M"], ["libx264"])


def ground(seconds, rng):
    """The ground the bar crosses: random 8x10 px cells, one drift period tall and repeated, so a
    piece of it as tall as the frame can start on any row of the period."""
    period = b"".join(b"".join(bytes([rng.randrange(GREY - 50, GREY + 51)]) * 8 for _ in range(W // 8)) * 10
                      for _ in range(DRIFT * seconds // 10))
    return period * ((H - BAND) // (DRIFT * seconds) + 2)


def draw(n, fps, frames, ground, first=0):
    """Frame n of a clip as yuv420p bytes: the block row, numbered from `first`, and under it the
    bar on the drifting ground.

    Both movements come round exactly at the loop: the bar starts at n/frames of the width and
    wraps past the right edge, and the ground has drifted one whole period. So frame 0 follows
    the last frame as smoothly as any frame follows the one before, and a hitch shows to the eye."""
    row = b"".join(bytes([HI if on else LO]) * BLOCK for on in blocks(first + n))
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


RAW = ["ffmpeg", "-y", "-v", "error", "-f", "rawvideo", "-pix_fmt", "yuv420p", "-s", f"{W}x{H}"]


def make_clip(path, fps, sound, seconds=10, first=0):
    """Write one test clip, its frames numbered from `first`, and prove it: decoded again, it must
    read first, first + 1, ... to its last frame."""
    frames = fps * seconds
    cmd = RAW + ["-r", str(fps), "-i", "-"]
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
        ff.stdin.write(draw(n, fps, frames, tile, first))
    ff.stdin.close()
    if ff.wait():
        raise SystemExit(f"ffmpeg could not write {path}")
    if roundtrip(path)[:2] != (first, frames):
        raise SystemExit(f"{path}: does not start at number {first}")


def make_still(path, number):
    """Write a test picture: one frame of a clip, carrying `number`, as a PNG. Proven like a clip."""
    frame = draw(0, 30, 300, ground(10, random.Random(0)), number)
    subprocess.run(RAW + ["-i", "-", "-frames:v", "1", "-pix_fmt", "rgb24", str(path)], input=frame, check=True)
    if roundtrip(path)[:2] != (number, 1):
        raise SystemExit(f"{path}: does not carry number {number}")


def picture(path):
    return Path(path).suffix.lower() == ".png"


def probe(path):
    """(fps, frames) of a clip."""
    out = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=r_frame_rate,nb_frames",
                          "-of", "default=nw=1:nk=1", str(path)], capture_output=True, text=True, check=True).stdout.split()
    num, den = out[0].split("/")
    return round(int(num) / int(den)), int(out[1])


def roundtrip(path):
    """Decode a clip or a picture, scale it as the window does, and read the row with the screen
    reader: the numbers must go up one by one. Returns (first number, frames, fps); a picture is
    one frame and has no fps."""
    fps, frames = (None, 1) if picture(path) else probe(path)
    raw = subprocess.run(["ffmpeg", "-v", "error", "-hwaccel", "auto", "-i", str(path), "-vf",
                          f"scale={SW}:{SH},crop={SW}:{STRIP_H}:0:{STRIP_Y},format=gray", "-f", "rawvideo", "-"], capture_output=True, check=True).stdout
    size = SW * STRIP_H
    got = [read_strip(raw[i:i + size], range(1 << BITS)) for i in range(0, len(raw), size)]
    want = list(range(got[0], got[0] + frames)) if got and got[0] >= 0 else []
    if got != want:
        bad = next((i for i, g in enumerate(got) if want[i:i + 1] != [g]), len(got))
        raise SystemExit(f"{path}: round trip failed at frame {bad}: read {got[bad:bad + 5]} ({len(got)} frames decoded, {frames} expected)")
    return got[0], frames, fps


def playlist(paths, seconds):
    """The playlist as the analyser wants it: (first frame number, frames, seconds a frame stays up)
    for every file in order, read from the files themselves. A picture is one frame that stays up
    for `seconds`."""
    items = []
    for path in paths:
        first, frames, fps = roundtrip(path)
        items.append((first, frames, 1 / fps if fps else seconds))
    numbers = [n for first, frames, _ in items for n in range(first, first + frames)]
    if len(set(numbers)) < len(numbers):
        raise SystemExit("two items of the playlist carry the same frame numbers: " + ", ".join(Path(p).name for p in paths))
    return items


def clip_paths(folder):
    return [folder / f"clip_{fps}{'_sound' if sound else ''}.mp4" for fps in (30, 60) for sound in (False, True)]


def list_paths(folder):
    """The playlist of the plan's test: three clips whose numbers never overlap, then a picture."""
    return [folder / "clip_30_sound.mp4", folder / "clip_b_60_sound.mp4", folder / "clip_c_30.mp4", folder / "still.png"]


def make_clips(folder, seconds=10):
    """The four clips, each numbered from 0, and the playlist's own two clips and picture, numbered
    on from where clip_30_sound stops (300 frames), so no number comes twice in the playlist."""
    if 120 * seconds >= 1 << BITS:
        raise SystemExit(f"{seconds} second clips leave the playlist short of frame numbers: there are {1 << BITS}")
    folder.mkdir(parents=True, exist_ok=True)
    _, b, c, still = list_paths(folder)
    for path, fps, sound, first in [(p, int(p.stem.split("_")[1]), p.stem.endswith("sound"), 0) for p in clip_paths(folder)] + [
            (b, 60, True, 30 * seconds), (c, 30, False, 90 * seconds)]:
        make_clip(path, fps, sound, seconds, first)
        print(f"{path}  {fps} fps, frames {first} to {first + fps * seconds - 1}, {'sound' if sound else 'silent'}, {encoder()[0]}, "
              f"{path.stat().st_size * 8 / seconds / 1e6:.1f} Mbit/s, round trip ok")
    make_still(still, 120 * seconds)
    print(f"{still}  a picture, number {120 * seconds}, round trip ok")


# ---- analysis ------------------------------------------------------------------------------

class Order:
    """The playlist as the screen should show it: every frame number in turn, how long each stays
    up and when it is due. `items` is one (first frame number, frames, seconds a frame stays up)
    per item: a clip, or a picture as one frame that stays up for its seconds. A place counts
    frames from the start of the first time round, on past every later one."""

    def __init__(self, items):
        self.items, self.index, self.number, self.due, self.when, self.item, self.span = items, {}, [], [], [], [], []
        t = 0
        for i, (first, frames, seconds) in enumerate(items):
            self.span.append((t, t + frames * seconds * 1000))
            for n in range(first, first + frames):
                self.index[n] = len(self.number)
                self.number.append(n)
                self.item.append(i)
                self.due.append(seconds * 1000)
                self.when.append(t)
                t += seconds * 1000
        self.frames, self.length = len(self.number), t

    def place(self, v, near):
        """Where frame number v is in the whole run: the place nearest to `near`, so a fall of more
        than half a round is the next time round and a small one is the picture going backwards."""
        g = self.index[v]
        return g if near is None else near + (g - near + self.frames // 2) % self.frames - self.frames // 2

    def time(self, place):
        """ms from the start of the first time round at which the frame at `place` is due."""
        return place // self.frames * self.length + self.when[place % self.frames]

    def part(self, place):
        """Which item of the whole run `place` is in: it goes up by one at every join."""
        return place // self.frames * len(self.items) + self.item[place % self.frames]


def name(v):
    return {BLACK: "BLACK", UNREADABLE: "UNREADABLE"}.get(v, v)


def up(at, wide, a, b):
    """For a frame seen in captures a..b, in ms: how long its own captures prove it was up, and the
    best estimate of how long it was. A capture's picture was taken up to wide[] before its stamp,
    so the proof runs from the first capture's stamp to the earliest moment of the last one's. The
    frame came up between the capture before the first and the first (taken as half way), and
    went between the last and the one after."""
    before = at[a] - at[a - 1] if a else 0
    after = at[b + 1] - at[b] if b + 1 < len(at) else 0
    return (at[b] - wide[b] - at[a]) * 1000, (at[b] - at[a] + (before + after) / 2) * 1000


def held(proven, likely, due):
    return proven - due >= PROVEN and likely - due >= LIKELY


def unseen(at, wide, due):
    """For each capture, the most (ms) a frame first caught by it could have stayed up too long
    without being HELD: the longest run of captures from it that is not yet HELD, by the proof or by
    the estimate, and the frame can have come up any time after the capture before the first of
    them was taken and gone any time before the one after the last. 67 at a steady 60 captures a
    second; what a slower or uneven grab could have missed."""
    out, j, last = [], 0, len(at) - 1
    for i in range(len(at)):
        j = max(i, j)
        while j < last and not held(*up(at, wide, i, j + 1), due):
            j += 1
        out.append((at[min(j + 1, last)] - at[max(i - 1, 0)] + wide[max(i - 1, 0)]) * 1000 - due)
    return out


def stands_out(k, n, dirty, m):
    """Like with like: k of the n seconds at the joins are out of step, and `dirty` of the m others.
    Is that more at the joins than luck allows? The exact chance of k or more of all the seconds out
    of step falling among the n by luck alone, so neither one freak stall elsewhere nor a machine
    that stalls all the time can pass for the loop, and a hitch at a few joins still shows."""
    total, bad = n + m, k + dirty
    return sum(math.comb(bad, x) * math.comb(total - bad, n - x) for x in range(k, min(n, bad) + 1)) * ODDS <= math.comb(total, n)


def step_errors(at, shown):
    """How well the stamps fit what the captures show: the mean, in ms, of the difference between
    the time from one capture to the next and the time from what the one shows to what the next
    shows, for the stamps as taken and for each capture given the stamp of the capture one, two
    and three before it. `shown` is the time (ms) each capture's picture stands for, None for
    none. With stamps that are late by whole grabs one of the shifted figures is the smaller: the
    frame numbers are a clock, and it is tightest against the true times."""
    steps = [k for k in range(4, len(at)) if shown[k] is not None and shown[k - 1] is not None]
    return [statistics.fmean(abs((at[k - s] - at[k - 1 - s]) * 1000 - shown[k] + shown[k - 1]) for k in steps) if steps else 0 for s in range(4)]


def analyse(caps, items, loops, cut=False):
    """The verdict and the measurements at every join from the captures: (seconds, value) or
    (seconds, value, seconds). The value is a frame number, BLACK, UNREADABLE or TORN (left out, as
    if that grab had not been taken: it only shows the screen changing); the third, 0 when left
    out, is how long before its stamp the capture's picture may have been taken (a grabber that
    takes time over a grab). `items` is the playlist (see Order), `loops` how many times round.
    `cut`: the grab stopped while the player played on (the app, measured until a second and a
    half after its last join), so what it shows to the end is playback, black and frozen frames too.

    Captures collapse into runs of the same value, and everything is worked out from the times
    of the captures, not from a count of them, so it holds however the grab was paced. What a
    frame's own captures span is proven as far as the stamps are the grabber's own times: a grab
    that drops captures can not make a frame look HELD, it can only fail to see one, and how long a
    hold it could have missed is worked out too (see unseen). Stamps that are late by whole grabs
    can make a frame look HELD, so the run checks its own (see step_errors) and is INVALID then."""
    order = Order(items)
    torn = sum(c[1] == TORN for c in caps)
    caps = [c for c in caps if c[1] != TORN]
    shown = [i for i, c in enumerate(caps) if c[1] >= 0]
    if len(shown) < 3:
        return {"verdict": "INVALID", "reason": "no playback was seen: fewer than three captures show a frame number", "captures": len(caps)}
    caps = caps[shown[0]:None if cut else shown[-1] + 1]   # playback: from the first capture showing a frame to the last
    at = [c[0] for c in caps]
    wide = [c[2] if len(c) > 2 else 0 for c in caps]
    values = [c[1] for c in caps]
    between = [(b - a) * 1000 for a, b in zip(at, at[1:])]
    apart = [x + w * 1000 for x, w in zip(between, wide)]   # how far apart two captures' pictures can be: the earlier's grab as well
    still = NEAR * 1000   # a frame due this long or longer is a picture: it fills half a join's second by itself
    blind = {due: unseen(at, wide, due) for due in set(order.due)}

    runs, pos, most = [], None, None
    for i, v in enumerate(values):
        if runs and runs[-1]["v"] == v:
            runs[-1]["b"] = i
        else:
            runs.append({"v": v, "a": i, "b": i})
    for k, r in enumerate(runs):
        a, b = r["a"], r["b"]
        before = at[a] - at[a - 1] if a else 0
        span, ms = up(at, wide, a, b)
        r.update(k=k, n=b - a + 1, start=at[a] - before / 2, span=span, ms=ms, held=False, back=False)
        if r["v"] >= 0:
            # Where the frame is in the whole run: its place in the playlist, carried on past every
            # time round, and the nearest such place to the frame before.
            was = pos
            pos = order.place(r["v"], pos)
            due_at = order.time(pos)
            # off: how far from its time the frame came up, by the best estimate; early and late:
            # the same by the earliest and the latest moment its captures allow. skip: the time of
            # the frames left out between the furthest frame yet and this one.
            r.update(pos=pos, due=order.due[pos % order.frames], off=r["start"] * 1000 - due_at, back=was is not None and pos < was,
                     early=(at[a - 1] - wide[a - 1] if a else at[a]) * 1000 - due_at, late=at[a] * 1000 - due_at,
                     skip=max(0, due_at - order.time(most) - order.due[most % order.frames]) if most is not None else 0)
            most = pos if most is None else max(most, pos)
    valid = [r for r in runs if r["v"] >= 0]
    if len(valid) < 3:
        return {"verdict": "INVALID", "reason": "no playback was seen: the frame number never changed", "captures": len(caps)}
    # The first run (the clip sitting on its first frame before it starts, or cut short by the
    # grab starting) and the last (its last frame until the window closes) are not playback, but
    # in a cut run the last is: it was up for as long as its captures prove, or longer.
    playing = valid[1:None if cut else -1]
    for r in playing:
        r["held"] = held(r["span"], r["ms"], r["due"])
    starts = [r["start"] for r in playing]
    top, turns = order.part(valid[0]["pos"]), []
    for i, r in enumerate(valid):
        r["i"] = i
        if order.part(r["pos"]) > top:   # the first frame seen of the next item, or of the one clip again: a join
            r["joins"] = order.part(r["pos"]) - top   # more than one when a whole item never showed
            top += r["joins"]
            turns.append(r)

    # The stamps against the frame numbers. A picture's one number says nothing of the time.
    clock = [None] * len(caps)
    for r in valid:
        if r["due"] < still:
            clock[r["a"]:r["b"] + 1] = [order.time(r["pos"])] * r["n"]
    fit = step_errors(at, clock)
    own = 2 if any(wide) else 1   # a slow grabber's picture is anywhere from the stamp before its own to its own

    taken = set()   # HELD frames a join has taken: the baseline does not count them as well

    def window(c, half=NEAR, join=False):
        """What was seen in the `half` seconds either side of time c."""
        lo, mid, hi = (bisect.bisect_left(starts, x) for x in (c - half, c, c + half))
        i, j = bisect.bisect_left(at, c - half), bisect.bisect_left(at, c + half)
        # The frame on screen as the window opens is in it, however long ago it came up: in every
        # second alike, or a stall elsewhere would be less likely to show in a second than at a join.
        on = [r for r in playing[max(lo - 1, 0):lo] if r["start"] + r["ms"] / 1000 > c - half]
        here = on + playing[lo:hi]
        mine = [r for r in here if r["held"] and (join or r["k"] not in taken)]
        if join:
            taken.update(r["k"] for r in mine)
        # What a hold here could hide: for a picture the bound from its own first capture, for the
        # clips on screen the worst of every capture in the window.
        dues = {r["due"] for r in here if r["due"] < still} or {due for due in blind if due < still}
        w = {"t": round(c - at[0], 2), "lo": lo, "hi": hi, "join": join, "ks": [r["k"] for r in mine],
             "held": [[r["v"], r["n"], round(r["ms"] - r["due"], 1)] for r in mine],
             "back": sum(r["back"] for r in playing[lo:hi]),
             "black": sum(v == BLACK for v in values[i:j]), "unreadable": sum(v == UNREADABLE for v in values[i:j]),
             "unseen_ms": round(max([max(blind[due][i:j], default=0) for due in dues] + [blind[r["due"]][r["a"]] for r in here if r["due"] >= still], default=0), 1),
             "grab_gap_ms": round(max(apart[max(i - 1, 0):j], default=0), 1)}
        # Time across the middle against the frame numbers: how far the frames of the second
        # half came up from where their numbers put them, less the same for the first half.
        # The middle one of each, so a few frames late or early on a side do not move it. A
        # picture stands for its side alone: it came up once, and its seconds are in the numbers
        # of whatever follows it. A picture that ends a run that is not cut is not playback, but
        # it still came up when its captures say (a cut run's last frame is playback already).
        last = [valid[-1]] if not cut and valid[-1]["due"] >= still and c <= valid[-1]["start"] < c + half else []
        sides = [[r for r in on if r["due"] >= still] + playing[lo:mid], playing[mid:hi] + last]
        told = [len(side) >= 3 or any(r["due"] >= still for r in side) for side in sides]
        ref = statistics.median(r["off"] for r in sides[0]) if told[0] else None
        w["shift_ms"] = round(statistics.median(r["off"] for r in sides[1]) - ref, 1) if all(told) else None
        # And what the captures prove of it, as a HELD frame's own captures do: the second half's
        # earliest against the first half's latest, or the other way round, a side's earliest and
        # latest being the middle ones of its frames'. One estimate, a picture's above all, can be
        # a whole grab gap out, and the 33 ms allowed must never fail for that.
        bounds = [[statistics.median(r[k] for r in side) for k in ("early", "late")] if ok else None for side, ok in zip(sides, told)]
        w["shift_proven_ms"] = round(max(bounds[1][0] - bounds[0][1], bounds[0][0] - bounds[1][1]), 1) if all(told) else None
        # A stutter that is made up again inside the half second never moves the middle one: so also
        # every change from one frame to the next, against the timeline of the half second before.
        # As a frame gives way the picture is as far behind as that frame stayed past its time, and
        # as the next comes up as far ahead as it came early: 50 ms or more of either by the best
        # estimate is out of step when 34 or more of it is proven, the change's earliest moment
        # against that half's latest, or its latest against that half's earliest. So the frames of
        # a stutter need not be judged one by one: the one that stays up longest past its time does.
        # Proven from the times of the captures alone. A grab that follows the screen's changes takes
        # a new frame a moment after it came up, but taking its first capture as that moment would
        # trust the grab's habit: a grab that follows some other screen looks the same, and there a
        # frame can show a whole grab gap after it came up.
        def off_by(r):   # a frame number going back is told as that
            if r["back"]:
                return 0
            behind = r["off"] + r["skip"] - ref
            if behind >= BEHIND and r["early"] + r["skip"] - bounds[0][1] >= PROVEN:
                return behind
            return ref - r["off"] if ref - r["off"] >= BEHIND and bounds[0][0] - r["late"] >= PROVEN else 0
        w["lag_ms"] = round(max(map(off_by, playing[lo:hi]), default=0), 1) if told[0] else 0
        w["out_ms"] = max([h[2] for h in w["held"]] + [abs(w["shift_ms"]) if moved(w) else 0, w["lag_ms"]])
        return w

    def moved(w):
        """The time across the middle is out of step: by the best estimate, and proven."""
        return w["shift_ms"] is not None and abs(w["shift_ms"]) >= LIKELY and w["shift_proven_ms"] >= PROVEN

    def wrong(w):
        return bool(w["out_ms"] or w["back"] or w["black"] or w["unreadable"] or (w["join"] and w["shift_ms"] is None))

    def tell(ws):
        over = {k: h[2] for w in ws for k, h in zip(w["ks"], w["held"])}   # a frame two joins both saw counts once
        shifts = [w["shift_ms"] for w in ws if moved(w)]
        lags = [w["lag_ms"] for w in ws if w["lag_ms"] and not moved(w) and not w["held"]]   # a stutter that nothing above already tells
        parts = [f"{len(over)} frames HELD (worst {max(over.values()):+.0f} ms)"] if over else []
        parts += [f"time lost (+) or jumped (-) at {len(shifts)} (worst {max(shifts, key=abs):+.0f} ms)"] if shifts else []
        parts += [f"a change of frame {BEHIND:.0f} ms or more off the timeline at {len(lags)} (worst {max(lags):.0f} ms)"] if lags else []
        return ", ".join(parts + [f"{n} {what}" for what, n in (("frames out of order", sum(w["back"] for w in ws)),
                                                               ("BLACK captures", sum(w["black"] for w in ws)),
                                                               ("UNREADABLE captures", sum(w["unreadable"] for w in ws)),
                                                               ("with too few frames to tell the time across", sum(w["join"] and w["shift_ms"] is None for w in ws))) if n])

    points = [window(r["start"], join=True) for r in turns]
    # The baseline: the stretches between joins, cut into seconds like the joins' own. The first
    # half second of the first time round is the clip getting going: neither.
    edges = [playing[0]["start"] + NEAR] + [x for r in turns for x in (r["start"] - NEAR, r["start"] + NEAR)] + [at[-1] if cut else valid[-1]["start"]]
    rest = []
    for a, b in zip(edges[::2], edges[1::2]):
        n = int((b - a) / (2 * NEAR) + 0.5)
        rest += [window(a + (b - a) * (2 * i + 1) / (2 * n), (b - a) / (2 * n)) for i in range(n)]

    for w, b in zip(points, turns):
        # The join is between run a, the last frame shown before it, and run b.
        a = valid[b["i"] - 1]
        seen = playing[w["lo"]:w["hi"]]
        got = {r["pos"] for r in seen} | {a["pos"], b["pos"]}
        ia, ib = order.item[a["pos"] % order.frames], order.item[b["pos"] % order.frames]
        # The gap: from the end of the last frame before the join that kept a normal length to the
        # start of the first one after it that did. Excess is the gap less the time the frames
        # between those two should have taken.
        p = next((r for r in reversed(seen) if r["k"] <= a["k"] and abs(r["ms"] - r["due"]) <= STEP), a)
        q = next((r for r in seen if r["k"] >= b["k"] and abs(r["ms"] - r["due"]) <= STEP), b)
        gap = (q["start"] - runs[p["k"] + 1]["start"]) * 1000
        w.update({"from": ia + 1, "to": ib + 1}, last_frame=a["v"], last_run=a["n"], last_ms=round(a["ms"], 1),
                 first_frame=b["v"], first_run=b["n"], first_ms=round(b["ms"], 1),
                 skipped_end=list(range(a["v"] + 1, sum(items[ia][:2]))), skipped_start=list(range(items[ib][0], b["v"])),
                 missing=[order.number[x % order.frames] for x in range(min(got), max(got)) if x not in got],
                 gap_ms=round(gap, 1), excess_ms=round(gap - (order.time(q["pos"]) - order.time(p["pos"]) - p["due"]), 1),
                 # What showed, in how many captures, ms from the first of them to the last (proven), ms on screen (estimated).
                 runs=[[name(r["v"]), r["n"], round(r["span"], 1), round(r["ms"], 1)] for r in runs[max(a["k"] - 7, 0):b["k"] + 8]])

    base = [r for w in rest for r in playing[w["lo"]:w["hi"]]]
    stuck = [r for r in base if r["held"] and r["k"] not in taken]
    counts = collections.Counter(r["n"] for r in base)
    at_loop = [w for w in points if wrong(w)]
    dirty = [w for w in rest if w["out_ms"]]   # the machine out of step by itself: it never brings an earlier frame back
    slow = [w["unseen_ms"] for w in points if w["unseen_ms"] > SURE]
    joined = sum(r["joins"] for r in turns)
    baseline = {
        "frames": len(base), "held": len(stuck), "worst_over_ms": round(max((r["ms"] - r["due"] for r in stuck), default=0), 1),
        # When (seconds into playback), which frame, how many ms too long: a cause that comes round shows as a pattern.
        "held_at": [[round(r["start"] - at[0], 2), r["v"], round(r["ms"] - r["due"], 1)] for r in stuck],
        # Frames HELD in half the times round or more: that is the clip or the player at that frame, not chance.
        "recurring": sorted(v for v, n in collections.Counter(r["v"] for r in stuck).items() if n >= max(2, loops / 2)),
        "out_of_order": sum(w["back"] for w in rest), "seconds": len(rest), "out_of_step": len(dirty),
        "worst_out_ms": max((w["out_ms"] for w in rest), default=0),
        "shifts_ms": [[w["t"], w["shift_ms"]] for w in rest if moved(w)],
        "captures_per_frame": {str(n): counts[n] for n in sorted(counts)},
    }
    gaps = collections.Counter(round(g) for g in between)
    # Which joins of a playlist: "3>4: 5" is five of them from its third item to its fourth.
    kinds = collections.Counter(f"{w['from']}>{w['to']}" for w in at_loop)
    which = " (" + ", ".join(f"{k}: {n}" for k, n in sorted(kinds.items())) + ")" if len(items) > 1 else ""
    reasons = [tell(at_loop), tell(dirty)]
    held_at_loop = len({k for w in points for k in w["ks"]})   # a frame two joins both saw counts once
    for w in points + rest:
        del w["lo"], w["hi"], w["join"], w["ks"]
    result = {
        "captures": len(caps), "grabs_per_s": round(len(between) / (at[-1] - at[0]), 1),
        "worst_grab_gap_ms": round(max(between), 1), "grab_gaps_ms": {str(g): gaps[g] for g in sorted(gaps)},
        "held_proven_ms": round(PROVEN, 1), "held_likely_ms": round(LIKELY, 1), "sure_ms": SURE,
        "loop_points": joined, "loops": loops, "items": len(items),
        # ms a step by which the captures miss the frame numbers: stamps as taken, then shifted back by 1, 2 and 3 captures.
        "stamp_fit_ms": [round(x, 2) for x in fit],
        "black": values.count(BLACK), "unreadable": values.count(UNREADABLE), "torn": torn,
        "held_at_loop": held_at_loop,
        "worst_held_ms": max((h[2] for w in points for h in w["held"]), default=0),
        "worst_shift_ms": max((w["shift_ms"] or 0 for w in points), key=abs, default=0),
        "worst_lag_ms": max((w["lag_ms"] for w in points), default=0),
        "out_of_order_at_loop": sum(w["back"] for w in points),
        "worst_excess_ms": max((w["excess_ms"] for w in points), key=abs, default=0),
        "most_skipped": max((len(w["skipped_end"]) + len(w["skipped_start"]) for w in points), default=0),
        "most_missing": max((len(w["missing"]) for w in points), default=0),
        "unseen_ms": max((w["unseen_ms"] for w in points), default=0),
        "grab_gap_ms": max((w["grab_gap_ms"] for w in points), default=0),
        "baseline": baseline, "points": points,
    }
    stray = [f"{n} {what} captures elsewhere" for what, n in (("BLACK", result["black"] - sum(w["black"] for w in points)),
                                                               ("UNREADABLE", result["unreadable"] - sum(w["unreadable"] for w in points))) if n]
    also = "".join("; " + s for s in stray)
    elsewhere = (f"elsewhere {len(dirty)} of {len(rest)} seconds: {reasons[1]}"
                 + f", frames {baseline['recurring']} in half the times round or more" * bool(baseline["recurring"]))
    here = f"at {len(at_loop)} of {len(points)} joins{which}: {reasons[0]}"
    if joined != loops * len(items) - 1:
        result.update(verdict="INVALID", reason=f"{joined} joins seen, {loops * len(items) - 1} expected")
    elif min(fit[own:]) + LATE < min(fit[:own]):
        s = min(range(own, 4), key=fit.__getitem__)
        result.update(verdict="INVALID", reason=f"the stamps are late: the captures fit the frame numbers better with the stamp of the capture {s} before "
                      f"({fit[s]:.1f} ms a step against {min(fit[:own]):.1f}), so no frame's time on screen can be trusted")
    elif any(w["black"] for w in points):
        # No busy machine turns the screen black: that is the join, whatever the baseline.
        result.update(verdict="FAIL" + ", BASELINE DIRTY" * bool(dirty), reason=f"{sum(w['black'] for w in points)} BLACK captures at a join" + also)
    elif any(r["back"] for r in playing):
        # Nor does a busy machine bring an earlier frame back: a stretch played again, an item played
        # twice or left out of a round is the player, at a join, far from one, or in the first half
        # second of play, which neither a join's second nor the baseline's takes in.
        result.update(verdict="FAIL" + ", BASELINE DIRTY" * bool(dirty), reason=f"{sum(r['back'] for r in playing)} frames out of order"
                      + f"; {here}" * bool(at_loop) + f"; {elsewhere}" * bool(dirty) + also)
    elif at_loop:
        if not dirty:
            result.update(verdict="FAIL", reason=here + also)
        elif stands_out(len(at_loop), len(points), len(dirty), len(rest)):
            result.update(verdict="FAIL, BASELINE DIRTY", reason=f"{here}; {elsewhere}; the joins stand out from that" + also)
        else:
            # The machine goes out of step by itself as much, so this proves nothing about the joins.
            result.update(verdict="BASELINE DIRTY", reason=f"{here}; but {elsewhere}, and the joins do not stand out from that" + also)
    elif result["black"] or result["unreadable"]:
        why = f"{result['black']} BLACK and {result['unreadable']} UNREADABLE captures away from the joins"
        result.update(verdict="BASELINE DIRTY" if dirty else "FAIL", reason=why + f"; {elsewhere}" * bool(dirty))
    elif slow:
        # Nothing wrong was seen, but not everything was seen.
        result.update(verdict="BASELINE DIRTY", reason=f"nothing wrong seen at the joins, but the grab was too slow at {len(slow)} of {len(points)} "
                      f"of them to be sure: a frame up to {max(slow):.0f} ms too long could have gone unseen (a PASS needs under {SURE})")
    elif dirty:
        result.update(verdict="PASS, BASELINE DIRTY", reason=f"the joins are clean and well seen; {elsewhere}")
    else:
        result.update(verdict="PASS", reason="")
    return result


def spread(values):
    """'-4..+152' for the smallest and largest of some numbers."""
    return f"{min(values):+.0f}..{max(values):+.0f}" if values else "none"


def page_told(points):
    """What the reference page's own frame log says of the loop points, as the summary line and the
    table print it. Not a second reading of the screen: the page knows when it asked for a swap
    and when it made it, never when the swap reached the display. So of the last frame it gives a
    floor: over by at least so much."""
    cut = [p["swap"]["cutMs"] for p in points if p.get("swap")]
    return {"excess": spread([p["excessMs"] for p in points]), "floor": spread([p["lastAtLeastMs"] for p in points]),
            "near": f"{max((p['nearMs'] for p in points), key=abs):+.0f}", "cut": f"{max(cut):.0f}" if cut else ""}


def summary(r):
    """One line for one run."""
    line = f"{r['verdict']:<20} {r.get('method', ''):<8} {r.get('clip', ''):<13} Electron {r.get('electron', '?'):<8}"
    if "points" in r:
        b = r["baseline"]
        line += (f" joins {r['loop_points']}/{r['loops'] * r['items'] - 1}: held {r['held_at_loop']} (worst {r['worst_held_ms']:+.0f} ms),"
                 f" shift {spread([p['shift_ms'] for p in r['points'] if p['shift_ms'] is not None])} ms, black {r['black']},"
                 f" unreadable {r['unreadable']}, torn {r.get('torn', 0)} (left out), most missing {r['most_missing']}; elsewhere held {b['held']} of {b['frames']}"
                 f" (worst {b['worst_over_ms']:+.0f} ms), {b['out_of_step']} of {b['seconds']} seconds out of step;"
                 f" {r.get('grabber', 'grab')} {r['grabs_per_s']}/s: sure to see a hold of {r['unseen_ms']:.0f} ms or more"
                 f" and black longer than {r['grab_gap_ms']:.0f} ms at every join")
        if "PASS" in r["verdict"] and r["loops"] < ENOUGH:
            line += f"; under {ENOUGH} times round, so this PASS does not count"
    if r.get("page", {}).get("points"):
        p = page_told(r["page"]["points"])
        line += (f"; the page's own log, not the screen: excess {p['excess']} ms, last frame over by at least {p['floor']} ms,"
                 f" worst step nearby {p['near']} ms" + f", sound cut up to {p['cut']} ms" * bool(p["cut"]))
    if r.get("cpu_before", 0) >= QUIET:
        line += f"; CPUs {r['cpu_before']:.0f}% busy before the run"
    return line + (f"  [{r['reason']}]" if r.get("reason") else "")


# ---- the grab ------------------------------------------------------------------------------

def cpu_times():
    """(idle, total) processor time so far, all CPUs (GetSystemTimes; its kernel time includes idle)."""
    idle, kernel, user = ctypes.c_ulonglong(), ctypes.c_ulonglong(), ctypes.c_ulonglong()
    ctypes.windll.kernel32.GetSystemTimes(ctypes.byref(idle), ctypes.byref(kernel), ctypes.byref(user))
    return idle.value, kernel.value + user.value


def busy(since):
    """Percent of all CPUs busy since an earlier cpu_times()."""
    idle, total = cpu_times()
    return round(100 * (1 - (idle - since[0]) / max(1, total - since[1])), 1)


def primary_display():
    """((left, top, right, bottom), device name) of the primary display, in real pixels: where the
    app's window and the reference page's open."""
    from ctypes import wintypes

    class Info(ctypes.Structure):   # MONITORINFOEXW
        _fields_ = [("size", wintypes.DWORD), ("monitor", wintypes.RECT), ("work", wintypes.RECT), ("flags", wintypes.DWORD),
                    ("device", wintypes.WCHAR * 32)]
    ctypes.windll.shcore.SetProcessDpiAwareness(2)   # real pixels whatever the display's scale (refused, harmlessly, when already set)
    user = ctypes.windll.user32
    user.MonitorFromPoint.restype, user.MonitorFromPoint.argtypes = wintypes.HMONITOR, [wintypes.POINT, wintypes.DWORD]
    user.GetMonitorInfoW.argtypes = [wintypes.HMONITOR, ctypes.c_void_p]
    info = Info(size=ctypes.sizeof(Info))
    user.GetMonitorInfoW(user.MonitorFromPoint(wintypes.POINT(0, 0), 1), ctypes.byref(info))   # 1: the primary one
    r = info.monitor
    return (r.left, r.top, r.right, r.bottom), info.device


def dxgi_outputs():
    """Every display as DXGI lists it: (adapter, output, device name, (left, top, right, bottom)).
    ffmpeg counts the same way: the adapter is the number of its d3d11va device, the output is
    ddagrab's output_idx on that adapter. So the output to copy is found by where the display is."""
    from ctypes import wintypes

    class Desc(ctypes.Structure):   # DXGI_OUTPUT_DESC
        _fields_ = [("device", wintypes.WCHAR * 32), ("rect", wintypes.RECT), ("attached", wintypes.BOOL), ("rotation", ctypes.c_int),
                    ("monitor", wintypes.HMONITOR)]

    def call(obj, slot, *args):   # method number `slot` of a COM object; under 0 it failed
        table = ctypes.cast(obj, ctypes.POINTER(ctypes.POINTER(ctypes.c_void_p)))[0]
        kinds = [ctypes.c_uint if isinstance(a, int) else ctypes.c_void_p for a in args]
        return ctypes.WINFUNCTYPE(ctypes.c_long, ctypes.c_void_p, *kinds)(table[slot])(obj, *args)

    found, factory = [], ctypes.c_void_p()
    iid = (ctypes.c_ubyte * 16).from_buffer_copy(uuid.UUID("770aae78-f26f-4dba-a829-253c83d1b387").bytes_le)   # IDXGIFactory1
    if ctypes.windll.dxgi.CreateDXGIFactory1(ctypes.byref(iid), ctypes.byref(factory)) < 0:
        return found
    for a in itertools.count():
        adapter = ctypes.c_void_p()
        if call(factory, 7, a, ctypes.byref(adapter)) < 0:        # IDXGIFactory::EnumAdapters
            break
        for o in itertools.count():
            output, desc = ctypes.c_void_p(), Desc()
            if call(adapter, 7, o, ctypes.byref(output)) < 0:     # IDXGIAdapter::EnumOutputs
                break
            call(output, 7, ctypes.byref(desc))                    # IDXGIOutput::GetDesc
            call(output, 2)                                        # Release
            found.append((a, o, desc.device, (desc.rect.left, desc.rect.top, desc.rect.right, desc.rect.bottom)))
        call(adapter, 2)
    call(factory, 2)
    return found


def strip_region(width, height):
    """Where the reader's strip of the block row is on a display of this size: (x, y, width,
    height) in its pixels. The page shows the 16:9 picture as large as fits, centred, black
    around it; the row is the top ninth of the picture and the strip the middle fifth of the row."""
    scale = min(width / W, height / H)
    row = BAND * scale
    return (round((width - W * scale) / 2), round((height - H * scale) / 2 + row * STRIP_Y / CELL),
            round(W * scale), max(1, round(row * STRIP_H / CELL)))


# From the grabbed strip to the reader's 1280x16 grey, and each frame's own time printed to stderr
# as it goes by (the metadata filter prints only frames that carry a tag, so one is added).
SCALE = f"scale={SW}:{STRIP_H}:flags=area,format=gray"
STAMP = "settb=AVTB,metadata=add:key=grab:value=1,metadata=print:file='pipe\\:2':direct=1"
# Every frame as it was grabbed, with its own time: none added or dropped to even them out.
EVERY = ["-fps_mode", "passthrough", "-enc_time_base", "1:1000000"]

_grabbers = {}


def grabber(full):
    """What grabs the strip off the primary display: {"kind": 'ddagrab' or 'gdigrab', "told": the
    display and the strip in words, "source": ffmpeg's arguments and the start of its filter graph,
    each a function of the grabs a second}. `full`: the picture fills the display, else it is the
    reference page's 1280x720 window at the display's top left.

    ddagrab needs a graphics card, and the right output of the right one: found by the display's
    place on the desktop (see dxgi_outputs). A machine without falls back to gdigrab. gdigrab is
    asked for more frames than it can give, because under the desktop compositor each grab waits
    for a composed frame anyway: it then grabs as often as the compositor lets it, which is 60 a
    second on an idle desktop and can be far fewer while a video plays with no graphics card."""
    if full not in _grabbers:
        rect, device = primary_display()
        left, top, right, bottom = rect
        x, y, w, h = strip_region(right - left, bottom - top) if full else strip_region(SW, SH)
        told = f"{device} {right - left}x{bottom - top} at {left},{top}, the strip {w}x{h} at {x},{y}"
        place = OUTPUT or next(((a, o) for a, o, _, where in dxgi_outputs() if where == rect), None)
        dda = lambda fps: (["-init_hw_device", f"d3d11va=grab:{place[0]}", "-filter_hw_device", "grab"],
                           f"ddagrab=output_idx={place[1]}:framerate={fps or GRAB_FPS}:draw_mouse=0:video_size={w}x{h}:offset_x={x}:offset_y={y},"
                           "hwdownload,format=bgra,")
        gdi = lambda fps: (["-f", "gdigrab", "-framerate", str(fps or 240), "-draw_mouse", "0", "-offset_x", str(left + x),
                            "-offset_y", str(top + y), "-video_size", f"{w}x{h}", "-i", "desktop"], "[0:v]")
        tried = place and subprocess.run(["ffmpeg", "-v", "error", *dda(0)[0], "-filter_complex", dda(0)[1] + "null", "-frames:v", "1",
                                          "-f", "null", "-"], capture_output=True, text=True)
        if tried and tried.returncode == 0:
            _grabbers[full] = {"kind": "ddagrab", "told": f"ddagrab, adapter {place[0]} output {place[1]}: {told}", "source": dda}
        else:
            print("ddagrab will not open " + (f"adapter {place[0]} output {place[1]}: {tried.stderr.strip()}" if tried else f"{device}: no graphics "
                  "card lists it") + ": grabbing with gdigrab", flush=True)
            _grabbers[full] = {"kind": "gdigrab", "told": f"gdigrab: {told}", "source": gdi}
    return _grabbers[full]


def start_grab(full=False, keep=None, fps=None, source=None):
    """Start grabbing the strip: an ffmpeg whose stdout gives one 1280x16 grey frame per grab and
    whose stderr gives each frame's own time (see captures). `keep` is a file for a lossless
    recording of the strip beside it; `fps` asks for other than the usual grabs a second; `source`
    (the self-check) is ffmpeg arguments that give frames in place of the screen.

    The pipe's output is not threaded: a threaded one hands a frame on only when the next goes in.
    The grab and this script go ahead of the player for the little CPU they need."""
    g = {"kind": "made up", "told": "made-up frames", "source": lambda fps: (source, "[0:v]")} if source else grabber(full)
    args, head = g["source"](fps)
    cmd = ["ffmpeg", "-v", "error", *args, "-filter_complex", f"{head}{SCALE},{STAMP}" + (",split[strip][kept]" if keep else "[strip]"),
           "-map", "[strip]", *EVERY, "-threads", "1", "-f", "rawvideo", "-flush_packets", "1", "-"]
    if keep:   # 16 rows are under what NVENC takes, so this one small stream is libx264's
        cmd += ["-map", "[kept]", *EVERY, "-c:v", "libx264", "-preset", "ultrafast", "-qp", "0", "-y", str(keep)]
    if not source:
        kernel = ctypes.windll.kernel32
        kernel.GetCurrentProcess.restype = ctypes.c_void_p
        kernel.SetPriorityClass(ctypes.c_void_p(kernel.GetCurrentProcess()), subprocess.HIGH_PRIORITY_CLASS)
    grab = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                            creationflags=0 if source else subprocess.HIGH_PRIORITY_CLASS)
    grab.kind, grab.told, grab.stamps = g["kind"], g["told"], queue.Queue()

    def times():   # "frame:12   pts:200000  pts_time:0.2" for every frame; anything else is ffmpeg complaining
        for line in grab.stderr:
            found = re.match(rb"frame:\d+\s+pts:(-?\d+)", line)
            if found:
                grab.stamps.put(int(found.group(1)) / 1e6)
            elif not line.startswith(b"grab="):
                sys.stderr.write(line.decode(errors="replace"))
        grab.stamps.put(None)
    threading.Thread(target=times, daemon=True).start()
    return grab


def captures(grab):
    """The grabs one after another: (stamp, strip, wide). The stamp is the grabber's own time for
    that grab in seconds, as ffmpeg printed it when the frame went by: it does not depend on when
    the frame reached this script. ddagrab stamps the moment it copied the desktop, so wide is 0.
    gdigrab stamps the start of a grab that takes time, so its capture is handed on when the next
    one starts, stamped with that start, and wide is how long before it the picture may have been
    taken."""
    size, last = SW * STRIP_H, None
    while True:
        buf = grab.stdout.read(size)
        if len(buf) < size:
            return
        try:
            stamp = grab.stamps.get(timeout=10)
        except queue.Empty:
            raise SystemExit("ffmpeg gave a frame and no time for it, so nothing can be stamped: does this ffmpeg have the metadata filter?")
        if stamp is None:
            return
        if grab.kind != "gdigrab":
            yield stamp, buf, 0.0
        else:
            if last:
                yield stamp, last[1], stamp - last[0]
            last = stamp, buf


def stop_grab(grab):
    try:
        grab.stdin.write(b"q")   # q lets ffmpeg close a recording properly
        grab.stdin.close()
    except (OSError, ValueError):
        pass
    threading.Thread(target=grab.stdout.read, daemon=True).start()   # it can only end once its last frames are taken
    try:
        grab.wait(timeout=5)
    except subprocess.TimeoutExpired:
        grab.kill()


def kill_tree(process):
    """End a program this script started, and what it started: Electron is several processes."""
    if process and process.poll() is None:
        subprocess.run(["taskkill", "/PID", str(process.pid), "/T", "/F"], capture_output=True)


def grabcheck(seconds, full):
    """Grab the strip of the screen as it stands for `seconds` and say what the grab delivers:
    how often, how evenly, and so how long a hold it could miss. The gap between two grabs is
    what the verdicts stand on, and ffmpeg's pacing is not the same on every machine."""
    for a, o, device, where in dxgi_outputs():
        print(f"adapter {a} output {o}: {device} {where[2] - where[0]}x{where[3] - where[1]} at {where[0]},{where[1]}")
    grab = start_grab(full)
    print(grab.told)
    at, wide = [], []
    try:
        for t, buf, w in captures(grab):
            at.append(t)
            wide.append(w)
            read_strip(buf, ())   # the work a run does on every grab
            if t - at[0] >= seconds:
                break
    finally:
        stop_grab(grab)
    if len(at) < 3:
        raise SystemExit(f"{grab.kind} gave {len(at)} captures")
    gaps = collections.Counter(round((b - a) * 1000) for a, b in zip(at, at[1:]))
    print(f"{grab.kind}: {len(at)} captures in {at[-1] - at[0]:.1f} s, {(len(at) - 1) / (at[-1] - at[0]):.1f} a second")
    print("ms between two captures (ms: how often): " + ", ".join(f"{g}: {gaps[g]}" for g in sorted(gaps)))
    for fps in (30, 60):
        worst = collections.defaultdict(float)   # per second of the grab, the longest hold it could have missed
        for t, ms in zip(at, unseen(at, wide, 1000 / fps)):
            second = min(int(t - at[0]), seconds - 1)   # the capture that ends the grab belongs to its last second
            worst[second] = max(worst[second], ms)
        print(f"{fps} fps clip: a frame up to {max(worst.values()):.0f} ms too long could go unseen; "
              f"sure of seeing one {SURE} ms too long, as a PASS needs, in {sum(v <= SURE for v in worst.values())} of {len(worst)} seconds")
    print("(a steady 60 a second could miss one up to 67 ms too long. This is the screen as it stood: while a clip plays the grab can be slower,"
          " and every run's summary line says what it could have missed.)")


# ---- the console ---------------------------------------------------------------------------

class Console:
    """A signed-in session on a console, driven through the routes its own pages use."""

    def __init__(self, base, user, password):
        self.base = base.rstrip("/")
        self.http = urllib.request.build_opener(urllib.request.HTTPCookieProcessor())
        self.csrf = None
        self.call("/login", form={"csrf_token": re.search(r'name="csrf_token" value="([^"]+)"', self.call("/login")).group(1),
                                  "username": user, "password": password})
        signed_in = re.search(r'<meta name="csrf-token" content="([^"]+)">', self.call("/playlists"))
        if not signed_in:
            raise SystemExit(f"{self.base} did not sign {user} in")
        self.csrf = html.unescape(signed_in.group(1))

    def call(self, path, form=None, body=None, part=None):
        """GET, or POST a form or a JSON body, or PUT a part of a file. Returns the answer's text, or
        for JSON its object."""
        headers = {"x-csrf-token": self.csrf} if self.csrf else {}
        data = part
        if form is not None:
            data = urllib.parse.urlencode({**form, **({"csrf_token": self.csrf} if self.csrf else {})}).encode()
        elif body is not None:
            data, headers["content-type"] = json.dumps(body).encode(), "application/json"
        elif part is not None:
            headers["content-type"] = "application/octet-stream"
        request = urllib.request.Request(self.base + path, data=data, headers=headers, method="PUT" if part is not None else None)
        try:
            with self.http.open(request, timeout=120) as answer:
                self.url, text = answer.geturl(), answer.read().decode()
        except urllib.error.HTTPError as e:
            raise SystemExit(f"{self.base}{path}: {e.code} {e.read().decode(errors='replace')[:300]}")
        except urllib.error.URLError as e:
            raise SystemExit(f"{self.base} is not answering ({e.reason}): start the console first")
        return json.loads(text) if body is not None or part is not None else text

    def upload(self, path, sha, playlist):
        """Put a file in the library, at the end of the playlist, as the Library page's own upload does."""
        shape = json.loads(subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height:format=duration",
                                           "-of", "json", str(path)], capture_output=True, text=True, check=True).stdout)
        still = picture(path)
        init = self.call("/library/upload/init", body={
            "name": Path(path).name, "size": Path(path).stat().st_size, "sha256": sha, "media_type": "image" if still else "video",
            "duration_seconds": None if still else float(shape["format"]["duration"]), "width": shape["streams"][0]["width"],
            "height": shape["streams"][0]["height"], "playlist": str(playlist)})
        if init.get("existing"):
            return   # the library holds it already, and that call put it in the playlist
        with open(path, "rb") as f:
            for n in itertools.count(1):
                piece = f.read(init["part_size"])
                if not piece:
                    break
                self.call(f"/library/upload/{init['upload_id']}/part/{n}", part=piece)
        self.call(f"/library/upload/{init['upload_id']}/complete", body={"playlist": str(playlist)})

    def playlist(self, paths, seconds):
        """(id of a playlist holding these files in this order, its pictures for `seconds`; the
        files' sha256). Made now unless an earlier call made it: its name comes from what is in
        it, and it only gets that name once it is whole."""
        shas = [hashlib.sha256(Path(p).read_bytes()).hexdigest() for p in paths]
        title = "looptest " + hashlib.sha256(f"{shas} {seconds}".encode()).hexdigest()[:10]
        have = {html.unescape(n): int(i) for i, n in re.findall(r'<a href="/playlists/(\d+)">([^<]*)</a>', self.call("/playlists"))}
        if title not in have:
            if title + " unfinished" in have:   # an earlier call died part way
                self.call(f"/playlists/{have[title + ' unfinished']}/delete", form={})
            self.call("/playlists", form={"name": title + " unfinished"})
            have[title] = int(self.url.rsplit("/", 1)[1])
            for path, sha in zip(paths, shas):
                self.upload(path, sha, have[title])
            if any(picture(p) for p in paths):
                self.call(f"/playlists/{have[title]}/pictures", form={"duration": seconds})
            self.call(f"/playlists/{have[title]}/rename", form={"name": title})
        return have[title], shas

    def computers(self, called):
        """The Devices page's row ids of every computer or projector of that name."""
        cards = re.findall(r'id="device-(\d+)">.*?<span class="device-name">([^<]*)</span>', self.call("/devices"), re.S)
        return [int(i) for i, n in cards if html.unescape(n) == called]

    def assign(self, row, playlist):
        self.call(f"/devices/{row}/assign", form={"playlist_id": playlist})


def console_setup(site, paths, seconds, called, wait=0):
    """Put the playlist on the console and give it to every computer of that name, waiting up to
    `wait` seconds for one to register."""
    made, _ = site.playlist(paths, seconds)
    until = time.monotonic() + wait
    while not (rows := site.computers(called)) and time.monotonic() < until:
        time.sleep(2)
    for row in rows:
        site.assign(row, made)
    print(f"{site.base}: playlist {made} holds " + ", ".join(Path(p).name for p in paths) + f"; pictures for {seconds} s; "
          + (f"given to {len(rows)} computer(s) called {called}" if rows else f"no computer called {called} has registered yet: run this again when it has"))


# ---- one run -------------------------------------------------------------------------------

def electron_version(exe):
    v = Path(exe).with_name("version")
    return v.read_text().strip() if v.exists() else Path(exe).parent.name


def run(clips, method, electron, loops, out, keep=False, harness_args=(), full=False, console=None):
    """Play `clips` `loops` times round by `method` in `electron`, grab the row meanwhile, analyse.
    The reference page plays the one clip given. The app plays them all as one playlist, which is
    put on the console first: `console` is {"base", "user", "password", "name", "seconds"}.
    Writes <out>/<clip>_<method>_e<version>.json and returns the result."""
    clips, out, app = [Path(c) for c in clips], Path(out), method == "app"
    out.mkdir(parents=True, exist_ok=True)
    items = playlist(clips, console["seconds"] if app else None)
    order = Order(items)
    label = clips[0].stem + f"+{len(clips) - 1}" * (len(clips) > 1)
    stem = str(out / f"{label}_{method}_e{electron_version(electron)}")
    result = {"clip": label, "method": method, "electron": electron_version(electron), "files": [c.name for c in clips], "playlist": items}
    env, page_json, state_file = None, Path(stem + ".page.json"), Path(stem + ".state.json")
    for old in (page_json, state_file):
        old.unlink(missing_ok=True)
    if app:
        site = Console(console["base"], console["user"], console["password"])
        made, shas = site.playlist(clips, console["seconds"])
        given = set()

        def give():   # the playlist, to every computer of that name it has not gone to yet
            for row in set(site.computers(console["name"])) - given:
                site.assign(row, made)
                given.add(row)
        give()
        command = [str(electron), str(HERE / "app.js")]
        env = dict(os.environ, LOOPER_URL=site.base + "/play", LOOPTEST_STATE=str(state_file), LOOPTEST_NAME=console["name"],
                   LOOPTEST_USER=console["user"], LOOPTEST_PASSWORD=console["password"], LOOPTEST_ITEMS=",".join(shas),
                   LOOPTEST_PROFILE=str(out / f"profile-app-{re.sub(r'[^A-Za-z0-9]+', '-', console['name'])}-e{electron_version(electron)}"))
    else:
        fps, frames = probe(clips[0])
        command = [str(electron), str(HERE / "main.js"), f"--clip={clips[0]}", f"--method={method}", f"--loops={loops}",
                   f"--fps={fps}", f"--frames={frames}", f"--out={page_json}", *["--full"] * full, *harness_args]

    # Nothing else should be working the CPU: wait up to a minute for it to settle, and note
    # what it was when the run started.
    for _ in range(30):
        before = cpu_times()
        time.sleep(2)
        result["cpu_before"] = busy(before)
        if result["cpu_before"] < QUIET:
            break

    # With --keep, also a small lossless recording of the strip, to look at what was grabbed, and
    # the captures themselves, so a run can be judged again without playing it again (see judge).
    grab = start_grab(full or app, stem + ".strip.mkv" if keep else None)
    result["grabber"], result["display"] = grab.kind, grab.told
    harness, caps, tail, log = None, [], None, open(stem + ".harness.log", "w")
    # The app: wait for the playlist to be on its screen, then for a moment well inside a clip, then
    # measure until the joins asked for have gone by, and a second and a half more.
    stage, state, looked, pos, top, joins, target = "wait" if app else "measure", {}, 0, None, None, 0, loops * len(items) - 1

    def kill():
        kill_tree(harness)
        if grab.poll() is None:
            grab.kill()

    # A hung Electron or ffmpeg must not hang an unattended matrix: past the limit both are killed,
    # which ends the read below. The app gets four minutes more to register and fetch its files.
    limit = loops * order.length / 1000 + (240 if app else 60)
    watchdog = threading.Timer(limit, kill)
    watchdog.start()
    during = cpu_times()
    try:
        for t, buf, wide in captures(grab):
            v = read_strip(buf, order.index)
            if harness is None:   # the first grab is in: the screen is being watched, so play
                harness = subprocess.Popen(command, env=env, stdout=log, stderr=subprocess.STDOUT)
            if not app:
                caps.append((t, v, wide))
                if tail is None and harness.poll() is not None:
                    tail = len(caps) + 10   # the window is gone: a few more grabs, then stop
                if tail is not None and len(caps) >= tail:
                    break
                continue
            if stage == "wait":
                if t - looked >= 0.5:   # app.js writes what the page holds about once a second
                    looked = t
                    try:
                        state = json.loads(state_file.read_text())
                    except (OSError, ValueError):
                        pass
                    if state.get("device_id"):
                        give()   # it has registered: the playlist is its own from its next sync on
                    if state.get("items") == shas:
                        stage = "settle"
                continue
            if v >= 0:
                pos = order.place(v, pos)
            if stage == "settle":
                g = pos % order.frames if v >= 0 else None
                if g is None or order.due[g] >= NEAR * 1000 or not order.span[order.item[g]][0] + 1000 <= order.when[g] <= order.span[order.item[g]][1] - 1000:
                    continue
                stage, top, during = "measure", order.part(pos), cpu_times()
            if v >= 0 and order.part(pos) > top:
                if joins >= target:
                    break   # a join more than was asked for: not this run's
                joins, top = joins + order.part(pos) - top, order.part(pos)
                tail = t + 1.5 if joins >= target else None
            caps.append((t, v, wide))
            if tail is not None and t >= tail:
                break
    finally:
        timed_out = not watchdog.is_alive()
        watchdog.cancel()
        result["cpu_during"] = busy(during)
        stop_grab(grab)
        kill()
        log.close()

    if keep:
        Path(stem + ".caps.json").write_text(json.dumps(caps))
    result.update(analyse(caps, items, loops, cut=app))
    logged = Path(stem + ".harness.log").name
    if app:
        if stage != "measure" or timed_out:
            result.update(verdict="INVALID", reason="the playlist never came up on the app's screen in %d s; the page last held %s (see %s)" % (limit, state or "nothing", logged)
                          if stage == "wait" else "the playlist's frame numbers were not read off the screen: is the app's window on the primary display, with nothing over it?"
                          if stage == "settle" else "timed out after %d s with %d of %d joins seen" % (limit, joins, target))
    else:
        if page_json.exists():
            result["page"] = json.loads(page_json.read_text())
            result["electron"] = result["page"].get("electron", result["electron"])
        if timed_out or not page_json.exists() or result.get("page", {}).get("error"):
            result.update(verdict="INVALID", reason="timed out after %d s" % limit if timed_out else
                          "the harness gave no result (see %s)" % logged if not page_json.exists() else
                          "page error: %s" % result["page"]["error"])
    Path(stem + ".json").write_text(json.dumps(result, indent=1))
    print(summary(result), flush=True)
    return result


def run_all(jobs, electrons, loops, out, keep=False, harness_args=(), full=False, console=None):
    """Every (method, clips) of `jobs` under every Electron, one after the other (they share the
    screen), and a table."""
    results = []
    for electron in electrons:
        for method, clips in jobs:
            try:
                results.append(run(clips, method, electron, loops, out, keep, harness_args, full, console))
            except (Exception, SystemExit) as e:   # one broken run must not stop an unattended matrix
                results.append({"clip": Path(clips[0]).stem, "method": method, "electron": electron_version(electron),
                                "verdict": "INVALID", "reason": f"{type(e).__name__}: {e}"})
                print(summary(results[-1]), flush=True)
    heads = ("clip", "method", "Electron", "verdict", "joins", "held at a join (worst ms)", "shift ms", "black", "unreadable", "most missing",
             "held elsewhere (worst ms)", "seconds out of step elsewhere", "grabs/s", "sure to see a hold of ms", "page excess ms",
             "page: last frame over by at least ms", "page worst step nearby ms", "page sound cut ms", "reason")
    rows = ["| " + " | ".join(heads) + " |", "|---" * len(heads) + "|"]
    for r in results:
        b, page = r.get("baseline"), r.get("page", {}).get("points")
        told = page_told(page) if page else {}
        rows.append("| " + " | ".join(str(x) for x in (r["clip"], r["method"], r["electron"], r["verdict"]) + ((
            f"{r['loop_points']}/{r['loops'] * r['items'] - 1}", f"{r['held_at_loop']} ({r['worst_held_ms']:+.0f})",
            spread([p["shift_ms"] for p in r["points"] if p["shift_ms"] is not None]), r["black"], r["unreadable"], r["most_missing"],
            f"{b['held']} of {b['frames']} ({b['worst_over_ms']:+.0f})", f"{b['out_of_step']} of {b['seconds']}",
            f"{r.get('grabber', '')} {r['grabs_per_s']}", f"{r['unseen_ms']:.0f}") if b else ("",) * 10) + (
            told.get("excess", ""), told.get("floor", ""), told.get("near", ""), told.get("cut", ""), r.get("reason", ""))) + " |")
    table = "\n".join(rows)
    (Path(out) / time.strftime("matrix-%Y%m%d-%H%M%S.md")).write_text(f"# Loop test, {loops} times round, {time.strftime('%Y-%m-%d %H:%M')}\n\n{table}\n")
    print("\n" + table)


def judge(path, restamp):
    """Judge a kept run again from its captures (run --keep writes <run>.caps.json beside
    <run>.json), without playing it. `restamp` is for a run the kit kept before its stamps were
    the grabber's own: they are when each capture reached the script, which was late. The
    recording beside it (<run>.strip.mkv) holds the grabber's time for every grab, and gdigrab,
    which made them all, took its picture between that time and the next grab's. Such a run's
    captures carry no third figure (how long before its stamp the picture may have been taken),
    so it is restamped whether asked or not: its own stamps can make a frame look HELD that was
    not, and the stamp check does not always catch them.

    A run kept before the reader knew a TORN grab has its torn grabs as UNREADABLE: those are read
    again off the recording, each the recorded frame stamped where its picture may first have
    been taken."""
    stem = str(path).removesuffix(".caps.json").removesuffix(".json")
    told = json.loads(Path(stem + ".json").read_text())
    caps = [tuple(c) for c in json.loads(Path(stem + ".caps.json").read_text())]
    items = [tuple(i) for i in told.get("playlist") or [(0, told["frames"], 1 / told["fps"])]]
    kept, old = Path(stem + ".strip.mkv"), restamp or caps and len(caps[0]) < 3
    if old and not kept.exists():
        raise SystemExit(f"{kept} is missing: only the recording holds the grabber's times for this run's captures")
    if kept.exists() and (old or any(c[1] == UNREADABLE for c in caps)):
        times = sorted(float(x) for x in subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "packet=pts_time",
                                                         "-of", "csv=p=0", str(kept)], capture_output=True, text=True, check=True).stdout.split())
        if old:
            caps = [(b, c[1], b - a) for c, a, b in zip(caps, times, times[1:])]
        grabs = {bisect.bisect_left(times, c[0] - c[2] - 0.001): k for k, c in enumerate(caps) if c[1] == UNREADABLE}
        grabs = {i: k for i, k in grabs.items() if i < len(times) and abs(times[i] - caps[k][0] + caps[k][2]) < 0.001}
        if grabs:
            numbers = Order(items).index
            # fatal: grabs a moment apart share a millisecond in a ddagrab recording, and ffmpeg
            # complains of each such pair while it still passes every frame on.
            with subprocess.Popen(["ffmpeg", "-v", "fatal", "-i", str(kept), "-fps_mode", "passthrough", "-f", "rawvideo", "-pix_fmt", "gray", "-"],
                                  stdout=subprocess.PIPE) as raw:
                for i in range(max(grabs) + 1):
                    buf = raw.stdout.read(SW * STRIP_H)
                    if i in grabs and len(buf) == SW * STRIP_H:
                        t, _, wide = caps[grabs[i]]
                        caps[grabs[i]] = (t, read_strip(buf, numbers), wide)
                raw.kill()
    result = {k: told[k] for k in ("clip", "method", "electron", "grabber") if k in told}
    result.update(analyse(caps, items, told["loops"], cut=told.get("method") == "app"))
    print(summary(result), flush=True)
    return result


# ---- self-check ----------------------------------------------------------------------------

def selfcheck(clips_folder):
    """The reader and the analyser on made-up captures, the grab's stamps on made-up frames, then
    the clip round trip. No screen."""
    every, size = range(1 << BITS), SW * STRIP_H

    def strip(pattern):
        return b"".join(bytes([255 * on]) * CELL for on in pattern) * STRIP_H

    assert read_strip(strip(blocks(0)), range(300)) == 0
    assert read_strip(strip(blocks(299)), range(300)) == 299
    assert read_strip(strip(blocks(1234)), every) == 1234
    assert read_strip(strip(blocks(300)), range(300)) == UNREADABLE          # a number the clip does not have
    assert read_strip(strip(blocks(300)), {300: 0}) == 300                   # and one a playlist does
    assert read_strip(bytes(size), range(300)) == BLACK
    assert read_strip(b"\xff" * size, range(300)) == UNREADABLE              # a white frame fails the black markers
    assert read_strip(b"\x80" * size, range(300)) == UNREADABLE
    flipped = blocks(77)
    flipped[5] ^= 1
    assert read_strip(strip(flipped), range(300)) == UNREADABLE              # one wrong block fails the parity

    # A grab taken as the screen changed: the rows of one frame over the next's (or between them, as
    # gdigrab's real ones are), and a row that mixes the two. Rows of any other two do not pass.
    def bands(*parts):   # (frame number, or None for black; rows) for each band, top down
        return b"".join(strip(blocks(n))[:SW * k] if n is not None else bytes(SW * k) for n, k in parts)
    assert read_strip(bands((7, 8), (8, 8)), range(300)) == TORN
    assert read_strip(bands((255, 8), (254, 5), (255, 3)), range(300)) == TORN
    assert read_strip(bands((299, 8), (0, 8)), range(300)) == TORN                # the loop point
    mixed = bytes((a + b) // 2 for a, b in zip(bands((7, 1)), bands((8, 1))))
    assert read_strip(bands((7, 7)) + mixed + bands((8, 8)), range(300)) == TORN
    assert read_strip(bands((7, 8), (9, 8)), range(300)) == UNREADABLE          # 9 does not follow 7
    assert read_strip(bands((7, 8), (None, 8)), range(300)) == UNREADABLE       # nor is black a frame
    assert read_strip(bands((7, 6), (None, 4), (8, 6)), range(300)) == UNREADABLE   # nor black between them a mix

    # The row off a full screen of any size. The page scales the picture to the display, the grab
    # cuts the strip out where strip_region says and scales it to the reader's 1280: every number
    # must still read, on wide, narrow, upright and odd-sized displays.
    assert strip_region(1920, 1080) == (0, 48, 1920, 24) and strip_region(SW, SH) == (0, STRIP_Y, SW, STRIP_H)
    assert strip_region(1024, 768) == (0, 122, 1024, 13) and strip_region(1080, 1920) == (0, 683, 1080, 14)
    assert strip_region(3440, 1440) == (440, 64, 2560, 32), strip_region(3440, 1440)   # black at the sides, not above
    rows = b"".join(b"".join(bytes([255 * on]) * BLOCK for on in blocks(n)) * 4 for n in every)
    for width, height in ((1920, 1080), (2560, 1440), (3840, 2160), (1366, 768), (1024, 768), (1080, 1920), (800, 600)):
        _, _, w, h = strip_region(width, height)
        raw = subprocess.run(["ffmpeg", "-v", "error", "-f", "rawvideo", "-pix_fmt", "gray", "-s", f"{W}x4", "-i", "-", "-vf", f"scale={w}:{h},{SCALE}",
                              "-f", "rawvideo", "-"], input=rows, capture_output=True, check=True).stdout
        assert [read_strip(raw[i:i + size], every) for i in range(0, len(raw), size)] == list(every), (width, height)

    def steady(rate=60, phase=0.5):
        return ((i + phase) / rate for i in itertools.count())

    def ticks(phase=0.2):
        """ffmpeg's 60 a second as Windows paces it: each grab on the first 1/64 s timer tick at
        or after its time, so they come 15.6 ms apart and four times a second 31 ms."""
        return ((-(-i * 64 // 60) + phase) / 64 for i in itertools.count())

    def show(items, change=lambda loop, n: None, loops=3, at=None):
        """Made-up captures of a made-up screen playing the playlist `items`, at the times `at`
        gives (a steady 60 a second unless given). `change(loop, number)` gives the seconds one
        frame stays up instead of its own (0: never shown), or a list of (what shows, seconds),
        or None."""
        frames = [(n, seconds) for first, count, seconds in items for n in range(first, first + count)]
        shows = [(BLACK, 20 / 60), (frames[0][0], 9 / 60)]         # the window opens black, then sits on the first frame
        for loop in range(loops):
            for n, seconds in frames:
                c = change(loop, n)
                shows += [(n, seconds)] if c is None else c if isinstance(c, list) else [(n, c)]
        shows += [(frames[-1][0], 12 / 60), (UNREADABLE, 0.5)]     # the last frame stays up, then the desktop shows
        if callable(at):   # a grab that follows the screen: given when it changes
            at = at(list(itertools.accumulate(seconds for _, seconds in shows)))
        caps, k, end = [], 0, shows[0][1]
        for t in at or steady():
            while end <= t and k + 1 < len(shows):
                k += 1
                end += shows[k][1]
            if end <= t:
                break
            caps.append((t, shows[k][0]))
        return caps

    def one(fps, frames):
        return [(0, frames, 1 / fps)]

    def play(fps, frames, *a, **k):   # one clip that loops is the playlist of one item
        return show(one(fps, frames), *a, **k)

    def clip(caps, fps, frames, loops):
        return analyse(caps, one(fps, frames), loops)

    def only(where, seconds):
        return lambda loop, n: seconds if (loop, n) in where else None

    def verdict(*a, **k):
        fps, frames = a[:2]
        return clip(play(*a, **k), fps, frames, k.get("loops", 3))["verdict"]

    f = 1 / 30
    clean = clip(play(30, 300), 30, 300, 3)
    assert clean["verdict"] == "PASS" and clean["loop_points"] == 2 and clean["baseline"]["held"] == 0, clean
    assert clean["points"][0]["gap_ms"] == 0 and clean["points"][0]["missing"] == [] and clean["grabs_per_s"] == 60, clean
    assert clean["unseen_ms"] == 66.7 and clean["points"][0]["shift_ms"] == 0 and clean["baseline"]["seconds"] == 27, clean
    hold = clip(play(30, 300, only({(0, 299)}, 8 / 60)), 30, 300, 3)                # six captures too long
    assert hold["verdict"] == "FAIL" and hold["points"][0]["held"] == [[299, 8, 100.0]] and hold["points"][0]["excess_ms"] == 100, hold
    assert hold["points"][0]["shift_ms"] == 100 and hold["points"][1]["held"] == [], hold
    black = clip(play(30, 300, only({(1, 299)}, [(299, f), (BLACK, 1 / 60)])), 30, 300, 3)
    assert black["verdict"] == "FAIL" and black["points"][1]["black"] == 1, black
    middle = clip(play(30, 300, only({(1, 150)}, 8 / 60)), 30, 300, 3)              # the machine's own stall, loop points clean
    assert middle["verdict"] == "PASS, BASELINE DIRTY" and middle["baseline"]["held"] == 1 and middle["baseline"]["held_at"][0][1:] == [150, 100.0], middle
    again = clip(play(30, 300, lambda loop, n: 8 / 60 if n == 150 else None), 30, 300, 3)   # the same frame every time: the clip or the player
    assert middle["baseline"]["recurring"] == [] and again["baseline"]["recurring"] == [150] and "frames [150]" in again["reason"], again
    # A stall still on screen as the next second opens is out of step in that second too, as one
    # still on screen as a join's second opens is at the join: else the joins catch more of the
    # machine's own stalls than the seconds they are weighed against, and stand out by luck.
    across = clip(play(30, 300, only({(1, 164)}, 8 / 60)), 30, 300, 3)
    assert across["baseline"]["out_of_step"] == 2 and across["baseline"]["held"] == 1 and middle["baseline"]["out_of_step"] == 1, across
    assert verdict(30, 300, only({(0, 1)}, 5 / 30)) == "PASS"                       # the clip getting going is not the baseline
    assert verdict(30, 300, loops=4) == "PASS" and clip(play(30, 300), 30, 300, 4)["verdict"] == "INVALID"   # four loops asked, three played
    assert clip([(i / 60, BLACK) for i in range(50)], 30, 300, 3)["verdict"] == "INVALID"
    # The grab gets nothing for most of the half second before a join: the time across it can not
    # be told, so the join is not clean, whatever kept the grab from it. A shorter gap that leaves
    # three frames a side only makes the grab too slow there to be sure.
    blind = clip([c for c in play(30, 300) if not 10.0 < c[0] < 10.47], 30, 300, 3)
    assert blind["verdict"] == "FAIL" and blind["reason"] == "at 1 of 2 joins: 1 with too few frames to tell the time across", blind
    assert clip([c for c in play(30, 300) if not 10.05 < c[0] < 10.45], 30, 300, 3)["verdict"] == "BASELINE DIRTY"
    # The app is measured from well inside a clip to a second and a half after its last join, and
    # plays on when the grab stops: black or a frozen frame at the end of that is the player too.
    def app(change=lambda loop, n: None):
        return analyse([c for c in play(30, 300, change) if 3 < c[0] < 21.98], one(30, 300), 3, cut=True)
    assert app()["verdict"] == "PASS" and app(only({(2, 40)}, 2 * f))["verdict"] == "PASS"
    died = app(lambda loop, n: [(BLACK, f)] if loop == 2 and n >= 9 else None)
    assert died["verdict"] == "FAIL" and died["reason"].startswith("12 BLACK captures at a join"), died
    frozen = app(only({(2, 9)}, 30))
    assert frozen["verdict"] == "FAIL" and frozen["points"][1]["held"][0][0] == 9, frozen
    # A frame frozen to the end from 0.67 s after the last join is past that join's own second: the
    # seconds after it, to where the grab stopped, are the baseline's, and it is HELD there.
    assert app(only({(2, 20)}, 30))["verdict"] == "PASS, BASELINE DIRTY"
    # A frame number going backwards away from the joins is the player too: an old frame flashed up,
    # or the last 0.67 s played again before every loop point, just outside the join's own second.
    back = clip(play(30, 300, only({(1, 200)}, [(200, f), (197, f)])), 30, 300, 3)
    assert back["verdict"] == "FAIL" and back["reason"] == "1 frames out of order", back
    replay = clip(play(30, 300, lambda loop, n: [(299, f)] + [(m, f) for m in range(280, 300)] if n == 299 and loop < 2 else None), 30, 300, 3)
    assert replay["verdict"] == "FAIL, BASELINE DIRTY" and replay["out_of_order_at_loop"] == 0 and replay["baseline"]["out_of_order"] == 2, replay
    # And in the first half second of play, which is neither a join's second nor the baseline's.
    first = clip(play(30, 300, only({(0, 8)}, [(8, 1 / 60), (5, 1 / 60), (8, f - 1 / 60)])), 30, 300, 3)
    assert first["verdict"] == "FAIL" and first["reason"] == "1 frames out of order", first

    # The loop point as a whole. A player makes a late frame's time up by leaving frames out, so
    # the frame is HELD and nothing is lost; a swap that comes late or early loses or jumps
    # time with no frame HELD, and that fails just the same.
    made_up = clip(play(30, 300, lambda loop, n: 4 * f if (loop, n) == (0, 299) else 0 if (loop, n) in {(1, 0), (1, 1), (1, 2)} else None), 30, 300, 3)
    assert made_up["verdict"] == "FAIL" and made_up["points"][0]["held"] == [[299, 8, 100.0]] and made_up["points"][0]["shift_ms"] == 0, made_up
    assert made_up["points"][0]["skipped_start"] == [0, 1, 2] == made_up["points"][0]["missing"], made_up
    jump = clip(play(30, 300, lambda loop, n: 0 if loop and 1 <= n <= 4 else None), 30, 300, 3)   # frame 0 shown, then 1 to 4 left out
    assert jump["verdict"] == "FAIL" and jump["points"][0]["missing"] == [1, 2, 3, 4] and jump["points"][0]["shift_ms"] == -133.3, jump
    assert jump["held_at_loop"] == 0 and jump["points"][0]["skipped_start"] == [], jump
    assert verdict(30, 300, lambda loop, n: 0 if (n >= 297 and loop < 2) or (n <= 2 and loop) else None) == "FAIL"   # three left out either side
    assert verdict(30, 300, lambda loop, n: 2 * f if (n == 299 and loop < 2) or (n == 0 and loop) else None) == "FAIL"   # two frames 33 ms long each: 67 lost
    assert verdict(30, 300, only({(0, 299), (1, 299)}, 2 * f)) == "PASS"                # one frame 33 ms too long is not more than 33
    flicker = clip(play(30, 300, only({(0, 299)}, [(299, f), (0, f), (299, f)])), 30, 300, 3)
    assert flicker["verdict"] == "FAIL" and flicker["loop_points"] == 2 and flicker["points"][0]["back"] == 1, flicker
    flash = clip(play(30, 300, lambda loop, n: [(0, f), (BLACK, 2 / 60)] if loop and n == 0 else 8 / 60 if (loop, n) == (1, 150) else None), 30, 300, 3)
    assert flash["verdict"] == "FAIL, BASELINE DIRTY" and "BLACK" in flash["reason"], flash   # black is the loop's doing on any machine

    # A last frame frozen so long that it came up before the join's own second opened: it is still
    # the join's, not the baseline's, whether the time is lost or made up by leaving frames out,
    # and so is the frame before the last.
    for freeze in (0.6, 3):
        for stuck in (299, 298):
            for skip in (0, round(freeze * 30)):
                frozen = clip(play(30, 300, lambda loop, n: f + freeze if n == stuck and loop < 2 else 0 if loop and n < skip else None), 30, 300, 3)
                assert frozen["verdict"] == "FAIL" and frozen["held_at_loop"] == 2 and frozen["baseline"]["held"] == 0, (freeze, stuck, skip, frozen)
                assert frozen["baseline"]["out_of_step"] == 0 and "2 frames HELD" in frozen["reason"], (freeze, stuck, skip, frozen)

    # A stutter the player makes up again inside the half second: k frames each 33 ms too long, then
    # as much time of frames left out. The last of them gives way k x 33 ms past its time: two or
    # more fail, after the join or before it, at 30 and 60 fps. One is the 33 ms allowed.
    def stutter(k, fps=30, frames=300, lead=0, over=f):
        gone = round(k * over * fps)
        long, left = (range(frames - k, frames), range(gone)) if lead else (range(k), range(k, k + gone))
        return lambda loop, n: 1 / fps + over if n in long and (loop < 2 if lead else loop) else 0 if n in left and loop else None
    for k, want in ((1, "PASS"), (2, "FAIL"), (3, "FAIL"), (6, "FAIL")):
        assert verdict(30, 300, stutter(k)) == want and verdict(60, 600, stutter(k, 60, 600)) == want, (k, want)
        assert verdict(30, 300, stutter(k, lead=1)) == want, (k, want)
    # Four or five 60 fps frames each a refresh too long: the last gives way 67 or 83 ms past its time.
    for lead in (0, 1):
        for phase in (0.03, 0.52, 0.97):
            for k in (4, 5):
                got = clip(play(60, 600, stutter(k, 60, 600, lead, 1 / 60), at=steady(60, phase)), 60, 600, 3)
                assert got["verdict"] == "FAIL" and got["points"][0]["lag_ms"] == round(k * 1000 / 60, 1), (k, lead, phase, got)
    # On ffmpeg's timer ticks the same four, just before a join, read only 57 ms off, proven with 7 ms
    # to spare. A stutter of 67 ms must fail wherever the grab can prove it: a floor of 60 would let
    # this one pass.
    assert verdict(60, 600, stutter(4, 60, 600, 1, 1 / 60), at=ticks(0.3)) == "FAIL"
    # ddagrab here waits for the desktop to change and grabs it at once: two captures a moment after
    # each change, and one more a refresh or two later while nothing changes, as the trial's stamps
    # show. A frame came up just before its first capture, not half way from the capture before, so
    # a frame that follows a long one looks up to half a gap early. The stutters fail all the same,
    # wherever the long frame's last capture is close enough to the change to prove them.
    def locked(dup):
        def times(ends):
            out = []
            for a, b in zip(ends, ends[1:]):
                if b > a:
                    out += [a + 0.0005, a + 0.0015] + list(itertools.takewhile(lambda t: t < b - 0.002, (a + i * dup for i in itertools.count(1))))
            return out
        return times
    for dup in (1 / 60, 1 / 30):
        for lead in (0, 1):
            got = clip(play(60, 600, stutter(5, 60, 600, lead, 1 / 60), at=locked(dup)), 60, 600, 3)
            assert got["verdict"] == "FAIL" and got["points"][0]["lag_ms"] >= BEHIND, (dup, lead, got)
            assert verdict(30, 300, stutter(3, lead=lead), at=locked(dup)) == "FAIL", (dup, lead)
        assert verdict(60, 600, at=locked(dup)) == "PASS" and "FAIL" not in verdict(30, 300, only({(0, 299), (1, 299)}, 2 * f), at=locked(dup)), dup
        # Ahead as well: frames 1 to 4 left out, and the 67 ms made up again by the next two, each 33 ms
        # too long, which is allowed. No frame is HELD and the time across the join is kept: only frame 5
        # coming up 67 ms early tells it.
        assert verdict(60, 600, lambda loop, n: 0 if loop and 1 <= n <= 4 else 3 / 60 if loop and n in (5, 6) else None, at=locked(dup)) == "FAIL", dup
    for lead in (0, 1):
        assert verdict(30, 300, stutter(2, lead=lead), at=locked(1 / 60)) == "FAIL" == verdict(60, 600, stutter(4, 60, 600, lead, 1 / 60), at=locked(1 / 60)), lead
    # A grab in pairs that fall anywhere is not locked to the screen: a new frame shows up to a whole
    # gap after it came up, and the 33 ms allowed must not fail for that.
    for phase in range(7):
        pairs = itertools.chain.from_iterable((t, t + 0.001) for t in (phase / 300 + i * 0.0323 for i in itertools.count()))
        assert verdict(30, 300, only({(0, 299), (1, 299)}, 2 * f), at=pairs) == "PASS", phase

    # The grab's pacing. One frame's time too long (33 ms) at every loop point must never fail and
    # two (67 ms) always must, at 30 and 60 fps, however the captures fall: steady at 60, 90, 144
    # and 240 a second and on ffmpeg's timer ticks, each at five places in the gap between two.
    # The stutter of four frames must fail at every one of them too.
    paces = (lambda p: steady(60, p), lambda p: steady(90, p), lambda p: steady(144, p), lambda p: steady(240, p), ticks)
    phases = (0.03, 0.27, 0.52, 0.76, 0.97)
    for fps in (30, 60):
        for pace in paces:
            for phase in phases:
                for over, want in ((1 / 30, "PASS"), (2 / 30, "FAIL")):
                    got = clip(play(fps, fps * 10, lambda loop, n: 1 / fps + over if n == fps * 10 - 1 and loop < 5 else None, 6, pace(phase)), fps, fps * 10, 6)
                    assert got["verdict"] == want and sum(bool(w["out_ms"]) for w in got["points"]) == 5 * (want == "FAIL"), (fps, phase, over, got)
                got = clip(play(fps, fps * 10, stutter(4, fps, fps * 10), 6, pace(phase)), fps, fps * 10, 6)
                assert got["verdict"] == "FAIL" and sum(bool(w["lag_ms"]) for w in got["points"]) == 5, (fps, phase, got)
    # What the summary says a run is sure to see must hold: a hold of the last frame that the player
    # makes up, 34 to 66 ms long, passes at no pace and no phase unless it is under that figure.
    for pace in paces:
        for phase in phases:
            for over in range(34, 67, 4):
                got = clip(play(30, 300, lambda loop, n: f + over / 1000 if n == 299 and loop < 2 else 0 if loop and n == 0 else
                                2 * f - over / 1000 if loop and n == 1 else None, at=pace(phase)), 30, 300, 3)
                assert got["verdict"] == "FAIL" or over <= got["unseen_ms"] + 0.05, (phase, over, got)
    # A grab that only manages 20 a second: no frame may look held for that, a real hold must
    # still fail, and without one the run is not a pass, because a shorter hold could hide.
    slow = clip(play(30, 300)[::3], 30, 300, 3)
    assert slow["verdict"] == "BASELINE DIRTY" and slow["baseline"]["held"] == 0 and "too slow" in slow["reason"] and slow["unseen_ms"] == 116.7, slow
    slow_hold = clip(play(30, 300, only({(0, 299)}, 14 / 60))[::3], 30, 300, 3)
    assert slow_hold["verdict"] == "FAIL" and slow_hold["points"][0]["held"][0][0] == 299, slow_hold
    # 60 fps from a clock that is not the display's: a frame seen twice or not at all is normal,
    # a frame up for five captures' time is not.
    assert verdict(60, 600, at=steady(59.9)) == "PASS"
    fast = clip(play(60, 600, only({(1, 0)}, 5 / 60), at=steady(59.9)), 60, 600, 3)
    assert fast["verdict"] == "FAIL" and fast["points"][0]["held"][0][:2] == [0, 5], fast
    # Two refreshes too many seen in five captures: a grab a little uneven fits a fifth capture into
    # four refreshes (here the one after the last frame comes 0.5 ms early). Still the 33 ms allowed.
    fifth = [(i + 0.02) / 60 - 0.0005 * (i % 600 == 31) for i in range(2000)]
    allowed = clip(play(30, 300, lambda loop, n: 2 * f if n == 299 and loop < 2 else 0 if loop and n == 0 else None, at=fifth), 30, 300, 3)
    assert allowed["verdict"] == "PASS" and [p["runs"][7][:2] for p in allowed["points"]] == [[299, 5]] * 2, allowed

    # The stamps. A grab that is slow and uneven (16 to 62 ms from one capture to the next, as a
    # machine with no graphics card gives) on a loop with nothing wrong. With each capture's own
    # time nothing is HELD and the run only says the grab was too slow. With the time of the
    # capture one, two or three after it, as a threaded pipe stamps them, frames look HELD: the
    # run must see that its stamps are late and be INVALID.
    pace = random.Random(1)
    uneven = list(itertools.accumulate(pace.uniform(0.016, 0.062) for _ in range(3000)))
    true = play(30, 300, loops=10, at=uneven)
    own = clip(true, 30, 300, 10)
    assert own["verdict"] == "BASELINE DIRTY" and "too slow" in own["reason"] and own["held_at_loop"] == 0 == own["baseline"]["held"], own
    for behind in (1, 2, 3):
        late = clip([(later[0], now[1]) for now, later in zip(true, true[behind:])], 30, 300, 10)
        assert late["verdict"] == "INVALID" and "stamps are late" in late["reason"] and late["stamp_fit_ms"][behind] == min(late["stamp_fit_ms"]), late
    # A run kept before the stamps were the grabber's own: its captures carry no third figure, and
    # their times are when each reached the script. A read held up at a join makes the last frame
    # before it look HELD, and the stamp check can not tell. judge takes the times from the run's
    # recording then, asked or not (gdigrab's: each grab's picture from between two of its times).
    def kept_run(told, caps, grabs=None, pairs=False):
        """judge on a run as run --keep leaves it: what it was told, its captures and, given what
        each grab saw, its recording (a grab every 1/60 s), in a folder of its own. With `pairs`
        every fourth grab of the recording has the time of the one before, as two of ddagrab's a
        moment apart share a millisecond, and judge runs as the command does: its line, and
        anything else it printed."""
        with tempfile.TemporaryDirectory() as folder:
            stem = os.path.join(folder, "kept")
            Path(stem + ".json").write_text(json.dumps(told))
            Path(stem + ".caps.json").write_text(json.dumps(caps))
            if grabs:
                subprocess.run(["ffmpeg", "-v", "error", "-f", "rawvideo", "-pix_fmt", "gray", "-s", f"{SW}x{STRIP_H}", "-framerate", "60", "-i", "-",
                                *["-vf", r"setpts=N-eq(mod(N\,4)\,1)", "-fps_mode", "passthrough"] * pairs,
                                "-c:v", "libx264", "-preset", "ultrafast", "-qp", "0", "-y", stem + ".strip.mkv"], input=b"".join(grabs), check=True)
            if pairs:
                done = subprocess.run([sys.executable, __file__, "judge", stem + ".caps.json"], capture_output=True, text=True,
                                      creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
                return done.stdout, done.stderr
            out, sys.stdout = sys.stdout, io.StringIO()   # judge prints its summary line
            try:
                return judge(stem + ".caps.json", False)
            finally:
                sys.stdout = out

    def grab(v):
        return strip(blocks(v)) if v >= 0 else bytes(size) if v == BLACK else b"\x80" * size

    seen = play(30, 300)
    looped = {"clip": "made-up", "method": "loop", "loops": 3, "fps": 30, "frames": 300}
    kept = [(seen[633][0] + (i - 628) / 5000 if 628 <= i < 633 else t + 0.002, v) for i, (t, v) in enumerate(seen)]
    as_kept = clip(kept, 30, 300, 3)
    assert as_kept["verdict"] == "FAIL" and as_kept["points"][0]["held"][0][0] == 299, as_kept
    rejudged = kept_run(looped, kept, [grab(v) for _, v in kept + kept[-1:]])
    assert "FAIL" not in rejudged["verdict"] and rejudged["held_at_loop"] == 0 and rejudged["captures"] == as_kept["captures"], rejudged
    # A run kept before the reader knew a torn grab, its stamps as the captures came or the
    # grabber's own (gdigrab's: the next grab's start, the picture up to 1/60 s before it): a grab
    # torn between two frames 2.5 s before a join read UNREADABLE and failed the run. judge reads
    # it again off the recording.
    pictures = [grab(v) for _, v in seen + seen[-1:]]
    pictures[480] = bands((seen[480][1], 8), (seen[480][1] + 1, 8))
    for caps in ([(t + 0.002, v) for t, v in seen], [((i + 1) / 60, v, 1 / 60) for i, (_, v) in enumerate(seen)]):
        caps[480] = (*caps[480][:1], UNREADABLE, *caps[480][2:])
        mended = kept_run(looped, caps, pictures)
        assert clip(caps, 30, 300, 3)["verdict"] == "FAIL" and "FAIL" not in mended["verdict"] and mended["torn"] == 1, mended
    # And off a recording in which grabs share a millisecond, as ddagrab's do: judge prints its line
    # and nothing else, where ffmpeg used to complain of every such pair it read.
    line, said = kept_run(looped, caps, pictures, pairs=True)
    assert not line.startswith("FAIL") and "torn 1 (left out)" in line and not said, (line, said[:300])
    # A kept app run is judged as the run judged it: to where the grab stopped, black from a second
    # after its last join to the end included.
    dark_end = [(t, v, 0.0) for t, v in play(30, 300, lambda loop, n: [(BLACK, f)] if loop == 2 and n >= 30 else None) if 3 < t < 21.98]
    app_kept = kept_run({"clip": "made-up", "method": "app", "loops": 3, "playlist": one(30, 300)}, dark_end)
    assert app_kept["verdict"] == "FAIL" and clip(dark_end, 30, 300, 3)["verdict"] == "PASS", app_kept
    # A grabber that takes time over a grab: the picture was taken somewhere in the 16.7 ms before
    # its stamp. A frame up 100 ms is six captures; they prove 83 ms on screen if each is the moment
    # of its stamp, and only 67 if not, which is not HELD, and the 67 ms lost across the join are
    # not proven either. So that run passes, and says what it could have missed: up to 100 ms. The
    # stamp of the capture before is no late stamp.
    took = [(t, v, 1 / 60) for t, v in play(30, 300, only({(0, 299)}, 6 / 60))]
    quick, wide = clip([c[:2] for c in took], 30, 300, 3), clip(took, 30, 300, 3)
    assert quick["verdict"] == "FAIL" and quick["points"][0]["held"] == [[299, 6, 66.7]] and quick["unseen_ms"] == 66.7, quick
    assert "time lost" in quick["reason"] and quick["points"][0]["shift_proven_ms"] == 50, quick
    assert wide["verdict"] == "PASS" and wide["points"][0]["held"] == [] and wide["points"][0]["shift_proven_ms"] == 33.3 and wide["unseen_ms"] == 100, wide
    # Nor is it sure to see black shorter than two grabs: the picture before it can be from the
    # start of its grab, and the one after from the end of the next.
    assert quick["grab_gap_ms"] == 16.7 and wide["grab_gap_ms"] == 33.3 and "black longer than 33 ms" in summary(wide), wide
    shifted = clip([(later[0], now[1], later[0] - now[0]) for now, later in zip(true, true[1:])], 30, 300, 10)
    assert shifted["verdict"] == "BASELINE DIRTY" and shifted["baseline"]["held"] == 0, shifted
    # gdigrab's captures: each handed on when the next grab starts, with that start as its stamp.
    fake = types.SimpleNamespace(kind="gdigrab", stdout=io.BytesIO(b"".join(strip(blocks(n)) for n in (5, 6, 7))), stamps=queue.Queue())
    for stamp in (0.0, 0.04, 0.07, None):
        fake.stamps.put(stamp)
    assert [(t, read_strip(buf, every), round(w, 3)) for t, buf, w in captures(fake)] == [(0.04, 5, 0.04), (0.07, 6, 0.03)]

    # A dirty baseline: like with like, the seconds at the loop points against all the others.
    def stalls(every, hitch=lambda loop: 0):
        """A machine that holds a frame 100 ms too long every `every` frames by itself, and a loop
        that holds its last frame `hitch(loop)` seconds too long."""
        return lambda loop, n: f + hitch(loop) if n == 299 and hitch(loop) else f + 0.1 if (loop * 300 + n) % every == every // 3 else None

    assert verdict(30, 300, stalls(54), loops=12) == "BASELINE DIRTY"                                   # stalls land on loop points as on any second
    assert verdict(30, 300, stalls(54, lambda loop: 0.15), loops=12) == "FAIL, BASELINE DIRTY"          # a 150 ms hitch stands out all the same
    assert verdict(30, 300, stalls(54, lambda loop: 0.1), loops=3) == "BASELINE DIRTY"                  # two loop points no worse than the machine: no telling
    # But a frame number going backwards at a join is the loop's doing, however busy the machine.
    assert verdict(30, 300, lambda loop, n: [(299, f), (0, f), (299, f)] if (loop, n) == (6, 299) else stalls(54)(loop, n), loops=12) == "FAIL, BASELINE DIRTY"
    # One freak stall elsewhere does not hide a hitch, at every loop point or at 5 of 11.
    assert verdict(30, 300, stalls(1000, lambda loop: 0.15), loops=4) == "FAIL, BASELINE DIRTY"
    assert verdict(30, 300, stalls(3001, lambda loop: 0.15 * (loop % 2)), loops=12) == "FAIL, BASELINE DIRTY"
    # Four stalls of the machine's own in 30 times round, two of which happen to land in a loop
    # point's second: by luck alone that is 1 chance in 21, not the 1 in 100 that blames the loop.
    luck = clip(play(30, 300, only({(3, 5), (17, 5), (8, 150), (22, 150)}, f + 0.1), loops=30), 30, 300, 30)
    assert luck["verdict"] == "BASELINE DIRTY" and luck["baseline"]["out_of_step"] == 2 and "at 2 of 29 joins" in luck["reason"], luck
    assert not stands_out(2, 29, 2, 270) and not stands_out(2, 29, 1, 270) and stands_out(3, 29, 1, 270) and stands_out(11, 11, 60, 108)
    # An unreadable capture elsewhere is told beside what a loop point is blamed for. A torn one is
    # left out, as if that grab had not been taken: what the grab could miss is worked out without it.
    tears = clip(play(30, 300, lambda loop, n: [(n, f / 2), (UNREADABLE, f / 2)] if n == 150 or (loop, n) == (1, 5) else None), 30, 300, 3)
    assert tears["verdict"] == "FAIL" and tears["reason"] == "at 1 of 2 joins: 1 UNREADABLE captures; 3 UNREADABLE captures elsewhere", tears
    rips = play(30, 300, lambda loop, n: [(n, f / 2), (TORN, f / 2)] if n == 150 or (loop, n) == (1, 5) else None)
    ripped = clip(rips, 30, 300, 3)
    assert ripped["verdict"] == "PASS" and ripped["torn"] == 4 and dict(ripped, torn=0) == clip([c for c in rips if c[1] != TORN], 30, 300, 3), ripped

    # A playlist: three clips whose numbers never overlap (30, 60 and 30 fps) and a picture for 5
    # seconds, three times round. Every join is judged as a loop point is.
    four = [(0, 300, f), (300, 600, 1 / 60), (900, 300, f), (1200, 1, 5)]
    order = Order(four)
    assert (order.frames, order.place(1200, 0), order.place(0, 1200), order.part(1201), order.part(2402)) == (1201, -1, 1201, 4, 8)
    assert round(order.length) == 35000 and round(order.time(1201 + 300)) == 45000 and order.span[3] == (order.when[1200], order.length)
    whole = analyse(show(four), four, 3)
    assert whole["verdict"] == "PASS" and whole["loop_points"] == 11 and whole["unseen_ms"] == 66.7 and whole["baseline"]["held"] == 0, whole
    assert [(p["from"], p["to"], p["last_frame"], p["first_frame"], p["shift_ms"]) for p in whole["points"][:4]] == [
        (1, 2, 299, 300, 0), (2, 3, 899, 900, 0), (3, 4, 1199, 1200, 0), (4, 1, 1200, 0, 0)], whole["points"][:4]
    assert analyse(show(four), four, 4)["verdict"] == "INVALID"                         # four times round asked, three played
    # A picture stays up for its seconds: 100 ms more is the picture HELD at the join it leaves by
    # (and at the one it came up at), 200 ms fewer is time jumped.
    longer = analyse(show(four, lambda loop, n: 5.1 if n == 1200 and loop < 2 else None), four, 3)
    assert longer["verdict"] == "FAIL" and longer["points"][3]["held"] == [[1200, 306, 100.0]] and longer["points"][3]["shift_ms"] == 100, longer
    assert longer["reason"] == "at 4 of 11 joins (3>4: 2, 4>1: 2): 2 frames HELD (worst +100 ms), time lost (+) or jumped (-) at 2 (worst +100 ms)", longer
    shorter = analyse(show(four, lambda loop, n: 4.8 if n == 1200 else None), four, 3)
    assert shorter["verdict"] == "FAIL" and shorter["points"][3]["shift_ms"] == -200 and shorter["held_at_loop"] == 0, shorter
    assert analyse(show(four, lambda loop, n: 5 + f if n == 1200 else None), four, 3)["verdict"] == "PASS"   # 33 ms more is allowed
    # So are 33 ms more or fewer on ffmpeg's timer ticks, whose captures come up to 31 ms apart: the
    # picture's side of the time across a join is its one first capture, a whole gap out at worst,
    # and what the half second after it proves against it is proven against its latest moment.
    assert analyse(show(four, lambda loop, n: 5 + f if n == 1200 else None, 4, ticks(0.25)), four, 4)["verdict"] == "PASS"
    assert analyse(show(four, lambda loop, n: 5 - f if n == 1200 else None, at=ticks(0.75)), four, 3)["verdict"] == "PASS"
    assert analyse(show(four, lambda loop, n: 5 - f if n == 1200 else None, at=ticks(12.675)), four, 3)["verdict"] == "PASS"
    # The last frame of an item not more than 33 ms long, nothing black between two items.
    ends = analyse(show(four, lambda loop, n: 1 / 60 + 0.1 if n == 899 else None), four, 3)
    assert ends["verdict"] == "FAIL" and ends["points"][1]["held"] == [[899, 7, 100.0]] and "(2>3: 3)" in ends["reason"], ends
    assert analyse(show(four, lambda loop, n: 1 / 60 + f if n == 899 else None), four, 3)["verdict"] == "PASS"
    dark = analyse(show(four, lambda loop, n: [(BLACK, 1 / 60), (n, f)] if n == 900 else None), four, 3)
    assert dark["verdict"] == "FAIL" and dark["reason"] == "3 BLACK captures at a join" and dark["points"][1]["black"] == 1, dark
    # The next item starts at its first frame: one frame left out is the 33 ms allowed, as frame 0
    # against frame 1 at a loop point; two are 67 ms jumped.
    second = analyse(show(four, lambda loop, n: 0 if n == 900 else None), four, 3)
    assert second["verdict"] == "PASS" and second["points"][1]["skipped_start"] == [900] and second["points"][1]["shift_ms"] == -33.3, second
    third = analyse(show(four, lambda loop, n: 0 if n in (900, 901) else None), four, 3)
    assert third["verdict"] == "FAIL" and third["points"][1]["skipped_start"] == [900, 901] and third["points"][1]["shift_ms"] == -66.7, third
    # An item that never shows is two joins gone by at once, and all its time jumped.
    gone = analyse(show(four, lambda loop, n: 0 if 900 <= n < 1200 else None), four, 3)
    assert gone["verdict"] == "FAIL" and gone["loop_points"] == 11 and gone["points"][1]["shift_ms"] == -10000 and gone["most_missing"] == 300, gone
    # The first item played twice in one round: its second start is ten seconds from any join.
    twice = analyse(show(four, lambda loop, n: [(299, f)] + [(m, f) for m in range(300)] if (loop, n) == (1, 299) else None), four, 3)
    assert twice["verdict"] == "FAIL, BASELINE DIRTY" and twice["reason"].startswith("1 frames out of order; elsewhere"), twice

    # The reference page's own figures: a floor and a schedule, never the screen's reading, and a
    # step that is too short shows as well as one that is too long.
    logged = [{"excessMs": -2.0, "lastAtLeastMs": 3.7, "nearMs": -40.1, "swap": {"madeMs": 37.0, "askedMs": 31.3, "cutMs": 5.0}},
              {"excessMs": 6.0, "lastAtLeastMs": -2.0, "nearMs": 12.0, "swap": {"madeMs": 30.1, "askedMs": 31.3, "cutMs": 4.0}}]
    assert page_told(logged) == {"excess": "-2..+6", "floor": "-2..+4", "near": "-40", "cut": "5"}, page_told(logged)
    line = summary({"verdict": "PASS", "page": {"points": logged}})
    assert "not the screen" in line and "over by at least -2..+4 ms" in line and "last frame -" not in line, line
    line = summary(dict(clean, grabber="ddagrab"))
    assert "sure to see a hold of 67 ms or more and black longer than 17 ms at every join; under 30 times round, so this PASS does not count" in line, line
    print("reader, scaled row and analyser: ok")

    # The grab's stamps, with made-up frames in place of the screen: eight numbered strips go into
    # the kit's own ffmpeg 30 to 200 ms apart. Each must be out, with its own number, before the
    # next goes in (a threaded pipe hands a frame on only when the next one arrives), and its stamp
    # must be the time it went in, not the time of a later one.
    # (-framerate sets the input's time base: at rawvideo's own 25 the times would be rounded to 40 ms.
    # -fpsprobesize 0: at 1000 a second ffmpeg would otherwise hold the first frames back to measure it.)
    grab = start_grab(source=["-f", "rawvideo", "-pix_fmt", "gray", "-s", f"{SW}x{STRIP_H}", "-framerate", "1000", "-fpsprobesize", "0",
                              "-use_wallclock_as_timestamps", "1", "-i", "-"])
    got, out = [], queue.Queue()
    threading.Thread(target=lambda: [out.put(c) for c in captures(grab)], daemon=True).start()
    try:
        for n, pause in enumerate((0.2, 0.2, 0.03, 0.13, 0.03, 0.2, 0.05, 0.11)):
            sent = time.perf_counter()
            grab.stdin.write(strip(blocks(n)))
            grab.stdin.flush()
            time.sleep(pause)
            if n > 1:   # the first two are ffmpeg finding out what its input is
                while not out.empty() or len(got) < n + 1:
                    t, buf, _ = out.get(timeout=5)
                    got.append((read_strip(buf, every), t, sent))
                assert [g[0] for g in got] == list(range(n + 1)), f"strip {n} was not out of the pipe before the next went in: {[g[0] for g in got]}"
    finally:
        grab.stdin.close()
        grab.wait(timeout=10)
    gaps = [((b[1] - a[1]) - (b[2] - a[2])) * 1000 for a, b in zip(got[2:], got[3:])]
    assert all(abs(g) < 25 for g in gaps), f"stamps are not the times the strips went in: off by {gaps} ms"
    print("the grab's stamps, 8 made-up strips through the kit's own ffmpeg: ok")

    with tempfile.TemporaryDirectory() as tmp:
        tmp = Path(tmp)
        make_clip(tmp / "check.mp4", 30, True, seconds=1)
        make_clip(tmp / "from.mp4", 30, False, seconds=1, first=300)
        make_still(tmp / "still.png", 1200)
        assert playlist([tmp / "check.mp4", tmp / "from.mp4", tmp / "still.png"], 5) == [(0, 30, f), (300, 30, f), (1200, 1, 5)]
        try:
            playlist([tmp / "check.mp4", tmp / "check.mp4"], 5)
            raise AssertionError("two items with the same numbers were taken")
        except SystemExit:
            pass
    print(f"clip round trip, fresh 1 second clips numbered from 0 and from 300 and a picture ({encoder()[0]}): ok")
    for path in clip_paths(clips_folder) + list_paths(clips_folder)[1:]:
        if path.exists():
            first, frames, fps = roundtrip(path)
            print(f"clip round trip, {path.name}: " + (f"{fps} fps, frames {first} to {first + frames - 1}" if fps else f"a picture, number {first}") + ", ok")


def main():
    global GRAB_FPS, OUTPUT
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("command", choices=("selfcheck", "clips", "grabcheck", "console", "run", "judge"))
    ap.add_argument("kept", nargs="?", help="judge: a kept run's .caps.json")
    ap.add_argument("--clips", type=Path, default=WORK / "clips", help="folder of the test clips (default %(default)s)")
    ap.add_argument("--out", type=Path, default=WORK / "results", help="folder for the results (default %(default)s)")
    ap.add_argument("--electron", action="append", help="an Electron binary; repeat for more (default: both in C:\\looper-electron)")
    ap.add_argument("--clip", action="append", help="a clip or picture in --clips by name, or a path; repeat for more (default: the four clips, "
                    "each by itself; for app and console the three clips and the picture, as one playlist in the order given)")
    ap.add_argument("--method", action="append", choices=METHODS, help="repeat for more (default: loop and dual; hitch and lateswap are the "
                    "controls; app is the real app playing what the console sends)")
    ap.add_argument("--loops", type=int, default=100, help="times round per run (default %(default)s)")
    ap.add_argument("--seconds", type=int, help="clips: length of the clips to make (default 10); grabcheck: how long to grab (default 60)")
    ap.add_argument("--trigger", choices=("rvfc", "ended", "timeupdate"), help="dual: what starts the swap (default rvfc)")
    ap.add_argument("--lead", type=float, help="dual with rvfc: ms of head start for the waiting video (default: measured as it plays)")
    ap.add_argument("--full", action="store_true", help="the reference page over the whole primary display, as the app is")
    ap.add_argument("--keep", action="store_true", help="also keep a lossless recording of the grabbed strip, and every capture's time and reading")
    ap.add_argument("--restamp", action="store_true", help="judge: a run kept before the stamps were the grabber's own; take its times from its recording")
    ap.add_argument("--output", help="ddagrab: adapter:output of the primary display as DXGI counts them, when grabcheck shows the kit found the wrong one")
    ap.add_argument("--grab-fps", type=int, default=GRAB_FPS, help="ddagrab: grabs a second to ask for (default %(default)s)")
    ap.add_argument("--console", default=CONSOLE, help="app, console: the console's address (default %(default)s)")
    ap.add_argument("--user", default=ACCOUNT[0], help="app, console: a throwaway account on that console, as dev-seed.mjs makes (default %(default)s)")
    ap.add_argument("--password", default=ACCOUNT[1], help="its password (default: dev-seed.mjs's)")
    ap.add_argument("--name", default="STUDIO", help="app, console: the name of the computer under test (default %(default)s)")
    ap.add_argument("--picture-seconds", type=float, default=5, help="app, console: how long a picture of the playlist stays up (default %(default)s)")
    ap.add_argument("--wait", type=int, default=0, help="console: seconds to wait for the computer to register (default %(default)s)")
    args = ap.parse_args()
    GRAB_FPS, OUTPUT = args.grab_fps, tuple(map(int, args.output.split(":"))) if args.output else None
    if args.command == "selfcheck":
        return selfcheck(args.clips)
    if args.command == "grabcheck":
        return grabcheck(args.seconds or 60, args.full)
    if args.command == "judge":
        return judge(args.kept, args.restamp)
    if args.command == "clips" or not all(p.exists() for p in clip_paths(args.clips) + list_paths(args.clips)):
        make_clips(args.clips, args.seconds or 10)
    picked = [Path(c) if Path(c).exists() else next((p for p in sorted(args.clips.glob(c + ".*"))), args.clips / c) for c in args.clip or []]
    if args.command == "console":
        console_setup(Console(args.console, args.user, args.password), picked or list_paths(args.clips), args.picture_seconds, args.name, args.wait)
    if args.command == "run":
        jobs = [(m, group) for m in args.method or ["loop", "dual"]
                for group in ([picked or list_paths(args.clips)] if m == "app" else [[c] for c in picked or clip_paths(args.clips)])]
        extra = [f"--{k}={v}" for k, v in (("trigger", args.trigger), ("lead", args.lead)) if v is not None]
        run_all(jobs, args.electron or ELECTRONS, args.loops, args.out, args.keep, extra, args.full,
                {"base": args.console, "user": args.user, "password": args.password, "name": args.name, "seconds": args.picture_seconds})


if __name__ == "__main__":
    main()
