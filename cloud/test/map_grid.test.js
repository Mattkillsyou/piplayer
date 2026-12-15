// public/map-grid.js, the Map page's camera maths, on synthetic camera frames: the Pi's calibration
// patterns (the numbered grid with its labels, white, black, the Gray-code stripes and the fringes)
// traced through a surface homography and a wide-angle (barrel) lens, then room light, the camera's
// blur, noise and an exposure that moves a little between frames, as the Pi's Wyze camera would see
// them. Each scenario decodes the stripes, finds and numbers the crossings (or fits the fringes'
// lattice), builds the mesh and checks it against the known geometry.
import { describe, expect, it } from "vitest";
import {
  apply, buildMesh, calibrate, camToProj, CELL, decodeCells, decodePhase, findCrossings, fitHomography, grayCode, grayDecode, invert,
  keptCalibration, keptPairs, labelCrossings, latticePairs, latticeStep, lineAt, packLattice, projToCam, unpackLattice,
} from "../public/map-grid.js";

const PW = 1920, PH = 1080;                                  // projector output
const CW = 1280, CH = 720;                                   // camera frame (the Wyze sends 1920 x 1080: this is the harder case)
const COLS = Math.ceil(PW / CELL), ROWS = Math.ceil(PH / CELL);
const NX = Math.ceil(Math.log2(COLS)), NY = Math.ceil(Math.log2(ROWS));
const STEPS = 8;                                             // fringes a side (mapping.py PHASE_STEPS)
const KINDS = ["grid", "white", "black", ...Array.from({ length: NX }, (_, b) => `gx${b}`), ...Array.from({ length: NY }, (_, b) => `gy${b}`),
  "hx", "hy", ...Array.from({ length: STEPS }, (_, k) => `px${k}`), ...Array.from({ length: STEPS }, (_, k) => `py${k}`)];
// The fringes as mapping.py draws them: per projector pixel x, round(127.5 + 127.5 cos(2 pi ((x + 0.5)
// / 40 - k / 8))), as a share of white.
const fringe = (size) => Array.from({ length: STEPS }, (_, k) => Float32Array.from({ length: size },
  (_, x) => Math.round(127.5 + 127.5 * Math.cos(2 * Math.PI * ((x + 0.5) / CELL - k / STEPS))) / 255));
const FRINGE_X = fringe(PW), FRINGE_Y = fringe(PH);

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
// noise, each frame's own exposure (the camera's auto exposure) and the camera's response curve
// (`gamma`: 255 (light / 255) ^ gamma). -> {kind: image}
function shoot(see, k1, rnd, { ambient = 45, light = 150, noise = 3, gamma = 1 } = {}) {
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
  const [G, WH, , ...REST] = lit;
  const BITS = REST.slice(0, NX + NY), [HX, HY] = REST.slice(NX + NY, NX + NY + 2);
  const PX = REST.slice(NX + NY + 2, NX + NY + 2 + STEPS), PY = REST.slice(NX + NY + 2 + STEPS);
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
          const px = Math.floor(X), py = Math.floor(Y);
          if (grayCode(Math.floor(X / (CELL / 2))) & 1) HX[o] += g;
          if (grayCode(Math.floor(Y / (CELL / 2))) & 1) HY[o] += g;
          for (let k = 0; k < STEPS; k++) {
            PX[k][o] += g * FRINGE_X[k][px];
            PY[k][o] += g * FRINGE_Y[k][py];
          }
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
        data[y * CW + x] = Math.round(255 * (Math.max(0, (s / 16) * exposure) / 255) ** gamma + noise * gauss);
      }
    }
    frames[kind] = { w: CW, h: CH, data };
  });
  return frames;
}

