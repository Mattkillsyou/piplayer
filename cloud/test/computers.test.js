// Computers as loopers (migration 0021, devices.kind). POST /play/register makes a row of kind
// 'computer' and only ever makes one: a name or an id a Pi already has costs that Pi nothing. The
// device API gives a computer no Wyze login, no tunnel token and no camera upload, whatever it
// reports about itself, and stores nothing of what only a Pi has to report. The Devices page
// refuses by POST what a computer cannot do and leaves it off the card. The SD flasher
// registering a computer's id makes the row a Pi again.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import * as alerts from "../src/alerts.js";
import { DEVICE_ID_RE, MAX_NEW_DEVICES_PER_HOUR, registerDevice } from "../src/api.js";
import * as auth from "../src/auth.js";
import * as manifest from "../src/manifest.js";
import * as media from "../src/media.js";
import { BASE, Client, query } from "./helpers.js";
import { audits, detail, device, group, one, playlist, post, postJson, roles, setting } from "./pages_common.js";

const CF = { CF_API_TOKEN: "cf-test-token", CF_ACCOUNT_ID: "acct1", CF_ZONE_ID: "zone1" };
const REFUSED = "Not available for a computer";
const XSS_NAME = "<img src=x onerror=alert(1)>";
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0, 0xff, 0xd9]);

let r;
const bearer = (d) => ({ authorization: `Bearer ${d.token}` });
const sync = (d, params = {}) => SELF.fetch(`${BASE}/api/sync/${d.device_id}?${new URLSearchParams(params)}`, { headers: bearer(d) });
const cameraConfig = (d) => SELF.fetch(`${BASE}/api/camera-config/${d.device_id}`, { headers: bearer(d) });
const row = (id) => one("SELECT * FROM devices WHERE id = ?", id);
const count = async (sql, ...p) => (await one(`SELECT COUNT(*) AS n FROM ${sql}`, ...p)).n;
const banner = async (c, kind) => {
  const m = new RegExp(`<div class="alert ${kind}" role="alert">([^<]*)</div>`).exec(await (await c.get("/devices")).text());
  return m ? m[1] : null;
};
// One device's card on the Devices page, and on the Dashboard wall.
const card = (page, id) => page.split('<div class="device-row').find((s) => s.includes(` id="device-${id}">`)) ?? "";
const tile = (page, id) => page.split(/<div class="device-card(?: is-fault)?">/).find((s) => s.includes(`href="/devices#device-${id}"`)) ?? "";

// The Cloudflare secrets set and every call to its API recorded and answered by `answer`.
function cloudflareOn(answer = () => new Response("down", { status: 500 })) {
  Object.assign(env, CF);
  const calls = [];
  vi.stubGlobal("fetch", async (url, init = {}) => {
    calls.push(`${init.method || "GET"} ${new URL(String(url)).pathname}`);
    return answer();
  });
  return calls;
}
const tunnelToken = () => new Response(JSON.stringify({ success: true, errors: [], result: "eyJ-tunnel-token" }), { headers: { "content-type": "application/json" } });

// A session of its own for each registration (a 200 ends it), holding the token GET /play hands
// the page's script.
async function signedIn(username = "ed", password = "editor-pass") {
  const c = new Client();
  expect((await c.login(username, password)).status).toBe(303);
  c.token = await c.csrf("/play");
  return c;
}

// Add a computer as the editor does on /play: {id, device_id, name, token}.
async function computer(name, c = null) {
  const res = await postJson(c || await signedIn(), "/play/register", { name });
  expect(res.status).toBe(200);
  const body = await res.json();
  return { ...body, id: (await one("SELECT id FROM devices WHERE device_id = ?", body.device_id)).id };
}

// What the SD flasher holds once signed in, and its registration call.
async function operatorToken(userId) {
  const token = auth.newApiToken();
  await query("INSERT INTO api_tokens (user_id, name, token_hash) VALUES (?, 'SD Flasher on TEST-PC', ?)", userId, await auth.apiTokenHash(token));
  return token;
}
const flash = (token, body) => SELF.fetch(`${BASE}/api/operator/devices`, {
  method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
});

function upload(what, d, headers = {}) {
  const body = new FormData();
  body.append("file", new Blob([JPEG], { type: "image/jpeg" }), "shot.jpg");
  return SELF.fetch(`${BASE}/api/${what}/${d.device_id}`, { method: "POST", body, headers: { ...bearer(d), ...headers } });
}

