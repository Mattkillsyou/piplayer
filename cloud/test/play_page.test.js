// The player page's own files (public/play.js, play-sw.js, play.css). play.js hands the functions
// that decide things to the test when there is no document: the piece ranges of a file, what to
// fetch next, when to switch playlists, what to delete, how long an item is shown, whether a WebP
// is too big to show, whether a GIF's or PNG's frames lie near enough, where a video's picture ends, whether a stored file's first bytes are of the
// class its name says, the text of sync_error and the sync query. The service worker runs here whole, against stand-ins for its
// globals. What the server does with a computer is in computers.test.js, the page's frame in
// looper_pages.test.js.
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import "../public/play.js";
import { BASE, Client, query, setupAdmin } from "./helpers.js";

const play = globalThis.looperPlay;
const PIECE = 16777216;
const SHA = (c) => c.repeat(64);
// A file's first bytes: strings as Latin-1, numbers as bytes, then 16 zeros.
const bytes = (...parts) => new Uint8Array(parts.flatMap((p) => (typeof p === "string" ? [...p].map((c) => c.charCodeAt(0)) : [p])).concat(Array(16).fill(0)));
// A manifest as /api/sync answers it, as far as the page reads it.
const item = (sha, extra = {}) => ({ position: 0, filename: `${sha[0]}.mp4`, sha256: sha, size_bytes: 1000, media_type: "video",
  natural_duration_seconds: 8, effective_duration_seconds: null, url: `http://elsewhere.test/api/media/${sha[0]}.mp4`, ...extra });
const manifest = (hash, items) => ({ device: { id: "front-k3x9", name: "Front" }, playlist: hash === null ? null : { id: 1, name: "P", hash, items }, commands: [] });
const A = item(SHA("a")), B = item(SHA("b")), C = item(SHA("c"));
// The seven paths the worker keeps (contracts B4).
const KEPT = ["/play", "/static/play.css", "/static/play.js", "/static/sha256.js",
  "/static/fonts/Silkscreen-Regular.woff2", "/static/fonts/Silkscreen-Bold.woff2", "/static/fonts/SpaceGrotesk-Variable.woff2"];

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("play.js: the pieces of a file", () => {
  it("are 16777216 bytes each, the last one shorter, Math.ceil(size / 16777216) in all", () => {
    expect(play.PIECE).toBe(PIECE);
    expect(play.ranges(1)).toEqual([[0, 0]]);
    expect(play.ranges(PIECE - 1)).toEqual([[0, PIECE - 2]]);
    expect(play.ranges(PIECE)).toEqual([[0, PIECE - 1]]);
    expect(play.ranges(PIECE + 1)).toEqual([[0, PIECE - 1], [PIECE, PIECE]]);
    expect(play.ranges(40000000)).toEqual([[0, 16777215], [16777216, 33554431], [33554432, 39999999]]);
    // the largest file the console takes (wrangler.toml PIPLAYER_MAX_UPLOAD_BYTES)
    const big = play.ranges(5368709120);
    expect(big.length).toBe(Math.ceil(5368709120 / PIECE));
    expect(big[319]).toEqual([5351931904, 5368709119]);
    for (const size of [1, PIECE, PIECE + 1, 40000000, 123456789]) {
      const r = play.ranges(size);
      expect(r.length, size).toBe(Math.ceil(size / PIECE));
      r.forEach(([a, b], i) => expect([a, b], `${size} piece ${i}`).toEqual([i * PIECE, Math.min((i + 1) * PIECE, size) - 1]));
    }
  });

  it("the ones still to fetch are those with no stored key, whatever else is stored", () => {
    const big = item(SHA("a"), { size_bytes: 3 * PIECE + 5 }); // four pieces
    expect(play.missing(big, [])).toEqual([0, 1, 2, 3]);
    expect(play.missing(big, [`${big.sha256}:0`, `${big.sha256}:1`])).toEqual([2, 3]);
    expect(play.missing(big, [`${big.sha256}:0`, `${big.sha256}:2`, `${big.sha256}:ok`])).toEqual([1, 3]); // a gap is fetched too
    expect(play.missing(big, [0, 1, 2, 3].map((i) => `${big.sha256}:${i}`))).toEqual([]);
    expect(play.missing(big, [`${SHA("b")}:0`, `${SHA("b")}:1`, `${SHA("b")}:2`, `${SHA("b")}:3`])).toEqual([0, 1, 2, 3]); // another file's
    // piece 10 is not piece 1
    const long = item(SHA("c"), { size_bytes: 11 * PIECE });
    expect(play.missing(long, [`${long.sha256}:10`])).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });
});

describe("play.js: what to fetch next", () => {
  it("is the first item in playlist order that is neither checked nor failed, once per sha256", () => {
    const none = new Set();
    expect(play.nextFile([A, B, C], none, new Map())).toBe(A);
    expect(play.nextFile([A, B, C], new Set([A.sha256]), new Map())).toBe(B);
    expect(play.nextFile([A, B, C], new Set([A.sha256]), new Map([[B.sha256, "failed"]]))).toBe(C);
    expect(play.nextFile([B, A, C], new Set([A.sha256]), new Map())).toBe(B); // the playlist's order, not the alphabet's
    // the same file twice in a playlist is one download
    expect(play.nextFile([A, { ...A, position: 1 }, B], new Set([A.sha256]), new Map())).toBe(B);
    expect(play.nextFile([A, B], new Set([A.sha256, B.sha256]), new Map())).toBeNull();
    expect(play.nextFile([A, B], new Set([A.sha256]), new Map([[B.sha256, "space"]]))).toBeNull();
    expect(play.nextFile([], none, new Map())).toBeNull();
  });
});

describe("play.js: when to switch playlists", () => {
  const none = new Set(), noFail = new Map();
  const P = manifest("sha256:p", [A]);

  it("the same playlist hash changes nothing, whatever else the answer holds", () => {
    expect(play.verdict(P, manifest("sha256:p", [A]), none, noFail)).toBe("same");
    expect(play.verdict(P, { ...manifest("sha256:p", [A]), device: { id: "front-k3x9", name: "Renamed" } }, none, noFail)).toBe("same");
    // nothing to play before, nothing to play now
    expect(play.verdict(null, manifest(null), none, noFail)).toBe("same");
    expect(play.verdict(manifest(null), manifest("sha256:e", []), none, noFail)).toBe("same");
  });

  it("an answer with no playlist or no items goes to idle at once", () => {
    expect(play.verdict(P, manifest(null), none, noFail)).toBe("idle");
    expect(play.verdict(P, manifest("sha256:e", []), none, noFail)).toBe("idle");
  });

  it("another playlist waits until every one of its items is checked or failed, then switches", () => {
    const N = manifest("sha256:n", [A, B, C]);
    expect(play.verdict(P, N, none, noFail)).toBe("wait");
    expect(play.verdict(P, N, new Set([A.sha256, B.sha256]), noFail)).toBe("wait");
    expect(play.verdict(P, N, new Set([A.sha256, B.sha256, C.sha256]), noFail)).toBe("switch");
    expect(play.verdict(P, N, new Set([A.sha256]), new Map([[B.sha256, "failed"], [C.sha256, "space"]]))).toBe("switch");
    expect(play.verdict(P, N, none, new Map([[A.sha256, "failed"], [B.sha256, "failed"], [C.sha256, "failed"]]))).toBe("switch");
    // the first playlist of a new computer, and the one after a schedule gap
    expect(play.verdict(null, N, none, noFail)).toBe("wait");
    expect(play.verdict(manifest(null), N, new Set([A.sha256, B.sha256, C.sha256]), noFail)).toBe("switch");
  });

  it("hashOf is the playlist hash, or null with nothing to play", () => {
    expect(play.hashOf(P)).toBe("sha256:p");
    expect([null, undefined, {}, manifest(null), manifest("sha256:e", []), { playlist: {} }].map(play.hashOf)).toEqual([null, null, null, null, null, null]);
  });
});

describe("play.js: what to delete after a switch", () => {
  it("is every stored key whose sha256 is none of the items on screen, coming in or in flight", () => {
    const D = item(SHA("d"));
    const a = [`${A.sha256}:0`, `${A.sha256}:1`, `${A.sha256}:ok`], d = [`${D.sha256}:0`];
    const keys = [...a, `${B.sha256}:0`, `${B.sha256}:ok`, `${C.sha256}:0`, ...d];
    expect(play.stale(keys, manifest("h1", [B]), null, null)).toEqual([...a, `${C.sha256}:0`, ...d]);
    expect(play.stale(keys, manifest("h1", [B]), manifest("h2", [C]), null)).toEqual([...a, ...d]);
    // the file in flight keeps its pieces, whatever the playlists hold
    expect(play.stale(keys, manifest("h1", [B]), manifest("h2", [C]), D)).toEqual(a);
    expect(play.stale(keys, manifest("h1", [A, B, C]), null, D)).toEqual([]);
    expect(play.stale(keys, manifest(null, []), null, null)).toEqual(keys);
    expect(play.stale([], manifest("h1", [A]), null, null)).toEqual([]);
  });
});

