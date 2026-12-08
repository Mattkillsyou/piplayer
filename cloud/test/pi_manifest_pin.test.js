// A Raspberry Pi's sync answer, byte for byte. The two texts below were captured from the server
// as it was before a devices row had a kind (migration 0021, computers as loopers), for the
// account this file seeds: a scheduled playlist of a picture, a video and a GIF, a queued command,
// a projector on a Broadlink, decoder and render overrides, and a tunnel. Giving devices a kind
// must not move a byte of what a Pi reads, so a change here is a change to every installed player.
// server_time is the clock: it alone is replaced before the comparison.
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { BASE, query } from "./helpers.js";
import { device, group, ins, media, playlist, roles, setting } from "./pages_common.js";

const CF = { CF_API_TOKEN: "cf-test-token", CF_ACCOUNT_ID: "acct1", CF_ZONE_ID: "zone1" };
const SETTINGS = {
  timezone: "America/Los_Angeles", screenshot_interval: 45, camera_interval: 90, default_image_duration: 8,
  player_release: "v1.4.2", auto_update: "nightly", auto_update_window: "02:00-04:00", camera_config_version: 7,
};
// What a Pi 4 reports about itself on every sync (player/player/sync.py).
const REPORT = {
  player_status: "playing", current_position: "1", current_filename: "2_reel.mp4", player_version: "1.4.2",
  sync_error: "", pi_model: "Raspberry Pi 4 Model B Rev 1.5", camera_supported: "1", decode_mode: "v4l2m2m-copy",
};

// The answer up to its last key; the two tests end it with the tunnel block each expects.
const ANSWER = [
  '{"device":{"id":"lobby-pi","name":"Lobby Pi"},',
  '"playlist":{"id":4,"name":"Lobby loop","updated_at":"2026-12-01 18:30:00","source":"schedule:Opening hours",',
  '"hash":"sha256:d8064f1acfc2e399546907831d597f0bbccb8542c9cf52172802664e04b8852b","items":[',
  `{"position":0,"filename":"2_welcome.png","sha256":"${"a".repeat(64)}","size_bytes":482113,"media_type":"image",`,
  '"natural_duration_seconds":null,"effective_duration_seconds":8.0,"url":"http://piplayer.test/api/media/2_welcome.png"},',
  `{"position":1,"filename":"2_reel.mp4","sha256":"${"b".repeat(64)}","size_bytes":73400320,"media_type":"video",`,
  '"natural_duration_seconds":92.5,"effective_duration_seconds":null,"url":"http://piplayer.test/api/media/2_reel.mp4"},',
  `{"position":2,"filename":"2_spin.gif","sha256":"${"c".repeat(64)}","size_bytes":1048576,"media_type":"video",`,
  '"natural_duration_seconds":2.4,"effective_duration_seconds":12.0,"url":"http://piplayer.test/api/media/2_spin.gif"}]},',
  '"next_rule":null,"commands":[{"id":1,"command":"restart-mpv","issued_at":"2026-12-01 18:45:10"}],',
  '"screenshot_interval_seconds":45,"camera_interval_seconds":90,"server_time":"CLOCK",',
  '"update":{"release":"v1.4.2","auto":"nightly","window":"02:00-04:00"},"camera_config_version":7,',
  '"projector":{"control":"broadlink","mode":"auto","want":"on","codes":{"power_on":"JgBQAAABKZMUERQRFDYUERQRFBEUERQRFDYUNhQ=",',
  '"power_off":"JgBQAAABKZMUERQRFDYUERQRFBEUERQRFBEUNhQ="},"broadlink_host":"192.168.1.40"},',
  '"mpv":{"hwdec":"v4l2m2m-copy","profile":"fast"},"tunnel":',
].join("");

let pi;
const sync = async (params) => {
  const res = await SELF.fetch(`${BASE}/api/sync/${pi.device_id}?${new URLSearchParams(params)}`, { headers: { authorization: `Bearer ${pi.token}` } });
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toBe("application/json");
  return (await res.text()).replace(/"server_time":"[^"]*"/, '"server_time":"CLOCK"');
};

beforeAll(async () => {
  const ed = (await roles()).ids.editor;
  for (const [key, value] of Object.entries(SETTINGS)) await setting(ed, key, value);
  const pid = await playlist("Lobby loop");
  await query("UPDATE playlists SET updated_at = '2026-12-01 18:30:00' WHERE id = ?", pid);
  const files = [
    [await media("welcome.png", "image", { filename: "2_welcome.png", size: 482113, sha256: "a".repeat(64) }), null],
    [await media("reel.mp4", "video", { filename: "2_reel.mp4", size: 73400320, duration: 92.5, sha256: "b".repeat(64) }), null],
    [await media("spin.gif", "video", { filename: "2_spin.gif", size: 1048576, duration: 2.4, sha256: "c".repeat(64) }), 12],
  ];
  for (const [i, [mid, override]] of files.entries()) {
    await ins("INSERT INTO playlist_items (playlist_id, media_id, position, duration_override_seconds) VALUES (?, ?, ?, ?)", pid, mid, i, override);
  }
  pi = await device("lobby-pi", "Lobby Pi", {
    group_id: await group("Lobby"), projector_control: "broadlink", projector_power_mode: "auto",
    projector_ir_codes: JSON.stringify({ power_on: "JgBQAAABKZMUERQRFDYUERQRFBEUERQRFDYUNhQ=", power_off: "JgBQAAABKZMUERQRFDYUERQRFBEUERQRFBEUNhQ=" }),
    broadlink_host: "192.168.1.40", mpv_hwdec: "v4l2m2m-copy", mpv_profile: "fast",
    tunnel_id: "tun-9", tunnel_hostname: "lobby-pi-cam.photogen5000.com",
  });
  await ins("INSERT INTO device_schedules (device_id, playlist_id, name, priority) VALUES (?, ?, 'Opening hours', 5)", pi.id, pid);
  await ins("INSERT INTO device_commands (device_id, command, issued_at) VALUES (?, 'restart-mpv', '2026-12-01 18:45:10')", pi.id);
});

afterEach(() => {
  vi.unstubAllGlobals();
  for (const k of Object.keys(CF)) delete env[k];
});

describe("a Pi's sync answer is byte for byte what it was before devices.kind", () => {
  it("with the tunnel feature on: the answer carries the tunnel token", async () => {
    Object.assign(env, CF);
    // The one Cloudflare call a sync makes: the tunnel's connector token (cloudflare.tunnelToken).
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ success: true, errors: [], result: "eyJ-token-for-tun-9" }), { headers: { "content-type": "application/json" } }));
    expect(await sync(REPORT)).toBe(ANSWER + '{"token":"eyJ-token-for-tun-9","hostname":"lobby-pi-cam.photogen5000.com"}}');
  });

  it("with the tunnel feature off, and from a player that reports nothing about itself", async () => {
    expect(await sync({})).toBe(ANSWER + "null}");
  });
});