beforeAll(async () => {
  r = await roles();
  // Who the account's camera tunnels let in: with an address known, whatever tries to make a
  // tunnel gets as far as the Cloudflare API (cloudflareOn records it).
  await setting(r.ids.editor, "alert_email", "ops@example.net");
});

// New rows are capped per hour across the site (api.js): every test starts with none counted.
beforeEach(() => query("UPDATE devices SET created_at = datetime('now', '-2 hours')"));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const k of Object.keys(CF)) delete env[k];
});

describe("migration 0021", () => {
  it("adds devices.kind: 'pi' for a row made without one, 'computer' allowed, nothing else", async () => {
    const col = (await query("PRAGMA table_info(devices)")).find((c) => c.name === "kind");
    expect([col.type, col.notnull, col.dflt_value]).toEqual(["TEXT", 1, "'pi'"]);
    // an INSERT that names no kind, as the worker from before 0021 sends every one of its own
    const old = await device("old-worker", "Old");
    expect((await row(old.id)).kind).toBe("pi");
    await query("UPDATE devices SET kind = 'computer' WHERE id = ?", old.id);
    await expect(query("UPDATE devices SET kind = 'tv' WHERE id = ?", old.id)).rejects.toThrow(/CHECK constraint failed/);
    await query("DELETE FROM devices WHERE id = ?", old.id);
  });
});

