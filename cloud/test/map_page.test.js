// The Map page (pages/map.js, migration 0022): the page itself, its state JSON and the JSON routes
// public/map.js drives (session start / keepalive / stop, calibrate, warp, calibration, frames),
// the Map link on the Devices card, and layout()'s module scripts.
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { jsonRemove } from "../src/db.js";
import * as media from "../src/media.js";
import * as secrets from "../src/secrets.js";
import worker from "../src/index.js";
import { BASE, Client, query } from "./helpers.js";
import { audits, detail, device, NOPE, one, postJson, roles } from "./pages_common.js";

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0, 0xff, 0xd9]);
const WARP = { corners: [[0.1, 0.05], [0.92, 0.12], [0.85, 0.95], [0.05, 0.88]], masks: [[[0.4, 0.4], [0.6, 0.4], [0.5, 0.6]]] };
const SEQ = ["grid", "white", "black", "gx0", "gx1", "gx2", "gx3", "gx4", "gx5", "gy0", "gy1", "gy2", "gy3", "gy4"];

let r, dev;
const url = (d, path = "") => `/devices/${d.id}/map${path}`;
const session = (d) => one("SELECT * FROM map_sessions WHERE device_id = ?", d.id);
const state = async (c, d) => {
  const res = await c.get(url(d, "/state"));
  expect(res.status).toBe(200);
  return res.json();
};

beforeAll(async () => {
  r = await roles();
  dev = await device("map-page", "Map Page", { last_seen_at: "2000-01-01 00:00:00" });
});

beforeEach(async () => {
  await query("DELETE FROM map_sessions");
  await query("UPDATE devices SET map_warp = NULL, map_calibration = NULL, map_supported = NULL WHERE id = ?", dev.id);
});

describe("GET /devices/:device_id/map", () => {
  it("an editor gets the view and the controls, loaded as a module; a viewer the view alone", async () => {
    const page = await (await r.editor.get(url(dev))).text();
    expect(page).toContain(`<div class="map" id="map" data-device="${dev.id}" data-edit>`);
    expect(page).toContain('<script type="module" src="/static/map.js"></script>');
    for (const act of ["calibrate", "mask", "reset", "done"]) expect(page).toContain(`data-act="${act}"`);
    expect(page).toContain(`<a href="/devices#device-${dev.id}" class="back">`);
    expect(page).not.toMatch(/ style="| on\w+="/);
    // the viewer's own projector: the view, no controls
    await query("UPDATE devices SET owner_id = ? WHERE id = ?", r.ids.viewer, dev.id);
    const viewer = await (await r.viewer.get(url(dev))).text();
    expect(viewer).toContain(`data-device="${dev.id}">`);
    expect(viewer).not.toContain("data-act=");
    expect((await r.editor.get(url(dev))).status).toBe(404); // not the editor's any more
    await query("UPDATE devices SET owner_id = ? WHERE id = ?", r.ids.editor, dev.id);
  });

  it("a Pi 0-3 (map_supported 0) gets the notice and no script", async () => {
    await query("UPDATE devices SET map_supported = 0 WHERE id = ?", dev.id);
    const page = await (await r.editor.get(url(dev))).text();
    expect(page).toContain("Map needs a Pi 4 or newer");
    expect(page).not.toContain("/static/map.js");
    expect(page).not.toContain('id="map"');
    expect(await detail(await postJson(r.editor, url(dev, "/start"), {}), 409)).toBe("Map needs a Pi 4 or newer");
  });

  it("another account's projector, or none, is a 404", async () => {
    expect((await r.editor.get(`/devices/${NOPE}/map`)).status).toBe(404);
    expect((await new Client().get(url(dev))).headers.get("location")).toBe("/login");
  });
});

