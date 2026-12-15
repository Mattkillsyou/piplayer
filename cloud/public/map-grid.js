// The Map page's camera maths (public/map.js), as an ES module with no DOM so vitest can check it on
// synthetic camera frames (test/map_grid.test.js). The Pi (player/player/mapping.py) shows a numbered
// grid, an all-white and an all-black frame, Gray-code stripes that number every 40 px column and
// row of its output and fringes that run through each column and row, and the camera sends a picture
// of each. The stripes tell every camera pixel which 40 x 40 projector cell it sees and the fringes
// where in it, to a fraction of a projector pixel; a lattice every 20 projector pixels (for a 1080p
// output) is fitted through those pixels, and its points make a mesh of small camera <-> projector
// homographies, one per lattice cell, so a wall, a side wall and a step each map on their own. A Pi
// from before the fringes gets the old way: the grid's line crossings, found to a fraction of a camera
// pixel, take their numbers from the cells around them and make the mesh, one cell per 40 px. Images are {w, h, data} with a luminance (0..255) per pixel, row by row. Points are
// [x, y] in pixels with (0, 0) the picture's top-left corner, so pixel (x, y) covers x..x+1, y..y+1
// (the page's SVG uses the same units).

export const CELL = 40;

// --------------------------------------------------------------------------- homographies ---

// Least-squares homography src -> dst (n >= 4 point pairs), Hartley-normalised, h33 = 1; null when
// the points do not pin one down (three in a line).
export function fitHomography(src, dst) {
  const norm = (pts) => {
    const n = pts.length;
    const cx = pts.reduce((s, p) => s + p[0], 0) / n, cy = pts.reduce((s, p) => s + p[1], 0) / n;
    const d = pts.reduce((s, p) => s + Math.hypot(p[0] - cx, p[1] - cy), 0) / n || 1;
    const k = Math.SQRT2 / d;
    return { T: [k, 0, -k * cx, 0, k, -k * cy, 0, 0, 1], pts: pts.map((p) => [k * (p[0] - cx), k * (p[1] - cy)]) };
  };
  const a = norm(src), b = norm(dst);
  const M = Array.from({ length: 8 }, () => new Float64Array(9)); // normal equations [AtA | Atb]
  const row = (r, rhs) => {
    for (let i = 0; i < 8; i++) {
      for (let j = 0; j < 8; j++) M[i][j] += r[i] * r[j];
      M[i][8] += r[i] * rhs;
    }
  };
  for (let k = 0; k < a.pts.length; k++) {
    const [x, y] = a.pts[k], [u, v] = b.pts[k];
    row([x, y, 1, 0, 0, 0, -u * x, -u * y], u);
    row([0, 0, 0, x, y, 1, -v * x, -v * y], v);
  }
  const h = solve(M);
  if (!h) return null;
  return normalise(mul(invert(b.T), mul([...h, 1], a.T)));
}

// Gauss-Jordan with partial pivoting on the 8 x 9 augmented matrix.
function solve(M) {
  const n = 8;
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    if (Math.abs(M[p][c]) < 1e-12) return null;
    [M[c], M[p]] = [M[p], M[c]];
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = M[r][c] / M[c][c];
      if (f) for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k];
    }
  }
  return Array.from({ length: n }, (_, i) => M[i][n] / M[i][i]);
}

function mul(A, B) {
  const C = new Array(9).fill(0);
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) for (let k = 0; k < 3; k++) C[3 * i + j] += A[3 * i + k] * B[3 * k + j];
  return C;
}

// 3 x 3 inverse (row-major), null for a singular matrix.
export function invert(m) {
  const [a, b, c, d, e, f, g, h, i] = m;
  const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g;
  const det = a * A + b * B + c * C;
  if (!det) return null;
  return [A, -(b * i - c * h), b * f - c * e, B, a * i - c * g, -(a * f - c * d), C, -(a * h - b * g), a * e - b * d].map((v) => v / det);
}

const normalise = (H) => H.map((v) => v / H[8]);

export function apply(H, [x, y]) {
  const w = H[6] * x + H[7] * y + H[8];
  return [(H[0] * x + H[1] * y + H[2]) / w, (H[3] * x + H[4] * y + H[5]) / w];
}

// ------------------------------------------------------------------------------ Gray code ---

export const grayCode = (n) => n ^ (n >> 1);

export function grayDecode(g) {
  let n = g;
  for (let s = g >> 1; s; s >>= 1) n ^= s;
  return n;
}

// Where the Pi's grid line k (0..n, n = the output's 40 px cells across, or down) has its middle on
// an output `size` pixels wide. Pillow draws a line "at x" over pixels x..x+1 (2 px wide) or
// x-1..x+2 (4 px), so the middle is x + 1; the first and the last line (at size - 2) are cut by
// the frame's edge and show 3 px, so theirs sit 1.5 px inside it.
export const lineAt = (k, n, size) => (k === 0 ? 1.5 : k === n ? size - 1.5 : CELL * k + 1);

// Every camera pixel's projector cell from the camera's pictures of the white, black and stripe
// frames ({white, black, gx: [bit 0, ...], gy: [...]}) of an output `out` = {w, h} pixels: col +
// row * 65536, or -1 where the projector's light does not reach (white - black under `floor`) or
// the code names no cell of the output. A bit is set where the stripe frame is brighter than
// halfway between black and white, so room light and a dark patch of wall cancel out.
export function decodeCells({ white, black, gx, gy }, out, floor = 12) {
  const { w, h } = white;
  const cols = Math.ceil(out.w / CELL), rows = Math.ceil(out.h / CELL);
  const data = new Int32Array(w * h);
  for (let p = 0; p < data.length; p++) {
    const hi = white.data[p], lo = black.data[p];
    if (hi - lo < floor) {
      data[p] = -1;
      continue;
    }
    const mid = (hi + lo) / 2;
    let x = 0, y = 0;
    for (let b = 0; b < gx.length; b++) if (gx[b].data[p] > mid) x |= 1 << b;
    for (let b = 0; b < gy.length; b++) if (gy[b].data[p] > mid) y |= 1 << b;
    const col = grayDecode(x), row = grayDecode(y);
    data[p] = col < cols && row < rows ? col + row * 65536 : -1;
  }
  return { w, h, W: out.w, H: out.h, cols, rows, data };
}

// The camera's size of a projector cell in pixels: the square root of the median cell's area,
// counting only cells at least a sixteenth the size of the biggest, so stray pixels with a misread
// code do not drag it down.
export function cellSpacing({ data, cols, rows }) {
  const count = new Uint32Array(cols * rows);
  for (const v of data) if (v >= 0) count[(v & 0xffff) + (v >>> 16) * cols]++;
  const most = Math.max(...count);
  const seen = [...count].filter((n) => n && n * 16 >= most).sort((a, b) => a - b);
  return seen.length ? Math.sqrt(seen[seen.length >> 1]) : 0;
}

