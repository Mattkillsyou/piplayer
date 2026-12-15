// Device API (port of cms/app/routes/api.py): health, sync manifest, screenshot and camera
// snapshot uploads, command results, Map sessions. Auth is `Authorization: Bearer <device token>`; the device_id in the
// path must be the token's own device. A projector gets its content account's content and
// settings only (its owner's, or the site admin's for an ownerless one: accounts.js); the SD
// flasher's operator endpoints answer with the signed-in account's own groups and playlists.
import * as accounts from "./accounts.js";
import * as audit from "./audit.js";
import * as auth from "./auth.js";
import * as cloudflare from "./cloudflare.js";
import * as db from "./db.js";
import { cleanHostname, TOKEN_NAME_PREFIX } from "./device_codes.js";
import * as manifest from "./manifest.js";
import { storedWarp } from "./map.js";
import * as media from "./media.js";
import * as secrets from "./secrets.js";
import { finishHandover, installBaseUrl, MAX_DEVICE_NAME, NOT_FOR_COMPUTER } from "./pages/devices.js";
import { FLASHER_NAME, FLASHER_VERSION, RELEASE } from "./pages/flasher.js";
import { envInt, fail, HttpError, json, jsonObject, nowUtc, randomToken, utf8Len } from "./util.js";
import { cameraConfig } from "./pages/devices.js";

export const MAX_SYNC_ERROR_LEN = 200;
const MAX_PI_MODEL_LEN = 64;
export const MAX_UPDATE_REF_LEN = 100;
export const DEVICE_ID_RE = /^[a-z0-9][a-z0-9-]{0,62}$/; // same rule as the Devices page
// Successful enrollments of NEW device ids are capped fleet-wide (the key is on every card and
// flasher PC; each new device is a row, an audit row and, with the secrets set, a tunnel).
export const MAX_NEW_DEVICES_PER_HOUR = 20;

async function ownDevice(ctx) {
  const device = await auth.deviceFromHeader(ctx);
  if (device.device_id !== ctx.params.device_id) fail(403, "Token does not match device id");
  return device;
}

// The fixed CMS turns FastAPI's 422 for a typed path/query parameter into contract 10's
// 400 {detail: "<loc>: <msg>"} (main.py validation_error); same words here. Pydantic's lax
// int accepts '+5', ' 5 ', '007' and '1.0' (-> 1) but not '1.5', '' or 'abc'.
const LAX_INT = /^[+-]?\d+(\.0+)?$/;

function intParam(where, name, v) {
  if (!LAX_INT.test(v.trim())) {
    fail(400, `${where}.${name}: Input should be a valid integer, unable to parse string as an integer`);
  }
  return parseInt(v, 10);
}

// Optional integer query parameter (`int | None = Query(None)`): absent -> null. The player
// omits it when it has none.
function intQuery(params, name) {
  const v = params.get(name);
  return v === null ? null : intParam("query", name, v);
}

// Integer path parameter (`command_id: int`).
const intPath = (params, name) => intParam("path", name, params[name]);