describe("POST /play/register", () => {
  it("makes a computer of the signed-in account's own, answers its token and ends the console session", async () => {
    const ed = r.ids.editor;
    const gid = await group("Windows");
    const pid = await playlist("Window loop");
    await setting(ed, "enroll_group_id", gid);
    await setting(ed, "enroll_playlist_id", pid);
    const calls = cloudflareOn();
    const c = await signedIn();
    const session = c.cookie;
    // nothing but the name is read: not a kind, not an id, not an owner
    const res = await postJson(c, "/play/register", { name: "  Front window  ", kind: "pi", device_id: "mine", owner_id: r.ids.admin, token: "x" });
    expect(res.status).toBe(200);
    expect(res.headers.get("clear-site-data")).toBeNull();
    const body = await res.json();
    expect(Object.keys(body)).toEqual(["device_id", "name", "token"]);
    expect(body.device_id).toMatch(/^front-window-[a-z0-9]{4}$/);
    expect(body.name).toBe("Front window");
    expect(body.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const made = await one("SELECT * FROM devices WHERE device_id = ?", body.device_id);
    expect(made).toMatchObject({
      name: "Front window", token: body.token, owner_id: ed, kind: "computer", camera_supported: 0, pi_model: null,
      group_id: gid, playlist_id: pid, tunnel_id: null, tunnel_hostname: null,
    });
    expect(calls).toEqual([]); // no tunnel for a computer, with the Cloudflare secrets set
    const [a] = await audits("register_device");
    expect(a).toMatchObject({ username: "ed", target_type: "device", target_id: String(made.id) });
    expect(JSON.parse(a.details)).toEqual({ device_id: body.device_id, name: "Front window", owner: "ed", group_id: gid, playlist_id: pid });
    expect(JSON.stringify(a)).not.toContain(body.token);
    // the console session is over, cookie and row: this browser keeps its device token and nothing else
    expect(c.cookie).toBeNull();
    const after = await c.get("/devices");
    expect([after.status, after.headers.get("location")]).toEqual([303, "/login"]);
    const replay = new Client();
    replay.cookie = session;
    expect((await replay.get("/devices")).status).toBe(303);
    expect((await sync(body)).status).toBe(200);
    await query("DELETE FROM account_settings WHERE user_id = ? AND key IN ('enroll_group_id', 'enroll_playlist_id')", ed);
  });

  it("the id is the name as a slug plus four characters, at most 63 in all; a name with no ASCII letter or digit is 'computer'", async () => {
    for (const [name, id] of [
      ["Café Ünïcode №7", /^cafe-unicode-no7-[a-z0-9]{4}$/],
      ["--Hello__World!!", /^hello-world-[a-z0-9]{4}$/],
      ["日本語", /^computer-[a-z0-9]{4}$/],
      ["a".repeat(120), /^a{58}-[a-z0-9]{4}$/],
      // cut at 58 characters, and the hyphen the cut ends on goes too
      ["x".repeat(57) + " " + "y".repeat(62), /^x{57}-[a-z0-9]{4}$/],
      // 120 code points, 240 UTF-16 units: the length is counted as the Devices page counts it
      ["🎬".repeat(120), /^computer-[a-z0-9]{4}$/],
    ]) {
      const pc = await computer(name);
      expect(pc.device_id, name).toMatch(id);
      expect(pc.device_id, name).toMatch(DEVICE_ID_RE);
      expect(pc.name).toBe(name);
    }
  });

  it("a viewer is refused before the body is read, nobody signed in is sent to sign in, a wrong token is refused; no row, no session ended", async () => {
    const before = await count("devices");
    expect(await detail(await postJson(r.viewer, "/play/register", { name: "Viewer PC" }), 403)).toBe("requires editor role");
    const junk = await r.viewer.fetch("/play/register", { method: "POST", body: "{", headers: { "content-type": "application/json", "X-CSRF-Token": r.viewer.token } });
    expect(await detail(junk, 403)).toBe("requires editor role");
    const anon = await new Client().postJson("/play/register", { name: "Nobody" });
    expect([anon.status, anon.headers.get("location")]).toEqual([303, "/login?expired=1"]);
    expect(await detail(await r.editor.postJson("/play/register", { name: "No token" }), 403)).toBe("CSRF token missing or invalid");
    expect(await detail(await r.editor.postJson("/play/register", { name: "Bad token" }, { "X-CSRF-Token": "wrong" }), 403)).toBe("CSRF token missing or invalid");
    expect(await count("devices")).toBe(before);
    for (const c of [r.viewer, r.editor]) expect((await c.get("/devices")).status).toBe(200);
  });

  it("400 for a body that is not a JSON object and for a name that is not 1-120 characters; the session goes on", async () => {
    const before = await count("devices");
    for (const body of [[], "Front window", null, 7]) {
      expect(await detail(await postJson(r.editor, "/play/register", body), 400), JSON.stringify(body)).toBe("body must be a JSON object");
    }
    for (const name of [undefined, null, 7, ["Front window"], "", " \t\n ", "x".repeat(121)]) {
      expect(await detail(await postJson(r.editor, "/play/register", { name }), 400), JSON.stringify(name)).toBe("Name must be 1-120 characters");
    }
    expect(await count("devices")).toBe(before);
    expect((await r.editor.get("/devices")).status).toBe(200);
  });

  it("a Pi's name, and an id draw that lands on a Pi's id, leave the Pi's row and token as they were", async () => {
    // "Front window" as the SD flasher names a Pi; then the two ids the forced draws below make:
    // this account's own Pi (the row a re-registration would hand a new token) and another account's.
    const pis = [
      await device("front-window", "Front window", { playlist_id: await playlist("Pi loop"), pi_model: "Raspberry Pi 4 Model B", camera_supported: 1 }),
      await device("front-window-aaaa", "Front window"),
      await device("front-window-bbbb", "Front window", { owner_id: r.ids.admin }),
    ];
    const rows = () => Promise.all(pis.map((p) => row(p.id)));
    const before = await rows();

    const beside = await computer("Front window");
    expect(beside.device_id).toMatch(/^front-window-[a-z0-9]{4}$/);
    expect(await rows()).toEqual(before);

    // Four equal bytes spell one letter four times: the first draw is "aaaa", the second "bbbb", the third "cccc".
    const real = crypto.getRandomValues.bind(crypto);
    let draws = 0;
    const random = vi.spyOn(crypto, "getRandomValues").mockImplementation((a) => (a.length === 4 ? a.fill(draws++) : real(a)));
    expect((await computer("Front window")).device_id).toBe("front-window-cccc");
    expect(draws).toBe(3);
    expect(await rows()).toEqual(before);

    // Five draws in a row all taken: 409, nothing written, the session goes on.
    draws = 0;
    random.mockImplementation((a) => (a.length === 4 ? (draws++, a.fill(0)) : real(a)));
    const c = await signedIn();
    const n = await count("devices");
    const logged = (await audits("register_device")).length;
    expect(await detail(await postJson(c, "/play/register", { name: "Front window" }), 409)).toBe("A device with that ID already exists");
    expect(draws).toBe(5);
    expect(await count("devices")).toBe(n);
    expect((await audits("register_device")).length).toBe(logged);
    expect((await c.get("/devices")).status).toBe(200);
    expect(await rows()).toEqual(before);
    random.mockRestore();
    for (const p of pis) expect((await sync(p)).status, p.device_id).toBe(200);
  });

  it("two registrations that draw the same id at once make one row with one token", async () => {
    const owner = { id: r.ids.editor, username: "ed", role: "editor" };
    const draw = () => registerDevice({ env, user: owner }, { deviceId: "same-draw-k3x9", name: "Same draw", owner, kind: "computer" }, ["register_device", "register_device"]);
    const made = (await Promise.all([draw(), draw()])).filter(Boolean);
    expect(made.length).toBe(1);
    expect(await query("SELECT id, token, kind FROM devices WHERE device_id = 'same-draw-k3x9'")).toEqual([{ id: made[0].id, token: made[0].token, kind: "computer" }]);
    // and once the row is there, a third draw of that id writes nothing either
    expect(await draw()).toBeNull();
    expect((await row(made[0].id)).token).toBe(made[0].token);
  });

  it("the hourly cap on new rows answers 429 with Retry-After, and the session goes on", async () => {
    for (let i = 0; i < MAX_NEW_DEVICES_PER_HOUR; i++) await device(`cap-${i}`, "x");
    try {
      const c = await signedIn();
      const capped = await postJson(c, "/play/register", { name: "One too many" });
      expect(await detail(capped, 429)).toBe("Too many new projectors enrolled in the last hour; try again later");
      expect(capped.headers.get("retry-after")).toBe("3600");
      expect(await count("devices WHERE name = 'One too many'")).toBe(0);
      expect((await c.get("/devices")).status).toBe(200);
    } finally {
      await query("DELETE FROM devices WHERE device_id LIKE 'cap-%'");
    }
  });
});

describe("the device API for a computer", () => {
  it("no Wyze login and no tunnel token, before and after a sync that reports camera_supported=1", async () => {
    expect((await post(r.editor, "/settings/wyze", { wyze_email: "ops@example.com", wyze_password: "hunter2!" })).status).toBe(303);
    const version = Number((await one("SELECT value FROM account_settings WHERE user_id = ? AND key = 'camera_config_version'", r.ids.editor)).value);
    const pc = await computer("Bar screen");
    const pi = await device("bar-pi", "Bar Pi");
    // the same tunnel on both rows, and the computer's row says wyze outright, as only an older worker or a D1 edit could have written it
    await query("UPDATE devices SET tunnel_id = 'tun-9', tunnel_hostname = 'bar-cam.photogen5000.com' WHERE id IN (?, ?)", pc.id, pi.id);
    await query("UPDATE devices SET camera_source = 'wyze' WHERE id = ?", pc.id);
    const calls = cloudflareOn(tunnelToken);
    const none = async () => {
      expect(await (await cameraConfig(pc)).json()).toEqual({ source: "none", version });
      const m = await (await sync(pc)).json();
      expect(m.tunnel).toBeNull();
      expect(calls).toEqual([]); // its tunnel token is not even fetched
      return m;
    };
    await none();
    // what a computer says about itself changes nothing: not its camera flag, not its kind
    const told = await sync(pc, { camera_supported: "1", pi_model: "Raspberry Pi 5", kind: "pi", player_status: "playing" });
    expect(told.status).toBe(200);
    expect((await told.json()).tunnel).toBeNull();
    expect(await row(pc.id)).toMatchObject({ kind: "computer", camera_supported: 0, pi_model: "Raspberry Pi 5", player_status: "playing" });
    const m = await none();
    // nor does the column itself, were it ever 1
    await query("UPDATE devices SET camera_supported = 1 WHERE id = ?", pc.id);
    await none();
    expect((await audits("camera_config_fetched")).filter((a) => a.target_id === String(pc.id)).map((a) => JSON.parse(a.details).source)).toEqual(["none"]);

    // the Pi beside it, same account and same tunnel, gets both: the fixture is live
    const piManifest = await (await sync(pi, { camera_supported: "1" })).json();
    expect(piManifest.tunnel).toEqual({ token: "eyJ-tunnel-token", hostname: "bar-cam.photogen5000.com" });
    expect(calls).toEqual(["GET /client/v4/accounts/acct1/cfd_tunnel/tun-9/token"]);
    expect(await (await cameraConfig(pi)).json()).toMatchObject({ source: "wyze", wyze: { email: "ops@example.com", password: "hunter2!" } });
    // and the computer's manifest has a Pi's keys, no more and no fewer
    expect(Object.keys(m)).toEqual(Object.keys(piManifest));
    await post(r.editor, "/settings/wyze/clear");
  });

  it("what only a Pi has is not stored from a computer's sync and opens no alert; the same report from a Pi is stored", async () => {
    // both in the admin's account, which has no alert channel: the alert check below sends nothing
    const pc = await computer("Stage screen", await signedIn("admin", "test1234"));
    const pi = await device("stage-pi", "Stage Pi", { owner_id: r.ids.admin });
    const report = {
      camera_error: "no camera found", projector_state: "on", projector_error: "RM4 not found", decode_mode: "software",
      update_status: JSON.stringify({ ref: "v9.9.9", finished: "2026-12-08T10:00:00Z", ok: false, message: "pip failed" }),
      sync_error: "reel.mov would not play", // a computer's own to report, as a Pi's is
    };
    const held = (d) => one(`SELECT camera_error, projector_power_state, projector_error, decode_mode,
                                    last_update_at, last_update_ok, last_update_message, last_update_ref FROM devices WHERE id = ?`, d.id);
    const open = async (d) => (await query("SELECT kind FROM alerts WHERE device_id = ? AND closed_at IS NULL ORDER BY kind", d.id)).map((a) => a.kind);
    const before = await held(pc);
    expect((await sync(pc, report)).status).toBe(200);
    expect(await held(pc)).toEqual(before);
    expect((await sync(pi, report)).status).toBe(200);
    expect(await held(pi)).toEqual({
      camera_error: "no camera found", projector_power_state: "on", projector_error: "RM4 not found", decode_mode: "software",
      last_update_at: "2026-12-08 10:00:00", last_update_ok: 0, last_update_message: "pip failed", last_update_ref: "v9.9.9",
    });
    expect((await audits("device_update_reported")).map((a) => a.target_id)).toEqual([String(pi.id)]);
    // the alert check: neither camera-error, projector-error nor update-failed for the computer
    await alerts.evaluate(env);
    expect(await open(pc)).toEqual(["sync-error"]);
    expect(await open(pi)).toEqual(["camera-error", "projector-error", "sync-error", "update-failed"]);
    await query("DELETE FROM alerts");
  });

  it("a camera snapshot is refused before a byte is read; a screenshot is taken as from a Pi", async () => {
    const pc = await computer("Hall screen");
    const pi = await device("hall-pi", "Hall Pi");
    for (const res of [
      await upload("camera", pc),
      // not even an upload: a Pi's token gets 400 for this body, a computer's the refusal
      await SELF.fetch(`${BASE}/api/camera/${pc.device_id}`, { method: "POST", body: "not a picture", headers: { ...bearer(pc), "content-type": "text/plain" } }),
    ]) {
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ detail: REFUSED });
    }
    expect(await env.MEDIA.head(media.cameraKey(pc.device_id))).toBeNull();
    expect((await row(pc.id)).last_camera_at).toBeNull();
    // the token is still checked first
    expect(await detail(await upload("camera", { device_id: pc.device_id, token: pi.token }), 403)).toBe("Token does not match device id");
    expect(await detail(await SELF.fetch(`${BASE}/api/camera/${pc.device_id}`, { method: "POST" }), 401)).toBe("Missing bearer token");
    expect((await upload("camera", pi)).status).toBe(200);

    const shot = await upload("screenshots", pc);
    expect([shot.status, await shot.json()]).toEqual([200, { ok: true, size_bytes: JPEG.length }]);
    expect(await env.MEDIA.head(media.screenshotKey(pc.device_id))).not.toBeNull();
  });

  it("the SD flasher registering a computer's id makes the row a Pi again and the computer's token dead", async () => {
    const pc = await computer("Lobby screen");
    const token = await operatorToken(r.ids.editor);
    const calls = cloudflareOn();
    const res = await flash(token, { device_id: pc.device_id, name: "Lobby Pi", pi_model: "Raspberry Pi 5 Model B" });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ device_id: pc.device_id, created: false, owner: "ed" });
    expect(body.token).not.toBe(pc.token);
    expect(await row(pc.id)).toMatchObject({ kind: "pi", camera_supported: null, token: body.token, name: "Lobby Pi", pi_model: "Raspberry Pi 5 Model B", owner_id: r.ids.editor });
    expect(calls.length).toBeGreaterThan(0); // a Pi row without a tunnel is given one, as ever
    expect(await detail(await sync(pc), 401)).toBe("Invalid device token");
    // a Pi from here on: what it reports about its camera is stored
    const card = { device_id: pc.device_id, token: body.token };
    expect((await sync(card, { camera_supported: "1" })).status).toBe(200);
    expect((await row(pc.id)).camera_supported).toBe(1);

    // a row that was a Pi all along keeps what it reported
    const zero = await device("zero-w", "Zero", { camera_supported: 0 });
    expect((await flash(token, { device_id: "zero-w", name: "Zero" })).status).toBe(200);
    expect(await row(zero.id)).toMatchObject({ kind: "pi", camera_supported: 0 });
  });
});