// ----------------------------------------------------------------------------- fringes ---

// Where each camera pixel looks on the output, to a fraction of a projector pixel, from the stripes
// (which cell) and the fringes (where in it). The fringes of an axis (px, py: [step 0, step 1, ...])
// are a cosine one cell long, at phase 0 on each cell's first edge, moved on a step's share of a
// period each. -> {w, h, u, v}: the projector point (u, v) each camera pixel sees, NaN where the
// projector's light does not reach it (white - black under `floor`), where its fringes swing less
// than a third of white - black (too faint to read), or where the code names no cell of the output.
//
// Each axis's fringes are first brought to one exposure: over the lit pixels a fringe frame averages
// half its light whatever its step, so the camera's auto exposure is all that moves its mean. A pixel
// on a cell's edge can read the stripes of the cell on either side of it, and its fringes can put it
// at the start of its cell or the end of the one before: either way a cell off. So the cell comes
// from the stripes only in a cell's middle half. In the first and last quarter it comes from the
// half-cell stripes (hx, hy: the Gray code's next bit, at 20 px, whose edges fall in the middle of
// each cell) read with the cell stripes, which number the half cells; (half + 1) >> 1 of that is the
// cell a pixel is in or, past the middle, the next one, and it changes only at cells' middles.
//
// Last, a pixel counts only when two or more of the eight around it read within a quarter of a cell
// of it. Camera noise off the projection that passes for light reads somewhere at random, and one
// such pixel among a lattice point's pixels (latticePairs) pulls its first fit far off.
export function decodePhase({ white, black, gx, gy, hx, hy, px, py }, out, floor = 12) {
  const { w, h } = white, n = w * h;
  const u = new Float32Array(n).fill(NaN), v = new Float32Array(n).fill(NaN);
  const lit = new Uint8Array(n);
  for (let p = 0; p < n; p++) lit[p] = white.data[p] - black.data[p] >= floor ? 1 : 0;
  // per fringe frame: the cosine and sine of its step, times what brings its mean to all of theirs
  const terms = (fringes) => {
    const means = fringes.map((f) => {
      let sum = 0, count = 0;
      for (let p = 0; p < n; p++) if (lit[p]) (sum += f.data[p]), count++;
      return count ? sum / count : 0;
    });
    const all = means.reduce((a, b) => a + b, 0) / means.length;
    return fringes.map((_, k) => {
      const a = (2 * Math.PI * k) / fringes.length, f = means[k] > 0 ? all / means[k] : 1;
      return [f * Math.cos(a), f * Math.sin(a)];
    });
  };
  const tx = terms(px), ty = terms(py);
  const place = (bits, halves, fringes, t, cells, p, mid, span) => {
    let g = 0, co = 0, si = 0;
    for (let b = 0; b < bits.length; b++) if (bits[b].data[p] > mid) g |= 1 << b;
    for (let k = 0; k < fringes.length; k++) {
      const val = fringes[k].data[p];
      co += val * t[k][0];
      si += val * t[k][1];
    }
    if ((4 * Math.hypot(co, si)) / fringes.length < span / 3) return NaN; // the swing: twice the amplitude
    const r = ((((Math.atan2(si, co) / (2 * Math.PI)) % 1) + 1) % 1) * CELL;
    const shifted = (grayDecode((g << 1) | (halves.data[p] > mid ? 1 : 0)) + 1) >> 1;
    const c = r < CELL / 4 ? shifted : r >= (3 * CELL) / 4 ? shifted - 1 : grayDecode(g);
    return c >= 0 && c < cells ? CELL * c + r : NaN;
  };
  const cols = Math.ceil(out.w / CELL), rows = Math.ceil(out.h / CELL);
  for (let p = 0; p < n; p++) {
    if (!lit[p]) continue;
    const hi = white.data[p], lo = black.data[p], mid = (hi + lo) / 2;
    const x = place(gx, hx, px, tx, cols, p, mid, hi - lo);
    if (Number.isNaN(x)) continue;
    const y = place(gy, hy, py, ty, rows, p, mid, hi - lo);
    if (Number.isNaN(y)) continue;
    u[p] = x;
    v[p] = y;
  }
  const near = CELL / 4, alone = new Uint8Array(n);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const p = y * w + x;
      if (Number.isNaN(u[p])) continue;
      let agree = 0;
      for (let Y = Math.max(0, y - 1); Y <= Math.min(h - 1, y + 1); Y++) {
        for (let X = Math.max(0, x - 1); X <= Math.min(w - 1, x + 1); X++) {
          const q = Y * w + X;
          if (q !== p && Math.abs(u[q] - u[p]) <= near && Math.abs(v[q] - v[p]) <= near) agree++;
        }
      }
      alone[p] = agree < 2 ? 1 : 0;
    }
  }
  for (let p = 0; p < n; p++) if (alone[p]) u[p] = v[p] = NaN;
  return { w, h, u, v };
}

// The step, in projector pixels, of the lattice a fringe calibration keeps: its points every `step`
// pixels from the output's top-left corner, and on its last row and column where the output is not a
// whole number of steps (those on the output's edges are never kept: latticePairs). 20 for a 1080p output
// (5,335 points, about 28 KB as the console keeps them); coarser for a bigger one, so 64 KB holds it.
export function latticeStep({ w, h }) {
  let s = 10;
  while ((Math.ceil(w / s) + 1) * (Math.ceil(h / s) + 1) > 6000) s *= 2;
  return s;
}

// 3 x 3 linear system m (row by row) x = r by Cramer's rule.
function solve3(m, r) {
  const det = (a) => a[0] * (a[4] * a[8] - a[5] * a[7]) - a[1] * (a[3] * a[8] - a[5] * a[6]) + a[2] * (a[3] * a[7] - a[4] * a[6]);
  const d = det(m);
  return [0, 1, 2].map((c) => det(m.map((val, k) => (k % 3 === c ? r[Math.floor(k / 3)] : val))) / d);
}

