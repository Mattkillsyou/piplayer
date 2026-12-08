// Port of web.dashboard + dashboard.html: stat tiles, the monitor wall and the audit tail, all of
// the user's own account (migration 0016), admins included: the media and playlist tiles count
// its library, the wall, the device count and the alert count are its projectors
// (devices.contentClause: the site admin's include the ownerless ones), the audit tail its people
// rows (audit.auditScope). Only the Devices page shows an admin every projector.
import * as auth from "../auth.js";
import * as db from "../db.js";
import { esc, fileSize, localTime, nowUtc } from "../util.js";
import { cameraScreen, contentClause, decorateDevices, deviceScreen, isFault, noProjectors, projectorState, settingsForRows, statusLamp, updateStatus, visibleDevices } from "./devices.js";
import { csrfInput, emptyState, layout } from "./layout.js";
import { auditScope } from "./audit.js";

const DASHBOARD_AUDIT_TAIL = 8;

function deviceCard(ctx, d, tz, canEdit) {
  return `<div class="device-card${isFault(d) ? " is-fault" : ""}">
    ${deviceScreen(d, { now: true, tz, staleTitle: "No new screenshot for more than 3 capture intervals: the player may be idle, black or down" })}
    ${cameraScreen(d, { tz, staleTitle: "No new camera snapshot for more than 3 camera intervals: the camera or the Pi may be down" })}
    <div class="device-card-body">
      <div class="device-card-head">
        <div>
          <div class="device-card-title"><a href="/devices#device-${d.id}">${esc(d.name)}</a></div>
          <div class="device-card-id"><code>${esc(d.device_id)}</code>${d.group_name ? ` · ${esc(d.group_name)}` : ""}${d.pi_model ? ` · ${esc(d.pi_model)}` : ""}</div>
        </div>
        ${statusLamp(d)}
      </div>
      <div class="now-block${d.active_playlist_name ? "" : " none"}">
        ${d.active_playlist_name
    ? `<span class="now-playlist">${esc(d.active_playlist_name)}</span>
          <span class="now-via">via ${esc(d.active_source)}</span>`
    : '<span class="now-playlist">no playlist</span>'}
      </div>
      <span class="device-meta">last seen ${d.last_seen_at ? `${esc(d.seen_age)} · <span class="nowrap">${esc(localTime(d.last_seen_at, tz))}</span>` : "never"}</span>
      ${d.alerts_paused ? '<span class="device-meta">alerts paused</span>' : ""}
      ${d.last_error ? `<div class="alert error small" title="Reported by the player on its last sync">Sync problem: ${esc(d.last_error)}</div>` : ""}
      ${updateStatus(d, tz)}
      ${d.projector_control && d.projector_control !== "none" ? `<div class="device-meta">${projectorState(d)}</div>` : ""}
      ${d.projector_error ? `<div class="alert warn small" title="Reported by the player on its last sync">Projector: ${esc(d.projector_error)}</div>` : ""}
      ${canEdit ? `<div class="tile-actions">
        <form method="post" action="/devices/${d.id}/command" class="inline">
          ${csrfInput(ctx)}
          <input type="hidden" name="command" value="force-sync">
          <button type="submit" class="small">Resync</button>
        </form>
        ${d.kind === "computer" ? "" : `<form method="post" action="/devices/${d.id}/command" class="inline" data-confirm="Reboot ${esc(d.name)}?">
          ${csrfInput(ctx)}
          <input type="hidden" name="command" value="reboot">
          <button type="submit" class="small danger">Reboot</button>
        </form>`}
      </div>` : ""}
    </div>
  </div>`;
}

function auditLine(e, tz) {
  return `<li><span class="log-t">${esc(localTime(e.created_at, tz).slice(0, 16))}</span> <span class="log-u">${esc(e.username || "system")}</span> <span class="log-a">${esc(e.action)}</span>${e.target_type ? ` <span class="log-tg">${esc(e.target_type)} ${esc(e.target_id ?? "")}</span>` : ""} <span class="log-ip">${esc(e.ip || "")}</span></li>`;
}