describe("the session", () => {
  it("start opens it for ten minutes (rev 1), again extends it (rev + 1); a lapsed one starts without its old frames or calibrate_seq", async () => {
    expect((await postJson(r.editor, url(dev, "/start"), {})).status).toBe(200);
    let s = await session(dev);
    expect(s).toMatchObject({ started_by: r.ids.editor, rev: 1, calibrate_seq: 0, frames: "{}" });
    expect((await one("SELECT (julianday(?) - julianday('now')) * 1440 AS min", s.expires_at)).min).toBeGreaterThan(9.9);
    expect((await audits("device_map_start"))[0]).toMatchObject({ username: "ed", target_type: "device", target_id: String(dev.id) });
    const opened = (await audits("device_map_start")).length;
    await query(`UPDATE map_sessions SET calibrate_seq = 2, frames = '{"live": {"seq": 0, "at": "x", "bytes": 1}}' WHERE device_id = ?`, dev.id);
    await postJson(r.admin, url(dev, "/start"), {});
    s = await session(dev);
    expect(s).toMatchObject({ started_by: r.ids.admin, rev: 2, calibrate_seq: 2 });
    expect(JSON.parse(s.frames)).toHaveProperty("live");
    expect((await audits("device_map_start")).length).toBe(opened); // extended, not opened: no row
    const report = { pi_state: "live", pi_error: "live frame: busy", pi_camera: "USB webcam (Kiyo)", output_w: 1920, output_h: 1080 };
    await query("UPDATE map_sessions SET pi_seen_at = datetime('now'), pi_state = ?, pi_error = ?, pi_camera = ?, output_w = ?, output_h = ? WHERE device_id = ?",
      ...Object.values(report), dev.id);
    await postJson(r.editor, url(dev, "/start"), {});
    expect(await session(dev)).toMatchObject(report); // extended: the Pi's report stands
    await query("UPDATE map_sessions SET expires_at = datetime('now', '-1 second') WHERE device_id = ?", dev.id);
    await postJson(r.editor, url(dev, "/start"), {});
    // the Pi's next session thread must not take the old calibrate_seq for a Calibrate press, nor the
    // page the last session's report (which camera, which error) for this one's
    expect(await session(dev)).toMatchObject({ rev: 4, calibrate_seq: 0, frames: "{}", pi_seen_at: null, pi_state: null, pi_error: null, pi_camera: null, output_w: 1920, output_h: 1080 });
    expect((await audits("device_map_start")).length).toBe(opened + 1);
  });

  it("keepalive extends an open session only; stop deletes it and its frames", async () => {
    expect(await detail(await postJson(r.editor, url(dev, "/keepalive"), {}), 409)).toBe("No Map session is open for this projector");
    await postJson(r.editor, url(dev, "/start"), {});
    await query("UPDATE map_sessions SET expires_at = datetime('now', '+1 minute') WHERE device_id = ?", dev.id);
    expect((await postJson(r.editor, url(dev, "/keepalive"), {})).status).toBe(200);
    const s = await session(dev);
    expect((await one("SELECT (julianday(?) - julianday('now')) * 1440 AS min", s.expires_at)).min).toBeGreaterThan(9.9);
    expect(s.rev).toBe(1);
    for (const kind of ["live", "grid"]) await media.putMapFrame(env, dev.device_id, kind, JPEG);
    expect((await postJson(r.editor, url(dev, "/stop"), {})).status).toBe(200);
    expect(await session(dev)).toBeNull();
    for (const kind of ["live", "grid"]) expect(await env.MEDIA.head(media.mapFrameKey(dev.device_id, kind))).toBeNull();
    expect((await audits("device_map_stop"))[0]).toMatchObject({ username: "ed", target_id: String(dev.id) });
    expect((await postJson(r.editor, url(dev, "/stop"), {})).status).toBe(200); // nothing open: still fine
  });

  it("viewers read; every change needs an editor; a POST without the CSRF header is refused", async () => {
    for (const path of ["/start", "/keepalive", "/stop", "/calibrate", "/warp", "/calibration"]) {
      expect((await r.viewer.postJson(url(dev, path), {}, { "X-CSRF-Token": r.viewer.token })).status, path).toBe(403);
      expect((await r.editor.postJson(url(dev, path), {})).status, path).toBe(403);
    }
    expect(await session(dev)).toBeNull();
  });
});