// The camera point of every lattice point (latticeStep) the decoded pixels (decodePhase) pin down:
// [{cam, proj, i, j}], point (i, j) at projector point proj. Each is a weighted straight-line fit of
// camera x and of y against u and v through the pixels within a step of it, each weighing less the
// further off it is, read at the point. Twice more, a fit takes only the pixels the last one already
// fits (to a quarter of a step as the camera sees it there, then to a tenth or two and a half times
// the camera's noise, half a camera pixel at least), so pixels whose stripes misread, or those on
// another surface near the edge of a step, do not pull it. A point counts when its pixels spread both
// ways around it (two lines' worth or more), the last fit kept half of their weight or more, they
// weigh a fifth of what the median point's would weigh in the same place or more (a point a step
// from the output's edge has only the pixels past EDGE to weigh), their middle is where the output's
// edges would put it, within 0.3 of a step (a point whose own pixels are hidden, read from one side
// or from another surface beside it, goes), and they stray from it no more than half as much again
// as the median point's (or 0.12 of a step, or half a camera pixel). The camera's noise is the
// median point's stray. Pixels within EDGE of the output's edge are left out: the camera's blur
// mixes them with the dark beyond it, which moves their reading inwards. So the points on the edge
// itself never count: read from one side only, they land up to a pixel of the output off, where the
// cells next to them, carried on to the edge, land within half of one.
const EDGE = 6;
export function latticePairs({ w, h, u, v }, out, step) {
  const I = Math.ceil(out.w / step), J = Math.ceil(out.h / step), K = (I + 1) * (J + 1);
  const U = (i) => Math.min(step * i, out.w), V = (j) => Math.min(step * j, out.h);
  // per point: its fit so far, x = x0 + xu du + xv dv and y likewise (du = u - U(i), dv = v - V(j)),
  // and how far from it a pixel may be (camera pixels) to count next time; null without one
  let fit = new Array(K).fill(null);
  const S = new Float64Array(14 * K);
  const pass = (first) => {
    S.fill(0);
    for (let y = 0, p = 0; y < h; y++) {
      for (let x = 0; x < w; x++, p++) {
        const pu = u[p], pv = v[p];
        if (!(pu >= EDGE && pv >= EDGE && pu <= out.w - EDGE && pv <= out.h - EDGE)) continue; // NaN too
        const i0 = Math.floor(pu / step), j0 = Math.floor(pv / step);
        for (let j = Math.max(0, j0); j <= Math.min(J, j0 + 1); j++) {
          const dv = pv - V(j), wv = 1 - Math.abs(dv) / step;
          if (wv <= 0) continue;
          for (let i = Math.max(0, i0); i <= Math.min(I, i0 + 1); i++) {
            const du = pu - U(i), wu = 1 - Math.abs(du) / step;
            if (wu <= 0) continue;
            const k = j * (I + 1) + i, f = fit[k];
            let X = x + 0.5, Y = y + 0.5;
            if (!first) {
              if (!f) continue;
              X -= f.x0;
              Y -= f.y0;
              if (Math.hypot(X - f.xu * du - f.xv * dv, Y - f.yu * du - f.yv * dv) > f.keep) continue;
            }
            const wt = wu * wv, o = 14 * k;
            S[o] += wt;
            S[o + 1] += wt * du;
            S[o + 2] += wt * dv;
            S[o + 3] += wt * du * du;
            S[o + 4] += wt * du * dv;
            S[o + 5] += wt * dv * dv;
            S[o + 6] += wt * X;
            S[o + 7] += wt * X * du;
            S[o + 8] += wt * X * dv;
            S[o + 9] += wt * Y;
            S[o + 10] += wt * Y * du;
            S[o + 11] += wt * Y * dv;
            S[o + 12] += wt * X * X;
            S[o + 13] += wt * Y * Y;
          }
        }
      }
    }
  };
  const solveAll = (first) => {
    fit = fit.map((prev, k) => {
      const o = 14 * k, s = S[o];
      if (!(s > 0)) return null;
      const mu = S[o + 1] / s, mv = S[o + 2] / s;
      const cuu = S[o + 3] / s - mu * mu, cuv = S[o + 4] / s - mu * mv, cvv = S[o + 5] / s - mv * mv;
      if (cuu * cvv - cuv * cuv < (step * step) ** 2 / 1e4) return null; // a line's worth, or one pixel
      const m = [s, S[o + 1], S[o + 2], S[o + 1], S[o + 3], S[o + 4], S[o + 2], S[o + 4], S[o + 5]];
      const a = solve3(m, [S[o + 6], S[o + 7], S[o + 8]]), b = solve3(m, [S[o + 9], S[o + 10], S[o + 11]]);
      const at = first ? { x0: 0, y0: 0 } : prev;
      const scale = step * Math.sqrt(Math.abs(a[1] * b[2] - a[2] * b[1])); // a step, in camera pixels
      const sq = S[o + 12] - a[0] * S[o + 6] - a[1] * S[o + 7] - a[2] * S[o + 8] + S[o + 13] - b[0] * S[o + 9] - b[1] * S[o + 10] - b[2] * S[o + 11];
      return { x0: at.x0 + a[0], xu: a[1], xv: a[2], y0: at.y0 + b[0], yu: b[1], yv: b[2], weight: s, scale, rms: Math.sqrt(Math.max(0, sq / s)), mu, mv };
    });
  };
  const median = (key) => {
    const vals = fit.filter(Boolean).map((f) => f[key]).sort((a, b) => a - b);
    return vals.length ? vals[vals.length >> 1] : 0;
  };
  pass(true);
  solveAll(true);
  const all = fit.map((f) => (f ? f.weight : 0));
  for (const f of fit) if (f) f.keep = Math.max(0.5, 0.25 * f.scale);
  pass(false);
  solveAll(false); // its stray, unlike the first fit's, is not swamped by misread pixels
  const noise = median("rms");
  for (const f of fit) if (f) f.keep = Math.max(0.5, 0.1 * f.scale, 2.5 * noise);
  pass(false);
  solveAll(false);
  // what the pixels between EDGE and the far EDGE weigh along one side, as a share of an inner
  // point's (G: the tent's area from the point out to t), and where their middle is (M: its moment)
  const cap = (t) => Math.min(Math.abs(t), step);
  const G = (t) => Math.sign(t) * (cap(t) - cap(t) ** 2 / (2 * step)), M = (t) => cap(t) ** 2 / 2 - cap(t) ** 3 / (3 * step);
  const share = (c, far) => Math.max(0, G(far - EDGE - c) - G(EDGE - c)) / step;
  const middle = (c, far) => (M(far - EDGE - c) - M(EDGE - c)) / (G(far - EDGE - c) - G(EDGE - c));
  fit.forEach((f, k) => f && (f.density = f.weight / (share(U(k % (I + 1)), out.w) * share(V(Math.floor(k / (I + 1))), out.h))));
  const least = 0.2 * median("density"), stray = 1.5 * median("rms");
  const pairs = [];
  fit.forEach((f, k) => {
    const i = k % (I + 1), j = Math.floor(k / (I + 1));
    if (i === 0 || j === 0 || i === I || j === J) return;
    if (!f || !(f.density >= least) || f.weight < 0.5 * all[k] || f.rms > Math.max(0.5, 0.12 * f.scale, stray)) return;
    if (Math.abs(f.mu - middle(U(i), out.w)) > 0.3 * step || Math.abs(f.mv - middle(V(j), out.h)) > 0.3 * step) return;
    pairs.push({ cam: [f.x0, f.y0], proj: [U(i), V(j)], i, j });
  });
  return pairs;
}

