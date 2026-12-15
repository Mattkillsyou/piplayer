// The Map page (camera-assisted projection mapping, migration 0022): a projector's camera view, on
// which an editor calibrates (the Pi shows a numbered grid, Gray-code stripes and phase-shifted
// fringes, its camera sends a picture of each, public/map-grid.js turns them into a
// camera-to-projector mesh in the browser),
// drags the picture's four corners and draws the masks kept black. GET /devices/:device_id/map is
// the page; public/map.js drives the JSON routes below, outside /api so the CSRF check applies.
// A Map session (map_sessions) is what makes the Pi poll GET /api/map (api.js mapPoll) and upload
// frames: the page opens it, keeps it alive and closes it. Viewers see the page and its state; every
// change is an editor's, on any projector they can see (hardware, like the projector block).
import * as audit from "../audit.js";
import * as auth from "../auth.js";
import * as db from "../db.js";
import { storedWarp, validateWarp } from "../map.js";
import * as media from "../media.js";
import * as secrets from "../secrets.js";
import { ageSeconds, esc, fail, HttpError, idParam, json, jsonObject } from "../util.js";
import { NOT_FOR_COMPUTER, OFFLINE_AFTER_SECONDS, requireDevice } from "./devices.js";
import { alertBox, layout } from "./layout.js";

// A session lasts this long from its start or last keepalive (the page sends one a minute), so a
// closed tab stops the Pi polling within ten minutes.
const SESSION = "+10 minutes";
const OPEN = "expires_at > datetime('now')";
export const MAX_CALIBRATION_BYTES = 64 * 1024;
const NO_SESSION = "No Map session is open for this projector";

// The Map is a Pi's: every change refuses a computer's row by kind alone, as devices.js requirePi does
// (its picture is a browser page, which no warp reaches).
async function mapDevice(ctx, id, cols) {
  const device = await requireDevice(ctx, id, cols);
  if (device.kind === "computer") fail(400, NOT_FOR_COMPUTER);
  return device;
}

const parsed = (text, fallback) => {
  try {
    return text ? JSON.parse(text) : fallback;
  } catch {
    return fallback;
  }
};

async function mapPage(ctx) {
  const user = auth.requireUser(ctx);
  const id = idParam(ctx.params.device_id, "device_id");
  const device = await requireDevice(ctx, id, "d.id, d.device_id, d.name, d.map_supported");
  const canEdit = auth.roleRank(user.role) >= auth.roleRank("editor");
  const fact = (name) => `<div><span class="label">${name}</span><span class="value" data-show="${name}">—</span></div>`;
  const content = `<a href="/devices#device-${device.id}" class="back">← Devices</a>
<div class="page-head">
  <div>
    <span class="eyebrow">Map · ${esc(device.device_id)}</span>
    <h1>${esc(device.name)}</h1>
  </div>
</div>
${device.map_supported === 0 ? alertBox("Map needs a Pi 4 or newer", "warn") : `<div class="map" id="map" data-device="${device.id}"${canEdit ? " data-edit" : ""}>
  <div class="facts">
    ${["session", "pi", "camera", "calibration", "warp"].map(fact).join("\n    ")}
  </div>
  <div class="alert error small" role="alert" data-show="error" hidden></div>
  <div class="map-view">
    <img alt="Camera view of ${esc(device.name)}" hidden>
    <svg class="map-overlay" role="img" aria-label="Picture corners and masks"></svg>
    <div class="device-thumb-empty" data-show="empty"><span class="empty-title">NO SIGNAL</span></div>
  </div>
  ${canEdit ? `<div class="action-buttons map-actions">
    <button type="button" class="primary" data-act="calibrate">Calibrate</button>
    <button type="button" data-act="mask" aria-pressed="false">Add mask</button>
    <button type="button" data-act="reset">Reset</button>
    <button type="button" data-act="done">Done</button>
  </div>` : ""}
  <ul class="map-masks"></ul>
</div>`}`;
  return layout(ctx, { title: `${device.name} map`, content, modules: device.map_supported === 0 ? [] : ["/static/map.js"] });
}