describe("GET .../map/state", () => {
  it("the projector, its camera and an open session's frames, sequence and output, warp and calibration", async () => {
    let s = await state(r.editor, dev);
    expect(s).toMatchObject({
      supported: null, online: false, camera: { source: "none", configured: false }, active: false, expires_at: null,
      pi_seen_at: null, pi_camera: null, output: null, frames: {}, sequence: null, warp: null, calibration: null, calibrate_seq: null, rev: null,
    });
    expect(s.now).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    await query("UPDATE devices SET map_supported = 1, last_seen_at = datetime('now'), map_warp = ?, map_calibration = ?, camera_source = 'rtsp', camera_rtsp_url = 'v1:x' WHERE id = ?",
      JSON.stringify(WARP), JSON.stringify({ pairs: [[1, 2, 3, 4]] }), dev.id);
    await postJson(r.editor, url(dev, "/start"), {});
    await query(`UPDATE map_sessions SET pi_seen_at = datetime('now'), pi_state = 'calibrating 3/14', pi_camera = 'USB webcam (Razer Kiyo V2 X)', output_w = 1920, output_h = 1080,
      sequence = ?, frames = '{"grid": {"seq": 1, "at": "2026-11-24 10:00:00", "bytes": 5}}' WHERE device_id = ?`, JSON.stringify(SEQ), dev.id);
    s = await state(r.editor, dev);
    expect(s).toMatchObject({
      supported: true, online: true, camera: { source: "rtsp", configured: true }, active: true, pi_state: "calibrating 3/14",
      pi_camera: "USB webcam (Razer Kiyo V2 X)",
      output: { w: 1920, h: 1080 }, frames: { grid: { seq: 1, at: "2026-11-24 10:00:00", bytes: 5 } }, sequence: SEQ,
      warp: WARP, calibration: { pairs: [[1, 2, 3, 4]] }, calibrate_seq: 0, rev: 1,
    });
    // the account default camera is wyze once the account has a Wyze login
    await query("UPDATE devices SET camera_source = NULL WHERE id = ?", dev.id);
    expect((await state(r.editor, dev)).camera).toEqual({ source: "none", configured: false });
    await secrets.set(env, r.ids.editor, "wyze_email", "x@example.com");
    await secrets.set(env, r.ids.editor, "wyze_password", "y");
    expect((await state(r.editor, dev)).camera).toEqual({ source: "wyze", configured: true });
    await query("DELETE FROM account_secrets");
    // a lapsed session reads as closed; a hand-edited calibration as none
    await query("UPDATE map_sessions SET expires_at = datetime('now', '-1 second') WHERE device_id = ?", dev.id);
    await query("UPDATE devices SET map_calibration = 'not json', camera_source = NULL WHERE id = ?", dev.id);
    s = await state(r.editor, dev);
    expect([s.active, s.calibration]).toEqual([false, null]);
  });
});

describe("POST .../map/calibrate", () => {
  it("needs an open session; bumps calibrate_seq and rev and drops every frame but live", async () => {
    expect(await detail(await postJson(r.editor, url(dev, "/calibrate"), {}), 409)).toBe("No Map session is open for this projector");
    await postJson(r.editor, url(dev, "/start"), {});
    // grid to py1 go in the inner json_remove, py2 to py7 in the outer one (db.jsonRemove)
    const frames = Object.fromEntries(["live", "grid", "white", "black", "gx0", "gy7", "hx", "px3", "py1", "py2", "py7"].map((k) => [k, { seq: 0, at: "t", bytes: 1 }]));
    await query("UPDATE map_sessions SET frames = ? WHERE device_id = ?", JSON.stringify(frames), dev.id);
    const res = await postJson(r.editor, url(dev, "/calibrate"), {});
    expect(await res.json()).toEqual({ ok: true, calibrate_seq: 1 });
    const s = await session(dev);
    expect([s.calibrate_seq, s.rev, JSON.parse(s.frames)]).toEqual([1, 2, { live: frames.live }]);
    expect((await audits("device_map_calibrate"))[0]).toMatchObject({ username: "ed", target_id: String(dev.id) });
  });
});

// D1 refuses a SQL function call with more than 32 arguments; local D1 does not, so count them.
it("jsonRemove nests its calls to 32 arguments each and binds every path", () => {
  const sql = jsonRemove("frames", media.MAP_FRAME_KINDS.length - 1), counts = [];
  const open = [];
  for (let k = 0; k < sql.length; k++) {
    if (sql.startsWith("json_remove(", k)) open.push(1), (k += "json_remove(".length - 1);
    else if (sql[k] === "(") open.push(0);
    else if (sql[k] === "," && open.at(-1)) open[open.length - 1]++;
    else if (sql[k] === ")") { const n = open.pop(); if (n) counts.push(n); }
  }
  expect(Math.max(...counts)).toBeLessThanOrEqual(32);
  expect(counts.length).toBe(2);
  expect(sql.split("?").length - 1).toBe(media.MAP_FRAME_KINDS.length - 1);
  expect(jsonRemove("frames", 3)).toBe("json_remove(frames, ?, ?, ?)");
});