describe("play.js: how an item is shown", () => {
  const still = (extra) => play.showing(item(SHA("d"), { filename: "d.png", media_type: "image", natural_duration_seconds: null, ...extra }));
  const gif = (extra) => play.showing(item(SHA("e"), { filename: "e.gif", ...extra }));
  const clip = (extra) => play.showing(item(SHA("f"), extra));

  it("a picture for its seconds, 10 when it has none", () => {
    expect(still({ effective_duration_seconds: 7.5 })).toEqual({ picture: true, seconds: 7.5 });
    expect(still({ effective_duration_seconds: null })).toEqual({ picture: true, seconds: 10 });
  });

  it("an animated GIF (a video whose name ends .gif) as a picture: its override, else its own length, else 10", () => {
    expect(gif({ effective_duration_seconds: 20, natural_duration_seconds: 3 })).toEqual({ picture: true, seconds: 20 });
    expect(gif({ effective_duration_seconds: null, natural_duration_seconds: 3 })).toEqual({ picture: true, seconds: 3 });
    expect(gif({ effective_duration_seconds: null, natural_duration_seconds: null })).toEqual({ picture: true, seconds: 10 });
    expect(gif({ filename: "LOUD.GIF", natural_duration_seconds: 2 })).toEqual({ picture: true, seconds: 2 });
  });

  it("any other video to its end, with its override as a cut-off", () => {
    expect(clip({})).toEqual({ picture: false, seconds: null });
    expect(clip({ effective_duration_seconds: 5 })).toEqual({ picture: false, seconds: 5 });
    expect(clip({ filename: "gif.mp4" })).toEqual({ picture: false, seconds: null });
  });

  it("a WebP over 32 MiB cannot play, whatever its name says: its first bytes say it is a WebP", () => {
    // a crafted WebP of 100 MiB held the page's one thread 1.2 s, 2.6 s on a thread four times slower; one of 32 MiB under 60 ms there
    const MiB = 1048576, big = (filename, size_bytes, first, media_type = "image") => play.tooBig(item(SHA("d"), { filename, size_bytes, media_type }), bytes(...first));
    const WEBP = ["RIFF", 0xf8, 0xff, 0xff, 1, "WEBPVP8 "];
    for (const name of ["d.webp", "d.jpg", "d.JPEG", "d.png", "d.bmp", "d.gif"]) {
      expect(big(name, 32 * MiB, WEBP), name).toBe(false);
      expect(big(name, 32 * MiB + 1, WEBP), name).toBe(true);
      expect(big(name, 629145600, WEBP), name).toBe(true);
    }
    expect(big("d.gif", 32 * MiB + 1, WEBP, "video")).toBe(true); // a video to the console, a picture here
  });

  it("a GIF, PNG, JPEG or BMP of any size is no WebP too big to show, nor is a video", () => {
    // a valid GIF of 124 MiB (1920x1080, 96 frames) loads in about 0.1 s, with no long task
    const big = (filename, size_bytes, first, media_type = "image") => play.tooBig(item(SHA("d"), { filename, size_bytes, media_type }), bytes(...first));
    expect(big("d.gif", 130237165, ["GIF89a"], "video")).toBe(false);
    expect(big("d.bmp", 629145600, ["BM"])).toBe(false);
    expect(big("d.png", 629145600, [0x89, "PNG\r\n", 0x1a, "\n"])).toBe(false);
    expect(big("d.jpg", 629145600, [0xff, 0xd8, 0xff, 0xe0])).toBe(false);
    expect(big("d.mp4", 5368709120, [0, 0, 0, 0x20, "ftypisom"], "video")).toBe(false);
    expect(big("d.webp", 629145600, ["RIFF", 0xf8, 0xff, 0xff, 1, "AVI LIST"])).toBe(false); // no WebP: refused by its first bytes instead
  });
});

describe("play.js: a GIF or PNG whose frames lie far apart", () => {
  // Chromium parses such a file again from the last frame it found for every part that comes in: a crafted PNG of 300 MB whose first
  // IDAT came after one long chunk held the page's one thread 10 to 11.5 s at every cycle (Chrome 158, Electron 45), a GIF with
  // 300 MB between two frames 3 to 6 s, one with 32 MiB of 1-byte sub-blocks between two frames 17 to 19.5 s, a PNG of 32 MiB with
  // 2.8 million empty chunks before its first IDAT 2.4 s; framed() counts the steps the decoder parses, S at most, at every size
  const MiB = 1048576, M = 32 * MiB, S = 32768;
  const raw = (...parts) => bytes(...parts).slice(0, -16);
  // A file as framed() reads a Blob: `size` bytes of `fill`, `parts` ([offset, bytes]) laid over them; `read` counts the bytes read.
  const file = (size, parts, fill = 0) => {
    const f = { size, read: 0, slice: (from, to) => ({ arrayBuffer: async () => {
      const out = new Uint8Array(Math.min(to, size) - from).fill(fill);
      for (const [at, part] of parts) if (at < from + out.length && at + part.length > from) out.set(part.subarray(Math.max(0, from - at), from + out.length - at), Math.max(0, at - from));
      f.read += out.length;
      return out.buffer;
    } }) };
    return f;
  };
  // A PNG of `size` bytes: its signature, IHDR, chunks whose data runs the given lengths, then its first IDAT.
  const png = (size, ...lengths) => {
    const chunk = (length, type) => raw(length >>> 24, (length >>> 16) & 255, (length >>> 8) & 255, length & 255, type);
    const parts = [[0, raw(0x89, "PNG\r\n", 0x1a, "\n")], [8, chunk(13, "IHDR")]];
    let at = 33;
    for (const length of lengths) {
      parts.push([at, chunk(length, "zTXt")]);
      at += 12 + length;
    }
    parts.push([at, chunk(8192, "IDAT")]);
    return file(size, parts);
  };
  // A GIF over a file of 0xFF bytes, which reads as one sub-block of 255 bytes after another (or of 0x01 bytes when the first
  // argument is 1: sub-blocks of 1 byte): its screen with a colour table of 256 entries, blocks (a frame with a colour table of
  // 2 entries, 18 + 256n bytes, or a comment, 3 + 256n bytes, of n sub-blocks), its trailer. From a frame start to the next one
  // the walk takes n + 3 steps over a frame of n sub-blocks: the image, n sub-blocks, the 0 that ends them, the next block.
  const gif = (...blocks) => {
    const fill = blocks[0] === 1 ? blocks.shift() : 0xff, parts = [[0, raw("GIF89a", 1, 0, 1, 0, 0xf7, 0, 0)]];
    let at = 13 + 768;
    for (const [kind, n] of blocks) {
      const head = kind === "frame" ? raw(0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0x80, 0, 0, 0, 0, 0, 0, 8) : raw(0x21, 0xfe);
      parts.push([at, head], [at + head.length + (fill + 1) * n, raw(0)]);
      at += head.length + (fill + 1) * n + 1;
    }
    parts.push([at, raw(0x3b)]);
    return file(at + 1, parts, fill);
  };

  it("a PNG cannot play when its first IDAT starts more than 32 MiB or S chunks in: the walk reads one chunk header after another", async () => {
    const real = png(600 * MiB), crafted = png(300 * MiB, 300 * MiB - 45 - 8204), small = png(M, M - 45 - 8204);
    expect(await play.framed(real)).toBe(true); // real ones start it within 10 kB
    expect(real.read).toBeLessThanOrEqual(MiB + 8);
    expect(await play.framed(png(600 * MiB, M - 45))).toBe(true); // at 32 MiB
    expect(await play.framed(png(600 * MiB, M - 44))).toBe(false);
    expect(await play.framed(png(600 * MiB, 1000, 2000, M - 3069))).toBe(true);
    expect(await play.framed(png(600 * MiB, 1000, 2000, M - 3068))).toBe(false);
    expect(await play.framed(crafted)).toBe(false);
    expect(crafted.read).toBeLessThanOrEqual(MiB + 8);
    expect(await play.framed(small)).toBe(true); // 32 MiB in all: read at every size
    expect(small.read).toBeGreaterThan(0);
    expect(await play.framed(png(MiB, ...Array(S - 2).fill(0)))).toBe(true); // IHDR, S - 2 empty chunks: IDAT the S-th, at 384 kB
    expect(await play.framed(png(MiB, ...Array(S - 1).fill(0)))).toBe(false);
  });

  it("a GIF cannot play when two frame starts, its start and its first frame or its last frame and its trailer lie more than S steps apart", async () => {
    expect(await play.framed(gif(["frame", S - 3], ["frame", 1]))).toBe(true); // frames S steps (8 MiB) apart
    expect(await play.framed(gif(["frame", S - 2], ["frame", 1]))).toBe(false); // one huge frame
    expect(await play.framed(gif(["frame", 1], ["frame", S - 3]))).toBe(true);
    expect(await play.framed(gif(["frame", 1], ["frame", S - 2]))).toBe(false); // the last one huge
    expect(await play.framed(gif(["frame", 1], ["comment", S - 6], ["frame", 1]))).toBe(true); // the comment: 3 more steps
    expect(await play.framed(gif(["frame", 1], ["comment", S - 5], ["frame", 1]))).toBe(false);
    expect(await play.framed(gif(["comment", S - 4], ["frame", 1]))).toBe(true); // the screen, then the comment
    expect(await play.framed(gif(["comment", S - 3], ["frame", 1]))).toBe(false);
    expect(await play.framed(gif(1, ["frame", S - 3], ["frame", 1]))).toBe(true); // sub-blocks of 1 byte count as much: 64 kB
    expect(await play.framed(gif(1, ["frame", S - 2], ["frame", 1]))).toBe(false);
  });

  it("a GIF whose frames lie near each other plays, read to its trailer; a crafted one is read only S steps past its last frame start", async () => {
    const real = gif(...Array(100).fill(["frame", 4096])), crafted = gif(["frame", 1], ["comment", 300 * 4096], ["frame", 1]);
    const dense = gif(1, ["frame", 1], ["comment", 150 * MiB], ["frame", 1]);
    expect(await play.framed(real)).toBe(true); // 100 frames of 1 MiB
    expect(real.read).toBeGreaterThan(real.size - MiB);
    expect(await play.framed(crafted)).toBe(false); // 300 MiB between two frames
    expect(crafted.read).toBeLessThanOrEqual(10 * MiB);
    expect(await play.framed(dense)).toBe(false); // 300 MiB of 1-byte sub-blocks
    expect(dense.read).toBeLessThanOrEqual(MiB + 8);
    expect(await play.framed(file(600 * MiB, [[0, raw(0xff, 0xd8, 0xff, 0xe0)]]))).toBe(true); // a JPEG: not walked
  });

  it("a GIF cut short before its trailer plays, as Chromium shows it: the walk ends at the end of the file", async () => {
    const whole = gif(...Array(40).fill(["frame", 4096])), cut = (size) => ({ size, slice: (from, to) => whole.slice(from, Math.min(to, size)) });
    expect(await play.framed(cut(whole.size - 1))).toBe(true); // all but its trailer
    expect(await play.framed(cut(whole.size - 500000))).toBe(true); // cut inside its last frame
  });
});