// A fringe calibration's points as the console keeps them: per lattice point, row by row, camera x
// and y in 16ths of a pixel plus 64 (so -64 to 4031.9 px: a point lies in its camera's frame, or a
// step's worth beyond its edge, and a 4K camera is 3840 px wide), as 16-bit little-endian numbers,
// 65535 for a point not found; base64. Within a 32nd of a camera pixel, at a quarter the size of JSON.
const PACK_OFFSET = 64;
export function packLattice(pairs, out, step) {
  const I = Math.ceil(out.w / step), J = Math.ceil(out.h / step);
  const bytes = new Uint8Array(4 * (I + 1) * (J + 1)).fill(255);
  for (const { cam, i, j } of pairs) {
    const x = Math.round((cam[0] + PACK_OFFSET) * 16), y = Math.round((cam[1] + PACK_OFFSET) * 16);
    if (!(x >= 0 && x < 65535 && y >= 0 && y < 65535)) continue;
    const o = 4 * (j * (I + 1) + i);
    bytes[o] = x & 255;
    bytes[o + 1] = x >> 8;
    bytes[o + 2] = y & 255;
    bytes[o + 3] = y >> 8;
  }
  let text = "";
  for (let k = 0; k < bytes.length; k += 8192) text += String.fromCharCode(...bytes.subarray(k, k + 8192));
  return btoa(text);
}

export function unpackLattice(points, out, step) {
  const text = atob(points), I = Math.ceil(out.w / step), J = Math.ceil(out.h / step), pairs = [];
  for (let k = 0; k < Math.min((I + 1) * (J + 1), text.length >> 2); k++) {
    const i = k % (I + 1), j = Math.floor(k / (I + 1)), o = 4 * k;
    const x = text.charCodeAt(o) | (text.charCodeAt(o + 1) << 8), y = text.charCodeAt(o + 2) | (text.charCodeAt(o + 3) << 8);
    if (x === 65535 || y === 65535) continue;
    pairs.push({ cam: [x / 16 - PACK_OFFSET, y / 16 - PACK_OFFSET], proj: [Math.min(step * i, out.w), Math.min(step * j, out.h)], i, j });
  }
  return pairs;
}

// ---------------------------------------------------------------------------- crossings ---

const odd = (v) => 2 * Math.max(1, Math.round((v - 1) / 2)) + 1;

// Running minimum (or maximum) over the n pixels centred on each pixel, along rows (step 1) or
// columns (step w); the window stops at the picture's edge.
function slide(src, w, h, n, step, max) {
  const out = new Float32Array(src.length), r = n >> 1;
  const [lines, len, gap] = step === 1 ? [h, w, w] : [w, h, 1];
  for (let l = 0; l < lines; l++) {
    const o = l * gap;
    for (let k = 0; k < len; k++) {
      const a = Math.max(0, k - r), b = Math.min(len - 1, k + r);
      let v = src[o + a * step];
      for (let t = a + 1; t <= b; t++) {
        const x = src[o + t * step];
        if (max ? x > v : x < v) v = x;
      }
      out[o + k * step] = v;
    }
  }
  return out;
}

// Grey-level opening by a run of n pixels along rows or columns: what is bright over at least that
// run keeps its level, anything shorter goes.
const opening = (src, w, h, n, step) => slide(slide(src, w, h, n, step, false), w, h, n, step, true);

// The middle of a line's profile (values across it, centre at index q), from the weighted centre
// of what stands a quarter of the way above its lowest value (the least pulled to a pixel's middle
// by the camera's sampling), as an offset from the centre.
function profileMiddle(prof, q) {
  const low = Math.min(...prof), cut = low + (Math.max(...prof) - low) / 4;
  let sw = 0, s = 0;
  prof.forEach((v, n) => {
    if (v > cut) (sw += v - cut), (s += (v - cut) * (n - q));
  });
  return sw ? s / sw : 0;
}