describe("the Devices page for a computer", () => {
  // Every request a computer's row refuses, each with a body a Pi's row accepts.
  const piOnly = (id) => [
    ...["reboot", "update-player", "update-os", "update-all", "projector-on", "projector-off", ...manifest.IR_CODE_NAMES.map((n) => `ir-learn:${n}`)]
      .map((command) => [`/devices/${id}/command`, { command }]),
    [`/devices/${id}/projector`, { projector_control: "cec", projector_power_mode: "auto", broadlink_host: "192.168.1.40" }],
    [`/devices/${id}/camera-url`, { camera_live_url: "https://cam.example.com/" }],
    [`/devices/${id}/camera-url`, { camera_live_url: "" }],
    [`/devices/${id}/camera-source`, { camera_source: "none" }],
    [`/devices/${id}/tunnel`, {}],
    [`/devices/${id}/regen-token`, {}],
  ];

  it("what a computer cannot do is refused by POST: 400 for its account and for an admin, and nothing changes", async () => {
    const pc = await computer("Shop screen");
    const pi = await device("shop-pi", "Shop Pi");
    const theirs = await device("admin-screen", "Admin screen", { owner_id: r.ids.admin, kind: "computer" });
    const before = await row(pc.id);
    const calls = cloudflareOn();
    for (const [path, fields] of piOnly(pc.id)) {
      const what = `${path} ${JSON.stringify(fields)}`;
      expect(await detail(await post(r.editor, path, fields), 400), what).toBe(REFUSED);
      expect(await detail(await post(r.admin, path, fields), 400), `admin ${what}`).toBe(REFUSED);
      expect(await detail(await post(r.viewer, path, fields), 403), `viewer ${what}`).toBe("requires editor role");
    }
    // a row the caller may not see is still a 404
    for (const [path, fields] of piOnly(theirs.id)) expect(await detail(await post(r.editor, path, fields), 404), path).toBe("Device not found");
    expect(calls).toEqual([]);
    expect(await row(pc.id)).toEqual(before);
    expect(await count("device_commands WHERE device_id IN (?, ?)", pc.id, theirs.id)).toBe(0);
    // what each handler checks before it loads the row still comes first
    expect(await detail(await post(r.editor, `/devices/${pc.id}/command`, { command: "explode" }), 400)).toBe("unknown command");
    expect(await detail(await post(r.editor, `/devices/${pc.id}/camera-url`, { camera_live_url: "http://cam.example.com/" }), 400)).toBe("The camera live URL must be an https:// address");
    // and what it checks once it has the row comes after: a Pi's row is asked for the stream address here
    expect(await detail(await post(r.editor, `/devices/${pc.id}/camera-source`, { camera_source: "rtsp" }), 400)).toBe(REFUSED);
    expect(await detail(await post(r.editor, `/devices/${pc.id}/camera-source`, { camera_source: "rtsp", camera_rtsp_url: "http://cam.example.com/" }), 400)).toBe(REFUSED); // and here told that it must start with rtsp://

    // the same requests on a Pi's row all go through: the 400s above are the computer's alone
    for (const [path, fields] of piOnly(pi.id)) expect((await post(r.editor, path, fields)).status, `pi ${path} ${JSON.stringify(fields)}`).toBe(303);
    expect(calls.length).toBeGreaterThan(0); // the Pi's tunnel was asked for

    // without the Cloudflare secrets /tunnel says so first, for every id, as it always has
    for (const k of Object.keys(CF)) delete env[k];
    expect(await detail(await post(r.editor, `/devices/${pc.id}/tunnel`), 400)).toBe("automatic tunnels are not configured (CF_API_TOKEN, CF_ACCOUNT_ID, CF_ZONE_ID not set)");
  });

  it("the Map is a Pi's: its six changes are refused for a computer, and so is its poll; nothing changes", async () => {
    const pc = await computer("Map screen");
    const before = await row(pc.id);
    const changes = [["start", {}], ["keepalive", {}], ["stop", {}], ["calibrate", {}], ["warp", { warp: null }], ["calibration", { calibration: { pairs: [] } }]];
    for (const [path, body] of changes) {
      for (const [who, c] of [["editor", r.editor], ["admin", r.admin]]) {
        expect(await detail(await postJson(c, `/devices/${pc.id}/map/${path}`, body), 400), `${who} ${path}`).toBe(REFUSED);
      }
    }
    expect(await row(pc.id)).toEqual(before);
    expect(await count("map_sessions WHERE device_id = ?", pc.id)).toBe(0);
    const poll = await SELF.fetch(`${BASE}/api/map/${pc.device_id}`, { headers: bearer(pc) });
    expect([poll.status, await poll.json()]).toEqual([403, { detail: REFUSED }]);
    // a Pi's row takes the same requests
    const pi = await device("map-pi", "Map Pi");
    for (const [path, body] of changes) expect((await postJson(r.editor, `/devices/${pi.id}/map/${path}`, body)).status, `pi ${path}`).not.toBe(400);
  });

  it("Resync and Restart playback are queued and handed over, and the notice speaks of the computer; the rest of the card's actions work", async () => {
    const pc = await computer("Cafe screen");
    expect((await sync(pc, { player_status: "playing" })).status).toBe(200); // it has just checked in
    for (const [command, label] of [["force-sync", "Resync"], ["restart-mpv", "Restart playback"]]) {
      expect((await post(r.editor, `/devices/${pc.id}/command`, { command })).status).toBe(303);
      expect(await banner(r.editor, "ok")).toBe(`${label} queued for Cafe screen; the computer picks it up on its next check-in.`);
    }
    expect((await post(r.editor, `/devices/${pc.id}/command`, { command: "force-sync" })).status).toBe(303);
    expect(await banner(r.editor, "warn")).toBe("Resync is already waiting for Cafe screen; the computer picks it up on its next check-in.");
    expect((await (await sync(pc)).json()).commands.map((c) => c.command)).toEqual(["force-sync", "restart-mpv"]);

    const pid = await playlist("Cafe loop");
    const gid = await group("Cafe");
    for (const [path, fields] of [
      ["rename", { name: "Cafe screen 2" }], ["assign", { playlist_id: String(pid) }], ["group", { group_id: String(gid) }],
      ["alerts", { paused: "1" }], ["command/cancel", {}],
    ]) expect((await post(r.editor, `/devices/${pc.id}/${path}`, fields)).status, path).toBe(303);
    expect(await row(pc.id)).toMatchObject({ name: "Cafe screen 2", playlist_id: pid, group_id: gid, alerts_paused: 1, kind: "computer" });
    expect((await r.editor.get(`/devices/${pc.id}/schedule`)).status).toBe(200);
    expect(await detail(await r.editor.get(`/devices/${pc.id}/camera`), 404)).toBe("no camera snapshot yet");
    expect((await post(r.admin, `/devices/${pc.id}/owner`, { owner_id: String(r.ids.editor) })).status).toBe(303);
    expect((await post(r.editor, `/devices/${pc.id}/delete`)).status).toBe(303);
    expect(await detail(await sync(pc), 401)).toBe("Invalid device token");
  });

  // An admin takes the editor's row into the admin's own account: where the answer lands, the notice that follows, and the old token is dead.
  const handOver = async (d, lands) => {
    const res = await post(r.admin, `/devices/${d.id}/owner`, { owner_id: String(r.ids.admin) });
    expect([res.status, res.headers.get("location")]).toEqual([303, lands]);
    expect(await detail(await sync(d), 401)).toBe("Invalid device token");
    return banner(r.admin, "ok");
  };

  it("a computer handed to another account: the notice says what is left to do, delete the card and add the computer again, and lands on that card", async () => {
    const pc = await computer("Foyer screen");
    expect(await handOver(pc, `/devices#device-${pc.id}`)).toBe("Owner changed. The computer is signed out: delete this card and add the computer again from its sign-in screen.");
  });

  it("a Pi handed to another account: the notice is what it was, at the top of the page", async () => {
    expect(await handOver(await device("foyer-pi", "Foyer Pi"), "/devices"))
      .toBe("Owner changed. The projector is signed out and its camera settings, screenshot, snapshot and projection map are cleared: its new account installs the new token from Token / install (or flashes a new card).");
  });

  it("Update all players skips computers: none gets the command, none counts as not checking in", async () => {
    await query("DELETE FROM devices");
    const pc = await computer("Never seen screen"); // never checks in below
    expect(await (await r.editor.get("/devices")).text()).not.toContain('action="/devices/update-all"'); // nothing here to update
    expect((await post(r.editor, "/devices/update-all", { command: "update-player" })).status).toBe(303);
    expect(await banner(r.editor, "warn")).toContain("Nothing new to queue");
    const pi = await device("den-pi", "Den Pi");
    expect((await sync(pi)).status).toBe(200);
    expect(await (await r.editor.get("/devices")).text()).toContain('action="/devices/update-all"');
    expect((await post(r.editor, "/devices/update-all", { command: "update-player" })).status).toBe(303);
    expect(await banner(r.editor, "ok")).toBe("Update queued for 1 device.");
    expect(await query("SELECT device_id, command FROM device_commands")).toEqual([{ device_id: pi.id, command: "update-player" }]);
    expect(await count("device_commands WHERE device_id = ?", pc.id)).toBe(0);
  });

  it("its card keeps Resync, Restart playback, rename, playlist, group, schedule, alerts, owner and delete, in a computer's words, and has nothing else; the name is escaped", async () => {
    await query("DELETE FROM devices");
    const pc = await computer(XSS_NAME);
    expect(pc.device_id).toMatch(/^img-src-x-onerror-alert-1-[a-z0-9]{4}$/);
    const pi = await device("wall-pi", "Wall Pi");
    const escaped = "&lt;img src=x onerror=alert(1)&gt;";
    for (const [who, c] of [["editor", r.editor], ["admin", r.admin]]) {
      const page = await (await c.get("/devices")).text();
      expect(page, who).not.toContain(XSS_NAME);
      const mine = card(page, pc.id);
      expect(mine, who).toContain(`<span class="device-name">${escaped}</span>`);
      for (const kept of [
        'title="Tell the computer to re-sync from the CMS now">Resync</button>',
        'title="Restart the video player on the computer">Restart playback</button>',
        `data-confirm="Restart playback on ${escaped}? The screen goes blank for a few seconds."`,
        `action="/devices/${pc.id}/rename"`, `href="/devices/${pc.id}/schedule"`, `action="/devices/${pc.id}/alerts"`,
        `<form method="post" action="/devices/${pc.id}/delete" class="inline" data-confirm="Delete device ${escaped}? Its schedule rules, command history and alerts go with it; the computer stops playing and goes back to its sign-in screen.">`,
      ]) expect(mine, `${who}: ${kept}`).toContain(kept);
      for (const gone of [
        "camera-block", "projector-block", "Reboot", "Update player", "Update OS", "Update all", "Token / install", "New token", "install-player.sh",
        pc.token, 'value="reboot"', 'value="update-', 'value="projector-', "ir-learn", "/camera-source", "/camera-url", "/tunnel", "/projector", "/regen-token", "the Pi",
        `/devices/${pc.id}/map`, "Map needs",
      ]) expect(mine, `${who}: ${gone}`).not.toContain(gone);
      // the Pi's card beside it has all of it still
      const its = card(page, pi.id);
      for (const kept of ["camera-block", "projector-block", ">Reboot Pi</button>", ">Update player</button>", `action="/devices/${pi.id}/camera-source"`, `action="/devices/${pi.id}/projector"`, `href="/devices/${pi.id}/map"`,
        'title="Tell the Pi to re-sync from the CMS now">Resync</button>', "the Pi keeps playing what it has until it is re-flashed."]) expect(its, `${who}: ${kept}`).toContain(kept);
    }
    // the playlist and group selects are its own account's; the owner select is an admin's
    const editors = card(await (await r.editor.get("/devices")).text(), pc.id);
    for (const kept of [`action="/devices/${pc.id}/assign"`, `action="/devices/${pc.id}/group"`]) expect(editors).toContain(kept);
    expect(card(await (await r.editor.get("/devices")).text(), pi.id)).toContain("Token / install");
    expect(card(await (await r.admin.get("/devices")).text(), pc.id)).toContain(`action="/devices/${pc.id}/owner"`);
    // a viewer's card is read-only, as a Pi's is: its two selects are disabled and there is nothing to press
    await query("UPDATE devices SET owner_id = ? WHERE id = ?", r.ids.viewer, pc.id);
    const viewers = card(await (await r.viewer.get("/devices")).text(), pc.id);
    expect(viewers).toContain(escaped);
    expect(viewers).toContain("Viewer access: read-only.");
    expect(viewers.match(/<select [^>]*>/g)).toEqual(['<select name="group_id" data-autosubmit disabled>', '<select name="playlist_id" data-autosubmit disabled>']);
    for (const gone of ["camera-block", "projector-block", "<button", "<input type=\"text\""]) expect(viewers).not.toContain(gone);
    await query("UPDATE devices SET owner_id = ? WHERE id = ?", r.ids.editor, pc.id);

    // the Dashboard: Resync and no Reboot
    const wall = await (await r.editor.get("/dashboard")).text();
    expect(wall).not.toContain(XSS_NAME);
    const mine = tile(wall, pc.id);
    expect(mine).toContain(`<a href="/devices#device-${pc.id}">${escaped}</a>`);
    expect(mine).toContain('value="force-sync"');
    expect(mine).not.toContain("Reboot");
    expect(tile(wall, pi.id)).toContain(`data-confirm="Reboot Wall Pi?"`);
  });
});
