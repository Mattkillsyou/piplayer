// The Map page (pages/map.js). It opens the projector's Map session and keeps it alive, shows the
// camera's live view, and calibrates: the Pi shows its numbered grid, white, black, Gray-code
// stripes and fringes, its camera sends a picture of each, and map-grid.js turns them into a
// camera-to-projector mesh here, whose numbered points are kept on the console so the mesh comes
// back next time.
// An editor then drags the picture's four corners and draws masks (a window, a doorway) on the
// camera's view; every change goes through the mesh to the warp (fractions of the projector's
// output) and is saved at most five times a second, the latest winning, one request at a time.
// Loaded as a module, so it runs once the page is parsed and after app.js (window.piplayer).
import { buildMesh, calibrate, camToProj, keptCalibration, keptPairs, projToCam } from "./map-grid.js";

const root = document.getElementById("map");
const base = `/devices/${root.dataset.device}/map`;
const canEdit = root.dataset.edit !== undefined;
const img = root.querySelector(".map-view img");
const svg = root.querySelector(".map-overlay");
const SVG = "http://www.w3.org/2000/svg";
const MAX_MASKS = 16, MAX_POINTS = 64;

let state = null;
let cal = null;            // {output: {w, h}, camera: {w, h, name}, and step + points, or pairs} (keptCalibration)
let points = 0;            // how many numbered points it has
let mesh = [];
let corners = null;        // camera points of the picture's TL, TR, BR, BL
let masks = [];            // camera polygons
let drawing = null;        // the mask being drawn, or null
let drag = null;           // {corner} or {mask, point} under the pointer
let shownLive = null;      // the `at` of the live frame on show
let waitFor = null;        // the calibrate_seq whose frames are awaited
let decoding = false;
let opening = null;        // the start request in flight
let closing = false;       // Done pressed: nothing opens the session again
let piCamera = null;       // the camera the Pi last said it maps with ("" the room camera); null till it says

const show = (name, text) => {
  const el = root.querySelector(`[data-show="${name}"]`);
  el.textContent = text || "";
  if (name === "error") el.hidden = !text;
};

// SQLite's UTC 'YYYY-MM-DD HH:MM:SS' -> how long ago, by the server's own clock (state.now)
function ago(at) {
  const s = Math.max(0, Math.round((Date.parse(`${state.now}Z`.replace(" ", "T")) - Date.parse(`${at}Z`.replace(" ", "T"))) / 1000));
  return s < 90 ? `${s} s ago` : `${Math.round(s / 60)} min ago`;
}

// POST JSON with the CSRF header (app.js); the answer's detail becomes the error
async function post(path, body = {}) {
  const r = await window.piplayer.postJson(`${base}/${path}`, body);
  const out = await r.json().catch(() => ({}));
  if (!r.ok) {
    const e = new Error(out.detail || `HTTP ${r.status}`);
    e.status = r.status;
    throw e;
  }
  return out;
}

// --------------------------------------------------------------------- session ---

async function open() {
  if (closing) return;
  try {
    opening = post("start");
    await opening;
    show("error", "");
  } catch (e) {
    show("error", e.message);
  }
}

async function keepalive() {
  if (closing) return;
  try {
    await post("keepalive");
  } catch (e) {
    if (e.status === 409) open();
    else show("error", e.message);
  }
}

async function poll() {
  let r;
  try {
    r = await fetch(`${base}/state`, { cache: "no-store", redirect: "manual" });
  } catch {
    return; // offline for a moment: the next poll tries again
  }
  if (r.type === "opaqueredirect") {
    show("error", "Your session has expired; please sign in again.");
    return;
  }
  if (!r.ok) return;
  state = await r.json();
  // a calibration holds for the camera that made it (a USB webcam by name, "" the room camera): one made
  // with another camera is dropped once the Pi says which it uses now, and stays dropped after a lapse
  if (state.active && state.pi_seen_at) piCamera = state.pi_camera || "";
  if (cal && !decoding && piCamera !== null && madeWith(cal) !== piCamera) dropCalibration();
  const saved = state.calibration;
  if (!cal && saved && saved.output && (saved.pairs || saved.points) && (piCamera === null || madeWith(saved) === piCamera)) {
    useCalibration(saved);
  }
  const frames = state.frames || {};
  if (frames.live && frames.live.at !== shownLive) {
    shownLive = frames.live.at;
    img.src = `${base}/frame/live?t=${encodeURIComponent(shownLive)}`;
  }
  if (waitFor !== null && !decoding) {
    const kinds = state.sequence || [];
    const have = kinds.filter((k) => frames[k] && frames[k].seq === waitFor).length;
    if (kinds.length && have === kinds.length) decode(kinds);
    else show("calibration", `frames ${have} of ${kinds.length || "?"}`);
  }
  status();
}