// The grid's line crossings in the camera's picture of it (hideLabels' copy), [{x, y, strength, ax,
// ay}], to a fraction of a pixel. `spacing` is the camera's size of a cell (cellSpacing). The
// picture minus its opening by a square a third of a cell wide (7 px at least) keeps what is
// thinner than that (the lines, and any digit left) without the room's light; opening that along
// rows and along columns by 0.6 cell keeps the lines at least that long, which no digit stroke is
// (half a cell at most); the minimum of the two is lit only where a horizontal and a vertical line
// cross, and each peak of it is a crossing. ax is how far down (ay: across) from it, on average, x
// (y) was read off its line: 0 where the line shows on both sides (labelCrossings takes a
// one-sided reading back along the line's slope).
export function findCrossings(grid, spacing) {
  const { w, h } = grid;
  // the top-hat's square also has to be wider than a line the camera's blur has spread (7 px)
  const S = odd(Math.max(7, spacing / 3)), L = odd(0.6 * spacing), r = Math.max(2, Math.round(spacing / 4)), q = Math.max(2, Math.round(spacing / 8));
  // a [1 2 1] blur each way first: a third of the camera's noise, which the openings' minimum
  // would otherwise take for the line's level
  const img = new Float32Array(w * h), tmp = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const p = y * w + x;
      tmp[p] = (grid.data[p - (x > 0)] + 2 * grid.data[p] + grid.data[p + (x < w - 1)]) / 4;
    }
  }
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const p = y * w + x;
      img[p] = (tmp[p - (y > 0) * w] + 2 * tmp[p] + tmp[p + (y < h - 1) * w]) / 4;
    }
  }
  const m = slide(slide(slide(slide(img, w, h, S, 1, false), w, h, S, w, false), w, h, S, 1, true), w, h, S, w, true);
  for (let p = 0; p < img.length; p++) img[p] -= m[p];
  const across = opening(img, w, h, L, 1), down = opening(img, w, h, L, w);
  for (let p = 0; p < m.length; p++) m[p] = Math.min(across[p], down[p]);
  const profile = (src, o, step, half = q) => Array.from({ length: 2 * half + 1 }, (_, n) => src[o + (n - half) * step]);
  // The middle of the line across `o` (`step` across it): its profile centred where it peaks, up to
  // two pixels from o (the peak of the crossing is pulled towards a line that stops there), as an
  // offset from o; null unless the profile is a line's: as high as most of the crossing's `level`
  // and falling away to both ends (an edge of something brighter beside it, a digit, does not).
  const lineMiddle = (src, o, step, level) => {
    const wide = profile(src, o, step, q + 2), at = wide.indexOf(Math.max(...wide)) - q - 2;
    if (Math.abs(at) > 2) return null;
    const prof = profile(src, o + at * step, step), top = Math.max(...prof), low = Math.min(...prof), fall = low + 0.7 * (top - low);
    return top - low >= 0.7 * level && prof[0] < fall && prof[2 * q] < fall ? at + profileMiddle(prof, q) : null;
  };
  // Where the line through the peak at p (`step` across it, `along` it) has its middle: read on the
  // rows either side of the other line, the two sides averaged, so a camera turned a little does
  // not pull it along the other line; one side alone where the line stops at the other (the
  // frame's edge, a label's box), and its opening at the peak when neither shows it. A row counts
  // where the line's own opening (`own`) is still lit, so it is the line and not a digit, and the
  // other line's (`other`) no longer is. -> [middle, how far along the line it was read, on average]
  const mean = (a) => a.reduce((s, v) => s + v, 0) / a.length;
  const middle = (p, step, along, own, other, level) => {
    const sides = [-1, 1].map((side) => {
      const got = [];
      for (let k = q; k <= q + 2; k++) {
        const o = p + side * k * along;
        if (Math.max(own[o - step], own[o], own[o + step]) < level / 2 || other[o] > level / 3) continue;
        const mid = lineMiddle(img, o, step, level);
        if (mid !== null) got.push([mid, side * k]);
      }
      return got.length ? [mean(got.map((g) => g[0])), mean(got.map((g) => g[1]))] : null;
    }).filter(Boolean);
    return sides.length ? [mean(sides.map((s) => s[0])), mean(sides.map((s) => s[1]))] : [lineMiddle(own, p, step, 0) ?? 0, 0];
  };
  // The camera's noise from neighbouring pixels (mostly the same dark cell, so their median
  // difference is noise alone, 1.05 times it): a crossing has to stand well clear of what the
  // blur leaves of it (0.4 of it).
  const diffs = [];
  for (let p = 0; p + 1 < grid.data.length; p += 13) diffs.push(Math.abs(grid.data[p + 1] - grid.data[p]));
  diffs.sort((a, b) => a - b);
  const t = Math.max(2, 4 * 0.4 * 1.05 * diffs[diffs.length >> 1]);
  const found = [];
  const e = Math.max(r, q + 2) + 1;
  for (let y = e; y < h - e; y++) {
    for (let x = e; x < w - e; x++) {
      const p = y * w + x, v = m[p];
      if (v <= t) continue;
      let peak = true;
      for (let dy = -r; dy <= r && peak; dy++) {
        for (let dx = -r; dx <= r; dx++) {
          const u = m[p + dy * w + dx];
          // ties go to the first pixel in reading order
          if (u > v || (u === v && (dy < 0 || (dy === 0 && dx < 0)))) {
            peak = false;
            break;
          }
        }
      }
      if (!peak) continue;
      const [dx, ax] = middle(p, 1, w, down, across, v), [dy, ay] = middle(p, w, 1, across, down, v);
      found.push({ x: x + 0.5 + dx, y: y + 0.5 + dy, strength: v, ax, ay });
    }
  }
  return found;
}

// The Pi's labels on an output W x H (numgrid.py): "x,y" at every crossing of the 200 px lines and
// the last ones (the bottom right one reads "W,H") in IBM Plex Mono SemiBold 26 px, 16 px a
// character, the text's top left at (x + 8, y + 8), or left of the line and above it near the right
// and bottom edges. -> [{tx, ty, n characters}]
function labels(W, H) {
  const lines = (size) => [...Array.from({ length: Math.ceil(size / 200) }, (_, k) => 200 * k), size - 2];
  return lines(H).flatMap((y) => lines(W).map((x) => {
    const n = (x === W - 2 && y === H - 2 ? `${W},${H}` : `${x},${y}`).length;
    return { tx: x < W - 100 ? x + 8 : x - 8 - 16 * n, ty: y < H - 60 ? y + 8 : y - 40, n };
  }));
}

// The black boxes the labels sit on (from 4 px left of the text to 4 px right of it and from 6 to
// 34 px below its top), `margin` px bigger all round: [x0, x1, y0, y1].
const labelBoxes = (W, H, margin) => labels(W, H).map(({ tx, ty, n }) => [tx - 4 - margin, tx + 16 * n + 5 + margin, ty + 6 - margin, ty + 35 + margin]);
const inBox = (boxes, X, Y) => boxes.some(([x0, x1, y0, y1]) => X >= x0 && X < x1 && Y >= y0 && Y < y1);

// The camera's picture of the grid with the labels' digits wiped out (findCrossings would take a
// digit's strokes for lines): each label's text, 2 px bigger all round, is placed in the picture
// through a homography from the middles of the cells around it to the middles of their decoded
// pixels, and painted the label box's own black (the darker part of what is there). A label whose
// cells do not fit one homography to a tenth of a cell (it sits where one surface meets another)
// is left as it is; labelCrossings still leaves out what its box hides.
export function hideLabels(grid, cells) {
  const { w, h, W, H, cols, rows, data } = cells;
  const sx = new Float64Array(cols * rows), sy = new Float64Array(cols * rows), count = new Uint32Array(cols * rows);
  for (let p = 0; p < data.length; p++) {
    const v = data[p];
    if (v < 0) continue;
    const k = (v & 0xffff) + (v >>> 16) * cols;
    sx[k] += (p % w) + 0.5;
    sy[k] += Math.floor(p / w) + 0.5;
    count[k]++;
  }
  const s = cellSpacing(cells);
  const out = { w, h, data: Float32Array.from(grid.data) };
  for (const { tx, ty, n } of labels(W, H)) {
    const src = [], dst = [];
    for (let i = Math.floor(tx / CELL) - 1; i <= Math.floor((tx + 16 * n) / CELL) + 1; i++) {
      for (let j = Math.floor(ty / CELL) - 1; j <= Math.floor((ty + 40) / CELL) + 1; j++) {
        const k = i + j * cols;
        // whole cells only: a cut one's middle is not its cell's
        if (i < 0 || j < 0 || i >= cols || j >= rows || count[k] < 0.4 * s * s) continue;
        src.push([(CELL * i + Math.min(CELL * (i + 1), W)) / 2, (CELL * j + Math.min(CELL * (j + 1), H)) / 2]);
        dst.push([sx[k] / count[k], sy[k] / count[k]]);
      }
    }
    if (src.length < 6) continue;
    const Hm = fitHomography(src, dst);
    if (!Hm || src.some((p, m) => Math.hypot(...apply(Hm, p).map((v, c) => v - dst[m][c])) > 0.1 * s)) continue;
    const quad = [[tx - 2, ty + 7], [tx + 16 * n + 2, ty + 7], [tx + 16 * n + 2, ty + 34], [tx - 2, ty + 34]].map((p) => apply(Hm, p));
    const xs = quad.map((p) => p[0]), ys = quad.map((p) => p[1]);
    const hidden = [];
    for (let py = Math.max(0, Math.floor(Math.min(...ys))); py <= Math.min(h - 1, Math.ceil(Math.max(...ys))); py++) {
      for (let px = Math.max(0, Math.floor(Math.min(...xs))); px <= Math.min(w - 1, Math.ceil(Math.max(...xs))); px++) {
        if (inside(quad, [px + 0.5, py + 0.5])) hidden.push(py * w + px);
      }
    }
    if (!hidden.length) continue;
    const dark = hidden.map((p) => out.data[p]).sort((a, b) => a - b)[hidden.length >> 2];
    for (const p of hidden) out.data[p] = dark;
  }
  return out;
}