// The pictures as public/map.js hands them over: the stripe frames as gx / gy lists, and for a Pi
// with fringes (`fringed`) the fringes as px / py lists.
const listed = (frames, axis) => KINDS.filter((k) => k.startsWith(axis)).map((k) => frames[k]);
const calibrated = (frames) => calibrate({ ...frames, gx: listed(frames, "gx"), gy: listed(frames, "gy") }, { w: PW, h: PH });
const withFringes = (frames) => ({ ...frames, gx: listed(frames, "gx"), gy: listed(frames, "gy"), px: listed(frames, "px"), py: listed(frames, "py") });
const fringed = (frames) => calibrate(withFringes(frames), { w: PW, h: PH });

const err = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
// A wall and a step in front of it: the projector's rows from 770 down, between x 510 and 1390,
// land on the step's face, which the camera (above the projector) sees lower and bigger than the
// wall would be, so the step's top edge leaves a band of wall the projector cannot reach and its
// sides hide a little of the wall. No cell of a mesh may join the two surfaces, and each maps on
// its own.
function stepScene() {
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
  return { see, truth: (p) => distort(apply(onStep(p) ? Hs : Hw, p), k1), onStep, k1 };
}
function mulH(A, B) {
  const C = new Array(9).fill(0);
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) for (let k = 0; k < 3; k++) C[3 * i + j] += A[3 * i + k] * B[3 * k + j];
  return C;
}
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

  it("a wall and a step: no cell bridges the two, and each maps right", () => {
    const { see, truth, onStep, k1 } = stepScene();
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

describe("fringes on synthetic camera frames", () => {
  const WALL = [[0.22, 0.25], [0.76, 0.3], [0.74, 0.78], [0.2, 0.72]];
  const CONTRASTY = { gamma: 0.7, noise: 5, light: 100 };
  const scenes = new Map();
  // one plane seen through a homography and the lens, rendered once for the tests that share it
  const wall = (quad, k1, seed, opts) => {
    const key = JSON.stringify([quad, k1, seed, opts]);
    if (!scenes.has(key)) {
      const H = homography(quad), Hi = invert(H);
      scenes.set(key, { frames: shoot((c) => ({ p: apply(Hi, c), gain: 1 }), k1, seeded(seed), opts), truth: (p) => distort(apply(H, p), k1), Hi, k1 });
    }
    return scenes.get(key);
  };
  const I = PW / 20, J = PH / 20;

  // Every lattice point a step or more in from the frame's edges found (where the camera sees the
  // picture smaller than in its middle too) and none on them, each within `worst` camera px of where
  // it really is and the typical one within 0.03; every cell between them; the mesh within 0.3
  // projector px a step or more in from the frame's edges (0.1 camera px the other way), 0.6 (0.2)
  // nearer them, carried on from the cells next to them, and 1.2 at the corners. The grid's
  // crossings: 2 px (0.7), 5 (1.7) and 8 at the corners.
  for (const [name, quad, k1, seed, opts, worst] of [
    ["a wall, keystoned and turned a little", WALL, -0.2, 11, undefined, 0.1],
    ["an upside-down camera", [[0.77, 0.76], [0.24, 0.78], [0.25, 0.27], [0.75, 0.25]], -0.25, 12, undefined, 0.1],
    ["a mirrored camera (a Razer Kiyo's picture is)", [[0.76, 0.3], [0.22, 0.25], [0.2, 0.72], [0.74, 0.78]], -0.2, 14, undefined, 0.1],
    ["a contrasty camera (gamma 0.7) with more noise and dimmer light", WALL, -0.2, 13, CONTRASTY, 0.15],
    ["a camera off to the left, so the right edge looks smaller", [[0.15, 0.2], [0.8, 0.27], [0.8, 0.73], [0.15, 0.8]], -0.2, 15, undefined, 0.1],
  ]) {
    it(name, () => {
      const { frames, truth } = wall(quad, k1, seed, opts);
      const { pairs, mesh, step } = fringed(frames);
      expect(step).toBe(20);
      for (const p of pairs) expect(p.proj).toEqual([20 * p.i, 20 * p.j]);
      const have = new Set(pairs.map((p) => p.i * 1000 + p.j));
      for (let j = 1; j < J; j++) for (let i = 1; i < I; i++) if (!have.has(i * 1000 + j)) expect.fail(`point ${i},${j} missing`);
      expect(pairs.length, "points on the frame's edges").toBe((I - 1) * (J - 1));
      const e = pairs.map((p) => err(p.cam, truth(p.proj)));
      e.forEach((x, k) => expect(x, `point ${pairs[k].i},${pairs[k].j}`).toBeLessThan(worst));
      expect(e.sort((a, b) => a - b)[e.length >> 1]).toBeLessThan(0.03);
      expect(mesh.length).toBe((I - 2) * (J - 2));
      const rnd = seeded(seed + 100);
      for (let n = 0; n < 1500; n++) {
        const p = [PW * rnd(), PH * rnd()], edge = p[0] < 20 || p[1] < 20 || p[0] > PW - 20 || p[1] > PH - 20;
        expect(err(camToProj(mesh, truth(p)), p), `camToProj ${p}`).toBeLessThan(edge ? 0.6 : 0.3);
        expect(err(projToCam(mesh, p), truth(p)), `projToCam ${p}`).toBeLessThan(edge ? 0.2 : 0.1);
      }
      for (const p of [[0, 0], [PW, 0], [PW, PH], [0, PH]]) expect(err(camToProj(mesh, truth(p)), p), `corner ${p}`).toBeLessThan(1.2);
    });
  }

  // Each camera pixel on its own: none of them a cell (or a quarter of one) off, the typical one
  // within a quarter of a projector pixel (half with the contrasty camera).
  it("every pixel reads its own projector point, none of them a cell off", () => {
    for (const [seed, opts, typical] of [[11, undefined, 0.25], [13, CONTRASTY, 0.5]]) {
      const { frames, Hi, k1 } = wall(WALL, -0.2, seed, opts);
      const { u, v } = decodePhase(withFringes(frames), { w: PW, h: PH });
      const e = [];
      for (let y = 0, p = 0; y < CH; y++) {
        for (let x = 0; x < CW; x++, p++) {
          if (Number.isNaN(u[p])) continue;
          const [tu, tv] = apply(Hi, undistort([x + 0.5, y + 0.5], k1));
          if (tu >= 4 && tv >= 4 && tu <= PW - 4 && tv <= PH - 4) e.push(Math.max(Math.abs(u[p] - tu), Math.abs(v[p] - tv)));
        }
      }
      e.sort((a, b) => a - b);
      expect(e.length, "pixels read").toBeGreaterThan(200000);
      expect(e[e.length - 1]).toBeLessThan(CELL / 4);
      expect(e[e.length >> 1]).toBeLessThan(typical);
    }
  });

  it("a wall and a step: no cell bridges the two, and each maps right", () => {
    const { see, truth, onStep, k1 } = stepScene();
    const rnd = seeded(4243);
    const { pairs, mesh } = fringed(shoot(see, k1, rnd));
    const step = mesh.filter((m) => m.P.every(onStep)), wall = mesh.filter((m) => !m.P.some(onStep));
    expect(step.length + wall.length, "cells on both surfaces").toBe(mesh.length);
    expect(step.length).toBeGreaterThan(500);
    expect(wall.length).toBeGreaterThan(3500);
    // a point or a cell away from the step's edges (where its sides hide the wall) where it really
    // is, on either surface
    const near = ([X, Y]) => Y > 710 && X > 450 && X < 1450 && (Y < 830 || X < 570 || X > 1330);
    for (const p of pairs) if (!near(p.proj)) expect(err(p.cam, truth(p.proj)), `point ${p.i},${p.j}`).toBeLessThan(0.3);
    // near them too, where the other surface's pixels reach a point's window or hide its own, the
    // refits keep the other surface out and a point read lopsided from one side goes: none a pixel
    // off (16 px with the lopsided ones kept), few over 0.3 (13% of them with the refits gone)
    const band = pairs.filter((p) => near(p.proj)).map((p) => err(p.cam, truth(p.proj)));
    expect(band.length).toBeGreaterThan(300);
    expect(Math.max(...band)).toBeLessThan(1);
    expect(band.filter((e) => e > 0.3).length).toBeLessThan(0.08 * band.length);
    let checked = 0;
    for (let n = 0; n < 1500; n++) {
      const p = [PW * rnd(), PH * rnd()];
      if (near(p)) continue;
      checked++;
      const edge = p[0] < 20 || p[1] < 20 || p[0] > PW - 20 || p[1] > PH - 20;
      expect(err(camToProj(mesh, truth(p)), p), `camToProj ${p} on the ${onStep(p) ? "step" : "wall"}`).toBeLessThan(edge ? 0.6 : 0.3);
    }
    expect(checked).toBeGreaterThan(1200);
  });

  // An output that is not a whole number of steps (1366 x 768) is read to its last row and column a
  // step in (1360 and 760), and the mesh carries on from them over the last 6 and 8 px.
  it("an output that is not a whole number of steps is read to a step from its edges", () => {
    const out = { w: 1366, h: 768 }, n = CW * CH, u = new Float32Array(n), v = new Float32Array(n);
    for (let y = 0, p = 0; y < CH; y++) {
      for (let x = 0; x < CW; x++, p++) {
        u[p] = (x + 0.5 - 40) * 1.1;
        v[p] = (y + 0.5 - 20) * 1.1;
        if (u[p] < 0 || v[p] < 0 || u[p] > out.w || v[p] > out.h) u[p] = v[p] = NaN;
      }
    }
    const pairs = latticePairs({ w: CW, h: CH, u, v }, out, 20), I = 69, J = 39;
    const have = new Set(pairs.map((p) => p.i * 1000 + p.j));
    for (let j = 1; j < J; j++) for (let i = 1; i < I; i++) if (!have.has(i * 1000 + j)) expect.fail(`point ${i},${j} missing`);
    expect(pairs.length, "points on the frame's edges").toBe((I - 1) * (J - 1));
    for (const p of pairs) expect(err(p.cam, [p.proj[0] / 1.1 + 40, p.proj[1] / 1.1 + 20]), `point ${p.i},${p.j}`).toBeLessThan(0.01);
    const mesh = buildMesh(pairs, 20, false);
    expect(mesh.length).toBe((I - 2) * (J - 2));
    for (const p of [[1363, 400], [700, 764], [1366, 768]]) expect(err(projToCam(mesh, p), [p[0] / 1.1 + 40, p[1] / 1.1 + 20]), `${p}`).toBeLessThan(0.01);
  });

  // Fringes that swing less than a third of white minus black (glare, a corner out of focus) read as
  // nothing: here those over the camera's left third, turned down to a fifth of their swing.
  it("fringes too faint to read give no reading", () => {
    const { frames } = wall(WALL, -0.2, 11), faint = { ...frames };
    for (const k of Object.keys(frames).filter((k) => /^p[xy]\d$/.test(k))) {
      const f = frames[k], data = Uint8ClampedArray.from(f.data);
      for (let p = 0; p < data.length; p++) {
        if (p % f.w >= f.w / 3) continue;
        const mid = (frames.white.data[p] + frames.black.data[p]) / 2;
        data[p] = mid + (data[p] - mid) / 5;
      }
      faint[k] = { ...f, data };
    }
    const { w, u } = decodePhase(withFringes(faint), { w: PW, h: PH });
    let left = 0, right = 0;
    for (let p = 0; p < u.length; p++) if (!Number.isNaN(u[p])) p % w < w / 3 ? left++ : right++;
    expect(left).toBe(0);
    expect(right).toBeGreaterThan(100000);
  });

  it("frames with no pattern in them give no points", () => {
    const frames = shoot(() => null, -0.2, seeded(2), CONTRASTY);
    const { u } = decodePhase(withFringes(frames), { w: PW, h: PH });
    expect(u.filter((x) => !Number.isNaN(x)).length, "pixels the noise gave a place").toBeLessThan(20);
    expect(fringed(frames)).toEqual({ pairs: [], mesh: [] });
  });
});

describe("what the console keeps of a calibration", () => {
  const out = { w: PW, h: PH };

  it("latticeStep: 20 px for 1080p and 720p, 40 for 4K, 10 for a small output", () => {
    expect(latticeStep({ w: 1920, h: 1080 })).toBe(20);
    expect(latticeStep({ w: 1280, h: 720 })).toBe(20);
    expect(latticeStep({ w: 3840, h: 2160 })).toBe(40);
    expect(latticeStep({ w: 320, h: 180 })).toBe(10);
  });

  it("a fringe lattice: every point back within a 32nd of a camera pixel, all of 1080p in under 64 KB", () => {
    const rnd = seeded(5), pairs = [];
    for (let j = 0; j <= PH / 20; j++) {
      for (let i = 0; i <= PW / 20; i++) {
        if (rnd() < 0.9) pairs.push({ cam: [-60 + 4090 * rnd(), -60 + 2200 * rnd()], proj: [Math.min(20 * i, PW), Math.min(20 * j, PH)], i, j });
      }
    }
    const lost = { cam: [4040, 10], proj: [0, 0], i: 0, j: 0 }; // past 4031.9 px: left out
    const kept = keptCalibration({ pairs: [lost, ...pairs.filter((p) => p.i || p.j)], step: 20 }, out);
    expect(kept.step).toBe(20);
    expect(JSON.stringify({ output: out, camera: { w: 1920, h: 1080 }, ...kept }).length).toBeLessThan(64 * 1024);
    const back = keptPairs({ output: out, ...kept });
    expect(back.step).toBe(20);
    expect(back.smooth).toBe(false);
    const want = pairs.filter((p) => p.i || p.j);
    expect(back.pairs.map((p) => [p.i, p.j, ...p.proj])).toEqual(want.map((p) => [p.i, p.j, ...p.proj]));
    back.pairs.forEach((p, n) => expect(Math.max(...p.cam.map((c, k) => Math.abs(c - want[n].cam[k])))).toBeLessThanOrEqual(1 / 32));
    expect(unpackLattice(packLattice([], out, 20), out, 20)).toEqual([]);
  });

  it("crossings as before the fringes, and a lattice that does not read", () => {
    const kept = keptCalibration({ pairs: [{ cam: [100.123, 50.456], proj: [lineAt(2, COLS, PW), lineAt(3, ROWS, PH)], i: 2, j: 3 }] }, out);
    expect(kept).toEqual({ pairs: [[100.12, 50.46, 2, 3]] });
    const back = keptPairs({ output: out, ...kept });
    expect(back).toEqual({ pairs: [{ cam: [100.12, 50.46], proj: [lineAt(2, COLS, PW), lineAt(3, ROWS, PH)], i: 2, j: 3 }], step: CELL, smooth: true });
    expect(keptPairs({ output: out, step: 20, points: "not base64!" }).pairs).toEqual([]);
    expect(keptPairs({ output: out, step: 20, points: "AAAAAA==" }).pairs).toEqual([{ cam: [-64, -64], proj: [0, 0], i: 0, j: 0 }]); // the rest cut off
    expect(keptPairs({ output: out }).pairs).toEqual([]);
    // what any editor could store: no points, and at once (an output this size once hung the page)
    for (const c of [
      { output: { h: 1e300 }, step: 1, points: "AAAAAA==" }, { output: { w: -20, h: 1e15 }, step: 20, points: "AAAAAA==" },
      { output: { w: 1920, h: 1e9 }, step: 20, points: "AAAAAA==" }, { output: out, step: 0.5, points: "AAAAAA==" },
      { output: out, pairs: [0, null, {}, [1, 2, 3], [1, 2, 3, "4"]] }, {},
    ]) expect(keptPairs(c).pairs, JSON.stringify(c)).toEqual([]);
  });
});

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
