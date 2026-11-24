// public/map-grid.js, the Map page's camera maths, on synthetic camera frames: the Pi's calibration
// patterns (the numbered grid with its labels, white, black and the Gray-code stripes) traced through
// a surface homography and a wide-angle (barrel) lens, then room light, the camera's blur, noise and
// an exposure that moves a little between frames, as the Pi's Wyze camera would see them. Each
// scenario decodes the stripes, finds and numbers the crossings, builds the mesh and checks it
// against the known geometry.
import { describe, expect, it } from "vitest";
import {
  apply, calibrate, camToProj, CELL, decodeCells, findCrossings, fitHomography, grayCode, grayDecode, invert, labelCrossings,
  lineAt, projToCam,
} from "../public/map-grid.js";

const PW = 1920, PH = 1080;                                  // projector output
const CW = 1280, CH = 720;                                   // camera frame (the Wyze sends 1920 x 1080: this is the harder case)
const COLS = Math.ceil(PW / CELL), ROWS = Math.ceil(PH / CELL);
const NX = Math.ceil(Math.log2(COLS)), NY = Math.ceil(Math.log2(ROWS));
const KINDS = ["grid", "white", "black", ...Array.from({ length: NX }, (_, b) => `gx${b}`), ...Array.from({ length: NY }, (_, b) => `gy${b}`)];

function seeded(seed) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
}

// --------------------------------------------------------------- the Pi's patterns ---

// The labels as numgrid.py draws them: "x,y" in a 16 px-a-character font at (x + 8, y + 8), moved
// inside the frame at the right and bottom edges, on a black box from 4 px left of the text to 4 px
// right of it and from 6 to 34 px below the text's top (Pillow fills both ends: measured on
// numgrid.py's own picture). The digits here are 7-segment strokes 3 px thick: the same size and
// stroke lengths as IBM Plex Mono's, which is what matters to the finder.
const SEGMENTS = { 0: "abcdef", 1: "bc", 2: "abdeg", 3: "abcdg", 4: "bcfg", 5: "acdfg", 6: "acdefg", 7: "abc", 8: "abcdefg", 9: "abcdfg" };
const STROKE = { a: [2, 14, 9, 12], b: [11, 14, 9, 19], c: [11, 14, 18, 28], d: [2, 14, 25, 28], e: [2, 5, 18, 28], f: [2, 5, 9, 19], g: [2, 14, 17, 20] };
const LABELS = [];
for (const y of [...Array.from({ length: Math.ceil(PH / 200) }, (_, k) => 200 * k), PH - 2]) {
  for (const x of [...Array.from({ length: Math.ceil(PW / 200) }, (_, k) => 200 * k), PW - 2]) {
    const text = x === PW - 2 && y === PH - 2 ? `${PW},${PH}` : `${x},${y}`;
    const tx = x < PW - 100 ? x + 8 : x - 8 - 16 * text.length, ty = y < PH - 60 ? y + 8 : y - 40;
    LABELS.push({ text, tx, ty, x0: tx - 4, x1: tx + 16 * text.length + 5, y0: ty + 6, y1: ty + 35 });
  }
}
// labels by the 40 px cells they touch, so a lookup checks one or two
const LABELS_AT = new Map();
for (const l of LABELS) {
  for (let cy = Math.floor(l.y0 / CELL); cy <= Math.floor((l.y1 - 1) / CELL); cy++) {
    for (let cx = Math.floor(l.x0 / CELL); cx <= Math.floor((l.x1 - 1) / CELL); cx++) {
      const k = cx + cy * 1000;
      LABELS_AT.set(k, [...(LABELS_AT.get(k) || []), l]);
    }
  }
}