// Which crossing of the cells seen around it, along one axis: the line between two neighbouring
// columns (or rows), or, with one column seen, the output's first or last line when the column is
// at that edge (beyond the frame there is no cell to see); null otherwise.
function line(seen, n) {
  const lo = Math.min(...seen), hi = Math.max(...seen);
  if (hi - lo === 1) return hi;
  if (hi > lo || n < 2) return null;
  return lo === 0 ? 0 : lo === n - 1 ? n : null;
}

// The crossings the cells around them number: [{cam: [x, y], proj: [X, Y], i, j}], crossing (i, j)
// being where the projector's lines i (across) and j (down) meet. Each crossing looks at the cells
// half a cell away along the diagonals. Inside the picture they must be the four around one
// crossing, (i-1, j-1), (i, j-1), (i-1, j) and (i, j), whichever way the camera is turned, or three
// of them when something hides the fourth; at the output's edge, the two inside it (one at a
// corner), and the cell beyond them must be the next one in. A quarter of a cell away the same
// cells must show again, so the crossing is where they meet. Anything else (a stray peak, a digit
// of a label next to the crossing its box hides, or a crossing where one surface hides or shades
// another) is left out, and so are two crossings that get the same number and one that is not where
// its neighbours along either line through it put it: in line between the two either side of it
// when both are there, else on from the two on one side. A line read on one side of its crossing
// only (findCrossings' ax, ay) is taken back to it along the line's slope between its neighbours.
// The crossings a label's box hides or cuts a line of too short to find, and the frame's four
// corners, are put where a homography through their neighbours puts them (`fill`), so the corners
// and the rows under the labels keep their cells.
export function labelCrossings(crossings, cells) {
  const { w, h, W, H, cols, rows, data } = cells;
  const s = cellSpacing(cells), d = s / 2, k = Math.max(1, Math.round(s / 10));
  // within 6 px of a box a line is cut too short to measure, or a digit sits next to it
  const boxes = labelBoxes(W, H, 6);
  // the cell most of a small patch shows, if most of it does
  const cellAt = (x, y) => {
    const cx = Math.floor(x), cy = Math.floor(y);
    if (cx - k < 0 || cy - k < 0 || cx + k >= w || cy + k >= h) return -1;
    const vals = [];
    for (let dy = -k; dy <= k; dy++) for (let dx = -k; dx <= k; dx++) vals.push(data[(cy + dy) * w + cx + dx]);
    vals.sort((a, b) => a - b);
    let best = -1, most = 0;
    for (let a = 0, b = 0; a < vals.length; a = b) {
      while (b < vals.length && vals[b] === vals[a]) b++;
      if (b - a > most) (most = b - a), (best = vals[a]);
    }
    return most * 5 >= vals.length * 3 ? best : -1;
  };
  // Going round the crossing (the looks' order), the next quarter's cell is a neighbour of this
  // one's in the lattice (one step across or down) and the opposite quarter's is a diagonal one,
  // however the camera is turned: a "crossing" between two surfaces whose cells happen to line up
  // fails this.
  const around = (looks) => looks.every((a) => looks.every((b) => {
    const di = Math.abs((a.v & 0xffff) - (b.v & 0xffff)), dj = Math.abs((a.v >>> 16) - (b.v >>> 16)), turn = (b.n - a.n + 4) % 4;
    return turn === 0 || (turn === 2 ? di === 1 && dj === 1 : di + dj === 1);
  }));
  const byNumber = new Map();
  for (const c of crossings) {
    const looks = [[-d, -d], [d, -d], [d, d], [-d, d]]
      .map(([dx, dy], n) => ({ dx, dy, n, v: cellAt(c.x + dx, c.y + dy) }))
      .filter((l) => l.v >= 0);
    if (!looks.length || !around(looks)) continue;
    if (looks.some((l) => cellAt(c.x + l.dx / 2, c.y + l.dy / 2) !== l.v)) continue;
    const as = looks.map((l) => l.v & 0xffff), bs = looks.map((l) => l.v >>> 16);
    const i = line(as, cols), j = line(bs, rows);
    if (i === null || j === null) continue;
    const edgeI = as.every((a) => a === as[0]), edgeJ = bs.every((b) => b === bs[0]);
    // four or three cells pin both lines; two at an edge pin one; one, at a corner, neither
    if (edgeI + edgeJ !== Math.max(0, 3 - looks.length)) continue;
    if (edgeI || edgeJ) {
      const mx = looks.reduce((t, l) => t + l.dx, 0) / looks.length, my = looks.reduce((t, l) => t + l.dy, 0) / looks.length;
      const next = (as[0] + (edgeI ? (i === 0 ? 1 : -1) : 0)) + (bs[0] + (edgeJ ? (j === 0 ? 1 : -1) : 0)) * 65536;
      if (cellAt(c.x + looks[0].dx + 2 * mx, c.y + looks[0].dy + 2 * my) !== next) continue;
    }
    const X = lineAt(i, cols, W), Y = lineAt(j, rows, H);
    if (inBox(boxes, X, Y)) continue;
    const key = i * 65536 + j;
    byNumber.set(key, byNumber.has(key) ? null : { cam: [c.x, c.y], proj: [X, Y], i, j, ax: c.ax, ay: c.ay });
  }
  const get = (i, j) => byNumber.get(i * 65536 + j);
  const all = [...byNumber.values()].filter(Boolean);
  for (const p of all) {
    // the lattice's two lines through p as camera directions: the steeper one is the line x was
    // read on, the flatter one y's
    const dirs = [[1, 0], [0, 1]].map(([di, dj]) => {
      const a = get(p.i - di, p.j - dj) || p, b = get(p.i + di, p.j + dj) || p;
      return a === b ? null : [b.cam[0] - a.cam[0], b.cam[1] - a.cam[1]];
    }).filter(Boolean);
    const steep = dirs.find((v) => Math.abs(v[1]) > Math.abs(v[0])), flat = dirs.find((v) => Math.abs(v[0]) >= Math.abs(v[1]));
    if (p.ax && steep) p.cam[0] -= (steep[0] / steep[1]) * p.ax;
    if (p.ay && flat) p.cam[1] -= (flat[1] / flat[0]) * p.ay;
  }
  const fits = (p) => [[1, 0], [0, 1]].every(([di, dj]) => {
    const a = get(p.i - di, p.j - dj), b = get(p.i + di, p.j + dj);
    if (a && b) return kink(a, p, b) <= KINK;
    const tests = [kink(get(p.i - 2 * di, p.j - 2 * dj), a, p), kink(get(p.i + 2 * di, p.j + 2 * dj), b, p)].filter((v) => v !== null);
    return !tests.length || tests.some((v) => v <= KINK);
  });
  // the frame's corners are where two cut lines meet beside a label: never measured well
  const corner = (p) => (p.i === 0 || p.i === cols) && (p.j === 0 || p.j === rows);
  const found = all.filter((p) => fits(p) && !corner(p)).map(({ cam, proj, i, j }) => ({ cam, proj, i, j }));
  return [...found, ...fill(found, boxes, cols, rows, W, H, s)];
}

