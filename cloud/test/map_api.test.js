// Projection mapping, the device side (migration 0022): GET /api/map/:device_id (device bearer; an
// open Map session stores what the Pi reports and answers what it should do), POST
// /api/map/:device_id/frame (camera JPEGs to R2 map/<device_id>/<kind>.jpg, listed in the session's
// frames), the manifest `map` key, map_supported on /api/sync, the media.js frame helpers and
// map.validateWarp, the one warp validator the Map page and the device API share.
import { beforeAll, describe, expect, it } from "vitest";
import { SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import * as map from "../src/map.js";
import * as media from "../src/media.js";
import { BASE, query, setupAdmin } from "./helpers.js";
import { detail, device, one } from "./pages_common.js";

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0, 0xff, 0xd9]);
const bearer = (token) => ({ authorization: `Bearer ${token}` });
const WARP = { corners: [[0.1, 0.05], [0.92, 0.12], [0.85, 0.95], [0.05, 0.88]], masks: [[[0.4, 0.4], [0.6, 0.4], [0.5, 0.6]]] };
const FRAME = { kind: "live", seq: "1" };
// What a 1920 x 1080 Pi from before the fringes captures per calibration: 48 columns and 27 rows of
// 40 px need 6 and 5 bits. One with them adds the half columns and rows and 8 fringes a side, in the
// order the Pi shows them (player mapping.sequence).
const SEQ = ["grid", "white", "black", "gx0", "gx1", "gx2", "gx3", "gx4", "gx5", "gy0", "gy1", "gy2", "gy3", "gy4"];
const ORDER = [0, 4, 2, 6, 1, 5, 3, 7];
const FRINGE_SEQ = [...SEQ.slice(0, 9), "hx", ...SEQ.slice(9), "hy", ...ORDER.map((k) => `px${k}`), ...ORDER.map((k) => `py${k}`)];

let admin;
let dev;
let other;

const qs = (params) => new URLSearchParams(params).toString();
const poll = (d, params = {}, headers = bearer(d.token)) => SELF.fetch(`${BASE}/api/map/${d.device_id}?${qs(params)}`, { headers });
const sync = (d, params = {}) => SELF.fetch(`${BASE}/api/sync/${d.device_id}?${qs(params)}`, { headers: bearer(d.token) });
function frameForm(bytes) {
  const fd = new FormData();
  fd.append("file", new Blob([bytes], { type: "image/jpeg" }), "frame.jpg");
  return fd;
}
const postFrame = (d, bytes, params = FRAME, headers = bearer(d.token)) =>
  SELF.fetch(`${BASE}/api/map/${d.device_id}/frame?${qs(params)}`, { method: "POST", body: frameForm(bytes), headers });
// What the Map page's start does, minus the rest of the row (the defaults are part of the test).
const openSession = (d) => query(
  `INSERT INTO map_sessions (device_id, expires_at) VALUES (?, datetime('now', '+10 minutes'))
   ON CONFLICT(device_id) DO UPDATE SET expires_at = excluded.expires_at`, d.id);
const session = (d) => one("SELECT * FROM map_sessions WHERE device_id = ?", d.id);
// [status, detail] of the 400 validateWarp throws, or "accepted".
function refused(value) {
  try {
    map.validateWarp(value);
  } catch (e) {
    return [e.status, e.detail];
  }
  return "accepted";
}

beforeAll(async () => {
  admin = await setupAdmin();
  dev = await device("map-1", "Map One");
  other = await device("map-2", "Map Two");
});

describe("migration 0022", () => {
  it("adds map_warp, map_calibration and map_supported to devices and the map_sessions table; a deleted projector takes its session along", async () => {
    const cols = (await query("PRAGMA table_info(devices)")).map((c) => c.name);
    expect(cols).toEqual(expect.arrayContaining(["map_warp", "map_calibration", "map_supported"]));
    expect((await query("PRAGMA table_info(map_sessions)")).map((c) => c.name)).toEqual([
      "device_id", "started_by", "expires_at", "rev", "calibrate_seq", "live", "pi_seen_at", "pi_state", "pi_error", "pi_camera", "output_w", "output_h", "frames", "sequence"]);
    const d = await device("map-del");
    await openSession(d);
    expect(await session(d)).toMatchObject({ rev: 1, calibrate_seq: 0, live: 1, pi_seen_at: null, frames: "{}", sequence: null });
    await query("DELETE FROM devices WHERE id = ?", d.id);
    expect(await session(d)).toBeNull();
  });
});