function status() {
  const s = state;
  show("session", s.active ? `open · until ${s.expires_at.slice(11, 16)} UTC` : "closed");
  show("pi", s.active && s.pi_error ? s.pi_error
    : s.active && s.pi_seen_at ? `seen ${ago(s.pi_seen_at)}${s.pi_state ? ` · ${s.pi_state}` : ""}`
      : !s.online ? "offline" : s.active ? "not polling yet" : "online");
  show("camera", s.active && s.pi_camera ? s.pi_camera
    : `${s.camera.source}${s.camera.source !== "none" && !s.camera.configured ? " · not set up" : ""}`);
  if (waitFor === null && !decoding) show("calibration", mesh.length ? `${points} points` : "none");
  show("warp", warpNote || (busy || pending ? "saving" : s.warp ? "saved" : "full frame"));
  root.querySelector('[data-show="empty"]').hidden = !img.hidden || Boolean(cal);
}

// ------------------------------------------------------------------- calibrate ---

async function startCalibration() {
  if (!state || !state.active) return show("error", "No Map session is open");
  if (!state.output) return show("error", "The Pi has not reported its output yet");
  try {
    waitFor = (await post("calibrate")).calibrate_seq;
    show("calibration", "frames 0 of ?");
    show("error", "");
  } catch (e) {
    show("error", e.message);
  }
}

// One frame (uploaded at `at`) as luminance {w, h, data}.
async function frame(kind, at) {
  const r = await fetch(`${base}/frame/${kind}?t=${encodeURIComponent(at)}`, { cache: "no-store", redirect: "manual" });
  if (!r.ok) throw new Error(`${kind}: HTTP ${r.status}`);
  const bitmap = await createImageBitmap(await r.blob());
  const canvas = document.createElement("canvas");
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  const g = canvas.getContext("2d", { willReadFrequently: true });
  g.drawImage(bitmap, 0, 0);
  const rgba = g.getImageData(0, 0, canvas.width, canvas.height).data;
  const data = new Uint8ClampedArray(canvas.width * canvas.height);
  for (let p = 0, i = 0; p < data.length; p++, i += 4) data[p] = (rgba[i] * 299 + rgba[i + 1] * 587 + rgba[i + 2] * 114) / 1000;
  return { w: canvas.width, h: canvas.height, data };
}

async function decode(kinds) {
  decoding = true;
  waitFor = null;
  show("calibration", "decoding");
  try {
    const { output: out, frames } = state;
    const shots = {};
    for (const kind of kinds) shots[kind] = await frame(kind, frames[kind].at);
    await new Promise((done) => setTimeout(done, 30)); // let the status show before the long part
    // ponytail: decodes on the page's own thread (a few seconds for 1080p pictures); a Worker if
    // that freezes the page for too long on a slow laptop
    // gx0, gx1, ... (bits), px0, px1, ... (fringe steps): each axis's frames in the order of their number
    const set = (axis) => kinds.filter((k) => k.startsWith(axis)).sort((a, b) => a.slice(2) - b.slice(2)).map((k) => shots[k]);
    const result = calibrate({
      grid: shots.grid, white: shots.white, black: shots.black, gx: set("gx"), gy: set("gy"), hx: shots.hx, hy: shots.hy, px: set("px"), py: set("py"),
    }, out);
    if (!result.mesh.length) throw new Error("No grid found in the camera's view");
    // ponytail: a 1080p output's 1,372 crossings (a Pi without fringes) are about 30 KB; a 4K one's
    // 5,000 pass the 64 KB the console keeps, so its mesh lasts only this visit (fringe lattices fit)
    const kept = { output: out, camera: { w: shots.grid.w, h: shots.grid.h, name: state.pi_camera || "" }, ...keptCalibration(result, out) };
    // the warp as it stands (through the old mesh), its handles put back through the new one
    const warp = corners ? warpNow() : state.warp;
    useCalibration(kept, warp);
    await post("calibration", { calibration: kept });
    show("error", "");
  } catch (e) {
    show("error", e.message);
  } finally {
    decoding = false;
    if (state) status();
  }
}

