// The computer looper's pages: GET /play (what a computer opens to become a looper, in its three
// states), GET /play-sw.js (its service worker, served from the root so its scope can be /play)
// and GET /looper (the downloads and first-open steps) with its menu entry and the one download
// that comes through this site (GET /looper/Projection5000-Looper-mac-intel-old.dmg). What POST
// /play/register does is in computers.test.js; the page's own script and styles are not needed here.
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:workers";
import { Client } from "./helpers.js";
import { roles } from "./pages_common.js";

let r;
let masthead;
const assets = env.ASSETS;

// The page line for line: the csrf line and the form for an editor or admin, the Sign in button
// for anyone else, for a viewer the reason shown, and for anyone signed in the Sign out form with
// the session's token (`session`). `masthead` is public/download.html's own.
const playPage = ({ csrf = null, viewer = false, session = csrf } = {}) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${csrf ? `<meta name="csrf-token" content="${csrf}">` : ""}
<title>Projection5000</title>
<link rel="stylesheet" href="/static/play.css">
</head>
<body>
<main id="play-setup" class="page" hidden>
${masthead}
${csrf ? `<form id="play-form">
<label for="play-name">Name</label>
<input id="play-name" name="name" type="text" maxlength="120" required autocomplete="off">
<button class="btn" type="submit">Add this computer</button>
</form>` : '<a id="play-signin" class="btn" href="/login?next=/play">Sign in</a>'}
<p id="play-error" role="alert"${viewer ? ">This account can only view; ask an admin to make it an editor" : " hidden>"}</p>
${session ? `<form id="play-signout" method="post" action="/logout">
<input type="hidden" name="csrf_token" value="${session}">
<input type="hidden" name="next" value="/play">
<button class="btn secondary" type="submit">Sign out</button>
</form>` : ""}
</main>
<div id="play-stage" hidden></div>
<script src="/static/sha256.js"></script>
<script src="/static/play.js"></script>
</body>
</html>`;
// Indentation and empty lines are not part of the page.
const lines = (s) => s.split("\n").map((l) => l.trim()).filter(Boolean).join("\n");

beforeAll(async () => {
  // Before the first account exists every page, these too, sends the visitor to /setup.
  for (const p of ["/play", "/play-sw.js", "/looper"]) {
    const res = await new Client().get(p);
    expect([res.status, res.headers.get("location")], p).toEqual([303, "/setup"]);
  }
  r = await roles();
  masthead = /<header class="masthead">[\s\S]*?<\/header>/.exec(await (await new Client().get("/")).text())[0];
});

afterEach(() => {
  env.ASSETS = assets;
  vi.restoreAllMocks();
});

describe("GET /play", () => {
  it("nobody signed in: the Sign in button back to /play, no form, no token, no session started", async () => {
    const res = await new Client().get("/play");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("content-security-policy")).toContain("default-src 'self'");
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(lines(await res.text())).toBe(lines(playPage()));
  });

  it("a viewer: the Sign in button and the reason, shown, and Sign out", async () => {
    const res = await r.viewer.get("/play");
    expect(res.status).toBe(200);
    expect(lines(await res.text())).toBe(lines(playPage({ viewer: true, session: r.viewer.token })));
  });

  it("an editor or an admin: the name form and the session's CSRF token, and Sign out", async () => {
    for (const role of ["editor", "admin"]) {
      const res = await r[role].get("/play");
      expect(res.status, role).toBe(200);
      expect(lines(await res.text()), role).toBe(lines(playPage({ csrf: r[role].token })));
    }
  });

  it("the page has the masthead whole and nothing the site's CSP would block: no inline script or style", async () => {
    expect(masthead).toContain('<div class="wordmark">PROJECTION5000</div>');
    const page = await (await r.editor.get("/play")).text();
    expect(page).not.toMatch(/<style|style=|<script(?![^>]*\bsrc=)|\bon[a-z]+=|data-/);
  });

  it("Sign in leads back to /play, now with the form", async () => {
    const c = new Client();
    const csrf_token = await c.csrf("/login?next=/play");
    const res = await c.post("/login", { username: "ed", password: "editor-pass", csrf_token, next: "/play" });
    expect([res.status, res.headers.get("location")]).toEqual([303, "/play"]);
    expect(await (await c.get("/play")).text()).toContain('<form id="play-form">');
  });

  it("Sign out ends the session with the page's own form, no script needed, a viewer's too, and the sign-in after it comes back to /play (contracts E21)", async () => {
    for (const [username, password] of [["ed", "editor-pass"], ["vw", "viewer-pass"]]) {
      const c = new Client();
      expect((await c.login(username, password)).status, username).toBe(303);
      const form = /<form id="play-signout" method="post" action="\/logout">([\s\S]*?)<\/form>/.exec(await (await c.get("/play")).text());
      expect(form, username).not.toBeNull();
      // what the browser posts: every field of the form
      const fields = Object.fromEntries([...form[1].matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)].map((m) => [m[1], m[2]]));
      expect(Object.keys(fields), username).toEqual(["csrf_token", "next"]);
      const session = c.cookie;
      const res = await c.post("/logout", fields);
      expect([res.status, res.headers.get("location")], username).toEqual([303, "/login?next=%2Fplay"]);
      c.cookie = session; // the old cookie, sent again: the session is gone on the server
      expect((await c.get("/devices")).headers.get("location"), username).toMatch(/^\/login/);
      expect(lines(await (await c.get("/play")).text()), username).toBe(lines(playPage()));
      // the sign-in page it lands on, as the kiosk window shows it: signing in there leads back to /play
      const after = new Client();
      const login = await (await after.get(res.headers.get("location"))).text();
      expect(login, username).toContain('<input type="hidden" name="next" value="/play">');
      const csrf_token = /<meta name="csrf-token" content="([^"]+)">/.exec(login)[1];
      const back = await after.post("/login", { username, password, csrf_token, next: "/play" });
      expect([back.status, back.headers.get("location")], username).toEqual([303, "/play"]);
    }
  });
});

describe("GET /play-sw.js", () => {
  it("is public and answers the worker file as JavaScript, never a redirect to sign in", async () => {
    const res = await new Client().get("/play-sw.js");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-cache");
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(res.headers.get("content-type")).toMatch(/javascript/);
  });

  it("answers the asset /play-sw.js as it is: status, body and content type, never cached blind, no wider scope", async () => {
    const asked = [];
    env.ASSETS = {
      fetch: async (request) => {
        asked.push(`${request.method} ${new URL(request.url).pathname}`);
        return new Response("// the worker", { headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "public, max-age=14400" } });
      },
    };
    const res = await new Client().get("/play-sw.js");
    expect(asked).toEqual(["GET /play-sw.js"]);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("// the worker");
    expect(res.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
    expect(res.headers.get("cache-control")).toBe("no-cache");
    expect(res.headers.get("service-worker-allowed")).toBeNull();

    env.ASSETS = { fetch: async () => new Response(null, { status: 404 }) };
    expect((await new Client().get("/play-sw.js")).status).toBe(404);
  });
});

describe("GET /looper", () => {
  const FILES = [
    ["Projection5000-Looper-Setup.exe", "Download for Windows"],
    ["Projection5000-Looper-mac-arm64.dmg", "Download for Mac (Apple Silicon)"],
    ["Projection5000-Looper-mac-intel.dmg", "Download for Mac (Intel)"],
  ];
  const RELEASE = "https://github.com/Mattkillsyou/piplayer/releases/download/looper-v1.0.0";
  const OLD_MAC = "Projection5000-Looper-mac-intel-old.dmg";
  const WINDOWS = [
    "<li>Open <code>Projection5000-Looper-Setup.exe</code> and click <em>Install</em>.</li>",
    '<li>If Windows says "Windows protected your PC", click <em>More info</em>, then <em>Run anyway</em>.</li>',
    "<li>Open <em>Projection5000 Looper</em> from the Start menu.</li>",
  ];
  const MAC = [
    "<li>Open the <code>.dmg</code> and drag <em>Projection5000 Looper</em> into <em>Applications</em>.</li>",
    "<li>In Applications, <em>right-click</em> the app, choose <em>Open</em>, then click <em>Open</em> again. On macOS 15 (Sequoia) and newer: double-click the app, click <em>Done</em>, open <em>System Settings</em>, <em>Privacy &amp; Security</em>, scroll down, click <em>Open Anyway</em>, type your Mac password, click <em>Open</em>.</li>",
    '<li>If macOS says the app "is damaged and can\'t be opened", paste this line into Terminal once and open the app again: <code>xattr -d com.apple.quarantine "/Applications/Projection5000 Looper.app"</code></li>',
  ];
  // Every <li> of one list, each on one line.
  const items = (ol) => [...ol.matchAll(/<li>[\s\S]*?<\/li>/g)].map((m) => m[0].replace(/\s+/g, " "));

  it("every signed-in role gets the four v1.0.0 downloads, Open in browser and the first-open steps, with no help text", async () => {
    for (const role of ["viewer", "editor", "admin"]) {
      const res = await r[role].get("/looper");
      expect(res.status, role).toBe(200);
      const page = await res.text();
      expect(page).toMatch(/<title>Video Looper \S Projection5000<\/title>/);
      const main = /<main id="main" class="container">([\s\S]*)<\/main>/.exec(page)[1];
      expect(main).toContain("<h1>Video Looper</h1>");
      expect(main).toContain('<span class="page-meta">version <strong>1.0.0</strong> · Alpaca</span>');
      // the five buttons, in this order, in one row: three files straight from the release, the
      // fourth through this site
      const row = /<div class="row">([\s\S]*?)<\/div>/.exec(main)[1];
      expect([...row.matchAll(/<a [^>]*>[^<]*<\/a>/g)].map((m) => m[0])).toEqual([
        ...FILES.map(([file, label]) => `<a class="button primary" href="${RELEASE}/${file}">${label}</a>`),
        `<a class="button primary" href="/looper/${OLD_MAC}">Download for Mac (Intel, macOS 10.11 or 10.12)</a>`,
        '<a class="button" href="/play">Open in browser</a>',
      ]);
      expect(main).toContain("<h2>First time on this computer</h2>");
      const lists = [...main.matchAll(/<ol>[\s\S]*?<\/ol>/g)].map((m) => items(m[0]));
      expect(lists).toEqual([WINDOWS, MAC]);
      expect(main).not.toMatch(/class="help|Click <em>Yes<\/em>|removable|SD Flasher/);
    }
  });

  it("the two first-open steps it shares with /flasher are the flasher's own", async () => {
    const flasher = items(await (await r.editor.get("/flasher")).text());
    expect(flasher).toContain(WINDOWS[1]);
    expect(flasher).toContain(MAC[1]);
  });

  it("nobody signed in -> 303 /login", async () => {
    const res = await new Client().get("/looper");
    expect([res.status, res.headers.get("location")]).toEqual([303, "/login"]);
  });

  // macOS 10.11 does not trust GitHub's download hosts and does trust this site (pages/looper.js).
  it("the download for macOS 10.11 and 10.12 is the release's file, passed on by this site as an attachment, to anyone signed in", async () => {
    const asked = [];
    const upstream = vi.spyOn(globalThis, "fetch").mockImplementation(async (...args) => {
      asked.push(args.map(String));
      return new Response("the disk image", { headers: { "content-type": "application/octet-stream", "x-github-request-id": "1" } });
    });
    for (const role of ["viewer", "editor", "admin"]) {
      const res = await r[role].get(`/looper/${OLD_MAC}`);
      expect(res.status, role).toBe(200);
      expect(new TextDecoder().decode(await res.arrayBuffer()), role).toBe("the disk image");
      expect(res.headers.get("content-type"), role).toBe("application/x-apple-diskimage");
      expect(res.headers.get("content-disposition"), role).toBe(`attachment; filename="${OLD_MAC}"`);
      expect(res.headers.get("cache-control"), role).toBe("no-store");
      expect(res.headers.get("x-github-request-id"), role).toBeNull();
    }
    // the address alone: nothing of the visitor's (cookie, headers) goes to GitHub
    expect(asked).toEqual(Array(3).fill([`${RELEASE}/${OLD_MAC}`]));
    // a HEAD gets the same headers and asks the release for nothing
    const head = await r.editor.fetch(`/looper/${OLD_MAC}`, { method: "HEAD" });
    expect([head.status, head.headers.get("content-disposition")]).toEqual([200, `attachment; filename="${OLD_MAC}"`]);
    expect(upstream).toHaveBeenCalledTimes(3);
  });

  it("that download: 502 when the release does not answer with the file or cannot be reached, and nobody signed in -> 303 /login without asking the release", async () => {
    const upstream = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("Not Found", { status: 404 }));
    const res = await r.editor.get(`/looper/${OLD_MAC}`);
    expect(res.status).toBe(502);
    expect(await res.text()).not.toContain("Not Found");
    upstream.mockRejectedValueOnce(new TypeError("Network connection lost"));
    expect((await r.editor.get(`/looper/${OLD_MAC}`)).status).toBe(502);
    expect(upstream).toHaveBeenCalledTimes(2);
    const anon = await new Client().get(`/looper/${OLD_MAC}`);
    expect([anon.status, anon.headers.get("location")]).toEqual([303, "/login"]);
    expect(upstream).toHaveBeenCalledTimes(2);
  });

  it("the menu has Video Looper second, right after the SD Flasher, as a plain link, for editors and admins; none for a viewer", async () => {
    for (const role of ["editor", "admin"]) {
      for (const p of ["/dashboard", "/playlists", "/looper"]) {
        const page = await (await r[role].get(p)).text();
        expect(page, `${role} ${p}`).toMatch(new RegExp(`>SD Flasher</a>\\s*<a href="/looper"${p === "/looper" ? ' class="active"' : ""}>Video Looper</a>\\s*<a href="/dashboard"`));
      }
    }
    const page = await (await r.viewer.get("/looper")).text();
    expect(page).not.toContain('href="/looper"');
  });
});
