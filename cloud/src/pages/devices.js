// Port of web.devices_* + devices.html: register / assign / group / regen-token / delete /
// command / screenshot / camera snapshot + live URL, plus decorateDevices() which the
// dashboard shares. A user sees the projectors they own; an admin sees every projector and may
// hand one to another account (Owner select), and keeps the per-device controls on all of them.
// What a projector plays (its playlist, group and schedule) and its device token are its content
// account's alone (accounts.js: the owner, or the site admin for an ownerless one): another
// admin sees them read-only.
import * as accounts from "../accounts.js";
import * as audit from "../audit.js";
import * as auth from "../auth.js";
import * as cloudflare from "../cloudflare.js";
import * as db from "../db.js";
import * as manifest from "../manifest.js";
import * as media from "../media.js";
import * as secrets from "../secrets.js";
import {
  ageSeconds, ageText, esc, fail, HttpError, idParam, intField, localTime, randomToken, redirect, str, wallClock,
} from "../util.js";
import { csrfInput, emptyState, layout } from "./layout.js";

export const COMMANDS = ["reboot", "force-sync", "restart-mpv", "update-player", "update-os", "update-all", "projector-on", "projector-off"];
// Plus ir-learn:<name> for each manifest.IR_CODE_NAMES entry (the "Learn ..." buttons).
export const isCommand = (c) => COMMANDS.includes(c) || (c.startsWith("ir-learn:") && manifest.IR_CODE_NAMES.includes(c.slice("ir-learn:".length)));
export const MAX_BROADLINK_HOST = 253;
// A hostname or IPv4/IPv6 literal for the RM4 (no scheme, no port, no spaces).
export const BROADLINK_HOST_RE = /^[A-Za-z0-9._:-]{1,253}$/;
// The fleet "Update all players" button queues one of these for every device (POST /devices/update-all).
export const FLEET_COMMANDS = ["update-player", "update-os", "update-all"];
const DEVICE_ID_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
// Register / rename share the cap /api/enroll enforces (api.js imports it).
export const MAX_DEVICE_NAME = 120;
// What a computer (devices.kind, migration 0021) is refused: 400 on this page for everything its
// card leaves out, 403 for a camera snapshot on the device API (api.js).
export const NOT_FOR_COMPUTER = "Not available for a computer";
// A player that has not synced for this long is shown as offline (it polls every 30 s and
// backs off to at most 300 s when the CMS is unreachable, in which case it cannot reach us anyway).
export const OFFLINE_AFTER_SECONDS = 180;
const LAMP_STATES = ["playing", "paused", "idle", "mpv-down"];
// The pill text: the states are CSS classes, and "mpv-down" is a program name to the owner.
const lampText = (s) => (s === "mpv-down" ? "player down" : s);
// What mpv last reported about the video on screen (migration 0012; "" for a player too old to
// send it). "software" is the one worth showing: a projector decoding 1080p H.264 on the CPU
// falls behind and plays the file in slow motion.
const decodeBadge = (d) => {
  if (!d.decode_mode) return "";
  // Under 0.9 of real speed is the thing the owner sees: say it in those words, next to why. The
  // player reports it only while playing, so a paused or offline one shows its last measure.
  const slow = d.play_rate && d.play_rate < 0.9 ? ` · ${d.lamp === "playing" ? "playing" : "last played"} at ${d.play_rate.toFixed(2)}x speed` : "";
  // Right speed, uneven picture: a film whose frame rate does not divide into the screen's refresh
  // shows some frames longer than others, which looks like slow motion without being it.
  const round1 = (n) => String(Math.round(n * 10) / 10);
  const pacing = d.display_fps && d.video_fps
    ? ` · ${round1(d.video_fps)} fps · ${round1(d.display_fps)} Hz${d.drop_rate !== null && d.drop_rate !== undefined
      ? ` · ${Math.round(d.drop_rate)} dropped/min` : (d.dropped_frames ? ` · ${d.dropped_frames} dropped` : "")}`
    : "";
  // Its own line under the version (decode-badge), wrapping inside the column: on one nowrap line it ran
  // under the Update buttons.
  return d.decode_mode === "software"
    ? `<span class="badge badge-stale decode-badge" title="No hardware decoder in use: this projector decodes video on the CPU, which can play it slowly">software decoding${esc(slow)}${esc(pacing)}</span>`
    : `<span class="badge badge-muted decode-badge" title="Hardware decoding (${esc(d.decode_mode)})">hardware decoding${esc(slow)}${esc(pacing)}</span>`;
};
// A failed remote update (last_update_ok = 0, api.storeUpdateStatus) is a fault until the next report.
// A projector whose alerts are paused (a spare, off on purpose) is never one.
export const isFault = (d) => !d.alerts_paused && (d.lamp === "mpv-down" || d.lamp === "offline" || d.last_update_ok === 0);

// Fill in the served playlist (schedule/device/group/account Default), screenshot age + stale
// flag and last-seen age for a list of device rows (web._decorate_device), with the fleet's
// schedules, group defaults and playlist names fetched in three statements rather than a few per
// device (D1 statements count against the per-invocation subrequest budget). Each row carries
// `content_owner` (accounts.contentOwnerSql) and is judged as its manifest is: only its content
// account's rules, playlist and group count, in that account's zone (`settingsFor`: Map of
// account id -> settings, db.loadSettingsFor), falling back to that account's Default playlist.
export async function decorateDevices(env, rows, settingsFor, now = new Date()) {
  if (!rows.length) return rows;
  // One account (anyone but an admin): only its rows. Several (an admin sees every projector): the
  // whole table in one unbound statement each, bucketed in JS (an IN (...) list would hit D1's
  // bound-parameter limit on a large fleet).
  const owners = [...new Set(rows.map((d) => d.content_owner))];
  const one = owners.length === 1 && owners[0] !== null;
  const scope = (col) => (one ? `WHERE ${col} = ?` : "");
  const scopeArgs = one ? [owners[0]] : [];
  const byDevice = new Map(rows.map((d) => [d.id, []]));
  for (const s of await db.all(env,
    `SELECT s.id, s.device_id, s.playlist_id, s.name, s.priority, s.start_time, s.end_time,
            s.days_of_week, s.start_date, s.end_date, p.owner_id AS playlist_owner
       FROM device_schedules s JOIN playlists p ON p.id = s.playlist_id ${scope("p.owner_id")}`, ...scopeArgs)) {
    const bucket = byDevice.get(s.device_id);
    if (bucket) bucket.push(s);
  }
  const groups = new Map((await db.all(env,
    `SELECT g.id, g.owner_id, g.playlist_id, p.owner_id AS playlist_owner
       FROM device_groups g LEFT JOIN playlists p ON p.id = g.playlist_id ${scope("g.owner_id")}`, ...scopeArgs)).map((g) => [g.id, g]));
  const pl = new Map((await db.all(env,
    `SELECT p.id, p.name, p.owner_id, (SELECT COUNT(*) FROM playlist_items pi WHERE pi.playlist_id = p.id) AS item_count
       FROM playlists p ${scope("p.owner_id")}`, ...scopeArgs)).map((p) => [p.id, p]));
  for (const dd of rows) {
    const owner = dd.content_owner;
    const settings = settingsFor.get(owner) || db.defaultSettings(env);
    const wall = wallClock(settings.timezone, now);
    // What the manifest would use: only the content account's rules, playlist and group.
    const rules = (byDevice.get(dd.id) || []).filter((s) => s.playlist_owner === owner);
    const g = groups.get(dd.group_id);
    const groupPlaylist = g && g.owner_id === owner && g.playlist_owner === owner ? g.playlist_id : null;
    const own = { ...dd, playlist_id: pl.get(dd.playlist_id)?.owner_id === owner ? dd.playlist_id : null };
    const [pid, source] = manifest.pick_playlist(own, rules, groupPlaylist, wall, settings.default_playlist_id);
    dd.projector_want = manifest.projector_want(own, rules, groupPlaylist, wall, settings);
    dd.active_playlist_id = pid;
    dd.active_playlist_name = null;
    dd.active_source = null;
    dd.active_playlist_empty = false; // true when the served playlist has no items (the row shows where to add some)
    if (pid) {
      dd.active_playlist_name = pl.get(pid)?.name ?? null;
      dd.active_playlist_empty = pl.get(pid)?.item_count === 0;
      if (source.startsWith("schedule:")) dd.active_source = "schedule: " + source.slice("schedule:".length);
      else if (source === "group-default") dd.active_source = `group: ${dd.group_name || ""}`;
      else if (source === "site-default") dd.active_source = "default playlist";
      else dd.active_source = "device default";
    }
    const shotAge = ageSeconds(dd.last_screenshot_at, now);
    dd.screenshot_age = shotAge === null ? null : ageText(shotAge);
    dd.screenshot_stale = shotAge !== null && shotAge > 3 * settings.screenshot_interval;
    const camAge = ageSeconds(dd.last_camera_at, now);
    dd.camera_age = camAge === null ? null : ageText(camAge);
    dd.camera_stale = camAge !== null && camAge > 3 * settings.camera_interval;
    const seen = ageSeconds(dd.last_seen_at, now);
    dd.seen_age = seen === null ? null : ageText(seen);
    dd.offline = seen === null || seen > OFFLINE_AFTER_SECONDS;
    // what the status lamp shows: offline beats whatever the player last reported;
    // the value becomes a CSS class, so anything unknown from the device reads as idle
    const reported = dd.player_status || "idle";
    dd.lamp = dd.offline ? "offline" : (LAMP_STATES.includes(reported) ? reported : "idle");
  }
  return rows;
}