const round = (v, n) => Math.round(v * 10 ** n) / 10 ** n;
// calibrations from before USB webcams have no name: they are the room camera's
const madeWith = (c) => (c.camera && c.camera.name) || "";

function dropCalibration() {
  cal = null;
  mesh = [];
  corners = null;
  masks = [];
  drawing = null;
  drag = null;
  root.querySelector('[data-act="mask"]')?.setAttribute("aria-pressed", "false");
  render();
}

// Build the mesh from a kept calibration and put the handles where the warp (`warp`, else the saved
// one, else the whole frame) has the picture's corners and masks.
function useCalibration(c, warp = state && state.warp) {
  const { w, h } = c.output, { pairs, step, smooth } = keptPairs(c);
  cal = c;
  points = pairs.length;
  mesh = buildMesh(pairs, step, smooth);
  if (!mesh.length) { // no handles without a mesh to take them through
    corners = null;
    masks = [];
    render();
    return;
  }
  const cam = ([fx, fy]) => projToCam(mesh, [fx * w, fy * h]);
  corners = (warp ? warp.corners : [[0, 0], [1, 0], [1, 1], [0, 1]]).map(cam);
  masks = warp ? warp.masks.map((m) => m.map(cam)) : [];
  if (img.hidden && c.camera) svg.setAttribute("viewBox", `0 0 ${c.camera.w} ${c.camera.h}`);
  render();
}

// ------------------------------------------------------------------------ warp ---

const clamp = (v) => round(Math.min(2, Math.max(-1, v)), 5);

function warpNow() {
  const { w, h } = cal.output;
  const frac = (p) => {
    const [X, Y] = camToProj(mesh, p);
    return [clamp(X / w), clamp(Y / h)];
  };
  return { corners: corners.map(frac), masks: masks.map((m) => m.map(frac)) };
}

// the corners go round a convex shape (the server's rule too)
function convex(q) {
  const turns = q.map(([x, y], i) => {
    const [px, py] = q[(i + 3) % 4], [nx, ny] = q[(i + 1) % 4];
    return (x - px) * (ny - y) - (y - py) * (nx - x);
  });
  return turns.every((t) => t > 1e-6) || turns.every((t) => t < -1e-6);
}

let pending = null, busy = false, last = 0, timer = 0, warpNote = "";

function save() {
  const warp = warpNow();
  warpNote = convex(warp.corners) ? "" : "corners not convex";
  if (warpNote) return show("warp", warpNote);
  pending = warp;
  pump();
}

function pump() {
  if (busy || timer || !pending) return;
  const wait = last + 200 - Date.now();
  if (wait > 0) {
    timer = setTimeout(() => {
      timer = 0;
      pump();
    }, wait);
    return;
  }
  const warp = pending;
  pending = null;
  busy = true;
  last = Date.now();
  show("warp", "saving");
  post("warp", { warp })
    .then(() => {
      if (state) state.warp = warp;
      show("warp", pending ? "saving" : "saved");
    })
    .catch((e) => {
      warpNote = "not saved";
      show("warp", warpNote);
      show("error", e.message);
    })
    .finally(() => {
      busy = false;
      pump();
    });
}

// until the warp being saved is in, so nothing sent after it lands first
async function settled() {
  while (busy || pending || timer) await new Promise((done) => setTimeout(done, 50));
}

async function reset() {
  if (!window.confirm("Reset the map to the whole frame, with no masks?")) return;
  pending = null;
  await settled();
  try {
    await post("warp", { warp: null });
    if (state) state.warp = null;
    warpNote = "";
    if (mesh.length) useCalibration(cal, null);
    show("warp", "full frame");
  } catch (e) {
    show("error", e.message);
  }
}