describe("play.js: where a video's picture ends", () => {
  it("at its duration, its cut-off from its first frame or its learned end, whichever comes first", () => {
    expect(play.endOf(3, 0, null, undefined)).toBe(3); // nothing learned yet: no NaN, no 0
    expect(play.endOf(3, 0, null, 0)).toBe(3);
    expect(play.endOf(2.6, 0, null, 2)).toBe(2); // a sound that runs on 0.6 s past the last frame
    expect(play.endOf(3, 0.021333, 1.5, undefined)).toBe(0.021333 + 1.5);
    expect(play.endOf(3, 0, 1.5, 2.9)).toBe(1.5);
    expect(play.endOf(3, 0, 5, 2.9)).toBe(2.9);
  });

  it("a play-through shows it one frame after its latest frame, a frame being the step between two in a row that came most often", () => {
    const step = 1 / 30, end = (seen) => seen.last + seen.step;
    const frames = (shown) => { let seen; for (let n = 0; n < 60; n++) if (shown(n)) seen = play.seenAfter(seen, n * step); return seen; };
    const whole = frames(() => true);
    expect(end(whole)).toBeCloseTo(2, 9); // 60 frames at 30 fps: the picture ends at 2 s, whatever the sound does
    expect(play.seenAfter(whole, 0.5)).toBe(whole); // an earlier frame (a rewind) changes nothing
    expect(play.seenAfter(whole, whole.last)).toBe(whole);
    expect(end(play.seenAfter(undefined, 0))).toBe(Infinity); // one frame: no step, no end yet
    // A gap in the frames (a busy moment) moves nothing, in the middle or just before the last frame.
    // Taken as one frame's length, the step over the gap put the end at 2.23 s and at 2.37 s.
    expect(end(frames((n) => n < 24 || n > 44))).toBeCloseTo(2, 9);
    expect(end(frames((n) => n < 48 || n === 59))).toBeCloseTo(2, 9);
    // A gap over the last frames is a known limit: the end comes early, one step after the latest frame seen.
    expect(end(frames((n) => n < 48))).toBeCloseTo(1.6, 9);
    // a clip of 10 frames a second learns too
    let slow;
    for (let n = 0; n < 20; n++) slow = play.seenAfter(slow, n / 10);
    expect(end(slow)).toBeCloseTo(2, 9);
    // A file of variable frame rate keeps its last frame whole, whatever odd step it has before it: vfr10.mp4 is 10 frames a
    // second with one step of 20 ms (1.000 to 1.020). Taken as one frame's length, that step cut the last frame to one refresh.
    let vfr;
    for (const t of [...Array.from({ length: 11 }, (_, n) => n / 10), 1.02, ...Array.from({ length: 19 }, (_, n) => 1.1 + n / 10)]) vfr = play.seenAfter(vfr, t);
    expect(vfr.last).toBeCloseTo(2.9, 9);
    expect(end(vfr)).toBeCloseTo(3, 9);
  });

  it("a file keeps the end of the play-through whose frames came closest together, and of two as close the later end", () => {
    const step = 1 / 30, frames = (shown) => { let seen; for (let n = 0; n < 60; n++) if (shown(n)) seen = play.seenAfter(seen, n * step); return seen; };
    const quiet = frames(() => true), busy = frames((n) => n % 2), late = frames((n) => n < 57);
    // a busy thread whose frame callbacks miss every other frame: the step that came most often is two frames, the end one frame late
    expect(busy.last + busy.step).toBeCloseTo(61 * step, 9);
    let tail = play.kept(undefined, busy);
    expect(tail.end).toBeCloseTo(61 * step, 9);
    tail = play.kept(tail, quiet); // the quiet play-through after it corrects it
    expect(tail.end).toBeCloseTo(2, 9);
    expect(play.kept(tail, busy)).toBe(tail); // and a busy one after that does not move it
    // one that missed its last frames (a busy moment at its very end) keeps nothing over the later end
    expect(play.kept(tail, late)).toBe(tail);
    expect(play.kept(play.kept(undefined, late), quiet).end).toBeCloseTo(2, 9);
    // one frame only: no end
    expect(play.kept(tail, play.seenAfter(undefined, 0.5))).toBe(tail);
    expect(play.kept(undefined, play.seenAfter(undefined, 0.5))).toBe(undefined);
  });

  it("two play-throughs whose steps differ by a microsecond, as a file's media times do in Chrome, come as close: the later end", () => {
    // Chrome's media times are whole microseconds, so the steps of a file of 30 frames a second alternate 33333 and 33334 µs
    const at = (n) => Math.round((n * 1e6) / 30) / 1e6, frames = (from, to) => { let seen; for (let n = from; n < to; n++) seen = play.seenAfter(seen, at(n)); return seen; };
    const late = frames(0, 57), quiet = frames(1, 60);
    expect(quiet.step).not.toBe(late.step); // kept() compares them by the millisecond
    expect(play.kept(play.kept(undefined, late), quiet).end).toBeCloseTo(2, 5);
  });

  it("is learned only for a file with sound, or whose duration the browser does not know: without sound the duration is the last frame's end", () => {
    // hold.mp4: 30 frames a second to 0.967 s, its last frame at 1.0 s held to 3.0 s, no sound. Its learned end, 1.033 s, cut that frame at every loop.
    expect(play.mayEndEarly({ webkitAudioDecodedByteCount: 0, duration: 3 })).toBe(false);
    expect(play.mayEndEarly({ webkitAudioDecodedByteCount: 16052, duration: 3 })).toBe(true); // a muted video decodes its sound too
    expect(play.mayEndEarly({ webkitAudioDecodedByteCount: 0, duration: Infinity })).toBe(true); // a WebM with no duration in it
    expect(play.mayEndEarly({ webkitAudioDecodedByteCount: 0, duration: NaN })).toBe(true);
    expect(play.mayEndEarly({ duration: 3 })).toBe(true); // a browser that does not count it learns as before
  });
});

