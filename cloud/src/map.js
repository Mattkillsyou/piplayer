// Projection mapping (migration 0022): the warp a projector applies to everything it draws. One
// validator for what the Map page saves (pages/map.js) and what the manifest and GET /api/map hand
// out, so a warp only ever reaches a Pi after passing the rules the player checks again
// (player/player/mapping.py). Library module, no routes.
import { fail } from "./util.js";

// {corners: [[x, y] x 4], masks: [[[x, y], ...], ...]}: where the picture's top-left, top-right,
// bottom-right and bottom-left corners land and the polygons drawn black over it (a window, a
// doorway), as fractions of the projector output (origin top-left, y down). A corner may sit off
// the output, cutting that edge of the picture, but not further than one output away.
export const MIN_COORD = -1;
export const MAX_COORD = 2;
export const MAX_MASKS = 16;
export const MAX_MASK_POINTS = 64;
export const MAX_WARP_BYTES = 16 * 1024;
// Below this the turn at a corner counts as none: three corners in a line leave the player no
// picture to map, and a near-flat one only rounding errors.
const MIN_TURN = 1e-6;

function point(p, what) {
  if (!Array.isArray(p) || p.length !== 2 ||
      !p.every((v) => typeof v === "number" && Number.isFinite(v) && v >= MIN_COORD && v <= MAX_COORD)) {
    fail(400, `${what} must be two numbers between ${MIN_COORD} and ${MAX_COORD}`);
  }
  return [p[0], p[1]];
}

// The cross product of the edges into and out of each corner: the same sign at all four means the
// corners, in order, go round a convex shape (either way round: a mirrored picture is fine).
function convex(corners) {
  const turns = corners.map(([x, y], i) => {
    const [px, py] = corners[(i + 3) % 4];
    const [nx, ny] = corners[(i + 1) % 4];
    return (x - px) * (ny - y) - (y - py) * (nx - x);
  });
  return turns.every((t) => t > MIN_TURN) || turns.every((t) => t < -MIN_TURN);
}

// The warp as stored and sent ({corners, masks}, nothing else; no masks = []), null for null (no
// warp), or a 400 in words the operator can act on.
export function validateWarp(value) {
  if (value === null) return null;
  if (!value || typeof value !== "object" || Array.isArray(value)) fail(400, "The warp must be an object with 4 corners, or null for none");
  if (!Array.isArray(value.corners) || value.corners.length !== 4) fail(400, "The warp needs exactly 4 corners");
  const corners = value.corners.map((p, i) => point(p, `Corner ${i + 1}`));
  if (!convex(corners)) fail(400, "The 4 corners must make a convex shape: no edges crossing and no three corners in a line");
  const masks = value.masks ?? [];
  if (!Array.isArray(masks) || masks.length > MAX_MASKS) fail(400, `There can be at most ${MAX_MASKS} masks`);
  const warp = {
    corners,
    masks: masks.map((poly, i) => {
      if (!Array.isArray(poly) || poly.length < 3 || poly.length > MAX_MASK_POINTS) fail(400, `Mask ${i + 1} must have 3 to ${MAX_MASK_POINTS} points`);
      return poly.map((p, j) => point(p, `Point ${j + 1} of mask ${i + 1}`));
    }),
  };
  if (JSON.stringify(warp).length > MAX_WARP_BYTES) fail(400, "The warp is too large (16 KB at most): use fewer mask points");
  return warp;
}

// devices.map_warp as a warp, or null when unset or not a valid warp: a row edited by hand must
// never reach a projector or break a sync.
export function storedWarp(raw) {
  if (!raw) return null;
  try {
    return validateWarp(JSON.parse(raw));
  } catch {
    return null;
  }
}