// GET .../map/state, polled every second by the page: what the projector and its camera are and
// what the session (if one is open) has from the Pi. `frames` lists the camera frames in R2 ({kind:
// {seq, at, bytes}}; "warp" is this page's own note that a warp was saved in the session),
// `sequence` the kinds one calibration captures, once the Pi has said, and `pi_camera` the USB
// webcam the Pi maps with in place of `camera`, if one is plugged in.
async function mapState(ctx) {
  auth.requireUser(ctx);
  const id = idParam(ctx.params.device_id, "device_id");
  const device = await requireDevice(ctx, id,
    "d.id, d.last_seen_at, d.map_supported, d.map_warp, d.map_calibration, d.camera_supported, d.camera_source, d.camera_rtsp_url");
  const session = await db.first(ctx.env, `SELECT *, ${OPEN} AS open FROM map_sessions WHERE device_id = ?`, id);
  // the camera the Pi is told to use (pages/devices.js cameraConfig), without reading its secrets
  const source = device.camera_supported === 0 ? "none" : device.camera_source || null;
  const wyze = (source || "wyze") === "wyze" && device.camera_supported !== 0 && await secrets.wyzeConfigured(ctx.env, device.content_owner);
  const camera = source === "rtsp" ? { source, configured: Boolean(device.camera_rtsp_url) } : { source: source || (wyze ? "wyze" : "none"), configured: wyze };
  const seen = ageSeconds(device.last_seen_at);
  return json({
    supported: device.map_supported === null ? null : device.map_supported === 1,
    online: seen !== null && seen <= OFFLINE_AFTER_SECONDS,
    camera,
    active: Boolean(session && session.open),
    now: new Date().toISOString().slice(0, 19).replace("T", " "),
    expires_at: session ? session.expires_at : null,
    pi_seen_at: session ? session.pi_seen_at : null,
    pi_state: session ? session.pi_state : null,
    pi_error: session ? session.pi_error : null,
    pi_camera: session ? session.pi_camera : null,
    output: session && session.output_w && session.output_h ? { w: session.output_w, h: session.output_h } : null,
    frames: session ? parsed(session.frames, {}) : {},
    sequence: session ? parsed(session.sequence, null) : null,
    warp: storedWarp(device.map_warp),
    calibration: parsed(device.map_calibration, null),
    calibrate_seq: session ? session.calibrate_seq : null,
    rev: session ? session.rev : null,
  });
}

// device_map_saved: the warp a Map session left on the projector, one row however many saves it
// made (written when it ends), or a save made with no session open.
const auditSaved = (ctx, device, warp) =>
  audit.log(ctx, "device_map_saved", "device", device.id, { corners: warp.corners, masks: warp.masks.length }, undefined, device.owner_id);

// POST .../map/start (every time the page opens): open the session, or extend an open one; rev goes
// up either way. A session that had lapsed starts again without its old frames listed and with
// calibrate_seq back at 0: the Pi's new session thread runs any calibrate_seq above 0 it finds (a
// Calibrate pressed before the Pi's next sync noticed the session), so an old one would put the
// patterns on the wall unasked. Its warp saves (its tab was closed rather than Done pressed) are
// audited first, as stop would have. Only an opening is audited, not each reload of the page.
async function mapStart(ctx) {
  auth.requireRole(ctx, "editor");
  const id = idParam(ctx.params.device_id, "device_id");
  const device = await mapDevice(ctx, id, "d.id, d.map_supported, d.map_warp");
  if (device.map_supported === 0) fail(409, "Map needs a Pi 4 or newer");
  const was = await db.first(ctx.env, `SELECT ${OPEN} AS open, json_type(frames, '$.warp') IS NOT NULL AS saved FROM map_sessions WHERE device_id = ?`, id);
  const warp = storedWarp(device.map_warp);
  if (was && !was.open && was.saved && warp) await auditSaved(ctx, device, warp);
  await db.run(ctx.env,
    `INSERT INTO map_sessions (device_id, started_by, expires_at) VALUES (?, ?, datetime('now', ?))
     ON CONFLICT(device_id) DO UPDATE SET started_by = excluded.started_by, expires_at = excluded.expires_at,
       rev = rev + 1, frames = CASE WHEN ${OPEN} THEN frames ELSE '{}' END,
       calibrate_seq = CASE WHEN ${OPEN} THEN calibrate_seq ELSE 0 END,
       pi_seen_at = CASE WHEN ${OPEN} THEN pi_seen_at END, pi_state = CASE WHEN ${OPEN} THEN pi_state END,
       pi_error = CASE WHEN ${OPEN} THEN pi_error END, pi_camera = CASE WHEN ${OPEN} THEN pi_camera END`,
    id, ctx.user.id, SESSION);
  if (!(was && was.open)) await audit.log(ctx, "device_map_start", "device", id, null, undefined, device.owner_id);
  return json({ ok: true });
}

// POST .../map/keepalive: another ten minutes; 409 once it has lapsed (the page starts it again).
async function mapKeepalive(ctx) {
  auth.requireRole(ctx, "editor");
  const id = idParam(ctx.params.device_id, "device_id");
  await mapDevice(ctx, id);
  const r = await db.run(ctx.env, `UPDATE map_sessions SET expires_at = datetime('now', ?) WHERE device_id = ? AND ${OPEN}`, SESSION, id);
  if (!r.changes) fail(409, NO_SESSION);
  return json({ ok: true });
}

// POST .../map/stop (Done): the session row and its frames in R2 go; the Pi stops polling at its
// next poll. A warp saved during the session is audited here, once, rather than on every drag.
async function mapStop(ctx) {
  auth.requireRole(ctx, "editor");
  const id = idParam(ctx.params.device_id, "device_id");
  const device = await mapDevice(ctx, id, "d.id, d.device_id, d.map_warp");
  const ended = await db.first(ctx.env, "DELETE FROM map_sessions WHERE device_id = ? RETURNING json_type(frames, '$.warp') IS NOT NULL AS saved", id);
  try { // R2 trouble must not lose the audits below: the session row, their only record, is gone
    await media.deleteMapFrames(ctx.env, device.device_id);
  } catch (e) {
    console.error(`map frames of ${device.device_id} not removed: ${(e && e.message) || e}`);
  }
  if (ended) {
    const warp = storedWarp(device.map_warp);
    if (ended.saved && warp) await auditSaved(ctx, device, warp);
    await audit.log(ctx, "device_map_stop", "device", id, null, undefined, device.owner_id);
  }
  return json({ ok: true });
}