// The grid's brightness (0..1) at projector point (X, Y): label box and digits on top, the 4 px
// white major lines (every 200 px, and the first and last) over the 2 px grey (150) minor ones.
function gridAt(X, Y) {
  for (const l of LABELS_AT.get(Math.floor(X / CELL) + Math.floor(Y / CELL) * 1000) || []) {
    if (X < l.x0 || X >= l.x1 || Y < l.y0 || Y >= l.y1) continue;
    const k = Math.floor((X - l.tx) / 16), lx = X - l.tx - 16 * k, ly = Y - l.ty;
    const ch = l.text[k];
    if (ch === ",") return lx >= 6 && lx < 9 && ly >= 24 && ly < 32 ? 1 : 0;
    if (!ch) return 0;
    return [...SEGMENTS[ch]].some((s) => lx >= STROKE[s][0] && lx < STROKE[s][1] && ly >= STROKE[s][2] && ly < STROKE[s][3]) ? 1 : 0;
  }
  const level = (v, size) => {
    const k = Math.round((v - 1) / CELL), o = v - CELL * k;
    if (v >= size - 3) return 1;                              // the last line, size - 2, 4 px
    if (k % 5 === 0 && o >= -1 && o < 3) return 1;           // major: x - 1 .. x + 2
    return o >= 0 && o < 2 ? 150 / 255 : 0;                   // minor: x .. x + 1
  };
  return Math.max(level(X, PW), level(Y, PH));
}

// --------------------------------------------------------------------- the camera ---

// k1 < 0 is barrel distortion. Camera point = distort(ideal point).
const F = CW / 2;
function distort([x, y], k1) {
  const nx = (x - CW / 2) / F, ny = (y - CH / 2) / F, s = 1 + k1 * (nx * nx + ny * ny);
  return [CW / 2 + nx * s * F, CH / 2 + ny * s * F];
}
function undistort([x, y], k1) {
  const nx = (x - CW / 2) / F, ny = (y - CH / 2) / F;
  let ux = nx, uy = ny;
  for (let it = 0; it < 30; it++) {
    const s = 1 + k1 * (ux * ux + uy * uy);
    ux += nx - ux * s;
    uy += ny - uy * s;
  }
  return [CW / 2 + ux * F, CH / 2 + uy * F];
}