async function done() {
  closing = true;
  await settled();
  await (opening || Promise.resolve()).catch(() => {}); // a start sent just before lands first, not after the stop
  try {
    await post("stop");
  } catch (e) {
    closing = false;
    return show("error", e.message);
  }
  window.location.href = `/devices#device-${root.dataset.device}`;
}

// --------------------------------------------------------------------- drawing ---

function el(name, attrs, parent = svg) {
  const node = document.createElementNS(SVG, name);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  parent.appendChild(node);
  return node;
}

// camera px per screen px, so handles stay a finger's size whatever the view's size
const unit = () => (svg.viewBox.baseVal && svg.viewBox.baseVal.width ? svg.viewBox.baseVal.width / Math.max(1, svg.getBoundingClientRect().width) : 1);
const pts = (poly) => poly.map((p) => p.join(",")).join(" ");

function render() {
  const f = document.activeElement;
  const focused = f && f !== svg && svg.contains(f) && f.classList.contains("map-handle")
    ? (f.dataset.corner !== undefined ? `.map-handle[data-corner="${f.dataset.corner}"]` : `.map-handle[data-mask="${f.dataset.mask}"][data-point="${f.dataset.point}"]`)
    : null;
  svg.replaceChildren();
  const list = root.querySelector(".map-masks");
  if (!corners) return list.replaceChildren();
  const r = 9 * unit();
  // an invisible ring round a handle, so a finger finds it
  const hit = (p, data) => canEdit && el("circle", { cx: p[0], cy: p[1], r: 22 * unit(), class: "map-hit", ...data });
  masks.forEach((m, i) => {
    el("polygon", { points: pts(m), class: "map-mask" });
    m.forEach((p, v) => {
      hit(p, { "data-mask": i, "data-point": v });
      el("circle", { cx: p[0], cy: p[1], r: r * 0.75, class: "map-handle map-vertex", "data-mask": i, "data-point": v, tabindex: canEdit ? 0 : -1 });
    });
  });
  if (drawing) {
    el("polyline", { points: pts(drawing), class: "map-drawing" });
    drawing.forEach((p, v) => el("circle", { cx: p[0], cy: p[1], r: r * (v ? 0.6 : 1), class: "map-handle map-vertex" }));
  }
  // the picture's edges are straight on the projector, so the lens bends them: drawn through the
  // mesh, a point every sixteenth of an edge
  const P = corners.map((p) => camToProj(mesh, p)), edges = [];
  P.forEach((a, k) => {
    const b = P[(k + 1) % 4];
    for (let t = 0; t < 16; t++) edges.push(projToCam(mesh, [a[0] + ((b[0] - a[0]) * t) / 16, a[1] + ((b[1] - a[1]) * t) / 16]));
  });
  el("polygon", { points: pts(edges), class: "map-outline" });
  corners.forEach((p, i) => {
    hit(p, { "data-corner": i });
    el("circle", { cx: p[0], cy: p[1], r, class: "map-handle", "data-corner": i, tabindex: canEdit ? 0 : -1,
      "aria-label": ["top left", "top right", "bottom right", "bottom left"][i] });
  });
  list.replaceChildren(...masks.map((_, i) => {
    const li = document.createElement("li");
    li.append(`Mask ${i + 1} `);
    if (canEdit) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "small danger";
      b.dataset.delete = i;
      b.textContent = "Delete";
      li.append(b);
    }
    return li;
  }));
  const add = root.querySelector('[data-act="mask"]');
  if (add) add.disabled = masks.length >= MAX_MASKS && !drawing;
  if (focused) svg.querySelector(focused)?.focus({ preventScroll: true });
}

function at(e) {
  const p = new DOMPoint(e.clientX, e.clientY).matrixTransform(svg.getScreenCTM().inverse());
  return [p.x, p.y];
}

function grab(target) {
  if (target.dataset.corner !== undefined) return { corner: +target.dataset.corner };
  if (target.dataset.mask !== undefined) return { mask: +target.dataset.mask, point: +target.dataset.point };
  return null;
}

function moveTo(d, p) {
  if (d.corner !== undefined) corners[d.corner] = p;
  else masks[d.mask][d.point] = p;
  render();
  save();
}