async function dashboard(ctx) {
  const user = auth.requireUser(ctx);
  const canEdit = user.role !== "viewer";
  const env = ctx.env;
  const settings = await ctx.settings();
  const tz = settings.timezone;
  const media = await db.first(env, "SELECT COUNT(*) AS n, COALESCE(SUM(size_bytes), 0) AS bytes FROM media WHERE owner_id = ?", user.id);
  const { n: playlistCount, dflt } = await db.first(env,
    "SELECT COUNT(*) AS n, MAX(CASE WHEN id = ?2 THEN name END) AS dflt FROM playlists WHERE owner_id = ?1", user.id, settings.default_playlist_id ?? null);
  const own = contentClause(user);
  const rows = await visibleDevices(env, user,
    `d.id, d.device_id, d.name, d.last_seen_at, d.last_ip,
            d.current_position, d.current_filename, d.player_status,
            d.last_screenshot_at, d.last_error, d.last_camera_at, d.camera_error,
            d.last_update_at, d.last_update_ok, d.last_update_message, d.last_update_ref,
            d.projector_control, d.projector_power_state, d.projector_error, d.pi_model`, own);
  const devices = await decorateDevices(env, rows, await settingsForRows(ctx, rows));
  const scope = auditScope(user);
  const auditTail = await db.all(env,
    `SELECT username, action, target_type, target_id, ip, created_at
       FROM audit_log WHERE username IS NOT NULL AND ${scope.sql} ORDER BY created_at DESC, id DESC LIMIT ?`, ...scope.params, DASHBOARD_AUDIT_TAIL);
  const openAlerts = (await db.first(env,
    `SELECT COUNT(*) AS n FROM alerts a JOIN devices d ON d.id = a.device_id WHERE a.closed_at IS NULL AND ${own.sql}`, ...own.params)).n;
  const faultCount = devices.filter(isFault).length;
  const playingCount = devices.filter((d) => d.lamp === "playing").length;
  const n = devices.length;

  const content = `<div class="page-head">
  <h1>Dashboard</h1>
  <span class="page-meta">your time ${esc(localTime(nowUtc(), tz))}</span>
</div>

<div class="cards">
  <a class="card" href="/library">
    <span class="card-label">media files</span>
    <span class="card-value">${media.n}</span>
    <span class="card-sub">${fileSize(media.bytes)} total</span>
  </a>
  <a class="card" href="/playlists">
    <span class="card-label">playlists</span>
    <span class="card-value">${playlistCount}</span>
    <span class="card-sub">${dflt === null ? "no default" : `default: ${esc(dflt)}`}</span>
  </a>
  <a class="card" href="/devices">
    <span class="card-label">devices</span>
    <span class="card-value">${n}</span>
    <span class="card-sub">${playingCount} playing · ${faultCount} fault${faultCount === 1 ? "" : "s"}</span>
  </a>
  <a class="card" href="/alerts" id="alerts-card">
    <span class="card-label">open alerts</span>
    <span class="card-value">${openAlerts}</span>
    <span class="card-sub">${openAlerts ? `<span class="badge badge-stale">${openAlerts} open</span>` : "all clear"} · checked every 5 min</span>
  </a>
</div>

<div class="section-head">
  <h2>Monitor wall · ${n} device${n === 1 ? "" : "s"}</h2>
  ${n ? `<div class="filters" id="wall-filters">
    <button type="button" class="small" data-filter="all" aria-pressed="true">All</button>
    <button type="button" class="small" data-filter="faults" aria-pressed="false">Faults (${faultCount})</button>
  </div>` : ""}
</div>
${!n
    ? (user.role === "admin" ? emptyState("NO DEVICES", "No devices yet. Add one to start the wall.", '<a href="/devices" class="button small">Add a device</a>') : noProjectors(canEdit))
    : `<div class="device-grid" id="monitor-wall">
  ${devices.map((d) => deviceCard(ctx, d, tz, canEdit)).join("\n  ")}
</div>`}

<div class="audit-tail">
  <div class="audit-tail-head">
    <h2>Audit tail (people) · <a href="/audit">full log</a></h2>
    <span class="cursor-blink" aria-hidden="true"></span>
  </div>
  <ul class="log-lines">
    ${auditTail.length ? auditTail.map((e) => auditLine(e, tz)).join("\n    ") : '<li class="empty-line">no activity yet</li>'}
  </ul>
</div>`;
  return layout(ctx, { title: "Dashboard", content });
}

export function register(router) {
  router.get("/dashboard", dashboard);
}