async function sync(ctx) {
  const device = await ownDevice(ctx);
  // A computer has no camera, projector, mpv or updater. What its token says of them
  // (camera_error, projector_state, projector_error, decode_mode, update_status) is not read:
  // nothing on a computer's card could clear the fault or the alert it would open.
  const computer = device.kind === "computer";
  const q = ctx.url.searchParams;

  // Empty string = last sync fully succeeded; store NULL so the UI can test truthiness.
  // camera_error works the same way for the player's last camera capture.
  const lastError = (q.get("sync_error") || "").trim().slice(0, MAX_SYNC_ERROR_LEN) || null;
  const cameraError = !computer && (q.get("camera_error") || "").trim().slice(0, MAX_SYNC_ERROR_LEN) || null;
  // projector_state (on | off | unknown) is kept when the player does not send one (no
  // projector control); projector_error clears like camera_error.
  const projectorState = !computer && manifest.PROJECTOR_STATES.includes(q.get("projector_state")) ? q.get("projector_state") : null;
  const projectorError = !computer && (q.get("projector_error") || "").trim().slice(0, MAX_SYNC_ERROR_LEN) || null;
  // pi_model / camera_supported / map_supported: kept like player_version when the player omits
  // them (old players) or sends "" / a value other than 0|1; a device can never clear them back to
  // NULL (unknown). A computer's camera_supported and map_supported are not its own to report: the
  // columns keep the 0 it registered with.
  const piModel = (q.get("pi_model") || "").trim().slice(0, MAX_PI_MODEL_LEN) || null;
  const cameraSupported = !computer && ["0", "1"].includes(q.get("camera_supported")) ? Number(q.get("camera_supported")) : null;
  const mapSupported = !computer && ["0", "1"].includes(q.get("map_supported")) ? Number(q.get("map_supported")) : null;
  // What the player reports about itself is capped like its error strings (it lands on every
  // Devices / Dashboard card).
  const currentFilename = (q.get("current_filename") || "").trim().slice(0, MAX_SYNC_ERROR_LEN) || null;
  const playerStatus = (q.get("player_status") || "").trim().slice(0, MAX_SYNC_ERROR_LEN) || null;
  const playerVersion = (q.get("player_version") || "").trim().slice(0, MAX_SYNC_ERROR_LEN) || null;
  // What mpv is doing with the file on screen ("software" = no hardware decoder, which is why a
  // Pi 4 can play a 1080p H.264 clip in slow motion). Kept like player_version when the player
  // omits them: an older player, or one showing a status screen rather than a video.
  const decodeMode = !computer && (q.get("decode_mode") || "").trim().slice(0, MAX_PI_MODEL_LEN) || null;
  // play_rate: 1.0 = real speed, measured on the Pi from time-pos against the clock (mpv's own
  // frame rate counts decoded timestamps, so it reads fine while the picture crawls).
  const reported = Number(q.get("play_rate"));
  const playRate = Number.isFinite(reported) && reported > 0 && reported <= 4 ? reported : null;
  // Frame pacing: the screen's refresh, the file's frame rate and the frames mpv could not place.
  const rate = (name, max) => {
    const v = Number(q.get(name));
    return Number.isFinite(v) && v > 0 && v <= max ? v : null;
  };
  const displayFps = rate("display_fps", 1000);
  const videoFps = rate("video_fps", 1000);
  // Frames dropped per minute: 0 (the player sends "0.0") is the answer worth having, not a missing one.
  const dropRateRaw = q.get("drop_rate");
  const dropRateNum = dropRateRaw === null || dropRateRaw.trim() === "" ? NaN : Number(dropRateRaw);
  const dropsPerMin = Number.isFinite(dropRateNum) && dropRateNum >= 0 && dropRateNum <= 100000 ? dropRateNum : null;
  // play_rate and drop_rate are measured between two syncs while one file plays all along. A player that
  // reports a video (decode_mode) and leaves one out could not measure it this time (a loop shorter than
  // the time between syncs, a file that just changed): the stored figure may be another file's, so it is
  // cleared. Without decode_mode (paused, idle, a status screen, an old player) the last figure is kept.
  const clearRate = decodeMode !== null && q.get("play_rate") === null ? 1 : 0;
  const clearDrops = decodeMode !== null && dropRateRaw === null ? 1 : 0;
  const droppedRaw = q.get("dropped_frames");   // absent is not zero: Number(null) would be
  const droppedNum = droppedRaw === null || droppedRaw.trim() === "" ? NaN : Number(droppedRaw);
  const dropped = Number.isFinite(droppedNum) && droppedNum >= 0 ? Math.floor(droppedNum) : null;
  await db.run(ctx.env,
    `UPDATE devices SET
        last_seen_at = datetime('now'),
        last_ip = ?,
        current_position = ?,
        current_filename = ?,
        player_status = ?,
        player_version = COALESCE(?, player_version),
        last_error = ?,
        camera_error = ?,
        projector_power_state = COALESCE(?, projector_power_state),
        projector_error = ?,
        pi_model = COALESCE(?, pi_model),
        camera_supported = COALESCE(?, camera_supported),
        map_supported = COALESCE(?, map_supported),
        decode_mode = COALESCE(?, decode_mode),
        play_rate = CASE WHEN ? THEN NULL ELSE COALESCE(?, play_rate) END,
        display_fps = COALESCE(?, display_fps),
        video_fps = COALESCE(?, video_fps),
        dropped_frames = COALESCE(?, dropped_frames),
        drop_rate = CASE WHEN ? THEN NULL ELSE COALESCE(?, drop_rate) END
      WHERE id = ?`,
    ctx.ip,
    intQuery(q, "current_position"),
    currentFilename,
    playerStatus,
    playerVersion,
    lastError,
    cameraError,
    projectorState,
    projectorError,
    piModel,
    cameraSupported,
    mapSupported,
    decodeMode,
    clearRate,
    playRate,
    displayFps,
    videoFps,
    dropped,
    clearDrops,
    dropsPerMin,
    device.id);

  if (!computer) await storeUpdateStatus(ctx, device, q.get("update_status"));

  // The projector's own account's settings (zone, intervals, update policy, Default playlist).
  const settings = await db.loadSettings(ctx.env, device.content_owner);
  const body = await manifest.manifest_for_device(ctx.env, device, ctx.url.origin, settings);
  // A board that cannot run the camera bridge (Zero / Pi 1, camera_supported=0) never runs
  // cloudflared either: no point fetching a connector token for it on every sync. A computer
  // gets none whatever it reports and whatever its row holds: decided by kind alone.
  body.tunnel = computer || cameraSupported === 0 ? null : await tunnelBlock(ctx.env, device);
  return new Response(manifest.manifest_json(body), { headers: { "content-type": "application/json" } });
}

// Auto tunnel (G): {token, hostname} for the device's own Cloudflare Tunnel, the token fetched
// from the API on every sync and never stored or rendered anywhere else (this handler only
// answers the device's own bearer). null when the device has no tunnel, the secrets are not
// set or the API is down: absence = feature off, the player keeps the token it already wrote.
// ponytail: one API call per sync per tunnelled device (2/min each; the API allows 1200 per
// 5 min), cache the token in KV past a few dozen devices.
async function tunnelBlock(env, device) {
  if (!device.tunnel_id || !cloudflare.configured(env)) return null;
  try {
    return { token: await cloudflare.tunnelToken(env, device.tunnel_id), hostname: device.tunnel_hostname };
  } catch (e) {
    console.error(`tunnel token for ${device.device_id}: ${e && e.message || e}`);
    return null;
  }
}