// The camera's pictures of every pattern of a scene: `see(ideal point)` answers the projector point
// whose light lands there and how bright that surface comes out ({p, gain}), or null where no
// projector light arrives. 4 x 4 samples a pixel (a 2 px line is under one camera pixel high), a
// [1 4 6 4 1] blur (the lens and the JPEGs: a pixel's worth either way), room light from the left,
// noise, and each frame's own exposure (the camera's auto exposure). -> {kind: image}
function shoot(see, k1, rnd, { ambient = 45, light = 150, noise = 3 } = {}) {
  const N = 4;
  // ideal points of the pixel corners, interpolated for the samples (the lens is smooth)
  const ux = new Float32Array((CW + 1) * (CH + 1)), uy = new Float32Array((CW + 1) * (CH + 1));
  for (let y = 0; y <= CH; y++) {
    for (let x = 0; x <= CW; x++) {
      const [a, b] = undistort([x, y], k1);
      ux[y * (CW + 1) + x] = a;
      uy[y * (CW + 1) + x] = b;
    }
  }
  const lit = KINDS.map(() => new Float32Array(CW * CH));
  const [G, WH, , ...BITS] = lit;
  for (let y = 0; y < CH; y++) {
    for (let x = 0; x < CW; x++) {
      const i00 = y * (CW + 1) + x, i10 = i00 + 1, i01 = i00 + CW + 1, i11 = i01 + 1, o = y * CW + x;
      for (let sy = 0; sy < N; sy++) {
        for (let sx = 0; sx < N; sx++) {
          const fx = (sx + 0.5) / N, fy = (sy + 0.5) / N;
          const ix = (ux[i00] * (1 - fx) + ux[i10] * fx) * (1 - fy) + (ux[i01] * (1 - fx) + ux[i11] * fx) * fy;
          const iy = (uy[i00] * (1 - fx) + uy[i10] * fx) * (1 - fy) + (uy[i01] * (1 - fx) + uy[i11] * fx) * fy;
          const hit = see([ix, iy]);
          if (!hit) continue;
          const [X, Y] = hit.p, g = hit.gain / (N * N);
          if (!(X >= 0 && Y >= 0 && X < PW && Y < PH)) continue;
          G[o] += g * gridAt(X, Y);
          WH[o] += g;
          const col = grayCode(Math.floor(X / CELL)), row = grayCode(Math.floor(Y / CELL));
          for (let b = 0; b < NX; b++) if ((col >> b) & 1) BITS[b][o] += g;
          for (let b = 0; b < NY; b++) if ((row >> b) & 1) BITS[NX + b][o] += g;
        }
      }
    }
  }
  const frames = {};
  KINDS.forEach((kind, n) => {
    const exposure = kind === "white" ? 0.9 : kind === "black" ? 1.05 : 0.95 + 0.1 * rnd();
    const img = new Float32Array(CW * CH);
    for (let y = 0; y < CH; y++) {
      for (let x = 0; x < CW; x++) {
        const r2 = ((x - CW / 2) ** 2 + (y - CH / 2) ** 2) / F ** 2;
        img[y * CW + x] = ambient * (0.6 + (0.4 * x) / CW) + light * (1 - 0.25 * r2) * lit[n][y * CW + x];
      }
    }
    const K = [1, 4, 6, 4, 1];
    const rowsBlur = new Float32Array(CW * CH);
    for (let y = 0; y < CH; y++) {
      for (let x = 0; x < CW; x++) {
        let s = 0;
        for (let d = -2; d <= 2; d++) s += img[y * CW + Math.min(CW - 1, Math.max(0, x + d))] * K[d + 2];
        rowsBlur[y * CW + x] = s / 16;
      }
    }
    const data = new Uint8ClampedArray(CW * CH);
    for (let y = 0; y < CH; y++) {
      for (let x = 0; x < CW; x++) {
        let s = 0;
        for (let d = -2; d <= 2; d++) s += rowsBlur[Math.min(CH - 1, Math.max(0, y + d)) * CW + x] * K[d + 2];
        const gauss = Math.sqrt(-2 * Math.log(1 - rnd())) * Math.cos(2 * Math.PI * rnd());
        data[y * CW + x] = Math.round((s / 16) * exposure + noise * gauss);
      }
    }
    frames[kind] = { w: CW, h: CH, data };
  });
  return frames;
}

// The pictures as public/map.js hands them over: the stripe frames as gx / gy lists.
const calibrated = (frames) => calibrate({ ...frames, gx: KINDS.filter((k) => k.startsWith("gx")).map((k) => frames[k]), gy: KINDS.filter((k) => k.startsWith("gy")).map((k) => frames[k]) }, { w: PW, h: PH });

const err = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
// where the projector's frame corners land in the camera (ideal, before the lens), as fractions of
// the camera frame, in projector order TL, TR, BR, BL
const homography = (quad) => fitHomography([[0, 0], [PW, 0], [PW, PH], [0, PH]], quad.map(([x, y]) => [x * CW, y * CH]));
const lattice = (p) => [lineAt(p.i, COLS, PW), lineAt(p.j, ROWS, PH)];
// Every numbered crossing within 2 camera px of where it really is (a wrong number would be a
// cell, 13 px, or more off; a crossing the labels hide is put there from its neighbours), and the
// typical one within a fifth of a pixel.
function accurate(pairs, truth) {
  const e = pairs.map((p) => err(p.cam, truth(p.proj)));
  pairs.forEach((p, n) => expect(e[n], `crossing ${p.i},${p.j}`).toBeLessThan(2));
  expect(e.sort((a, b) => a - b)[e.length >> 1]).toBeLessThan(0.2);
}