// 404 when an optional foreign-key target is not one of account `ownerId`'s rows (null is
// allowed) (web._require_row): another account's playlist or group answers exactly like a missing
// one. `table` is a trusted literal.
export async function requireRow(env, table, rowId, ownerId, label) {
  if (rowId === null || rowId === undefined) return;
  if (!(await accounts.ownRow(env, table, rowId, ownerId))) fail(404, `${label} not found`);
}

// Ownership (migration 0009): editors and viewers see and act on the projectors they own
// (devices.owner_id = their user id, set when the SD flasher registers the card), admins on
// every projector. The WHERE fragment for a query over `devices d`; every page list, count and
// per-device route goes through this or requireDevice(), so the rule lives here only.
export function ownedClause(user) {
  return user.role === "admin" ? { sql: "1", params: [] } : { sql: "d.owner_id = ?", params: [user.id] };
}

// The projectors whose content account is the user's (accounts.contentOwnerSql): their own, plus
// for the site admin the ownerless ones, which play the site admin's content. The Dashboard wall
// and the Alerts page show these; only the Devices page shows an admin every projector.
export function contentClause(user) {
  return { sql: `${accounts.contentOwnerSql("d")} = ?`, params: [user.id] };
}

// The devices row (the `cols` asked for, plus owner_id, kind and content_owner) when the signed-in
// user may see it, else the same 404 as an unknown id, so another account's projector does not
// even show as existing.
export async function requireDevice(ctx, deviceId, cols = "d.id") {
  const own = ownedClause(ctx.user);
  const row = await db.first(ctx.env,
    `SELECT ${cols}, d.owner_id, d.kind, ${accounts.contentOwnerSql("d")} AS content_owner FROM devices d WHERE d.id = ? AND ${own.sql}`,
    deviceId, ...own.params);
  if (!row) fail(404, "Device not found");
  return row;
}

// What only a Pi can do (reboot, updates, projector, camera, tunnel, a new token for an install
// command) is refused for a computer's row here as well as left off its card. A handler asks
// this first of the row requireDevice gave it, before the content-owner rule and before any
// validation that reads the row: decided by kind alone.
function requirePi(row) {
  if (row.kind === "computer") fail(400, NOT_FOR_COMPUTER);
}
// The two commands a computer runs (public/play.js): a re-sync, and a reload of the player page.
const COMPUTER_COMMANDS = ["force-sync", "restart-mpv"];

// What a projector plays and its device token are its content account's business only: an admin
// who sees another account's projector gets this 403 (a non-admin never sees one: requireDevice
// already answered 404).
export const OTHER_ACCOUNT_DEVICE = "This projector belongs to another account: only that account can change what it plays or see its token. Hand it over with the Owner select first if it should be yours.";
export function requireContentOwner(ctx, row) {
  if (row.content_owner !== ctx.user.id) fail(403, OTHER_ACCOUNT_DEVICE);
}

const screenshotHref = (d) => `/devices/${d.id}/screenshot?t=${esc(encodeURIComponent(d.last_screenshot_at))}`;

// What the player last reported playing, by its Library name (it reports the stored
// '<sha16>_u<id>_<name>'; a file with no Library row, from a USB stick or the dev seed, as
// reported). An offline projector's report is its last one, not what is on the wall now. HTML;
// `href` links the name.
const nowText = (d, href = "") => {
  const name = esc(d.current_name || d.current_filename);
  return `${d.offline ? "last: " : ""}#${(d.current_position || 0) + 1} ${href ? `<a href="${href}">${name}</a>` : name}`;
};

// The `.device-screen` block shared by the Devices rows and the dashboard wall: thumb (or
// NO SIGNAL), age chip + live/stale chip; `link` wraps the thumb in a new-tab link, `now`
// adds the now-playing overlay, `tz` puts the local capture time on the age chip (dashboard),
// `staleTitle` is the stale chip tooltip.
export function deviceScreen(d, { link = false, now = false, tz = null, staleTitle = "" } = {}) {
  let inner;
  if (d.last_screenshot_at) {
    const img = `<img src="${screenshotHref(d)}" class="device-thumb${d.screenshot_stale ? " device-thumb-stale" : ""}" alt="Latest screenshot from ${esc(d.name)}">`;
    inner = `${link ? `<a href="${screenshotHref(d)}" target="_blank" title="Open the latest screenshot">${img}</a>` : img}
      <span class="screenshot-age">
        <span class="screen-chip tl"${tz ? ` title="${esc(localTime(d.last_screenshot_at, tz))}"` : ""}>${esc(d.screenshot_age)}</span>
        ${d.screenshot_stale
    ? `<span class="screen-chip tr is-stale badge-stale" title="${staleTitle}">stale</span>`
    : '<span class="screen-chip tr">live</span>'}
      </span>`;
  } else {
    inner = `<div class="device-thumb device-thumb-empty">
        <span class="empty-title">NO SIGNAL</span>
        <span class="empty-sub">no screenshot yet</span>
      </div>`;
  }
  return `<div class="device-screen${d.screenshot_stale ? " is-stale" : ""}">
      ${inner}
      ${now && d.current_filename ? `<span class="screen-now">${nowText(d)}</span>` : ""}
    </div>`;
}

// Room camera snapshot (only rendered when the device has ever sent one): the same
// `.device-screen` block as the projector screenshot with a CAM chip, age + live/stale chip,
// and the player's camera_error in the warn style underneath.
const cameraHref = (d) => `/devices/${d.id}/camera?t=${esc(encodeURIComponent(d.last_camera_at))}`;

export function cameraScreen(d, { link = false, tz = null, staleTitle = "" } = {}) {
  const error = d.camera_error
    ? `<div class="alert warn small" title="Reported by the player on its last sync">Camera: ${esc(d.camera_error)}</div>`
    : "";
  if (!d.last_camera_at) return error;
  const img = `<img src="${cameraHref(d)}" class="device-thumb${d.camera_stale ? " device-thumb-stale" : ""}" alt="Latest camera snapshot from ${esc(d.name)}">`;
  return `<div class="device-screen device-camera${d.camera_stale ? " is-stale" : ""}">
      ${link ? `<a href="${cameraHref(d)}" target="_blank" title="Open the latest camera snapshot">${img}</a>` : img}
      <span class="screenshot-age">
        <span class="screen-chip tl"${tz ? ` title="${esc(localTime(d.last_camera_at, tz))}"` : ""}>cam · ${esc(d.camera_age)}</span>
        ${d.camera_stale
    ? `<span class="screen-chip tr is-stale badge-stale" title="${staleTitle}">stale</span>`
    : '<span class="screen-chip tr">live</span>'}
      </span>
    </div>
    ${error}`;
}

// The operator-pasted live URL: absolute https only, no credentials, at most 2048 chars.
// liveUrl() returns the normalised URL or null (used again at render time, so the iframe
// only ever gets a URL that passes); validateLiveUrl() is the form rule (empty clears, 400 otherwise).
export function liveUrl(value) {
  const v = (value || "").trim();
  if (!v || v.length > 2048) return null;
  let u;
  try {
    u = new URL(v);
  } catch {
    return null;
  }
  return u.protocol === "https:" && u.hostname && !u.username && !u.password ? u.href : null;
}

export function validateLiveUrl(value) {
  if (!(value || "").trim()) return null;
  const url = liveUrl(value);
  if (!url) fail(400, "The camera live URL must be an https:// address");
  return url;
}