// ?update_status=<json> is sent once by the daemon that starts after update-player.sh /
// update-os.sh ran (the script restarts the service last, so the daemon that queued the command
// is gone): {ref, started, finished, ok, message, previous_version}. Stored in the devices
// last_update_* columns for the Devices page and audited as device_update_reported. Anything
// that is not a JSON object is ignored: a malformed status must not break the sync.
async function storeUpdateStatus(ctx, device, raw) {
  if (!raw) return;
  let st;
  try {
    st = JSON.parse(raw);
  } catch {
    return;
  }
  if (!st || typeof st !== "object" || Array.isArray(st)) return;
  const ok = st.ok === true || st.ok === 1 ? 1 : 0;
  const message = String(st.message ?? "").trim().slice(0, MAX_SYNC_ERROR_LEN) || null;
  const ref = String(st.ref ?? "").trim().slice(0, MAX_UPDATE_REF_LEN) || null;
  // finished is the Pi's clock (ISO 8601); fall back to now when it is missing or unparsable
  const finished = Date.parse(String(st.finished ?? ""));
  const at = Number.isFinite(finished) ? nowUtc(new Date(finished)) : null;
  await db.run(ctx.env,
    `UPDATE devices SET last_update_at = COALESCE(?, datetime('now')), last_update_ok = ?,
        last_update_message = ?, last_update_ref = ? WHERE id = ?`, at, ok, message, ref, device.id);
  await audit.log(ctx, "device_update_reported", "device", device.id,
    { device_id: device.device_id, ref: ref ?? undefined, ok: Boolean(ok), message: message ?? undefined }, null, device.owner_id);
}

async function reportCommandResult(ctx) {
  const device = await auth.deviceFromHeader(ctx);
  const commandId = intPath(ctx.params, "command_id"); // after auth, as FastAPI orders it
  const body = await jsonObject(ctx.request);
  const result = (body.result === undefined ? "" : String(body.result)).slice(0, 1000);

  const row = await db.first(ctx.env, "SELECT id, device_id, command FROM device_commands WHERE id = ?", commandId);
  if (!row) fail(404, "command not found");
  if (row.device_id !== device.id) fail(403, "command belongs to another device");
  await db.run(ctx.env,
    "UPDATE device_commands SET completed_at = datetime('now'), result = ? WHERE id = ?", result, commandId);
  await storeLearnedCode(ctx, device, row.command, body);
  return json({ ok: true });
}

// A Broadlink packet is 16 bytes of header + the pulses; the player reports it as base64.
const IR_CODE_RE = /^[A-Za-z0-9+/]{20,4000}={0,2}$/;

// ir-learn:<name>: the player reports the learned packet as base64, as the `result` string
// '{"learned": <name>, "code": <b64>}' (player/player/projector.py), in a `code` field, or as
// a bare base64 `result`; it is stored under that name in the device's projector_ir_codes JSON
// and shown as a learned badge on the Devices page. Anything else (a "timeout" result) leaves
// the stored codes alone. Audited without the packet.
async function storeLearnedCode(ctx, device, command, body) {
  if (!command.startsWith("ir-learn:")) return;
  const name = command.slice("ir-learn:".length);
  if (!manifest.IR_CODE_NAMES.includes(name)) return;
  let nested = null;
  if (typeof body.result === "string" && body.result.trimStart().startsWith("{")) {
    try {
      nested = JSON.parse(body.result).code;
    } catch {
      nested = null;
    }
  }
  const code = [body.code, nested, body.result].find((v) => typeof v === "string" && IR_CODE_RE.test(v.trim()));
  if (!code) return;
  const row = await db.first(ctx.env, "SELECT projector_ir_codes FROM devices WHERE id = ?", device.id);
  const codes = { ...manifest.ir_codes(row && row.projector_ir_codes), [name]: code.trim() };
  await db.run(ctx.env, "UPDATE devices SET projector_ir_codes = ? WHERE id = ?", JSON.stringify(codes), device.id);
  await audit.log(ctx, "device_ir_code_learned", "device", device.id, { device_id: device.device_id, name }, null, device.owner_id);
}

// Multipart JPEG upload shared by /api/screenshots, /api/camera and /api/map, for the `device` the
// caller has authenticated (ownDevice): `what` names the image in the 400 wording, `maxBytes` caps
// the file, `store(deviceId, bytes)` writes it to R2. Returns the bytes.
async function receiveJpeg(ctx, device, what, maxBytes, store) {
  const tooLarge = () => fail(413, `File exceeds ${maxBytes} bytes`);
  // Same wording as web._receive_upload. That one streams the body and rejects as it goes;
  // this port parses the whole body in memory (ctx.form), so the declared length is enforced
  // up front and a body without one (chunked) is refused before anything is read.
  if (!/^multipart\/form-data\s*;.*boundary=/i.test(ctx.request.headers.get("content-type") || "")) {
    fail(400, "expected a multipart/form-data upload");
  }
  const declared = parseInt(ctx.request.headers.get("content-length") || "", 10);
  if (!Number.isFinite(declared)) fail(411, "Content-Length is required");
  if (declared > maxBytes + 64 * 1024) tooLarge();

  let form;
  try {
    form = await ctx.form();
  } catch {
    fail(400, "expected a multipart/form-data upload");
  }
  // The CMS takes the first file part whatever its field name; the spec names it 'file'.
  const file = [...form.values()].find((v) => v instanceof File);
  if (!file) fail(400, "no file in upload (field 'file')");
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (!media.isJpeg(bytes)) fail(400, `${what} must be a JPEG image`);
  if (bytes.length > maxBytes) tooLarge();

  await store(device.device_id, bytes);
  return bytes;
}