describe("POST .../map/warp", () => {
  it("is validated, saved on the projector and, with a session open, bumps rev; no audit row per save", async () => {
    expect(await detail(await postJson(r.editor, url(dev, "/warp"), {}), 400)).toBe("warp is required (null for none)");
    expect(await detail(await postJson(r.editor, url(dev, "/warp"), { warp: { corners: [[0, 0]] } }), 400)).toBe("The warp needs exactly 4 corners");
    expect((await postJson(r.editor, url(dev, "/warp"), { warp: WARP })).status).toBe(200); // no session: saved all the same
    expect(JSON.parse((await one("SELECT map_warp FROM devices WHERE id = ?", dev.id)).map_warp)).toEqual(WARP);
    await postJson(r.editor, url(dev, "/start"), {});
    const before = (await audits("device_map_saved")).length;
    for (let n = 0; n < 3; n++) await postJson(r.editor, url(dev, "/warp"), { warp: { ...WARP, masks: [] } });
    const s = await session(dev);
    expect(s.rev).toBe(4);
    expect(JSON.parse(s.frames).warp).toEqual({ at: expect.any(String) });
    expect((await audits("device_map_saved")).length).toBe(before);
    expect((await state(r.editor, dev)).warp).toEqual({ ...WARP, masks: [] });
  });

  it("Done audits the warp saved during the session once; a reset to null is audited when it clears one", async () => {
    const saved = (await audits("device_map_saved")).length;
    await postJson(r.editor, url(dev, "/start"), {});
    await postJson(r.editor, url(dev, "/stop"), {});
    expect((await audits("device_map_saved")).length).toBe(saved); // nothing saved in that session
    await postJson(r.editor, url(dev, "/start"), {});
    await postJson(r.editor, url(dev, "/warp"), { warp: WARP });
    await postJson(r.editor, url(dev, "/stop"), {});
    const rows = await audits("device_map_saved");
    expect(rows.length).toBe(saved + 1);
    expect(JSON.parse(rows[0].details)).toEqual({ corners: WARP.corners, masks: 1 });
    await postJson(r.editor, url(dev, "/warp"), { warp: null });
    expect(await one("SELECT map_warp FROM devices WHERE id = ?", dev.id)).toEqual({ map_warp: null });
    expect((await audits("device_map_reset")).length).toBe(1);
    await postJson(r.editor, url(dev, "/warp"), { warp: null }); // already none: nothing to audit
    expect((await audits("device_map_reset")).length).toBe(1);
  });

  it("stop survives an R2 failure: row gone, both audits written, the failure logged", async () => {
    await postJson(r.editor, url(dev, "/start"), {});
    await postJson(r.editor, url(dev, "/warp"), { warp: WARP });
    const before = { saved: (await audits("device_map_saved")).length, stop: (await audits("device_map_stop")).length };
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await worker.fetch(new Request(`${BASE}${url(dev, "/stop")}`, {
      method: "POST", body: "{}",
      headers: { "content-type": "application/json", "X-CSRF-Token": r.editor.token, cookie: r.editor.cookie },
    }), { ...env, MEDIA: { delete: async () => { throw new Error("R2 is down"); } } }, createExecutionContext());
    expect(res.status).toBe(200);
    expect(await session(dev)).toBeNull();
    expect((await audits("device_map_saved")).length).toBe(before.saved + 1);
    expect((await audits("device_map_stop")).length).toBe(before.stop + 1);
    expect(errors).toHaveBeenCalledWith(expect.stringContaining(`map frames of ${dev.device_id} not removed: R2 is down`));
    errors.mockRestore();
  });

  it("a save with no session open is audited at once; a lapsed session's saves when the next one starts", async () => {
    const saved = (await audits("device_map_saved")).length;
    await postJson(r.editor, url(dev, "/warp"), { warp: WARP });
    let rows = await audits("device_map_saved");
    expect(rows.length).toBe(saved + 1);
    expect(JSON.parse(rows[0].details)).toEqual({ corners: WARP.corners, masks: 1 });
    await postJson(r.editor, url(dev, "/start"), {});
    await postJson(r.editor, url(dev, "/warp"), { warp: { ...WARP, masks: [] } });
    expect((await audits("device_map_saved")).length).toBe(saved + 1); // in a session: when it ends
    // the tab was closed instead of Done: the session lapses, and the next start audits its saves
    await query("UPDATE map_sessions SET expires_at = datetime('now', '-1 second') WHERE device_id = ?", dev.id);
    await postJson(r.editor, url(dev, "/start"), {});
    rows = await audits("device_map_saved");
    expect(rows.length).toBe(saved + 2);
    expect(JSON.parse(rows[0].details)).toEqual({ corners: WARP.corners, masks: 0 });
    await postJson(r.editor, url(dev, "/stop"), {}); // the new session saved nothing
    expect((await audits("device_map_saved")).length).toBe(saved + 2);
  });
});