describe("numbered grid + Gray code on synthetic camera frames", () => {
  // One plane seen through a homography and the lens: every numbered crossing where it really is,
  // and the mesh within 2 projector px both ways inside the frame.
  for (const [name, quad, k1] of [
    ["a wall, keystoned and turned a little", [[0.22, 0.25], [0.76, 0.3], [0.74, 0.78], [0.2, 0.72]], -0.2],
    ["an upside-down camera", [[0.77, 0.76], [0.24, 0.78], [0.25, 0.27], [0.75, 0.25]], -0.25],
  ]) {
    it(name, () => {
      const H = homography(quad);
      const truth = (p) => distort(apply(H, p), k1);
      const rnd = seeded(name.length * 7919);
      const Hi = invert(H);
      const { pairs, mesh } = calibrated(shoot((c) => ({ p: apply(Hi, c), gain: 1 }), k1, rnd));
      // nearly all of the 49 x 28 crossings (found, or put in from their neighbours where a label
      // hides them), every one numbered right
      expect(pairs.length).toBeGreaterThan(1300);
      for (const p of pairs) expect(p.proj).toEqual(lattice(p));
      accurate(pairs, truth);
      expect(mesh.length).toBeGreaterThan(1200);
      // a cell or more in from the frame's edges: within 2 projector px (0.7 camera px the other
      // way). In the outer cells the labels hide most of the last two rows and columns, so the mesh
      // reaches out to them from further in: within 5 px there, and 8 at the frame's very corners.
      for (let n = 0; n < 600; n++) {
        const p = [PW * rnd(), PH * rnd()];
        const edge = p[0] < CELL || p[1] < CELL || p[0] > PW - CELL || p[1] > PH - CELL;
        expect(err(camToProj(mesh, truth(p)), p), `camToProj ${p}`).toBeLessThan(edge ? 5 : 2);
        expect(err(projToCam(mesh, p), truth(p)), `projToCam ${p}`).toBeLessThan(edge ? 1.7 : 0.7);
      }
      for (const p of [[0, 0], [PW, 0], [PW, PH], [0, PH]]) {
        expect(err(camToProj(mesh, truth(p)), p), `corner ${p}`).toBeLessThan(8);
      }
    });
  }

  // A wall and a step in front of it: the projector's rows from 770 down, between x 510 and 1390,
  // land on the step's face, which the camera (above the projector) sees lower and bigger than the
  // wall would be, so the step's top edge leaves a band of wall the projector cannot reach and its
  // sides hide a little of the wall. No cell of the mesh may join the two surfaces, and each maps
  // on its own.
  it("a wall and a step: no cell bridges the two, and each maps right", () => {
    const k1 = -0.2;
    const Hw = homography([[0.22, 0.25], [0.76, 0.3], [0.74, 0.78], [0.2, 0.72]]);
    const c = apply(Hw, [950, 925]);
    // the step's face: 6% bigger about its middle and 7 camera px lower than the wall would be there
    const Hs = mulH([1.06, 0, -0.06 * c[0], 0, 1.06, 7 - 0.06 * c[1], 0, 0, 1], Hw);
    const Hsi = invert(Hs), Hwi = invert(Hw);
    const onStep = ([X, Y]) => X >= 510 && X < 1390 && Y >= 770;
    const see = (q) => {
      const s = apply(Hsi, q);
      if (onStep(s)) return { p: s, gain: 1.15 };
      const w = apply(Hwi, q);
      return onStep(w) ? null : { p: w, gain: 1 }; // the wall behind the step: in its shadow
    };
    const truth = (p) => distort(apply(onStep(p) ? Hs : Hw, p), k1);
    const rnd = seeded(4242);
    const { pairs, mesh } = calibrated(shoot(see, k1, rnd));
    accurate(pairs, truth);
    const step = mesh.filter((m) => m.P.every(onStep)), wall = mesh.filter((m) => !m.P.some(onStep));
    expect(step.length + wall.length, "cells on both surfaces").toBe(mesh.length);
    expect(step.length).toBeGreaterThan(80);
    expect(wall.length).toBeGreaterThan(600);
    // a cell away from the step's edges maps right on either surface (as on one wall, looser in the
    // frame's outer cells)
    const near = ([X, Y]) => Y > 710 && X > 450 && X < 1450 && (Y < 830 || X < 570 || X > 1330);
    let checked = 0;
    for (let n = 0; n < 600; n++) {
      const p = [PW * rnd(), PH * rnd()];
      if (near(p)) continue;
      checked++;
      const edge = p[0] < CELL || p[1] < CELL || p[0] > PW - CELL || p[1] > PH - CELL;
      expect(err(camToProj(mesh, truth(p)), p), `camToProj ${p} on the ${onStep(p) ? "step" : "wall"}`).toBeLessThan(edge ? 5 : 2);
    }
    expect(checked).toBeGreaterThan(400);
  });

  it("frames with no pattern in them give no crossings", () => {
    const frames = shoot(() => null, -0.2, seeded(1));
    const cells = decodeCells({ ...frames, gx: [frames.gx0], gy: [frames.gy0] }, { w: PW, h: PH });
    expect(cells.data.filter((v) => v >= 0).length, "pixels the noise gave a code").toBeLessThan((CW * CH) / 1000);
    expect(labelCrossings(findCrossings(frames.grid, 14), cells)).toEqual([]);
    expect(calibrated(frames)).toEqual({ pairs: [], mesh: [] });
    expect(camToProj([], [1, 1])).toBeNull();
  });
});