async function uploadScreenshot(ctx) {
  const device = await ownDevice(ctx);
  const maxBytes = envInt(ctx.env, "PIPLAYER_MAX_SCREENSHOT_BYTES", 5 * 1024 * 1024);
  const bytes = await receiveJpeg(ctx, device, "screenshot", maxBytes, (id, b) => media.putScreenshot(ctx.env, id, b));
  await db.run(ctx.env, "UPDATE devices SET last_screenshot_at = datetime('now') WHERE id = ?", device.id);
  return json({ ok: true, size_bytes: bytes.length });
}

// Camera snapshot (player/player/camera.py): same protocol as screenshots, stored at
// camera/<device_id>.jpg, stamps last_camera_at and clears camera_error. A computer has no room
// camera: refused once its token is known, before a byte of the body is read.
async function uploadCamera(ctx) {
  const device = await ownDevice(ctx);
  if (device.kind === "computer") fail(403, NOT_FOR_COMPUTER);
  const maxBytes = envInt(ctx.env, "PIPLAYER_MAX_CAMERA_BYTES", 2 * 1024 * 1024);
  const bytes = await receiveJpeg(ctx, device, "camera snapshot", maxBytes, (id, b) => media.putCamera(ctx.env, id, b));
  await db.run(ctx.env, "UPDATE devices SET last_camera_at = datetime('now'), camera_error = NULL WHERE id = ?", device.id);
  return json({ ok: true, size_bytes: bytes.length });
}

// Projection mapping (migration 0022; player/player/mapping.py). While the Map page has a session
// open the Pi polls this every poll_ms, reporting what it is doing: state and error (capped like
// the sync's strings, empty or absent clears them), its output size in pixels (w and h together,
// 1-16384), seq_kinds, the frame kinds one calibration captures in order (stored as the
// session's sequence, so the Map page knows when one is complete; a size or list that does not
// pass keeps the last one) and camera, the USB webcam plugged into the Pi, which it maps with in
// place of the room camera ("USB webcam (<name>)"; empty or absent = none). The answer is what it should do: the warp (the one the manifest sends),
// rev (up on every change it must act on), calibrate_seq (a new one = show the calibration
// patterns and upload a frame of each), calibrated (every frame of that calibrate_seq is in: a new
// session thread, after a Wi-Fi drop or a restart, does not show the patterns again), live
// (upload a live frame every 1.5 s or so, at most one a poll) and poll_ms: 400 while the operator
// drags (a warp saved in the last MAP_FAST_SECONDS), so a corner reaches the wall in about half a
// second, else 3000. Once the session is stopped or has expired (a closed Map tab stops extending
// it) it answers {active: false, warp} and stores nothing. A computer gets the 403 of the frame
// upload. Two statements a poll: the token and one UPDATE.
// ponytail: one D1 row write per poll. Dragging, with the live frames and the page's own polls, a
// session costs about 17,000 requests an hour of Workers Free's 100,000 a day (shared with every
// projector's syncs and screenshots, about 4,300 a day each); left open untouched, about 7,000. A Map tab keeps it
// open only while it is on show and touched in the last 15 minutes (public/map.js). Write only on a
// change if D1's daily write limit shows.
const MAP_POLL_MS = 400;
const MAP_IDLE_POLL_MS = 3000;
const MAP_FAST_SECONDS = 30;
const MAX_OUTPUT_PX = 16384;

// Whether every frame of the session's current calibration is in: each kind of its sequence, at
// this calibrate_seq. A row edited by hand into something else reads as not.
function calibrationDone(session) {
  try {
    const frames = JSON.parse(session.frames);
    const kinds = JSON.parse(session.sequence) || [];
    return kinds.length > 0 && kinds.every((k) => frames[k] && frames[k].seq === session.calibrate_seq);
  } catch {
    return false;
  }
}

async function mapPoll(ctx) {
  const device = await ownDevice(ctx);
  if (device.kind === "computer") fail(403, NOT_FOR_COMPUTER);
  const q = ctx.url.searchParams;
  const text = (name) => (q.get(name) || "").trim().slice(0, MAX_SYNC_ERROR_LEN) || null;
  const px = (name) => {
    const v = Number(q.get(name));
    return Number.isInteger(v) && v >= 1 && v <= MAX_OUTPUT_PX ? v : null;
  };
  const w = px("w");
  const h = px("h");
  const kinds = (q.get("seq_kinds") || "").split(",");
  const sequence = kinds.every((k, i) => k !== "live" && media.MAP_FRAME_KINDS.includes(k) && kinds.indexOf(k) === i)
    ? JSON.stringify(kinds) : null;
  // The warp is read in the same statement as rev: one read earlier (the token's row) could pair
  // the rev of a save with the warp that save replaced, and a Pi that waits for the next rev would
  // keep showing the old one.
  const session = await db.first(ctx.env,
    `UPDATE map_sessions SET pi_seen_at = datetime('now'), pi_state = ?, pi_error = ?, pi_camera = ?,
        output_w = COALESCE(?, output_w), output_h = COALESCE(?, output_h), sequence = COALESCE(?, sequence)
      WHERE device_id = ? AND expires_at > datetime('now')
      RETURNING rev, calibrate_seq, live, frames, sequence, (SELECT map_warp FROM devices WHERE id = ?) AS map_warp,
        COALESCE(CASE WHEN json_valid(frames) THEN json_extract(frames, '$.warp.at') > datetime('now', ?) END, 0) AS dragging`,
    text("state"), text("error"), text("camera"), w && h ? w : null, w && h ? h : null, sequence, device.id, device.id,
    `-${MAP_FAST_SECONDS} seconds`);
  if (!session) return json({ active: false, warp: storedWarp(device.map_warp) });
  return json({
    active: true, rev: session.rev, warp: storedWarp(session.map_warp), calibrate_seq: session.calibrate_seq,
    calibrated: calibrationDone(session), live: Boolean(session.live), poll_ms: session.dragging ? MAP_POLL_MS : MAP_IDLE_POLL_MS,
  });
}