// POST .../map/calibrate: the Pi shows the patterns again (calibrate_seq + 1) and the frames of the
// last calibration are dropped from the list, so the page waits for a whole new set.
async function mapCalibrate(ctx) {
  auth.requireRole(ctx, "editor");
  const id = idParam(ctx.params.device_id, "device_id");
  const device = await mapDevice(ctx, id);
  // one bound path a kind: D1 takes 127 arguments in a SQL function and 100 bound parameters a query
  const paths = media.MAP_FRAME_KINDS.filter((k) => k !== "live").map((k) => `$.${k}`);
  const row = await db.first(ctx.env,
    `UPDATE map_sessions SET calibrate_seq = calibrate_seq + 1, rev = rev + 1, frames = json_remove(frames, ${paths.map(() => "?").join(", ")})
      WHERE device_id = ? AND ${OPEN} RETURNING calibrate_seq`, ...paths, id);
  if (!row) fail(409, NO_SESSION);
  await audit.log(ctx, "device_map_calibrate", "device", id, null, undefined, device.owner_id);
  return json({ ok: true, calibrate_seq: row.calibrate_seq });
}

// POST .../map/warp {warp}: up to five a second while the operator drags, so no audit row each (the
// session's end audits the result: Done, or the next start after it lapsed); a reset to null, or a
// save with no session open (rare: nothing would audit it later), is audited now. The warp is
// written before rev goes up, in one batch, so a Pi's poll never pairs the new rev with the old warp
// (api.js mapPoll).
async function mapWarp(ctx) {
  auth.requireRole(ctx, "editor");
  const id = idParam(ctx.params.device_id, "device_id");
  const body = await jsonObject(ctx.request);
  if (!("warp" in body)) fail(400, "warp is required (null for none)");
  const warp = validateWarp(body.warp);
  const device = await mapDevice(ctx, id, "d.id, d.map_warp");
  const [, session] = await db.batch(ctx.env, [
    ["UPDATE devices SET map_warp = ? WHERE id = ?", warp ? JSON.stringify(warp) : null, id],
    [`UPDATE map_sessions SET rev = rev + 1, frames = json_set(frames, '$.warp', json_object('at', datetime('now'))) WHERE device_id = ? AND ${OPEN}`, id],
  ]);
  if (!warp && device.map_warp) await audit.log(ctx, "device_map_reset", "device", id, null, undefined, device.owner_id);
  else if (warp && !session.meta.changes) await auditSaved(ctx, device, warp);
  return json({ ok: true });
}

// POST .../map/calibration {calibration}: what the page needs to rebuild its mesh (the numbered
// points: a fringe calibration's packed lattice, {step, points}, or the grid's crossings, {pairs};
// not the pictures), opaque here; a JSON object of 64 KB at most.
async function mapCalibration(ctx) {
  auth.requireRole(ctx, "editor");
  const id = idParam(ctx.params.device_id, "device_id");
  const { calibration } = await jsonObject(ctx.request);
  if (!calibration || typeof calibration !== "object" || Array.isArray(calibration)) fail(400, "calibration must be a JSON object");
  const text = JSON.stringify(calibration);
  if (text.length > MAX_CALIBRATION_BYTES) fail(400, "The calibration is too large (64 KB at most)");
  await mapDevice(ctx, id);
  await db.run(ctx.env, "UPDATE devices SET map_calibration = ? WHERE id = ?", text, id);
  return json({ ok: true });
}

// GET .../map/frame/:kind: a camera frame of the session, never cached (each upload replaces it).
async function mapFrame(ctx) {
  auth.requireUser(ctx);
  const id = idParam(ctx.params.device_id, "device_id");
  if (!media.MAP_FRAME_KINDS.includes(ctx.params.kind)) fail(400, "No such frame");
  const device = await requireDevice(ctx, id, "d.device_id");
  try {
    return await media.serveMapFrame(ctx.request, ctx.env, device.device_id, ctx.params.kind);
  } catch (e) {
    if (e instanceof HttpError && e.status === 404) fail(404, "no frame yet");
    throw e;
  }
}

export function register(router) {
  router.get("/devices/:device_id/map", mapPage);
  router.get("/devices/:device_id/map/state", mapState);
  router.get("/devices/:device_id/map/frame/:kind", mapFrame);
  router.post("/devices/:device_id/map/start", mapStart);
  router.post("/devices/:device_id/map/keepalive", mapKeepalive);
  router.post("/devices/:device_id/map/stop", mapStop);
  router.post("/devices/:device_id/map/calibrate", mapCalibrate);
  router.post("/devices/:device_id/map/warp", mapWarp);
  router.post("/devices/:device_id/map/calibration", mapCalibration);
}