describe("map.validateWarp", () => {
  it("null is no warp; the rest must be {corners, masks} and comes back with nothing else", () => {
    expect(map.validateWarp(null)).toBeNull();
    expect(map.validateWarp({ ...WARP, extra: "dropped" })).toEqual(WARP);
    expect(map.validateWarp({ corners: WARP.corners })).toEqual({ corners: WARP.corners, masks: [] });
    expect(map.validateWarp({ corners: WARP.corners, masks: null })).toEqual({ corners: WARP.corners, masks: [] });
    for (const v of [undefined, [], "warp", 5, true, 0]) {
      expect(refused(v), String(v)).toEqual([400, "The warp must be an object with 4 corners, or null for none"]);
    }
    for (const corners of [undefined, "abc", WARP.corners.slice(0, 3), [...WARP.corners, [0.5, 0.5]]]) {
      expect(refused({ corners }), JSON.stringify(corners)).toEqual([400, "The warp needs exactly 4 corners"]);
    }
  });

  it("every coordinate is a finite number from -1 to 2", () => {
    expect(refused({ corners: [[-1, -1], [2, -1], [2, 2], [-1, 2]] })).toBe("accepted");
    const at = (p) => refused({ corners: [p, ...WARP.corners.slice(1)] });
    for (const p of [[0.1], [0.1, 0.2, 0.3], ["0.1", 0.2], [null, 0.2], [NaN, 0.2], [Infinity, 0.2], [-1.0001, 0], [0, 2.0001], "0.1,0.2", null]) {
      expect(at(p), JSON.stringify(p)).toEqual([400, "Corner 1 must be two numbers between -1 and 2"]);
    }
    const mask = [[0.1, 0.1], [0.2, 3], [0.3, 0.1]];
    expect(refused({ corners: WARP.corners, masks: [WARP.masks[0], mask] })).toEqual([400, "Point 2 of mask 2 must be two numbers between -1 and 2"]);
  });

  it("the corners make a convex shape with area, either way round (a mirrored picture is fine)", () => {
    const convexMsg = [400, "The 4 corners must make a convex shape: no edges crossing and no three corners in a line"];
    expect(refused({ corners: [[1, 0], [0, 0], [0, 1], [1, 1]] })).toBe("accepted"); // mirrored
    expect(refused({ corners: [[0, 0], [1, 0], [0.2, 0.2], [0, 1]] })).toEqual(convexMsg); // a corner pushed inside
    expect(refused({ corners: [[0, 0], [1, 0], [0, 1], [1, 1]] })).toEqual(convexMsg); // edges crossing
    expect(refused({ corners: [[0, 0], [0.5, 0], [1, 0], [0, 1]] })).toEqual(convexMsg); // three in a line
    expect(refused({ corners: [[0, 0], [0.5, 1e-9], [1, 0], [0, 1]] })).toEqual(convexMsg); // as good as a line
    expect(refused({ corners: [[0.5, 0.5], [0.5, 0.5], [0.5, 0.5], [0.5, 0.5]] })).toEqual(convexMsg);
  });

  it("at most 16 masks of 3 to 64 points, and 16 KB in all", () => {
    const tri = WARP.masks[0];
    const poly = (n, v = 0.5) => Array.from({ length: n }, () => [v, v]);
    expect(refused({ corners: WARP.corners, masks: Array(16).fill(tri) })).toBe("accepted");
    expect(refused({ corners: WARP.corners, masks: Array(17).fill(tri) })).toEqual([400, "There can be at most 16 masks"]);
    expect(refused({ corners: WARP.corners, masks: "none" })).toEqual([400, "There can be at most 16 masks"]);
    for (const m of [poly(2), poly(65), "x", null]) {
      expect(refused({ corners: WARP.corners, masks: [tri, m] }), JSON.stringify(m)).toEqual([400, "Mask 2 must have 3 to 64 points"]);
    }
    expect(refused({ corners: WARP.corners, masks: [poly(3), poly(64)] })).toBe("accepted");
    // 16 x 64 short points fit; the same with long decimals is about 27 KB
    expect(refused({ corners: WARP.corners, masks: Array(16).fill(poly(64)) })).toBe("accepted");
    expect(refused({ corners: WARP.corners, masks: Array(16).fill(poly(64, 0.123456789)) }))
      .toEqual([400, "The warp is too large (16 KB at most): use fewer mask points"]);
  });

  it("storedWarp reads a stored row back, and anything that is not a valid warp as none", () => {
    expect(map.storedWarp(JSON.stringify(WARP))).toEqual(WARP);
    for (const raw of [null, "", "null", "not json", '{"corners": 5}', JSON.stringify({ corners: [[0, 0], [1, 0], [0, 1], [1, 1]] })]) {
      expect(map.storedWarp(raw), raw).toBeNull();
    }
  });
});