// A camera frame for the Map page: kind live, or one of the calibration patterns
// (media.MAP_FRAME_KINDS) with seq = the calibrate_seq it answers. Stored at
// map/<device_id>/<kind>.jpg, then listed in the session's frames as {seq, at, bytes}, so an entry
// the page sees never names an older picture than R2 holds. 409 when no session is open (the
// operator pressed Done, or it expired).
async function uploadMapFrame(ctx) {
  const device = await ownDevice(ctx);
  if (device.kind === "computer") fail(403, NOT_FOR_COMPUTER);
  const maxBytes = envInt(ctx.env, "PIPLAYER_MAX_CAMERA_BYTES", 2 * 1024 * 1024);
  await receiveJpeg(ctx, device, "map frame", maxBytes, async (deviceId, bytes) => {
    const kind = ctx.url.searchParams.get("kind");
    const seq = ctx.url.searchParams.get("seq") || "";
    if (!media.MAP_FRAME_KINDS.includes(kind)) fail(400, "kind must be live, grid, white, black, gx0-gx7, gy0-gy7, hx, hy, px0-px7 or py0-py7");
    if (!/^\d{1,15}$/.test(seq)) fail(400, "seq must be a whole number, 0 or more");
    const open = await db.first(ctx.env, "SELECT 1 AS one FROM map_sessions WHERE device_id = ? AND expires_at > datetime('now')", device.id);
    if (!open) fail(409, "No Map session is open for this projector");
    await media.putMapFrame(ctx.env, deviceId, kind, bytes);
    await db.run(ctx.env,
      "UPDATE map_sessions SET frames = json_set(frames, ?, json_object('seq', ?, 'at', datetime('now'), 'bytes', ?)) WHERE device_id = ?",
      `$.${kind}`, Number(seq), bytes.length, device.id);
  });
  return json({ ok: true });
}

// The account's Settings enroll_group_id / enroll_playlist_id resolved against its own live rows:
// a deleted group or playlist (or one that is not the account's) counts as "none" (the settings
// row is not cleared on delete).
async function enrollDefaults(env, ownerId) {
  const settings = await db.loadSettings(env, ownerId);
  const live = async (table, id) => ((await accounts.ownRow(env, table, id, ownerId)) ? id : null);
  return { group_id: await live("device_groups", settings.enroll_group_id), playlist_id: await live("playlists", settings.enroll_playlist_id) };
}

const OTHER_ACCOUNT = "A projector with that ID belongs to another account; pick another name";
// Whether an existing devices row is out of reach for `owner` (a user, or null for the enrollment
// key): an id with an owner belongs to that account alone, the key and admins included; an
// ownerless one is the key's or an admin's to take, never an editor's. registerDevice and its
// read-only pre-check (operatorDevice) answer OTHER_ACCOUNT on the same condition.
const notCallers = (row, owner) => (row.owner_id !== null ? row.owner_id !== (owner ? owner.id : null) : Boolean(owner) && owner.role !== "admin");

// The device_id / name rules shared by POST /api/enroll and POST /api/operator/devices.
function deviceFields(body) {
  const deviceId = typeof body.device_id === "string" ? body.device_id.trim().toLowerCase() : "";
  if (!DEVICE_ID_RE.test(deviceId)) fail(400, "device_id must be lowercase alphanumeric + hyphens, 1-63 chars");
  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (!name || [...name].length > MAX_DEVICE_NAME) fail(400, `name must be 1-${MAX_DEVICE_NAME} chars`);
  return { deviceId, name };
}