describe("play.js: a stored file's first bytes", () => {
  const JPEG = bytes(0xff, 0xd8, 0xff, 0xe0), PNG = bytes(0x89, "PNG\r\n", 0x1a, "\n"), GIF = bytes("GIF89a"), GIF87 = bytes("GIF87a"), WEBP = bytes("RIFF", 1, 2, 3, 4, "WEBPVP8 ");
  const BMP = bytes("BM"), MP4 = bytes(0, 0, 0, 0x20, "ftypisom"), MOV = bytes(0, 0, 0, 0x14, "ftypqt  ");
  // the EBML headers of a WebM (its length in one byte, as FFmpeg and Chrome write it) and of a Matroska file (in eight, as mkvmerge does)
  const EBML = [0x42, 0x86, 0x81, 1, 0x42, 0xf7, 0x81, 1, 0x42, 0xf2, 0x81, 4, 0x42, 0xf3, 0x81, 8, 0x42, 0x82];
  const WEBM = bytes(0x1a, 0x45, 0xdf, 0xa3, 0x9f, ...EBML, 0x84, "webm", 0x42, 0x87, 0x81, 4, 0x42, 0x85, 0x81, 2);
  const MKV = bytes(0x1a, 0x45, 0xdf, 0xa3, 1, 0, 0, 0, 0, 0, 0, 0x23, ...EBML, 0x88, "matroska", 0x42, 0x87, 0x81, 4, 0x42, 0x85, 0x81, 2);
  // an old QuickTime file has no ftyp: it starts with one of these atoms
  const OLD = ["moov", "mdat", "free", "wide"].map((atom) => bytes(0, 0, 0, 8, atom));
  const AVIF = bytes(0, 0, 0, 0x1c, "ftypavif"), HEIC = bytes(0, 0, 0, 0x18, "ftypheic");
  const PICTURES = ["a.jpg", "a.JPEG", "a.png", "a.gif", "a.webp", "a.bmp"], VIDEOS = ["a.mp4", "a.MOV", "a.m4v", "a.mkv", "a.webm"];

  it("a picture's name takes the bytes of any of the five picture kinds: a JPEG named .png plays, as it does on a Pi (contracts E20)", () => {
    for (const name of PICTURES) for (const b of [JPEG, PNG, GIF, GIF87, WEBP, BMP]) expect(play.looksLike(name, b), `${name} ${b.slice(0, 4)}`).toBe(true);
  });

  it("a video's name takes any video container: ISO BMFF or QuickTime by the box type at byte 4, an old QuickTime file's first atom, Matroska and WebM", () => {
    for (const name of VIDEOS) for (const b of [MP4, MOV, WEBM, MKV, ...OLD]) expect(play.looksLike(name, b), `${name} ${b.slice(0, 8)}`).toBe(true);
    expect(play.looksLike("a.mov", bytes(0, 0, 0, 0, "mdat"))).toBe(true); // a box of size 0 runs to the end of the file
    expect(play.looksLike("a.mov", bytes(0, 0, 0, 1, "mdat", 0, 0, 0, 1, 0, 0, 0, 0))).toBe(true); // a 64-bit size: an mdat of 4 GiB first, as old QuickTime writes it
  });

  it("bytes of the other class, of no kind or too few cannot play: an AVIF or a HEIC named .jpg or .png included", () => {
    for (const name of PICTURES) for (const b of [AVIF, HEIC, MP4, MOV, WEBM, MKV, ...OLD]) expect(play.looksLike(name, b), `${name} ${b.slice(0, 8)}`).toBe(false);
    for (const name of VIDEOS) for (const b of [JPEG, PNG, GIF, WEBP, BMP]) expect(play.looksLike(name, b), `${name} ${b.slice(0, 4)}`).toBe(false);
    expect(play.looksLike("poster.jpg", AVIF)).toBe(false);
    expect(play.looksLike("a.webp", bytes("RIFF", 1, 2, 3, 4, "AVI "))).toBe(false);
    expect(play.looksLike("a.gif", bytes("GIF7"))).toBe(false);
    expect(play.looksLike("a.mp4", bytes(0, 0, 0, 1, 0x67, 0x64, 0, 0x1f))).toBe(false); // H.264 with no container, as some .mp4 files on this disk are
    expect(play.looksLike("a.txt", JPEG)).toBe(false);
    expect(play.looksLike("jpg", JPEG)).toBe(false);
    expect(play.looksLike("a.jpg", new Uint8Array([0xff, 0xd8]))).toBe(false);
    expect(play.looksLike("a.jpg", new Uint8Array(0))).toBe(false);
  });

  it("a picture's signature is the browser's own: GIF8, \\x89PNG or RIFF....WEBP with a box after it is an AVIF to the browser, and cannot play", () => {
    // Each of these is also an ISO BMFF file whose ftyp box is as long as 'GIF8', '\x89PNG' or 'RIFF'
    // read as a size: the browser's own sniff passes over GIF, PNG and WebP for it and decodes an AVIF.
    expect(play.looksLike("poster.gif", bytes("GIF8ftypavif"))).toBe(false);
    expect(play.looksLike("poster.png", bytes(0x89, "PNGftypavif"))).toBe(false);
    expect(play.looksLike("poster.webp", bytes("RIFFftypWEBPavif"))).toBe(false);
    // the WebP signature needs its 14 bytes: RIFF, a size, WEBP and a chunk that starts VP
    expect(play.looksLike("a.webp", bytes("RIFF", 1, 2, 3, 4, "WEBPVP8L"))).toBe(true);
    expect(play.looksLike("a.webp", new Uint8Array([..."RIFF\x01\x02\x03\x04WEBPV"].map((c) => c.charCodeAt(0))))).toBe(false);
  });

  it("a WAV (RIFF, RIFX, RF64, BW64) is no video, whatever box type its size bytes spell, nor an ftyp box of brand jp2, jpx or jxl", () => {
    // 'RIFF', a size whose bytes read free, wide or skip, 'WAVE': Chrome opens it with its WAV demuxer and plays the sound
    for (const name of VIDEOS) for (const riff of ["RIFF", "RIFX", "RF64", "BW64"]) for (const atom of ["free", "wide", "skip", "moov", "mdat", "ftyp"]) {
      expect(play.looksLike(name, bytes(riff, atom, "WAVE", "ds64")), `${name} ${riff} ${atom}`).toBe(false);
    }
    // FFmpeg's probe scores mov 5 for those three brands, so an MP3 behind such a box is opened as an MP3
    for (const brand of ["jp2 ", "jpx ", "jxl "]) expect(play.looksLike("a.mp4", bytes(0, 0, 0, 0x14, "ftyp", brand)), brand).toBe(false);
    expect(play.looksLike("a.mp4", bytes(0, 0, 0, 0x14, "ftypmjp2"))).toBe(true); // a brand is refused only whole
  });

  it("is a box mov wins FFmpeg's first probe with, on the first 2048 bytes: no skip, no size it cannot read, no MPEG-PS in a MOV there", () => {
    // Each of these opened as an MP3 or an ADTS under a video's name in Chrome 158, Electron 26 and 45 (sound, no picture).
    // 'skip' first: mov scores it 50, an MP3 or ADTS run from the start 51 (an MP3 after leading zeros too)
    for (const b of [bytes(0, 0, 0, 8, "skip"), bytes(0xff, 0xf1, 0x50, 0x80, "skip"), bytes(0xff, 0xfb, 0x18, 0xc4, "skip"), bytes(0, 0, 0xff, 0xfb, "skip")]) {
      expect(play.looksLike("a.mp4", b), `${b.slice(0, 8)}`).toBe(false);
    }
    // a size under 8, or a 64-bit size under 16: mov skips four bytes and reads no box type at all
    for (const n of [2, 3, 4, 5, 6, 7]) expect(play.looksLike("a.mp4", bytes(0, 0, 0, n, "free", "XXXX")), `size ${n}`).toBe(false);
    for (const big of [0, 8, 15]) expect(play.looksLike("a.mov", bytes(0, 0, 0, 1, "free", 0, 0, 0, 0, 0, 0, 0, big)), `64-bit size ${big}`).toBe(false);
    for (const top of [0x80, 0xff]) expect(play.looksLike("a.mp4", bytes(0, 0, 0, 1, "mdat", top, 0, 0, 0, 0, 0, 0, 0)), `64-bit size ${top}..`).toBe(false); // 2^63 or more: below 0 to mov
    expect(play.looksLike("a.mov", new Uint8Array([0, 0, 0, 8, ..."free\0\0\0\0"].map((c) => (typeof c === "string" ? c.charCodeAt(0) : c))))).toBe(false); // under 16 bytes
    // hdlr....mhlrMPEG (an MPEG-PS packed in a MOV): mov scores 5 when it is in the bytes its first probe reads, and not after them
    const mpegps = (at) => {
      const b = new Uint8Array(4096);
      b.set([0, 0, 0x10, 0, ..."moov"].map((c) => (typeof c === "string" ? c.charCodeAt(0) : c)));
      b.set([..."hdlr\0\0\0\0mhlrMPEG"].map((c) => c.charCodeAt(0)), at);
      return b;
    };
    expect(play.looksLike("a.mov", mpegps(8))).toBe(false);
    expect(play.looksLike("a.mov", mpegps(1000))).toBe(false);
    expect(play.looksLike("a.mov", mpegps(2048))).toBe(true);
  });

  it("is a Matroska or WebM header that matroska wins FFmpeg's first probe with: whole within the first 2048 bytes", () => {
    const head = (length, size = 6 + length) => { const b = new Uint8Array(size); b.set([0x1a, 0x45, 0xdf, 0xa3, 0x40 | (length >> 8), length & 0xff]); return b; };
    expect(play.looksLike("a.webm", head(2042))).toBe(true); // ends at byte 2048
    expect(play.looksLike("a.webm", head(2043))).toBe(false); // ends at 2049: matroska scores 0 there, and an ADTS run in those bytes wins
    expect(play.looksLike("a.mkv", head(100, 40))).toBe(false); // a header longer than the file
    expect(play.looksLike("a.mkv", bytes(0x1a, 0x45, 0xdf, 0xa3, 0, 0x11, 0x22, 0x33))).toBe(false); // no length at all
    expect(play.looksLike("a.mkv", bytes(0x1a, 0x45, 0xdf, 0xa3, 0))).toBe(false); // nor with zeros after it, where one would read a length of 0
    expect(play.looksLike("a.webm", bytes(0x1a, 0x45, 0xdf, 0xa3, 1, 0, 0, 0, 0x10, 0, 0, 0, 0x42, 0x82, 0x84, "webm"))).toBe(false); // 256 MiB
  });

  it("is a check of the class, not of what is inside: AV1 in an MP4 box passes", () => {
    expect(play.looksLike("clip.mp4", bytes(0, 0, 0, 0x20, "ftypav01"))).toBe(true);
    expect(play.looksLike("clip.mp4", AVIF)).toBe(true);
  });
});