describe("GET /api/map/:device_id", () => {
  it("device bearer only: no token 401, another device's token 403, a browser session 401 (the frame route too)", async () => {
    expect(await detail(await poll(dev, {}, {}), 401)).toBe("Missing bearer token");
    expect(await detail(await poll(dev, {}, bearer(other.token)), 403)).toBe("Token does not match device id");
    expect((await admin.get(`/api/map/${dev.device_id}`)).status).toBe(401);
    expect(await detail(await postFrame(dev, JPEG, FRAME, {}), 401)).toBe("Missing bearer token");
    expect(await detail(await postFrame(dev, JPEG, FRAME, bearer(other.token)), 403)).toBe("Token does not match device id");
    expect((await admin.fetch(`/api/map/${dev.device_id}/frame?${qs(FRAME)}`, { method: "POST", body: frameForm(JPEG) })).status).toBe(401);
  });

  it("without a session: {active: false, warp} and nothing stored", async () => {
    expect(await (await poll(dev, { state: "idle", w: "1920", h: "1080" })).json()).toEqual({ active: false, warp: null });
    await query("UPDATE devices SET map_warp = ? WHERE id = ?", JSON.stringify(WARP), dev.id);
    expect(await (await poll(dev)).json()).toEqual({ active: false, warp: WARP });
    // a row edited by hand into something that is not a warp reads as none
    await query("UPDATE devices SET map_warp = '{\"corners\": 5}' WHERE id = ?", dev.id);
    expect(await (await poll(dev)).json()).toEqual({ active: false, warp: null });
    await query("UPDATE devices SET map_warp = ? WHERE id = ?", JSON.stringify(WARP), dev.id);
    expect(await query("SELECT device_id FROM map_sessions")).toEqual([]);
  });

  it("an open session answers rev, warp, calibrate_seq, calibrated, live and poll_ms, and keeps what the Pi reports, capped", async () => {
    await openSession(dev);
    expect(await (await poll(dev)).json()).toEqual({ active: true, rev: 1, warp: WARP, calibrate_seq: 0, calibrated: false, live: true, poll_ms: 3000 });
    // the warp is read with rev, at the poll: a save shows on the next one
    const full = { corners: [[0, 0], [1, 0], [1, 1], [0, 1]], masks: [] };
    await query("UPDATE devices SET map_warp = ? WHERE id = ?", JSON.stringify(full), dev.id);
    expect((await (await poll(dev)).json()).warp).toEqual(full);
    await query("UPDATE devices SET map_warp = ? WHERE id = ?", JSON.stringify(WARP), dev.id);
    await query("UPDATE map_sessions SET rev = 3, calibrate_seq = 2, live = 0 WHERE device_id = ?", dev.id);
    const res = await poll(dev, {
      rev: "2", state: ` calibrating ${"s".repeat(300)}`, error: "e".repeat(300), w: "1920", h: "1080", seq_kinds: SEQ.join(","),
      camera: "USB webcam (Razer Kiyo V2 X)",
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ active: true, rev: 3, warp: WARP, calibrate_seq: 2, calibrated: false, live: false, poll_ms: 3000 });
    let row = await session(dev);
    expect(row.pi_seen_at).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    expect(row.pi_state.startsWith("calibrating sss")).toBe(true);
    expect([row.pi_state.length, row.pi_error.length, row.output_w, row.output_h]).toEqual([200, 200, 1920, 1080]);
    expect(JSON.parse(row.sequence)).toEqual(SEQ);
    expect(row.pi_camera).toBe("USB webcam (Razer Kiyo V2 X)");
    // an empty error clears it; a size out of range, not whole, or only half there keeps the last one
    for (const size of [{ w: "0", h: "720" }, { w: "16385", h: "720" }, { w: "1280.5", h: "720" }, { w: "1280" }, { w: "x", h: "y" }]) {
      await poll(dev, { state: "live", error: "", ...size });
      row = await session(dev);
      expect([row.pi_state, row.pi_error, row.pi_camera, row.output_w, row.output_h], JSON.stringify(size)).toEqual(["live", null, null, 1920, 1080]);
    }
    await poll(dev, { w: "16384", h: "1" }); // no state at all clears it too
    row = await session(dev);
    expect([row.pi_state, row.output_w, row.output_h]).toEqual([null, 16384, 1]);
    // seq_kinds: distinct calibration kinds, exactly as named; anything else keeps the last list
    for (const seq_kinds of ["", "grid,,white", "live,grid", "grid,white,grid", "grid,gx8", "grid,px8", "Grid", "grid, white", "a,b"]) {
      await poll(dev, { seq_kinds });
      expect(JSON.parse((await session(dev)).sequence), seq_kinds).toEqual(SEQ);
    }
    await poll(dev, { seq_kinds: "gy7,grid" });
    expect((await session(dev)).sequence).toBe('["gy7","grid"]');
  });

  it("poll_ms is 400 while the operator drags (a warp saved in the last 30 s), else 3000", async () => {
    await openSession(dev);
    const pollMs = async () => (await (await poll(dev)).json()).poll_ms;
    expect(await pollMs()).toBe(3000);
    for (const [ago, ms] of [["-5 seconds", 400], ["-40 seconds", 3000], ["-1 seconds", 400]]) {
      await query("UPDATE map_sessions SET frames = json_set(frames, '$.warp', json_object('at', datetime('now', ?))) WHERE device_id = ?", ago, dev.id);
      expect(await pollMs(), ago).toBe(ms);
    }
  });

  it("calibrated once every kind of the sequence has a frame at this calibrate_seq (a new Pi session thread leaves it at that)", async () => {
    await openSession(dev);
    const frames = (seq, kinds) => JSON.stringify(Object.fromEntries(kinds.map((k) => [k, { seq, at: "t", bytes: 1 }])));
    const calibrated = async (params) => (await (await poll(dev, params)).json()).calibrated;
    await query("UPDATE map_sessions SET calibrate_seq = 2, sequence = NULL, frames = ? WHERE device_id = ?", frames(2, SEQ), dev.id);
    expect(await calibrated()).toBe(false); // the Pi has not said what one captures
    expect(await calibrated({ seq_kinds: SEQ.join(",") })).toBe(true);
    await query("UPDATE map_sessions SET frames = ? WHERE device_id = ?", frames(2, SEQ.slice(1)), dev.id);
    expect(await calibrated()).toBe(false); // no grid frame
    await query("UPDATE map_sessions SET frames = ? WHERE device_id = ?", frames(1, SEQ), dev.id);
    expect(await calibrated()).toBe(false); // the frames of the calibration before
    await query("UPDATE map_sessions SET sequence = NULL, frames = ? WHERE device_id = ?", frames(2, FRINGE_SEQ), dev.id);
    expect(await calibrated({ seq_kinds: FRINGE_SEQ.join(",") })).toBe(true);
    expect(JSON.parse((await session(dev)).sequence)).toEqual(FRINGE_SEQ);
    await query("UPDATE map_sessions SET frames = ? WHERE device_id = ?", frames(2, FRINGE_SEQ.slice(0, -1)), dev.id);
    expect(await calibrated()).toBe(false); // the last fringe still to come
    await query("UPDATE map_sessions SET frames = 'junk' WHERE device_id = ?", dev.id);
    expect(await calibrated()).toBe(false); // a row edited by hand
    await query("UPDATE map_sessions SET frames = '{}' WHERE device_id = ?", dev.id);
  });

  it("an expired session is inactive: the poll stores nothing, frames are refused, the manifest says no session", async () => {
    await query("UPDATE map_sessions SET expires_at = datetime('now', '-1 second'), pi_state = 'before' WHERE device_id = ?", dev.id);
    expect(await (await poll(dev, { state: "after" })).json()).toEqual({ active: false, warp: WARP });
    expect((await session(dev)).pi_state).toBe("before");
    expect(await detail(await postFrame(dev, JPEG), 409)).toBe("No Map session is open for this projector");
    expect((await (await sync(dev)).json()).map).toEqual({ warp: WARP });
  });
});