// Create the row for a NEW device id, or issue a fresh token for a known one: the re-flashed
// card works, the old card and anything that learned the old token stop. The console's view of
// that device is kept (group/playlist untouched; only a FIRST registration applies the Settings
// defaults of the account it lands in, and the audit row says which; a rename is audited as
// renamed_from). New device ids are capped per hour fleet-wide; the token is never logged or
// audited. With the Cloudflare secrets set, a device without a tunnel gets one here
// (cloudflare.tryProvisionDevice: a failure is audited, never fatal). `owner` is null for the
// enrollment key (a new row has no owner, so it plays the site admin's content) or the operator
// token's user, who becomes the owner of a new row. A known id is re-registered only by its own
// account: an id with an owner answers 409 to anyone else, the enrollment key and admins
// included, because a new token would lock the real Pi out and hand its account's manifest,
// media, tunnel token and Wyze login to the caller. An ownerless id may be taken by the
// enrollment key (it stays ownerless) or by an admin's token (it becomes theirs), not by an
// editor's. A device id is one site-wide name (the sync URL, the tunnel hostname), so the 409
// names nothing but the id that was sent. `actions` names the create / re-register audit rows.
// Returns {id, token, created}.
//
// `kind` (migration 0021) is written here and nowhere else, and never comes from a request. A
// 'computer' (POST /play/register, pages/play.js) is only ever created: with camera_supported 0,
// map_supported 0 (migration 0022) and no tunnel, and when the id exists, in any account, nothing
// is written and the answer is null, so that a computer named like a Pi can never take the Pi's
// token. Every other caller
// registers a Pi: a known id of the caller's own that was a computer becomes a Pi again here
// (the SD flasher wrote a card for it), its camera flag unknown until the Pi reports one, and
// the computer's token stops with everything else that held the old one.
export async function registerDevice(ctx, { deviceId, name, piModel = null, owner = null, kind = "pi" }, [createdAction, againAction]) {
  const computer = kind === "computer";
  const existing = () => db.first(ctx.env, "SELECT id, name, tunnel_id, owner_id FROM devices WHERE device_id = ?", deviceId);
  let row = await existing();
  if (!row) {
    const { n } = await db.first(ctx.env, "SELECT COUNT(*) AS n FROM devices WHERE created_at > datetime('now', '-1 hour')");
    if (n >= MAX_NEW_DEVICES_PER_HOUR) {
      await audit.log(ctx, "device_enroll_capped", "device", null, { device_id: deviceId, name }, owner);
      throw new HttpError(429, "Too many new projectors enrolled in the last hour; try again later", { "Retry-After": "3600" });
    }
    const token = randomToken(32);
    const { group_id, playlist_id } = await enrollDefaults(ctx.env, owner ? owner.id : await accounts.siteAdminId(ctx.env));
    try {
      const id = (await db.run(ctx.env,
        "INSERT INTO devices (device_id, name, token, group_id, playlist_id, owner_id, pi_model, kind, camera_supported, map_supported) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        deviceId, name, token, group_id, playlist_id, owner ? owner.id : null, piModel, kind, computer ? 0 : null, computer ? 0 : null)).last_row_id;
      await audit.log(ctx, createdAction, "device", id,
        { device_id: deviceId, name, owner: owner ? owner.username : undefined, group_id: group_id ?? undefined, playlist_id: playlist_id ?? undefined }, owner);
      if (!computer && cloudflare.configured(ctx.env)) await cloudflare.tryProvisionDevice(ctx, { id, device_id: deviceId, owner_id: owner ? owner.id : null });
      return { id, token, created: true };
    } catch (e) {
      if (!db.isConstraintError(e)) throw e;
      row = await existing(); // lost a race with a concurrent enroll of the same id
      if (!row) throw e;
    }
  }
  if (computer) return null; // the id is taken: nothing of that row is touched
  if (notCallers(row, owner)) fail(409, OTHER_ACCOUNT);
  // An ownerless projector registered by an account becomes theirs; what it pointed at (the site
  // admin's) goes unless it is theirs too (accounts.reassignDevice).
  let ownerId = row.owner_id;
  if (owner && row.owner_id === null) {
    await finishHandover(ctx, await accounts.reassignDevice(ctx, row.id, owner.id));
    ownerId = owner.id;
  }
  const token = randomToken(32);
  await db.run(ctx.env,
    `UPDATE devices SET token = ?, name = ?, pi_model = COALESCE(?, pi_model), kind = 'pi',
        camera_supported = CASE WHEN kind = 'computer' THEN NULL ELSE camera_supported END,
        map_supported = CASE WHEN kind = 'computer' THEN NULL ELSE map_supported END
      WHERE id = ?`,
    token, name, piModel, row.id);
  // The Wyze camera name can derive from the device name (wyze_camera_pattern), so a rename
  // must make the Pi refetch its camera config.
  if (row.name !== name) await db.bumpCameraConfigVersion(ctx.env, ownerId ?? await accounts.siteAdminId(ctx.env));
  await audit.log(ctx, againAction, "device", row.id,
    { device_id: deviceId, name, renamed_from: row.name !== name ? row.name : undefined }, owner, ownerId);
  if (!row.tunnel_id && cloudflare.configured(ctx.env)) await cloudflare.tryProvisionDevice(ctx, { id: row.id, device_id: deviceId, owner_id: ownerId });
  return { id: row.id, token, created: false };
}

// Zero-touch enrollment (legacy: cards written by flashers before v0.7.0): a freshly flashed
// Pi trades the site's enrollment key for its device token. The key alone must never hand out a
// live token, so a known ownerless device_id gets a NEW one, and an id with an owner a 409
// (registerDevice). Wrong keys are throttled per ip like login. The row it creates has no owner
// (only admins see it until one is set).
async function enroll(ctx) {
  const wait = await auth.loginLockedFor(ctx.env, ctx.ip, auth.ENROLL_KEY, auth.ENROLL_MAX_FAILURES, auth.ENROLL_LOCK_SECONDS);
  if (wait) throw new HttpError(429, `Too many failed attempts; try again in ${wait} s`, { "Retry-After": String(wait) });
  const body = await jsonObject(ctx.request);
  const expected = await db.enrollmentKey(ctx.env);
  if (typeof body.key !== "string" || !auth.timingSafeEqual(body.key, expected)) {
    await auth.recordLoginFailure(ctx.env, ctx.ip, auth.ENROLL_KEY);
    fail(401, "invalid enrollment key");
  }
  const fields = deviceFields(body);
  const { token } = await registerDevice(ctx, fields, ["device_enrolled", "device_reenrolled"]);
  return json({ device_id: fields.deviceId, token, cms_url: ctx.url.origin });
}

export const VIEW_ONLY = "This account can only view; ask an admin to make it an editor";

// Sign-in for the SD flasher (v0.7.0+): the username and password typed into the app, no
// browser. Same throttle, audit and no-enumeration rules as POST /login (pages/login.js); a
// good password mints an api_tokens row "SD Flasher on <hostname>" for editors and admins
// (viewers get 403 and no token: every projector the flasher registers belongs to this account).
async function operatorLogin(ctx) {
  const body = await jsonObject(ctx.request);
  const username = typeof body.username === "string" ? body.username.trim() : "";
  const password = typeof body.password === "string" ? body.password : "";
  if (username.length > auth.MAX_USERNAME_CHARS) fail(400, `Username must be at most ${auth.MAX_USERNAME_CHARS} characters`);
  if (auth.RESERVED_USERNAMES.has(username.toLowerCase())) fail(401, "Invalid username or password");
  const wait = await auth.loginLockedFor(ctx.env, ctx.ip, username);
  if (wait) throw new HttpError(429, `Too many failed attempts; try again in ${wait} s`, { "Retry-After": String(wait) });
  if (utf8Len(password) > auth.MAX_PASSWORD_BYTES) fail(400, auth.PASSWORD_TOO_LONG_MSG);
  const row = await db.first(ctx.env, "SELECT id, username, password_hash, role FROM users WHERE username = ?", username);
  if (!row) await auth.burnPasswordCheck(password);
  if (!row || !(await auth.verifyPassword(password, row.password_hash))) {
    // About the account that was tried (its owner sees it on /audit), never what was typed.
    await audit.log(ctx, "login_failed", "user", row ? row.id : null, { username: row ? row.username : "(no such user)", source: "flasher" }, null, row ? row.id : null);
    await auth.recordLoginFailure(ctx.env, ctx.ip, username);
    fail(401, "Invalid username or password");
  }
  await auth.clearLoginFailures(ctx.env, ctx.ip, username);
  if (row.role === "viewer") fail(403, VIEW_ONLY);
  const hostname = cleanHostname(body.hostname);
  ctx.user = { id: row.id, username: row.username, role: row.role }; // the api_token_created row is this user's
  const { token } = await auth.issueApiToken(ctx, row.id, TOKEN_NAME_PREFIX + hostname, { source: "flasher", hostname });
  return json({ token, username: row.username, role: row.role });
}

// `Authorization: Bearer p5k_...` of an editor or admin for the flasher endpoints below (a
// viewer's token: 403, same words as the sign-in), stamped and audited as api_token_used at
// most once per hour per token.
async function flasherOperator(ctx) {
  const op = await auth.operatorFromHeader(ctx);
  if (auth.roleRank(op.role) < auth.roleRank("editor")) fail(403, VIEW_ONLY);
  if (await auth.touchApiToken(ctx.env, op.token_id)) {
    await audit.log(ctx, "api_token_used", "api_token", op.token_id, { name: op.token_name }, { id: op.id, username: op.username });
  }
  return op;
}

// The signed-in account's own groups, playlists, zone and Wyze state for the flasher: the same
// fields operatorMe and operatorEnrollment answer with.
async function accountSummary(env, userId) {
  const settings = await db.loadSettings(env, userId);
  return {
    timezone: settings.timezone,
    wyze_configured: await secrets.wyzeConfigured(env, userId),
    groups: await db.all(env, "SELECT id, name FROM device_groups WHERE owner_id = ? ORDER BY name", userId),
    playlists: await db.all(env, "SELECT id, name FROM playlists WHERE owner_id = ? ORDER BY name", userId),
  };
}

// Who the flasher is signed in as, plus what it needs to sanity-check the console (the same
// fields as operatorEnrollment minus the enrollment key: cards carry their device token now).
async function operatorMe(ctx) {
  const op = await flasherOperator(ctx);
  const own = await accountSummary(ctx.env, op.id);
  return json({
    username: op.username,
    role: op.role,
    console_url: installBaseUrl(ctx.env, ctx.url).base,
    timezone: own.timezone,
    wyze_configured: own.wyze_configured,
    groups: own.groups,
    playlists: own.playlists,
  });
}

// The flasher registers the projector it is about to flash, as the signed-in account, and
// writes the device token it gets onto the card (no enrollment key on cards any more).
// {device_id, name, pi_model?} -> 201 {device_id, token, cms_url, owner, created: true} for a
// new id (owner_id = this user), 200 {..., created: false} with a NEW token for the user's own
// id (or any id for an admin; an ownerless one becomes theirs), 409 for another account's id.
async function operatorDevices(ctx) {
  const op = await flasherOperator(ctx);
  const body = await jsonObject(ctx.request);
  const fields = deviceFields(body);
  const piModel = typeof body.pi_model === "string" ? body.pi_model.trim().slice(0, MAX_PI_MODEL_LEN) || null : null;
  const { token, created } = await registerDevice(ctx, { ...fields, piModel, owner: op }, ["device_registered", "device_reregistered"]);
  return json({ device_id: fields.deviceId, token, cms_url: ctx.url.origin, owner: op.username, created }, created ? 201 : 200);
}

// Before FLASH replaces a card, the flasher asks whether the id is already a projector here:
// 200 {device_id, name, last_seen_at} for an id the POST would accept (the user's own; an
// ownerless one for an admin), 404 for a free one, 409 (POST's words) for another account's.
// Read-only.
async function operatorDevice(ctx) {
  const op = await flasherOperator(ctx);
  const row = await db.first(ctx.env, "SELECT device_id, name, last_seen_at, owner_id FROM devices WHERE device_id = ?",
    ctx.params.device_id.trim().toLowerCase());
  if (!row) fail(404, "No projector with that ID");
  if (notCallers(row, op)) fail(409, OTHER_ACCOUNT);
  return json({ device_id: row.device_id, name: row.name, last_seen_at: row.last_seen_at });
}

// Legacy operator endpoint (flashers before v0.7.0): `Authorization: Bearer p5k_...` (Settings
// page "My API tokens", admin user: the key it returns can enroll any device id) -> the live
// enrollment key plus what the operator needs to sanity-check the console. Audited as
// api_token_used at most once per hour per token.
// wyze_configured is true once the Settings page holds a Wyze email + password (the
// provision script then passes --with-wyze).
async function operatorEnrollment(ctx) {
  const op = await auth.operatorFromHeader(ctx);
  if (op.role !== "admin") fail(401, "API token's user is not an admin");
  if (await auth.touchApiToken(ctx.env, op.token_id)) {
    await audit.log(ctx, "api_token_used", "api_token", op.token_id, { name: op.token_name }, { id: op.id, username: op.username });
  }
  const own = await accountSummary(ctx.env, op.id);
  return json({
    console_url: installBaseUrl(ctx.env, ctx.url).base,
    enrollment_key: await db.enrollmentKey(ctx.env),
    groups: own.groups,
    playlists: own.playlists,
    timezone: own.timezone,
    wyze_configured: own.wyze_configured,
  });
}

// Camera zero-config (device bearer): what the player's camera capture and the wyze-bridge
// need, resolved from the device's override (Devices page) over its account's default
// (Settings): {source: "none"} | {source: "rtsp", rtsp_url} | {source: "wyze", wyze: {email,
// password, api_id, api_key, camera}}, plus the camera_config_version it corresponds to. The Wyze
// credentials are the projector's own account's (its owner's, the site admin's for an ownerless
// one) and travel only here, only to the device's own token. Audited as camera_config_fetched at
// most once a day per device (the player fetches on every start).
async function getCameraConfig(ctx) {
  const device = await ownDevice(ctx);
  const row = await db.first(ctx.env, "SELECT camera_source, camera_rtsp_url, camera_wyze_name, camera_supported FROM devices WHERE id = ?", device.id);
  const settings = await db.loadSettings(ctx.env, device.content_owner);
  const body = await cameraConfig(ctx.env, { ...device, ...row }, settings);
  const r = await db.run(ctx.env,
    `UPDATE devices SET camera_config_audited_at = datetime('now')
      WHERE id = ? AND (camera_config_audited_at IS NULL OR camera_config_audited_at <= datetime('now', '-1 day'))`, device.id);
  if (r.changes > 0) await audit.log(ctx, "camera_config_fetched", "device", device.id, { device_id: device.device_id, source: body.source }, null, device.owner_id);
  return json(body);
}

// What the flasher polls weekly to decide whether to update itself: the keys here are a
// contract with every installed flasher, so add to them but do not rename or drop one.
function flasherLatest() {
  return json({
    version: FLASHER_VERSION,
    name: FLASHER_NAME,
    windows: `${RELEASE}/Projection5000-SD-Flasher-Setup.exe`,
    mac_arm64: `${RELEASE}/Projection5000-SD-Flasher-mac-arm64.dmg`,
    mac_intel: `${RELEASE}/Projection5000-SD-Flasher-mac-intel.dmg`,
    notes: `https://github.com/Mattkillsyou/piplayer/releases/tag/v${FLASHER_VERSION}`,
  }, 200, { "cache-control": "public, max-age=3600" });
}

export function register(router) {
  router.get("/api/health", () => json({ ok: true }));
  router.get("/api/flasher/latest", flasherLatest);
  router.post("/api/enroll", enroll);
  router.post("/api/operator/login", operatorLogin);
  router.get("/api/operator/me", operatorMe);
  router.post("/api/operator/devices", operatorDevices);
  router.get("/api/operator/devices/:device_id", operatorDevice);
  router.get("/api/operator/enrollment", operatorEnrollment);
  router.get("/api/sync/:device_id", sync);
  router.get("/api/camera-config/:device_id", getCameraConfig);
  router.post("/api/screenshots/:device_id", uploadScreenshot);
  router.post("/api/camera/:device_id", uploadCamera);
  router.get("/api/map/:device_id", mapPoll);
  router.post("/api/map/:device_id/frame", uploadMapFrame);
  router.post("/api/commands/:command_id/result", reportCommandResult);
}