describe("play.js: the item after this one", () => {
  const all = () => true;
  it("goes round in array order, for ever", () => {
    expect(play.nextIndex([A, B, C], -1, all)).toBe(0); // the start
    expect(play.nextIndex([A, B, C], 0, all)).toBe(1);
    expect(play.nextIndex([A, B, C], 2, all)).toBe(0);
    expect(play.nextIndex([A], 0, all)).toBe(0); // one clip loops
  });

  it("passes over what cannot be played, and is -1 when nothing can", () => {
    const not = (...bad) => (it) => !bad.includes(it);
    expect(play.nextIndex([A, B, C], 0, not(B))).toBe(2);
    expect(play.nextIndex([A, B, C], 2, not(A))).toBe(1);
    expect(play.nextIndex([A, B, C], 1, not(A, C))).toBe(1); // the one that plays, again
    expect(play.nextIndex([A, B, C], 1, not(A, B, C))).toBe(-1);
    expect(play.nextIndex([], -1, all)).toBe(-1);
  });
});

describe("play.js: sync_error", () => {
  const P = manifest("sha256:p", [A, B, C]);
  const none = new Set(), noFail = new Map();

  it("is empty with nothing to say", () => {
    expect(play.syncError(P, P, none, noFail)).toBe("");
    expect(play.syncError(null, null, none, noFail)).toBe("");
  });

  it("names the files that will not play and the files that will not download", () => {
    expect(play.syncError(P, P, new Set([B.sha256]), noFail)).toBe("cannot play: b.mp4");
    expect(play.syncError(P, P, new Set([A.sha256, C.sha256]), noFail)).toBe("cannot play: a.mp4, c.mp4");
    expect(play.syncError(P, P, none, new Map([[C.sha256, "failed"]]))).toBe("cannot download: c.mp4");
    expect(play.syncError(P, P, new Set([A.sha256]), new Map([[B.sha256, "failed"], [C.sha256, "failed"]])))
      .toBe("cannot play: a.mp4; cannot download: b.mp4, c.mp4");
  });

  it("puts the Pi's words about space first, because the console keeps the first 200 characters", () => {
    expect(play.syncError(P, P, none, new Map([[B.sha256, "space"]]))).toBe("no space left on device; cannot download: b.mp4");
    expect(play.syncError(P, P, new Set([A.sha256]), new Map([[B.sha256, "failed"], [C.sha256, "space"]])))
      .toBe("no space left on device; cannot play: a.mp4; cannot download: b.mp4, c.mp4");
  });

  it("reads what plays from the playlist on screen and what downloads from the one coming in, each name once", () => {
    const N = manifest("sha256:n", [C, { ...C, position: 1 }]);
    expect(play.syncError(P, N, new Set([A.sha256]), new Map([[C.sha256, "failed"]]))).toBe("cannot play: a.mp4; cannot download: c.mp4");
    // a file that is no longer in either playlist is not named
    expect(play.syncError(N, N, new Set([A.sha256]), new Map([[B.sha256, "failed"]]))).toBe("");
  });
});

describe("play.js: the sync query", () => {
  const params = (q) => Object.fromEntries(new URLSearchParams(q));
  // the cue on screen, as the page holds it: its index in the playlist and its item
  const cue = (index, filename) => ({ index, item: item(SHA(filename[0]), { position: index, filename }), picture: false, seconds: null, ready: true });

  it("playing in the Windows app and in the Mac app", () => {
    expect(params(play.syncQuery(cue(2, "c.mp4"), "", { platform: "win32", version: "1.0.0" }))).toEqual({
      player_status: "playing", current_position: "2", current_filename: "c.mp4", player_version: "1.0.0", sync_error: "", pi_model: "Windows app" });
    expect(params(play.syncQuery(cue(0, "a.mp4"), "cannot play: b.mp4", { platform: "darwin", version: "1.2.3" }))).toEqual({
      player_status: "playing", current_position: "0", current_filename: "a.mp4", player_version: "1.2.3", sync_error: "cannot play: b.mp4", pi_model: "Mac app" });
  });

  it("idle leaves current_position and current_filename out (an empty position is a 400), and still sends sync_error", () => {
    const q = play.syncQuery(null, "cannot play: a.mp4", undefined);
    expect(params(q)).toEqual({ player_status: "idle", player_version: "1.0.0", sync_error: "cannot play: a.mp4", pi_model: "Browser" });
    expect(q).not.toMatch(/current_/);
  });

  it("sync_error is cut to its first 200 characters, as the Pi cuts it: 400 failing names give 200", () => {
    const many = Array.from({ length: 400 }, (_, n) => item(n.toString(16).padStart(64, "0"), { filename: `clip-${n}.mp4` }));
    const m = manifest("h", many);
    const error = play.syncError(m, m, new Set(many.map((it) => it.sha256)), new Map([[many[0].sha256, "space"]]));
    expect(error.length).toBeGreaterThan(5000);
    const q = play.syncQuery(cue(3, "clip-3.mp4"), error, undefined);
    expect(params(q).sync_error).toBe(error.slice(0, 200));
    expect(params(q).sync_error).toHaveLength(200);
    expect(params(q).sync_error).toMatch(/^no space left on device; cannot play: clip-0\.mp4, clip-1\.mp4, /);
    expect(q.length).toBeLessThan(400);
  });

  it("in a browser the version is 1.0.0 and the model Browser; nothing else is ever sent", () => {
    const q = play.syncQuery(cue(1, "b.mp4"), "", undefined);
    expect(params(q)).toEqual({ player_status: "playing", current_position: "1", current_filename: "b.mp4", player_version: "1.0.0", sync_error: "", pi_model: "Browser" });
    expect(q).not.toMatch(/camera_supported|decode_mode|v1\.0\.0/);
  });
});

describe("play.js: what one answer for a piece means", () => {
  it("a 206 of exactly the length asked for is stored; one of any other length stops", () => {
    expect(play.pieceEnd(206, 100, 100)).toBe("store");
    expect(play.pieceEnd(206, 99, 100)).toBe("stop");
    expect(play.pieceEnd(206, 101, 100)).toBe("stop");
  });

  it("403 is a playlist that changed, 400, 404 and 416 fail the file, anything else stops until the next sync", () => {
    expect(play.pieceEnd(403, 0, 100)).toBe("changed");
    for (const status of [400, 404, 416]) expect(play.pieceEnd(status, 0, 100), String(status)).toBe("failed");
    // 0 is no answer at all; a 200 is the whole file where a piece was asked for
    for (const status of [0, 200, 401, 408, 429, 500, 502, 503]) expect(play.pieceEnd(status, 100, 100), String(status)).toBe("stop");
  });
});

describe("play.js: a sync answer that ends the device", () => {
  it("is a 401 that says Invalid device token, and nothing else", () => {
    expect(play.gone(401, { detail: "Invalid device token" })).toBe(true);
    expect(play.gone(401, { detail: "Missing bearer token" })).toBe(false);
    expect(play.gone(401, null)).toBe(false);
    expect(play.gone(403, { detail: "Invalid device token" })).toBe(false);
    expect(play.gone(500, { detail: "Invalid device token" })).toBe(false);
  });
});