function mulH(A, B) {
  const C = new Array(9).fill(0);
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) for (let k = 0; k < 3; k++) C[3 * i + j] += A[3 * i + k] * B[3 * k + j];
  return C;
}

describe("Gray code", () => {
  it("grayDecode undoes grayCode, and neighbours differ in one bit", () => {
    for (let n = 0; n < 4096; n++) {
      expect(grayDecode(grayCode(n))).toBe(n);
      const flips = grayCode(n) ^ grayCode(n + 1);
      expect(flips & (flips - 1)).toBe(0);
    }
  });

  it("lineAt: every 40 px plus one, the frame's first and last line 1.5 px inside it", () => {
    expect([0, 1, 5, 47, 48].map((k) => lineAt(k, 48, 1920))).toEqual([1.5, 41, 201, 1881, 1918.5]);
    expect([0, 26, 27].map((k) => lineAt(k, 27, 1080))).toEqual([1.5, 1041, 1078.5]);
  });
});

describe("homographies", () => {
  const H = [1.2, 0.1, -40, -0.05, 0.9, 25, 0.0002, -0.0001, 1];

  it("fitHomography reproduces a known homography from 4 points and from many (least squares)", () => {
    const src = [[0, 0], [1920, 0], [1920, 1080], [0, 1080]];
    const exact = fitHomography(src, src.map((p) => apply(H, p)));
    for (const p of [[100, 900], [960, 540], [1800, 30]]) expect(err(apply(exact, p), apply(H, p))).toBeLessThan(1e-6);
    const rnd = seeded(7);
    const many = Array.from({ length: 40 }, () => [1920 * rnd(), 1080 * rnd()]);
    const fit = fitHomography(many, many.map((p) => apply(H, p).map((v) => v + (rnd() - 0.5) * 0.02)));
    for (const p of [[100, 900], [960, 540], [1800, 30]]) expect(err(apply(fit, p), apply(H, p))).toBeLessThan(0.05);
  });

  it("invert undoes a homography; fitHomography(dst, src) is its inverse", () => {
    const Hi = invert(H);
    const back = fitHomography([[0, 0], [1, 0], [1, 1], [0, 1]].map((p) => apply(H, p)), [[0, 0], [1, 0], [1, 1], [0, 1]]);
    for (const p of [[0, 0], [640, 360], [1919, 1079], [-50, 2000]]) {
      expect(err(apply(Hi, apply(H, p)), p)).toBeLessThan(1e-6);
      expect(err(apply(back, apply(H, p)), p)).toBeLessThan(1e-6);
    }
  });

  it("degenerate input: no homography, no inverse", () => {
    expect(fitHomography([[0, 0], [1, 1], [2, 2], [3, 3]], [[0, 0], [1, 0], [1, 1], [0, 1]])).toBeNull();
    expect(invert([1, 2, 3, 2, 4, 6, 0, 0, 1])).toBeNull();
  });
});
