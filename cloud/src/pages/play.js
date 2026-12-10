// /play: what a computer opens to become a looper, in a browser or in the desktop app
// (tools/looper). The page here is only the frame: public/play.js draws the rest, plays the
// account's loop and talks to the device API with the token POST /play/register answers. A kiosk
// page, so it is built bare (no console layout, menu or app.js) and never prints a device name.
// GET /play-sw.js is its service worker, served from the root so that its scope can be /play.
import { registerDevice, VIEW_ONLY } from "../api.js";
import * as auth from "../auth.js";
import { esc, fail, html, json, jsonObject } from "../util.js";
import { MAX_DEVICE_NAME } from "./devices.js";
import { csrfInput } from "./layout.js";

// The <header class="masthead"> of public/download.html, whole.
const MASTHEAD = `<header class="masthead">
  <svg viewBox="0 0 64 64" aria-hidden="true" role="img">
    <rect width="64" height="64" fill="#000"/>
    <rect x="34" y="10" width="24" height="26" fill="#fff"/>
    <rect x="36" y="12" width="20" height="22" fill="#e8e8e8"/>
    <polygon points="12,44 34,11 34,35" fill="rgba(255,255,255,0.45)"/>
    <line x1="12" y1="44" x2="34" y2="11" stroke="rgba(255,255,255,0.8)"/>
    <line x1="12" y1="44" x2="34" y2="35" stroke="rgba(255,255,255,0.8)"/>
    <rect x="4" y="40" width="10" height="8" fill="#fff"/>
    <rect x="13" y="42" width="2" height="4" fill="#fff"/>
    <path d="M1 8 V1 H8 M56 63 H63 V56" stroke="#fff" fill="none"/>
  </svg>
  <div>
    <div class="eyebrow">MATT BROWN'S</div>
    <div class="wordmark">PROJECTION5000</div>
  </div>
</header>`;

// Who is signed in decides which of the two controls the page has: an editor or admin gets the
// name form and the session's CSRF token, anyone else the Sign in button (a viewer with the
// reason shown). play.js tells them apart by which element exists; the page carries no inline
// script, style or data attribute, which the site's CSP would block anyway. #play-setup starts
// hidden so that a computer that is already a looper never flashes this screen. Anyone signed in
// also gets a plain Sign out form: on a public computer the session would otherwise outlive a
// viewer, a failed Add or someone who walks away before naming (on this page only Add ends it).
// It sends next=/play, so the sign-in after it comes back here (contracts E21).
function playPage(ctx) {
  const viewer = ctx.user && ctx.user.role === "viewer";
  const canAdd = ctx.user && !viewer;
  return html(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${canAdd ? `<meta name="csrf-token" content="${esc(ctx.csrf)}">\n` : ""}<title>Projection5000</title>
<link rel="stylesheet" href="/static/play.css">
</head>
<body>
<main id="play-setup" class="page" hidden>
${MASTHEAD}
${canAdd ? `<form id="play-form">
<label for="play-name">Name</label>
<input id="play-name" name="name" type="text" maxlength="${MAX_DEVICE_NAME}" required autocomplete="off">
<button class="btn" type="submit">Add this computer</button>
</form>` : '<a id="play-signin" class="btn" href="/login?next=/play">Sign in</a>'}
<p id="play-error" role="alert"${viewer ? `>${esc(VIEW_ONLY)}` : " hidden>"}</p>
${ctx.user ? `<form id="play-signout" method="post" action="/logout">
${csrfInput(ctx)}
<input type="hidden" name="next" value="/play">
<button class="btn secondary" type="submit">Sign out</button>
</form>
` : ""}</main>
<div id="play-stage" hidden></div>
<script src="/static/sha256.js"></script>
<script src="/static/play.js"></script>
</body>
</html>
`);
}

const ID_CHARS = "abcdefghijklmnopqrstuvwxyz0123456789";
// Four characters that keep two computers with one name apart; they are not a secret.
// ponytail: byte % 36 makes a, b, c and d a little likelier (256 is not a multiple of 36); draw
// without the bias if the id ever has to be hard to guess.
const four = () => Array.from(crypto.getRandomValues(new Uint8Array(4)), (b) => ID_CHARS[b % ID_CHARS.length]).join("");

// {name} -> {device_id, name, token} for a NEW row of kind 'computer', owned by the signed-in
// account. The id is never the caller's to choose: it is the name as a slug (the SD flasher's
// rule, tools/flasher/firstboot.py, cut so that the whole id fits DEVICE_ID_RE) plus four random
// characters, and an id that exists, in any account, costs another draw and never a write to that
// row (registerDevice answers null): a re-registration would hand a Pi with the same name a new
// token and stop it. The 200 also ends the console session: a looper in a public room keeps its
// own device token and nothing that opens the console.
async function playRegister(ctx) {
  auth.requireRole(ctx, "editor");
  const body = await jsonObject(ctx.request);
  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (!name || [...name].length > MAX_DEVICE_NAME) fail(400, `Name must be 1-${MAX_DEVICE_NAME} characters`);
  const slug = name.normalize("NFKD").replace(/[^\x00-\x7f]/g, "").toLowerCase()
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 58).replace(/-+$/, "") || "computer";
  for (let draw = 0; draw < 5; draw++) {
    const deviceId = `${slug}-${four()}`;
    const made = await registerDevice(ctx, { deviceId, name, owner: ctx.user, kind: "computer" }, ["register_device", "register_device"]);
    if (!made) continue;
    await auth.destroySession(ctx);
    return json({ device_id: deviceId, name, token: made.token });
  }
  fail(409, "A device with that ID already exists");
}

// The asset as it is (public/play-sw.js), but never cached blind: a looper
// must find a new worker at its next start. No Service-Worker-Allowed header is needed, because a
// script at the root may take the scope /play by itself.
async function playServiceWorker(ctx) {
  const asset = await ctx.env.ASSETS.fetch(new Request(new URL("/play-sw.js", ctx.url)));
  const res = new Response(asset.body, asset);
  res.headers.set("cache-control", "no-cache");
  return res;
}

export function register(router) {
  router.get("/play", playPage);
  router.post("/play/register", playRegister);
  router.get("/play-sw.js", playServiceWorker);
}