describe("play.js: a command of the console", () => {
  // `answer` as the page posts it: each result kept, and `arrives` says whether the console got it
  const post = (arrives) => {
    const results = [];
    return { results, answer: async (result) => { results.push(result); return arrives; } };
  };

  it("force-sync answers queued resync and syncs again at once", async () => {
    for (const arrives of [true, false]) {
      const p = post(arrives);
      expect(await play.obey("force-sync", p.answer)).toBe("sync");
      expect(p.results).toEqual(["queued resync"]);
    }
  });

  it("restart-mpv answers executing mpv restart and reloads only once the console has the answer", async () => {
    let p = post(true);
    expect(await play.obey("restart-mpv", p.answer)).toBe("reload");
    expect(p.results).toEqual(["executing mpv restart"]);
    p = post(false);
    expect(await play.obey("restart-mpv", p.answer)).toBeNull(); // the next sync hands it over again
    expect(p.results).toEqual(["executing mpv restart"]);
  });

  it("anything else is answered unknown command, and nothing follows", async () => {
    for (const command of ["reboot", "update-player", "projector-on", "ir-learn:power", "constructor"]) {
      const p = post(true);
      expect(await play.obey(command, p.answer), command).toBeNull();
      expect(p.results).toEqual([`unknown command: ${command}`]);
    }
  });
});

// The worker run as a browser runs it: its listeners caught, and caches, fetch and self stood in for.
// `net` answers the worker's fetches; `kept` is the cache "looper-v1" (path -> Response).
async function worker(net, cacheNames = ["looper-v1"]) {
  const on = {}, kept = new Map(), asked = [], deleted = [];
  const cache = {
    // all or nothing, as the real one
    addAll: vi.fn(async (paths) => {
      const got = await Promise.all(paths.map((p) => net(p)));
      if (got.some((res) => !res.ok)) throw new TypeError("addAll: a request failed");
      paths.forEach((p, i) => kept.set(p, got[i]));
    }),
    put: vi.fn(async (path, res) => { kept.set(path, res); }),
    match: vi.fn(async (path) => kept.get(path) && kept.get(path).clone()), // a copy each time, as the real one
  };
  vi.stubGlobal("caches", {
    open: vi.fn(async (name) => { expect(name).toBe("looper-v1"); return cache; }),
    keys: async () => cacheNames,
    delete: async (name) => { deleted.push(name); return true; },
  });
  vi.stubGlobal("fetch", vi.fn((request) => { asked.push(new URL(request.url).pathname); return net(request); }));
  const self = { addEventListener: (type, fn) => { on[type] = fn; }, skipWaiting: vi.fn(async () => {}), clients: { claim: vi.fn(async () => {}) },
    location: new URL("https://projection5000.com/play-sw.js") };
  vi.stubGlobal("self", self);
  vi.resetModules();
  await import("../public/play-sw.js");
  // One fetch event: what the worker answered with (undefined when it left the request alone).
  const ask = (path, init) => {
    let answer;
    on.fetch({ request: new Request(new URL(path, "https://projection5000.com"), init), respondWith: (p) => { answer = Promise.resolve(p); } });
    return answer;
  };
  // An event with waitUntil: resolves when what the worker asked to wait for is over.
  const run = async (type, data) => {
    const waits = [];
    on[type]({ data, waitUntil: (p) => waits.push(p) });
    await Promise.all(waits);
    return waits.length;
  };
  return { on, self, cache, kept, asked, deleted, ask, run };
}
const page = (text, status = 200) => new Response(text, { status });

describe("play-sw.js", () => {
  it("install stores exactly the seven paths, then takes over without waiting", async () => {
    const w = await worker(async () => page("x"));
    expect(Object.keys(w.on).sort()).toEqual(["activate", "fetch", "install", "message"]);
    expect(await w.run("install")).toBe(1);
    expect(w.cache.addAll).toHaveBeenCalledTimes(1);
    expect(w.cache.addAll.mock.calls[0][0]).toEqual(KEPT);
    expect([...w.kept.keys()]).toEqual(KEPT);
    expect(w.self.skipWaiting).toHaveBeenCalledTimes(1);
  });

  it("install fails when a path cannot be stored, so a half-filled worker never takes over", async () => {
    const w = await worker(async (p) => page("x", p === "/static/play.js" ? 404 : 200));
    await expect(w.run("install")).rejects.toThrow();
    expect(w.cache.addAll).toHaveBeenCalledTimes(1);
    expect(w.self.skipWaiting).not.toHaveBeenCalled();
  });

  it("activate claims the open pages and deletes every other cache", async () => {
    const w = await worker(async () => page("x"), ["looper-v0", "looper-v1", "something-else"]);
    expect(await w.run("activate")).toBe(1);
    expect(w.self.clients.claim).toHaveBeenCalledTimes(1);
    expect(w.deleted.sort()).toEqual(["looper-v0", "something-else"]);
  });

  it("answers GET for its seven paths and leaves every other request alone", async () => {
    const w = await worker(async () => page("fresh"));
    for (const p of KEPT) expect(await (await w.ask(p)).text(), p).toBe("fresh");
    expect(await (await w.ask("/play?elsewhere=1")).text()).toBe("fresh"); // the path decides, not the query
    const alone = ["/playlists", "/playlists/3", "/play/register", "/play-sw.js", "/player", "/static/style.css", "/static/app.js",
      "/static/fonts/IBMPlexMono-Regular.woff2", "/api/sync/front-k3x9", "/api/media/a.mp4", "/login", "/"];
    for (const p of alone) expect(w.ask(p), p).toBeUndefined();
    for (const method of ["POST", "HEAD"]) expect(w.ask("/play", { method }), method).toBeUndefined();
    expect(w.ask("https://elsewhere.example/play")).toBeUndefined(); // another origin's /play is not the page
    expect(w.asked).toEqual([...KEPT, "/play"]);
  });

  it("a 200 from the network is stored under its path and returned", async () => {
    const w = await worker(async () => page("fresh"));
    w.kept.set("/static/play.js", page("old"));
    expect(await (await w.ask("/static/play.js?v=2")).text()).toBe("fresh");
    expect(w.cache.put).toHaveBeenCalledTimes(1);
    expect(w.cache.put.mock.calls[0][0]).toBe("/static/play.js");
    expect(await w.kept.get("/static/play.js").text()).toBe("fresh");
  });

  it("a failure or another status gives the stored copy, and stores nothing", async () => {
    for (const net of [async () => { throw new TypeError("offline"); }, async () => page("broken", 500), async () => page("gone", 404), async () => page("partial", 206),
      async () => Response.redirect("https://projection5000.com/setup", 303)]) {
      const w = await worker(net);
      w.kept.set("/play", page("stored"));
      expect(await (await w.ask("/play")).text()).toBe("stored");
      expect(w.cache.put).not.toHaveBeenCalled();
    }
  });

  it("with nothing stored the network's own answer goes through, a failure too", async () => {
    const w = await worker(async () => page("broken", 500));
    const res = await w.ask("/play");
    expect([res.status, await res.text()]).toEqual([500, "broken"]);
    const off = await worker(async () => { throw new TypeError("offline"); });
    await expect(off.ask("/play")).rejects.toThrow("offline");
  });

  it("after 3 seconds without an answer the stored copy is returned, and the late answer is not stored", async () => {
    vi.useFakeTimers();
    let arrive;
    const w = await worker(() => new Promise((done) => { arrive = done; }));
    w.kept.set("/play", page("stored"));
    let got = null;
    w.ask("/play").then((res) => { got = res; });
    await vi.advanceTimersByTimeAsync(2900);
    expect(got).toBeNull();
    await vi.advanceTimersByTimeAsync(200);
    expect(await got.text()).toBe("stored");
    arrive(page("late"));
    await vi.advanceTimersByTimeAsync(10);
    expect(w.cache.put).not.toHaveBeenCalled();
    expect(await w.kept.get("/play").text()).toBe("stored");
  });

  // A 200 whose body comes in part: `cut` breaks the connection off, `end` finishes the body.
  const partly = () => {
    let body;
    const res = new Response(new ReadableStream({ start: (c) => { body = c; c.enqueue(new TextEncoder().encode("half of ")); } }), { status: 200 });
    return { res, cut: () => body.error(new TypeError("connection reset")), end: () => { body.enqueue(new TextEncoder().encode("it")); body.close(); } };
  };

  it("a 200 whose body breaks off gives the stored copy, and stores nothing", async () => {
    const net = partly();
    const w = await worker(async () => net.res);
    w.kept.set("/static/play.js", page("stored"));
    const got = w.ask("/static/play.js");
    net.cut();
    expect(await (await got).text()).toBe("stored");
    expect(w.cache.put).not.toHaveBeenCalled();
  });

  it("a 200 whose body is not in after 3 seconds gives the stored copy; the body that comes later is not stored", async () => {
    vi.useFakeTimers();
    const net = partly();
    const w = await worker(async () => net.res);
    w.kept.set("/static/play.js", page("stored"));
    let got = null;
    w.ask("/static/play.js").then((res) => { got = res; });
    await vi.advanceTimersByTimeAsync(2900);
    expect(got).toBeNull();
    await vi.advanceTimersByTimeAsync(200);
    expect(await got.text()).toBe("stored");
    net.end();
    await vi.advanceTimersByTimeAsync(10);
    expect(w.cache.put).not.toHaveBeenCalled();
  });

  it("a 200 whose body is in within 3 seconds is stored whole and returned whole", async () => {
    vi.useFakeTimers();
    const net = partly();
    const w = await worker(async () => net.res);
    w.kept.set("/static/play.js", page("stored"));
    let got = null;
    w.ask("/static/play.js").then((res) => { got = res; });
    await vi.advanceTimersByTimeAsync(1000);
    expect(got).toBeNull(); // the headers alone are no answer yet
    net.end();
    await vi.advanceTimersByTimeAsync(10);
    expect(await got.text()).toBe("half of it");
    expect(await w.kept.get("/static/play.js").text()).toBe("half of it");
  });

  it("after 3 seconds with nothing stored it goes on waiting for the network", async () => {
    vi.useFakeTimers();
    let arrive;
    const w = await worker(() => new Promise((done) => { arrive = done; }));
    let got = null;
    w.ask("/static/play.css").then((res) => { got = res; });
    await vi.advanceTimersByTimeAsync(5000);
    expect(got).toBeNull();
    arrive(page("late"));
    await vi.advanceTimersByTimeAsync(10);
    expect(await got.text()).toBe("late");
  });

  it("the message 'refresh' stores the seven again; when that fails the cache stays as it was", async () => {
    let up = true;
    const w = await worker(async () => (up ? page("new") : page("down", 502)));
    for (const p of KEPT) w.kept.set(p, page("old"));
    expect(await w.run("message", "refresh")).toBe(1);
    expect(w.cache.addAll.mock.calls[0][0]).toEqual(KEPT);
    expect(await w.kept.get("/static/play.js").text()).toBe("new");
    up = false;
    for (const p of KEPT) w.kept.set(p, page("kept"));
    expect(await w.run("message", "refresh")).toBe(1); // does not throw
    expect(await w.kept.get("/static/play.js").text()).toBe("kept");
    // any other message is not for it
    expect(await w.run("message", "something")).toBe(0);
    expect(await w.run("message", { refresh: true })).toBe(0);
    expect(w.cache.addAll).toHaveBeenCalledTimes(2);
  });
});