describe("POST .../map/calibration", () => {
  it("a JSON object of 64 KB at most, kept as it came", async () => {
    for (const calibration of [undefined, null, [], "x", 5]) {
      expect(await detail(await postJson(r.editor, url(dev, "/calibration"), { calibration }), 400), JSON.stringify(calibration)).toBe("calibration must be a JSON object");
    }
    const big = { pairs: Array.from({ length: 4000 }, (_, n) => [n + 0.25, n + 0.5, n, n]) };
    expect(await detail(await postJson(r.editor, url(dev, "/calibration"), { calibration: big }), 400)).toBe("The calibration is too large (64 KB at most)");
    const cal = { output: { w: 1920, h: 1080 }, camera: { w: 1920, h: 1080 }, pairs: [[10.5, 20.25, 0, 0], [30, 40, 1, 0]] };
    expect((await postJson(r.editor, url(dev, "/calibration"), { calibration: cal })).status).toBe(200);
    expect((await state(r.editor, dev)).calibration).toEqual(cal);
  });
});

describe("GET .../map/frame/:kind", () => {
  it("a session's camera frame, never cached; 404 when there is none, 400 for no such kind", async () => {
    await media.putMapFrame(env, dev.device_id, "gx3", JPEG);
    const res = await r.viewer.get(url(dev, "/frame/gx3"));
    expect(res.status).toBe(404); // the viewer does not see the editor's projector
    const ok = await r.editor.get(url(dev, "/frame/gx3"));
    expect([ok.status, ok.headers.get("content-type"), ok.headers.get("cache-control")]).toEqual([200, "image/jpeg", "no-store"]);
    expect(new Uint8Array(await ok.arrayBuffer())).toEqual(JPEG);
    expect(await detail(await r.editor.get(url(dev, "/frame/white")), 404)).toBe("no frame yet");
    expect(await detail(await r.editor.get(url(dev, "/frame/a")), 400)).toBe("No such frame");
    await media.deleteMapFrames(env, dev.device_id);
  });
});

describe("the Devices card", () => {
  it("has a Map link next to the Camera block, or says a Pi 0-3 cannot map", async () => {
    let page = await (await r.editor.get("/devices")).text();
    expect(page).toContain(`<a href="/devices/${dev.id}/map" class="button small">Map</a>`);
    expect(page).not.toContain("Map needs a Pi 4 or newer");
    await query("UPDATE devices SET map_supported = 0 WHERE id = ?", dev.id);
    page = await (await r.editor.get("/devices")).text();
    expect(page).toContain("Map needs a Pi 4 or newer");
    expect(page).not.toContain(`/devices/${dev.id}/map"`);
  });

  it("deleting the projector takes its Map session and frames with it", async () => {
    const d = await device("map-del", "Map Del");
    await postJson(r.editor, url(d, "/start"), {});
    for (const kind of ["live", "grid"]) await media.putMapFrame(env, d.device_id, kind, JPEG);
    expect((await r.editor.post(`/devices/${d.id}/delete`, {}, { "X-CSRF-Token": r.editor.token })).status).toBe(303);
    expect(await session(d)).toBeNull();
    for (const kind of ["live", "grid"]) expect(await env.MEDIA.head(media.mapFrameKey(d.device_id, kind)), kind).toBeNull();
  });
});