function finishMask() {
  if (drawing && drawing.length >= 3) {
    masks.push(drawing);
    drawing = null;
    save();
  } else drawing = null;
  root.querySelector('[data-act="mask"]').setAttribute("aria-pressed", "false");
  render();
}

if (canEdit) {
  svg.addEventListener("pointerdown", (e) => {
    if (!mesh.length || !corners) return;
    const p = at(e);
    if (drawing) {
      e.preventDefault();
      const first = drawing[0];
      if (drawing.length >= 3 && Math.hypot(p[0] - first[0], p[1] - first[1]) < 12 * unit()) finishMask();
      else {
        drawing.push(p);
        if (drawing.length >= MAX_POINTS) finishMask();
        else render();
      }
      return;
    }
    drag = grab(e.target);
    if (!drag) return;
    e.preventDefault();
    svg.setPointerCapture(e.pointerId);
  });
  svg.addEventListener("pointermove", (e) => {
    if (drag) moveTo(drag, at(e));
  });
  const end = () => {
    drag = null;
  };
  svg.addEventListener("pointerup", end);
  svg.addEventListener("pointercancel", end);
  // a focused handle moves with the arrow keys: a camera pixel, ten with Shift
  svg.addEventListener("keydown", (e) => {
    const d = grab(e.target), step = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
    if (!d || !step) return;
    e.preventDefault();
    const now = d.corner !== undefined ? corners[d.corner] : masks[d.mask][d.point], k = e.shiftKey ? 10 : 1;
    moveTo(d, [now[0] + step[0] * k, now[1] + step[1] * k]); // render() keeps the handle focused
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && drawing) finishMask();
  });
  root.addEventListener("click", (e) => {
    const b = e.target.closest("button");
    if (!b) return;
    if (b.dataset.delete !== undefined) {
      masks.splice(+b.dataset.delete, 1);
      render();
      save();
    } else if (b.dataset.act === "calibrate") startCalibration();
    else if (b.dataset.act === "reset") reset();
    else if (b.dataset.act === "done") done();
    else if (b.dataset.act === "mask") {
      if (drawing) return finishMask();
      if (!mesh.length || masks.length >= MAX_MASKS) return;
      drawing = [];
      b.setAttribute("aria-pressed", "true");
      render();
    }
  });
}

img.addEventListener("load", () => {
  img.hidden = false;
  svg.setAttribute("viewBox", `0 0 ${img.naturalWidth} ${img.naturalHeight}`);
  render();
  if (state) status();
});
window.addEventListener("resize", render);

// An open session costs the console about five requests a second while someone drags and two
// otherwise (these polls, the Pi's polls, each a D1 write, its live frames and this page fetching
// them), and Workers Free allows 100,000 a day, shared by every projector. So a hidden tab sends no keepalive and polls nothing, and one nobody
// has touched for IDLE (a laptop left on the page) sends no keepalive and polls every 10 seconds:
// either way the session lapses ten minutes on and the Pi stops polling. Shown or touched again,
// the page opens the session again (keepalive's 409, or open()) and catches up.
const IDLE = 15 * 60 * 1000;
let touched = Date.now();
const idle = () => Date.now() - touched > IDLE;
function wake(e) {
  if (e.type === "pointermove" && !document.hasFocus()) return;
  const was = idle();
  touched = Date.now();
  if (!was) return;
  if (canEdit) open();
  poll();
}
for (const type of ["pointerdown", "pointermove", "keydown"]) document.addEventListener(type, wake, { passive: true });
if (canEdit) {
  open();
  setInterval(() => document.hidden || idle() || keepalive(), 60000);
}
document.addEventListener("visibilitychange", () => {
  if (document.hidden) return;
  touched = Date.now();
  if (canEdit) keepalive();
  poll();
});
// Back from the Devices page after Done: the browser may bring this page back as it was, Done and all
window.addEventListener("pageshow", (e) => {
  if (!e.persisted || !closing) return;
  closing = false;
  open();
});
poll();
let ticks = 0;
setInterval(() => {
  ticks++;
  if (!document.hidden && (!idle() || ticks % 10 === 0)) poll();
}, 1000);