describe("the page's files as the server sends them", () => {
  const anon = (path, headers = {}) => SELF.fetch(BASE + path, { headers, redirect: "manual" });
  const text = async (path) => (await anon(path)).text();
  // A computer registered the way the page does it: a session of its own (the 200 ends it), with
  // the token GET /play puts in the meta tag.
  async function computer(name) {
    const c = new Client();
    expect((await c.login("admin", "test1234")).status).toBe(303);
    const res = await c.postJson("/play/register", { name }, { "X-CSRF-Token": await c.csrf("/play"), accept: "application/json" });
    expect(res.status).toBe(200);
    return res.json();
  }
  const sync = (d, q) => anon(`/api/sync/${d.device_id}?${q}`, { authorization: `Bearer ${d.token}` });
  const row = async (d) => (await query(
    "SELECT kind, player_status, current_position, current_filename, player_version, pi_model, last_error FROM devices WHERE device_id = ?", d.device_id))[0];

  beforeAll(async () => {
    await setupAdmin("admin", "test1234");
  });

  it("GET /play-sw.js answers the worker, never cached blind; play.js and play.css are static files", async () => {
    const sw = await anon("/play-sw.js");
    expect(sw.status).toBe(200);
    expect(sw.headers.get("cache-control")).toBe("no-cache");
    expect(sw.headers.get("content-type")).toMatch(/javascript/);
    for (const [path, type] of [["/static/play.js", /javascript/], ["/static/play.css", /text\/css/]]) {
      const res = await anon(path);
      expect(res.status, path).toBe(200);
      expect(res.headers.get("content-type"), path).toMatch(type);
      await res.arrayBuffer();
    }
  });

  it("every path the worker keeps answers 200 (one miss and its install stores nothing), and they are all the page loads", async () => {
    for (const path of KEPT) {
      const res = await anon(path);
      expect(res.status, path).toBe(200);
      await res.arrayBuffer();
    }
    // what the frame and the style sheet ask for is in the list
    const frame = await text("/play");
    const asks = [...frame.matchAll(/(?:href|src)="(\/static\/[^"]+)"/g)].map((m) => m[1]);
    const fonts = [...(await text("/static/play.css")).matchAll(/url\("?([^")]+)"?\)/g)].map((m) => m[1]);
    expect(asks.sort()).toEqual(["/static/play.css", "/static/play.js", "/static/sha256.js"]);
    expect(fonts.sort()).toEqual(KEPT.filter((p) => p.includes("/fonts/")).sort());
  });

  it("the frame holds the one masthead the idle screen is made from (contracts E15)", async () => {
    const frame = await text("/play");
    expect(frame.match(/class="masthead"/g)).toHaveLength(1);
    expect(frame).toMatch(/<header class="masthead">\s*<svg viewBox="0 0 64 64"[\s\S]*>MATT BROWN'S<[\s\S]*>PROJECTION5000<[\s\S]*<\/header>/);
    expect(await text("/static/play.js")).toContain("idle.appendChild(document.querySelector('.masthead').cloneNode(true))");
  });

  it("play.js keeps to the rules of contracts B4 it holds outside its plain functions", async () => {
    const js = await text("/static/play.js");
    for (const rule of [
      "cache: 'no-store', credentials: 'omit'", // every device call: never a cached answer, never the console's cookie
      "Authorization: 'Bearer ' + device.token",
      "register('/play-sw.js', { scope: '/play' })",
      "api('media/' + encodeURIComponent(item.filename)", // the page's own origin, never the manifest's url
      "setInterval(sync, 30000)",
      "Math.max(15, shotEvery)", // a screenshot at most every 15 seconds
      "postMessage('refresh')",
      // what the plain functions decide is what the page does: the sync's own answer, the command's result, the piece's end
      "const got = await api('sync/' + encodeURIComponent(device.device_id) + '?' + query, null, (res) => res.json().then((body) => ({ status: res.status, body })));\n      if (gone(got.status, got.body)) {",
      "const then = await obey(cmd.command, answer);\n    if (then === 'sync') syncAgain = true;\n    else if (then === 'reload') await leave();",
      "const end = pieceEnd(got.status, got.blob ? got.blob.size : 0, b - a + 1);\n      if (end !== 'store') return end;",
      // the element on screen that breaks after the copy underneath (the same file) told first goes to the fresh copy
      "if (c) spoiled(c); else if (on && on.s === s) cut();",
      // the end a cue learns is its file's and cut-off's only once that play-through reaches its end in sight (not at a cut)
      "c.seen = seenAfter(c.seen, m.mediaTime);",
      "const tail = tails[tailKey(c)];\n          const left = (endOf(v.duration, s.first, c.seconds, tail && tail.end) - m.mediaTime) * 1000;",
      "const tailKey = (c) => c.item.sha256 + ':' + (c.seconds || '');",
      "document.addEventListener('visibilitychange', () => { if (on) on.unseen = true; });",
      "if (on.seen && !on.unseen && (on.early || mayEndEarly(on.s.v))) tails[tailKey(on)] = kept(tails[tailKey(on)], on.seen);",
      // and so does a play-through whose `ended` came well before the end its frames counted down to, on the display's clock:
      // a sound the browser does not decode (AC-3, DTS) or a duration longer than the frames held the next clip's first frame at every loop point;
      // only once that countdown began: an `ended` before it closes a still held past it (hold.mp4's picture with AC-3, or in a WebM
      // whose duration is longer), which the end it taught cut to one frame from the second loop on
      "c.ends = m.expectedDisplayTime + left;",
      "on.early = armed && performance.now() < on.ends - 50;\n      loopPoint();",
      // a pause from outside: the video on screen goes on at once, or when the page is shown again
      "if (v && v.paused && !v.ended && !v.error && !document.hidden) play(v);",
      "v.addEventListener('pause', () => { if (on && on.s === s) goOn(); });",
      "document.addEventListener('visibilitychange', goOn);",
      // and the video that comes up already started: a pause from outside in its head start stopped it underneath
      "on = c;\n    up = null;\n    if (c.started) goOn();",
      // a file gets one more try after an error, again after each play-through to its end (contracts E16a, its first
      // play-through included), and what is passed over is tried again every five minutes, as the Pi does
      "const sha = c.item.sha256, retry = !spent.has(sha);\n    spent.add(sha);",
      // a video that comes up with sound and no picture (no error is raised) is a file that will not play
      "s.v.addEventListener('canplaythrough', () => { if (up === c) (s.v.videoWidth ? rehearse(c) : spoiled(c)); }, { once: true });",
      // and stays named in sync_error until a try plays it to its end (B4: sent on every sync while it lasts), so
      // the console never closes the sync-error alert for a recovery that did not happen
      "spent.delete(on.item.sha256);\n      retrying.delete(on.item.sha256);",
      "setInterval(() => {\n    if (!unplayable.size) return;\n    unplayable.forEach((sha) => retrying.add(sha));\n    unplayable = new Set();\n    if (!on && !up) advance(-1, true);\n  }, 300000);",
      "unplayable = new Set();\n    retrying.clear();",
      // what failed for lack of space is fetched again once a deletion has made room
      "failed.forEach((why, sha) => { if (why === 'space') failed.delete(sha); });",
      // nothing left to fetch: what a download given up halfway left behind goes
      "if (hashOf(shown) !== null) tidy();\n    } finally {\n      fetching = false;",
      // the keep list, and the sync names what is on screen, never what is only cued
      "const old = stale(keys, shown, coming, inFlight);",
      "const query = syncQuery(on, syncError(shown, wanted(), new Set([...unplayable, ...retrying]), failed), looper);",
      // a browser asks for the wake lock at once, not only at the click
      "awake();\n      document.addEventListener('visibilitychange', awake);",
      // the first sync waits for the first picture, at most 10 seconds
      "return Promise.race([begun, sleep(10000)]);",
      // the computer is added only once the browser has shown that it stores what the answer holds
      "localStorage.setItem('looper.device', 'x'.repeat(512));",
      // every part of a piece body resets the silence timer
      "transform: (part, out) => { alive(); out.enqueue(part); }",
      // slow is not broken: a copy not ready after 10 s is cued again, never named in sync_error
      "if (document.hidden || (c.s && !c.s.v.readyState)) waitFor(c); else cue(c.item, c.index);",
      // but a picture is never read again while it loads: one slow to fail would start over each time and never fail
      "function waitFor(c) {\n    if (c.picture) return;",
      // a WebP too big to show never reaches a decoder: its first bytes say it is one, whatever its name
      "const head = new Uint8Array(await list[0].slice(0, PROBE).arrayBuffer());\n    if (tooBig(item, head)) throw new Error('too big a WebP');",
      // a screenshot due in the half second before a swap is put off by 600 ms, once
      "if (armed && !putOff) {",
      // no stored file reaches a decoder unless its first bytes are of the class its name says: as many as FFmpeg's first probe reads
      "if (!looksLike(item.filename, head)) throw new Error('not the class its name says');",
      "const PROBE = 2048;",
      // nor a GIF or PNG whose frames lie too far apart: framed() walks its headers, once for a file it passes
      "if (!near[item.sha256] && !(near[item.sha256] = await framed(file))) throw new Error('frames too far apart');",
    ]) expect(js).toContain(rule);
  });

  it("the three files hold none of the newer features the brief names (Chrome 102), and write a name as text only", async () => {
    const js = `${await text("/static/play.js")}\n${await text("/play-sw.js")}`;
    const css = await text("/static/play.css");
    expect(js).not.toMatch(/AbortSignal\.(timeout|any)|\.toSorted\(|\.toReversed\(|\.toSpliced\(|\.with\(|Object\.groupBy|Map\.groupBy|Promise\.withResolvers|Array\.fromAsync|URL\.canParse|structuredClone\(.*transfer/);
    expect(js).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function/);
    expect(css).not.toMatch(/:has\(|\d[dsl]v[hw]\b|color-mix\(|@container|@layer|&\s*[.:#>[]/);
    expect(css).toContain("[hidden] { display: none !important; }");
    expect(css).toMatch(/#play-stage \{[^}]*cursor: none;/);
  });

  it("nothing on the stage is quite opaque, so the video underneath keeps its frames for the loop point (F1)", async () => {
    const css = await text("/static/play.css");
    expect(css).toContain("#play-stage video, #play-stage img { opacity: 0.999; }");
    // a video's black is the picture's: one of its own, under the opacity, costs the video a pass of its own
    expect(css).not.toMatch(/#play-stage video[^{]*\{[^}]*background/);
    expect(css).toMatch(/#play-stage img, #play-idle \{ background: #000; \}/);
  });

  it("the sync query is one the device API takes, and the devices row gets its status, file, version and model from it", async () => {
    const d = await computer("Front window");
    expect(d.device_id).toMatch(/^front-window-[a-z0-9]{4}$/);
    let res = await sync(d, play.syncQuery({ index: 2, item: item(SHA("c"), { filename: "c.mp4" }) }, "cannot play: b.mp4", { platform: "win32", version: "1.0.0" }));
    expect(res.status).toBe(200);
    const body = await res.json();
    // what the page reads of the answer
    expect(body.device).toEqual({ id: d.device_id, name: "Front window" });
    expect(Array.isArray(body.commands)).toBe(true);
    expect(typeof body.screenshot_interval_seconds).toBe("number");
    expect(await row(d)).toEqual({ kind: "computer", player_status: "playing", current_position: 2, current_filename: "c.mp4",
      player_version: "1.0.0", pi_model: "Windows app", last_error: "cannot play: b.mp4" });

    res = await sync(d, play.syncQuery(null, "", undefined));
    expect(res.status).toBe(200);
    expect(await row(d)).toEqual({ kind: "computer", player_status: "idle", current_position: null, current_filename: null,
      player_version: "1.0.0", pi_model: "Browser", last_error: null });
    // what the page must never send: an empty position
    expect((await sync(d, "player_status=idle&current_position=")).status).toBe(400);
  });

  it("each piece range of a stored file answers 206 with exactly the bytes asked for, and the manifest names what the page needs", async () => {
    const d = await computer("Back room");
    const size = PIECE + 10;
    const bytes = new Uint8Array(size);
    bytes.set([1, 2, 3], 0);
    bytes.set([4, 5, 6, 7], PIECE - 2); // across the piece boundary
    bytes.set([8, 9], size - 2);
    await env.MEDIA.put("media/0123456789abcdef_big.mp4", bytes, { httpMetadata: { contentType: "video/mp4" } });
    const owner = (await query("SELECT id FROM users WHERE username = 'admin'"))[0].id;
    const ins = async (sql, ...p) => (await env.DB.prepare(sql).bind(...p).run()).meta.last_row_id;
    const mediaId = await ins("INSERT INTO media (filename, original_name, media_type, size_bytes, duration_seconds, sha256, owner_id) VALUES ('0123456789abcdef_big.mp4', 'big.mp4', 'video', ?, 12.5, ?, ?)", size, SHA("9"), owner);
    const playlistId = await ins("INSERT INTO playlists (owner_id, name, legacy_name) VALUES (?, 'big', 'big-legacy')", owner);
    await ins("INSERT INTO playlist_items (playlist_id, media_id, position, duration_override_seconds) VALUES (?, ?, 0, 5)", playlistId, mediaId);
    await query("UPDATE devices SET playlist_id = ? WHERE device_id = ?", playlistId, d.device_id);

    const m = await (await sync(d, play.syncQuery(null, "", undefined))).json();
    expect(m.playlist.hash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(m.playlist.items).toEqual([{ position: 0, filename: "0123456789abcdef_big.mp4", sha256: SHA("9"), size_bytes: size, media_type: "video",
      natural_duration_seconds: 12.5, effective_duration_seconds: 5, url: `${BASE}/api/media/0123456789abcdef_big.mp4` }]);
    expect(play.showing(m.playlist.items[0])).toEqual({ picture: false, seconds: 5 });

    const ranges = play.ranges(m.playlist.items[0].size_bytes);
    expect(ranges).toEqual([[0, PIECE - 1], [PIECE, PIECE + 9]]);
    const got = [];
    for (const [a, b] of ranges) {
      const res = await anon(`/api/media/${encodeURIComponent(m.playlist.items[0].filename)}`, { authorization: `Bearer ${d.token}`, range: `bytes=${a}-${b}` });
      expect(res.status).toBe(206);
      expect(res.headers.get("content-range")).toBe(`bytes ${a}-${b}/${size}`);
      const part = new Uint8Array(await res.arrayBuffer());
      expect(part.length).toBe(b - a + 1);
      got.push(part);
    }
    expect([...got[0].subarray(0, 3)]).toEqual([1, 2, 3]);
    expect([...got[0].subarray(PIECE - 2)]).toEqual([4, 5]);
    expect([...got[1].subarray(0, 2)]).toEqual([6, 7]);
    expect([...got[1].subarray(8)]).toEqual([8, 9]);
    // a file that left the playlist is a 403, which the page reads as "the playlist changed"
    await query("DELETE FROM playlist_items WHERE playlist_id = ?", playlistId);
    const gone = await anon("/api/media/0123456789abcdef_big.mp4", { authorization: `Bearer ${d.token}`, range: "bytes=0-9" });
    expect([gone.status, (await gone.json()).detail]).toEqual([403, "file is not in this device's playlist"]);
    // and a deleted computer's sync is the 401 the page takes as its end
    await query("DELETE FROM devices WHERE device_id = ?", d.device_id);
    const dead = await sync(d, play.syncQuery(null, "", undefined));
    expect([dead.status, (await dead.json()).detail]).toEqual([401, "Invalid device token"]);
  });
});