// Camera zero-config (per-device override of the Settings default; the player fetches the
// result through GET /api/camera-config). Stored: camera_source NULL = the account's default.
export const CAMERA_SOURCES = ["none", "wyze", "rtsp"];
export const MAX_WYZE_NAME = 100;
export const RTSP_URL_RE = /^rtsps?:\/\/[^\s"'<>]{1,2040}$/;

// Wyze camera name for a device: its override, else the Settings pattern with {device_name}
// / {device_id} substituted.
export function wyzeCameraName(device, settings) {
  const own = (device.camera_wyze_name || "").trim();
  if (own) return own;
  return (settings.wyze_camera_pattern || db.DEFAULT_WYZE_CAMERA_PATTERN)
    .replaceAll("{device_name}", device.name).replaceAll("{device_id}", device.device_id);
}

// The GET /api/camera-config body for a devices row (camera_source, camera_rtsp_url,
// camera_wyze_name, name, device_id, owner_id / content_owner): {source: "none"} | {source:
// "rtsp", rtsp_url} | {source: "wyze", wyze: {email, password, api_id, api_key, camera}}, each with
// the camera_config_version it was built from. `settings` and the Wyze login are the projector's
// content account's (its owner's; the site admin's for an ownerless one). wyze falls back to none
// when that account has no Wyze login; camera_supported = 0 (a board that cannot run the bridge)
// always yields none, so the Wyze login never reaches it. So does a computer (kind, migration
// 0021), whatever its row holds: camera_supported is a device's own report and a sync could set
// it. The RTSP URL is stored encrypted like the Wyze values (it carries the camera's password); a
// plaintext row from before that is served as is until re-saved.
export async function cameraConfig(env, device, settings) {
  const version = settings.camera_config_version || 0;
  if (device.kind === "computer" || device.camera_supported === 0) return { source: "none", version };
  const owner = await accounts.contentOwnerOf(env, device);
  let source = device.camera_source || (await secrets.wyzeConfigured(env, owner) ? "wyze" : "none");
  if (source === "rtsp") {
    const stored = device.camera_rtsp_url || "";
    const url = stored.startsWith("v1:") ? await secrets.decrypt(env, `rtsp:${device.device_id}`, stored) : stored;
    if (url) return { source, rtsp_url: url, version };
    source = "none";
  }
  if (source === "wyze") {
    const w = await secrets.getMany(env, owner, secrets.WYZE_NAMES);
    if (w.wyze_email && w.wyze_password) {
      return { source, version, wyze: { email: w.wyze_email, password: w.wyze_password, api_id: w.wyze_api_id || "",
        api_key: w.wyze_api_key || "", camera: wyzeCameraName(device, settings) } };
    }
  }
  return { source: "none", version };
}

// Daily cron (index.js MODULES): a plaintext RTSP URL from before the encrypted column is
// rewritten under the same per-device key cameraConfig() decrypts with, so the credentials
// it carries stop sitting in D1 in the clear without waiting for the row to be re-saved.
export const COMMAND_GIVE_UP_DAYS = 7;

export async function housekeeping(env) {
  // A command a projector never came back for: closed so the page stops saying "waiting" and the
  // next click queues a new one (the duplicate guard only looks at commands that are still open).
  await db.run(env,
    `UPDATE device_commands SET completed_at = datetime('now'), undeliverable = 1,
            result = 'never picked up: the projector was not checking in'
      WHERE completed_at IS NULL AND delivered_at IS NULL AND issued_at <= datetime('now', ?)`,
    `-${COMMAND_GIVE_UP_DAYS} days`);
  const rows = await db.all(env, "SELECT id, device_id, camera_rtsp_url FROM devices WHERE camera_rtsp_url IS NOT NULL AND camera_rtsp_url NOT LIKE 'v1:%'");
  for (const row of rows) {
    await db.run(env, "UPDATE devices SET camera_rtsp_url = ? WHERE id = ? AND camera_rtsp_url = ?",
      await secrets.encrypt(env, `rtsp:${row.device_id}`, row.camera_rtsp_url), row.id, row.camera_rtsp_url);
  }
  return rows.length;
}

export const statusLamp = (d) => `<span class="status status-${esc(d.lamp)}"><span class="lamp"></span>${esc(lampText(d.lamp))}</span>`;

function optionList(rows, selected) {
  return rows.map((r) =>
    `<option value="${r.id}"${r.id === selected ? " selected" : ""}>${esc(r.name)}</option>`).join("\n              ");
}

function commandLine(c, tz) {
  let state;
  if (c.completed_at) {
    // the console's own close (manifest.pending_commands), never a result the player posted
    if (c.undeliverable) state = `<span class="badge badge-stale">${esc(c.result)}</span>`;
    else state = `done${c.result ? ` · ${esc(c.result)}` : ""}`;
  } else if (c.delivered_at) {
    state = `delivered ×${c.delivery_count}, no result yet`;
  } else {
    state = "queued";
  }
  return `<li>
            <span class="muted">${esc(localTime(c.issued_at, tz))}</span>
            ${esc(commandText(c.command))} →
            ${state}
          </li>`;
}

// CMS_URL for the install snippet: the optional PIPLAYER_PUBLIC_BASE_URL var wins (as in the
// Python CMS), else the origin the browser is using; the note about editing it is only shown
// in the second case, where the guess may be wrong (LAN vs Tailscale address).
export function installBaseUrl(env, url) {
  const configured = (env.PIPLAYER_PUBLIC_BASE_URL || "").replace(/\/+$/, "");
  return { base: configured || url.origin, configured: Boolean(configured) };
}

// A command queued for a projector that is not checking in: nothing will happen until it is back,
// which is otherwise invisible (the command list is collapsed and just reads "queued").
export function waitingLine(ctx, d, tz, canEdit) {
  const waiting = (d.recent_commands || []).filter((c) => !c.delivered_at && !c.completed_at);
  if (!waiting.length || !d.offline) return "";
  const names = [...new Set(waiting.map((c) => commandText(c.command)))].join(", ");
  const seen = d.last_seen_at
    ? `it last checked in ${esc(d.seen_age)} (${esc(localTime(d.last_seen_at, tz))})`   // seen_age ends in "ago"
    : "it has never checked in";
  return `<div class="alert warn waiting-command">${esc(names)} is waiting for this projector: ${seen}.
    Nothing happens until it is back on and connected.
    ${canEdit ? `<form method="post" action="/devices/${d.id}/command/cancel" class="inline">
      ${csrfInput(ctx)}
      <button type="submit" class="small">Cancel${waiting.length > 1 ? " these" : ""}</button>
    </form>` : ""}</div>`;
}

// What the player reported after its last update-player / update-os run (api.storeUpdateStatus):
// a failure is an error box so it stands out, success a muted line; nothing until the first report.
export function updateStatus(d, tz) {
  if (!d.last_update_at) return "";
  const when = `${esc(ageText(ageSeconds(d.last_update_at)))} · ${esc(localTime(d.last_update_at, tz))}`;
  const ref = d.last_update_ref ? ` <code>${esc(d.last_update_ref)}</code>` : "";
  const msg = d.last_update_message ? `: ${esc(d.last_update_message)}` : "";
  return d.last_update_ok
    ? `<p class="update-status muted small" title="Reported by the player after its last update">Update ok${ref} · ${when}${msg}</p>`
    : `<div class="alert error update-status" title="Reported by the player after its last update">Update failed${ref} · ${when}${msg}</div>`;
}

// The Projector block: control / mode / RM4 host form, On / Off, the "Learn ..." buttons
// (broadlink only; the player waits 30 s for the remote) with a learned / not learned badge
// per code, the state lamp the player reported and its last error.
const IR_CODE_LABELS = { power_on: "Power On", power_off: "Power Off", input_hdmi1: "Input HDMI1" };

// What the banner and the Recent commands list call a command: the button's own label, so the
// owner never meets the queue id (force-sync, restart-mpv); the audit log keeps the id, it is a record.
const COMMAND_TEXT = {
  reboot: "Reboot", "force-sync": "Resync", "restart-mpv": "Restart playback", "update-player": "Player update",
  "update-os": "OS update", "update-all": "Player and OS update", "projector-on": "Projector on", "projector-off": "Projector off",
};
const commandText = (c) => COMMAND_TEXT[c] || `Learn ${IR_CODE_LABELS[c.slice("ir-learn:".length)]}`;

export function projectorState(d) {
  const state = manifest.PROJECTOR_STATES.includes(d.projector_power_state) ? d.projector_power_state : "unknown";
  const cls = { on: "playing", off: "offline", unknown: "idle" }[state];
  return `<span class="status status-${cls} projector-state" title="Reported by the player on its last sync"><span class="lamp"></span>projector ${state}</span>`;
}

// Editors and admins open their own /settings (schedule.js does the same); a viewer cannot, so
// the help names the page without a link.
const settingsRef = (ctx) => (auth.roleRank(ctx.user.role) >= auth.roleRank("editor") ? '<a href="/settings">Settings</a>' : "Settings");

function projectorBlock(ctx, d, canEdit, dis) {
  const control = d.projector_control || "none";
  const codes = manifest.ir_codes(d.projector_ir_codes);
  const badges = manifest.IR_CODE_NAMES.map((n) => (codes[n]
    ? `<span class="badge badge-active" title="Learned">${esc(IR_CODE_LABELS[n])}</span>`
    : `<span class="badge badge-muted" title="Not learned yet">${esc(IR_CODE_LABELS[n])}</span>`)).join("\n            ");
  const learn = manifest.IR_CODE_NAMES.map((n) => commandForm(ctx, d, `ir-learn:${n}`, `Learn ${IR_CODE_LABELS[n]}`, "small",
    "Puts the Broadlink into learn mode for 30 seconds: point the projector remote at it and press the button")).join("\n            ");
  return `<details class="projector-block">
        <summary>Projector${control === "none" ? "" : ` · ${esc(control)} · ${esc(d.projector_power_mode || "manual")}`}${d.projector_error ? " · error" : ""}</summary>
        <div class="token-block">
          <div class="action-buttons">
            ${projectorState(d)}
            ${control === "none" ? "" : `<span class="muted small" title="What auto mode would do right now (schedule + Settings lead / idle minutes)">wants ${esc(d.projector_want)}</span>`}
          </div>
          ${d.projector_error ? `<div class="alert warn small" title="Reported by the player on its last sync">Projector: ${esc(d.projector_error)}</div>` : ""}
          <form method="post" action="/devices/${d.id}/projector" class="row">
            ${csrfInput(ctx)}
            <label>Control
              <select name="projector_control"${dis}>
                ${manifest.PROJECTOR_CONTROLS.map((v) => `<option value="${v}"${v === control ? " selected" : ""}>${v}</option>`).join("\n                ")}
              </select>
            </label>
            <label>Power mode
              <select name="projector_power_mode"${dis}>
                ${manifest.PROJECTOR_MODES.map((v) => `<option value="${v}"${v === (d.projector_power_mode || "manual") ? " selected" : ""}>${v}</option>`).join("\n                ")}
              </select>
            </label>
            <label>Broadlink address (optional)
              <input type="text" name="broadlink_host" value="${esc(d.broadlink_host || "")}" placeholder="found automatically on the local network" maxlength="${MAX_BROADLINK_HOST}"${dis}>
            </label>
            <button type="submit" class="small"${dis}>Save</button>
          </form>
          ${control === "none" || !canEdit ? "" : `<div class="action-buttons">
            ${commandForm(ctx, d, "projector-on", "Projector on", "small primary", "Switch the projector on now")}
            ${commandForm(ctx, d, "projector-off", "Projector off", "small", "Switch the projector off now")}
          </div>`}
          ${control === "broadlink" ? `<div class="action-buttons ir-codes">
            ${badges}
          </div>
          ${canEdit ? `<div class="action-buttons">
            ${learn}
          </div>` : ""}` : ""}
        </div>
      </details>`;
}

// Auto tunnel (G): the device's tunnel hostname badge and, with the Cloudflare secrets set, the
// "Create tunnel" / "Recreate tunnel" button (POST /devices/:id/tunnel); the token itself is
// never on this page (only the device's own sync gets it). Recreate replaces the tunnel, so a
// Pi (or anyone) holding the old tunnel key is cut off.
function tunnelBlock(ctx, d, canEdit, tunnelOn) {
  const badge = d.tunnel_hostname
    ? `<span class="badge badge-active" title="Cloudflare Tunnel ${esc(cloudflare.tunnelName(d.device_id))}">tunnel · ${esc(d.tunnel_hostname)}</span>`
    : '<span class="badge badge-muted">no tunnel</span>';
  const button = canEdit && tunnelOn ? `<form method="post" action="/devices/${d.id}/tunnel" class="inline"${d.tunnel_hostname ? ` data-confirm="Recreate the camera tunnel for ${esc(d.name)}? The old tunnel key stops working, the Pi gets the new one on its next check-in, and the live URL is reset to the tunnel."` : ""}>
            ${csrfInput(ctx)}
            <button type="submit" class="small${d.tunnel_hostname ? "" : " primary"}" title="Set up a private web address for this device's camera">${d.tunnel_hostname ? "Recreate tunnel" : "Create tunnel"}</button>
          </form>` : "";
  const help = tunnelOn ? "" : `Automatic tunnels are not configured (${settingsRef(ctx)}): paste a live URL above.`;
  return `<div class="action-buttons tunnel-block">
            ${badge}
            ${button}
          </div>
          ${help ? `<p class="help small">${help}</p>` : ""}`;
}

function commandForm(ctx, d, command, label, cls, title = "", extra = "") {
  return `<form method="post" action="/devices/${d.id}/command" class="inline"${extra}>
          ${csrfInput(ctx)}
          <input type="hidden" name="command" value="${command}">
          <button type="submit" class="${cls}"${title ? ` title="${title}"` : ""}>${label}</button>
        </form>`;
}

// The group and playlist selects (the viewer's own groups and playlists) for a projector of the
// viewer's own account; for another account's (an admin sees every projector) what it uses, as
// text: those are its account's to choose.
function assignForms(ctx, d, playlists, groups, dis) {
  if (d.content_owner !== ctx.user.id) {
    return `<p class="help small assign-other" title="Only the projector's own account picks what it plays">Plays what ${esc(d.content_owner_name || "its account")} picks: group ${d.group_name ? esc(d.group_name) : "none"}, default playlist ${d.playlist_name ? esc(d.playlist_name) : "none"}.</p>`;
  }
  return `<form method="post" action="/devices/${d.id}/group">
          ${csrfInput(ctx)}
          <label>group
            <select name="group_id" data-autosubmit${dis}>
              <option value="">— none —</option>
              ${optionList(groups, d.group_id)}
            </select>
          </label>
        </form>
        <form method="post" action="/devices/${d.id}/assign">
          ${csrfInput(ctx)}
          <label>default playlist
            <select name="playlist_id" data-autosubmit${dis}>
              <option value="">— none —</option>
              ${optionList(playlists, d.playlist_id)}
            </select>
          </label>
        </form>`;
}

// `isAdmin` adds the owner name and the Owner select (admins see every projector). The Token /
// install block is shown for the viewer's own account's projectors only, to editors and admins
// (a device token reads that account's Wyze login through /api/camera-config); `openToken` opens
// it, right after New token. `settings` and `wyzeOn` are the projector's account's. A computer's
// card (kind, migration 0021) leaves out what only a Pi has: the camera and projector blocks,
// Reboot, the three updates and Token / install (its token is made by POST /play/register and
// lives in that browser alone); the handlers refuse the same (requirePi).
function deviceRow(ctx, d, playlists, groups, users, canEdit, isAdmin, openToken, tz, install, settings, wyzeOn, tunnelOn) {
  const computer = d.kind === "computer";
  const what = computer ? "computer" : "Pi";
  const dis = canEdit ? "" : " disabled";
  const live = liveUrl(d.camera_live_url);
  const ownContent = d.content_owner === ctx.user.id;
  return `<div class="device-row${isFault(d) ? " is-fault" : ""}" id="device-${d.id}">
    <div class="device-ident">
      ${deviceScreen(d, { link: true, staleTitle: "No new screenshot for more than 3 capture intervals" })}
      ${cameraScreen(d, { link: true, staleTitle: "No new camera snapshot for more than 3 camera intervals" })}
      <span class="device-name">${esc(d.name)}</span>
      <span class="device-id"><code>${esc(d.device_id)}</code>${d.group_name ? ` · ${esc(d.group_name)}` : ""}${d.pi_model ? ` · ${esc(d.pi_model)}` : ""}${isAdmin ? ` · ${d.owner_name ? esc(d.owner_name) : "no owner"}` : ""}</span>
      ${statusLamp(d)}
      ${d.alerts_paused ? '<span class="badge badge-muted alerts-paused">alerts paused</span>' : ""}
      ${canEdit ? `<form method="post" action="/devices/${d.id}/rename" class="inline">
        ${csrfInput(ctx)}
        <input type="text" name="name" value="${esc(d.name)}" maxlength="${MAX_DEVICE_NAME}" required aria-label="Device name">
        <button type="submit" class="small">Rename</button>
      </form>` : ""}
    </div>

    <div class="device-detail">
      <div class="assign">
        ${assignForms(ctx, d, playlists, groups, dis)}
        <a href="/devices/${d.id}/schedule" class="button">Schedule (${d.schedule_count})</a>
        ${isAdmin ? `<form method="post" action="/devices/${d.id}/owner">
          ${csrfInput(ctx)}
          <label>owner
            <select name="owner_id" data-autosubmit title="The account this projector belongs to: it plays that account's playlists and follows its settings. Admins see every projector.">
              <option value="">no owner</option>
              ${users.map((u) => `<option value="${u.id}"${u.id === d.owner_id ? " selected" : ""}>${esc(u.username)}</option>`).join("\n              ")}
            </select>
          </label>
        </form>` : ""}
      </div>

      <div class="now-block${d.active_playlist_name ? "" : " none"}">
        <span class="now-label">active now${d.active_playlist_name ? ` · via ${esc(d.active_source)}` : ""}</span>
        <span class="now-playlist">${!d.active_playlist_name ? "no playlist" : ownContent ? `<a href="/playlists/${d.active_playlist_id}">${esc(d.active_playlist_name)}</a>` : esc(d.active_playlist_name)}</span>
        ${d.active_playlist_name && d.active_playlist_empty
    ? `<span class="now-file">nothing in it yet${canEdit && ownContent ? ` · ${d.active_source === "default playlist" ? '<a href="/library">upload files in the Library</a>' : `<a href="/playlists/${d.active_playlist_id}">add files to it</a>`}` : ""}</span>`
    : ""}
        ${d.current_filename
    ? `<span class="now-file">${nowText(d, ownContent && d.current_media_id ? `/library/${d.current_media_id}` : "")}${d.player_status && !d.offline ? ` · ${esc(lampText(d.player_status))}` : ""}</span>`
    : ""}
      </div>

      <div class="facts">
        <div><span class="label">last seen</span><span class="value">${d.last_seen_at ? `${esc(d.seen_age)}<br>${esc(localTime(d.last_seen_at, tz))}` : "never"}</span></div>
        <div><span class="label">ip</span><span class="value">${d.last_ip ? esc(d.last_ip) : "—"}</span></div>
        <div><span class="label">player version</span><span class="value">${d.player_version ? `v${esc(d.player_version)}` : "—"}${decodeBadge(d)}</span></div>
      </div>

      ${d.last_error ? `<div class="alert error" title="Reported by the player on its last sync">Sync problem: ${esc(d.last_error)}</div>` : ""}
      ${updateStatus(d, tz)}

      ${computer ? "" : d.camera_supported === 0 ? `<details class="camera-block">
        <summary>Camera · not supported</summary>
        <div class="token-block">
          <p class="help small">Camera is not supported on this Pi model.</p>
          ${d.camera_source ? `<form method="post" action="/devices/${d.id}/camera-source" class="row">
            ${csrfInput(ctx)}
            <input type="hidden" name="camera_source" value="">
            <button type="submit" class="small"${dis}>Clear camera setting</button>
          </form>
          <p class="help small">A camera setting (${esc(d.camera_source)}) is still stored from before; it does nothing on this Pi.</p>` : ""}
        </div>
      </details>` : `<details class="camera-block">
        <summary>Camera${live ? " · live URL set" : ""}${d.tunnel_hostname ? " · tunnel" : ""}${d.camera_source ? ` · ${esc(d.camera_source)}` : ""}</summary>
        <div class="token-block">
          <form method="post" action="/devices/${d.id}/camera-source" class="row">
            ${csrfInput(ctx)}
            <label>Camera source
              <select name="camera_source"${dis}>
                <option value=""${d.camera_source ? "" : " selected"}>account default (${wyzeOn ? "wyze" : "none"})</option>
                ${CAMERA_SOURCES.map((v) => `<option value="${v}"${v === d.camera_source ? " selected" : ""}>${v}</option>`).join("\n                ")}
              </select>
            </label>
            <label>Wyze camera name
              <input type="text" name="camera_wyze_name" value="${esc(d.camera_wyze_name || "")}" placeholder="${esc(wyzeCameraName({ ...d, camera_wyze_name: "" }, settings))}" maxlength="${MAX_WYZE_NAME}"${dis}>
            </label>
            <label>Stream address (for the rtsp source)
              <input type="password" name="camera_rtsp_url" value="" autocomplete="off" placeholder="${d.camera_rtsp_url ? "set (leave empty to keep)" : "rtsp://user:pass@10.0.0.5:554/stream"}" maxlength="2048"${dis}>
            </label>
            <button type="submit" class="small"${dis}>Save</button>
          </form>
          ${wyzeOn ? "" : ownContent ? `<p class="help small">No Wyze account set (${settingsRef(ctx)}).</p>` : '<p class="help small">Its account has no Wyze login set.</p>'}
          <form method="post" action="/devices/${d.id}/camera-url" class="row">
            ${csrfInput(ctx)}
            <label>Camera live URL
              <input type="url" name="camera_live_url" value="${esc(live || "")}" placeholder="https://cam-lobby.example.com/" pattern="https://.*" maxlength="2048"${dis}>
            </label>
            <button type="submit" class="small"${dis}>Save</button>
          </form>
          ${tunnelBlock(ctx, d, canEdit, tunnelOn)}
          ${live ? `<div class="action-buttons">
            <a href="${esc(live)}" target="_blank" rel="noopener noreferrer" class="button small">Live</a>
            <button type="button" class="small" data-live-frame="live-frame-${d.id}">Show live</button>
          </div>
          <iframe id="live-frame-${d.id}" class="live-frame" data-src="${esc(live)}" title="Live camera: ${esc(d.name)}" sandbox="allow-same-origin allow-scripts" referrerpolicy="no-referrer" hidden></iframe>` : ""}
        </div>
      </details>`}
      ${computer ? "" : d.map_supported === 0 ? '<p class="help small">Map needs a Pi 4 or newer</p>' : `<div class="action-buttons">
        <a href="/devices/${d.id}/map" class="button small">Map</a>
      </div>`}

      ${waitingLine(ctx, d, tz, canEdit)}
      ${computer ? "" : projectorBlock(ctx, d, canEdit, dis)}

      ${d.recent_commands.length ? `<details>
        <summary>Recent commands (${d.recent_commands.length})</summary>
        <ul class="command-list">
          ${d.recent_commands.map((c) => commandLine(c, tz)).join("\n          ")}
        </ul>
      </details>` : ""}
    </div>

    <div class="device-actions">
      <span class="label">Actions</span>
      ${canEdit ? `<div class="action-buttons">
        ${commandForm(ctx, d, "force-sync", "Resync", "small primary", `Tell the ${what} to re-sync from the CMS now`)}
        ${commandForm(ctx, d, "restart-mpv", "Restart playback", "small", `Restart the video player on the ${what}`, ` data-confirm="Restart playback on ${esc(d.name)}? The screen goes blank for a few seconds."`)}
        ${computer ? "" : commandForm(ctx, d, "reboot", "Reboot Pi", "small danger", "", ` data-confirm="Reboot ${esc(d.name)}?"`)}
      </div>
      ${computer ? "" : `<div class="action-buttons">
        ${commandForm(ctx, d, "update-player", "Update player", "small", "Reinstall the player software at the release set in Settings", ` data-confirm="Update the player software on ${esc(d.name)}? Playback restarts."`)}
        ${commandForm(ctx, d, "update-os", "Update OS", "small", "Update the Pi's operating system packages; it may reboot", ` data-confirm="Update OS packages on ${esc(d.name)}? The Pi may reboot."`)}
        ${commandForm(ctx, d, "update-all", "Update all", "small", "Player software, then OS packages", ` data-confirm="Update player and OS on ${esc(d.name)}? The Pi may reboot."`)}
      </div>`}
      ${ownContent && !computer ? `<details${openToken ? " open" : ""}>
        <summary>Token / install</summary>
        <div class="token-block">
          <code class="token">${esc(d.token)}</code>
          <p class="muted small">On the Pi, from the directory you cloned the repo into:</p>
          <pre class="install-cmd">cd piplayer/player && \\
DEVICE_ID=${esc(d.device_id)} \\
DEVICE_TOKEN=${esc(d.token)} \\
CMS_URL=${esc(install.base)} \\
sudo -E bash deploy/install-player.sh</pre>
          <div class="action-buttons">
            <form method="post" action="/devices/${d.id}/regen-token" class="inline" data-confirm="Make a new token for ${esc(d.name)}? The Pi stops syncing until you run the install command with the new token${d.tunnel_id ? "; its camera tunnel is recreated too" : ""}.">
              ${csrfInput(ctx)}
              <button type="submit" class="small">New token</button>
            </form>
          </div>
        </div>
      </details>` : ""}
      <div class="action-buttons">
        <form method="post" action="/devices/${d.id}/alerts" class="inline">
          ${csrfInput(ctx)}
          <input type="hidden" name="paused" value="${d.alerts_paused ? 0 : 1}">
          <button type="submit" class="small">${d.alerts_paused ? "Resume alerts" : "Pause alerts"}</button>
        </form>
        <form method="post" action="/devices/${d.id}/delete" class="inline" data-confirm="Delete device ${esc(d.name)}? Its schedule rules, command history and alerts go with it; ${computer ? "the computer stops playing and goes back to its sign-in screen" : "the Pi keeps playing what it has until it is re-flashed"}.">
          ${csrfInput(ctx)}
          <button type="submit" class="danger small">Delete device</button>
        </form>
      </div>` : '<span class="help small">Viewer access: read-only.</span>'}
    </div>
  </div>`;
}

// Devices / Dashboard empty state for an account that owns nothing yet: its projectors arrive
// through the SD Flasher (the /flasher page), not the Add device form. The flasher refuses a
// viewer's sign-in (api.js), so a viewer is not sent there.
export const noProjectors = (canEdit) => emptyState("NO PROJECTORS", canEdit
  ? 'No projectors yet. Flash a card with the <a href="/flasher">SD Flasher</a> and it appears here.'
  : "No projectors yet.");

// The device rows a page shows (`own`: by default ownedClause, the viewer's own and every one for
// an admin) with the columns the Devices page and the Dashboard need, content_owner and its
// username, the playlist / group names only when they are the projector's own account's
// (another account's reads as none), and current_name, the Library name of the file the player
// reports (media.filename is unique: one indexed read per projector; a file in Recently deleted
// keeps its name there, looked up only when the Library has none), with its Library id,
// alerts_paused, which isFault reads, and kind, which decides what a card offers.
export function visibleDevices(env, user, cols, own = ownedClause(user)) {
  const co = accounts.contentOwnerSql("d");
  return db.all(env,
    `SELECT ${cols}, d.owner_id, ${co} AS content_owner, d.alerts_paused, d.kind,
            p.id AS playlist_id, p.name AS playlist_name, g.id AS group_id, g.name AS group_name,
            u.username AS owner_name, cu.username AS content_owner_name, cm.id AS current_media_id,
            COALESCE(cm.original_name, (SELECT t.original_name FROM media_trash t
              WHERE t.owner_id = ${co} AND t.filename = d.current_filename ORDER BY t.id DESC LIMIT 1)) AS current_name
       FROM devices d
       LEFT JOIN playlists p ON p.id = d.playlist_id AND p.owner_id = ${co}
       LEFT JOIN device_groups g ON g.id = d.group_id AND g.owner_id = ${co}
       LEFT JOIN users u ON u.id = d.owner_id
       LEFT JOIN users cu ON cu.id = ${co}
       LEFT JOIN media cm ON cm.filename = d.current_filename AND cm.owner_id = ${co}
      WHERE ${own.sql}
      ORDER BY d.name`, ...own.params);
}

// Settings of every content account among `rows` (Map id -> settings), the viewer's own taken from
// ctx so a page of one's own projectors costs no extra statement.
export async function settingsForRows(ctx, rows) {
  const mine = await ctx.settings();
  const others = [...new Set(rows.map((d) => d.content_owner))].filter((id) => id !== ctx.user.id);
  const map = others.length ? await db.loadSettingsFor(ctx.env, others) : new Map();
  map.set(ctx.user.id, mine);
  return map;
}

async function devicesPage(ctx) {
  const user = auth.requireUser(ctx);
  const canEdit = auth.roleRank(user.role) >= auth.roleRank("editor");
  const isAdmin = user.role === "admin";
  const settings = await ctx.settings();
  const tz = settings.timezone;
  const env = ctx.env;
  const own = ownedClause(user);
  const rows = await visibleDevices(env, user,
    `d.id, d.device_id, d.name, d.last_seen_at, d.last_ip,
            d.player_version, d.current_position, d.current_filename, d.player_status,
            d.last_screenshot_at, d.last_error,
            d.last_camera_at, d.camera_error, d.camera_live_url,
            d.camera_source, d.camera_rtsp_url, d.camera_wyze_name,
            d.projector_control, d.projector_ir_codes, d.broadlink_host, d.projector_power_mode,
            d.projector_power_state, d.projector_error,
            d.last_update_at, d.last_update_ok, d.last_update_message, d.last_update_ref,
            d.tunnel_id, d.tunnel_hostname, d.pi_model, d.camera_supported, d.map_supported,
            d.decode_mode, d.play_rate, d.display_fps, d.video_fps, d.dropped_frames, d.drop_rate`);
  // The selects offer the viewer's own playlists and groups only (shown on their own projectors).
  const playlists = await db.all(env, "SELECT id, name FROM playlists WHERE owner_id = ? ORDER BY name", user.id);
  const groups = await db.all(env, "SELECT id, name FROM device_groups WHERE owner_id = ? ORDER BY name", user.id);
  // The Owner select (admins only): every account, so a projector can be handed to anyone.
  const users = isAdmin ? await db.all(env, "SELECT id, username FROM users ORDER BY username") : [];
  const settingsFor = await settingsForRows(ctx, rows);
  const devices = await decorateDevices(env, rows, settingsFor);
  // Schedule counts, tokens and the last 5 commands of the visible fleet in one statement each
  // (SQLite window function for the per-device LIMIT) rather than three per device.
  const counts = new Map((await db.all(env,
    `SELECT s.device_id, COUNT(*) AS n FROM device_schedules s JOIN devices d ON d.id = s.device_id WHERE ${own.sql} GROUP BY s.device_id`, ...own.params))
    .map((r) => [r.device_id, r.n]));
  // Device tokens of the viewer's own account's projectors only (editors and admins): a device
  // token reads that account's Wyze login through /api/camera-config.
  const tokens = canEdit ? new Map((await db.all(env,
    `SELECT d.id, d.token FROM devices d WHERE ${accounts.contentOwnerSql("d")} = ?`, user.id)).map((r) => [r.id, r.token])) : null;
  const recent = await db.all(env,
    `SELECT id, device_id, command, issued_at, delivered_at, completed_at, result, delivery_count, undeliverable
       FROM (SELECT c.*, ROW_NUMBER() OVER (PARTITION BY c.device_id ORDER BY c.id DESC) AS rn
               FROM device_commands c JOIN devices d ON d.id = c.device_id WHERE ${own.sql})
      WHERE rn <= 5 ORDER BY device_id, id DESC`, ...own.params);
  const byId = new Map(devices.map((d) => [d.id, d]));
  for (const dd of devices) {
    dd.schedule_count = counts.get(dd.id) || 0;
    if (tokens) dd.token = tokens.get(dd.id);
    dd.recent_commands = [];
  }
  for (const c of recent) byId.get(c.device_id)?.recent_commands.push(c);
  const install = installBaseUrl(env, ctx.url);
  // ?open=<row id>: New token lands here with that device's Token / install block open.
  const open = /^\d+$/.test(ctx.url.searchParams.get("open") || "") ? Number(ctx.url.searchParams.get("open")) : null;
  // Whether each projector's account has a Wyze login (its camera's "account default").
  const wyzeOn = await secrets.wyzeConfiguredFor(env, [...settingsFor.keys()]);
  const tunnelOn = cloudflare.configured(env);

  const content = `<div class="page-head">
  <h1>Devices</h1>
  ${canEdit ? `<form method="post" action="/devices" class="head-actions">
    ${csrfInput(ctx)}
    <label>Device ID
      <input type="text" name="device_id" placeholder="lobby-projector" pattern="[a-z0-9][a-z0-9-]{0,62}" required title="Lowercase letters, digits and hyphens, e.g. lobby-projector">
    </label>
    <label>Name
      <input type="text" name="name" placeholder="Lobby Projector" maxlength="${MAX_DEVICE_NAME}" required>
    </label>
    <button type="submit" class="primary">Add device</button>
  </form>
  ${devices.some((d) => d.kind === "pi") ? `<form method="post" action="/devices/update-all" class="head-actions" data-confirm="${isAdmin
    ? "Update the player software on every device (each to the release its own account set on Settings)? Playback restarts on each Pi."
    : `Update the player software (release ${esc(settings.player_release)}) on every device? Playback restarts on each Pi.`}">
    ${csrfInput(ctx)}
    <input type="hidden" name="command" value="update-player">
    <button type="submit" title="Update the player software on every device that is not already waiting for an update">Update all players</button>
  </form>` : ""}` : ""}
</div>

${!devices.length
    ? (isAdmin ? emptyState("NO DEVICES", "No devices yet. Add one above.") : noProjectors(canEdit))
    : `<div class="device-rows">
  ${devices.map((d) => deviceRow(ctx, d, playlists, groups, users, canEdit, isAdmin, d.id === open, tz, install,
    settingsFor.get(d.content_owner) || settings, wyzeOn.get(d.content_owner) || false, tunnelOn)).join("\n  ")}
</div>`}`;
  return layout(ctx, { title: "Devices", content });
}

// A change made on one projector's card lands back on that card (deviceRow's id): on a phone each
// projector is a few screens tall, and every change used to start the scroll again from the top.
// app.js moves the change's notice into the card. A new or deleted projector, the fleet update and
// a Pi's hand-over notice still land at the top.
const cardUrl = (id) => `/devices#device-${id}`;

// A manual addition belongs to whoever adds it (an admin's too: an ownerless projector would
// play the site admin's content and settings, not the adder's).
async function devicesCreate(ctx) {
  const user = auth.requireRole(ctx, "editor");
  const form = await ctx.form();
  const deviceId = str(form, "device_id").trim().toLowerCase();
  const name = str(form, "name").trim();
  if (!DEVICE_ID_RE.test(deviceId)) fail(400, "Device ID must be 1-63 lowercase letters, digits or hyphens, starting with a letter or digit");
  if (!name || [...name].length > MAX_DEVICE_NAME) fail(400, `Name must be 1-${MAX_DEVICE_NAME} characters`);
  const token = randomToken(32);
  let id;
  try {
    id = (await db.run(ctx.env, "INSERT INTO devices (device_id, name, token, owner_id) VALUES (?, ?, ?, ?)",
      deviceId, name, token, user.id)).last_row_id;
  } catch (e) {
    // A device id is one site-wide name (the sync URL, the tunnel hostname): the refusal says
    // only that this id is taken, never whose it is.
    if (db.isConstraintError(e)) fail(409, "A device with that ID already exists");
    throw e;
  }
  await audit.log(ctx, "register_device", "device", id, { device_id: deviceId, name });
  return redirect("/devices");
}

// Rename in place (the flasher's name is otherwise only changed by re-flashing the card). The
// Wyze camera name may derive from {device_name}, so the account's players refetch their camera
// config. An admin may rename any projector they see; the audit row is about its owner's account.
async function devicesRename(ctx) {
  auth.requireRole(ctx, "editor");
  const deviceId = idParam(ctx.params.device_id, "device_id");
  const name = str(await ctx.form(), "name").trim();
  if (!name || [...name].length > MAX_DEVICE_NAME) fail(400, `Name must be 1-${MAX_DEVICE_NAME} characters`);
  const row = await requireDevice(ctx, deviceId, "d.name");
  if (row.name !== name) {
    await db.run(ctx.env, "UPDATE devices SET name = ? WHERE id = ?", name, deviceId);
    await db.bumpCameraConfigVersion(ctx.env, row.content_owner);
  }
  await audit.log(ctx, "device_rename", "device", deviceId, { name }, undefined, row.owner_id);
  return auth.flashRedirect(ctx, cardUrl(deviceId), `Renamed to ${name}.`);
}

// What a projector plays is its own account's choice, from its own playlists and groups.
async function devicesAssign(ctx) {
  const user = auth.requireRole(ctx, "editor");
  const deviceId = idParam(ctx.params.device_id, "device_id");
  const pid = intField(str(await ctx.form(), "playlist_id"), "playlist_id");
  const row = await requireDevice(ctx, deviceId);
  requireContentOwner(ctx, row);
  await requireRow(ctx.env, "playlists", pid, user.id, "Playlist");
  await db.run(ctx.env, "UPDATE devices SET playlist_id = ? WHERE id = ?", pid, deviceId);
  await audit.log(ctx, "device_assign_playlist", "device", deviceId, { playlist_id: pid }, undefined, row.owner_id);
  return redirect(cardUrl(deviceId));
}

async function devicesSetGroup(ctx) {
  const user = auth.requireRole(ctx, "editor");
  const deviceId = idParam(ctx.params.device_id, "device_id");
  const gid = intField(str(await ctx.form(), "group_id"), "group_id");
  const row = await requireDevice(ctx, deviceId);
  requireContentOwner(ctx, row);
  await requireRow(ctx.env, "device_groups", gid, user.id, "Group");
  await db.run(ctx.env, "UPDATE devices SET group_id = ? WHERE id = ?", gid, deviceId);
  await audit.log(ctx, "device_set_group", "device", deviceId, { group_id: gid }, undefined, row.owner_id);
  return redirect(cardUrl(deviceId));
}

// The tunnel token travels in every sync response, so a leaked device token means a leaked
// tunnel key: a device with a tunnel gets a fresh one too (the old key stops working). Only the
// projector's own account handles its token (it unlocks that account's camera config).
async function devicesRegenToken(ctx) {
  auth.requireRole(ctx, "editor");
  const deviceId = idParam(ctx.params.device_id, "device_id");
  const row = await requireDevice(ctx, deviceId, "d.id, d.device_id, d.name, d.tunnel_id");
  requirePi(row);
  requireContentOwner(ctx, row);
  await db.run(ctx.env, "UPDATE devices SET token = ? WHERE id = ?", randomToken(32), deviceId);
  await audit.log(ctx, "device_regen_token", "device", deviceId, null, undefined, row.owner_id);
  let message = `New token made for ${row.name}: open Token / install and run the install command on the Pi again.`;
  const back = `/devices?open=${deviceId}#device-${deviceId}`; // its card, Token / install open
  if (row.tunnel_id && cloudflare.configured(ctx.env)) {
    const tunnel = await rotateTunnelBanner(ctx, row);
    if (tunnel.error) return auth.flashRedirect(ctx, back, `${message} ${tunnel.error}`, "error");
    message += " Its camera tunnel was recreated too.";
  }
  return auth.flashRedirect(ctx, back, message);
}

async function devicesDelete(ctx) {
  auth.requireRole(ctx, "editor");
  const deviceId = idParam(ctx.params.device_id, "device_id");
  const row = await requireDevice(ctx, deviceId, "d.device_id, d.name");
  await db.run(ctx.env, "DELETE FROM devices WHERE id = ?", deviceId);
  // R2 trouble must not undo the delete: the row is gone, the audit and the banner still happen.
  try {
    await media.deleteScreenshot(ctx.env, row.device_id);
    await media.deleteCamera(ctx.env, row.device_id);
    await media.deleteMapFrames(ctx.env, row.device_id);   // its map_sessions row went with the device
  } catch (e) {
    console.error(`snapshots of deleted device ${row.device_id} not removed: ${e && e.message || e}`);
  }
  await audit.log(ctx, "device_delete", "device", deviceId, { device_id: row.device_id, name: row.name }, undefined, row.owner_id);
  return auth.flashRedirect(ctx, "/devices", `Device ${row.name} deleted.`);
}

// One queued row per (device, command) until the player reports on it, as the fleet action
// does: a second click while the first is still waiting (nothing visibly happened) must not
// reboot or upgrade the Pi twice.
async function devicesSendCommand(ctx) {
  const user = auth.requireRole(ctx, "editor");
  const deviceId = idParam(ctx.params.device_id, "device_id");
  const command = str(await ctx.form(), "command");
  if (!isCommand(command)) fail(400, "unknown command");
  const row = await requireDevice(ctx, deviceId, "d.name, d.last_seen_at");
  if (!COMPUTER_COMMANDS.includes(command)) requirePi(row);
  const { changes, last_row_id: id } = await db.run(ctx.env,
    `INSERT INTO device_commands (device_id, command, issued_by)
     SELECT ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM device_commands WHERE device_id = ? AND command = ? AND completed_at IS NULL)`,
    deviceId, command, user.id, deviceId, command);
  // An offline projector will not pick anything up: promising "on its next check-in" reads as
  // "it is happening", and the owner waits for an update that cannot arrive.
  const seen = ageSeconds(row.last_seen_at);
  const late = seen === null || seen > OFFLINE_AFTER_SECONDS;
  const tail = !late ? `; the ${row.kind === "computer" ? "computer" : "Pi"} picks it up on its next check-in.`
    : seen === null ? ", but it has never checked in: nothing happens until it is on and connected."
      : `, but it last checked in ${ageText(seen)}: nothing happens until it is back on and connected.`;
  if (!changes) return auth.flashRedirect(ctx, cardUrl(deviceId), `${commandText(command)} is already waiting for ${row.name}${tail}`, "warn");
  await audit.log(ctx, "device_send_command", "device", deviceId, { command, command_id: id }, undefined, row.owner_id);
  return auth.flashRedirect(ctx, cardUrl(deviceId), `${commandText(command)} queued for ${row.name}${tail}`, late ? "warn" : "ok");
}

// Drop what a projector never picked up. Only the undelivered rows: one already in the Pi's
// hands cannot be recalled, and its result is still worth waiting for.
async function devicesCancelCommands(ctx) {
  auth.requireRole(ctx, "editor");
  const deviceId = idParam(ctx.params.device_id, "device_id");
  const row = await requireDevice(ctx, deviceId, "d.name");
  const { changes } = await db.run(ctx.env,
    "DELETE FROM device_commands WHERE device_id = ? AND delivered_at IS NULL AND completed_at IS NULL", deviceId);
  if (!changes) return auth.flashRedirect(ctx, cardUrl(deviceId), `Nothing was waiting for ${row.name}.`, "warn");
  await audit.log(ctx, "device_cancel_commands", "device", deviceId, { cancelled: changes }, undefined, row.owner_id);
  return auth.flashRedirect(ctx, cardUrl(deviceId), `Cancelled ${changes} waiting command${changes === 1 ? "" : "s"} for ${row.name}.`);
}

// Pause alerts (a spare or seasonal projector, off on purpose; migration 0020): the alert check
// skips it (alerts.conditions), the Dashboard counts no fault for it, and the alerts it had open
// close now, with no recovered message. Resume puts it back under its account's alert settings.
async function devicesPauseAlerts(ctx) {
  auth.requireRole(ctx, "editor");
  const deviceId = idParam(ctx.params.device_id, "device_id");
  const paused = str(await ctx.form(), "paused") === "1" ? 1 : 0;
  const row = await requireDevice(ctx, deviceId, "d.name");
  await db.batch(ctx.env, [
    ["UPDATE devices SET alerts_paused = ? WHERE id = ?", paused, deviceId],
    ["UPDATE alerts SET closed_at = datetime('now') WHERE device_id = ? AND closed_at IS NULL AND ? = 1", deviceId, paused],
  ]);
  await audit.log(ctx, paused ? "device_pause_alerts" : "device_resume_alerts", "device", deviceId, null, undefined, row.owner_id);
  return auth.flashRedirect(ctx, cardUrl(deviceId), `${paused ? "Alerts paused" : "Alerts resumed"} for ${row.name}.`);
}

// Fleet action: queue one update command for every Pi the user may see that is not already
// waiting for the same one (a second click while the first is still queued must not double-update).
// Computers are skipped, in the count of those not checking in too: there is no player to
// reinstall on one (its page comes from the site).
async function devicesUpdateAll(ctx) {
  const user = auth.requireRole(ctx, "editor");
  const command = str(await ctx.form(), "command") || "update-player";
  if (!FLEET_COMMANDS.includes(command)) fail(400, "unknown command");
  const own = ownedClause(user);
  const { changes } = await db.run(ctx.env,
    `INSERT INTO device_commands (device_id, command, issued_by)
     SELECT d.id, ?, ? FROM devices d
      WHERE ${own.sql} AND d.kind = 'pi' AND NOT EXISTS (SELECT 1 FROM device_commands c
                         WHERE c.device_id = d.id AND c.command = ? AND c.completed_at IS NULL)`,
    command, user.id, ...own.params, command);
  await audit.log(ctx, "device_update_all", "device", null, { command, queued: changes });
  if (!changes) return auth.flashRedirect(ctx, "/devices", "Nothing new to queue: every device already has this update waiting. It runs when each Pi next checks in.", "warn");
  const late = await db.first(ctx.env,
    `SELECT COUNT(*) AS n FROM devices d
      WHERE ${own.sql} AND d.kind = 'pi' AND (d.last_seen_at IS NULL OR d.last_seen_at <= datetime('now', ?))`,
    ...own.params, `-${OFFLINE_AFTER_SECONDS} seconds`);
  const stuck = late.n
    ? ` ${late.n} of them ${late.n === 1 ? "is" : "are"} not checking in and will not update until back on.`
    : "";
  return auth.flashRedirect(ctx, "/devices", `Update queued for ${changes} device${changes === 1 ? "" : "s"}.${stuck}`,
    late.n ? "warn" : "ok");
}

// Latest screenshot, session users only (never cached: the URL carries ?t= but the
// browser must not keep an old frame).
async function devicesScreenshot(ctx) {
  auth.requireUser(ctx);
  const deviceId = idParam(ctx.params.device_id, "device_id");
  const row = await requireDevice(ctx, deviceId, "d.device_id");
  try {
    return await media.serveScreenshot(ctx.request, ctx.env, row.device_id);
  } catch (e) {
    if (e instanceof HttpError && e.status === 404) fail(404, "no screenshot yet");
    throw e;
  }
}

// Latest camera snapshot, same rules as the screenshot.
async function devicesCamera(ctx) {
  auth.requireUser(ctx);
  const deviceId = idParam(ctx.params.device_id, "device_id");
  const row = await requireDevice(ctx, deviceId, "d.device_id");
  try {
    return await media.serveCamera(ctx.request, ctx.env, row.device_id);
  } catch (e) {
    if (e instanceof HttpError && e.status === 404) fail(404, "no camera snapshot yet");
    throw e;
  }
}

async function devicesSetCameraUrl(ctx) {
  auth.requireRole(ctx, "editor");
  const deviceId = idParam(ctx.params.device_id, "device_id");
  const url = validateLiveUrl(str(await ctx.form(), "camera_live_url"));
  const row = await requireDevice(ctx, deviceId);
  requirePi(row);
  await db.run(ctx.env, "UPDATE devices SET camera_live_url = ? WHERE id = ?", url, deviceId);
  await audit.log(ctx, "device_set_camera_url", "device", deviceId, { camera_live_url: url }, undefined, row.owner_id);
  return redirect(cardUrl(deviceId));
}

// Per-device camera source: '' = the account default (row NULL: wyze when the projector's account
// has a Wyze login), else none | wyze | rtsp. rtsp needs an rtsp:// URL (never rendered back; an
// empty field keeps it); the Wyze name is optional (the account's Settings pattern). Any change
// bumps the account's camera_config_version so the player refetches; the audit row carries the
// source and name, never the RTSP URL's credentials.
async function devicesSetCameraSource(ctx) {
  auth.requireRole(ctx, "editor");
  const deviceId = idParam(ctx.params.device_id, "device_id");
  const form = await ctx.form();
  const source = str(form, "camera_source").trim() || null;
  if (source !== null && !CAMERA_SOURCES.includes(source)) fail(400, `camera_source must be one of ${CAMERA_SOURCES.join(", ")} or empty for the account default`);
  const row = await requireDevice(ctx, deviceId, "d.device_id, d.camera_source, d.camera_rtsp_url, d.camera_wyze_name");
  requirePi(row);
  // The RTSP URL carries credentials: stored encrypted (secrets.js, keyed to the device_id) and
  // never rendered back; an empty field keeps the stored one while the source stays rtsp
  // (switching the source away clears it).
  const posted = str(form, "camera_rtsp_url").trim();
  if (posted && !RTSP_URL_RE.test(posted)) fail(400, "Stream address must start with rtsp:// or rtsps://");
  const rtsp = posted ? await secrets.encrypt(ctx.env, `rtsp:${row.device_id}`, posted) : (source === "rtsp" ? row.camera_rtsp_url : null);
  if (source === "rtsp" && rtsp === null) fail(400, "Enter the stream address for the rtsp source");
  const wyzeName = str(form, "camera_wyze_name").trim() || null;
  if (wyzeName !== null && ([...wyzeName].length > MAX_WYZE_NAME || /[\x00-\x1f\x7f]/.test(wyzeName))) fail(400, `Camera name may be at most ${MAX_WYZE_NAME} printable characters`);
  if (row.camera_source === source && row.camera_rtsp_url === rtsp && row.camera_wyze_name === wyzeName) return redirect(cardUrl(deviceId));
  await db.run(ctx.env, "UPDATE devices SET camera_source = ?, camera_rtsp_url = ?, camera_wyze_name = ? WHERE id = ?", source, rtsp, wyzeName, deviceId);
  await db.bumpCameraConfigVersion(ctx.env, row.content_owner);
  await audit.log(ctx, "device_set_camera_source", "device", deviceId,
    { camera_source: source ?? "default", camera_wyze_name: wyzeName ?? undefined, camera_rtsp_url: rtsp ? "set" : undefined }, undefined, row.owner_id);
  return redirect(cardUrl(deviceId));
}

// cloudflare.rotateTunnel for a devices row ({id, device_id, tunnel_id, owner_id}) that never throws:
// {hostname} with audit device_tunnel_rotated, or {error} in plain English with audit
// device_tunnel_failed (as tryProvisionDevice does for a first-time tunnel).
async function rotateTunnelBanner(ctx, row) {
  try {
    const { tunnel_id, hostname } = await cloudflare.rotateTunnel(ctx, row);
    await audit.log(ctx, "device_tunnel_rotated", "device", row.id, { device_id: row.device_id, old_tunnel_id: row.tunnel_id, tunnel_id, hostname }, undefined, row.owner_id);
    return { hostname };
  } catch (e) {
    const error = String(e && e.message || e).slice(0, 200);
    console.error(`tunnel rotation for ${row.device_id} failed: ${error}`);
    await audit.log(ctx, "device_tunnel_failed", "device", row.id, { device_id: row.device_id, error }, undefined, row.owner_id);
    return { error: `The camera tunnel could not be recreated: ${error}. Click Recreate tunnel on the Devices page to try again.` };
  }
}

// After accounts.reassignDevice moved a projector to another content account: the previous
// account's screenshot, camera snapshot and Map frames leave R2 as well, and a tunnel is replaced.
// The card at the old site keeps its cloudflared connector (and its camera) running whatever the
// console says; deleting that tunnel stops the stream from reaching the new account's live view,
// and the new one is guarded by the new account's Access list and reaches a Pi only with the new
// token. Returns the tunnel error for a banner, or null.
export async function finishHandover(ctx, moved) {
  if (!moved.content_changed) return null;
  for (const remove of [media.deleteScreenshot, media.deleteCamera, media.deleteMapFrames]) {
    try {
      await remove(ctx.env, moved.device_id);
    } catch (e) {
      console.error(`snapshot of handed-over device ${moved.device_id} not removed: ${e && e.message || e}`);
    }
  }
  if (!moved.tunnel_id || !cloudflare.configured(ctx.env)) return null;
  const done = await rotateTunnelBanner(ctx, { id: moved.id, device_id: moved.device_id, tunnel_id: moved.tunnel_id, owner_id: moved.new_owner });
  return done.error || null;
}

// "Create tunnel" (editor+): tunnel + DNS + ingress + Access app through the Cloudflare API
// (cloudflare.provisionDevice), tunnel_id / tunnel_hostname / camera_live_url stored, audit
// device_tunnel_created; a refusal comes back as a banner (audit device_tunnel_failed), never
// a 500. "Recreate tunnel" (the device already has one) replaces the tunnel so the old key
// stops working. 400 when the secrets are not set (the button is not rendered then).
async function devicesCreateTunnel(ctx) {
  auth.requireRole(ctx, "editor");
  const deviceId = idParam(ctx.params.device_id, "device_id");
  if (!cloudflare.configured(ctx.env)) fail(400, `automatic tunnels are not configured (${cloudflare.missing(ctx.env).join(", ")} not set)`);
  const row = await requireDevice(ctx, deviceId, "d.id, d.device_id, d.tunnel_id");
  requirePi(row);
  const done = row.tunnel_id ? await rotateTunnelBanner(ctx, row) : await cloudflare.tryProvisionDevice(ctx, row);
  if (done.error) return auth.flashRedirect(ctx, cardUrl(deviceId), row.tunnel_id ? done.error : `Tunnel creation failed: ${done.error}`, "error");
  return auth.flashRedirect(ctx, cardUrl(deviceId), `Tunnel ready: https://${done.hostname}/ (the Pi picks up the ${row.tunnel_id ? "new " : ""}tunnel key on its next check-in; open the live view logged in to Cloudflare Access).`);
}

// Projector block form: control none | broadlink | cec, power mode manual | auto, optional RM4
// host. Learned codes are untouched (they come from ir-learn command results, api.js).
async function devicesSetProjector(ctx) {
  auth.requireRole(ctx, "editor");
  const deviceId = idParam(ctx.params.device_id, "device_id");
  const form = await ctx.form();
  const control = str(form, "projector_control").trim() || "none";
  if (!manifest.PROJECTOR_CONTROLS.includes(control)) fail(400, `projector_control must be one of ${manifest.PROJECTOR_CONTROLS.join(", ")}`);
  const mode = str(form, "projector_power_mode").trim() || "manual";
  if (!manifest.PROJECTOR_MODES.includes(mode)) fail(400, `projector_power_mode must be one of ${manifest.PROJECTOR_MODES.join(", ")}`);
  const host = str(form, "broadlink_host").trim() || null;
  if (host !== null && !BROADLINK_HOST_RE.test(host)) fail(400, "Broadlink address must be a hostname or IP address");
  const row = await requireDevice(ctx, deviceId);
  requirePi(row);
  await db.run(ctx.env, "UPDATE devices SET projector_control = ?, projector_power_mode = ?, broadlink_host = ? WHERE id = ?",
    control, mode, host, deviceId);
  await audit.log(ctx, "device_set_projector", "device", deviceId, { projector_control: control, projector_power_mode: mode, broadlink_host: host ?? undefined }, undefined, row.owner_id);
  return redirect(cardUrl(deviceId));
}

// Owner select (admin only): hand a projector to an account, or to nobody (only admins see it
// then, and it plays the site admin's content). What it pointed at that is not the new account's
// goes (accounts.reassignDevice: playlist and group cleared, schedule rules deleted), so it never
// plays the old account's content; its tunnel's Access list becomes the new account's operators.
// A computer's new token can go nowhere (no Token / install, no card to flash), so its notice
// says what is left: delete the card and add the computer again. It lands on that card, the one
// "this card" names (the admin sees every card).
async function devicesSetOwner(ctx) {
  auth.requireRole(ctx, "admin");
  const deviceId = idParam(ctx.params.device_id, "device_id");
  const ownerId = intField(str(await ctx.form(), "owner_id"), "owner_id");
  const { kind } = await requireDevice(ctx, deviceId);
  const owner = ownerId === null ? null : await db.first(ctx.env, "SELECT username FROM users WHERE id = ?", ownerId);
  if (ownerId !== null && !owner) fail(404, "User not found");
  const moved = await accounts.reassignDevice(ctx, deviceId, ownerId);
  await audit.log(ctx, "device_set_owner", "device", deviceId, {
    owner_id: ownerId, owner: owner ? owner.username : null,
    playlist_cleared: moved.playlist_cleared || undefined, group_cleared: moved.group_cleared || undefined,
    schedules_deleted: moved.schedules_deleted || undefined, signed_out: moved.content_changed || undefined,
  }, undefined, ownerId);
  const tunnelError = await finishHandover(ctx, moved);
  const accessError = await cloudflare.syncAccess(ctx, undefined, deviceId);
  if (tunnelError) return auth.flashRedirect(ctx, "/devices", `Owner changed and the projector signed out. ${tunnelError}`, "error");
  if (accessError) return auth.flashRedirect(ctx, "/devices", `Owner changed, but the camera access list could not be updated: ${accessError}. Click Recreate tunnel to try again.`, "error");
  if (moved.content_changed) {
    return kind === "computer"
      ? auth.flashRedirect(ctx, cardUrl(deviceId), "Owner changed. The computer is signed out: delete this card and add the computer again from its sign-in screen.")
      : auth.flashRedirect(ctx, "/devices", `Owner changed. The projector is signed out and its camera settings, screenshot, snapshot and projection map are cleared: its new account installs the new token from Token / install (or flashes a new card).`);
  }
  return redirect(cardUrl(deviceId));
}

export function register(router) {
  router.get("/devices", devicesPage);
  router.post("/devices/:device_id/owner", devicesSetOwner);
  router.post("/devices/:device_id/projector", devicesSetProjector);
  router.post("/devices", devicesCreate);
  router.post("/devices/:device_id/rename", devicesRename);
  router.post("/devices/:device_id/assign", devicesAssign);
  router.post("/devices/:device_id/group", devicesSetGroup);
  router.post("/devices/:device_id/regen-token", devicesRegenToken);
  router.post("/devices/:device_id/delete", devicesDelete);
  router.post("/devices/:device_id/command", devicesSendCommand);
  router.post("/devices/:device_id/command/cancel", devicesCancelCommands);
  router.post("/devices/:device_id/alerts", devicesPauseAlerts);
  router.post("/devices/update-all", devicesUpdateAll);
  router.get("/devices/:device_id/screenshot", devicesScreenshot);
  router.get("/devices/:device_id/camera", devicesCamera);
  router.post("/devices/:device_id/camera-url", devicesSetCameraUrl);
  router.post("/devices/:device_id/camera-source", devicesSetCameraSource);
  router.post("/devices/:device_id/tunnel", devicesCreateTunnel);
}