// Crossings under or against the labels' `boxes`, or on the frame's edge, that were not found, each
// where a homography through the found ones up to two lines away (three at a corner) puts it: only
// with two or more of them on each of two lines or more each way, so they pin a homography down, and
// only where it fits them all to 0.08 cell (`s` camera px), so a fill never reaches across from
// another surface.
function fill(found, boxes, cols, rows, W, H, s) {
  const at = new Map(found.map((p) => [p.i * 65536 + p.j, p]));
  const spread = (vals) => [...new Set(vals)].filter((v) => vals.filter((u) => u === v).length >= 2).length >= 2;
  const out = [];
  for (let i = 0; i <= cols; i++) {
    for (let j = 0; j <= rows; j++) {
      const X = lineAt(i, cols, W), Y = lineAt(j, rows, H);
      if (at.has(i * 65536 + j) || !(inBox(boxes, X, Y) || i === 0 || j === 0 || i === cols || j === rows)) continue;
      for (const reach of [2, 3]) {
        const around = [];
        for (let di = -reach; di <= reach; di++) for (let dj = -reach; dj <= reach; dj++) if (at.has((i + di) * 65536 + j + dj)) around.push(at.get((i + di) * 65536 + j + dj));
        if (!spread(around.map((p) => p.i)) || !spread(around.map((p) => p.j))) continue;
        const Hm = fitHomography(around.map((p) => p.proj), around.map((p) => p.cam));
        if (Hm && around.every((p) => Math.hypot(...apply(Hm, p.proj).map((v, n) => v - p.cam[n])) <= 0.08 * s)) out.push({ cam: apply(Hm, [X, Y]), proj: [X, Y], i, j });
        break;
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------- mesh ---

// Stepping along a lattice line from a to b, how far the next crossing c is from where a and b say
// it should be, as a share of the step (a homography and the lens bend a line only a little from
// one crossing to the next; a step, a shelf or a doorway's edge moves it a lot). The steps are in
// proportion to the projector's: the last of an output that is not a whole number of them is short.
const KINK = 0.15;
function kink(a, b, c) {
  if (!a || !b || !c) return null;
  const r = Math.hypot(c.proj[0] - b.proj[0], c.proj[1] - b.proj[1]) / Math.hypot(b.proj[0] - a.proj[0], b.proj[1] - a.proj[1]);
  const sx = r * (b.cam[0] - a.cam[0]), sy = r * (b.cam[1] - a.cam[1]);
  return Math.hypot(c.cam[0] - b.cam[0] - sx, c.cam[1] - b.cam[1] - sy) / Math.hypot(sx, sy);
}

const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
const centroid = (q) => [q.reduce((s, p) => s + p[0], 0) / q.length, q.reduce((s, p) => s + p[1], 0) / q.length];

// The camera <-> projector mesh from numbered points (latticePairs or labelCrossings, or a saved
// calibration), `step` projector pixels apart: one homography per lattice cell whose four corners
// were all found and whose four sides run on from their neighbours without a jump. A side with a
// jump at both ends of it (or at the one end that has a neighbour) crosses from one surface to
// another, so its cell would bridge the two and is left out; the nearest cell covers what is left
// out. With `smooth` (crossings, each read on its own), the corners have the camera's noise averaged
// out first: each goes where a homography through the points up to two lines around it puts it, when
// a dozen or more pin one down and it fits them all to a tenth of a step (so never across a jump to
// another surface). A lattice point is an average of many pixels already.
export function buildMesh(pairs, step = CELL, smooth = true) {
  const at = new Map(pairs.map((p) => [p.i * 65536 + p.j, p]));
  const get = (i, j) => at.get(i * 65536 + j);
  const broken = (p, q, di, dj) => {
    const on = kink(get(p.i - di, p.j - dj), p, q), back = kink(get(q.i + di, q.j + dj), q, p);
    if (on === null) return back !== null && back > KINK;
    return on > KINK && (back === null || back > KINK);
  };
  const smoothed = new Map(pairs.map((p) => {
    if (!smooth) return [p, p.cam];
    const near = [];
    for (let di = -2; di <= 2; di++) for (let dj = -2; dj <= 2; dj++) if (get(p.i + di, p.j + dj)) near.push(get(p.i + di, p.j + dj));
    const Hm = near.length >= 12 && fitHomography(near.map((n) => n.proj), near.map((n) => n.cam));
    if (!Hm) return [p, p.cam];
    const cam = apply(Hm, p.proj), seen = Math.hypot(...apply(Hm, [p.proj[0] + step, p.proj[1]]).map((v, k) => v - cam[k]));
    return [p, near.every((n) => Math.hypot(...apply(Hm, n.proj).map((v, k) => v - n.cam[k])) <= 0.1 * seen) ? cam : p.cam];
  }));
  const cells = [];
  for (const p of pairs) {
    const q = get(p.i + 1, p.j), r = get(p.i + 1, p.j + 1), t = get(p.i, p.j + 1);
    if (!q || !r || !t) continue;
    if (broken(p, q, 1, 0) || broken(t, r, 1, 0) || broken(p, t, 0, 1) || broken(q, r, 0, 1)) continue;
    const C = [p, q, r, t].map((c) => smoothed.get(c)), P = [p.proj, q.proj, r.proj, t.proj];
    const turns = C.map((c, k) => cross(c, C[(k + 1) % 4], C[(k + 2) % 4]));
    if (!(turns.every((v) => v > 0) || turns.every((v) => v < 0))) continue; // a folded quad
    const c2p = fitHomography(C, P);
    if (!c2p) continue;
    cells.push({ i: p.i, j: p.j, C, P, c2p, p2c: invert(c2p), cc: centroid(C), pc: centroid(P) });
  }
  return cells;
}

function inside(q, p) {
  let sign = 0;
  for (let k = 0; k < 4; k++) {
    const c = cross(q[k], q[(k + 1) % 4], p);
    if (c === 0) continue;
    if (sign && Math.sign(c) !== sign) return false;
    sign = Math.sign(c);
  }
  return true;
}

// The numbers of the cells whose quad (C or P) may hold point p, in order: a grid of 64 x 64 boxes
// over all of them lists the cells each box's area reaches, built once per mesh and side (a drag
// looks up some 70 points a move, among 5,000 cells for a fringe calibration). null for a point
// outside every cell's bounds, or not a number.
const BOXES = 64, boxIndex = new WeakMap();
function cellsNear(cells, p, quad) {
  let sides = boxIndex.get(cells);
  if (!sides) boxIndex.set(cells, (sides = {}));
  let g = sides[quad];
  if (!g) {
    const xs = cells.flatMap((c) => c[quad].map((q) => q[0])), ys = cells.flatMap((c) => c[quad].map((q) => q[1]));
    g = { x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys), lists: Array.from({ length: BOXES * BOXES }, () => []) };
    g.box = (v, lo, hi) => Math.min(BOXES - 1, Math.floor(((v - lo) / (hi - lo || 1)) * BOXES));
    cells.forEach((c, k) => {
      const cx = c[quad].map((q) => q[0]), cy = c[quad].map((q) => q[1]);
      for (let by = g.box(Math.min(...cy), g.y0, g.y1); by <= g.box(Math.max(...cy), g.y0, g.y1); by++) {
        for (let bx = g.box(Math.min(...cx), g.x0, g.x1); bx <= g.box(Math.max(...cx), g.x0, g.x1); bx++) g.lists[by * BOXES + bx].push(k);
      }
    });
    sides[quad] = g;
  }
  if (!(p[0] >= g.x0 && p[0] <= g.x1 && p[1] >= g.y0 && p[1] <= g.y1)) return null;
  return g.lists[g.box(p[1], g.y0, g.y1) * BOXES + g.box(p[0], g.x0, g.x1)];
}

// The cell a point falls in (the first in the mesh's order), else the nearest one (outside the
// grid, or in a gap between two surfaces), so a point never maps through a bridge between two
// surfaces; null for an empty mesh.
function cellFor(cells, p, quad, centre) {
  const near = cells.length ? cellsNear(cells, p, quad) : null;
  for (const k of near || []) if (inside(cells[k][quad], p)) return cells[k];
  let best = null, bd = Infinity;
  for (const c of cells) {
    if (!near && inside(c[quad], p)) return c;
    const d = (c[centre][0] - p[0]) ** 2 + (c[centre][1] - p[1]) ** 2;
    if (d < bd) (bd = d), (best = c);
  }
  return best;
}

// The whole calibration from the camera's pictures of the Pi's patterns ({grid, white, black, gx:
// [bit 0, ...], gy: [...], hx, hy, px: [step 0, ...], py: [...]}) of an output `out` = {w, h}: the numbered
// points (what a calibration keeps), their mesh and, for a fringe calibration, its lattice's step;
// no points when the camera saw no projector light. Without fringes (a Pi from before them), or
// when they gave fewer than 16 points, the grid's crossings.
export function calibrate(frames, out) {
  if (frames.hx && frames.hy && frames.px && frames.px.length >= 3 && frames.py && frames.py.length >= 3) {
    const step = latticeStep(out), pairs = latticePairs(decodePhase(frames, out), out, step);
    if (pairs.length >= 16) return { pairs, mesh: buildMesh(pairs, step, false), step };
  }
  const cells = decodeCells(frames, out), s = cellSpacing(cells);
  const pairs = s ? labelCrossings(findCrossings(hideLabels(frames.grid, cells), s), cells) : [];
  return { pairs, mesh: buildMesh(pairs) };
}

// What the console keeps of a calibration (calibrate's answer) besides its output and camera: a
// fringe one's lattice, packed ({step, points}), or the crossings ({pairs: [[x, y, i, j], ...]}).
const round2 = (v) => Math.round(v * 100) / 100;
export function keptCalibration({ pairs, step }, out) {
  return step ? { step, points: packLattice(pairs, out, step) } : { pairs: pairs.map((p) => [round2(p.cam[0]), round2(p.cam[1]), p.i, p.j]) };
}

// A kept calibration's numbered points, and how buildMesh takes them: {pairs, step, smooth}; no
// points for one that does not read (any JSON object can be stored: a size or step out of the range
// the Pi reports, 1-16384, and a point that is not four numbers count as not reading).
const size = (n) => Number.isInteger(n) && n >= 1 && n <= 16384;
export function keptPairs(c) {
  const { w, h } = c.output || {};
  if (!size(w) || !size(h)) return { pairs: [], step: CELL, smooth: true };
  if (typeof c.points === "string" && size(c.step)) {
    let pairs = [];
    try {
      pairs = unpackLattice(c.points, c.output, c.step);
    } catch {
      // not base64: no points
    }
    return { pairs, step: c.step, smooth: false };
  }
  const cols = Math.ceil(w / CELL), rows = Math.ceil(h / CELL);
  const pairs = (Array.isArray(c.pairs) ? c.pairs : [])
    .filter((p) => Array.isArray(p) && p.length === 4 && p.every(Number.isFinite))
    .map(([x, y, i, j]) => ({ cam: [x, y], proj: [lineAt(i, cols, w), lineAt(j, rows, h)], i, j }));
  return { pairs, step: CELL, smooth: true };
}

// Camera point -> projector point and back through the mesh (null with no mesh).
export function camToProj(cells, p) {
  const c = cellFor(cells, p, "C", "cc");
  return c && apply(c.c2p, p);
}

export function projToCam(cells, p) {
  const c = cellFor(cells, p, "P", "pc");
  return c && apply(c.p2c, p);
}