describe("POST /api/map/:device_id/frame", () => {
  it("a multipart JPEG under 2 MiB with kind and seq, while a session is open; stored in R2 and listed in frames", async () => {
    await query("DELETE FROM map_sessions");
    expect(await detail(await postFrame(dev, JPEG), 409)).toBe("No Map session is open for this projector");
    await openSession(dev);
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
    expect(await detail(await postFrame(dev, png), 400)).toBe("map frame must be a JPEG image");
    expect((await postFrame(dev, JPEG, FRAME, { ...bearer(dev.token), "content-length": String(3 * 1024 * 1024) })).status).toBe(413);
    const big = new Uint8Array(2 * 1024 * 1024 + 1);
    big.set(JPEG);
    expect(await detail(await postFrame(dev, big), 413)).toBe("File exceeds 2097152 bytes");
    const kindMsg = "kind must be live, grid, white, black, gx0-gx7, gy0-gy7, hx, hy, px0-px7 or py0-py7";
    for (const kind of ["a", "b", "gx8", "gy", "hz", "px8", "py", "Grid", "grid ", "live,grid", "../camera"]) {
      expect(await detail(await postFrame(dev, JPEG, { kind, seq: "1" }), 400), kind).toBe(kindMsg);
    }
    expect(await detail(await postFrame(dev, JPEG, { seq: "1" }), 400)).toBe(kindMsg);
    for (const params of [{ kind: "grid" }, { kind: "grid", seq: "" }, { kind: "grid", seq: "-1" }, { kind: "grid", seq: "1.5" }]) {
      expect(await detail(await postFrame(dev, JPEG, params), 400), JSON.stringify(params)).toBe("seq must be a whole number, 0 or more");
    }
    for (const kind of media.MAP_FRAME_KINDS) expect(await env.MEDIA.head(media.mapFrameKey(dev.device_id, kind)), kind).toBeNull();
    expect((await session(dev)).frames).toBe("{}");

    const res = await postFrame(dev, JPEG, { kind: "grid", seq: "4" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    const obj = await env.MEDIA.get("map/map-1/grid.jpg");
    expect(new Uint8Array(await obj.arrayBuffer())).toEqual(JPEG);
    expect(obj.httpMetadata.contentType).toBe("image/jpeg");
    for (const kind of ["live", "gy7"]) expect((await postFrame(dev, JPEG, { kind, seq: "0" })).status, kind).toBe(200);
    const frames = JSON.parse((await session(dev)).frames);
    expect(Object.keys(frames).sort()).toEqual(["grid", "gy7", "live"]);
    expect(frames.grid).toEqual({ seq: 4, at: expect.stringMatching(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/), bytes: JPEG.length });
    expect(frames.live).toMatchObject({ seq: 0, bytes: JPEG.length });
    // the next one of a kind replaces it
    expect((await postFrame(dev, new Uint8Array([...JPEG, 0]), { kind: "grid", seq: "5" })).status).toBe(200);
    expect(JSON.parse((await session(dev)).frames).grid).toMatchObject({ seq: 5, bytes: JPEG.length + 1 });
    expect((await env.MEDIA.head("map/map-1/grid.jpg")).size).toBe(JPEG.length + 1);
    // the room camera's snapshot is another slot
    expect(await env.MEDIA.head(media.cameraKey(dev.device_id))).toBeNull();
  });

  it("media.serveMapFrame serves a frame no-store, 404 for one not there; deleteMapFrames removes every kind", async () => {
    const req = new Request(`${BASE}/devices/${dev.id}/map/frame/gy7`);
    const res = await media.serveMapFrame(req, env, dev.device_id, "gy7");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/jpeg");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(JPEG);
    await expect(media.serveMapFrame(req, env, dev.device_id, "white")).rejects.toMatchObject({ status: 404 });
    for (const kind of media.MAP_FRAME_KINDS) await media.putMapFrame(env, dev.device_id, kind, JPEG);
    await media.deleteMapFrames(env, dev.device_id);
    for (const kind of media.MAP_FRAME_KINDS) expect(await env.MEDIA.head(media.mapFrameKey(dev.device_id, kind)), kind).toBeNull();
  });

  it("the kinds are live and the calibration patterns: the numbered grid, white, black, 8 Gray-code bits, the half-cell bit and 8 fringes a side", () => {
    expect(media.MAP_FRAME_KINDS).toEqual([
      "live", "grid", "white", "black", "gx0", "gx1", "gx2", "gx3", "gx4", "gx5", "gx6", "gx7",
      "gy0", "gy1", "gy2", "gy3", "gy4", "gy5", "gy6", "gy7", "hx", "hy",
      "px0", "px1", "px2", "px3", "px4", "px5", "px6", "px7", "py0", "py1", "py2", "py3", "py4", "py5", "py6", "py7"]);
  });
});

describe("manifest map key", () => {
  it("only for a saved warp or an open session, so an unmapped projector's manifest is unchanged", async () => {
    const manifest = async () => (await sync(other)).json();
    expect(await manifest()).not.toHaveProperty("map");
    await query("UPDATE devices SET map_warp = ? WHERE id = ?", JSON.stringify(WARP), other.id);
    expect((await manifest()).map).toEqual({ warp: WARP });
    await openSession(other);
    expect((await manifest()).map).toEqual({ warp: WARP, session: true });
    await query("UPDATE devices SET map_warp = NULL WHERE id = ?", other.id); // Reset
    expect((await manifest()).map).toEqual({ session: true });
    await query("UPDATE map_sessions SET expires_at = datetime('now', '-1 second') WHERE device_id = ?", other.id);
    expect(await manifest()).not.toHaveProperty("map");
    await query("UPDATE devices SET map_warp = 'junk' WHERE id = ?", other.id);
    expect(await manifest()).not.toHaveProperty("map");
    await query("UPDATE devices SET map_warp = NULL WHERE id = ?", other.id);
  });
});

describe("sync map_supported", () => {
  it("is kept like camera_supported: 0 or 1 is stored, anything else or nothing keeps the last report", async () => {
    const row = () => one("SELECT map_supported, camera_supported FROM devices WHERE id = ?", other.id);
    expect((await row()).map_supported).toBeNull(); // never sent = unknown (an older player)
    await sync(other, { map_supported: "0" });
    expect((await row()).map_supported).toBe(0);
    for (const params of [{}, { map_supported: "" }, { map_supported: "yes" }, { map_supported: "2" }]) {
      await sync(other, params);
      expect((await row()).map_supported, JSON.stringify(params)).toBe(0);
    }
    await sync(other, { map_supported: "1", camera_supported: "0" });
    expect(await row()).toEqual({ map_supported: 1, camera_supported: 0 });
  });
});
